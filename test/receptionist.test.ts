import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import type { HttpEvent } from "../src/http/common";
import { handleReports } from "../src/http/reports";
import { handleWs } from "../src/ws/handler";
import { runTurn } from "../src/tutor/turn";
import { whenWords } from "../src/features/memory";
import { helpLinesFor } from "../src/features/helpLines";
import { cleanReportText, spokenReference, validReference } from "../src/features/reports";
import { CHECK_REPORT_TOOL, FORGET_TOOL, LOG_TOOL, READ_LOG_TOOL, REMEMBER_TOOL, REPORT_TOOL } from "../src/features/tools";
import { ACCOUNT_SID, makeContext, scriptedStream, spoken, testConfig } from "./fakes";

const ZA_LINE = "+27100000000";
const US_LINE = "+15550001111";
const LEARNER = "+27821234567";
const JUDGE = "+14155550123";
// Wednesday 20 January 2027, 10:00 in Johannesburg (08:00 UTC).
const T0 = Date.UTC(2027, 0, 20, 8, 0);
const DAY = 86_400_000;
const REVIEW_CODE = "r".repeat(40);

function setup(t: ReturnType<typeof makeContext>, connectionId: string, msg: Record<string, string>) {
  return handleWs(t.ctx, {
    requestContext: { routeKey: "$default", connectionId },
    headers: {},
    body: JSON.stringify({ type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", ...msg }),
  } as any);
}

async function onCall(opts: { cfg?: ReturnType<typeof testConfig>; now?: () => number; learner?: string; line?: string; conn?: string } = {}) {
  const t = makeContext({ cfg: opts.cfg ?? testConfig({ memoryDays: 30, reportReviewCode: REVIEW_CODE }), now: opts.now ?? (() => T0) });
  return join(t, opts.conn ?? "c1", opts.learner ?? LEARNER, opts.line ?? ZA_LINE);
}

async function join(t: ReturnType<typeof makeContext>, conn: string, learner: string, line: string) {
  await t.store.createCall(conn, T0);
  await setup(t, conn, { from: learner, to: line, callSid: `CA-${conn}` });
  const state = (await t.store.getCall(conn))!;
  const run = (name: string, input: unknown) => t.ctx.turn.tools!(conn, state, name, input);
  return { t, state, run };
}

function reviewRequest(method: "GET" | "POST", path: string, code?: string): HttpEvent {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: code ? { "x-kopallo-review": code } : {},
    isBase64Encoded: false,
    requestContext: { http: { method, path, sourceIp: "198.51.100.9" } } as any,
  } as HttpEvent;
}

describe("doing the work out loud", () => {
  it("says the words before a tool call before the tool runs", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = makeContext();
    let framesWhenToolRan = -1;
    const replies = scriptedStream(
      [
        {
          deltas: ["Let me check that working"],
          message: {
            content: [
              { type: "text", text: "Let me check that working", citations: null },
              { type: "tool_use", id: "toolu_1", name: "check_working", input: { lines: ["2x = 4", "x = 2"] }, caller: { type: "direct" } } as any,
            ],
            stop_reason: "tool_use",
          },
        },
        { deltas: ["Both lines are right."], message: { content: [{ type: "text", text: "Both lines are right.", citations: null }], stop_reason: "end_turn" } },
      ],
      calls,
    );
    t.ctx.turn.stream = async (params, onText, signal) => {
      if (calls.length === 1) framesWhenToolRan = t.sent.length;
      return replies(params, onText, signal);
    };
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "two x is four so x is two", "t1");
    expect(await runTurn(t.ctx.turn, "c1", "t1")).toBe("answered");
    const frames = spoken(t.sent);
    expect(frames[0].token).toBe("Let me check that working ");
    // The phrase was sent before the second request, i.e. before the result came back.
    expect(framesWhenToolRan).toBe(1);
    expect(frames.map((f) => f.token).join("")).toBe("Let me check that working Both lines are right.");
  });

  it("fills the silence with what it's doing when Claude says nothing first", async () => {
    const t = makeContext({ cfg: testConfig({ memoryDays: 30 }) });
    t.ctx.turn.stream = scriptedStream([
      {
        deltas: [],
        message: {
          content: [{ type: "tool_use", id: "toolu_1", name: REPORT_TOOL, input: {}, caller: { type: "direct" } } as any],
          stop_reason: "tool_use",
        },
      },
      { deltas: ["Sorry, could you tell me again?"], message: { content: [{ type: "text", text: "Sorry, could you tell me again?", citations: null }], stop_reason: "end_turn" } },
    ]);
    await t.store.createCall("c1", Date.now());
    await t.store.enqueue("c1", "please file it", "t1");
    await runTurn(t.ctx.turn, "c1", "t1");
    expect(spoken(t.sent)[0].token).toBe("One moment, I'm filing your report. ");
  });
});

describe("study log", () => {
  it("logs what was covered, with the learner's yes, and reads it back on the next call", async () => {
    let now = T0;
    const { t, run } = await onCall({ now: () => now });
    expect((await run(LOG_TOOL, { topic: "factorising quadratics", result: "got stuck on the signs" })).content).toContain("Logged");
    await run(REMEMBER_TOOL, { mistake: "Dropped the minus sign", practise: "Factorise x^2 - 5x + 6" });

    // Six days later, a new call from the same phone.
    now = T0 + 6 * DAY;
    await t.store.createCall("c2", now);
    await setup(t, "c2", { from: LEARNER, to: ZA_LINE, callSid: "CA2" });
    const note = (await t.store.getCall("c2"))!.carry;
    expect(note).toContain("agreed on Wednesday (6 days ago) to a study log");
    expect(note).toContain("1. on Wednesday (6 days ago): factorising quadratics, got stuck on the signs.");
    expect(note).toContain("Dropped the minus sign Practise: Factorise x^2 - 5x + 6");

    const state2 = (await t.store.getCall("c2"))!;
    const run2 = (name: string, input: unknown) => t.ctx.turn.tools!("c2", state2, name, input);
    await run2(LOG_TOOL, { topic: "simultaneous equations", result: "solved two on their own" });
    const read = (await run2(READ_LOG_TOOL, {})).content;
    expect(read).toContain("1. today: simultaneous equations, solved two on their own. 2. on Wednesday (6 days ago): factorising quadratics");

    // No number in the keys or the log.
    expect(JSON.stringify([...t.store.records])).not.toContain("821234567");
    now += DAY;
    expect((await run2(FORGET_TOOL, {})).content).toContain("no longer keeps");
    expect((await run2(READ_LOG_TOOL, {})).content).toContain("no study log");
  });

  it("refuses personal details and website calls, and is off when memory is off", async () => {
    const { run } = await onCall();
    expect((await run(LOG_TOOL, { topic: "call me on 082 123 4567", result: "ok" })).isError).toBe(true);
    const web = await onCall({ learner: "client:web-0123456789abcdef", line: "" });
    expect((await web.run(LOG_TOOL, { topic: "fractions", result: "fine" })).isError).toBe(true);
    const off = await onCall({ cfg: testConfig({ memoryDays: 0 }) });
    expect((await off.run(READ_LOG_TOOL, {})).isError).toBe(true);
    expect(off.state.carry).toContain("the study log is off");
  });

  it("asks first when a learner has no log yet", async () => {
    const { state } = await onCall();
    expect(state.carry).toContain("this learner has no study log");
  });

  it("says how long ago a day was, in the learner's words", () => {
    const z = "Africa/Johannesburg";
    expect(whenWords("2027-01-20", T0, z)).toBe("today");
    expect(whenWords("2027-01-19", T0, z)).toBe("yesterday");
    expect(whenWords("2027-01-14", T0, z)).toBe("on Thursday (6 days ago)");
    expect(whenWords("2027-01-04", T0, z)).toBe("on Monday 4 January (16 days ago)");
  });
});

describe("anonymous bullying reports", () => {
  const report = {
    what_happened: "Two older learners take my lunch and push me every break.",
    where: "the school playground",
    when: "every day this week",
    in_danger_now: false,
  };

  it("files a report with a reference number and nothing that leads back to the caller", async () => {
    const { t, run } = await onCall();
    const r = await run(REPORT_TOOL, report);
    expect(r.isError).toBeUndefined();
    const ref = /Reference number ([0-9]{8})/.exec(r.content)![1];
    expect(r.content).toContain(spokenReference(ref));
    expect(r.content).toContain("an adult who looks after these reports reads these reports");

    const stored = JSON.stringify(t.store.records.get(`report#${ref}`));
    expect(stored).toContain("school playground");
    const call = (await t.store.getCall("c1"))!;
    for (const link of ["821234567", call.callerKey!, "CA-c1", "c1", ZA_LINE]) expect(stored).not.toContain(link);
    expect(t.logs.find((l) => l.event === "report_filed")!.detail).toEqual({ urgent: false });
  });

  it("limits reports on one call, and the limit goes with the call", async () => {
    const { t, run } = await onCall();
    expect((await run(REPORT_TOOL, report)).isError).toBeUndefined();
    expect((await run(REPORT_TOOL, report)).isError).toBeUndefined();
    expect((await run(REPORT_TOOL, report)).content).toContain("No more reports");
    await handleWs(t.ctx, { requestContext: { routeKey: "$disconnect", connectionId: "c1" } } as any);
    expect([...t.store.callCounts.keys()]).toEqual([]);
  });

  it("rejects phone numbers and links in a report, and reports that are switched off", async () => {
    const { run } = await onCall();
    expect((await run(REPORT_TOOL, { ...report, what_happened: "He keeps texting me from 0821234567" })).content).toContain("INVALID_INPUT");
    expect((await run(REPORT_TOOL, { ...report, in_danger_now: "yes" })).content).toContain("INVALID_INPUT");
    const off = await onCall({ cfg: testConfig({ reportDays: 0, reportReviewCode: REVIEW_CODE }) });
    expect((await off.run(REPORT_TOOL, report)).isError).toBe(true);
    expect(off.state.carry).toContain("anonymous reports are not available");
    // With no review code nobody could read a report, so none is offered.
    const unread = await onCall({ cfg: testConfig() });
    expect((await unread.run(REPORT_TOOL, report)).isError).toBe(true);
    expect(unread.state.carry).toContain("anonymous reports are not available");
  });

  it("emails the adult only the reference and whether it's urgent", async () => {
    const cfg = testConfig({ reportReviewCode: REVIEW_CODE, reportNotifyEmail: "safety@school.example", reportFromEmail: "kopallo@school.example" });
    const { t, run } = await onCall({ cfg });
    const r = await run(REPORT_TOOL, { ...report, in_danger_now: true });
    expect(r.content).toContain("emergency number");
    const [mail] = t.portLog.emails;
    expect(mail.to).toBe("safety@school.example");
    expect(mail.subject).toMatch(/^URGENT: New Kopallo report [0-9]{8}$/);
    expect(mail.body).not.toContain("playground");
    expect(mail.body).not.toContain("lunch");
  });

  it("lets the reviewer read reports and mark them read, and the learner hear that", async () => {
    const cfg = testConfig({ reportReviewCode: REVIEW_CODE });
    const { t, run } = await onCall({ cfg });
    const ref = /Reference number ([0-9]{8})/.exec((await run(REPORT_TOOL, report)).content)![1];
    await run(REPORT_TOOL, { ...report, in_danger_now: true, where: "the bus" });

    expect((await handleReports(t.ctx, reviewRequest("GET", "/reports"))).statusCode).toBe(403);
    expect((await handleReports(t.ctx, reviewRequest("GET", "/reports", "wrong".repeat(8)))).statusCode).toBe(403);
    const list = JSON.parse((await handleReports(t.ctx, reviewRequest("GET", "/reports", REVIEW_CODE))).body as string).reports;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ urgent: true, where: "the bus", seenOn: null, via: "phone", filedOn: "2027-01-20" });

    expect((await run(CHECK_REPORT_TOOL, { reference: ref })).content).toContain("hasn't been read yet");
    const seen = await handleReports(t.ctx, reviewRequest("POST", `/reports/${ref}/seen`, REVIEW_CODE));
    expect(seen.statusCode).toBe(200);
    expect((await run(CHECK_REPORT_TOOL, { reference: `${ref.slice(0, 4)} ${ref.slice(4)}` })).content).toContain("was read by");
    expect((await run(CHECK_REPORT_TOOL, { reference: "12345678" })).content).toContain("No report has that number");
    expect((await handleReports(t.ctx, reviewRequest("POST", "/reports/12345678/seen", REVIEW_CODE))).statusCode).toBe(404);
  });

  it("keeps the reviewer endpoint closed until a review code is set", async () => {
    const { t } = await onCall({ cfg: testConfig() });
    expect((await handleReports(t.ctx, reviewRequest("GET", "/reports", REVIEW_CODE))).statusCode).toBe(404);
  });

  it("reads and checks reference numbers", () => {
    expect(spokenReference("48273105")).toBe("four eight two seven, three one zero five");
    expect(validReference("4827 3105")).toBe("48273105");
    expect(validReference("0827 3105")).toBeNull();
    expect(validReference("4827")).toBeNull();
    expect(cleanReportText("see www.example.com", 100)).toBeNull();
  });
});

describe("help lines for the learner's country", () => {
  it("gives South African, North American or ask-first numbers", async () => {
    expect(helpLinesFor(LEARNER)!.child).toContain("Childline on one one six");
    expect(helpLinesFor(JUDGE)!.crisis).toContain("nine eight eight");
    expect(helpLinesFor("client:web-1")).toBeNull();

    const za = await onCall();
    expect(za.state.carry).toContain("calling from South Africa");
    const us = await onCall({ learner: JUDGE, line: US_LINE });
    expect(us.state.carry).toContain("the emergency number is nine one one");
    const web = await onCall({ learner: "client:web-0123456789abcdef", line: "" });
    expect(web.state.carry).toContain("ask which country they're in");
  });
});

describe("report settings", () => {
  it("has safe defaults and rejects a short review code, half an email setup or odd receiver words", async () => {
    const { loadConfig } = await import("../src/config");
    const env = {
      PUBLIC_BASE_URL: "https://abc.lambda-url.us-east-1.on.aws",
      WS_URL: "wss://ws.execute-api.us-east-1.amazonaws.com/prod",
      TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
      TWILIO_AUTH_TOKEN: "t",
      TABLE_NAME: "kopallo-voice",
      CALLER_HASH_SECRET: "s".repeat(32),
    };
    const saved = { ...process.env };
    try {
      for (const k of Object.keys(process.env)) if (k.startsWith("REPORT_")) delete process.env[k];
      Object.assign(process.env, env);
      const c = loadConfig();
      expect([c.reportDays, c.reportReviewCode, c.reportNotifyEmail, c.maxReportsPerDay]).toEqual([90, null, null, 100]);
      process.env.REPORT_RECEIVER = "Ms Dlamini, the school counsellor";
      expect(loadConfig().reportReceiver).toBe("Ms Dlamini, the school counsellor");
      process.env.REPORT_RECEIVER = "<script>";
      expect(() => loadConfig()).toThrow(/REPORT_RECEIVER/);
      delete process.env.REPORT_RECEIVER;
      process.env.REPORT_REVIEW_CODE = "short";
      expect(() => loadConfig()).toThrow(/REPORT_REVIEW_CODE/);
      delete process.env.REPORT_REVIEW_CODE;
      process.env.REPORT_NOTIFY_EMAIL = "safety@school.example";
      expect(() => loadConfig()).toThrow(/REPORT_FROM_EMAIL/);
      process.env.REPORT_FROM_EMAIL = "not an email";
      expect(() => loadConfig()).toThrow(/REPORT_FROM_EMAIL/);
    } finally {
      process.env = saved;
    }
  });
});
