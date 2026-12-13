// G1204-87: one Bedrock 500 (the gateway's `provider_error` 502) failed a whole planning step. A gateway 5xx (500, 502, 503, 504) is now sent again, at most twice, after a short wait. A failed call has no output and uses nothing, so the
// retry adds no spend; a 4xx, a budget stop, a refused key and a rate limit are never sent again.
// RETRY-PARITY-1204: the rule is the SAME for every source: the gateway releases the hold of a 5xx on Rovara AI and on a company's own Anthropic, Bedrock, OpenAI or OpenRouter key alike (it once booked an own Anthropic key's 5xx at the hold, which is why #1873 left that key out).
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { CHARGED_FAULT_HEADER, GATEWAY_5XX_RETRY, RELEASED_FAULT_HEADER, createConfiguredModelRuntime, jittered } from "../../packages/model-runtime/src/index.js";

const MODEL = "claude-sonnet-5";
const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const sse = (events: object[]) => events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const ok = () => new Response(sse([
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
]), { headers: { "Content-Type": "text/event-stream" } });
// The gateway marks a 5xx that left nothing charged (RELEASED_FAULT_HEADER); only such an answer is sent again.
const refused = (status: number) => Response.json({ error: { type: status === 502 ? "provider_error" : "api_error", message: "provider unavailable" } }, { status, headers: status >= 500 ? { [RELEASED_FAULT_HEADER]: "1" } : {} });

/** What the run's model access states: the quote's source and the signed run price beside it (only the fields the retry rule reads; the rest of each is not needed here). */
type Stated = { rateQuote?: { source: { kind: string; id?: string; provider?: string } }; runPrice?: { sourceId: string; provider: string } };
const stated = (kind: string, provider: string, grant: { sourceId?: string; provider?: string } | false = {}): Stated => ({
  rateQuote: { source: { kind, id: "source-1", provider } },
  ...(grant === false ? {} : { runPrice: { sourceId: grant.sourceId ?? "source-1", provider: grant.provider ?? provider } }),
});
const SOURCES: Record<"company_key" | "rovara_ai" | "unknown", Stated> = { rovara_ai: stated("rovara_ai", "bedrock"), company_key: stated("company_key", "anthropic"), unknown: {} };

async function call(replies: Array<() => Response>, source: "company_key" | "rovara_ai" | "unknown" | Stated = "rovara_ai", abort?: AbortSignal, watchMints?: (count: () => number) => void) {
  let calls = 0;
  let mints = 0;
  watchMints?.(() => mints);
  const transport = vi.fn(async () => { const reply = replies[Math.min(calls, replies.length - 1)]!; calls += 1; return reply(); }) as unknown as typeof fetch;
  const runtime = await createConfiguredModelRuntime({ provider: "anthropic", modelId: MODEL }, {
    fetch: transport, onUsage: () => undefined,
    proxy: { baseUrl: "https://gateway.example", apiKey: async () => { mints += 1; return "one-task-token"; }, route: { alias: MODEL, api: "anthropic-messages", catalog: MODEL }, gatewayPricing: async () => (typeof source === "string" ? SOURCES[source] : source) as never },
  });
  const message = await runtime.completeSimple(runtime.getModel("rovara-route", MODEL)!, context, abort === undefined ? undefined : { signal: abort });
  return { message, calls: () => calls, mints: () => mints };
}

describe("a gateway 5xx is sent again, at most five times", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });

  it("the shipped rule: five retries, a doubling wait before each, jittered and bounded (the tests shorten the waits, so the source is read)", () => {
    expect(GATEWAY_5XX_RETRY.retriesMax).toBe(5);
    expect(readFileSync("packages/model-runtime/src/index.ts", "utf8")).toContain("{ retriesMax: 5, delaysMs: [1_000, 2_000, 4_000, 8_000, 15_000] }");
  });

  it("a wait is jittered between half its length and all of it, never longer", () => {
    expect(jittered(8_000, () => 0)).toBe(4_000);
    expect(jittered(8_000, () => 1)).toBe(8_000);
    expect(jittered(8_000, () => 0.5)).toBe(6_000);
    for (let i = 0; i < 50; i += 1) { const wait = jittered(15_000); expect(wait).toBeGreaterThanOrEqual(7_500); expect(wait).toBeLessThanOrEqual(15_000); }
  });

  it.each([502, 500, 503, 504])("a %s then an answer: the step gets the answer, after two sends", async (status) => {
    const { message, calls } = await call([() => refused(status), ok]);
    expect(message.stopReason).toBe("stop");
    expect(calls()).toBe(2);
  });

  it("two failures then an answer: still the answer, on the third send", async () => {
    const { message, calls } = await call([() => refused(502), () => refused(500), ok]);
    expect(message.stopReason).toBe("stop");
    expect(calls()).toBe(3);
  });

  it("a gateway that keeps failing is sent to six times in all (the cap), then the step fails with the ordinary outage words", async () => {
    const { message, calls } = await call([() => refused(502)]);
    expect(calls()).toBe(6);
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toBe("Model source request failed; upstream unavailable; check provider status before retrying");
  });

  it("a call the caller stopped is not sent again", async () => {
    const controller = new AbortController();
    controller.abort();
    const { calls } = await call([() => refused(502)], "rovara_ai", controller.signal);
    expect(calls()).toBeLessThanOrEqual(1);
  });
});

describe("nothing else is sent again", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });

  it.each([400, 401, 402, 403, 404, 409, 413, 422, 429, 501, 505, 529])("a %s is one send", async (status) => {
    const { message, calls } = await call([() => refused(status), ok]);
    expect(calls()).toBe(1);
    expect(message.stopReason).toBe("error");
  });

  it("a quote that names a source but carries no signed run price is one send, on any source (a retry never moves a call to another key)", async () => {
    for (const pricing of [stated("company_key", "anthropic", false), stated("rovara_ai", "bedrock", false), stated("company_key", "anthropic", { sourceId: "source-2" })]) {
      const { message, calls } = await call([() => refused(502), ok], pricing);
      expect(calls()).toBe(1);
      expect(message.stopReason).toBe("error");
    }
  });

  it("a quote that is missing says nothing about who is billed, so an Anthropic model is one send (the exclusion fails closed)", async () => {
    const { message, calls } = await call([() => refused(502), ok], "unknown");
    expect(calls()).toBe(1);
    expect(message.stopReason).toBe("error");
  });

  it.each([
    ["a company's own OpenAI key", 2, stated("company_key", "openai")],
    ["a company's own OpenRouter key", 2, stated("company_key", "openrouter")],
    ["a company's own Bedrock connection", 2, stated("company_key", "bedrock")],
    // RETRY-PARITY-1204: an own Anthropic key (or an endpoint quoted under it) is retried like every other source: the gateway releases its 5xx hold.
    ["a company's own Anthropic key (or an endpoint quoted under it)", 2, stated("company_key", "anthropic")],
    ["a company key of another provider", 2, stated("company_key", "gemini")],
    // Only a signed run price pins every call to the quoted source; without one a saved fallback could put the call on the company's own Anthropic key.
    ["Rovara AI with no signed run price", 1, stated("rovara_ai", "bedrock", false)],
    ["an OpenAI key with no signed run price", 1, stated("company_key", "openai", false)],
    ["Rovara AI with a run price for another source", 1, stated("rovara_ai", "bedrock", { sourceId: "source-2" })],
    ["an OpenAI key with a run price for another provider", 1, stated("company_key", "openai", { provider: "anthropic" })],
    ["a quote with no source id", 1, { rateQuote: { source: { kind: "rovara_ai", provider: "bedrock" } }, runPrice: { sourceId: "source-1", provider: "bedrock" } }],
  ] as Array<[string, number, Stated]>)("the source is read from the quote and its run price, not the model's name: %s gets %i send(s) for a 5xx then an answer", async (_name, sends, pricing) => {
    const { message, calls } = await call([() => refused(502), ok], pricing);
    expect(calls()).toBe(sends);
    expect(message.stopReason).toBe(sends === 2 ? "stop" : "error");
  });

  it("an own Anthropic key: an error AFTER usage was reported (the answer began) is one send, and its partial text reaches the caller once", async () => {
    const broken = () => new Response(sse([
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "error", error: { type: "api_error", message: "Internal server error" } },
    ]), { headers: { "Content-Type": "text/event-stream" } });
    const { calls } = await call([broken, ok], stated("company_key", "anthropic"));
    expect(calls()).toBe(1);
  });

  it("a gateway 502 that says the call was sent and charged (it broke before any head) is one send on every source: a second send would be counted twice", async () => {
    const charged = () => Response.json({ error: { type: "provider_error", message: "provider unavailable" } }, { status: 502, headers: { [CHARGED_FAULT_HEADER]: "1" } });
    for (const pricing of [SOURCES.rovara_ai, SOURCES.company_key, stated("company_key", "bedrock")]) {
      const { message, calls } = await call([charged, ok], pricing);
      expect(calls()).toBe(1);
      expect(message.stopReason).toBe("error");
    }
  });

  it("a 5xx WITHOUT the gateway's released mark (a load balancer's 502/503/504, or a charged error head) is one send on every source: the call may have been sent and charged", async () => {
    for (const status of [502, 503, 504]) {
      const unmarked = () => Response.json({ message: "Bad Gateway" }, { status });
      for (const pricing of [SOURCES.rovara_ai, SOURCES.company_key]) {
        const { message, calls } = await call([unmarked, ok], pricing);
        expect(calls(), String(status)).toBe(1);
        expect(message.stopReason).toBe("error");
      }
    }
  });

  it("the released header name is the one the gateway sends", () => {
    expect(readFileSync("packages/model-gateway/src/server.ts", "utf8")).toContain(`export const RELEASED_FAULT_HEADER = "${RELEASED_FAULT_HEADER}"`);
  });

  it("the header name is the one the gateway sends", () => {
    expect(readFileSync("packages/model-gateway/src/server.ts", "utf8")).toContain(`export const CHARGED_FAULT_HEADER = "${CHARGED_FAULT_HEADER}"`);
  });

  it("an answer that began and then broke is not sent again, and its partial text reaches the caller once", async () => {
    const broken = () => new Response(sse([
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
      { type: "error", error: { type: "api_error", message: "Internal server error" } },
    ]), { headers: { "Content-Type": "text/event-stream" } });
    const { message, calls } = await call([broken, ok]);
    expect(calls()).toBe(1);
    expect(message.stopReason).toBe("error");
    expect(JSON.stringify(message.content).match(/par/gu) ?? []).toHaveLength(1);
  });
});

describe("a call stopped during the wait is not sent again", () => {
  it("the wait ends at once, the call ends as stopped, and no second send is made", async () => {
    GATEWAY_5XX_RETRY.delaysMs = [10_000, 10_000];
    try {
      const controller = new AbortController();
      const started = Date.now();
      let mintsAtStop = -1;
      let seen: () => number = () => 0;
      setTimeout(() => { mintsAtStop = seen(); controller.abort(); }, 100);
      const { message, calls, mints } = await call([() => refused(502), ok], "rovara_ai", controller.signal, (count) => { seen = count; });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(calls()).toBe(1);
      expect(message.stopReason).toBe("aborted");
      // No key is asked for after the stop: a stopped call opens nothing more.
      expect(mints()).toBe(mintsAtStop);
    } finally {
      GATEWAY_5XX_RETRY.delaysMs = [0, 0];
    }
  });
});

// RETRY-PARITY-1204: one rule for every source. The same replies, on each of the five sources a run can be billed on, give the same sends.
describe("the retry rule is the same for every source", () => {
  beforeAll(() => { GATEWAY_5XX_RETRY.delaysMs = [0, 0]; });
  const SOURCES_UNDER_TEST: Array<[string, Stated]> = [
    ["Rovara AI", stated("rovara_ai", "bedrock")],
    ["a company's own Anthropic key", stated("company_key", "anthropic")],
    ["a company's own OpenAI key", stated("company_key", "openai")],
    ["a company's own OpenRouter key", stated("company_key", "openrouter")],
    ["a company's own Bedrock connection", stated("company_key", "bedrock")],
  ];
  const began = () => new Response(sse([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "par" } },
    { type: "error", error: { type: "api_error", message: "Internal server error" } },
  ]), { headers: { "Content-Type": "text/event-stream" } });
  // reply script, how many sends, and how it ends
  const TABLE: Array<[string, Array<() => Response>, number, string]> = [
    ["a 502 then an answer", [() => refused(502), ok], 2, "stop"],
    ["a 503 then a 500 then an answer", [() => refused(503), () => refused(500), ok], 3, "stop"],
    ["a 504 that never clears", [() => refused(504)], 6, "error"],
    ["a 429", [() => refused(429), ok], 1, "error"],
    ["a 422 (a spend limit or a refused request)", [() => refused(422), ok], 1, "error"],
    ["a 403 (a refused key)", [() => refused(403), ok], 1, "error"],
    ["an answer that began and then broke", [began, ok], 1, "error"],
  ];

  it.each(SOURCES_UNDER_TEST)("%s: the sends and the ending are the table's", async (_name, pricing) => {
    for (const [name, replies, sends, ending] of TABLE) {
      const { message, calls } = await call(replies, pricing);
      expect(calls(), name).toBe(sends);
      expect(message.stopReason, name).toBe(ending);
    }
  });

  it("every source gives the same sends for every row of the table (nothing is special-cased)", async () => {
    const seen = new Set<string>();
    for (const [, pricing] of SOURCES_UNDER_TEST) {
      const row: number[] = [];
      for (const [, replies] of TABLE) row.push((await call(replies, pricing)).calls());
      seen.add(JSON.stringify(row));
    }
    expect([...seen]).toHaveLength(1);
  });

  it.each(SOURCES_UNDER_TEST)("%s: a call the caller stopped is not sent again, and a stop during the wait opens nothing more", async (_name, pricing) => {
    const stopped = new AbortController();
    stopped.abort();
    expect((await call([() => refused(502), ok], pricing, stopped.signal)).calls()).toBeLessThanOrEqual(1);
    GATEWAY_5XX_RETRY.delaysMs = [10_000, 10_000];
    try {
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 100);
      const { message, calls } = await call([() => refused(502), ok], pricing, controller.signal);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(calls()).toBe(1);
      expect(message.stopReason).toBe("aborted");
    } finally {
      GATEWAY_5XX_RETRY.delaysMs = [0, 0];
    }
  });

  it("a retry never moves the call to another key or source: every send uses the run's one quote and run price (a missing or different grant is one send, on every source)", async () => {
    for (const [name, pricing] of SOURCES_UNDER_TEST) {
      const source = (pricing as { rateQuote: { source: { kind: string; provider: string } } }).rateQuote.source;
      for (const grant of [false, { sourceId: "another-source" }, { provider: "another-provider" }] as const) {
        const { calls } = await call([() => refused(502), ok], stated(source.kind, source.provider, grant));
        expect(calls(), `${name} ${JSON.stringify(grant)}`).toBe(1);
      }
    }
  });
});
