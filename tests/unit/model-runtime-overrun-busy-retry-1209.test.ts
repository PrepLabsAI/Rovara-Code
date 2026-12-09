// BUSY-RETRY-1209: two Slack mentions at once left one with the "I couldn't check this request just now" card. The model gateway allows ONE overrun-capable call in flight per company and answered the second classifier call with its own
// 429 `busy` (retry-after 2). It was refused before any hold, key or provider byte, so nothing was reserved, sent or charged; the runtime never sent a 429 again, so the router read it as "unavailable".
// The gateway now marks that one answer (x-rovara-overrun-busy: 1) and the runtime sends the same request once more after a short wait. Any other 429 (a provider's throttle, a cap, a spent quota) keeps its own rules.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { GATEWAY_5XX_RETRY, OVERRUN_BUSY_HEADER, OVERRUN_BUSY_RETRY, PROVIDER_ERROR_HEADER, createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { OVERRUN_BUSY_HEADER as GATEWAY_OVERRUN_BUSY_HEADER, OVERRUN_BUSY_MESSAGE } from "../../packages/model-gateway/src/server.js";

const MODEL = "claude-haiku-4-5";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const start = { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } };
const ok = () => new Response(sse([start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
]), { headers: { "Content-Type": "text/event-stream" } });
/** The gateway's own overrun-busy answer, as server.ts writes it. */
const busy = (headers: Record<string, string> = { [OVERRUN_BUSY_HEADER]: "1" }) => Response.json({ error: { type: "busy", message: OVERRUN_BUSY_MESSAGE } }, { status: 429, headers: { "retry-after": "2", ...headers } });

/** A run with NO quote and NO run price: nothing pins the call to a source, so the busy retry cannot depend on that. */
async function call(replies: Array<() => Response>, signal?: AbortSignal) {
  let calls = 0;
  const transport = vi.fn(async () => { const reply = replies[Math.min(calls, replies.length - 1)]!; calls += 1; return reply(); }) as unknown as typeof fetch;
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, {
    fetch: transport, onUsage: () => undefined,
    proxy: { baseUrl: "https://gateway.example", apiKey: async () => "one-task-token", route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL } },
  });
  const message = await runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, context, signal === undefined ? undefined : { signal });
  return { message, calls: () => calls };
}

describe("the gateway's own overrun-busy 429 is sent once more", () => {
  beforeAll(() => { OVERRUN_BUSY_RETRY.delayMs = 0; GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });

  it("the two header names are one name", () => {
    expect(OVERRUN_BUSY_HEADER).toBe(GATEWAY_OVERRUN_BUSY_HEADER);
    expect(OVERRUN_BUSY_HEADER).toBe("x-rovara-overrun-busy");
  });

  it("a busy answer then the answer: two sends, the call succeeds", async () => {
    const { message, calls } = await call([() => busy(), ok]);
    expect(message.stopReason).toBe("stop");
    expect(calls()).toBe(2);
  });

  it("busy twice: one retry only, then the call ends as a plain error (never a third send)", async () => {
    const { message, calls } = await call([() => busy(), () => busy(), ok]);
    expect(calls()).toBe(1 + OVERRUN_BUSY_RETRY.retriesMax);
    expect(message.stopReason).toBe("error");
  });

  it("waits OVERRUN_BUSY_RETRY.delayMs before the second send", async () => {
    OVERRUN_BUSY_RETRY.delayMs = 60;
    try {
      const started = Date.now();
      const { message } = await call([() => busy(), ok]);
      expect(message.stopReason).toBe("stop");
      expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    } finally { OVERRUN_BUSY_RETRY.delayMs = 0; }
  });

  it("a stop during the wait sends nothing more", async () => {
    OVERRUN_BUSY_RETRY.delayMs = 5_000;
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 30);
      const started = Date.now();
      const { message, calls } = await call([() => busy(), ok], controller.signal);
      expect(calls()).toBe(1);
      expect(message.stopReason).toBe("aborted");
      // The stop ends the wait itself (the router's 4 s cap), not after the full wait.
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally { OVERRUN_BUSY_RETRY.delayMs = 0; }
  });

  it("a provider's 429 throttle with no busy mark is NOT sent again", async () => {
    const { message, calls } = await call([() => Response.json({ error: { type: "rate_limit_error", message: "slow down" } }, { status: 429, headers: { "retry-after": "2" } }), ok]);
    expect(calls()).toBe(1);
    expect(message.stopReason).toBe("error");
  });

  it("a 429 that says rejected, or carries a busy mark with another value, is NOT sent again", async () => {
    for (const headers of [{ [PROVIDER_ERROR_HEADER]: "rejected" }, { [OVERRUN_BUSY_HEADER]: "0" }, { [OVERRUN_BUSY_HEADER]: "true" }]) {
      const { calls } = await call([() => busy(headers), ok]);
      expect(calls(), JSON.stringify(headers)).toBe(1);
    }
  });

  it("the busy mark on any other status is ignored", async () => {
    const { calls } = await call([() => Response.json({ error: { type: "invalid_request", message: "no" } }, { status: 400, headers: { [OVERRUN_BUSY_HEADER]: "1" } }), ok]);
    expect(calls()).toBe(1);
  });

  it("a 5xx after the busy retry keeps its own rule: with no source pin it is one send, so the call ends", async () => {
    const released = () => Response.json({ error: { type: "provider_error", message: "x" } }, { status: 503, headers: { "x-rovara-call-released": "1" } });
    const { message, calls } = await call([() => busy(), released, ok]);
    expect(calls()).toBe(2);
    expect(message.stopReason).toBe("error");
  });

  it("a busy mark on an answer the gateway also marks charged is NOT sent again", async () => {
    const { calls } = await call([() => busy({ [OVERRUN_BUSY_HEADER]: "1", "x-rovara-call-charged": "1" }), ok]);
    expect(calls()).toBe(1);
  });

  // Review (REPAIR-1209): the mark is trusted only from Rovara's gateway. A provider reached with the company's own key could send the same header; it is never read there.
  it("on the company's own key (no gateway) a 429 with the busy mark is NOT sent again", async () => {
    let calls = 0;
    const transport = vi.fn(async () => { calls += 1; return calls === 1 ? busy() : ok(); }) as unknown as typeof fetch;
    const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, { fetch: transport, onUsage: () => undefined,
      environment: { AGENTX_ANTHROPIC_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:123456789012:secret:agentx/test/anthropic-AbCdEf" }, readSecret: async () => `not-a-real-key-${"0".repeat(40)}` });
    const message = await runtime.completeSimple(runtime.getModel("anthropic", MODEL)!, context);
    expect(calls).toBe(1);
    expect(message.stopReason).toBe("error");
  });
});
