import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { header } from "../twilio/signature";
import { listReports, markSeen, reportsOn } from "../features/reports";
import { json, notFound, sameSecret, type HttpEvent, type HttpResult } from "./common";

const REQUESTS_PER_IP_PER_HOUR = 60;

/**
 * The reviewer's way in to the anonymous reports. Off (404) unless
 * REPORT_REVIEW_CODE is set. Every request must send that code in the
 * X-Kopallo-Review header, and each address is limited per hour.
 *
 *   GET  /reports                  every live report, urgent unread ones first
 *   POST /reports/<reference>/seen marks one as read; the learner hears this
 *                                  if they call and ask about their report
 */
export async function handleReports(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  if (!reportsOn(cfg) || !cfg.reportReviewCode) return notFound();

  const now = ctx.turn.now();
  const ipKey = callerKey(cfg.callerHashSecret, `ip:${event.requestContext.http.sourceIp}`);
  const hour = new Date(now).toISOString().slice(0, 13);
  if (!(await store.countWithin(`review#${ipKey}#${hour}`, REQUESTS_PER_IP_PER_HOUR, Math.floor(now / 1000) + 2 * 3600))) {
    return json(429, { error: "Too many requests. Try again later." });
  }
  const code = header(event.headers, "x-kopallo-review") ?? "";
  if (!sameSecret(code, cfg.reportReviewCode)) {
    ctx.turn.log("review_refused");
    return json(403, { error: "Wrong review code" });
  }

  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/\/+$/, "");
  const deps = { cfg, store, now: ctx.turn.now };

  if (path === "/reports" && method === "GET") {
    const reports = await listReports(deps);
    ctx.turn.log("reports_listed", { count: reports.length });
    return json(200, { reports });
  }
  const m = /^\/reports\/([0-9]{8})\/seen$/.exec(path);
  if (m && method === "POST") {
    if (!(await markSeen(deps, m[1]))) return json(404, { error: "No report with that reference" });
    ctx.turn.log("report_seen");
    return json(200, { reference: m[1], seen: true });
  }
  return notFound();
}
