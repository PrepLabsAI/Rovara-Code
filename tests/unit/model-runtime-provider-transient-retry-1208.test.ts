// PROVIDER-RETRY-1208: a coding step's first call on a company's own Bedrock got `ServiceUnavailableException` (503); the gateway answered its 502 `provider_error`, and the task blocked with no retry.
// A provider answer that is plainly transient (a 5xx or 529 on any source, and a 429 throttle that is not a spent quota) AND uncharged AND before any output is sent again, at most twice (the same backoff and cap as every gateway 5xx), on
// EVERY source. Never sent again: a 4xx the provider refused (even when the gateway passes it on as a 502), anything charged, anything after output streamed, and a call the runtime cannot prove is pinned to its one source.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { CHARGED_FAULT_HEADER, GATEWAY_5XX_RETRY, PROVIDER_BUSY_WORDS, PROVIDER_ERROR_HEADER, RELEASED_FAULT_HEADER, createConfiguredModelRuntime } from "../../packages/model-runtime/src/index.js";
import { describeModelCallNote, sanitizeModelCallEvent } from "../../packages/worker/src/model-call-monitor.js";

const MODEL = "claude-sonnet-5";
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
const began = () => new Response(sse([start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
  { type: "error", error: { type: "api_error", message: "Internal server error" } },
]), { headers: { "Content-Type": "text/event-stream" } });

/** What the gateway answers for a provider's error head (model-gateway/server.ts providerErrorMark and releasedMark). `status` is the status the caller sees. */
function answered(status: number, mark: "transient" | "rejected" | undefined, more: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...more };
  if (mark !== undefined) headers[PROVIDER_ERROR_HEADER] = mark;
  if (mark === "transient" || status >= 500) headers[RELEASED_FAULT_HEADER] = "1";
  return Response.json({ error: { type: status === 429 ? "rate_limit_error" : "provider_error", message: "provider unavailable" } }, { status, headers });
}

type Stated = { rateQuote?: { source: { kind: string; id?: string; provider?: string } }; runPrice?: { sourceId: string; provider: string } };
const stated = (kind: string, provider: string, grant: { sourceId?: string; provider?: string } | false = {}, quote = true): Stated => ({
  ...(quote ? { rateQuote: { source: { kind, id: "source-1", provider } } } : {}),
  ...(grant === false ? {} : { runPrice: { sourceId: grant.sourceId ?? "source-1", provider: grant.provider ?? provider } }),
});

/** The six sources a run can be billed on, as the run's quote and signed run price state them. */
const SOURCES: Array<[string, Stated]> = [
  ["Rovara's AI", stated("rovara_ai", "bedrock")],
  ["a company's own Bedrock (bedrock_byo)", stated("company_key", "bedrock")],
  ["a company's own Anthropic key", stated("company_key", "anthropic")],
  ["a company's own OpenAI key", stated("company_key", "openai")],
  ["a company's own OpenRouter key", stated("company_key", "openrouter")],
  ["a company's own endpoint (custom_endpoint)", stated("company_key", "endpoint")],
];

async function call(replies: Array<() => Response>, pricing: Stated = SOURCES[0]![1]) {
  let calls = 0;
  const transport = vi.fn(async () => { const reply = replies[Math.min(calls, replies.length - 1)]!; calls += 1; return reply(); }) as unknown as typeof fetch;
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, {
    fetch: transport, onUsage: () => undefined,
    proxy: { baseUrl: "https://gateway.example", apiKey: async () => "one-task-token", route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL }, gatewayPricing: async () => pricing as never },
  });
  const message = await runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, context);
  return { message, calls: () => calls };
}

describe("a transient provider answer is sent again on every source, then succeeds", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  // The statuses the caller sees for each provider's transient classes (the gateway passes a provider 5xx on as its 502, and a Bedrock throttle as its 429).
  const CLASSES: Array<[string, number]> = [
    ["Bedrock ServiceUnavailableException (503)", 502], ["Bedrock InternalServerException (500)", 502], ["a provider 504", 502], ["Anthropic overloaded (529)", 502], ["a gateway 503", 503], ["a gateway 500", 500],
    ["Bedrock ThrottlingException / ModelNotReadyException (429)", 429],
  ];
  for (const [source, pricing] of SOURCES) {
    describe(source, () => {
      it.each(CLASSES)("%s: one more send, then the answer", async (_name, status) => {
        const { message, calls } = await call([() => answered(status, "transient"), ok], pricing);
        expect(message.stopReason).toBe("stop");
        expect(calls()).toBe(2);
      });
      it("two transient answers in a row: the third send is the answer", async () => {
        const { message, calls } = await call([() => answered(502, "transient"), () => answered(503, "transient"), ok], pricing);
        expect(message.stopReason).toBe("stop");
        expect(calls()).toBe(3);
      });
    });
  }
});

// Owner 2026-12-08: an OpenAI or endpoint 429 is a throttle (the gateway marks it transient and passes it on as its 502) unless its fixed fields say the quota is used up (marked rejected).
describe("an OpenAI or custom-endpoint 429, as the gateway passes it on", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  const openAi = SOURCES.find(([name]) => name.includes("OpenAI"))![1];
  const endpoint = SOURCES.find(([name]) => name.includes("endpoint"))![1];
  it("OpenAI 429 rate_limit_exceeded is sent again, then answers", async () => {
    const { message, calls } = await call([() => answered(502, "transient"), ok], openAi);
    expect(message.stopReason).toBe("stop");
    expect(calls()).toBe(2);
  });
  it("OpenAI 429 insufficient_quota is one send, and does not end in the busy words", async () => {
    const { message, calls } = await call([() => answered(502, "rejected"), ok], openAi);
    expect(calls()).toBe(1);
    expect(message.errorMessage).not.toBe(PROVIDER_BUSY_WORDS);
  });
  it("a custom endpoint's 429 is sent again, up to the same cap", async () => {
    const { message, calls } = await call([() => answered(502, "transient")], endpoint);
    expect(calls()).toBe(1 + GATEWAY_5XX_RETRY.retriesMax);
    expect(message.errorMessage).toBe(PROVIDER_BUSY_WORDS);
  });
});

describe("the cap is honoured, and the end is plain words", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  it("a provider that stays busy is sent to six times in all (the first and five retries), then the step ends in PROVIDER_BUSY_WORDS", async () => {
    const { message, calls } = await call([() => answered(502, "transient")]);
    expect(calls()).toBe(1 + GATEWAY_5XX_RETRY.retriesMax);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe("The AI provider was busy. Retry the step.");
    expect(message.errorMessage).toBe(PROVIDER_BUSY_WORDS);
  });
  it("the same for a throttle that never clears (a 429 with no quota words)", async () => {
    const { message, calls } = await call([() => answered(429, "transient")]);
    expect(calls()).toBe(1 + GATEWAY_5XX_RETRY.retriesMax);
    expect(message.errorMessage).toBe(PROVIDER_BUSY_WORDS);
  });
  it("the words carry nothing of the provider, and the worker maps them to a fixed class (provider-outage, signal ProviderBusy) the UI can read", () => {
    const note = sanitizeModelCallEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", provider: "anthropic", errorMessage: PROVIDER_BUSY_WORDS } }, 1);
    expect(note).toEqual({ modelCall: { outcome: "failed", class: "provider-outage", signal: "ProviderBusy", attempt: 1, provider: "anthropic" } });
    expect(describeModelCallNote((note as { modelCall: Parameters<typeof describeModelCallNote>[0] }).modelCall)).toBe("the model call failed: provider-outage ProviderBusy attempt 1");
  });
});

describe("nothing else is sent again", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  for (const [source, pricing] of SOURCES) {
    describe(source, () => {
      it("a 4xx the provider refused (a 400 validation error) is one send, even though the gateway passes it on as a released 502", async () => {
        const { message, calls } = await call([() => answered(502, "rejected", { [RELEASED_FAULT_HEADER]: "1" }), ok], pricing);
        expect(calls()).toBe(1);
        expect(message.stopReason).toBe("error");
        expect(message.errorMessage).not.toBe(PROVIDER_BUSY_WORDS);
      });
      it.each([400, 401, 402, 403, 404, 409, 413, 422])("a %i is one send", async (status) => {
        const { calls } = await call([() => answered(status, "rejected"), ok], pricing);
        expect(calls()).toBe(1);
      });
      it("a transient mark on a status that is not a busy or failing head is one send", async () => {
        for (const status of [400, 401, 403, 404, 409, 422, 501]) expect((await call([() => answered(status, "transient"), ok], pricing)).calls(), String(status)).toBe(1);
      });
      it("an answer that was charged is one send, even when the status looks transient", async () => {
        const { message, calls } = await call([() => answered(502, "transient", { [CHARGED_FAULT_HEADER]: "1" }), ok], pricing);
        expect(calls()).toBe(1);
        expect(message.stopReason).toBe("error");
      });
      it("an answer that began and then broke is one send, and its partial text reaches the caller once", async () => {
        const { message, calls } = await call([began, ok], pricing);
        expect(calls()).toBe(1);
        expect(message.stopReason).toBe("error");
        expect(JSON.stringify(message.content).match(/par/gu) ?? []).toHaveLength(1);
      });
      it("a transient answer that arrives AFTER output began (an error in the stream, then a transient head on a second send) is never started over", async () => {
        const { calls } = await call([began, () => answered(502, "transient"), ok], pricing);
        expect(calls()).toBe(1);
      });
    });
  }
  it("a 5xx with no provider mark and no released mark (a load balancer's) is one send", async () => {
    for (const status of [502, 503, 504]) expect((await call([() => Response.json({ message: "Bad Gateway" }, { status }), ok])).calls(), String(status)).toBe(1);
  });
  it("a gateway's own 5xx with the released mark and no provider mark (nothing was sent) is still sent again", async () => {
    const { message, calls } = await call([() => answered(503, undefined), ok]);
    expect(calls()).toBe(2);
    expect(message.stopReason).toBe("stop");
  });
});

describe("a retry never moves the call to another source (the signed run price pins it)", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  it("a run with NO rate quote is still pinned by its signed run price: the quote's read failing does not turn a busy provider into a blocked task", async () => {
    for (const [name, pricing] of SOURCES) {
      const noQuote = stated((pricing.rateQuote as { source: { kind: string } }).source.kind, pricing.runPrice!.provider, {}, false);
      const { message, calls } = await call([() => answered(502, "transient"), ok], noQuote);
      expect(calls(), name).toBe(2);
      expect(message.stopReason, name).toBe("stop");
    }
  });
  it("no signed run price, or one that differs from the quote, is one send on every source", async () => {
    for (const [name, pricing] of SOURCES) {
      const { kind, provider } = (pricing.rateQuote as { source: { kind: string; provider: string } }).source;
      for (const grant of [false, { sourceId: "source-2" }, { provider: "another" }] as const) {
        // With a quote, the run price must agree with it; with none there is nothing to differ from, and only a MISSING run price is one send.
        for (const quote of grant === false ? [true, false] : [true]) expect((await call([() => answered(502, "transient"), ok], stated(kind, provider, grant, quote))).calls(), `${name} ${JSON.stringify(grant)} quote=${quote}`).toBe(1);
      }
    }
  });
  it("a quote that is there but names another source than the run price is one send", async () => {
    expect((await call([() => answered(502, "transient"), ok], { rateQuote: { source: { kind: "rovara_ai", id: "source-2", provider: "bedrock" } }, runPrice: { sourceId: "source-1", provider: "bedrock" } })).calls()).toBe(1);
  });
  it("nothing stated at all is one send", async () => {
    expect((await call([() => answered(502, "transient"), ok], {})).calls()).toBe(1);
  });
});

describe("the header names are the ones the gateway sends", () => {
  it("PROVIDER_ERROR_HEADER", () => {
    expect(readFileSync("packages/model-gateway/src/server.ts", "utf8")).toContain(`export const PROVIDER_ERROR_HEADER = "${PROVIDER_ERROR_HEADER}"`);
  });
});
