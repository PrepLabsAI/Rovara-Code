// RETRY-PARITY-1204: `UsageCollector.reported()` says what the provider reported as FINAL usage (a message_delta after a message_start), for a call that failed after it. It never changes `finish()` (the complete-answer read).
import { describe, expect, it } from "vitest";
import { UsageCollector } from "../../packages/model-gateway/src/usage.js";
import { sse } from "./model-gateway-fixture.js";

const start = sse("message_start", { message: { usage: { input_tokens: 1_000, output_tokens: 1, cache_read_input_tokens: 5 } } });
const text = sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hi" } });
const finalUsage = sse("message_delta", { usage: { output_tokens: 20 } });
const stop = sse("message_stop");
const providerError = sse("error", { error: { type: "overloaded_error", message: "Overloaded" } });
const read = (...frames: Buffer[]) => { const u = new UsageCollector(); for (const f of frames) u.push(f); return u; };

describe("UsageCollector.reported", () => {
  it("is the final usage once message_delta was read, with or without message_stop, and an error event or a broken tail after it does not take it away", () => {
    const expected = { input: 1_000, output: 20, cacheRead: 5, cacheWrite: 0 };
    expect(read(start, text, finalUsage, stop).reported()).toEqual(expected);
    expect(read(start, text, finalUsage).reported()).toEqual(expected);
    expect(read(start, text, finalUsage, providerError).reported()).toEqual(expected);
    expect(read(start, text, finalUsage, Buffer.from("event: message_st")).reported()).toEqual(expected);
  });

  it("is nothing before the final usage event: the start event's counts are not the answer's usage (hidden reasoning is never streamed)", () => {
    expect(read().reported()).toBeUndefined();
    expect(read(start).reported()).toBeUndefined();
    expect(read(start, text).reported()).toBeUndefined();
    expect(read(start, text, providerError).reported()).toBeUndefined();
    expect(read(providerError).reported()).toBeUndefined();
  });

  it("is nothing for a stream that is corrupt, whatever came before", () => {
    expect(read(start, finalUsage, Buffer.from("garbage line\n\n")).reported()).toBeUndefined();
    expect(read(start, finalUsage, sse("message_delta", { usage: { output_tokens: 3 } })).reported()).toBeUndefined();
    expect(read(start, sse("message_delta", { usage: {} })).reported()).toBeUndefined();
  });

  it("does not change what a complete answer reads, and an answer with an error event in it is still not complete", () => {
    expect(read(start, text, finalUsage, stop).finish()).toEqual({ input: 1_000, output: 20, cacheRead: 5, cacheWrite: 0 });
    expect(read(start, text, finalUsage, providerError).finish()).toBeUndefined();
    expect(read(start, text, finalUsage).finish()).toBeUndefined();
    expect(read(start, text, finalUsage, providerError, stop).finish()).toBeUndefined();
    // The measured input of a call that ended in an error event is not offered as the estimate's input (as before: an error event failed the read).
    expect(read(start, text, providerError).actualInputTokens()).toBeUndefined();
    expect(read(start, text).actualInputTokens()).toBe(1_005);
  });
});
