import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { aiSaidBye, goodbyeKey, isLeavingReply } from "../src/features/goodbye";
import { looksUnfinished } from "../src/features/unfinished";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, type Scripted } from "./fakes";

// Live test 10, second call on 6e8554f: "I gotta go" still didn't hang up.
// These cover the whole hang-up path: a cut-in or a "bye" said over the
// goodbye, a line split by a pause, the end message, and the REST fallback.

const setupFrame = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: "+27821234567", to: "+12723980306" };
const ws = (t: ReturnType<typeof makeContext>, body: unknown) =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(body) } as never);
const has = (t: ReturnType<typeof makeContext>, name: string) => t.logs.some((l) => l.event === name);
const detail = (t: ReturnType<typeof makeContext>, name: string) => t.logs.filter((l) => l.event === name).map((l) => l.detail ?? {});
const ended = (t: ReturnType<typeof makeContext>) => spoken(t.sent).some((f) => f.type === "end");
const textFrames = (t: ReturnType<typeof makeContext>) => spoken(t.sent).filter((f) => f.type === "text");

function text(t: string): Scripted {
  return { deltas: [t], message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn" } };
}

async function onCall(replies: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = []) {
  const t = makeContext({ stream: scriptedStream(replies, calls) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", Date.now());
  await ws(t, setupFrame);
  t.sent.length = 0;
  return t;
}

describe("the whole hang-up path after a goodbye", () => {
  it("logs each step and ends through Twilio's API when the call stays open", async () => {
    const t = await onCall();
    await ws(t, { type: "prompt", voicePrompt: "I gotta go.", last: true });
    for (const step of ["goodbye_heard", "goodbye_said", "goodbye_wait", "call_goodbye_end"]) expect(has(t, step), step).toBe(true);
    expect(detail(t, "hangup_sent")).toEqual([
      { connectionId: "c1", method: "relay_end", ok: true, reason: "goodbye" },
      { connectionId: "c1", method: "rest", status: "completed" },
    ]);
    expect(t.portLog.ended).toEqual(["CA1"]);
  });

  it("needs no API call when Twilio closes the socket after the end message", async () => {
    const t = await onCall();
    const send = t.ctx.turn.send;
    t.ctx.turn.send = async (id, data) => {
      const ok = await send(id, data);
      // Twilio ends the session and the socket closes ($disconnect deletes the call).
      if (JSON.parse(data).type === "end") await t.store.deleteCall(id);
      return ok;
    };
    await ws(t, { type: "prompt", voicePrompt: "Okay. I gotta go now, thank you.", last: true });
    expect(detail(t, "hangup_confirmed")[0]).toMatchObject({ method: "relay_end" });
    expect(t.portLog.ended).toEqual([]);
  });

  it("still hangs up when the learner cuts in over the goodbye", async () => {
    const t = await onCall();
    let cutIn = false;
    t.ctx.turn.sleep = async () => {
      // The first wait after the goodbye: the learner says "bye" over it, and Twilio sends an interrupt.
      if (!cutIn && has(t, "goodbye_wait")) {
        cutIn = true;
        await ws(t, { type: "interrupt", utteranceUntilInterrupt: "Okay, bye for", durationUntilInterruptMs: 900 });
      }
    };
    await ws(t, { type: "prompt", voicePrompt: "I gotta go.", last: true });
    expect(has(t, "interrupted")).toBe(true);
    expect(has(t, "goodbye_interrupt_ignored")).toBe(true);
    expect(has(t, "call_goodbye_end")).toBe(true);
  });

  it("lets a 'bye' said back take the hang-up over, without a second goodbye", async () => {
    const t = await onCall();
    await t.store.putRecord(goodbyeKey("c1"), { turnId: "earlier", at: Date.now() }, Math.floor(Date.now() / 1000) + 120);
    await ws(t, { type: "prompt", voicePrompt: "Thanks, bye!", last: true });
    expect(has(t, "goodbye_followup")).toBe(true);
    expect(textFrames(t)).toHaveLength(0);
    expect(ended(t)).toBe(true);
  });

  it("cancels the hang-up when the learner asks something over the goodbye", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([text("Sure, what's the question?")], calls);
    await t.store.putRecord(goodbyeKey("c1"), { turnId: "earlier", at: Date.now() }, Math.floor(Date.now() / 1000) + 120);
    await ws(t, { type: "prompt", voicePrompt: "Wait, one more question.", last: true });
    expect(detail(t, "goodbye_cancelled")[0]).toMatchObject({ by: "learner_spoke" });
    expect(ended(t)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("hears 'I gotta' and 'go.' split by a pause as one goodbye", async () => {
    const t = await onCall();
    expect(looksUnfinished("I gotta")).toBe(true);
    // The first half was kept but not answered yet; the second half arrives.
    await t.store.enqueue("c1", "I gotta", "half");
    await ws(t, { type: "prompt", voicePrompt: "go.", last: true });
    expect(detail(t, "goodbye_heard")[0]).toMatchObject({ joined: true });
    expect(has(t, "call_goodbye_end")).toBe(true);
  });

  it("hangs up when the AI says bye to a leaving line the check missed", async () => {
    const t = await onCall([text("Sleep well, and good luck tomorrow. Bye!")]);
    await ws(t, { type: "prompt", voicePrompt: "Alright, I'm off to bed.", last: true });
    expect(has(t, "goodbye_heard")).toBe(false);
    expect(has(t, "ai_said_bye")).toBe(true);
    expect(has(t, "call_goodbye_end")).toBe(true);
  });

  it("doesn't hang up when the AI says bye but the learner wasn't leaving", async () => {
    const t = await onCall([text("Great, that's right. Bye for now on that one, next question coming.")]);
    await ws(t, { type: "prompt", voicePrompt: "Is x equal to 3?", last: true });
    expect(has(t, "ai_said_bye")).toBe(false);
    expect(ended(t)).toBe(false);
  });

  it("logs a near miss so a missed goodbye shows in CloudWatch", async () => {
    const t = await onCall([text("Okay!")]);
    await ws(t, { type: "prompt", voicePrompt: "Later I have to leave for practice.", last: true });
    expect(has(t, "goodbye_near_miss")).toBe(true);
  });

  it("knows a leaving reply from a question", () => {
    for (const line of ["Bye!", "Okay, bye.", "Thanks, you too.", "Thank you so much!", "Cool, cheers.", "Ngiyabonga.", "I gotta go."]) {
      expect(isLeavingReply(line), line).toBe(true);
    }
    for (const line of ["Wait, one more question.", "What about number 4?", "Hold on.", "No, actually."]) {
      expect(isLeavingReply(line), line).toBe(false);
    }
  });

  it("reads the AI's goodbye only from its last sentence, with no question", () => {
    expect(aiSaidBye("Well done today. Bye!")).toBe(true);
    expect(aiSaidBye("Take care, and good luck.")).toBe(true);
    expect(aiSaidBye("Bye for now? Or one more?")).toBe(false);
    expect(aiSaidBye("Bye! Actually, try this one first.")).toBe(false);
  });
});
