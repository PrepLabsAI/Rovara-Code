// INFRA-BETA-1202 (B): the model gateway cuts a call still running when its run price expires, so the worker sees a connection failure with no status and nothing back. The model runtime tries such a call ONCE more on a
// fresh key and price. A call that got any response (a status, or a stream that began) or that the caller stopped is never sent twice, so no call is billed twice.
import { describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import type { InvocationModelRoute } from "@agentx/contracts";
import { createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";

const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const START = { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } };
const REST = [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
];
const answer = () => new Response(sse([START, ...REST]), { headers: { "Content-Type": "text/event-stream" } });
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const route: InvocationModelRoute = { alias: "gw-model", api: "anthropic-messages", catalog: "gw-model" };
const keyOf = (init?: RequestInit): string => new Headers(init?.headers).get("x-api-key") ?? new Headers(init?.headers).get("authorization") ?? "";

/** A runtime whose proxy key is `key-1`, `key-2`, ... one per ask, and whose transport is `respond(key)`. */
async function runtime(respond: (key: string, call: number) => Response | Promise<Response>) {
  let asked = 0;
  const calls: string[] = [];
  const transport = vi.fn(async (_input: unknown, init?: RequestInit) => { const key = keyOf(init); calls.push(key); return respond(key, calls.length); }) as unknown as typeof fetch;
  const configured = await createConfiguredModelRuntime({ provider: "anthropic", modelId: route.alias }, {
    fetch: transport, onUsage: () => undefined,
    proxy: { baseUrl: "https://gateway.example", apiKey: async () => `key-${String(++asked)}`, route },
  });
  return { configured, model: configured.getModel("rovara-route", route.alias)!, asked: () => asked, calls };
}

describe("a call the gateway cut at the end of its run price", () => {
  it("is tried once more on a fresh key, and the second answer is the step's answer", { timeout: 30_000 }, async () => {
    const { configured, model, asked, calls } = await runtime((key) => {
      if (key.includes("key-2")) throw new TypeError("fetch failed");
      return answer();
    });
    const message = await configured.completeSimple(model, context, {});
    expect(message.stopReason).toBe("stop");
    // The first ask is the runtime's own, the second the call's (cut), the third the retry's.
    expect(asked()).toBe(3);
    expect(calls.some((key) => key.includes("key-3"))).toBe(true);
  });

  it("is tried once and no more: a second cut ends the call as before", { timeout: 60_000 }, async () => {
    const { configured, model, asked } = await runtime(() => { throw new TypeError("fetch failed"); });
    const message = await configured.completeSimple(model, context, {});
    expect(message.stopReason).toBe("error");
    expect(asked()).toBe(3);
  });

  it("is not tried again when the gateway answered with a status", { timeout: 30_000 }, async () => {
    const { configured, model, asked } = await runtime(() => new Response(JSON.stringify({ error: { message: "no" } }), { status: 400, headers: { "x-should-retry": "false" } }));
    const message = await configured.completeSimple(model, context, {});
    expect(message.stopReason).toBe("error");
    expect(asked()).toBe(2);
  });

  it("is not tried again once a response began, even when its stream then breaks", { timeout: 30_000 }, async () => {
    const { configured, model, asked, calls } = await runtime(() => {
      const encoder = new TextEncoder();
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) { if (!sent) { sent = true; controller.enqueue(encoder.encode(sse([START]))); } else controller.error(new TypeError("terminated")); },
      }), { headers: { "Content-Type": "text/event-stream" } });
    });
    const message = await configured.completeSimple(model, context, {});
    expect(message.stopReason).toBe("error");
    expect(asked()).toBe(2);
    expect(calls.every((key) => key.includes("key-2"))).toBe(true);
  });

  it("is not tried again when the caller stopped it", { timeout: 30_000 }, async () => {
    const controller = new AbortController();
    const { configured, model, asked } = await runtime(() => { controller.abort(); throw new TypeError("fetch failed"); });
    const message = await configured.completeSimple(model, context, { signal: controller.signal });
    expect(message.stopReason).toBe("aborted");
    expect(asked()).toBe(2);
  });

  it("is not retried when it completed: one ask, one call", async () => {
    const { configured, model, asked, calls } = await runtime(() => answer());
    expect((await configured.completeSimple(model, context, {})).stopReason).toBe("stop");
    expect(asked()).toBe(2);
    expect(calls).toHaveLength(1);
  });
});
