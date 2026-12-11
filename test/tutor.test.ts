import { describe, expect, it } from "vitest";
import { SpeechChunker, forSpeech } from "../src/tutor/speech";
import { readToolLines, runCheck } from "../src/tutor/prompt";
import { isImageType, isOurTwilioMediaUrl } from "../src/tutor/vision";
import { callerKey, dayKey } from "../src/callerKey";
import { ACCOUNT_SID } from "./fakes";

describe("speech", () => {
  it("removes markdown and LaTeX markers", () => {
    expect(forSpeech("**Great!** $x^2$ \\(y\\)\nnext")).toBe("Great! x^2 y next");
  });

  it("sends a short first phrase, then longer ones, and keeps every word", () => {
    const c = new SpeechChunker();
    const text = "Nice work, you've got the first step. Now look at line two, where you moved the three across. What happens to its sign?";
    const out: string[] = [];
    for (const piece of text.match(/.{1,7}/g)!) out.push(...c.push(piece));
    const rest = c.flush();
    if (rest) out.push(rest);
    expect(out.join("")).toBe(text);
    expect(out[0]).toBe("Nice work, you've got the first step. ");
    expect(out.length).toBeGreaterThan(1);
    for (const p of out) expect(p.length).toBeLessThanOrEqual(160);
  });

  it("cuts very long text without punctuation at a space", () => {
    const c = new SpeechChunker();
    const out = c.push("word ".repeat(60));
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].endsWith(" ")).toBe(true);
  });
});

describe("check tool", () => {
  it("validates input by hand", () => {
    expect(readToolLines({ lines: ["2x + 3 = 7", " 2x = 4 "] })).toEqual(["2x + 3 = 7", "2x = 4"]);
    expect(readToolLines({ lines: [] })).toBeNull();
    expect(readToolLines({ lines: ["ok", 3] })).toBeNull();
    expect(readToolLines({ lines: ["x".repeat(201)] })).toBeNull();
    expect(readToolLines({ lines: Array(41).fill("x = 1") })).toBeNull();
    expect(readToolLines(null)).toBeNull();
  });

  it("finds the first wrong step with the shared Kopallo checker", () => {
    const right = JSON.parse(runCheck(["2x + 3 = 7", "2x = 4", "x = 2"]));
    expect(right.allVerified).toBe(true);
    expect(right.firstWrongLine).toBeNull();
    const wrong = JSON.parse(runCheck(["2x + 3 = 7", "2x = 10", "x = 5"]));
    expect(wrong.allVerified).toBe(false);
    expect(wrong.firstWrongLine).toBe(2);
  });
});

describe("photo safety checks", () => {
  it("accepts only this account's Twilio media URLs", () => {
    const good = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT_SID}/Messages/MM${"a".repeat(32)}/Media/ME${"b".repeat(32)}`;
    expect(isOurTwilioMediaUrl(good, ACCOUNT_SID)).toBe(true);
    expect(isOurTwilioMediaUrl(good.replace("api.twilio.com", "evil.example"), ACCOUNT_SID)).toBe(false);
    expect(isOurTwilioMediaUrl(good.replace(ACCOUNT_SID, "AC" + "f".repeat(32)), ACCOUNT_SID)).toBe(false);
    expect(isOurTwilioMediaUrl(good.replace("https://", "http://"), ACCOUNT_SID)).toBe(false);
    expect(isOurTwilioMediaUrl(good.replace("https://", "https://user@"), ACCOUNT_SID)).toBe(false);
    expect(isOurTwilioMediaUrl("not a url", ACCOUNT_SID)).toBe(false);
  });

  it("accepts only image types Claude can read", () => {
    expect(isImageType("image/jpeg")).toBe(true);
    expect(isImageType("image/heic")).toBe(false);
    expect(isImageType(undefined)).toBe(false);
  });
});

describe("caller keys", () => {
  it("never stores the number and is stable", () => {
    const k = callerKey("s".repeat(40), "+27 82 000 0000");
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(k).not.toContain("27820000000");
    expect(callerKey("s".repeat(40), "+27820000000")).toBe(k);
    expect(callerKey("t".repeat(40), "+27820000000")).not.toBe(k);
    expect(dayKey(Date.UTC(2027, 0, 20, 23, 59))).toBe("2027-01-20");
  });
});

import { HistoryTooLargeError, packHistory, unpackHistory } from "../src/store/dynamo";

function randomText(bytes: number): string {
  // Random text doesn't compress, so it really is too large once gzipped.
  const out: string[] = [];
  for (let i = 0; i < bytes; i += 65_536) out.push(Buffer.from(crypto.getRandomValues(new Uint8Array(65_536))).toString("base64"));
  return out.join("");
}

describe("stored history", () => {
  it("round-trips through gzip and refuses oversize history", () => {
    const h = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
    expect(unpackHistory(packHistory(h))).toEqual(h);
    expect(unpackHistory(undefined)).toEqual([]);
    const huge = [{ role: "user" as const, content: [{ type: "text" as const, text: randomText(5 * 65_536) }] }];
    expect(() => packHistory(huge)).toThrow(HistoryTooLargeError);
  });
});
