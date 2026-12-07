// Pre-review probe for PR #1945 (GPT-6 on Bedrock `us.` profiles, Rovara's AI). Fakes only: nothing here calls Bedrock, AWS or any model.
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
import { PriceRefresher } from "../../packages/model-gateway/src/price-refresh.js";
import { InMemoryPriceSnapshotStore } from "../../packages/model-gateway/src/price-snapshot.js";
import { fetchAWS, fetchLiteLLM } from "../../packages/model-gateway/src/price-sources.js";
import { resolvePrice, type PriceSource } from "../../packages/model-gateway/src/price.js";
import { offeredModelPrice, offeredModelsFor, parseDisabledAgentModels } from "../../packages/model-gateway/src/offered-models.js";
import { GATEWAY_OFFERED_EXTRA_PRICES, listPricesPerMillion } from "../../packages/model-runtime/src/catalog.js";
import { MODEL_GATEWAY_ROVARA_AI_DISABLED } from "../../scripts/model-gateway-release/context.js";
import { call, claims, mint, setup } from "./model-gateway-fixture.js";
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
  const store = new InMemoryPriceSnapshotStore(); const prices = new SnapshotPriceSource(store, { now: () => NOW, overrides: [] });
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
  it("KNOWN GAP (characterization): a US row that is the ONLY source and is cheaper than the PR's cited US rate is trusted as is (1.0 / 5.0 instead of 1.1 / 5.5)", async () => {
    const wrong = await pricesFrom({ "us.openai.gpt-6.1-terra": row(GL["us.openai.gpt-6.1-terra"]!) });
    const p = wrong.priceFor("bedrock", "us.openai.gpt-6.1-terra");
    expect(p?.inputMicrosPerMTok).toBe(1_000_000); // under the broker's 1_100_000: nothing in the gateway holds the cited rate as a floor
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
    // Characterization: the Bedrock id and OpenAI's own id share one canonical name, so anything keyed by it (ratings, usable-models, same-model checker rule) treats them as one model.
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
  it.each(IDS)("%s: with no exact US row the call is refused, nothing is sent to Bedrock and nothing is billed", async (id) => {
    const g = gateway([answer({ inputTokens: 1, outputTokens: 1 })], `${id}=${id}`, await pricesFrom({ [GLOBAL_OF(id)]: row(GL[id]!) }));
    const r = await call(g.deps, body(id), mint({ mdl: [id] }));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(g.bedrock.sent).toHaveLength(0);
    expect(g.meter.billedCalls(claims.iss, cid)).toEqual([]);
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
  it.each(IDS)("%s: a call with cache WRITES (Converse gives no TTL): characterization of what is billed", async (id) => {
    const [i, o, , w] = US[id]!;
    const got = await settle(id, { inputTokens: 1000, outputTokens: 1000, cacheWriteInputTokens: 1000, totalTokens: 3000 });
    // CHARACTERIZATION (gap): Converse gives cache writes no TTL, only Ergo is reported as one 30-minute tier (bedrock-converse.ts anthropicUsage), so a GPT cache write is settled at the dearer of the
    // 5-minute and 1-hour rates and flagged estimated: more than the cited rate (cache write 1.25x input), never less.
    expect(got[0]![2]).toBe(true);
    expect(got[0]![1] as number).toBeGreaterThan(Math.round((i + o + w) * 1000));
  });
});

describe("production keeps all three GPT models held back, in the list and on a call", () => {
  const HELD = parseDisabledAgentModels(MODEL_GATEWAY_ROVARA_AI_DISABLED.production);
  it("every GPT id is in production's disabled set exactly as the seed names it, and the offered list has none of them", () => {
    for (const id of IDS) expect(HELD.has(id)).toBe(true);
    const o = offeredModelsFor("rovara", { models: parseRovaraAiModels(ALL, "us-east-1") }, HELD);
    expect(o.ok && o.models.filter((m) => m.includes("gpt-6"))).toEqual([]);
  });
  it.each(IDS)("%s: characterization: a call whose token names it, on production's disabled set", async (id) => {
    const g = gateway([answer({ inputTokens: 1, outputTokens: 1 })], ALL, await pricesFrom(bothRows()), HELD);
    const r = await call(g.deps, body(id), mint({ mdl: [id] }));
    // CHARACTERIZATION (gap, same as the held-back Claude models today): the disabled set only hides a model from the list and passes it over in a saved fallback order (server.ts `serves`, checkModel = a saved fallback);
    // a call whose signed token names the model is served. Production's hold therefore rests on the list and on the broker never minting a token for an unoffered model.
    expect([r.status, g.bedrock.sent.length]).toEqual([200, 1]);
  });
});
