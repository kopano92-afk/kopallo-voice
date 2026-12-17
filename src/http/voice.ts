import type { AppContext } from "../context";
import { callerKey, dayKey, endOfDayPlus } from "../callerKey";
import { photoWayFor, welcomeFor } from "../twilio/photoWay";
import { conversationRelayTwiml, sayAndHangUp, twimlDocument } from "../twilio/twiml";
import { bookCallback } from "../features/callbacks";
import { greetingLanguageLine } from "../features/languages";
import { MACHINE } from "./callbackAnswer";
import { BUILT } from "../built";
import { forbidden, formParams, verifyTwilioWebhook, xml, type HttpEvent, type HttpResult } from "./common";

export const DAILY_LIMIT_MESSAGE =
  "Hi, it's Kopallo. You've reached today's limit of calls from this number. Please call again tomorrow. Goodbye!";
export const WEB_LIMIT_MESSAGE = "Hi, it's Kopallo. The web line is full for today. Please try again tomorrow. Goodbye!";

/**
 * Passed to the WebSocket as a custom parameter, so the setup message knows
 * an outbound call came through /voice (a call placed with the REST API to
 * try Kopallo, which greets like an ordinary call) and not /callback-answer.
 */
export const KIND_PARAM = "kopalloKind";
export const OUTBOUND_TRY = "outbound-try";

/**
 * Twilio calls this when someone rings the number, or when the browser
 * button starts a call through the TwiML App. It hands the call to
 * ConversationRelay, after a daily limit per caller.
 *
 * It also answers a call placed from our own number with the REST API
 * (Direction "outbound-api", Url pointing here), the way to try Kopallo from
 * a phone that can't ring a US number. There the learner is To and our line
 * is From.
 */
export async function handleVoice(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  const params = formParams(event);
  if (!verifyTwilioWebhook(cfg, event, params)) return forbidden();

  const now = ctx.turn.now();
  const outbound = params.Direction === "outbound-api";
  const from = (outbound ? params.To : params.From) ?? "";
  const to = (outbound ? params.From : params.To) ?? "";
  const expires = endOfDayPlus(now);

  // A call placed from our account with MachineDetection=Enable (docs/SETUP.md,
  // "Try it without a US number"): Twilio waits for its answering-machine
  // check before asking this URL, and sends the answer as AnsweredBy. A
  // voicemail box is hung up on at once (live test 6: Kopallo talked to one
  // for a minute). Without the parameter AnsweredBy is absent, and the voicemail
  // check on the call itself still hangs up.
  if (outbound && MACHINE.has(params.AnsweredBy ?? "")) {
    ctx.turn.log("outbound_machine", { callSid: params.CallSid ?? null, answeredBy: params.AnsweredBy ?? null });
    return xml(twimlDocument("<Hangup/>"));
  }

  // A missed-call line: refuse the call, so it costs the learner nothing,
  // and ring them back a few minutes later. If no callback can be booked
  // (a limit, or a number Kopallo can't ring), the call is answered instead.
  if (!outbound && cfg.missedCallLines.includes(to) && !from.startsWith("client:")) {
    const r = await bookCallback(
      { cfg, store, ports: ctx.ports, now: ctx.turn.now, newId: ctx.newId, log: ctx.turn.log },
      {
        callerKey: callerKey(cfg.callerHashSecret, from || "unknown"),
        learner: from,
        line: to,
        dueAt: now + cfg.callbackDelaySeconds * 1000,
        kind: "missed",
      },
    );
    if (r.ok) {
      ctx.turn.log("missed_call", { callSid: params.CallSid ?? null, alreadyBooked: r.existing });
      return xml(twimlDocument('<Reject reason="busy"/>'));
    }
    ctx.turn.log("missed_call_answered", { reason: r.reason });
  }

  if (from.startsWith("client:")) {
    const ok = await store.countWithin(`webcalls#${dayKey(now)}`, cfg.maxWebCallsPerDay, expires);
    if (!ok) return xml(sayAndHangUp(WEB_LIMIT_MESSAGE));
  } else if (outbound) {
    // A call placed from our own Twilio account with the REST API (only someone
    // holding the account's keys can do that, like a tester's curl), so it isn't
    // held to the per-learner limit that guards against strangers running up costs.
    // Live test 6: ten test calls in a day locked the tester out.
    ctx.turn.log("call_limit_skipped", { outbound: true });
  } else {
    const key = callerKey(cfg.callerHashSecret, from || "unknown");
    const ok = await store.countWithin(`calls#${key}#${dayKey(now)}`, cfg.maxCallsPerCallerPerDay, expires);
    if (!ok) return xml(sayAndHangUp(DAILY_LIMIT_MESSAGE));
  }
  ctx.turn.log("call_started", {
    callSid: params.CallSid ?? null,
    web: from.startsWith("client:"),
    outbound,
    answeredBy: params.AnsweredBy ?? null,
    built: BUILT,
  });
  // The same Lambda serves every number pointed at it (for example a US and a
  // South African one). Only the greeting changes, to name a photo route this
  // call really has.
  const way = photoWayFor(cfg, from, to);
  return xml(
    conversationRelayTwiml(cfg, {
      welcomeGreeting: welcomeFor(way, greetingLanguageLine(cfg, from)),
      parameters: outbound ? { [KIND_PARAM]: OUTBOUND_TRY } : undefined,
    }),
  );
}
