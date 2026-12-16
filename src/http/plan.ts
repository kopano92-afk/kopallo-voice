import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { PLAN_TOKEN, planIcs, planPage, readPlan, stoppedPage } from "../features/planPage";
import { cancelReminder, hasReminders } from "../features/studyPack";
import { json, notFound, type HttpEvent, type HttpResult } from "./common";

const REQUESTS_PER_IP_PER_HOUR = 60;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
};

function htmlResult(body: string, status = 200): HttpResult {
  return {
    statusCode: status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
    body,
  };
}

/**
 * The learner's plan page, reached by the link in their study pack text.
 *
 *   GET  /p/<token>               the plan, calendar links and a stop button
 *   GET  /p/<token>/calendar.ics  the plan as a calendar file
 *   POST /p/<token>/stop          stops the reminder texts
 *
 * A wrong or expired token gets 404. Each address is limited per hour.
 */
export async function handlePlan(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  const m = /^\/p\/([^/]+)(\/calendar\.ics|\/stop)?$/.exec(event.rawPath.replace(/\/+$/, ""));
  if (!m || !PLAN_TOKEN.test(m[1])) return notFound();
  const [, token, action] = m;
  const method = event.requestContext.http.method;

  const now = ctx.turn.now();
  const ipKey = callerKey(cfg.callerHashSecret, `ip:${event.requestContext.http.sourceIp}`);
  const hour = new Date(now).toISOString().slice(0, 13);
  if (!(await store.countWithin(`planip#${ipKey}#${hour}`, REQUESTS_PER_IP_PER_HOUR, Math.floor(now / 1000) + 2 * 3600))) {
    return json(429, { error: "Too many requests. Try again later." });
  }

  const deps = { cfg, store, now: ctx.turn.now, log: ctx.turn.log, ports: ctx.ports, newId: ctx.newId };
  const plan = await readPlan(deps, token);
  if (!plan) return notFound();

  if (!action && method === "GET") {
    ctx.turn.log("plan_page_opened");
    return htmlResult(planPage(token, plan, await hasReminders(deps, plan.callerKey), now));
  }
  if (action === "/calendar.ics" && method === "GET") {
    ctx.turn.log("plan_calendar_opened");
    return {
      statusCode: 200,
      headers: { ...SECURITY_HEADERS, "content-type": "text/calendar; charset=utf-8", "content-disposition": 'attachment; filename="kopallo-plan.ics"' },
      body: planIcs(token, plan.events.filter((e) => e.at > now), now),
    };
  }
  if (action === "/stop" && method === "POST") {
    await cancelReminder(deps, plan.callerKey);
    ctx.turn.log("reminders_stopped_on_page");
    return htmlResult(stoppedPage());
  }
  return notFound();
}
