import { describe, expect, it } from "vitest";
import { ChatCostTap, passthroughAnswer } from "../../packages/model-gateway/src/chat-passthrough.js";
import { OpenAiUsageCollector, openAiUsage } from "../../packages/model-gateway/src/learning-openai.js";
import { OpenAiResponsesUsageCollector, responsesUsage } from "../../packages/model-gateway/src/product-openai.js";

// PRODUCT-AI S2: the pass-through answer's cost tap (OpenRouter's reported cost, read on the way, never changing a byte) and the OpenAI-style
// usage readers the product route adds.
const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const text = { choices: [{ delta: { content: "hi" } }] };
const finish = { choices: [{ delta: {}, finish_reason: "stop" }] };
const run = (streaming: boolean, parts: string[]): ChatCostTap => { const tap = new ChatCostTap(streaming); for (const p of parts) tap.push(Buffer.from(p)); tap.finish(); return tap; };

describe("ChatCostTap", () => {
  it("reads the cost of a stream's last usage chunk as complete and final", () => {
    const tap = run(true, [frame(text), frame({ ...finish, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0004 } }), "data: [DONE]\n\n"]);
    expect(tap).toMatchObject({ cost: 400, complete: true, final: true });
  });
  it("a usage chunk after the finish reason is final too; one that is followed by more answer output is not", () => {
    expect(run(true, [frame(text), frame(finish), frame({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0004 } }), "data: [DONE]\n\n"])).toMatchObject({ cost: 400, complete: true, final: true });
    const partial = run(true, [frame(text), frame({ ...text, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0001 } }), frame(text)]);
    expect(partial).toMatchObject({ cost: 100, complete: true, final: false });
  });
  it("a cost that goes down, or is unreadable, is never complete (the floor stays)", () => {
    const down = run(true, [frame({ ...text, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0004 } }), frame({ ...finish, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0001 } })]);
    expect(down).toMatchObject({ cost: 400, complete: false });
    const unreadable = run(true, [frame({ ...finish, usage: { prompt_tokens: 1, completion_tokens: 1, cost: "x" } })]);
    expect(unreadable.complete).toBe(false);
  });
  it("reads a whole answer's cost as final, and never throws on bytes it cannot read", () => {
    expect(run(false, [JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.002 } })])).toMatchObject({ cost: 2000, complete: true, final: true });
    expect(() => run(false, ["not json"])).not.toThrow();
    expect(run(false, ["not json"]).complete).toBe(false);
    expect(() => run(true, ["data: {nope\n\n"])).not.toThrow();
  });
  it("passes the bytes through unchanged, for OpenRouter (tapped) and OpenAI (not tapped)", async () => {
    const parts = [Buffer.from(frame(text)), Buffer.from(frame({ ...finish, usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0004 } })), Buffer.from("data: [DONE]\n\n")];
    for (const provider of ["openrouter", "openai"] as const) {
      const response = passthroughAnswer(provider, { streaming: true }, 200, (async function* () { yield* parts; })(), () => undefined);
      const out: Buffer[] = []; for await (const chunk of response.body) out.push(Buffer.from(chunk));
      expect(Buffer.concat(out)).toEqual(Buffer.concat(parts));
      expect(response.reportedCostMicros?.()).toBe(provider === "openrouter" ? 400 : undefined);
    }
  });
});

describe("OpenAI-style usage readers", () => {
  it("OpenRouter's dialect reads a cache write as a write, not as plain input, and a later zero cannot erase it", () => {
    expect(openAiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 30 } }, "openrouter")).toEqual({ input: 60, output: 5, cacheRead: 10, cacheWrite: 30 });
    expect(openAiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 30 } })).toEqual({ input: 90, output: 5, cacheRead: 10, cacheWrite: 0 });
    const c = new OpenAiUsageCollector("openrouter");
    c.push(Buffer.from(frame({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cache_write_tokens: 30 } } })));
    c.push(Buffer.from(frame({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 6 } })));
    c.push(Buffer.from("data: [DONE]\n\n"));
    expect(c.finish()).toEqual({ input: 70, output: 6, cacheRead: 0, cacheWrite: 30 });
  });
  it("Responses usage: cached input at the cache rate, output includes reasoning; a malformed count reads as nothing", () => {
    expect(responsesUsage({ input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } })).toEqual({ input: 6, output: 5, cacheRead: 4, cacheWrite: 0 });
    for (const bad of [undefined, {}, { input_tokens: -1, output_tokens: 1 }, { input_tokens: 1, output_tokens: 1.5 }, { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 2 } }]) expect(responsesUsage(bad)).toBeUndefined();
  });
  it("the Responses collector needs exactly one final event, in order, and nothing after it", () => {
    const ev = (type: string, response?: unknown) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(response === undefined ? {} : { response }) })}\n\n`;
    const usage = { input_tokens: 3, output_tokens: 2 };
    const read = (...parts: string[]) => { const c = new OpenAiResponsesUsageCollector(); for (const p of parts) c.push(Buffer.from(p)); return c.finish(); };
    expect(read(ev("response.created", { status: "in_progress" }), ev("response.output_text.delta"), ev("response.completed", { status: "completed", usage }))).toEqual({ input: 3, output: 2, cacheRead: 0, cacheWrite: 0 });
    expect(read(ev("response.incomplete", { status: "incomplete", usage }))).toEqual({ input: 3, output: 2, cacheRead: 0, cacheWrite: 0 });
    expect(read(ev("response.failed", { status: "failed", usage }))).toBeUndefined();
    expect(read(ev("error"))).toBeUndefined();
    expect(read(ev("response.created", {}))).toBeUndefined();
    expect(read(ev("response.completed", { usage }), ev("response.completed", { usage }))).toBeUndefined();
    expect(read(ev("response.completed", { usage }), ev("response.output_text.delta"))).toBeUndefined();
    expect(read(ev("response.completed", { status: "completed" }))).toBeUndefined();
    expect(read("garbage line\n\n")).toBeUndefined();
    const whole = new OpenAiResponsesUsageCollector(); whole.whole({ status: "completed", usage });
    expect(whole.finish()).toEqual({ input: 3, output: 2, cacheRead: 0, cacheWrite: 0 });
    const failedWhole = new OpenAiResponsesUsageCollector(); failedWhole.whole({ status: "failed", usage });
    expect(failedWhole.finish()).toBeUndefined();
  });
});
