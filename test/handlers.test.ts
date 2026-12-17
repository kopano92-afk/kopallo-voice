import { describe, expect, it } from "vitest";
import twilio from "twilio";
import type { HttpEvent } from "../src/http/common";
import { handleVoice, DAILY_LIMIT_MESSAGE } from "../src/http/voice";
import { handleSms } from "../src/http/sms";
import { GOODBYE_TIME, handleConnectAction } from "../src/http/connectAction";
import { handleToken } from "../src/http/token";
import { handleWs } from "../src/ws/handler";
import { runJob } from "../src/jobs/photo";
import { callerKey } from "../src/callerKey";
import { escapeXml } from "../src/twilio/twiml";
import { photoNoteFor } from "../src/twilio/photoWay";
import { ACCOUNT_SID, AUTH_TOKEN, makeContext, scriptedStream, spoken, testConfig } from "./fakes";

const BASE = "https://abc123.lambda-url.us-east-1.on.aws";
const WS = "wss://ws123.execute-api.us-east-1.amazonaws.com/prod";

function twilioPost(path: string, params: Record<string, string>, sign = true): HttpEvent {
  const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, BASE + path, params);
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(sign ? { "x-twilio-signature": signature } : {}) },
    body: Buffer.from(new URLSearchParams(params).toString()).toString("base64"),
    isBase64Encoded: true,
    requestContext: { http: { method: "POST", path, sourceIp: "198.51.100.7" } } as any,
  } as HttpEvent;
}

const MEDIA = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/MM${"a".repeat(32)}/Media/ME${"b".repeat(32)}`;

describe("POST /voice", () => {
  it("answers a signed call with ConversationRelay TwiML", async () => {
    const t = makeContext();
    const res = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, CallSid: "CA1", From: "+27820000000" }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<ConversationRelay");
  });

  it("refuses unsigned requests and other accounts", async () => {
    const t = makeContext();
    expect((await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+1" }, false))).statusCode).toBe(403);
    expect((await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: "AC" + "f".repeat(32), From: "+1" }))).statusCode).toBe(403);
  });

  it("limits calls per caller per day", async () => {
    const t = makeContext({ cfg: testConfig({ maxCallsPerCallerPerDay: 1 }) });
    const ev = () => twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+27820000000" });
    expect((await handleVoice(t.ctx, ev())).body).toContain("<ConversationRelay");
    expect((await handleVoice(t.ctx, ev())).body).toContain(escapeXml(DAILY_LIMIT_MESSAGE));
    // The counter key holds a hash, never the number.
    expect([...t.store.counts.keys()].join()).not.toContain("27820000000");
  });

  it("doesn't count calls placed from our own account (a tester's outbound call)", async () => {
    const t = makeContext({ cfg: testConfig({ maxCallsPerCallerPerDay: 1 }) });
    const ev = () => twilioPost("/voice", { AccountSid: ACCOUNT_SID, Direction: "outbound-api", From: "+15550001111", To: "+27820000000" });
    for (let i = 0; i < 3; i++) expect((await handleVoice(t.ctx, ev())).body).toContain("<ConversationRelay");
    expect(t.logs.filter((l) => l.event === "call_limit_skipped")).toHaveLength(3);
  });

  it("hangs up an outbound call that Twilio's answering-machine check says a machine answered (live test 6)", async () => {
    const out = (answeredBy?: string) =>
      twilioPost("/voice", {
        AccountSid: ACCOUNT_SID,
        CallSid: "CA9",
        Direction: "outbound-api",
        From: "+15550001111",
        To: "+27820000000",
        ...(answeredBy ? { AnsweredBy: answeredBy } : {}),
      });
    for (const machine of ["machine_start", "machine_end_beep", "machine_end_silence", "machine_end_other", "fax"]) {
      const t = makeContext();
      const res = await handleVoice(t.ctx, out(machine));
      expect(res.body).toContain("<Hangup/>");
      expect(res.body).not.toContain("<ConversationRelay");
      expect(t.logs.find((l) => l.event === "outbound_machine")?.detail).toMatchObject({ answeredBy: machine });
    }
    // A person, an unsure answer, or no check at all: Kopallo answers.
    for (const other of ["human", "unknown", undefined]) {
      const t = makeContext();
      expect((await handleVoice(t.ctx, out(other))).body).toContain("<ConversationRelay");
      expect(t.logs.find((l) => l.event === "call_started")?.detail).toMatchObject({ answeredBy: other ?? null, built: "dev" });
    }
  });

  it("ignores AnsweredBy on a call someone rang in on", async () => {
    const t = makeContext();
    const res = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+27820000000", AnsweredBy: "machine_start" }));
    expect(res.body).toContain("<ConversationRelay");
  });
});

describe("two numbers on one Lambda", () => {
  const US = "+15550001111";
  const ZA = "+27100000000";
  const cfg = () => testConfig({ photoTextNumbers: [US] });

  it("offers texted photos only on the number listed in PHOTO_TEXT_NUMBERS", async () => {
    const t = makeContext({ cfg: cfg() });
    const us = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+15550000001", To: US }));
    expect(us.body).toContain(escapeXml("text me a photo of your working"));
    // A South African phone ringing the US number isn't offered texting: those texts often never arrive.
    const zaOnUs = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+27820000001", To: US }));
    expect(zaOnUs.body).not.toContain("photo");
    const za = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+27820000002", To: ZA }));
    expect(za.body).toContain("<ConversationRelay");
    expect(za.body).not.toContain("photo");
    const web = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "client:web-0123456789abcdef", To: "" }));
    expect(web.body).toContain(escapeXml("add a photo of your working on the page"));
  });

  it("tells the tutor at setup which photo route the call has", async () => {
    const t = makeContext({ cfg: cfg() });
    await t.store.createCall("c1", Date.now());
    await t.store.createCall("c2", Date.now());
    const setup = (connectionId: string, to: string, callSid: string) =>
      handleWs(t.ctx, {
        requestContext: { routeKey: "$default", connectionId },
        headers: {},
        body: JSON.stringify({ type: "setup", sessionId: "VX" + callSid, accountSid: ACCOUNT_SID, callSid, from: "+2782000000" + callSid.slice(-1), to }),
      } as any);
    await setup("c1", ZA, "CA1");
    await setup("c2", US, "CA2");
    expect((await t.store.getCall("c1"))!.carry.startsWith(photoNoteFor("none"))).toBe(true);
    // Both callers have South African numbers, so neither is offered texting.
    expect((await t.store.getCall("c2"))!.carry.startsWith(photoNoteFor("none"))).toBe(true);
    await t.store.createCall("c3", Date.now());
    await handleWs(t.ctx, {
      requestContext: { routeKey: "$default", connectionId: "c3" },
      headers: {},
      body: JSON.stringify({ type: "setup", sessionId: "VXCA3", accountSid: ACCOUNT_SID, callSid: "CA3", from: "+15550000003", to: US }),
    } as any);
    expect((await t.store.getCall("c3"))!.carry.startsWith(photoNoteFor("text"))).toBe(true);
    expect(photoNoteFor("none")).toContain("Never ask them to text or send a photo");
  });

  it("offers no photo route when photos are turned off", async () => {
    const t = makeContext({ cfg: testConfig({ maxPhotosPerCall: 0 }) });
    const res = await handleVoice(t.ctx, twilioPost("/voice", { AccountSid: ACCOUNT_SID, From: "+15550002222", To: US }));
    expect(res.body).not.toContain("photo");
  });
});

describe("WebSocket", () => {
  const wsEvent = (routeKey: string, body?: unknown, signature?: string) => ({
    requestContext: { routeKey, connectionId: "c1" },
    headers: signature ? { "X-Twilio-Signature": signature } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  it("accepts only a handshake Twilio signed for the wss URL", async () => {
    const t = makeContext();
    expect((await handleWs(t.ctx, wsEvent("$connect", undefined, "bad"))).statusCode).toBe(403);
    expect(t.store.calls.size).toBe(0);
    const sig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, WS, {});
    expect((await handleWs(t.ctx, wsEvent("$connect", undefined, sig))).statusCode).toBe(200);
    expect(t.store.calls.has("c1")).toBe(true);
  });

  it("runs a whole call: setup, a prompt answered, an interruption, hang-up", async () => {
    const t = makeContext({
      stream: scriptedStream([
        { deltas: ["Sure, read me the first line."], message: { content: [{ type: "text", text: "Sure, read me the first line.", citations: null }], stop_reason: "end_turn" } },
      ]),
    });
    const sig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, WS, {});
    await handleWs(t.ctx, wsEvent("$connect", undefined, sig));
    await handleWs(t.ctx, wsEvent("$default", { type: "setup", sessionId: "VX1", accountSid: ACCOUNT_SID, callSid: "CA1", from: "+27820000000", to: "+15550001111" }));
    const key = callerKey(t.ctx.cfg.callerHashSecret, "+27820000000");
    expect(await t.store.findConnectionForCaller(key)).toBe("c1");

    await handleWs(t.ctx, wsEvent("$default", { type: "prompt", voicePrompt: "can you help with my homework", last: true }));
    expect(spoken(t.sent).map((f) => f.token).join("")).toBe("Sure, read me the first line.");

    await handleWs(t.ctx, wsEvent("$default", { type: "interrupt", utteranceUntilInterrupt: "Sure, read", durationUntilInterruptMs: 700 }));
    expect((await t.store.getCall("c1"))!.heardNote).toBe("Sure, read");

    await handleWs(t.ctx, wsEvent("$disconnect"));
    expect(t.store.calls.size).toBe(0);
    expect(await t.store.findConnectionForCaller(key)).toBeNull();
  });

  it("ignores a setup message from another account", async () => {
    const t = makeContext();
    await t.store.createCall("c1", Date.now());
    await handleWs(t.ctx, wsEvent("$default", { type: "setup", sessionId: "VX1", accountSid: "AC" + "f".repeat(32), callSid: "CA1", from: "+1" }));
    expect((await t.store.getCall("c1"))!.callSid).toBeNull();
  });
});

describe("POST /sms (photo during a call)", () => {
  async function onCall() {
    const t = makeContext({
      reading: { readable: true, lines: ["2x + 3 = 7", "2x = 10"] },
      stream: scriptedStream([
        { deltas: ["I can see your photo."], message: { content: [{ type: "text", text: "I can see your photo.", citations: null }], stop_reason: "end_turn" } },
      ]),
    });
    await t.store.createCall("c1", Date.now());
    await t.store.linkCaller(callerKey(t.ctx.cfg.callerHashSecret, "+27820000000"), "c1", Math.floor(Date.now() / 1000) + 600);
    return t;
  }
  const photo = (extra: Record<string, string> = {}) =>
    twilioPost("/sms", { AccountSid: ACCOUNT_SID, From: "+27820000000", NumMedia: "1", MediaUrl0: MEDIA, MediaContentType0: "image/jpeg", ...extra });

  it("starts a photo job for a caller who is on a call, and texts nothing back", async () => {
    const t = await onCall();
    const res = await handleSms(t.ctx, photo());
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    expect(t.jobs).toEqual([{ kind: "photo", connectionId: "c1", mediaUrl: MEDIA }]);
  });

  it("ignores texts from people not on a call, other hosts and non-images", async () => {
    const t = await onCall();
    await handleSms(t.ctx, photo({ From: "+27830000000" }));
    await handleSms(t.ctx, photo({ MediaUrl0: MEDIA.replace("api.twilio.com", "evil.example") }));
    await handleSms(t.ctx, photo({ MediaContentType0: "application/pdf" }));
    expect(t.jobs).toEqual([]);
    expect((await handleSms(t.ctx, twilioPost("/sms", { AccountSid: ACCOUNT_SID, From: "+1" }, false))).statusCode).toBe(403);
  });

  it("caps photos per call", async () => {
    const t = await onCall();
    for (let i = 0; i < 3; i++) await handleSms(t.ctx, photo());
    expect(t.jobs.map((j) => j.kind)).toEqual(["photo", "photo", "photo-limit"]);
  });

  it("the job reads the photo, checks it and the tutor talks it through", async () => {
    const t = await onCall();
    await runJob(t.ctx, { kind: "photo", connectionId: "c1", mediaUrl: MEDIA });
    expect(spoken(t.sent).map((f) => f.token).join("")).toBe("I can see your photo.");
    const first = (await t.store.getCall("c1"))!.history[0] as any;
    const note: string = first.content[0].text;
    expect(note).toContain("1. 2x + 3 = 7");
    expect(note).toContain('"firstWrongLine":2');
  });
});

describe("POST /connect-action", () => {
  it("says goodbye when the tutor ended the call at the time limit", async () => {
    const t = makeContext();
    const res = await handleConnectAction(
      t.ctx,
      twilioPost("/connect-action", { AccountSid: ACCOUNT_SID, CallSid: "CA1", SessionStatus: "ended", HandoffData: JSON.stringify({ reason: "time-limit" }) }),
    );
    expect(res.body).toContain(escapeXml(GOODBYE_TIME));
    expect(res.body).toContain("<Hangup/>");
  });
});

describe("/token (browser calling)", () => {
  const tokenCfg = testConfig({
    twilioApiKeySid: "SK" + "1".repeat(32),
    twilioApiKeySecret: "secret-value",
    twimlAppSid: "AP" + "2".repeat(32),
    tokenAccessCode: "letmein-123",
    allowedOrigin: "https://kopallo.example",
  });
  const req = (method: string, headers: Record<string, string>): HttpEvent =>
    ({
      rawPath: "/token",
      rawQueryString: "",
      headers,
      requestContext: { http: { method, path: "/token", sourceIp: "198.51.100.7" } },
    }) as unknown as HttpEvent;

  it("is off unless configured", async () => {
    const t = makeContext();
    expect((await handleToken(t.ctx, req("POST", {}))).statusCode).toBe(404);
  });

  it("needs the access code and returns an outgoing-only voice token", async () => {
    const t = makeContext({ cfg: tokenCfg });
    expect((await handleToken(t.ctx, req("POST", { "x-kopallo-access": "wrong" }))).statusCode).toBe(403);
    const res = await handleToken(t.ctx, req("POST", { "x-kopallo-access": "letmein-123", origin: "https://kopallo.example" }));
    expect(res.statusCode).toBe(200);
    expect(res.headers!["access-control-allow-origin"]).toBe("https://kopallo.example");
    const jwt = JSON.parse(res.body!).token as string;
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    expect(payload.grants.voice.outgoing.application_sid).toBe("AP" + "2".repeat(32));
    expect(payload.grants.voice.incoming).toBeUndefined();
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
  });

  it("answers the CORS preflight only for the allowed origin", async () => {
    const t = makeContext({ cfg: tokenCfg });
    const ok = await handleToken(t.ctx, req("OPTIONS", { origin: "https://kopallo.example" }));
    expect(ok.statusCode).toBe(204);
    expect(ok.headers!["access-control-allow-origin"]).toBe("https://kopallo.example");
    const other = await handleToken(t.ctx, req("OPTIONS", { origin: "https://evil.example" }));
    expect(other.headers!["access-control-allow-origin"]).toBeUndefined();
  });

  it("limits requests per address", async () => {
    const t = makeContext({ cfg: tokenCfg });
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await handleToken(t.ctx, req("POST", { "x-kopallo-access": "wrong" }))).statusCode!;
    expect(last).toBe(429);
  });
});

import { handlePhoto } from "../src/http/photo";
import { verifyVoiceToken } from "../src/http/voiceToken";

describe("/photo (photo from the website during a browser call)", () => {
  const cfg = testConfig({
    twilioApiKeySid: "SK" + "1".repeat(32),
    twilioApiKeySecret: "secret-value",
    twimlAppSid: "AP" + "2".repeat(32),
    tokenAccessCode: "letmein-123",
    allowedOrigin: "https://kopallo.example",
  });
  const ev = (method: string, headers: Record<string, string>, body?: Buffer, path = "/photo"): HttpEvent =>
    ({
      rawPath: path,
      rawQueryString: "",
      headers,
      body: body?.toString("base64"),
      isBase64Encoded: true,
      requestContext: { http: { method, path, sourceIp: "198.51.100.7" } },
    }) as unknown as HttpEvent;

  async function browserCall() {
    const t = makeContext({
      cfg,
      reading: { readable: true, lines: ["x^2 = 9", "x = 3 or x = -3"] },
      stream: scriptedStream([
        { deltas: ["Both answers are right."], message: { content: [{ type: "text", text: "Both answers are right.", citations: null }], stop_reason: "end_turn" } },
      ]),
    });
    const tok = await handleToken(t.ctx, ev("POST", { "x-kopallo-access": "letmein-123" }, undefined, "/token"));
    const token = JSON.parse(tok.body!).token as string;
    const identity = verifyVoiceToken(token, {
      apiKeySid: cfg.twilioApiKeySid!,
      apiKeySecret: cfg.twilioApiKeySecret!,
      accountSid: cfg.twilioAccountSid,
      nowSeconds: Math.floor(Date.now() / 1000),
    })!;
    expect(identity).toMatch(/^web-[0-9a-f]{16}$/);
    // As ConversationRelay's setup message would do for a browser call:
    await t.store.createCall("c9", Date.now());
    await t.store.linkCaller(callerKey(cfg.callerHashSecret, `client:${identity}`), "c9", Math.floor(Date.now() / 1000) + 600);
    return { t, token };
  }

  it("reads the photo and the tutor talks it through on that call", async () => {
    const { t, token } = await browserCall();
    const res = await handlePhoto(t.ctx, ev("POST", { authorization: `Bearer ${token}`, "content-type": "image/jpeg" }, Buffer.from([1, 2, 3])));
    expect(res.statusCode).toBe(200);
    expect(spoken(t.sent).map((f) => f.token).join("")).toBe("Both answers are right.");
  });

  it("refuses without a valid token, with a forged one, or when not on a call", async () => {
    const { t, token } = await browserCall();
    const img = Buffer.from([1, 2, 3]);
    expect((await handlePhoto(t.ctx, ev("POST", { "content-type": "image/png" }, img))).statusCode).toBe(401);
    const [h, p] = token.split(".");
    const forged = `${h}.${p}.${Buffer.from("x".repeat(32)).toString("base64url")}`;
    expect((await handlePhoto(t.ctx, ev("POST", { authorization: `Bearer ${forged}`, "content-type": "image/png" }, img))).statusCode).toBe(401);
    expect((await handlePhoto(t.ctx, ev("POST", { authorization: `Bearer ${token}`, "content-type": "application/pdf" }, img))).statusCode).toBe(415);
    await t.store.deleteCall("c9");
    t.store.callers.clear();
    expect((await handlePhoto(t.ctx, ev("POST", { authorization: `Bearer ${token}`, "content-type": "image/png" }, img))).statusCode).toBe(409);
  });

  it("rejects an expired token", () => {
    expect(
      verifyVoiceToken("a.b.c", { apiKeySid: "SK", apiKeySecret: "s", accountSid: ACCOUNT_SID, nowSeconds: 0 }),
    ).toBeNull();
  });
});
