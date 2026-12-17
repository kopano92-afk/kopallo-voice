import { looksUnfinished, UNFINISHED_WAIT_MS } from "../features/unfinished";
import { smsFailure } from "../twilio/sms";
import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { parseIncoming } from "../twilio/messages";
import { header, validTwilioSignature } from "../twilio/signature";
import { GREETING_CUT, runTurn } from "../tutor/turn";
import { callbackWelcome, photoWayFor, welcomeFor } from "../twilio/photoWay";
import { busyRetryJob, firstQuietJob, startQuiet, watchAfterReply } from "../features/quiet";
import { BUSY_DEFAULT } from "../tutor/turn";
import { greetingLanguageLine } from "../features/languages";
import { handleSwitchError, listenMixedAtStart } from "../features/languageSwitch";
import { heardTagKey } from "../features/languageFollow";
import { hangUpAfterGoodbye, hangUpForCheckBack, hangUpIfAiEnded, hangUpOnVoicemail } from "../features/goodbye";
import { runFlow } from "../features/flow";
import { learnerSpokeDuringTimer } from "../features/timer";
import { seal, unseal } from "../crypto/seal";
import { firstNote } from "../features/firstNote";
import { KIND_PARAM, OUTBOUND_TRY } from "../http/voice";
import { waitingPhotoKey } from "../http/sms";
import { isOurTwilioMediaUrl } from "../tutor/vision";
import { callbacksOn, reachable, timeZoneFor } from "../features/reach";
import { callbackPlan } from "../features/callbacks";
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
      // A call placed with the REST API to try Kopallo greets like an ordinary call, not a callback.
      const callback = outbound && message.customParameters?.[KIND_PARAM] !== OUTBOUND_TRY;
      const learner = (outbound ? message.to : message.from) || "";
      const ourNumber = (outbound ? message.from : message.to) || "";
      const web = !learner || learner.startsWith("client:");
      const key = callerKey(cfg.callerHashSecret, learner || message.callSid);
      const keepNumber = !web && ((callbacksOn(cfg) && reachable(learner, cfg.callbackCountries)) || (cfg.recapFrom !== null && reachable(learner, cfg.recapCountries)));
      const way = photoWayFor(cfg, learner, ourNumber);
      const reconnect = message.connectionType === "reconnect";
      // The words Twilio speaks first: the TwiML for this call was built with the same function.
      // Read before firstNote, which uses up the planned topic.
      const planned = callback ? await callbackPlan(store, key, ctx.turn.now()) : false;
      const greeting = reconnect ? "" : callback ? callbackWelcome(way, planned) : welcomeFor(way, greetingLanguageLine(cfg, learner));
      try {
        const line = web ? null : ourNumber || null;
        const note = await firstNote(cfg, store, ctx.turn.now(), {
          learner,
          line,
          callerKey: key,
          photoWay: way,
          callback,
          greeting,
        }, ctx.turn.log);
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
      // Listen for isiZulu and Afrikaans as well as English from the first word, so Kopallo can follow the learner.
      if (!reconnect) {
        await listenMixedAtStart(switchDeps(ctx), connectionId).catch((err) =>
          ctx.turn.log("language_listen_mixed_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" }),
        );
      }
      const linkUntil = Math.floor(ctx.turn.now() / 1000) + cfg.maxCallSeconds + 600;
      await store.linkCaller(key, connectionId, linkUntil);
      ctx.turn.log("ws_setup", { connectionId, callSid: message.callSid, reconnect, outbound, callback });
      // A photo texted before this call: read it now, so the tutor can talk it through straight after the greeting.
      if (!web && !reconnect) {
        const waiting = await store.takeRecord(waitingPhotoKey(key), Math.floor(ctx.turn.now() / 1000));
        const mediaUrl = typeof waiting?.mediaUrl === "string" ? waiting.mediaUrl : null;
        if (mediaUrl && isOurTwilioMediaUrl(mediaUrl, cfg.twilioAccountSid)) {
          const expires = Math.floor(ctx.turn.now() / 1000) + 3 * 60 * 60;
          if (await store.countWithin(`photos#${connectionId}`, cfg.maxPhotosPerCall, expires)) {
            await ctx.startJob({ kind: "photo", connectionId, mediaUrl });
            ctx.turn.log("photo_from_before_call");
          }
        }
      }
      // If the learner says nothing after the greeting, check in once, then say goodbye.
      if (!reconnect) {
        const job = firstQuietJob(cfg.quietSeconds, connectionId, "", "greeting", greeting);
        if (job) await startQuiet(ctx, job);
      }
      return { statusCode: 200 };
    }
    case "prompt": {
      const receivedAt = ctx.turn.now();
      const text = message.voicePrompt.trim();
      if (!message.last) return { statusCode: 200 };
      if (!text) {
        // Logged without words, so an empty final transcript (often echo filtering) shows up in CloudWatch.
        ctx.turn.log("prompt_empty", { connectionId });
        return { statusCode: 200 };
      }
      // The learner can start talking over the greeting before setup has finished
      // (a cold start). Wait a moment for it, so the first words get the first note.
      let call = await store.getCall(connectionId);
      let waited = 0;
      while (call && !call.callSid && waited < SETUP_WAIT_MS) {
        await ctx.turn.sleep(SETUP_POLL_MS);
        waited += SETUP_POLL_MS;
        call = await store.getCall(connectionId);
      }
      if (call && call.history.length === 0) {
        ctx.turn.log("first_prompt", { connectionId, chars: text.length, msFromStart: receivedAt - call.startedAt, setupWaitMs: waited, setUp: Boolean(call.callSid) });
      }
      // Which language Twilio says it heard, and how many words, to check language following in CloudWatch.
      ctx.turn.log("prompt_lang", { connectionId, lang: message.lang ?? null, words: text.split(/\s+/).length });
      // While listening in mixed mode, Twilio says which language it heard; the language follower reads it.
      if (message.lang && message.lang !== cfg.language) {
        await store
          .putRecord(heardTagKey(connectionId), { lang: message.lang }, Math.floor(receivedAt / 1000) + cfg.maxCallSeconds + 600)
          .catch(() => undefined);
      }
      // Words after the first few seconds of a thinking timer end it: the learner is back.
      await learnerSpokeDuringTimer(store, connectionId, receivedAt, ctx.turn.log).catch(() => undefined);
      // A voicemail box or a phone menu answered (live test 6): end the call now, with no reply.
      if (await hangUpOnVoicemail(ctx, connectionId, text).catch(() => false)) return { statusCode: 200 };
      const turnId = ctx.newId();
      if (!(await store.enqueue(connectionId, text, turnId))) return { statusCode: 200 };
      // The learner's name, grade, topics and test day, from every line, before any
      // code path answers it (live test 9: "I'm writing maths tomorrow" was answered
      // in code and the test day was never kept).
      if (call && ctx.turn.keepFacts) {
        await ctx.turn
          .keepFacts(connectionId, call, text)
          .catch((err) => ctx.turn.log("call_facts_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" }));
      }
      // Half a sentence ("I'm in... um"): wait a moment for the rest, which then answers both together.
      if (looksUnfinished(text)) {
        await ctx.turn.sleep(UNFINISHED_WAIT_MS);
        if (!(await store.isActive(connectionId, turnId))) {
          ctx.turn.log("waited_for_rest", { connectionId, more: true });
          return { statusCode: 200 };
        }
        ctx.turn.log("waited_for_rest", { connectionId, more: false });
      }
      // Goodbye, "give me 5 minutes" and "give me 10 questions" are handled in
      // code first, so they work even when every AI is busy (live test 3).
      let flow: Awaited<ReturnType<typeof runFlow>> = { kind: "none" };
      try {
        flow = await runFlow(ctx, connectionId, turnId, text);
      } catch (err) {
        ctx.turn.log("flow_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
      }
      if (flow.kind !== "none") ctx.turn.log("flow_done", { connectionId, kind: flow.kind, then: flow.kind === "spoken" ? flow.then : null });
      if (flow.kind === "stopped") return { statusCode: 200 };
      if (flow.kind === "spoken") {
        if (flow.then === "goodbye") await hangUpAfterGoodbye(ctx, connectionId, turnId, flow.saidAt);
        else if (flow.then === "checkback") await hangUpForCheckBack(ctx, connectionId, turnId);
        else await watchAfterReply(ctx, connectionId, turnId);
        return { statusCode: 200 };
      }
      if (flow.kind === "note" && !(await store.enqueue(connectionId, flow.note, turnId))) return { statusCode: 200 };
      const outcome = await runTurn(ctx.turn, connectionId, turnId, receivedAt);
      ctx.turn.log("turn_done", { connectionId, outcome });
      if (outcome === "answered") {
        // A check-back booked in this turn: Kopallo hangs up after saying when it will call back.
        // The AI said it is ending the call ("I'm ending the call now. Goodbye."): Kopallo does, once it's said.
        if ((await hangUpForCheckBack(ctx, connectionId, turnId)) === "none" && (await hangUpIfAiEnded(ctx, connectionId, turnId, text)) === "none") {
          await watchAfterReply(ctx, connectionId, turnId);
        }
      } else if (outcome === "unavailable") {
        // Every AI was busy: the learner heard "give me a few seconds", and their words were kept.
        await startQuiet(ctx, busyRetryJob(connectionId, turnId, BUSY_DEFAULT));
      }
      return { statusCode: 200 };
    }
    case "interrupt": {
      // The caller cut Kopallo off. The turn that was speaking stops, and the
      // next turn hears exactly what the caller heard, so the history matches
      // the call. If no words follow (a cough, a door), Kopallo checks in.
      const said = message.utteranceUntilInterrupt.trim();
      const before = await store.getCall(connectionId);
      // Before the first reply, the only thing being spoken is the greeting.
      const duringGreeting = before !== null && before.history.length === 0;
      const heard = duringGreeting ? `${GREETING_CUT}${said}` : said || "(nothing yet)";
      const marker = `interrupt-${ctx.newId()}`;
      await store.markInterrupted(connectionId, heard, marker);
      ctx.turn.log("interrupted", { connectionId, heardChars: said.length, duringGreeting });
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

function switchDeps(ctx: AppContext) {
  return { cfg: ctx.cfg, store: ctx.store, send: (id: string, m: string) => ctx.turn.send(id, m), now: () => ctx.turn.now(), log: (e: string, d?: Record<string, unknown>) => ctx.turn.log(e, d) };
}

/** How long a prompt waits for the setup message to finish, and how often it looks. */
export const SETUP_WAIT_MS = 3_000;
const SETUP_POLL_MS = 250;

/**
 * If Twilio turned down a language switch (it sends an error and the call
 * carries on in the old language), tries the language's fallback code once.
 * When that is turned down too, the call stays in the old language and the
 * tutor tells the learner honestly, in that language.
 */
async function undoFailedSwitch(ctx: AppContext, connectionId: string, description: string): Promise<void> {
  const outcome = await handleSwitchError(switchDeps(ctx), connectionId, description);
  if (outcome !== "undone") return;
  const turnId = ctx.newId();
  const note =
    "(Kopallo note, not said by the learner: the language switch didn't work, and the line is still speaking and listening in the language from before. In one or two short sentences, in that language, tell the learner kindly that you can't switch on this line right now, and carry on.)";
  if (!(await ctx.store.enqueue(connectionId, note, turnId))) return;
  const outcome2 = await runTurn(ctx.turn, connectionId, turnId);
  if (outcome2 === "answered") await watchAfterReply(ctx, connectionId, turnId);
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
    ctx.turn.log("recap_failed", smsFailure(err));
  }
}
