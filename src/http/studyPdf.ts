import type { AppContext } from "../context";
import { callerKey } from "../callerKey";
import { PDF_TOKEN, readPack, renderPack } from "../features/studyPdf";
import { json, notFound, type HttpEvent, type HttpResult } from "./common";

const REQUESTS_PER_IP_PER_HOUR = 60;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
};

/**
 * A learner's study PDF, reached by the private link Kopallo texted them.
 *
 *   GET /s/<token>   the PDF, drawn from the saved pack
 *
 * The token is 16 random bytes; only its hash is stored. A wrong or expired
 * token gets 404, and each address is limited per hour, like the plan page.
 */
export async function handleStudyPdf(ctx: AppContext, event: HttpEvent): Promise<HttpResult> {
  const { cfg, store } = ctx;
  const m = /^\/s\/([^/]+)$/.exec(event.rawPath.replace(/\/+$/, ""));
  if (!m || !PDF_TOKEN.test(m[1]) || event.requestContext.http.method !== "GET") return notFound();

  const now = ctx.turn.now();
  const ipKey = callerKey(cfg.callerHashSecret, `ip:${event.requestContext.http.sourceIp}`);
  const hour = new Date(now).toISOString().slice(0, 13);
  if (!(await store.countWithin(`pdfip#${ipKey}#${hour}`, REQUESTS_PER_IP_PER_HOUR, Math.floor(now / 1000) + 2 * 3600))) {
    return json(429, { error: "Too many requests. Try again later." });
  }

  const pack = await readPack({ store, now: ctx.turn.now }, m[1]);
  if (!pack) return notFound();
  const pdf = await renderPack(pack);
  ctx.turn.log("pdf_opened", { questions: pack.questions.length, version: pack.version, bytes: pdf.length });
  return {
    statusCode: 200,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "application/pdf",
      "content-disposition": 'inline; filename="kopallo-study-pack.pdf"',
    },
    body: Buffer.from(pdf).toString("base64"),
    isBase64Encoded: true,
  };
}
