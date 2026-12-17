import { describe, expect, it } from "vitest";
import { handleWs } from "../src/ws/handler";
import { END_GOODBYE } from "../src/tutor/turn";
import { runQuiet } from "../src/features/quiet";
import { aiSaysItIsEnding, isVoicemailPrompt } from "../src/features/voicemail";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig, type Scripted } from "./fakes";

const LINE = "+12723980306";
const LEARNER = "+27821234567";
const T0 = Date.UTC(2027, 0, 20, 8, 0);

function text(t: string): Scripted {
  return { deltas: t.match(/.{1,7}/gs)!, message: { content: [{ type: "text", text: t, citations: null }], stop_reason: "end_turn" } };
}

const ws = (t: ReturnType<typeof makeContext>, body: unknown, connectionId = "c1") =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId }, headers: {}, body: JSON.stringify(body) } as never);
const setupFrame = () => ({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: LEARNER, to: LINE });
const say = (t: ReturnType<typeof makeContext>, words: string) => ws(t, { type: "prompt", voicePrompt: words, last: true });

async function onCall(replies: Scripted[] = []) {
  const t = makeContext({ cfg: testConfig({ callbackLines: [LINE] }), now: () => T0, stream: scriptedStream(replies) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", T0);
  await ws(t, setupFrame());
  t.sent.length = 0;
  return t;
}

const said = (t: ReturnType<typeof makeContext>) =>
  spoken(t.sent)
    .filter((f) => f.type === "text")
    .map((f) => f.token)
    .join("");
const ended = (t: ReturnType<typeof makeContext>) => spoken(t.sent).find((f) => f.type === "end");

describe("voicemail and phone menus (live test 6)", () => {
  it("knows what a voicemail box or phone menu says", () => {
    for (const line of [
      "If you are satisfied with your message, press 1.",
      "To delete and rerecord, press 3.",
      "Please leave your message after the tone.",
      "The person you are calling is not available. Please try again later.",
      "The subscriber you have dialled is not available to take your call.",
      "Welcome to Vodacom customer care. For airtime, press 2.",
      "Voicemail. Press one to listen to your messages.",
      "Record your message at the beep.",
      "The mailbox is full.",
    ]) {
      expect(isVoicemailPrompt(line), line).toBe(true);
    }
  });

  it("never mistakes a learner for a voicemail box", () => {
    for (const line of [
      "I left you a voicemail yesterday",
      "on my calculator I press 2 then the square root",
      "press shift to get the inverse",
      "my mom is not available tonight",
      "can you leave it after the break",
      "what's the message of this poem",
      "okay bye",
      "x equals 3",
      "",
    ]) {
      expect(isVoicemailPrompt(line), line).toBe(false);
    }
  });

  it("knows when the AI says it is ending the call now", () => {
    for (const r of [
      "This is still a voicemail prompt, so I won't press anything. I'm ending the call now. Goodbye.",
      "Sorry, I can't hear anyone. I'll end the call now.",
      "Hanging up now. Bye!",
      "Let me end this call. Goodbye.",
      "I'm going to hang up now. Take care.",
    ]) {
      expect(aiSaysItIsEnding(r), r).toBe(true);
    }
    for (const r of [
      "I'll end the call when you say bye.",
      "Should I end the call now?",
      "I'll end with one tip: check your signs.",
      "I'm ending today's lesson with one last question for you.",
      "I'll hang up and call you back in 5 minutes to mark them.",
      "If you want, I can end the call now.",
      "Great work on that derivative.",
    ]) {
      expect(aiSaysItIsEnding(r), r).toBe(false);
    }
  });

  it("hangs up at once on a voicemail menu, with no reply and no AI", async () => {
    // An empty script throws if the AI is asked anything.
    const t = await onCall([]);
    await say(t, "If you are satisfied with your message, press 1.");
    expect(said(t)).toBe("");
    expect(JSON.parse(ended(t)!.handoffData!)).toEqual({ reason: END_GOODBYE });
    expect(t.logs.some((l) => l.event === "voicemail_end")).toBe(true);
    // The words of the line are never logged.
    expect(JSON.stringify(t.logs.find((l) => l.event === "voicemail_end"))).not.toContain("satisfied");
  });

  it("hangs up after the AI says it is ending the call, once it has been said", async () => {
    const t = await onCall([text("I can't hear a learner on this line. I'm ending the call now. Goodbye.")]);
    await say(t, "hello hello");
    expect(said(t)).toContain("I'm ending the call now");
    expect(JSON.parse(ended(t)!.handoffData!)).toEqual({ reason: END_GOODBYE });
    expect(t.logs.some((l) => l.event === "ai_said_end")).toBe(true);
    expect(t.logs.some((l) => l.event === "call_goodbye_end")).toBe(true);
  });

  it("keeps the call when the AI only mentions ending it later", async () => {
    const t = await onCall([text("Take your time. I'll end the call when you say bye.")]);
    await say(t, "hold on let me think");
    expect(ended(t)).toBeUndefined();
    expect(t.logs.some((l) => l.event === "ai_said_end")).toBe(false);
  });

  it("hangs up after a quiet check-in in which the AI says it is ending the call", async () => {
    const t = await onCall([text("Nobody seems to be there. I'm ending the call now. Goodbye.")]);
    const call = (await t.store.getCall("c1"))!;
    const job = { kind: "quiet", connectionId: "c1", marker: call.activeTurn ?? "none", round: 1, why: "quiet", waitMs: 0 };
    expect(await runQuiet(t.ctx, job as never)).toBe("ended");
    expect(JSON.parse(ended(t)!.handoffData!)).toEqual({ reason: END_GOODBYE });
  });

  it("logs the same Claude tool count every turn", async () => {
    const t = await onCall([text("Hi! What are we working on?"), text("Sure, let's start with the chain rule.")]);
    await say(t, "hello");
    await say(t, "help me with derivatives");
    const counts = t.logs.filter((l) => l.event === "turn_summary").map((l) => l.detail?.claudeTools);
    expect(counts).toHaveLength(2);
    expect(counts[0]).toBeGreaterThan(5);
    expect(counts[1]).toBe(counts[0]);
  });
});

