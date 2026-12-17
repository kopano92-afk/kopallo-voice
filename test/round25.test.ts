import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { handleWs } from "../src/ws/handler";
import { isGoodbye } from "../src/features/goodbye";
import { END_GOODBYE } from "../src/tutor/turn";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, type Scripted } from "./fakes";

// Live test 10: the learner said "I gotta go" and Kopallo didn't hang up.
// Twilio's transcript ends with a full stop ("I gotta go."), and the old
// pattern wanted the line to end right after "go".

const setupFrame = { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: "+27821234567", to: "+12723980306" };
const ws = (t: ReturnType<typeof makeContext>, body: unknown) =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c1" }, headers: {}, body: JSON.stringify(body) } as never);

async function onCall(replies: Scripted[] = [], calls: MessageCreateParamsNonStreaming[] = []) {
  const t = makeContext({ stream: scriptedStream(replies, calls) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c1", Date.now());
  await ws(t, setupFrame);
  t.sent.length = 0;
  return t;
}

describe("hanging up on 'I gotta go' as Twilio writes it (live test 10)", () => {
  it("hears leaving with the transcript's punctuation", () => {
    for (const line of [
      "I gotta go.",
      "I gotta go!",
      "I gotta go now.",
      "Gotta go.",
      "Gotta go, bye.",
      "I have to go, thanks.",
      "Okay, I gotta go.",
      "Okay. I gotta go now!",
      "Thank you so much. I gotta go.",
      "Alright I gotta go now, thank you.",
      "I need to go now.",
      "I've got to go.",
      "I gotta run.",
      "I have to leave now.",
      "I'm gonna go now.",
      "I'm going to go now.",
      "Eish, I gotta go, sorry.",
      "Yeah I gotta go eat.",
      "Okay, let me let you go.",
      "I'm going now, bye.",
      "I must go now.",
    ]) {
      expect(isGoodbye(line), line).toBe(true);
    }
  });

  it("doesn't hang up when 'go' is part of the lesson or they aren't finished", () => {
    for (const line of [
      "I have to go back to step 2.",
      "I need to go through this again.",
      "I have to go to question 3.",
      "You should go to step 3.",
      "I'm going to go through it.",
      "I'm going.",
      "Let me go back.",
      "Wait, I gotta go?",
      "I gotta go, but one more thing.",
      "Hang on, I need to go fetch my book.",
      "I'm out of time for this question.",
    ]) {
      expect(isGoodbye(line), line).toBe(false);
    }
  });

  it("ends the call after 'I gotta go.' with no AI call", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = await onCall([], calls);
    await ws(t, { type: "prompt", voicePrompt: "I gotta go.", last: true });
    expect(t.logs.some((l) => l.event === "goodbye_heard")).toBe(true);
    const end = spoken(t.sent).find((f) => f.type === "end");
    expect(JSON.parse(end!.handoffData!)).toEqual({ reason: END_GOODBYE });
    expect(t.logs.some((l) => l.event === "call_goodbye_end")).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("ends the call after 'Okay. I gotta go now, thank you.'", async () => {
    const t = await onCall();
    await ws(t, { type: "prompt", voicePrompt: "Okay. I gotta go now, thank you.", last: true });
    expect(spoken(t.sent).some((f) => f.type === "end")).toBe(true);
  });

  it("keeps teaching after 'I have to go back to step 2.'", async () => {
    const t = await onCall([{ deltas: ["Sure, step 2 again."], message: { content: [{ type: "text", text: "Sure, step 2 again.", citations: null }], stop_reason: "end_turn" } } as Scripted]);
    await ws(t, { type: "prompt", voicePrompt: "I have to go back to step 2.", last: true });
    expect(spoken(t.sent).some((f) => f.type === "end")).toBe(false);
    expect(t.logs.some((l) => l.event === "goodbye_heard")).toBe(false);
  });
});
