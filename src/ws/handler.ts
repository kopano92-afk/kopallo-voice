import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { parseIncoming } from "../twilio/messages";
import { header, validTwilioSignature } from "../twilio/signature";
import { runTurn } from "../tutor/turn";
import { photoNoteFor, photoWayFor } from "../twilio/photoWay";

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
      const key = callerKey(cfg.callerHashSecret, message.from || message.callSid);
      try {
        const way = photoWayFor(cfg, message.from, message.to);
        await store.setupCall(connectionId, message.callSid, key, photoNoteFor(way));
      } catch (err) {
        ctx.turn.log("ws_setup_failed", { connectionId, error: err instanceof Error ? err.name : "unknown" });
        return { statusCode: 200 };
      }
      const linkUntil = Math.floor(ctx.turn.now() / 1000) + cfg.maxCallSeconds + 600;
      await store.linkCaller(key, connectionId, linkUntil);
      ctx.turn.log("ws_setup", { connectionId, callSid: message.callSid, reconnect: message.connectionType === "reconnect" });
      return { statusCode: 200 };
    }
    case "prompt": {
      const text = message.voicePrompt.trim();
      if (!message.last || !text) return { statusCode: 200 };
      const turnId = ctx.newId();
      if (!(await store.enqueue(connectionId, text, turnId))) return { statusCode: 200 };
      const outcome = await runTurn(ctx.turn, connectionId, turnId);
      ctx.turn.log("turn_done", { connectionId, outcome });
      return { statusCode: 200 };
    }
    case "interrupt": {
      const heard = message.utteranceUntilInterrupt.trim() || "(nothing yet)";
      await store.markInterrupted(connectionId, heard, `interrupt-${ctx.newId()}`);
      return { statusCode: 200 };
    }
    case "error":
      ctx.turn.log("relay_error", { connectionId, description: message.description.slice(0, 200) });
      return { statusCode: 200 };
    case "dtmf":
    default:
      return { statusCode: 200 };
  }
}
