import { describe, expect, it } from "vitest";
import twilio from "twilio";
import { header, validTwilioSignature } from "../src/twilio/signature";
import { conversationRelayTwiml, escapeXml, sayAndHangUp } from "../src/twilio/twiml";
import { endSession, parseIncoming, textToken } from "../src/twilio/messages";
import { AUTH_TOKEN, testConfig } from "./fakes";

describe("Twilio signatures", () => {
  it("matches the official library for a webhook with form parameters", () => {
    const url = "https://abc123.lambda-url.us-east-1.on.aws/voice";
    const params = { CallSid: "CA1", From: "+27820000000", To: "+15550001111", AccountSid: "AC1" };
    const sig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, params);
    expect(validTwilioSignature(AUTH_TOKEN, url, params, sig)).toBe(true);
    expect(twilio.validateRequest(AUTH_TOKEN, sig, url, params)).toBe(true);
  });

  it("matches the official library for the WebSocket handshake (wss URL, no parameters)", () => {
    const url = "wss://ws123.execute-api.us-east-1.amazonaws.com/prod";
    const sig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, {});
    expect(validTwilioSignature(AUTH_TOKEN, url, {}, sig)).toBe(true);
    // Signing the https form of the URL is a common mistake and must fail.
    const httpsSig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, url.replace("wss://", "https://"), {});
    expect(validTwilioSignature(AUTH_TOKEN, url, {}, httpsSig)).toBe(false);
  });

  it("refuses a missing, wrong or tampered signature", () => {
    const url = "https://abc123.lambda-url.us-east-1.on.aws/sms";
    const params = { From: "+27820000000", Body: "hi" };
    const sig = twilio.getExpectedTwilioSignature(AUTH_TOKEN, url, params);
    expect(validTwilioSignature(AUTH_TOKEN, url, params, null)).toBe(false);
    expect(validTwilioSignature("other-token", url, params, sig)).toBe(false);
    expect(validTwilioSignature(AUTH_TOKEN, url, { ...params, Body: "changed" }, sig)).toBe(false);
  });

  it("reads headers whatever their case", () => {
    expect(header({ "X-Twilio-Signature": "abc" }, "x-twilio-signature")).toBe("abc");
    expect(header(undefined, "x")).toBeNull();
  });
});

describe("TwiML", () => {
  it("hands the call to ConversationRelay with interruptions on and the action URL set", () => {
    const xml = conversationRelayTwiml(testConfig());
    expect(xml).toContain('<Connect action="https://abc123.lambda-url.us-east-1.on.aws/connect-action">');
    expect(xml).toContain('url="wss://ws123.execute-api.us-east-1.amazonaws.com/prod"');
    expect(xml).toContain('interruptible="any"');
    expect(xml).toContain('welcomeGreetingInterruptible="any"');
    expect(xml).toContain('echoPromptFiltering="false"');
    expect(conversationRelayTwiml(testConfig({ echoFilter: true }))).toContain('echoPromptFiltering="true"');
    expect(xml).not.toContain("ttsProvider");
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><Response>')).toBe(true);
  });

  it("adds voice settings only when configured, escaped", () => {
    const xml = conversationRelayTwiml(testConfig({ ttsProvider: "Google", voice: 'en-ZA-Standard-A"' }));
    expect(xml).toContain('ttsProvider="Google"');
    expect(xml).toContain('voice="en-ZA-Standard-A&quot;"');
  });

  it("escapes text", () => {
    expect(escapeXml(`<a & 'b'>`)).toBe("&lt;a &amp; &apos;b&apos;&gt;");
    expect(sayAndHangUp("x < y")).toContain("<Say>x &lt; y</Say><Hangup/>");
  });
});

describe("ConversationRelay messages", () => {
  it("parses setup, prompt and interrupt", () => {
    const setup = parseIncoming(
      JSON.stringify({ type: "setup", sessionId: "VX1", accountSid: "AC1", callSid: "CA1", from: "+2782", to: "+1555", customParameters: { a: "b" } }),
    );
    expect(setup).toMatchObject({ type: "setup", callSid: "CA1", from: "+2782", customParameters: { a: "b" } });
    expect(parseIncoming(JSON.stringify({ type: "prompt", voicePrompt: "two x equals four", last: true }))).toMatchObject({
      type: "prompt",
      voicePrompt: "two x equals four",
      last: true,
    });
    expect(parseIncoming(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Well done", durationUntilInterruptMs: 900 }))).toMatchObject({
      type: "interrupt",
      utteranceUntilInterrupt: "Well done",
    });
  });

  it("drops anything malformed", () => {
    expect(parseIncoming("not json")).toBeNull();
    expect(parseIncoming(JSON.stringify({ type: "setup" }))).toBeNull();
    expect(parseIncoming(JSON.stringify({ type: "nope" }))).toBeNull();
    expect(parseIncoming("x".repeat(70_000))).toBeNull();
  });

  it("caps long text", () => {
    const m = parseIncoming(JSON.stringify({ type: "prompt", voicePrompt: "a".repeat(5000), last: true }));
    expect(m && m.type === "prompt" && m.voicePrompt.length).toBe(2000);
  });

  it("builds outgoing frames", () => {
    expect(JSON.parse(textToken("Hi", false))).toEqual({ type: "text", token: "Hi", last: false });
    const end = JSON.parse(endSession("time-limit"));
    expect(end.type).toBe("end");
    expect(JSON.parse(end.handoffData)).toEqual({ reason: "time-limit" });
  });
});

describe("PHOTO_TEXT_NUMBERS", () => {
  it("reads a comma list of E.164 numbers and rejects anything else", async () => {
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
      Object.assign(process.env, env, { PHOTO_TEXT_NUMBERS: " +15550001111 , +15550002222 " });
      expect(loadConfig().photoTextNumbers).toEqual(["+15550001111", "+15550002222"]);
      delete process.env.PHOTO_TEXT_NUMBERS;
      expect(loadConfig().photoTextNumbers).toBeNull();
      process.env.PHOTO_TEXT_NUMBERS = "555-0001";
      expect(() => loadConfig()).toThrow(/PHOTO_TEXT_NUMBERS/);
    } finally {
      process.env = saved;
    }
  });
});
