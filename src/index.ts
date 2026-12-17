import { appContext, log } from "./context";
import { handleCallbackAnswer } from "./http/callbackAnswer";
import { handleConnectAction } from "./http/connectAction";
import { notFound, type HttpEvent, type HttpResult } from "./http/common";
import { handlePhoto } from "./http/photo";
import { handlePlan } from "./http/plan";
import { handleStudyPdf } from "./http/studyPdf";
import { handleReports } from "./http/reports";
import { handleSms } from "./http/sms";
import { handleToken } from "./http/token";
import { handleVoice } from "./http/voice";
import { parseJob, runJob } from "./jobs/photo";
import { handleWs, type WsEvent, type WsResult } from "./ws/handler";

/**
 * One Lambda function serves everything:
 *   - API Gateway WebSocket routes ($connect, $default, $disconnect)
 *   - Function URL paths: POST /voice, POST /sms, POST /connect-action,
 *     POST /callback-answer, /token, /photo, /reports (the reviewer's)
 *   - its own asynchronous jobs (reading a texted photo) and due callbacks
 *     started by EventBridge Scheduler
 */
export async function handler(event: unknown): Promise<WsResult | HttpResult | void> {
  const e = event as Record<string, any> | null;
  try {
    if (e && "kopalloJob" in e) {
      const job = parseJob(e.kopalloJob);
      if (job) await runJob(appContext(), job);
      return;
    }
    if (e?.requestContext?.routeKey && e.requestContext.connectionId) {
      return await handleWs(appContext(), e as WsEvent);
    }
    if (e?.requestContext?.http) {
      return await routeHttp(e as HttpEvent);
    }
    return { statusCode: 400 };
  } catch (err) {
    log("unhandled_error", { error: err instanceof Error ? `${err.name}: ${err.message.slice(0, 200)}` : "unknown" });
    return { statusCode: 500 };
  }
}

async function routeHttp(event: HttpEvent): Promise<HttpResult> {
  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/\/+$/, "") || "/";
  if (path === "/token") return handleToken(appContext(), event);
  if (path === "/photo") return handlePhoto(appContext(), event);
  if (path === "/reports" || path.startsWith("/reports/")) return handleReports(appContext(), event);
  if (path.startsWith("/p/")) return handlePlan(appContext(), event);
  if (path.startsWith("/s/")) return handleStudyPdf(appContext(), event);
  if (method !== "POST") return notFound();
  switch (path) {
    case "/voice":
      return handleVoice(appContext(), event);
    case "/sms":
      return handleSms(appContext(), event);
    case "/connect-action":
      return handleConnectAction(appContext(), event);
    case "/callback-answer":
      return handleCallbackAnswer(appContext(), event);
    default:
      return notFound();
  }
}
