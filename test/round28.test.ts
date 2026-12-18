import { describe, expect, it } from "vitest";
import { handleWs } from "../src/ws/handler";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken } from "./fakes";

// Dec 18: Kop rang the South African number (+27877248971) from his phone,
// said goodbye, and the call didn't hang up. Earlier hang-up tests were
// outbound calls from the US number. These run the same goodbye lines on an
// inbound call to the South African number, so the inbound path is covered
// end to end: the end message, then Twilio's API with the call's own sid.

const SA_LINE = "+27877248971";
const setupFrame = {
  type: "setup",
  sessionId: "VX9",
  accountSid: ACCOUNT_SID,
  callSid: "CA_SA_IN",
  from: "+27821234567",
  to: SA_LINE,
  direction: "inbound",
};
const ws = (t: ReturnType<typeof makeContext>, body: unknown) =>
  handleWs(t.ctx, { requestContext: { routeKey: "$default", connectionId: "c9" }, headers: {}, body: JSON.stringify(body) } as never);
const detail = (t: ReturnType<typeof makeContext>, name: string) => t.logs.filter((l) => l.event === name).map((l) => l.detail ?? {});

async function inboundSaCall() {
  const t = makeContext({ stream: scriptedStream([], []) });
  t.ctx.turn.sleep = async () => {};
  await t.store.createCall("c9", Date.now());
  await ws(t, setupFrame);
  t.sent.length = 0;
  return t;
}

describe("goodbye on an inbound call to the South African number", () => {
  it("reads the call as inbound, with the caller as the learner", async () => {
    const t = await inboundSaCall();
    expect(detail(t, "ws_setup")[0]).toMatchObject({ callSid: "CA_SA_IN", outbound: false, callback: false });
  });

  for (const line of ["Okay, bye.", "Goodbye.", "Bye bye.", "I have to go now, bye.", "Thank you, I gotta go.", "Sala kahle.", "Totsiens."]) {
    it(`hangs up after "${line}"`, async () => {
      const t = await inboundSaCall();
      await ws(t, { type: "prompt", voicePrompt: line, last: true });
      expect(spoken(t.sent).some((f) => f.type === "end"), "end message").toBe(true);
      expect(detail(t, "hangup_sent")).toContainEqual({ connectionId: "c9", method: "relay_end", ok: true, reason: "goodbye" });
      // The call stayed open in the fake, so Twilio's API ends it, with this call's sid.
      expect(t.portLog.ended).toEqual(["CA_SA_IN"]);
    });
  }
});
