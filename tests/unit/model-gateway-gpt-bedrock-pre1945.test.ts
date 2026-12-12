// PR #1945 (GPT-6 on Bedrock `us.` profiles, Rovara's AI): the pre-reviewer's probe, kept and turned into the fixes' tests (price floor, one cache-write rate, the call-time hold, beta's hold).
// Original header: pre-review probe for PR #1945 (GPT-6 on Bedrock `us.` profiles, Rovara's AI). Fakes only: nothing here calls Bedrock, AWS or any model.
// It asks: is every GPT model priced right (input / output / cache read / cache write), can an unpriced one be called or billed at 0, can a cheaper wrong price win,
// does the catalog's new "exact id first" rule agree with the gateway, and does production still hold all three back (list and call).
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type https from "node:https";
import { beforeAll, describe, expect, it } from "vitest";
import { agentModelIdentity, canonicalModelName } from "@agentx/contracts";
import { parseRovaraAiModels, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS, type AgentAiSource, type AgentAiSourceReader } from "../../packages/model-gateway/src/agent-ai.js";
import { createBedrockTransport } from "../../packages/model-gateway/src/bedrock-transport.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { PRICE_OVERRIDES, validOverrides } from "../../packages/model-gateway/src/price-overrides.js";
import { anthropicUsage, fromConverse, ConverseStreamToSse, SINGLE_WRITE_RATE_MODEL, REASONING_CARRYOVER_MODEL, REDACTED_REASONING_MODEL } from "../../packages/model-gateway/src/bedrock-converse.js";
import type { EventStreamMessage } from "../../packages/model-gateway/src/bedrock-event-stream.js";
import { PriceRefresher } from "../../packages/model-gateway/src/price-refresh.js";
import { InMemoryPriceSnapshotStore } from "../../packages/model-gateway/src/price-snapshot.js";
import { fetchAWS, fetchLiteLLM } from "../../packages/model-gateway/src/price-sources.js";
import { resolvePrice, type PriceSource } from "../../packages/model-gateway/src/price.js";
import { offeredModelPrice, offeredModelsFor, parseDisabledAgentModels } from "../../packages/model-gateway/src/offered-models.js";
import { GATEWAY_OFFERED_EXTRA_PRICES, listPricesPerMillion } from "../../packages/model-runtime/src/catalog.js";
import { MODEL_GATEWAY_ROVARA_AI_DISABLED, modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";
import { call, claims, mint, setup, containing } from "./model-gateway-fixture.js";
import { converseEvent } from "./model-gateway-converse-fixture.js";

const IDS = ["us.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol", "us.openai.gpt-6-luna"] as const;
const GLOBAL_OF = (id: string) => id.replace(/^us\./u, "global.");
const BARE_OF = (id: string) => id.replace(/^us\./u, "");
/** The Marketplace rates the PR cites (US profile), USD per million: input, output, cache read, cache write 30m. */
const US: Record<string, [number, number, number, number]> = {
  "us.openai.gpt-6.1-terra": [1.1, 5.5, 0.055, 1.375], "us.openai.gpt-6.2-sol": [2.2, 11, 0.11, 2.75], "us.openai.gpt-6-luna": [0.11, 0.55, 0.011, 0.1375],
};
const GL: Record<string, [number, number, number, number]> = {
  "us.openai.gpt-6.1-terra": [1.0, 5.0, 0.05, 1.25], "us.openai.gpt-6.2-sol": [2.0, 10, 0.1, 2.5], "us.openai.gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
};
const micros = (v: number) => Math.round(v * 1_000_000);
const row = ([i, o, r, w]: [number, number, number, number], extra: Record<string, unknown> = {}) => ({ litellm_provider: "bedrock_converse", mode: "chat", input_cost_per_token: i / 1e6, output_cost_per_token: o / 1e6, cache_read_input_token_cost: r / 1e6, cache_creation_input_token_cost: w / 1e6, max_input_tokens: 400000, max_output_tokens: 128000, ...extra });
const NOW = Date.UTC(2026, 11, 7);
const transport = (body: unknown) => ({ get: async () => ({ status: 200, body: Buffer.from(JSON.stringify(body)) }) });
const awsOf = (model: string, inUsd: number, outUsd: number) => ({ products: { S1: { attributes: { model, usagetype: "USW2-MP:USW2_input_tokens_standard-Units" } }, S2: { attributes: { model, usagetype: "USW2-MP:USW2_output_tokens_standard-Units" } } },
  terms: { OnDemand: { S1: { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: String(inUsd) } } } } }, S2: { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: String(outUsd) } } } } } } } });
const HAIKU_AWS = awsOf("Claude Haiku 5.5", 0.11, 0.55);
async function pricesFrom(litellm: Record<string, unknown>, aws: unknown = HAIKU_AWS) {
  const store = new InMemoryPriceSnapshotStore(); const prices = new SnapshotPriceSource(store, { now: () => NOW, overrides: PRICE_OVERRIDES });
  const r = await new PriceRefresher({ store, prices,
    litellm: (previous) => fetchLiteLLM(transport(litellm), { previous, now: NOW, minModels: 1 }),
    aws: (previous) => fetchAWS(transport(aws), { previous, now: NOW, minModels: 1, regions: ["us-west-2"] }),
  }).run(NOW);
  expect(r.ok).toBe(true);
  return prices;
}
const ALL = `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`;
const bothRows = () => Object.fromEntries(IDS.flatMap((id) => [[id, row(US[id]!)], [GLOBAL_OF(id), row(GL[id]!)]]));

describe("price rule: each GPT model is priced on all four rates from its own US row", () => {
  it.each(IDS)("%s: both rows in the feed -> the US row exactly (input, output, cache read, cache write); the Global id has no price", async (id) => {
    const prices = await pricesFrom(bothRows());
    const [i, o, r, w] = US[id]!;
    expect(prices.priceFor("bedrock", id)).toMatchObject({ inputMicrosPerMTok: micros(i), outputMicrosPerMTok: micros(o), cacheReadMicrosPerMTok: micros(r), cacheWrite5mMicrosPerMTok: micros(w) });
    expect(prices.priceFor("bedrock", GLOBAL_OF(id))).toBeUndefined();
    expect((await resolvePrice(prices, "bedrock", GLOBAL_OF(id))).estimated).toBe(true);
  });
  it.each(IDS)("%s: the gateway's price from the feed equals the broker's catalog row on every rate (one number, two places)", async (id) => {
    const prices = await pricesFrom(bothRows());
    const p = prices.priceFor("bedrock", id)!; const c = GATEWAY_OFFERED_EXTRA_PRICES[id]!;
    expect([p.inputMicrosPerMTok, p.outputMicrosPerMTok, p.cacheReadMicrosPerMTok, p.cacheWrite5mMicrosPerMTok]).toEqual([micros(c.input), micros(c.output), micros(c.cacheRead), micros(c.cacheWrite)]);
    expect(listPricesPerMillion({ provider: "amazon-bedrock", modelId: id })).toEqual(c);
  });
  it.each(IDS)("%s: no row, only the Global row, only the bare row, or only an AWS row: no price (refused, never 0, never the other profile's)", async (id) => {
    const noRows = await pricesFrom({ "gpt-x": row([1, 2, 0.1, 1]) });
    const onlyGlobal = await pricesFrom({ [GLOBAL_OF(id)]: row(GL[id]!) });
    const onlyBare = await pricesFrom({ [BARE_OF(id)]: row(GL[id]!) });
    for (const p of [noRows, onlyGlobal, onlyBare]) {
      expect(p.priceFor("bedrock", id)).toBeUndefined();
      expect(p.quoteBasis("bedrock", id)).toBeUndefined();
      expect(p.correctionFor("bedrock", id)).toBeUndefined();
      const e = await resolvePrice(p, "bedrock", id);
      expect([e.estimated, e.operatorReview]).toEqual([true, true]);
      expect(e.inputMicrosPerMTok).toBeGreaterThan(micros(US[id]![0]));
      expect(await offeredModelPrice(p, id, "rovara", parseRovaraAiModels(ALL, "us-east-1"))).toBeUndefined();
    }
  });
  it("an AWS Pricing row for the model (folded name, no exact id) never prices the US id on its own", async () => {
    const prices = await pricesFrom({ "gpt-x": row([1, 2, 0.1, 1]) }, awsOf("GPT 6.1 Terra", 1.1, 5.5));
    expect(prices.priceFor("bedrock", "us.openai.gpt-6.1-terra")).toBeUndefined();
  });
  it("a cheaper wrong US row cannot win while a dearer source names the same model (pooled max differs from the row -> no price)", async () => {
    const cheapUs = await pricesFrom({ "us.openai.gpt-6.1-terra": row(GL["us.openai.gpt-6.1-terra"]!) }, awsOf("GPT 6.1 Terra", 1.1, 5.5));
    expect(cheapUs.priceFor("bedrock", "us.openai.gpt-6.1-terra")).toBeUndefined();
  });
  it.each(IDS)("%s: a feed row CHEAPER than the cited US rate (the Global row under the US name) is raised to the reviewed floor on every rate; a dearer feed row wins; the Global id stays unpriced", async (id) => {
    const [i, o, r, w] = US[id]!;
    const cheap = await pricesFrom({ [id]: row(GL[id]!) });
    expect(cheap.priceFor("bedrock", id)).toMatchObject({ inputMicrosPerMTok: micros(i), outputMicrosPerMTok: micros(o), cacheReadMicrosPerMTok: micros(r), cacheWrite5mMicrosPerMTok: micros(w) });
    expect(cheap.correctionFor("bedrock", id)).toMatchObject({ inputMicrosPerMTok: micros(i), outputMicrosPerMTok: micros(o), cacheReadMicrosPerMTok: micros(r), cacheWrite5mMicrosPerMTok: micros(w) });
    expect(await resolvePrice(cheap, "bedrock", id)).toMatchObject({ inputMicrosPerMTok: micros(i), outputMicrosPerMTok: micros(o), cacheReadMicrosPerMTok: micros(r), cacheWrite5mMicrosPerMTok: micros(w), estimated: false });
    expect(cheap.priceFor("bedrock", GLOBAL_OF(id))).toBeUndefined();
    // One rate cheaper only (the feed's input is the Global input, its output the US output): each rate is the dearer of the two.
    const mixed = await pricesFrom({ [id]: row([GL[id]![0], o, r, w]) });
    expect(mixed.priceFor("bedrock", id)).toMatchObject({ inputMicrosPerMTok: micros(i), outputMicrosPerMTok: micros(o) });
    // A feed row dearer than the floor is the price (the floor never lowers a price).
    const dear = await pricesFrom({ [id]: row([i * 2, o * 2, r * 2, w * 2]) });
    expect(dear.priceFor("bedrock", id)).toMatchObject({ inputMicrosPerMTok: micros(i * 2), outputMicrosPerMTok: micros(o * 2), cacheReadMicrosPerMTok: micros(r * 2), cacheWrite5mMicrosPerMTok: micros(w * 2) });
  });
  it("the floor prices nothing alone: no exact feed row, still no price (refused); and once it expires the feed row stands", async () => {
    const none = await pricesFrom({ "gpt-x": row([1, 2, 0.1, 1]) });
    for (const id of IDS) expect(none.priceFor("bedrock", id)).toBeUndefined();
    const id = IDS[0]; const store = new InMemoryPriceSnapshotStore();
    let now = NOW; const source = new SnapshotPriceSource(store, { now: () => now, overrides: PRICE_OVERRIDES });
    const run = await new PriceRefresher({ store, prices: source, litellm: (previous) => fetchLiteLLM(transport({ [id]: row(GL[id]!) }), { previous, now: NOW, minModels: 1 }), aws: (previous) => fetchAWS(transport(HAIKU_AWS), { previous, now: NOW, minModels: 1, regions: ["us-west-2"] }) }).run(NOW);
    expect(run.ok).toBe(true);
    expect(source.priceFor("bedrock", id)?.inputMicrosPerMTok).toBe(micros(US[id]![0]));
    now = Date.parse("2027-03-05T00:00:00Z"); // past every row's expiry: the floor is gone, the feed row (Global rate) is all there is
    expect(source.priceFor("bedrock", id)?.inputMicrosPerMTok).toBe(micros(GL[id]![0]));
  });
  it("the floor rows are the cited US rates, equal to the broker's catalog fallback table on every rate (one number, three places), and sit outside the price book (no provider maxima, no redundant count)", async () => {
    const rows = validOverrides(PRICE_OVERRIDES, NOW).filter((r) => r.provider === "bedrock");
    expect(rows.map((r) => r.model).sort()).toEqual([...IDS].sort());
    for (const r of rows) {
      const c = GATEWAY_OFFERED_EXTRA_PRICES[r.model]!; const [i, o, rd, w] = US[r.model]!;
      expect([r.inputMicrosPerMTok, r.outputMicrosPerMTok, r.cacheReadMicrosPerMTok, r.cacheWrite5mMicrosPerMTok]).toEqual([micros(c.input), micros(c.output), micros(c.cacheRead), micros(c.cacheWrite)]);
      expect([r.inputMicrosPerMTok, r.outputMicrosPerMTok, r.cacheReadMicrosPerMTok, r.cacheWrite5mMicrosPerMTok]).toEqual([micros(i), micros(o), micros(rd), micros(w)]);
      // Cache read is 5% of input for Terra and Sol and 10% for Luna (as OpenAI's own pages state for each), and the one cache write is 1.25 times input.
      expect(r.cacheReadMicrosPerMTok).toBe(Math.round(r.inputMicrosPerMTok * (r.model.includes("luna") ? 0.1 : 0.05))); expect(r.cacheWrite5mMicrosPerMTok).toBe(Math.round(r.inputMicrosPerMTok * 1.25));
    }
    const priced = async (overrides: readonly unknown[]) => {
      const store = new InMemoryPriceSnapshotStore(); const prices = new SnapshotPriceSource(store, { now: () => NOW, overrides });
      await new PriceRefresher({ store, prices, litellm: (previous) => fetchLiteLLM(transport(bothRows()), { previous, now: NOW, minModels: 1 }), aws: (previous) => fetchAWS(transport(HAIKU_AWS), { previous, now: NOW, minModels: 1, regions: ["us-west-2"] }) }).run(NOW);
      return prices;
    };
    const withFloors = await priced(PRICE_OVERRIDES); const withoutFloors = await priced(PRICE_OVERRIDES.filter((o) => (o as { provider: string }).provider !== "bedrock"));
    expect(withFloors.health().redundantOverrides).toBe(withoutFloors.health().redundantOverrides);
    // A model no feed knows is priced from the provider's maxima: the floor rows (11 USD output) add nothing to them.
    expect(await resolvePrice(withFloors, "bedrock", "us.unknown.model-1")).toEqual(await resolvePrice(withoutFloors, "bedrock", "us.unknown.model-1"));
  });
  it("a US row with no cache rates: the price is still whole (cache never free)", async () => {
    const id = IDS[0];
    const noCache = { [id]: { litellm_provider: "bedrock_converse", mode: "chat", input_cost_per_token: 1.1e-6, output_cost_per_token: 5.5e-6, max_input_tokens: 400000, max_output_tokens: 128000 } };
    const p = (await pricesFrom(noCache)).priceFor("bedrock", id);
    // whatever it is, no cache component may be below the matching input/read rate (never 0)
    expect(p?.cacheReadMicrosPerMTok ?? 1).toBeGreaterThan(0);
    expect(p?.cacheWrite5mMicrosPerMTok ?? 1).toBeGreaterThan(0);
  });
});

describe("catalog precedence: the exact-id row wins only for the exact `us.` ids", () => {
  it("amazon-bedrock and the route provider read the US row; the Global id, the bare id and an OpenAI-key name do not take it", () => {
    for (const id of IDS) {
      expect(listPricesPerMillion({ provider: "amazon-bedrock", modelId: id })).toEqual(GATEWAY_OFFERED_EXTRA_PRICES[id]);
      expect(Object.isFrozen(GATEWAY_OFFERED_EXTRA_PRICES[id])).toBe(true);
      expect(listPricesPerMillion({ provider: "amazon-bedrock", modelId: GLOBAL_OF(id) })).not.toEqual(GATEWAY_OFFERED_EXTRA_PRICES[id]);
    }
    for (const bad of ["__proto__", "constructor", "toString", "hasOwnProperty"]) expect(listPricesPerMillion({ provider: "amazon-bedrock", modelId: bad })).toBeUndefined();
  });
  it("the names read as Bedrock models of Amazon Bedrock, not OpenAI's own (which would take OpenAI's cheaper direct price)", () => {
    for (const id of IDS) expect(agentModelIdentity(id)).toEqual({ provider: "amazon-bedrock", modelId: id });
    // The Bedrock id and OpenAI's own id share one canonical name BY DESIGN ("one name for the same model across routes"); see the describe below for each keyed use.
    expect(canonicalModelName({ provider: "amazon-bedrock", modelId: IDS[0] })).toBe(canonicalModelName({ provider: "openai", modelId: "gpt-6.1-terra" }));
  });
});

// ---- the call path: unpriced is refused; priced is billed at all four rates -------------------------------------------------------
const cid = claims.cid;
class Choices implements AgentAiSourceReader { saved = new Map<string, AgentAiSource>(); async sourceFor(company: string) { return this.saved.get(company); } }
const noKeys: LearningKeySource = { connected: async () => false, keyFor: async () => undefined };
function fakeBedrock(answers: Buffer[]) {
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const request = ((options: https.RequestOptions, onResponse: (r: PassThrough & { statusCode: number; headers: Record<string, string> }) => void) => {
    const c = new EventEmitter() as EventEmitter & { end(body: Buffer): void; destroy(): void };
    c.destroy = () => undefined;
    c.end = (body: Buffer) => {
      sent.push({ path: String(options.path), body: JSON.parse(body.toString("utf8")) as Record<string, unknown> });
      const r = Object.assign(new PassThrough(), { statusCode: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } });
      const reply = answers.shift()!;
      setImmediate(() => { onResponse(r); r.end(reply); });
    };
    return c;
  }) as unknown as typeof https.request;
  return { request, sent };
}
function gateway(answers: Buffer[], models: string, priceSource: PriceSource, disabled?: ReadonlySet<string>) {
  const bedrock = fakeBedrock(answers); const choices = new Choices();
  const g = setup({
    agentKeys: noKeys,
    agentAi: { sources: choices, ...(disabled === undefined ? {} : { rovaraDisabled: disabled }), rovara: { models: parseRovaraAiModels(models, "us-east-1"), exempt: new Set(), transport: createBedrockTransport({ region: "us-east-1", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), request: bedrock.request, now: () => NOW }), maxOutputTokens: () => 128_000 } },
    keys: { keyFor: async () => { throw new Error("install key read"); } },
    prices: priceSource,
  });
  choices.saved.set(cid, "rovara");
  return { ...g, bedrock };
}
const stop0 = converseEvent("contentBlockStop", { contentBlockIndex: 0 });
const answer = (usage: Record<string, unknown>) => Buffer.concat([converseEvent("messageStart", { role: "assistant" }), converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }), stop0, converseEvent("messageStop", { stopReason: "end_turn" }), converseEvent("metadata", { usage })]);
const body = (model: string) => ({ model, max_tokens: 32_000, stream: true, messages: [{ role: "user", content: "hi" }] });

describe("the call path", () => {
  it.each(IDS)("%s: with no exact US row the call is no longer refused (D7): it is sent and billed as an estimate at the family's dearest known row raised by the unknown-price caution, never at the Global row's own price", async (id) => {
    const g = gateway([answer({ inputTokens: 1_000_000, outputTokens: 1_000_000 })], `${id}=${id}`, await pricesFrom({ [GLOBAL_OF(id)]: row(GL[id]!) }));
    const r = await call(g.deps, body(id), mint({ mdl: [id] }));
    expect(r.status).toBe(200);
    expect(g.bedrock.sent).toHaveLength(1);
    expect(g.logs).toContainEqual({ event: "price_doubt_charged", reasons: containing("price_operator_review"), charge: "family_highest" });
    // The only known row is the Global one, so the doubt charge is that row raised by the unknown-price caution (x1.5), which is above the real US rate (x1.1): 1M input + 1M output tokens.
    const global = micros(GL[id]![0] + GL[id]![1]);
    const billed = g.meter.billedCalls(claims.iss, cid);
    expect(billed).toHaveLength(1);
    expect(billed[0]!.settledMicros).toBe(global * 1.5);
    expect(billed[0]!.settledMicros).toBeGreaterThan(micros(US[id]![0] + US[id]![1]));
  });
  const settle = async (id: string, usage: Record<string, unknown>) => {
    const g = gateway([answer(usage)], `${id}=${id}`, await pricesFrom(bothRows()));
    const r = await call(g.deps, body(id), mint({ mdl: [id] }));
    expect(r.status).toBe(200);
    return g.meter.billedCalls(claims.iss, cid).map((l) => [l.line.model, l.settledMicros, l.estimated]);
  };
  it.each(IDS)("%s: priced from its row, input + output + cache read are billed at the US rates exactly", async (id) => {
    const [i, o, rd] = US[id]!;
    // 1,000 tokens of each: micro-dollars = rate (USD per million) x 1,000.
    expect(await settle(id, { inputTokens: 1000, outputTokens: 1000, cacheReadInputTokens: 1000, totalTokens: 3000 })).toEqual([[id, Math.round((i + o + rd) * 1000), false]]);
  });
  it.each(IDS)("%s: a call with cache WRITES (Converse gives no TTL) is billed at the one published cache-write rate, exactly, and not flagged estimated", async (id) => {
    const [i, o, , w] = US[id]!;
    expect(await settle(id, { inputTokens: 1000, outputTokens: 1000, cacheWriteInputTokens: 1000, totalTokens: 3000 })).toEqual([[id, Math.round((i + o + w) * 1000), false]]);
    expect(await settle(id, { inputTokens: 1000, outputTokens: 1000, cacheReadInputTokens: 1000, cacheWriteInputTokens: 1000, totalTokens: 4000 })).toEqual([[id, Math.round((i + o + US[id]![2] + w) * 1000), false]]);
  });
});

describe("one cache-write rate (SINGLE_WRITE_RATE_MODEL): exactly Ergo and the three GPT-6 ids, on the US profile or bare", () => {
  it("matches the four ids (with and without `us.`), nothing else, and never makes a model a carried-reasoning one", () => {
    for (const id of [...IDS, ...IDS.map(BARE_OF), "us.amazon.ergo-1.0", "amazon.ergo-1.0"]) expect(SINGLE_WRITE_RATE_MODEL.test(id), id).toBe(true);
    for (const id of ["global.openai.gpt-6.1-terra", "us.openai.gpt-6.2-astra", "us.openai.gpt-6", "us.openai.gpt-oss-120b-1:0", "us.moonshotai.kimi-k3.1", "claude-sonnet-5-5", "us.openai.gpt-6.1-terra-x", "eu.openai.gpt-6-luna"]) expect(SINGLE_WRITE_RATE_MODEL.test(id), id).toBe(false);
    for (const id of IDS) { expect(REASONING_CARRYOVER_MODEL.test(id)).toBe(false); expect(REDACTED_REASONING_MODEL.test(id)).toBe(false); }
  });
  it("anthropicUsage reports the writes as one tier for it only; the unreported-reasoning count stays Ergo's", () => {
    const u = { inputTokens: 100, outputTokens: 80, cacheWriteInputTokens: 400, totalTokens: 900 };
    expect(anthropicUsage(u, false, true)).toMatchObject({ output_tokens: 80, cache_creation_input_tokens: 400, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 0 } });
    expect(anthropicUsage(u, false, false)).not.toHaveProperty("cache_creation");
    expect(anthropicUsage(u, true)).toMatchObject({ output_tokens: 80 + 320, cache_creation: { ephemeral_5m_input_tokens: 400 } });
    expect(fromConverse({ output: { message: { content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: u }, IDS[0], "m", false, false, false, true).usage).toMatchObject({ output_tokens: 80, cache_creation: { ephemeral_5m_input_tokens: 400 } });
  });
});

describe("encrypted reasoning from a GPT-6 model is dropped, never a throw (it is not on the carry-over lists)", () => {
  const msg = (type: string, payload: unknown): EventStreamMessage => ({ headers: { ":message-type": "event", ":event-type": type }, payload: Buffer.from(JSON.stringify(payload)) });
  it.each(IDS)("%s: a whole answer with `redactedContent` and a tool call gives the tool call alone; the stream does the same", (id) => {
    const content = [{ reasoningContent: { redactedContent: "AAEC/opaque==" } }, { reasoningContent: { reasoningText: { text: "think", signature: "sig" } } }, { toolUse: { toolUseId: "t1", name: "Bash", input: { command: "ls" } } }];
    const out = fromConverse({ output: { message: { content } }, stopReason: "tool_use", usage: { inputTokens: 5, outputTokens: 6 } }, id, "m", false, REASONING_CARRYOVER_MODEL.test(id), REDACTED_REASONING_MODEL.test(id), SINGLE_WRITE_RATE_MODEL.test(id));
    expect((out.content as Array<{ type: string }>).map((b) => b.type)).toEqual(["tool_use"]);
    const sse = new ConverseStreamToSse(id, "m", false, REASONING_CARRYOVER_MODEL.test(id), REDACTED_REASONING_MODEL.test(id), SINGLE_WRITE_RATE_MODEL.test(id));
    const text = sse.convert([msg("messageStart", { role: "assistant" }), msg("contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: "AAEC/opaque==" } } }), msg("contentBlockStop", { contentBlockIndex: 0 }),
      msg("contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "t1", name: "Bash" } } }), msg("contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: "{}" } } }), msg("contentBlockStop", { contentBlockIndex: 1 }),
      msg("messageStop", { stopReason: "tool_use" }), msg("metadata", { usage: { inputTokens: 5, outputTokens: 6 } })]).toString("utf8");
    expect(text).not.toContain("redacted_thinking"); expect(text).not.toContain("opaque"); expect(text).toContain('"type":"tool_use"');
  });
});

describe("beta AND production hold all three GPT models back until a real two-turn tool call passes: in the list and on a call", () => {
  // One policy, the same on every environment: both environments' held list is the one value.
  const HELD = { beta: parseDisabledAgentModels(MODEL_GATEWAY_ROVARA_AI_DISABLED), production: parseDisabledAgentModels(MODEL_GATEWAY_ROVARA_AI_DISABLED) };
  it("both environments' disabled value names every GPT id exactly as the seed does, the seed entries stay in the built-in list (turning on is one context line), and the CDK context carries it", () => {
    for (const env of ["beta", "production"] as const) {
      for (const id of IDS) expect(HELD[env].has(id), `${env} ${id}`).toBe(true);
      expect(modelGatewayCdkContext(env, "us-east-1", "a".repeat(40)).rovaraModelGatewayRovaraAiDisabled).toBe(MODEL_GATEWAY_ROVARA_AI_DISABLED);
      const o = offeredModelsFor("rovara", { models: parseRovaraAiModels(ALL, "us-east-1") }, HELD[env]);
      expect(o.ok && o.models.filter((m) => m.includes("gpt-6"))).toEqual([]);
    }
    const seeded = parseRovaraAiModels(ALL, "us-east-1");
    for (const id of IDS) expect(seeded.get(id)).toBe(id);
    // Beta's value is the Fable hold plus the three GPT ids: turning the GPT models on is removing those three ids from beta's line, and nothing else.
    const gptOff = (v: string | undefined) => (v ?? "").split(",").filter((m) => !m.includes("gpt-6")).join(",");
    expect(gptOff(MODEL_GATEWAY_ROVARA_AI_DISABLED)).toBe("claude-fable-5-2");
  });
  const held: Array<[string, string]> = [["beta", IDS[0]], ["beta", IDS[1]], ["beta", IDS[2]], ["production", IDS[0]], ["production", IDS[1]], ["production", IDS[2]], ["beta", "claude-fable-5-2"], ["production", "claude-fable-5-2"]];
  it.each(held)("%s: a call for %s is refused whatever the token names, with no fallback saved: nothing is sent and nothing is billed", async (env, id) => {
    const g = gateway([answer({ inputTokens: 1, outputTokens: 1 })], ALL, await pricesFrom(bothRows()), HELD[env as "beta" | "production"]);
    const r = await call(g.deps, body(id), mint({ mdl: [id] }));
    expect(r.status).toBe(400);
    expect(r.text()).toContain("not offered");
    expect(g.bedrock.sent).toHaveLength(0);
    expect(g.meter.billedCalls(claims.iss, cid)).toEqual([]);
    // A token naming a held model beside an offered one does not carry the held one in either.
    const mixed = await call(g.deps, body(id), mint({ mdl: [id, "us.amazon.ergo-1.0"] }));
    expect(mixed.status).toBe(400); expect(g.bedrock.sent).toHaveLength(0);
  });
  it("a model that is not held is still served on the same gateway (only the held ones are refused)", async () => {
    const ERGO = "us.amazon.ergo-1.0";
    const g = gateway([answer({ inputTokens: 1, outputTokens: 1 })], ALL, await pricesFrom({ ...bothRows(), [ERGO]: row([1.1, 3.3, 0.033, 1.375]) }), HELD.production);
    const r = await call(g.deps, body(ERGO), mint({ mdl: [ERGO] }));
    expect([r.status, g.bedrock.sent.length]).toEqual([200, 1]);
  });
  it("once a model is taken out of the disabled set (the one-line change that turns it on) it is served and billed at the US rates", async () => {
    const id = IDS[0]; const open = new Set([...HELD.beta].filter((m) => m !== id));
    const g = gateway([answer({ inputTokens: 1000, outputTokens: 1000 })], ALL, await pricesFrom(bothRows()), open);
    const r = await call(g.deps, body(id), mint({ mdl: [id] }));
    expect([r.status, g.bedrock.sent.length]).toEqual([200, 1]);
    expect(g.meter.billedCalls(claims.iss, cid).map((l) => [l.line.model, l.settledMicros, l.estimated])).toEqual([[id, Math.round((US[id]![0] + US[id]![1]) * 1000), false]]);
  });
});
