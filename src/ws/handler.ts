import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { parseIncoming } from "../twilio/messages";
import { header, validTwilioSignature } from "../twilio/signature";
import { runTurn } from "../tutor/turn";
import { callbackWelcome, photoWayFor, welcomeFor } from "../twilio/photoWay";
import { firstQuietJob, startQuiet, watchAfterReply } from "../features/quiet";
import { greetingLanguageLine } from "../features/languages";
import { languageKey } from "../features/tools";
import { seal, unseal } from "../crypto/seal";
import { firstNote } from "../features/firstNote";
import { callbacksOn, reachable, timeZoneFor } from "../features/reach";
import { dayKey, endOfDayPlus } from "../callerKey";

/** The parts of an API Gateway WebSocket event this handler reads. */
export interface WsEvent {
  requestContext: { routeKey: string; connectionId: string };
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface WsResult {
  statusCode: number;
}

/**
 * The ConversationRelay WebSocket, through API Gateway:
 *   $connect     Twilio opens the socket. Refused unless Twilio signed it.
 *   $default     setup, prompt, interrupt, dtmf and error messages.
 *   $disconnect  the call ended; its state is deleted.
 */
export async function handleWs(ctx: AppContext, event: WsEvent): Promise<WsResult> {
  const { cfg, store } = ctx;
  const { routeKey, connectionId } = event.requestContext;

  if (routeKey === "$connect") {
    // Twilio signs the wss:// URL from the TwiML, with no parameters.
    const signature = header(event.headers, "x-twilio-signature");
    if (!validTwilioSignature(cfg.twilioAuthToken, cfg.wsUrl, {}, signature)) {
      ctx.turn.log("ws_refused", { reason: "bad_signature" });
      return { statusCode: 403 };
    }
    await store.createCall(connectionId, ctx.turn.now());
    return { statusCode: 200 };
  }

  if (routeKey === "$disconnect") {
    const call = await store.getCall(connectionId);
    if (call?.callerKey) await store.unlinkCaller(call.callerKey, connectionId);
    if (call?.recap && call.learnerSealed && call.callerKey) {
      await sendRecap(ctx, call.callerKey, call.learnerSealed, call.recap).catch((err) =>
        ctx.turn.log("recap_failed", { error: err instanceof Error ? err.name : "unknown" }),
      );
    }
    await store.deleteCall(connectionId);
    ctx.turn.log("ws_closed", { connectionId });
    return { statusCode: 200 };
  }

  const body = event.isBase64Encoded && event.body ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  const message = parseIncoming(body);
  if (!message) return { statusCode: 200 };

  switch (message.type) {
    case "setup": {
      if (message.accountSid !== cfg.twilioAccountSid) {
        ctx.turn.log("ws_setup_wrong_account", { connectionId });
        return { statusCode: 200 };
      }
      // On a callback Kopallo placed the call, so the learner is the one called.
      const outbound = message.direction?.startsWith("outbound") ?? false;
      const learner = (outbound ? message.to : message.from) || "";
      const ourNumber = (outbound ? message.from : message.to) || "";
      const web = !learner || learner.startsWith("client:");
      const key = callerKey(cfg.callerHashSecret, learner || message.callSid);
      const keepNumber = !web && ((callbacksOn(cfg) && reachable(learner, cfg.callbackCountries)) || (cfg.recapFrom !== null && reachable(learner, cfg.recapCountries)));
      try {
        const line = web ? null : ourNumber || null;
        const note = await firstNote(cfg, store, ctx.turn.now(), {
          learner,
          line,
          callerKey: key,
          photoWay: photoWayFor(cfg, learner, ourNumber),
          callback: outbound,
        });
        await store.setupCall(connectionId, {
          callSid: message.callSid,
          callerKey: key,
          firstNote: note,
          line,
          learnerSealed: keepNumber ? seal(cfg.callerHashSecret, learner) : null,
          zone: timeZoneFor(cfg, learner),
        });
      } catch (err) {
        ctx.turn.log("ws_setup_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
        return { statusCode: 200 };
      }
      const linkUntil = Math.floor(ctx.turn.now() / 1000) + cfg.maxCallSeconds + 600;
      await store.linkCaller(key, connectionId, linkUntil);
      ctx.turn.log("ws_setup", { connectionId, callSid: message.callSid, reconnect: message.connectionType === "reconnect" });
      // If the learner says nothing after the greeting, check in once, then say goodbye.
      if (message.connectionType !== "reconnect") {
        const way = photoWayFor(cfg, learner, ourNumber);
        const greeting = outbound ? callbackWelcome(way, true) : welcomeFor(way, greetingLanguageLine(cfg, learner));
        const job = firstQuietJob(cfg.quietSeconds, connectionId, "", "greeting", greeting);
        if (job) await startQuiet(ctx, job);
      }
      return { statusCode: 200 };
    }
    case "prompt": {
      const receivedAt = ctx.turn.now();
      const text = message.voicePrompt.trim();
      if (!message.last || !text) return { statusCode: 200 };
      const turnId = ctx.newId();
      if (!(await store.enqueue(connectionId, text, turnId))) return { statusCode: 200 };
      const outcome = await runTurn(ctx.turn, connectionId, turnId, receivedAt);
      ctx.turn.log("turn_done", { connectionId, outcome });
      if (outcome === "answered") await watchAfterReply(ctx, connectionId, turnId);
      return { statusCode: 200 };
    }
    case "interrupt": {
      // The caller cut Kopallo off. The turn that was speaking stops, and the
      // next turn hears exactly what the caller heard, so the history matches
      // the call. If no words follow (a cough, a door), Kopallo checks in.
      const heard = message.utteranceUntilInterrupt.trim() || "(nothing yet)";
      const marker = `interrupt-${ctx.newId()}`;
      await store.markInterrupted(connectionId, heard, marker);
      ctx.turn.log("interrupted", { connectionId, heardChars: message.utteranceUntilInterrupt.trim().length });
      const job = firstQuietJob(cfg.quietSeconds, connectionId, marker, "interrupt", "");
      if (job) await startQuiet(ctx, job);
      return { statusCode: 200 };
    }
    case "error":
      ctx.turn.log("relay_error", { connectionId, description: message.description.slice(0, 200) });
      await undoFailedSwitch(ctx, connectionId, message.description);
      return { statusCode: 200 };
    case "dtmf":
    default:
      return { statusCode: 200 };
  }
}

/** How soon after a language switch an error is taken to be about that switch. */
export const SWITCH_ERROR_WINDOW_MS = 30_000;

/**
 * If Twilio turned down a language switch (it sends an error and the call
 * carries on in the old language), records the old language again and has
 * the tutor tell the learner honestly, in English.
 */
async function undoFailedSwitch(ctx: AppContext, connectionId: string, description: string): Promise<void> {
  if (!/language|voice|transcription|tts|stt/i.test(description)) return;
  const now = ctx.turn.now();
  const nowSec = Math.floor(now / 1000);
  const rec = await ctx.store.getRecord(languageKey(connectionId), nowSec);
  if (!rec || typeof rec.at !== "number" || now - rec.at > SWITCH_ERROR_WINDOW_MS) return;
  const previous = typeof rec.previous === "string" ? rec.previous : ctx.cfg.language;
  await ctx.store.putRecord(languageKey(connectionId), { current: previous, previous, at: 0 }, nowSec + ctx.cfg.maxCallSeconds + 600);
  ctx.turn.log("language_switch_failed", { connectionId, to: typeof rec.current === "string" ? rec.current : null });
  const turnId = ctx.newId();
  const note =
    "(Kopallo note, not said by the learner: the language switch didn't work, and the line is still speaking and listening in the language from before. In one or two short sentences, in that language, tell the learner kindly that you can't switch on this line right now, and carry on.)";
  if (!(await ctx.store.enqueue(connectionId, note, turnId))) return;
  const outcome = await runTurn(ctx.turn, connectionId, turnId);
  if (outcome === "answered") await watchAfterReply(ctx, connectionId, turnId);
}

/** Texts the recap the learner agreed to, once the call has ended. */
async function sendRecap(ctx: AppContext, key: string, learnerSealed: string, body: string): Promise<void> {
  const { cfg, store } = ctx;
  const learner = unseal(cfg.callerHashSecret, learnerSealed);
  if (!cfg.recapFrom || !learner || !reachable(learner, cfg.recapCountries)) return;
  const now = ctx.turn.now();
  if (!(await store.countWithin(`recaps#${key}#${dayKey(now)}`, cfg.maxRecapsPerCallerPerDay, endOfDayPlus(now)))) {
    ctx.turn.log("recap_limit");
    return;
  }
  try {
    await ctx.ports.sendSms(learner, cfg.recapFrom, body);
    ctx.turn.log("recap_sent");
  } catch (err) {
    ctx.turn.log("recap_failed", { error: err instanceof Error ? err.message.slice(0, 160) : "unknown" });
  }
}
