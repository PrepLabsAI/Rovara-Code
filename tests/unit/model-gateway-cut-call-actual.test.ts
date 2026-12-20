// DEC 254zzz521 (count only what was actually spent, DEC 254zzz493, covers the company's cap meter): a call WE cut short (the client left, the
// deadline passed, the task ended: cause "aborted") on the company's OWN provider key settles at the ACTUAL usage when the provider reported it,
// else at an ESTIMATE OF USE (failed-call.ts, the rule Rovara's own Bedrock uses), marked estimated; NEVER the whole hold unless the estimate itself
// reaches it. The hold is closed once. Rovara's own Bedrock is unchanged. BC-1218 (owner 2026-12-18, "charge what was used"): a stream the
// PROVIDER broke after output began settles at use on the company's key too. BC2-1219 (owner 2026-12-19): before any output it settles the same
// way on a Claude route (other providers keep the hold), and the time bound on unseen reasoning starts at the first stream event (else the send).
import { rowsFromTariff } from "./model-gateway-openrouter-rows.js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, claims, MemorySink, mint, now, requestBody, scope, setup, sse } from "./model-gateway-fixture.js";
import { translatedAnswer } from "../../packages/model-gateway/src/agent-openai.js";
import { mayReasonUnseen, cutCallMicros, FAILED_CALL_INPUT_BYTES_PER_TOKEN, FAILED_CALL_OUTPUT_BYTES_PER_TOKEN, failedCallMicros, UNSEEN_REASONING_BOUND_PROVIDERS, UNSEEN_REASONING_TOKENS_PER_SECOND, unseenReasoningTokens, reasoningElapsedMs, firstEventTime } from "../../packages/model-gateway/src/failed-call.js";
import { serializeEndpointConnection } from "../../packages/model-gateway/src/endpoint-source.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import type { RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import type { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { handleGateway, type GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { createLearningRoutes, LEARNING_STEP } from "../../packages/model-gateway/src/learning-route.js";
import { InMemoryMeter as LearningMeter } from "../../packages/model-gateway/src/meter.js";
import { productGateway, productScope, streamPath, geminiBody } from "./model-gateway-product-fixture.js";
beforeAll(denyNetwork);

type Family = "anthropic_key" | "openrouter" | "endpoint" | "bedrock_byo";
const FAMILIES: Family[] = ["anthropic_key", "openrouter", "endpoint", "bedrock_byo"];
const ev = (l: unknown): unknown => (l as { event?: unknown }).event;
const data = (value: unknown) => Buffer.from(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
const delta = (d: Record<string, unknown>, finish: string | null = null) => data({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: d, finish_reason: finish }] });

/** What the provider sends before the cut. `usage`: a complete answer that reports its usage (then the connection stays open, as if the client left while it was being sent). */
type Sent = { kind: "nothing" } | { kind: "text"; text: string; inputTokens?: number } | { kind: "complete"; text: string } | { kind: "started"; inputTokens: number };
const TEXT = "p".repeat(98);
/** Anthropic SSE for the families that speak it. */
const anthropicFrames = (sent: Sent): Buffer[] => {
  if (sent.kind === "nothing") return [];
  // BC2-1219: the start event only (the provider's count of the prompt), then nothing visible.
  if (sent.kind === "started") return [sse("message_start", { message: { usage: { input_tokens: sent.inputTokens, output_tokens: 0 } } })];
  const input = sent.kind === "text" ? sent.inputTokens ?? 0 : 1_000;
  const head = [sse("message_start", { message: { usage: { input_tokens: input, output_tokens: 0 } } }), sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }), sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: sent.text } })];
  return sent.kind === "text" ? head : [...head, sse("content_block_stop", { index: 0 }), sse("message_delta", { usage: { output_tokens: 20 } }), sse("message_stop")];
};
/** Chat Completions SSE for the OpenAI-shaped families (OpenRouter, the company's endpoint). */
const chatFrames = (sent: Sent, family: Family): Buffer[] => {
  if (sent.kind === "nothing") return [];
  if (sent.kind === "started") return [delta({ role: "assistant" })];
  if (sent.kind === "text") return [delta({ role: "assistant", content: sent.text })];
  const usage = { prompt_tokens: 1_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 }, ...(family === "openrouter" ? { cost: 0.001234 } : {}) };
  return [delta({ role: "assistant", content: sent.text }), delta({ content: "" }, "stop"), data({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }), data("[DONE]")];
};
const hang = (): Promise<never> => new Promise<never>(() => undefined);

/** `reasoning`: the call CAN reason without streaming it (a reasoning model, or a request that asks for thinking). */
async function world(family: Family, durable = false, reasoning = false, modelOverride?: string) {
  const reached = { done: false };
  const forwarded: ProviderRequest[] = [];
  let frames: Buffer[] = [];
  // RETRY-PARITY-1204: when set, the provider answers with this error status and no output at all.
  let failStatus: number | undefined;
  // PROVIDER-RETRY-1208: when set, the error answer's own bytes, passed on raw as the live chat and endpoint transports do for a non-2xx head.
  let failBody: string | undefined;
  // BC-1218: when set, the stream breaks (the provider's fault) after `frames`, this many milliseconds after the send.
  let breakAfterMs: number | undefined;
  // BC2-1219: when set, the provider's first stream event comes this many milliseconds after the send (queueing, prompt prefill).
  let firstEventAfterMs: number | undefined;
  // BC2-1219: milliseconds between one stream event and the next.
  let eventGapMs = 0;
  let clock = now;
  const transport: ProviderTransport = async (request) => {
    forwarded.push(request);
    if (failStatus !== undefined) {
      if (failBody !== undefined) { const raw = failBody; return { status: failStatus, body: (async function* () { yield Buffer.from(raw); })() }; }
      const empty = (async function* () { /* an error answer: no output */ })();
      return family === "openrouter" || family === "endpoint" ? translatedAnswer(family === "endpoint" ? "endpoint" : "openrouter", { model: MODEL[family], streaming: true }, failStatus, empty, () => undefined) : { status: failStatus, body: empty };
    }
    const breaks = breakAfterMs; const firstAfter = firstEventAfterMs; const gap = eventGapMs;
    const body = (async function* () { if (firstAfter !== undefined) clock += firstAfter; for (const [i, f] of frames.entries()) { if (i > 0) clock += gap; yield f; } reached.done = true; if (breaks !== undefined) { clock += breaks; throw new Error("socket hang up"); } await hang(); })();
    if (family === "openrouter" || family === "endpoint") return translatedAnswer(family === "endpoint" ? "endpoint" : "openrouter", { model: MODEL[family], streaming: true }, 200, body, () => undefined);
    return { status: 200, body };
  };
  const MODEL: Record<Family, string> = { anthropic_key: "claude-sonnet-4-5", openrouter: "vendor/model", endpoint: "our-coder", bedrock_byo: "claude-haiku-4-5" };
  const model = modelOverride ?? MODEL[family];
  const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 };
  let token = mint({ mdl: [model] });
  let w: ReturnType<typeof setup>;
  if (family === "anthropic_key") w = setup({ transport });
  else if (family === "bedrock_byo") {
    w = setup({ prices: { priceFor: () => price }, agentKeys: { connected: async () => false, keyFor: async () => undefined } });
    w.deps.agentAi = { sources: { sourceFor: async () => "bedrock_byo" }, byo: {
      connection: async (iss, cid) => ({ row: { iss, cid, owner: "_company", sourceId: "own", versionId: "r1" }, connection: { scheme: "assume_role", roleArn: `arn:aws:iam::${"1".repeat(12)}:role/RovaraBedrockInvoke-fixture`, region: "us-west-2", models: { [model]: "us.anthropic.claude-haiku-4-5-20251001-v1:0" }, allowGlobal: false } }),
      sessions: { credentials: async () => ({ ok: true as const, credentials: { accessKeyId: "fixture", secretAccessKey: "fixture", sessionToken: "fixture" } }), forget: () => undefined }, transport: () => transport,
    } };
  } else {
    const provider = family === "endpoint" ? "openai" : "openrouter";
    const catalogModel = family === "endpoint" ? (reasoning ? "gpt-5-mini" : "gpt-4.1-mini") : model;
    const source = { kind: "company_key" as const, id: `saved_${family}`, name: "Company AI", provider, connectionRevision: "r1" };
    const tariff = { model, route: "fixture", pricing: { prompt: "0.000001", completion: "0.000002", internal_reasoning: "0", request: "0", input_cache_read: "0", input_cache_write: "0" }, max_completion_tokens: 2048, reasoning: reasoning ? { mode: "bounded" as const, max_tokens: 1_024 } : { mode: "disabled" as const }, verifiedAt: now - 1, expiresAt: now + 60_000, evidence: "offline fixture, not a production tariff" };
    const rows = await rowsFromTariff(tariff, now);
    const prices = new SnapshotPriceSource({ load: async () => ({ version: 9, sources: { litellm: { fetchedAt: now - 100, count: 1, entries: [{ provider, model: catalogModel, kind: "chat", inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 }] } } }), save: async () => false }, { now: () => now, overrides: [], openRouter: rows });
    await prices.reload();
    const endpoint = { scheme: "openai_compatible" as const, baseUrl: "https://llm.example.com/v1", key: "fixture-endpoint-key-123456789", models: [{ name: model, catalog: { provider, modelId: catalogModel } }] };
    const key = family === "endpoint" ? serializeEndpointConnection(endpoint) : "fixture-key";
    const keys = { connected: async () => true, keyFor: async () => key, resolveForCharge: async () => ({ source, key: async () => key }), identityFor: async () => ({ sourceId: source.id, versionId: source.connectionRevision }), endpointMetadata: async () => ({ sourceId: source.id, versionId: source.connectionRevision, models: endpoint.models }) };
    const sources = { sourceFor: async () => family === "endpoint" ? "custom_endpoint" as const : "openrouter_key" as const };
    const quoted = await answerRateQuote({ prices, keys, sources, now: () => now, region: "us-west-2", switchedOn: new Set([family === "endpoint" ? "endpoint" : "openrouter"]), offeredProviders: new Set([family === "endpoint" ? "endpoint" : "openrouter"]), openRouter: rows, verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }) }, { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${model}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
    expect(quoted.status).toBe(200);
    w = setup({ prices, agentKeys: keys, openRouter: rows, chargeReceipts: { source: (_c, _m, resolved) => resolved }, agentAi: { sources, switchedOn: new Set([family === "endpoint" ? "endpoint" : "openrouter"]), ...(family === "endpoint" ? { endpoint: { transport: () => transport } } : { openrouter: { transport } }) } });
    token = mint({ mdl: [model], runPrice: (quoted.body as { runPrice: RunPrice }).runPrice });
  }
  if (durable) {
    const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
    const wire = new WireDynamo(Object.values(tables));
    w.deps.meter = new DynamoMeter({ db: new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "fixture", secretAccessKey: "fixture" }), transport: wire.transport }), tables, now: () => now });
  }
  w.deps.now = () => clock;
  const meter = w.deps.meter as InMemoryMeter | DynamoMeter;
  const reserve = vi.spyOn(meter, "reserve"); const settleV2 = vi.spyOn(meter, "settleV2"); const settle = vi.spyOn(meter, "settle");
  const lines = (family === "anthropic_key" || family === "bedrock_byo") ? anthropicFrames : (s: Sent) => chatFrames(s, family);
  /** Send the request, let the provider send `sent`, then cut the call (the client leaves). */
  async function cut(sent: Sent, max = 4_096) {
    const thinking = reasoning && (family === "anthropic_key" || family === "bedrock_byo") ? { thinking: { type: "enabled", budget_tokens: 1_024 } } : {};
    frames = lines(sent);
    const controller = new AbortController(); const sink = new MemorySink();
    const body = Buffer.from(JSON.stringify({ ...requestBody, ...thinking, model, max_tokens: max, stream: true, messages: [{ role: "user", content: "Please read a.ts and tell me what it exports. ".repeat(20) }] }));
    const done = handleGateway(w.deps, { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": token }, body: (async function* () { yield body; })(), signal: controller.signal }, sink);
    for (let i = 0; i < 400 && !reached.done; i++) await new Promise((r) => setTimeout(r, 5));
    expect(reached.done).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    controller.abort();
    await done;
    const held = reserve.mock.calls.at(-1)![0].estimateMicros;
    const receipt = settleV2.mock.calls.at(-1)?.[0].receipt;
    return { sink, held, receipt, bytes: forwarded.at(-1)!.body.length, rows: await meter.read(scope), reasons: (w.logs as Array<{ event: string; reason?: string }>).filter((l) => l.event === "provider_error").map((l) => l.reason) };
  }
  /** BC-1218: the provider sends `sent`, then its stream breaks `elapsedMs` after its last event (BC2-1219: the first event `firstAfterMs` after the send, then one every `gapMs`). */
  async function broke(sent: Sent, elapsedMs = 0, max = 4_096, firstAfterMs?: number, gapMs = 0) {
    const thinking = reasoning && (family === "anthropic_key" || family === "bedrock_byo") ? { thinking: { type: "enabled", budget_tokens: 1_024 } } : {};
    frames = lines(sent); breakAfterMs = elapsedMs; firstEventAfterMs = firstAfterMs; eventGapMs = gapMs;
    const sink = await call(w.deps, { ...requestBody, ...thinking, model, max_tokens: max, stream: true, messages: [{ role: "user", content: "Please read a.ts and tell me what it exports. ".repeat(20) }] }, token);
    breakAfterMs = undefined; firstEventAfterMs = undefined; eventGapMs = 0;
    const held = reserve.mock.calls.at(-1)![0].estimateMicros;
    return { sink, held, receipt: settleV2.mock.calls.at(-1)?.[0].receipt, bytes: forwarded.at(-1)!.body.length, rows: await meter.read(scope), settled: (w.logs as Array<{ event: string }>).filter((l) => l.event === "settled"), reasons: (w.logs as Array<{ event: string; reason?: string }>).filter((l) => l.event === "provider_error").map((l) => l.reason) };
  }
  /** RETRY-PARITY-1204: the provider answers `status` with no output; the call settles. */
  async function fail(status: number, body?: string) {
    failStatus = status; failBody = body;
    const sink = await call(w.deps, { ...requestBody, model, max_tokens: 4_096, stream: true, messages: [{ role: "user", content: "Please read a.ts and tell me what it exports. ".repeat(20) }] }, token);
    failStatus = undefined; failBody = undefined;
    return { sink, rows: await meter.read(scope), receipt: settleV2.mock.calls.at(-1)?.[0].receipt };
  }
  return { ...w, meter, cut, broke, fail, reserve, settle, settleV2, forwarded };
}
const spent = (rows: readonly { spentMicros: number }[]) => rows.map((r) => r.spentMicros);
const estimatedOf = (rows: readonly { estimatedMicros: number }[]) => rows.map((r) => r.estimatedMicros);

describe.each(FAMILIES)("a cut call on the company's own key (%s)", (family) => {
  const ownKeyReceipt = family === "anthropic_key" ? undefined : true;
  it("provider usage already read in full (a complete answer, the client left before the end): settles at the ACTUAL usage, not estimated", async () => {
    const w = await world(family);
    const out = await w.cut({ kind: "complete", text: TEXT });
    expect(out.reasons).toEqual(["aborted_after_output"]);
    // 1,000 input tokens at $1 a million and 20 output tokens at $2 a million; OpenRouter reports its own cost, which wins.
    const actual = family === "openrouter" ? 1_234 : 1_000 + 40;
    expect(spent(out.rows).every((s) => s === actual)).toBe(true);
    expect(estimatedOf(out.rows).every((s) => s === 0)).toBe(true);
    expect(actual).toBeLessThan(out.held);
    if (ownKeyReceipt) expect(out.receipt).toMatchObject({ status: "final", amountMicros: { state: "available", value: actual } });
  });

  it("no usage reported yet: an ESTIMATE OF USE (input sent + output streamed so far), marked estimated, never the whole hold", async () => {
    // OpenRouter is sent no reasoning switch now (the model's own default): a cut call may hide billed reasoning, so it settles at the hold (the test below).
    if (family === "openrouter") return;
    const w = await world(family);
    const out = await w.cut({ kind: "text", text: TEXT });
    expect(out.reasons).toEqual(["aborted_after_output"]);
    const [micros] = spent(out.rows) as [number];
    const outputBytes = (family === "anthropic_key" || family === "bedrock_byo") ? 1 + TEXT.length : TEXT.length + 1;
    const input = Math.ceil(out.bytes / FAILED_CALL_INPUT_BYTES_PER_TOKEN);
    const output = Math.ceil(outputBytes / FAILED_CALL_OUTPUT_BYTES_PER_TOKEN);
    // $1 and $2 a million: a micro-dollar per input token, two per output token.
    expect(micros).toBeGreaterThanOrEqual(input + 2 * (output - 1)); expect(micros).toBeLessThanOrEqual(input + 2 * (output + 1));
    expect(micros).toBeLessThan(out.held / 2);
    expect(spent(out.rows).every((s) => s === micros)).toBe(true);
    expect(estimatedOf(out.rows).every((s) => s === micros)).toBe(true);
    if (ownKeyReceipt) expect(out.receipt).toMatchObject({ status: "estimated", reason: "missing_usage", neverConfirmed: true, amountMicros: { state: "available", value: micros }, usageComplete: false });
  });

  it("the provider's own input count (the start event) is used for the input, plus the output estimate", async () => {
    if (family === "openrouter" || family === "endpoint") return; // Chat Completions has no start-event count.
    const w = await world(family);
    const out = await w.cut({ kind: "text", text: TEXT, inputTokens: 1_000 });
    const expected = 1_000 + 2 * Math.ceil((1 + TEXT.length) / FAILED_CALL_OUTPUT_BYTES_PER_TOKEN);
    expect(spent(out.rows).every((s) => s === expected)).toBe(true);
    expect(estimatedOf(out.rows).every((s) => s === expected)).toBe(true);
  });

  it("cut before the provider sent anything: the input estimate only (a call WE cut may already be billed its input), never the hold", async () => {
    if (family === "openrouter") return; // see above: hidden reasoning is possible, so the hold stands
    const w = await world(family);
    const out = await w.cut({ kind: "nothing" });
    const [micros] = spent(out.rows) as [number];
    expect(micros).toBe(Math.ceil(out.bytes / FAILED_CALL_INPUT_BYTES_PER_TOKEN));
    expect(micros).toBeLessThan(out.held);
    expect(estimatedOf(out.rows)[0]).toBe(micros);
    expect(out.reasons).toEqual(["aborted_before_output"]);
  });

  it.runIf(family === "openrouter")("OpenRouter, no usage read: the model may reason without showing it, so a cut call stands at its hold, marked estimated (no reasoning switch is sent)", async () => {
    const w = await world(family);
    const out = await w.cut({ kind: "text", text: TEXT });
    expect(spent(out.rows).every((s) => s === out.held)).toBe(true);
    expect(estimatedOf(out.rows).every((s) => s === out.held)).toBe(true);
  });

  it("an estimate that itself reaches the hold settles at the hold, never above it, and is still marked estimated", async () => {
    const w = await world(family);
    const out = await w.cut({ kind: "text", text: "z".repeat(200_000) }, 1);
    expect(spent(out.rows).every((s) => s === out.held)).toBe(true);
    expect(estimatedOf(out.rows).every((s) => s === out.held)).toBe(true);
  });

  it("the hold is closed once: a second settle of the same hold changes nothing, and the handler logged one settle", async () => {
    const w = await world(family);
    const out = await w.cut({ kind: "text", text: TEXT });
    const before = JSON.stringify(out.rows);
    const id = (w.reserve.mock.results.at(-1)!.value as Promise<{ ok: true; reservation: { id: string } }>);
    const { reservation } = await id;
    await w.meter.settle(reservation, out.held, undefined);
    if (out.receipt !== undefined) await w.meter.settleV2({ reservationId: reservation.id, receipt: out.receipt });
    expect(JSON.stringify(await w.meter.read(scope))).toBe(before);
    expect((w.logs).filter((l) => ev(l) === "settled")).toHaveLength(1);
  });
});

describe("the same rules on a durable meter (anthropic key)", () => {
  it("a cut call settles at an estimate of use once; the conditional close refuses a second settle", async () => {
    const w = await world("anthropic_key", true);
    const out = await w.cut({ kind: "text", text: TEXT });
    const [micros] = spent(out.rows) as [number];
    expect(micros).toBeLessThan(out.held / 2);
    expect(estimatedOf(out.rows)[0]).toBe(micros);
    const { reservation } = await (w.reserve.mock.results.at(-1)!.value as Promise<{ ok: true; reservation: { id: string } }>);
    await w.meter.settle(reservation, out.held, undefined).catch(() => undefined);
    expect(spent(await w.meter.read(scope))[0]).toBe(micros);
    expect(await (w.meter as DynamoMeter).sweepOpenHolds(now + 48 * 3_600_000, 10)).toEqual({ swept: 0, already: 0, failed: 0, more: false });
  });
});

// RETRY-PARITY-1204: a 5xx answer carries no output, so on EVERY source the hold is released and nothing is counted as spend (the runtime then sends the request again on all of them alike).
// Rovara AI on Bedrock already released a 5xx (`rovaraProviderFailure`, below); the other four sources are tested through the gateway here.
describe("a 5xx with no output is free on every source (the retry parity)", () => {
  const STATUSES = [500, 502, 503, 504];
  for (const family of FAMILIES) {
    it.each(STATUSES)(`${family}: a %i releases the hold: nothing held, nothing spent, nothing estimated, and the call is logged settled at zero`, async (status) => {
      const w = await world(family);
      const out = await w.fail(status);
      expect(out.sink.status).toBe(502);
      expect(out.rows.every((r) => r.reservedMicros === 0 && r.spentMicros === 0 && r.estimatedMicros === 0 && r.committed === 0)).toBe(true);
      expect((w.logs as Array<{ event: string; costMicros?: number; estimated?: boolean }>).filter((l) => l.event === "settled").map((l) => [l.costMicros, l.estimated])).toEqual([[0, false]]);
    });
  }

  it("every source on one table: the same five statuses, the same zero", async () => {
    const spentBy: Record<string, number[]> = {};
    for (const family of FAMILIES) {
      const w = await world(family);
      for (const status of [429, 500, 502, 503, 504, 529]) spentBy[`${family} ${status}`] = (await w.fail(status)).rows.map((r) => r.spentMicros + r.reservedMicros);
    }
    for (const [name, rows] of Object.entries(spentBy)) expect(rows.every((n) => n === 0), name).toBe(true);
  });

  it("Rovara AI's own Bedrock rule is the one the others now follow: any 5xx is never charged", async () => {
    const { rovaraProviderFailure } = await import("../../packages/model-gateway/src/rovara-ai-call.js");
    for (const status of [500, 502, 503, 504, 529]) expect(rovaraProviderFailure(status).charged, String(status)).toBe(false);
  });

  it("the call that answered after a 5xx is the one that is charged: the hold of the failed send is gone before the next arrives", async () => {
    const w = await world("anthropic_key");
    await w.fail(502);
    const reserved = w.reserve.mock.calls.length;
    const out = await w.cut({ kind: "complete", text: TEXT });
    expect(w.reserve.mock.calls.length).toBe(reserved + 1);
    // Charged once: the one answered call's usage (1000 input at $1 and 20 output at $2 a million), nothing carried over from the 5xx.
    expect(spent(out.rows)[0]).toBe(1_000 + 20 * 2);
    expect(out.rows.every((r) => r.reservedMicros === 0)).toBe(true);
  });
});

// PROVIDER-RETRY-1208 (owner 2026-12-08): a company's own endpoint's 429 is a throttle, marked transient (the runtime sends it again), unless its fixed fields say the quota or billing is used up.
describe("a custom endpoint's 429 is marked for the runtime", () => {
  const mark = (out: { sink: MemorySink }) => out.sink.headers["x-rovara-provider-error"];
  it("a 429 with no body, a body that is not JSON, or a rate-limit code is transient: free, passed on as the gateway's 502, no endpoint text", async () => {
    const w = await world("endpoint");
    for (const body of [undefined, "ENDPOINT-CANARY slow down", JSON.stringify({ error: { message: "ENDPOINT-CANARY", type: "requests", code: "rate_limit_exceeded" } })]) {
      const out = await w.fail(429, body);
      expect(out.sink.status, String(body)).toBe(502);
      expect(mark(out), String(body)).toBe("transient");
      expect(out.sink.text()).not.toContain("ENDPOINT-CANARY");
      expect(out.rows.every((r) => r.reservedMicros === 0 && r.spentMicros === 0)).toBe(true);
    }
  });
  it("a 429 whose fixed fields say the quota or billing is used up is rejected", async () => {
    const w = await world("endpoint");
    for (const error of [{ code: "insufficient_quota", type: "insufficient_quota" }, { code: null, type: "billing_hard_limit_reached" }]) {
      const out = await w.fail(429, JSON.stringify({ error: { ...error, message: "ENDPOINT-CANARY" } }));
      expect(mark(out), JSON.stringify(error)).toBe("rejected");
      expect(out.sink.text()).not.toContain("ENDPOINT-CANARY");
    }
  });
  it("a 5xx from an endpoint stays transient and a 400 stays rejected", async () => {
    const w = await world("endpoint");
    expect(mark(await w.fail(503))).toBe("transient");
    expect(mark(await w.fail(400, JSON.stringify({ error: { code: "invalid_request_error" } })))).toBe("rejected");
  });
});

describe("what does not change", () => {
  it("BC-1218: a stream the PROVIDER broke after output on the company's own key settles at input + output seen, marked estimated (no longer the hold)", async () => {
    const w = setup({ transport: async () => ({ status: 200, body: (async function* () { yield sse("message_start", { message: { usage: { input_tokens: 0, output_tokens: 0 } } }); yield sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }); yield sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } }); throw new Error("socket hang up"); })() }) });
    const reserve = vi.spyOn(w.meter, "reserve");
    const out = await call(w.deps, { ...requestBody, max_tokens: 4_096, stream: true }, mint());
    expect(out.destroyed).toBe(true);
    const held = reserve.mock.calls[0]![0].estimateMicros;
    const rows = await w.meter.read(scope);
    expect(rows.every((r) => r.spentMicros > 0 && r.spentMicros < held / 2 && r.estimatedMicros === r.spentMicros && r.reservedMicros === 0)).toBe(true);
    expect((w.logs as Array<{ event: string; reason?: string }>).filter((l) => l.event === "provider_error").map((l) => l.reason)).toEqual(["provider_after_output"]);
    expect((w.logs as Array<{ event: string; estimated?: boolean }>).filter((l) => l.event === "settled").map((l) => l.estimated)).toEqual([true]);
  });

  it("a call that completed with its usage settles as before (final, measured)", async () => {
    const w = setup();
    await call(w.deps, requestBody, mint());
    expect((await w.meter.read(scope)).every((r) => r.estimatedMicros === 0 && r.spentMicros > 0)).toBe(true);
  });

  it("cutCallMicros: Rovara's own Bedrock settles every failure after the send at use; any other route a call WE cut, or a provider break after output (BC-1218)", () => {
    const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 4_000_000, estimated: false };
    const base = { inputBytes: 4_000, outputBytes: 400, price, plainInput: true, reservationMicros: 100_000, phase: "after_output" as const };
    const own = failedCallMicros({ ...base, cause: "provider" });
    expect(own).toBe(1_000 + 200 * 4);
    expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: true })).toBe(own);
    expect(cutCallMicros({ ...base, cause: "aborted", ownBedrock: true })).toBe(own);
    expect(cutCallMicros({ ...base, cause: "aborted", ownBedrock: false })).toBe(own);
    expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: false })).toBe(own);
    // Not OpenRouter: its fees are not in a token count (its reported-cost rules keep the hold for a broken stream).
    expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: false, provider: "openrouter" })).toBeUndefined();
    expect(cutCallMicros({ ...base, cause: "aborted", ownBedrock: false, provider: "openrouter" })).toBe(own);
    // A provider break before any output on the company's own key: the existing rule, the hold.
    expect(cutCallMicros({ ...base, phase: "before_output", cause: "provider", ownBedrock: false })).toBeUndefined();
    expect(cutCallMicros({ ...base, phase: "before_events", cause: "provider", ownBedrock: false })).toBeUndefined();
    expect(cutCallMicros({ ...base, cause: "gateway", ownBedrock: false })).toBeUndefined();
    expect(cutCallMicros({ ...base, cause: "gateway", ownBedrock: true })).toBeUndefined();
    // Never above the hold; a whole answer that already came is billed in full (the hold stands).
    expect(cutCallMicros({ ...base, cause: "aborted", ownBedrock: false, reservationMicros: 500 })).toBe(500);
    expect(cutCallMicros({ ...base, cause: "aborted", ownBedrock: false, wholeAnswer: true })).toBeUndefined();
    // INFRA-BETA-1202: cut before any answer head came: free on the company's own key, even for a call that can reason unseen; Rovara's own Bedrock keeps the input estimate.
    expect(cutCallMicros({ ...base, phase: "before_events", cause: "aborted", ownBedrock: false })).toBe(0);
    expect(cutCallMicros({ ...base, phase: "before_events", cause: "aborted", ownBedrock: false, reasoningUnseen: true })).toBe(0);
    expect(cutCallMicros({ ...base, phase: "before_events", cause: "aborted", ownBedrock: true })).toBe(1_000);
  });

  it("BC-1218 unseen reasoning: output is at least the time bound (send to settle x the rate), never above the hold; no send time keeps the hold", () => {
    const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 4_000_000, estimated: false };
    const base = { inputBytes: 4_000, outputBytes: 400, price, plainInput: true, reservationMicros: 10_000_000, phase: "after_output" as const, provider: "bedrock" };
    expect(UNSEEN_REASONING_TOKENS_PER_SECOND).toBe(400);
    expect(unseenReasoningTokens(1_000)).toBe(400);
    expect(unseenReasoningTokens(1)).toBe(1);
    expect(unseenReasoningTokens(0)).toBe(0);
    expect(unseenReasoningTokens(-5)).toBe(0);
    // 10 s: 4,000 tokens of possible reasoning beat the 200 seen; 0.1 s: 40 do not.
    for (const own of [true, false]) {
      expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: own, reasoningUnseen: true, elapsedMs: 10_000 }), String(own)).toBe(1_000 + 4_000 * 4);
      expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: own, reasoningUnseen: true, elapsedMs: 100 }), String(own)).toBe(1_000 + 200 * 4);
      expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: own, reasoningUnseen: true }), String(own)).toBeUndefined();
      expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: own, reasoningUnseen: true, elapsedMs: Number.NaN }), String(own)).toBeUndefined();
      // Never above the hold.
      expect(cutCallMicros({ ...base, cause: "provider", ownBedrock: own, reasoningUnseen: true, elapsedMs: 3_600_000, reservationMicros: 50_000 }), String(own)).toBe(50_000);
    }
    // Rovara's own Bedrock, no output seen yet: hidden reasoning is still charged by the time bound (never input only).
    expect(cutCallMicros({ ...base, phase: "before_output", cause: "provider", ownBedrock: true, reasoningUnseen: true, elapsedMs: 10_000 })).toBe(1_000 + 4_000 * 4);
    expect(failedCallMicros({ ...base, cause: "provider", reasoningUnseen: true })).toBe(base.reservationMicros);
    // A call WE cut on the company's key that may reason unseen: unchanged, the hold.
    expect(cutCallMicros({ ...base, cause: "aborted", ownBedrock: false, reasoningUnseen: true, elapsedMs: 10_000 })).toBeUndefined();
  });

  it("BC-1218 review: on the company's key the time bound settles unseen reasoning only on a Claude route (Bedrock, the Anthropic API); any other route keeps the hold", () => {
    const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 4_000_000, estimated: false };
    const base = { inputBytes: 4_000, outputBytes: 400, price, plainInput: true, reservationMicros: 10_000_000, phase: "after_output" as const, cause: "provider" as const, elapsedMs: 10_000 };
    expect([...UNSEEN_REASONING_BOUND_PROVIDERS].sort()).toEqual(["anthropic", "bedrock"]);
    for (const provider of UNSEEN_REASONING_BOUND_PROVIDERS) expect(cutCallMicros({ ...base, ownBedrock: false, provider, reasoningUnseen: true }), provider).toBe(1_000 + 4_000 * 4);
    // Every other provider word (a model there may out-run the bound), and no provider word at all: the hold, as before BC-1218.
    for (const provider of ["openai", "gemini", "vertex", "endpoint", "openrouter", "some-new-provider", undefined]) {
      expect(cutCallMicros({ ...base, ownBedrock: false, ...(provider === undefined ? {} : { provider }), reasoningUnseen: true }), String(provider)).toBeUndefined();
    }
    // A model that does not reason unseen is settled at input + output seen on any non-OpenRouter route: all of its output was streamed.
    const seen = failedCallMicros({ ...base, reasoningUnseen: false });
    for (const provider of ["openai", "gemini", "vertex", "endpoint", "anthropic", "bedrock"]) expect(cutCallMicros({ ...base, ownBedrock: false, provider }), provider).toBe(seen);
    // Rovara's own Bedrock is not narrowed (the bound there only ever raised its charge).
    expect(cutCallMicros({ ...base, ownBedrock: true, provider: "bedrock", reasoningUnseen: true })).toBe(1_000 + 4_000 * 4);
  });

  it("BC-1218 TW-06: a company-key Opus stream that broke after ~15 output tokens, 34.2 s after the send, settles far below its $3.18 hold", () => {
    // Bedrock list rates for the model ($5 input, $25 output a million; cache write 1.25x/2x, read 0.1x) and the broken call's hold. The prompt is the
    // same request's retry as measured (7,745 cache read + 1,062 cache write = 8,807 tokens); the SDK saw about 15 output tokens (E2E-C-R8-TW06-SPEND.md).
    const price = { inputMicrosPerMTok: 5_000_000, outputMicrosPerMTok: 25_000_000, cacheReadMicrosPerMTok: 500_000, cacheWrite5mMicrosPerMTok: 6_250_000, cacheWrite1hMicrosPerMTok: 10_000_000, estimated: false };
    const hold = 3_184_973;
    const tw06 = { cause: "provider" as const, phase: "after_output" as const, ownBedrock: false, provider: "bedrock", inputBytes: 23_014, inputTokens: 8_807, outputBytes: 60, price, plainInput: false, reservationMicros: hold };
    // A model that does not reason unseen: input at the dearest input rate (1h cache write) + 30 output tokens.
    expect(cutCallMicros(tw06)).toBe(8_807 * 10 + 30 * 25);
    // Claude 5.x (reasons unseen): the time bound, 34.2 s x 400 = 13,680 output tokens.
    const micros = cutCallMicros({ ...tw06, reasoningUnseen: true, elapsedMs: 34_200 })!;
    expect(micros).toBe(8_807 * 10 + 13_680 * 25);
    expect(micros).toBeLessThan(hold / 7);
    // BC2-1219 (F3): the same call broken BEFORE any visible output is no longer the whole hold: its input plus the same time bound (none of
    // its output was seen, so only the bound counts).
    expect(cutCallMicros({ ...tw06, phase: "before_output", reasoningUnseen: true, elapsedMs: 34_200 })).toBe(8_807 * 10 + 13_680 * 25);
  });
});

// Readers that do NOT count stream progress (the OpenAI learning reader, the Gemini product reader): a call cut after output streamed is charged
// the bytes received as output, never the input only (Opus review F1).
describe("a cut call on a route whose reader does not count progress charges the output received", () => {
  const geminiChunk = (n: number) => Buffer.from(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "g".repeat(400) + n }] } }] })}\r\n\r\n`);
  const openAiChunk = () => Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: "o".repeat(400) } }] })}\n\n`);
  async function cutAfter(chunks: number, chunk: (n: number) => Buffer, start: (transport: ProviderTransport) => Promise<{ deps: GatewayDependencies; url: string; body: unknown; token: string; read: () => Promise<readonly { spentMicros: number; estimatedMicros: number }[]>; held: () => number }>) {
    const reached = { done: false };
    const transport: ProviderTransport = async () => ({ status: 200, body: (async function* () { for (let i = 0; i < chunks; i++) yield chunk(i); reached.done = true; await hang(); })() });
    const w = await start(transport);
    const controller = new AbortController();
    const done = handleGateway(w.deps, { method: "POST", url: w.url, headers: { "content-type": "application/json", "x-api-key": w.token }, body: (async function* () { yield Buffer.from(JSON.stringify(w.body)); })(), signal: controller.signal }, new MemorySink());
    for (let i = 0; i < 400 && !reached.done; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 40));
    controller.abort(); await done;
    const rows = await w.read();
    return { micros: rows[0]!.spentMicros, estimated: rows[0]!.estimatedMicros, held: w.held(), logs: w.deps };
  }
  const gemini = (transport: ProviderTransport, thinking = false) => async () => {
    const g = await productGateway({ transport });
    const reserve = vi.spyOn(g.productMeter, "reserve");
    return { deps: g.deps, url: streamPath, body: { ...geminiBody, generationConfig: { maxOutputTokens: 8_192, thinkingConfig: { thinkingBudget: thinking ? 1_024 : 0 } } }, token: mint(), read: () => g.productMeter.read(productScope), held: () => reserve.mock.calls[0]![0].estimateMicros };
  };
  const runLearning = (chunks: number, model = "gpt-4.1-mini", effort?: string) => cutAfter(chunks, openAiChunk, async (transport) => {
    const keys = { connected: async () => true, keyFor: async () => "openai-key", vertexTarget: async () => undefined, refused: async () => undefined };
    const agentMeter = new LearningMeter(() => now);
    const learningMeter = new LearningMeter(() => now, undefined, undefined, { combineCompanyWith: agentMeter });
    const companyCaps = new FixedCapsSource({ task: 1_000_000_000, personMonth: 1_000_000_000, projectMonth: 1_000_000_000, companyMonth: 1_000_000_000 });
    const learning = createLearningRoutes({ keys, meter: learningMeter, companyCaps, lessons: { isOn: async () => true }, modelLimits: { maxOutputTokens: () => 8192 }, transport, transports: { openai: transport } });
    const g = setup({ meter: agentMeter, caps: companyCaps, keys: { keyFor: async () => { throw new Error("install key must not be read"); } }, learning });
    const reserve = vi.spyOn(learningMeter, "reserve");
    return { deps: g.deps, url: "/v1/learning/openai/chat/completions", body: { model, messages: [{ role: "user", content: "reflect" }], max_completion_tokens: 4_096, stream: true, ...(effort === undefined ? {} : { reasoning_effort: effort }) }, token: mint({ stp: LEARNING_STEP, mdl: [model] }), read: () => learningMeter.read({ iss: claims.iss, cid: claims.cid, pid: claims.pid, tid: claims.tid }), held: () => reserve.mock.calls[0]![0].estimateMicros };
  });
  const bytesOf = (n: number, chunk: (i: number) => Buffer) => Array.from({ length: n }, (_, i) => chunk(i).length).reduce((x, y) => x + y, 0);
  it("product Gemini stream (thinking off): the bytes received are output at ONE byte a token (two micro-dollars each at $2 a million), estimated, below the hold", async () => {
    const none = await cutAfter(0, geminiChunk, (t) => gemini(t)());
    const some = await cutAfter(10, geminiChunk, (t) => gemini(t)());
    expect(some.micros - none.micros).toBe(2 * bytesOf(10, geminiChunk));
    expect(some.micros).toBeLessThan(some.held);
    expect(some.estimated).toBe(some.micros);
    expect(none.estimated).toBe(none.micros);
  });
  it("product Gemini stream with thinking on (cannot be priced: the hidden thoughts are never streamed): the HOLD, estimated, with or without chunks", async () => {
    for (const chunks of [0, 10]) {
      const out = await cutAfter(chunks, geminiChunk, (t) => gemini(t, true)());
      expect(out.micros).toBe(out.held); expect(out.estimated).toBe(out.held);
    }
  });
  it("product Gemini *-latest aliases are not on the allow-list: the hold, even with thinkingBudget 0", async () => {
    for (const model of ["gemini-flash-latest", "gemini-pro-latest"]) {
      const out = await cutAfter(10, geminiChunk, async (t) => { const w = await gemini(t)(); return { ...w, url: streamPath.replace("gemini-2.5-flash", model) }; });
      expect(out.micros, model).toBe(out.held); expect(out.estimated).toBe(out.held);
    }
  });
  it("product Gemini 2.5 with no thinkingConfig thinks by default: the hold", async () => {
    const out = await cutAfter(10, geminiChunk, async (t) => { const w = await gemini(t)(); return { ...w, body: { ...geminiBody, generationConfig: { maxOutputTokens: 8_192 } } }; });
    expect(out.micros).toBe(out.held);
  });
  it("learning OpenAI stream, a non-reasoning model: the bytes received at one byte a token, estimated, below the hold", async () => {
    const none = await runLearning(0); const some = await runLearning(5);
    expect(some.micros - none.micros).toBe(2 * bytesOf(5, openAiChunk));
    expect(some.micros).toBeLessThan(some.held);
    expect(some.estimated).toBe(some.micros);
  });
  it("learning OpenAI stream, a reasoning, unknown or new model (gpt-5, codex, gpt-6), or a listed one with reasoning_effort: the hold (the reasoning is billed and never streamed)", async () => {
    for (const out of [await runLearning(10, "gpt-5-mini"), await runLearning(10, "gpt-4.1-mini", "low"), await runLearning(0, "gpt-5-mini"), await runLearning(10, "codex-mini-latest"), await runLearning(10, "gpt-6"), await runLearning(10, "some-new-model")]) { expect(out.micros).toBe(out.held); expect(out.estimated).toBe(out.held); }
  });
});

describe.each(FAMILIES)("a cut call that CAN reason without streaming it (%s)", (family) => {
  it("no usage read: the HOLD (the hidden reasoning is billed and unknowable), marked estimated, even after output streamed", async () => {
    const w = await world(family, false, true);
    for (const sent of [{ kind: "nothing" }, { kind: "text", text: TEXT }] as Sent[]) {
      const out = await w.cut(sent);
      const last = out.rows.map((r) => r.spentMicros);
      expect(last.every((v) => v >= out.held)).toBe(true);
      expect(estimatedOf(out.rows).every((v) => v > 0)).toBe(true);
    }
  });
  it("usage read in full (it counts the reasoning tokens): settles at the ACTUAL usage, not the hold", async () => {
    const w = await world(family, false, true);
    const out = await w.cut({ kind: "complete", text: TEXT });
    const actual = family === "openrouter" ? 1_234 : 1_000 + 40;
    expect(spent(out.rows).every((s) => s === actual)).toBe(true);
    expect(estimatedOf(out.rows).every((s) => s === 0)).toBe(true);
  });
});

describe("mayReasonUnseen decides by code, from the request and the model", () => {
  const bytes = (v: unknown) => Buffer.from(JSON.stringify(v));
  it("table: only a listed non-reasoning model is safe to estimate; everything else keeps the hold", () => {
    expect(mayReasonUnseen("anthropic", "claude-sonnet-4-5", bytes({ messages: [] }))).toBe(false);
    expect(mayReasonUnseen("anthropic", "claude-sonnet-4-5", bytes({ thinking: { type: "disabled" } }))).toBe(false);
    expect(mayReasonUnseen("anthropic", "claude-sonnet-4-5", bytes({ thinking: { type: "enabled", budget_tokens: 1_024 } }))).toBe(true);
    expect(mayReasonUnseen("anthropic", "claude-sonnet-4-5", bytes({ thinking: { type: "adaptive" } }))).toBe(true);
    expect(mayReasonUnseen("anthropic", "mystery-model", bytes({}))).toBe(true);
    for (const name of ["claude-3-haiku-20240307", "claude-3-5-sonnet-20241022", "claude-3-7-sonnet-20250219", "claude-sonnet-4-5-20250929", "claude-opus-4-1", "claude-haiku-4-5"]) expect(mayReasonUnseen("anthropic", name, bytes({})), name).toBe(false);
    // Claude 5.x think with NO `thinking` field (the thinking streams as empty text): every one of them, and anything new, keeps the hold.
    for (const name of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-sonnet-6", "claude-sonnet-4-5-latest", "claude-haiku-4-5x"]) { expect(mayReasonUnseen("anthropic", name, bytes({})), name).toBe(true); expect(mayReasonUnseen("bedrock", name, bytes({})), name).toBe(true); }
    expect(mayReasonUnseen("bedrock", "us.anthropic.claude-sonnet-5-5-20260101-v1:0", bytes({}))).toBe(true);
    expect(mayReasonUnseen("bedrock", "claude-haiku-4-5", bytes({ messages: [] }))).toBe(false);
    expect(mayReasonUnseen("bedrock", "us.anthropic.claude-haiku-4-5-20251001-v1:0", bytes({}))).toBe(false);
    expect(mayReasonUnseen("bedrock", "claude-haiku-4-5", bytes({ additionalModelRequestFields: { thinking: { type: "enabled" } } }))).toBe(true);
    expect(mayReasonUnseen("bedrock", "zai.glm-5", bytes({ messages: [] }))).toBe(true);
    expect(mayReasonUnseen("openrouter", "vendor/model", bytes({ reasoning: { enabled: false } }))).toBe(false);
    expect(mayReasonUnseen("openrouter", "vendor/model", bytes({ reasoning: { enabled: true, max_tokens: 1_024 } }))).toBe(true);
    expect(mayReasonUnseen("openrouter", "vendor/model", bytes({}))).toBe(true);
    for (const name of ["gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "gpt-4", "gpt-4-turbo", "gpt-3.5-turbo", "gpt-4.5-preview", "chatgpt-4o-latest"]) expect(mayReasonUnseen("openai", name, bytes({})), name).toBe(false);
    expect(mayReasonUnseen("openai", "gpt-4.1-mini", bytes({ reasoning_effort: "low" }))).toBe(true);
    expect(mayReasonUnseen("openai", "gpt-4.1-mini", bytes({ reasoning_effort: "none" }))).toBe(false);
    for (const name of ["gpt-5-mini", "gpt-5.1", "gpt-6", "o4-mini", "o3", "codex-mini-latest", "gpt-oss-120b", "gpt-4.1-reasoner", "gpt-40", "whatever"]) expect(mayReasonUnseen("openai", name, bytes({})), name).toBe(true);
    expect(mayReasonUnseen("openai", "gpt-5.1", bytes({ reasoning_effort: "none" }))).toBe(true);
    for (const name of ["gemini-2.0-flash", "gemini-1.5-pro", "gemini-1.5-flash-002", "gemini-2.0-flash-lite"]) expect(mayReasonUnseen("gemini", name, bytes({})), name).toBe(false);
    expect(mayReasonUnseen("gemini", "gemini-2.0-flash", bytes({ generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }))).toBe(true);
    expect(mayReasonUnseen("gemini", "gemini-2.0-flash", bytes({ generationConfig: { thinkingConfig: { includeThoughts: true } } }))).toBe(true);
    for (const name of ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-pro", "gemini-flash-latest", "gemini-pro-latest", "gemini-flash-lite-latest", "models/gemini-pro-latest"]) expect(mayReasonUnseen("gemini", name, bytes({})), name).toBe(true);
    const off = bytes({ generationConfig: { thinkingConfig: { thinkingBudget: 0 } } });
    expect(mayReasonUnseen("gemini", "gemini-2.5-flash", off)).toBe(false);
    expect(mayReasonUnseen("vertex", "gemini-2.5-flash-lite", off)).toBe(false);
    for (const name of ["gemini-2.5-pro", "gemini-flash-latest", "gemini-pro-latest", "gemini-3-flash"]) expect(mayReasonUnseen("vertex", name, off), name).toBe(true);
    expect(mayReasonUnseen("gemini", "gemini-2.5-flash", bytes({ generationConfig: { thinkingConfig: { thinkingBudget: 1_024 } } }))).toBe(true);
    expect(mayReasonUnseen("anthropic", "claude-x", Buffer.from("not json"))).toBe(true);
    expect(mayReasonUnseen("somewhere", "claude-x", bytes({}))).toBe(true);
  });
});

describe("a cut Claude 5.x call (it thinks with no `thinking` field)", () => {
  it.each(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"])("%s with no usage read keeps the hold; an older listed id settles at an estimate", async (model) => {
    const w = await world("anthropic_key", false, false, model);
    const out = await w.cut({ kind: "text", text: TEXT });
    expect(spent(out.rows).every((v) => v === out.held)).toBe(true);
    expect(estimatedOf(out.rows).every((v) => v === out.held)).toBe(true);
    const old = await (await world("anthropic_key", false, false, "claude-sonnet-4-5-20250929")).cut({ kind: "text", text: TEXT });
    expect(spent(old.rows)[0]).toBeLessThan(old.held / 2);
  });
});

// BC-1218 (owner 2026-12-18, "charge what was used"): a stream the PROVIDER broke after output began, on the company's own key, settles at the
// input plus the output seen (Bedrock bills what it processed and generated, never the worst case), marked estimated, once, on either meter.
describe.each(["bedrock_byo", "anthropic_key"] as const)("BC-1218 a provider-broken stream on the company's own key (%s)", (family) => {
  const receiptOn = family === "bedrock_byo";
  for (const durable of [false, true]) {
    it(`breaks after N output tokens: settles at input + N, estimated, once, below the hold (${durable ? "durable" : "in-memory"} meter)`, async () => {
      const w = await world(family, durable);
      const N = 37;
      const out = await w.broke({ kind: "text", text: "q".repeat(2 * N), inputTokens: 1_000 });
      expect(out.reasons).toEqual(["provider_after_output"]);
      const [micros] = spent(out.rows) as [number];
      // $1 and $2 a million: the provider's own 1,000 input tokens, plus N (+1 for the counted framing byte) output tokens at two micro-dollars.
      expect(micros).toBeGreaterThanOrEqual(1_000 + 2 * N); expect(micros).toBeLessThanOrEqual(1_000 + 2 * (N + 1));
      expect(micros).toBeLessThan(out.held / 4);
      expect(spent(out.rows).every((m) => m === micros)).toBe(true);
      expect(estimatedOf(out.rows).every((m) => m === micros)).toBe(true);
      expect(out.rows.every((r) => r.reservedMicros === 0)).toBe(true);
      expect(out.settled).toHaveLength(1);
      expect(out.settled[0]).toMatchObject({ costMicros: micros, estimated: true });
      if (receiptOn) expect(out.receipt).toMatchObject({ status: "estimated", reason: "missing_usage", neverConfirmed: true, billing: "external_provider", billableMicros: { state: "available", value: 0 }, amountMicros: { state: "available", value: micros }, originalReservationMicros: { state: "available", value: out.held }, usageComplete: false });
    });
  }

  it("BC2-1219: breaks before any output (a model that does not reason unseen): the input only, estimated, once (no longer the whole hold)", async () => {
    const w = await world(family);
    const out = await w.broke({ kind: "started", inputTokens: 1_000 });
    expect(out.reasons).toEqual(["provider_before_output"]);
    // The provider's own 1,000 input tokens at $1 a million; nothing was generated.
    expect(spent(out.rows)).toEqual(out.rows.map(() => 1_000));
    expect(estimatedOf(out.rows)).toEqual(out.rows.map(() => 1_000));
    expect(out.settled).toHaveLength(1);
    if (receiptOn) expect(out.receipt).toMatchObject({ status: "estimated", reason: "missing_usage", neverConfirmed: true, amountMicros: { state: "available", value: 1_000 }, originalReservationMicros: { state: "available", value: out.held } });
  });

  it("a call that may reason unseen: output charged at least send-to-break x the rate, still below the hold", async () => {
    const w = await world(family, false, true);
    const out = await w.broke({ kind: "text", text: "q".repeat(20), inputTokens: 1_000 }, 2_000, 16_000);
    expect(out.reasons).toEqual(["provider_after_output"]);
    const [micros] = spent(out.rows) as [number];
    expect(micros).toBe(1_000 + unseenReasoningTokens(2_000) * 2);
    expect(micros).toBeLessThan(out.held);
    expect(estimatedOf(out.rows).every((m) => m === micros)).toBe(true);
  });
});

describe("BC-1218 review: a provider-broken stream on a custom endpoint whose model may reason unseen", () => {
  it("keeps the hold, estimated, once (the time bound is for Claude routes only)", async () => {
    const w = await world("endpoint", false, true);
    const out = await w.broke({ kind: "text", text: "q".repeat(20), inputTokens: 1_000 }, 2_000);
    expect(out.reasons).toEqual(["provider_after_output"]);
    expect(spent(out.rows).every((m) => m === out.held)).toBe(true);
    expect(estimatedOf(out.rows).every((m) => m === out.held)).toBe(true);
    expect(out.settled).toHaveLength(1);
  });

  it("a model that does not reason unseen on the same route settles at input + output seen, below the hold", async () => {
    const w = await world("endpoint");
    const out = await w.broke({ kind: "text", text: "q".repeat(20), inputTokens: 1_000 }, 2_000);
    expect(out.reasons).toEqual(["provider_after_output"]);
    const [micros] = spent(out.rows) as [number];
    expect(micros).toBeGreaterThan(0); expect(micros).toBeLessThan(out.held / 4);
    expect(out.settled).toHaveLength(1);
  });
});

// BC2-1219 (owner 2026-12-19). F2: the time bound on unseen reasoning starts at the provider's FIRST stream event (the gateway's own clock), not
// at the send; with no stream event at all it falls back to the send. F3: on a Claude route (Bedrock, the Anthropic API) a stream the provider
// broke BEFORE any visible output settles at the input plus that bound, capped at the hold, like a break after output; other providers keep the hold.
describe.each(["bedrock_byo", "anthropic_key"] as const)("BC2-1219 the time bound and a break before output on the company's own key (%s)", (family) => {
  const receiptOn = family === "bedrock_byo";
  it("F2: the bound runs from the first stream event, not the send (20 s of queue and prefill are not charged)", async () => {
    const w = await world(family, false, true);
    // The first event comes 20 s after the send, the next two 1 s apart, and the stream breaks 2 s after the last: 4 s from the first event.
    const out = await w.broke({ kind: "text", text: "q".repeat(20), inputTokens: 1_000 }, 2_000, 16_000, 20_000, 1_000);
    expect(out.reasons).toEqual(["provider_after_output"]);
    expect(spent(out.rows)).toEqual(out.rows.map(() => 1_000 + unseenReasoningTokens(4_000) * 2));
    expect(out.settled).toHaveLength(1);
  });

  it("F2: no stream event ever came (the head, then the break): the bound falls back to the send", async () => {
    const w = await world(family, false, true);
    const out = await w.broke({ kind: "nothing" }, 2_000, 16_000);
    expect(out.reasons).toEqual(["provider_before_output"]);
    const [micros] = spent(out.rows) as [number];
    // No start event: the input is the request's bytes at four a token; the output is the time bound from the send.
    const bound = unseenReasoningTokens(2_000) * 2;
    expect(micros).toBeGreaterThan(bound); expect(micros).toBeLessThan(bound + out.bytes);
    expect(micros).toBeLessThan(out.held);
    expect(out.settled).toHaveLength(1);
  });

  for (const durable of [false, true]) {
    it(`F3: a break before any visible output charges the input + the time bound from the first event, capped at the hold, estimated, once (${durable ? "durable" : "in-memory"} meter)`, async () => {
      const w = await world(family, durable, true);
      // The start event 5 s after the send, then 3 s of thinking the stream never showed, then the break.
      const out = await w.broke({ kind: "started", inputTokens: 1_000 }, 3_000, 16_000, 5_000);
      expect(out.reasons).toEqual(["provider_before_output"]);
      const micros = 1_000 + unseenReasoningTokens(3_000) * 2;
      expect(spent(out.rows)).toEqual(out.rows.map(() => micros));
      expect(estimatedOf(out.rows)).toEqual(out.rows.map(() => micros));
      expect(out.rows.every((r) => r.reservedMicros === 0)).toBe(true);
      expect(micros).toBeLessThan(out.held / 2);
      expect(out.settled).toHaveLength(1);
      expect(out.settled[0]).toMatchObject({ costMicros: micros, estimated: true });
      if (receiptOn) expect(out.receipt).toMatchObject({ status: "estimated", reason: "missing_usage", neverConfirmed: true, billing: "external_provider", billableMicros: { state: "available", value: 0 }, amountMicros: { state: "available", value: micros }, originalReservationMicros: { state: "available", value: out.held }, usageComplete: false });
      // Capped at the hold, like a break after output: 60 s of silent thinking (24,000 tokens) over a 16,000-token hold settles at the hold, as the same estimate.
      const long = await w.broke({ kind: "started", inputTokens: 1_000 }, 60_000, 16_000, 5_000);
      expect(long.reasons).toEqual(["provider_before_output", "provider_before_output"]);
      expect(1_000 + unseenReasoningTokens(60_000) * 2).toBeGreaterThan(long.held);
      expect(long.rows.every((r) => r.reservedMicros === 0)).toBe(true);
      expect(long.settled).toHaveLength(2);
      expect(long.settled[1]).toMatchObject({ costMicros: long.held, estimated: true });
      if (receiptOn) expect(long.receipt).toMatchObject({ status: "estimated", reason: "missing_usage", neverConfirmed: true, amountMicros: { state: "available", value: long.held }, originalReservationMicros: { state: "available", value: long.held } });
    });
  }
});

describe("BC2-1219 other providers on the company's key: a break before output keeps the hold", () => {
  for (const [family, reasoning] of [["endpoint", true], ["endpoint", false], ["openrouter", true], ["openrouter", false]] as const) {
    it(`${family}, ${reasoning ? "may reason unseen" : "does not reason"}: the whole hold, estimated, once`, async () => {
      const w = await world(family, false, reasoning);
      const out = await w.broke({ kind: "started", inputTokens: 1_000 }, 3_000, 4_096, 5_000);
      expect(out.reasons).toEqual(["provider_before_output"]);
      expect(spent(out.rows).every((m) => m === out.held)).toBe(true);
      expect(estimatedOf(out.rows).every((m) => m === out.held)).toBe(true);
      expect(out.settled).toHaveLength(1);
    });
  }

  it("cutCallMicros: before output only Claude provider words settle on the company's key; a connection broken before any head keeps the hold", () => {
    const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 4_000_000, estimated: false };
    const base = { inputBytes: 4_000, outputBytes: 0, price, plainInput: true, reservationMicros: 10_000_000, phase: "before_output" as const, cause: "provider" as const, ownBedrock: false, elapsedMs: 10_000 };
    for (const provider of ["bedrock", "anthropic"]) {
      expect(cutCallMicros({ ...base, provider, reasoningUnseen: true }), provider).toBe(1_000 + 4_000 * 4);
      expect(cutCallMicros({ ...base, provider }), provider).toBe(1_000);
      expect(cutCallMicros({ ...base, provider, reasoningUnseen: true, elapsedMs: 3_600_000, reservationMicros: 50_000 }), provider).toBe(50_000);
      expect(cutCallMicros({ ...base, provider, phase: "before_events", reasoningUnseen: true }), provider).toBeUndefined();
      expect(cutCallMicros({ ...base, provider, reasoningUnseen: true, elapsedMs: Number.NaN }), provider).toBeUndefined();
    }
    for (const provider of ["openai", "gemini", "vertex", "endpoint", "openrouter", "some-new-provider", undefined]) {
      for (const reasoningUnseen of [true, false]) expect(cutCallMicros({ ...base, ...(provider === undefined ? {} : { provider }), reasoningUnseen }), String(provider)).toBeUndefined();
    }
    // A call WE cut that may reason unseen on the company's key: unchanged, the hold.
    expect(cutCallMicros({ ...base, provider: "bedrock", cause: "aborted", reasoningUnseen: true })).toBeUndefined();
    // Money the provider itself reported is measured: never replaced by the estimate (settled as reported); a project gateway's floor is not.
    for (const phase of ["before_output", "after_output"] as const) {
      expect(cutCallMicros({ ...base, phase, provider: "anthropic", reportedMicros: 30 }), phase).toBeUndefined();
      expect(cutCallMicros({ ...base, phase, provider: "anthropic", reportedMicros: 30, reportedFloor: true }), phase).toBe(1_000);
    }
  });

  it("reasoningElapsedMs and firstEventTime: from the first stream event when one came, else from the send; NaN when never sent", () => {
    expect(reasoningElapsedMs(30_000, 1_000, 21_000)).toBe(9_000);
    expect(reasoningElapsedMs(30_000, 1_000, Number.NaN)).toBe(29_000);
    expect(reasoningElapsedMs(30_000, 1_000)).toBe(29_000);
    expect(reasoningElapsedMs(30_000, Number.NaN, Number.NaN)).toBeNaN();
    // firstEventTime: the first read that carried bytes sets it; later reads and empty reads never move it.
    let at = 5_000; const clock = () => at;
    let first = firstEventTime(Number.NaN, 0, clock);
    expect(first).toBeNaN();
    first = firstEventTime(first, 12, clock); expect(first).toBe(5_000);
    at = 9_000; first = firstEventTime(first, 40, clock); expect(first).toBe(5_000);
  });
});
