import { describe, expect, it } from "vitest";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages";
import { FALLBACK_ERROR, FALLBACK_REFUSAL, buildUserText, runTurn } from "../src/tutor/turn";
import { makeContext, scriptedStream, spoken } from "./fakes";

const CONN = "conn-1";

async function startCall(ctx: ReturnType<typeof makeContext>, text: string, turnId = "t1") {
  await ctx.store.createCall(CONN, Date.now());
  await ctx.store.enqueue(CONN, text, turnId);
}

describe("runTurn", () => {
  it("streams a reply in phrases, ends with last=true and saves the history", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const reply = "Good start! Your first line is right. Now what do you get when you take three from both sides?";
    const t = makeContext({
      stream: scriptedStream(
        [{ deltas: reply.match(/.{1,9}/g)!, message: { content: [{ type: "text", text: reply, citations: null }], stop_reason: "end_turn" } }],
        calls,
      ),
    });
    await startCall(t, "two x plus three equals seven");

    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("answered");

    const frames = spoken(t.sent);
    expect(frames.every((f) => f.type === "text")).toBe(true);
    expect(frames.map((f) => f.token).join("")).toBe(reply);
    expect(frames.at(-1)!.last).toBe(true);
    expect(frames.slice(0, -1).every((f) => f.last === false)).toBe(true);

    const call = await t.store.getCall(CONN);
    expect(call!.history).toHaveLength(2);
    expect(call!.history[0]).toEqual({ role: "user", content: [{ type: "text", text: "two x plus three equals seven" }] });
    expect(call!.pending).toEqual([]);

    // Request shape: low effort, adaptive thinking, eager tool streaming, cache breakpoints.
    const p = calls[0] as any;
    expect(p.output_config).toEqual({ effort: "low" });
    expect(p.thinking).toEqual({ type: "adaptive" });
    expect(p.tools[0].eager_input_streaming).toBe(true);
    expect(p.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(p.messages.at(-1).content.at(-1).cache_control).toEqual({ type: "ephemeral" });
    // ...but the stored history has no cache marker (it stays exactly as sent).
    expect(JSON.stringify(call!.history)).not.toContain("cache_control");
  });

  it("runs the maths checker when Claude asks and sends the result back", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = makeContext({
      stream: scriptedStream(
        [
          {
            deltas: ["Let me check that. "],
            message: {
              content: [
                { type: "text", text: "Let me check that. ", citations: null },
                { type: "tool_use", id: "toolu_1", name: "check_working", input: { lines: ["2x + 3 = 7", "2x = 10", "x = 5"] }, caller: { type: "direct" } } as any,
              ],
              stop_reason: "tool_use",
            },
          },
          {
            deltas: ["Your second line has a slip. ", "What is seven minus three?"],
            message: { content: [{ type: "text", text: "Your second line has a slip. What is seven minus three?", citations: null }], stop_reason: "end_turn" },
          },
        ],
        calls,
      ),
    });
    await startCall(t, "two x plus three is seven, then two x is ten, so x is five");

    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("answered");
    expect(calls).toHaveLength(2);
    const second = calls[1].messages;
    const toolResult = (second.at(-1)!.content as any[])[0];
    expect(toolResult.type).toBe("tool_result");
    expect(toolResult.tool_use_id).toBe("toolu_1");
    expect(JSON.parse(toolResult.content)).toMatchObject({ firstWrongLine: 2, allVerified: false });

    const call = await t.store.getCall(CONN);
    expect(call!.history.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(spoken(t.sent).map((f) => f.token).join("")).toBe(
      "Let me check that. Your second line has a slip. What is seven minus three?",
    );
  });

  it("returns an error result for bad tool input instead of running it", async () => {
    const calls: MessageCreateParamsNonStreaming[] = [];
    const t = makeContext({
      stream: scriptedStream(
        [
          {
            deltas: [],
            message: {
              content: [{ type: "tool_use", id: "toolu_2", name: "check_working", input: { lines: [] }, caller: { type: "direct" } } as any],
              stop_reason: "tool_use",
            },
          },
          { deltas: ["Could you read me the lines again?"], message: { content: [{ type: "text", text: "Could you read me the lines again?", citations: null }], stop_reason: "end_turn" } },
        ],
        calls,
      ),
    });
    await startCall(t, "check it");
    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("answered");
    const result = (calls[1].messages.at(-1)!.content as any[])[0];
    expect(result.is_error).toBe(true);
  });

  it("stops at once when the caller says more, keeps history unchanged and carries a note", async () => {
    const t = makeContext();
    t.ctx.turn.stream = scriptedStream([
      {
        deltas: ["Well, the first thing to notice here is that ", "both sides have a three, ", "so we can take it away."],
        message: { content: [{ type: "text", text: "unused", citations: null }], stop_reason: "end_turn" },
        afterFirstDelta: async () => {
          await t.store.enqueue(CONN, "wait, I meant two x plus five", "t2");
        },
      },
    ]);
    await startCall(t, "two x plus three equals seven");

    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("superseded");

    const call = await t.store.getCall(CONN);
    expect(call!.history).toEqual([]);
    expect(call!.carry).toContain("two x plus three equals seven");
    expect(call!.pending).toEqual(["wait, I meant two x plus five"]);
    expect(spoken(t.sent).some((f) => f.last === true)).toBe(false);
    // The next turn answers both.
    expect(buildUserText(call!)).toContain("wait, I meant two x plus five");
  });

  it("speaks a short fallback and keeps history unchanged on a refusal", async () => {
    const t = makeContext({
      stream: scriptedStream([{ deltas: [], message: { content: [], stop_reason: "refusal" } }]),
    });
    await startCall(t, "something");
    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("refused");
    expect(spoken(t.sent)).toEqual([{ type: "text", token: FALLBACK_REFUSAL, last: true }]);
    const call = await t.store.getCall(CONN);
    expect(call!.history).toEqual([]);
    expect(call!.carry).toContain("could not answer");
  });

  it("asks the caller to repeat when the model call fails, and keeps their words", async () => {
    const t = makeContext({
      stream: async () => {
        throw Object.assign(new Error("throttled"), { name: "RateLimitError" });
      },
    });
    await startCall(t, "x squared equals nine");
    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("error");
    expect(spoken(t.sent)).toEqual([{ type: "text", token: FALLBACK_ERROR, last: true }]);
    expect((await t.store.getCall(CONN))!.carry).toContain("x squared equals nine");
    // Only ids and the error name are logged, never the words.
    expect(JSON.stringify(t.logs)).not.toContain("squared");
  });

  it("ends the session past the time limit", async () => {
    const t = makeContext();
    await t.store.createCall(CONN, Date.now() - 901_000);
    await t.store.enqueue(CONN, "hello", "t1");
    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("ended");
    const frames = spoken(t.sent);
    expect(frames[0].type).toBe("end");
    expect(JSON.parse(frames[0].handoffData!)).toEqual({ reason: "time-limit" });
  });

  it("does nothing for a turn that has already been replaced", async () => {
    const t = makeContext();
    await startCall(t, "one", "t1");
    await t.store.enqueue(CONN, "two", "t2");
    expect(await runTurn(t.ctx.turn, CONN, "t1")).toBe("superseded");
    expect(t.sent).toEqual([]);
    expect(await runTurn(t.ctx.turn, "missing", "t1")).toBe("gone");
  });

  it("tells the next turn what the caller heard before cutting in", () => {
    const text = buildUserText({ carry: "", heardNote: "Great, now", pending: ["no, I'm confused"] });
    expect(text).toContain('only heard this much of your last reply: "Great, now"');
    expect(text.endsWith("no, I'm confused")).toBe(true);
  });
});
