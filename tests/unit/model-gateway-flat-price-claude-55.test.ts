// Claude Opus 5.5 and Sonnet 5.5 are priced at one rate across the whole context window (Anthropic's pricing table), so the gateway's price book
// must NOT invent the derived 2x band at 200k tokens for them (price-tiers FLAT_CONTEXT_PRICED_MODELS). A model with a stated band (Haiku 5.5, 100k),
// a model not on the list, and a listed model whose source leaves out a base rate keep today's behaviour.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, claims, mint, now, setup, containing } from "./model-gateway-fixture.js";
import { fetchAWS, fetchLiteLLM } from "../../packages/model-gateway/src/price-sources.js";
import { InMemoryPriceSnapshotStore, validSnapshot } from "../../packages/model-gateway/src/price-snapshot.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { PriceRefresher } from "../../packages/model-gateway/src/price-refresh.js";
import { resolvePrice, validPrice, type Price } from "../../packages/model-gateway/src/price.js";
import { FLAT_CONTEXT_PRICED_MODELS } from "../../packages/model-gateway/src/flat-priced-models.js";
import { completePrice, maxEffectivePrice, maxPrice, pricedFlat, ratesForUsage, samePrice, usageEstimated } from "../../packages/model-gateway/src/price-tiers.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import type { RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import type { RefusedLog } from "../../packages/model-gateway/src/server.js";
beforeAll(denyNetwork);

const transport = (body: unknown) => ({ get: async () => ({ status: 200, body: Buffer.from(JSON.stringify(body)) }) });
type Kind = "input" | "output" | "cache_read" | "cache_write" | "cache_write_1h";
/** An AWS offer: one product per (model, usage type). `rows` gives dollars per 1M tokens for each model's base kinds and, for a banded model, its `_long_ctx` kinds. */
function offer(models: ReadonlyArray<{ name: string; base: Partial<Record<Kind, number>>; long?: Partial<Record<Kind, number>> }>) {
  const products: Record<string, unknown> = {}; const terms: Record<string, unknown> = {};
  const usage = (kind: Kind, long: boolean) => `USW2-MP:USW2_${kind === "cache_write_1h" ? "cache_write_tokens_1h" : `${kind}_tokens`}${long ? "_long_ctx" : ""}_standard-Units`;
  models.forEach((m, i) => {
    for (const [long, rates] of [[false, m.base], [true, m.long ?? {}]] as const) for (const [kind, usd] of Object.entries(rates) as Array<[Kind, number]>) {
      const sku = `SKU${i}${kind}${long}`;
      products[sku] = { attributes: { model: m.name, usagetype: usage(kind, long) } };
      terms[sku] = { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: String(usd) } } } } };
    }
  });
  return { products, terms: { OnDemand: terms } };
}
const full = (input: number): Partial<Record<Kind, number>> => ({ input, output: input * 5, cache_read: input / 10, cache_write: input * 1.25, cache_write_1h: input * 2 });
const OPUS = "us.anthropic.claude-opus-5-5"; const SONNET = "us.anthropic.claude-sonnet-5-5"; const HAIKU = "us.anthropic.claude-haiku-5-5"; const FABLE = "us.anthropic.claude-fable-5-2";
const litellm = {
  "gpt-x": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
  // Haiku 5.5's real LiteLLM row states the band at 100k.
  [HAIKU]: { litellm_provider: "bedrock_converse", mode: "chat", input_cost_per_token: 1.1e-7, output_cost_per_token: 5.5e-7, cache_read_input_token_cost: 1.1e-8, cache_creation_input_token_cost: 1.375e-7, cache_creation_input_token_cost_above_1hr: 2.2e-7, input_cost_per_token_above_100k_tokens: 5.5e-7, output_cost_per_token_above_100k_tokens: 2.75e-6, cache_read_input_token_cost_above_100k_tokens: 5.5e-8, cache_creation_input_token_cost_above_100k_tokens: 6.875e-7, cache_creation_input_token_cost_above_1hr_above_100k_tokens: 1.1e-6 },
};
async function refreshed(aws: Parameters<typeof offer>[0], ll: Record<string, unknown> = litellm) {
  const store = new InMemoryPriceSnapshotStore(); const prices = new SnapshotPriceSource(store, { now: () => now, overrides: [] });
  const r = await new PriceRefresher({ store, prices,
    litellm: (previous) => fetchLiteLLM(transport(ll), { previous, now, minModels: 1 }),
    aws: (previous) => fetchAWS(transport(offer(aws)), { previous, now, minModels: 1, regions: ["us-west-2"] }),
  }).run(now);
  expect(r.ok).toBe(true);
  return { prices, store };
}
const AWS_ROWS = [
  { name: "Claude Opus 5.5", base: full(5) }, { name: "Claude Sonnet 5.5", base: full(3) },
  { name: "Claude Haiku 5.5", base: full(0.11), long: full(0.55) },
  { name: "Claude Fable 5.2", base: full(8.8) }, { name: "GLM 5", base: { input: 1.2, output: 3.2 } },
];
const base = (input: number) => ({ inputMicrosPerMTok: input * 1e6, outputMicrosPerMTok: input * 5e6, cacheReadMicrosPerMTok: input * 1e5, cacheWrite5mMicrosPerMTok: input * 1.25e6, cacheWrite1hMicrosPerMTok: input * 2e6 });

describe("the price snapshot's long-context band", () => {
  it("Opus 5.5 and Sonnet 5.5 carry no derived 200k band, at their stated base rates, and bill the same rate at 300k", async () => {
    const { prices } = await refreshed(AWS_ROWS);
    for (const [id, input] of [[OPUS, 5], [SONNET, 3]] as const) {
      const p = await resolvePrice(prices, "bedrock", id);
      expect([id, p.estimated, p.knownTokenPrice, p.longContext, p.derived, p.flatContext]).toEqual([id, false, true, undefined, undefined, true]);
      expect(p).toMatchObject(base(input));
      expect(ratesForUsage(p, 300_000)).toMatchObject(base(input));
      for (const tokens of [1, 200_001, 900_000]) expect(usageEstimated(p, { input: 0, output: 0, cacheRead: 0, cacheWrite: tokens })).toBe(false);
    }
  });
  it("the flat price survives the stored snapshot, and a reload", async () => {
    const { prices, store } = await refreshed(AWS_ROWS);
    const saved = await store.load();
    expect(validSnapshot(saved)).toBe(true);
    expect(saved!.effective!.find((e) => e.model === "claude-opus-5-5")).toMatchObject({ flatContext: true });
    const again = new SnapshotPriceSource(store, { now: () => now, overrides: [] }); await again.reload();
    expect(await resolvePrice(again, "bedrock", OPUS)).toEqual(await resolvePrice(prices, "bedrock", OPUS));
    expect((await resolvePrice(again, "bedrock", OPUS)).flatContext).toBe(true);
  });
  it("Haiku 5.5 keeps its stated 100k band", async () => {
    const { prices } = await refreshed(AWS_ROWS);
    const p = await resolvePrice(prices, "bedrock", HAIKU);
    expect(p.flatContext).toBeUndefined();
    expect(p.longContext).toEqual([{ aboveTokens: 100_000, inputMicrosPerMTok: 550_000, outputMicrosPerMTok: 2_750_000, cacheReadMicrosPerMTok: 55_001, cacheWrite5mMicrosPerMTok: 687_500, cacheWrite1hMicrosPerMTok: 1_100_000 }]);
  });
  it("a model not on the list still gets the derived 2x band at 200k: another Claude model and a non-Claude model", async () => {
    const { prices } = await refreshed(AWS_ROWS);
    const fable = await resolvePrice(prices, "bedrock", FABLE);
    expect(fable.flatContext).toBeUndefined();
    expect(fable.longContext).toEqual([{ aboveTokens: 200_000, inputMicrosPerMTok: 17_600_000, outputMicrosPerMTok: 88_000_000, cacheReadMicrosPerMTok: 17_600_000, cacheWrite5mMicrosPerMTok: 35_200_000, cacheWrite1hMicrosPerMTok: 35_200_000 }]);
    expect(fable.derived?.find((b) => b.aboveTokens === 200_000)?.keys).toContain("cacheWrite5mMicrosPerMTok");
    expect(usageEstimated(fable, { input: 0, output: 0, cacheRead: 0, cacheWrite: 200_001 })).toBe(true);
    const glm = await resolvePrice(prices, "bedrock", "zai.glm-5");
    expect(glm.flatContext).toBeUndefined();
    expect(glm.longContext).toHaveLength(1); expect(glm.longContext![0]).toMatchObject({ aboveTokens: 200_000, inputMicrosPerMTok: 2_400_000 });
  });
  it("a listed model whose source leaves out a base rate is not flat: it keeps the derived band (never invent a price)", async () => {
    for (const drop of ["cache_read", "cache_write", "cache_write_1h"] as const) {
      const rows = full(5); delete rows[drop];
      const { prices } = await refreshed([{ name: "Claude Opus 5.5", base: rows }, { name: "GLM 5", base: { input: 1.2, output: 3.2 } }]);
      const p = await resolvePrice(prices, "bedrock", OPUS);
      expect([drop, p.flatContext, p.longContext?.[0]?.aboveTokens]).toEqual([drop, undefined, 200_000]);
    }
  });
  it("a listed model whose source states a band keeps the stated band", async () => {
    const { prices } = await refreshed([{ name: "Claude Sonnet 5.5", base: full(3), long: full(6) }, { name: "GLM 5", base: { input: 1.2, output: 3.2 } }]);
    const p = await resolvePrice(prices, "bedrock", SONNET);
    expect(p.flatContext).toBeUndefined();
    expect(p.longContext).toHaveLength(1); expect(p.longContext![0]).toMatchObject({ inputMicrosPerMTok: 6_000_000 });
  });
  it("the anthropic provider's row of a listed model is flat too, and a bedrock/anthropic pair stays flat when compared", async () => {
    const row = { litellm_provider: "anthropic", mode: "chat", input_cost_per_token: 5e-6, output_cost_per_token: 25e-6, cache_read_input_token_cost: 5e-7, cache_creation_input_token_cost: 6.25e-6, cache_creation_input_token_cost_above_1hr: 10e-6 };
    const { prices } = await refreshed(AWS_ROWS, { ...litellm, "claude-opus-5-5": row, "claude-haiku-4-5": { ...row, input_cost_per_token: 1e-6 } });
    const direct = await resolvePrice(prices, "anthropic", "claude-opus-5-5");
    expect([direct.longContext, direct.flatContext]).toEqual([undefined, true]);
    const both = maxEffectivePrice(direct, await resolvePrice(prices, "bedrock", OPUS));
    expect([both.longContext, both.flatContext]).toEqual([undefined, true]);
    expect((await resolvePrice(prices, "anthropic", "claude-haiku-4-5")).longContext).toHaveLength(1);
  });
});

describe("a refresh that moves a stored price (the safe-lowering hold) still saves a valid snapshot", () => {
  const runs = (store: InMemoryPriceSnapshotStore, prices: SnapshotPriceSource, aws: Parameters<typeof offer>[0], at: number) => new PriceRefresher({ store, prices,
    litellm: (previous) => fetchLiteLLM(transport(litellm), { previous, now: at, minModels: 1 }),
    aws: (previous) => fetchAWS(transport(offer(aws)), { previous, now: at, minModels: 1, regions: ["us-west-2"] }),
  }).run(at);
  const opus = async (store: InMemoryPriceSnapshotStore) => (await store.load())!.effective!.find((e) => e.model === "claude-opus-5-5")!;
  it("Opus 5.5 stored with the old derived 200k band: refresh 1 saves with the band held and pendingLower set, refresh 2 saves flat", async () => {
    const { prices, store } = await refreshed(AWS_ROWS);
    // Seed the snapshot the previous release stored: the same rates with the derived band and no marker.
    const seeded = (await store.load())!;
    const flat = seeded.effective!.find((e) => e.model === "claude-opus-5-5")!;
    const { flatContext: _marker, ...unmarked } = flat; void _marker;
    const banded = completePrice({ ...unmarked, knownTokenPrice: true } as Price);
    expect(banded.longContext).toHaveLength(1);
    seeded.effective = seeded.effective!.map((e) => e.model === "claude-opus-5-5" ? { ...unmarked, ...banded } : e);
    seeded.version += 1;
    expect(validSnapshot(seeded)).toBe(true);
    expect(await store.save(seeded, seeded.version - 1)).toBe(true);
    await prices.reload();
    expect((await resolvePrice(prices, "bedrock", OPUS)).longContext).toHaveLength(1);

    expect((await runs(store, prices, AWS_ROWS, now + 1000)).ok).toBe(true);
    const held = await opus(store);
    expect(validSnapshot(await store.load())).toBe(true);
    expect([held.flatContext, held.longContext?.[0]?.aboveTokens, held.estimated, held.pendingLower !== undefined]).toEqual([undefined, 200_000, true, true]);
    expect(held.pendingLower!.flatContext).toBe(true);
    expect((await resolvePrice(prices, "bedrock", OPUS)).longContext).toHaveLength(1);

    expect((await runs(store, prices, AWS_ROWS, now + 2000)).ok).toBe(true);
    const settled = await opus(store);
    expect([settled.flatContext, settled.longContext, settled.estimated, settled.pendingLower]).toEqual([true, undefined, false, undefined]);
    const p = await resolvePrice(prices, "bedrock", OPUS);
    expect([p.flatContext, p.longContext]).toEqual([true, undefined]);
  });
  it("the whole snapshot validates and saves when any one entry is held: a banded, a flat and a non-listed model each dropped in price", async () => {
    for (const held of ["Claude Opus 5.5", "Claude Haiku 5.5", "Claude Fable 5.2"]) {
      const { prices, store } = await refreshed(AWS_ROWS);
      const dropped = AWS_ROWS.map((r) => r.name !== held ? r : { ...r, base: full(0.0123 + (r.name === "Claude Fable 5.2" ? 1 : 0)), ...(r.long === undefined ? {} : { long: full(0.04) }) });
      expect([held, (await runs(store, prices, dropped, now + 1000)).ok]).toEqual([held, true]);
      const saved = (await store.load())!;
      expect([held, validSnapshot(saved)]).toEqual([held, true]);
      const entry = saved.effective!.find((e) => e.model === held.toLowerCase().replace(/[^a-z0-9]+/gu, "-"))!;
      expect([held, entry.pendingLower !== undefined, entry.estimated]).toEqual([held, true, true]);
      for (const e of saved.effective!) expect([e.model, e.flatContext === true && (e.longContext?.length ?? 0) > 0]).toEqual([e.model, false]);
    }
  });
});

describe("completePrice and the flat rule", () => {
  const rates = { inputMicrosPerMTok: 5, outputMicrosPerMTok: 25, cacheReadMicrosPerMTok: 1, cacheWrite5mMicrosPerMTok: 6, cacheWrite1hMicrosPerMTok: 10 };
  it("the list is exactly Opus 5.5 and Sonnet 5.5 on bedrock and anthropic", () => {
    expect([...FLAT_CONTEXT_PRICED_MODELS].map(([provider, models]) => [provider, [...models].sort()])).toEqual([["bedrock", ["claude-opus-5-5", "claude-sonnet-5-5"]], ["anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"]]]);
  });
  it("pricedFlat needs the list, every base rate and no band", () => {
    expect(pricedFlat("bedrock", "claude-opus-5-5", rates)).toBe(true);
    const noWrites: Price = { ...rates }; delete noWrites.cacheWrite5mMicrosPerMTok; delete noWrites.cacheWrite1hMicrosPerMTok; const noRead: Price = { ...rates }; delete noRead.cacheReadMicrosPerMTok;
    expect(pricedFlat("bedrock", "claude-opus-5-5", { ...noWrites, cacheWriteMicrosPerMTok: 6 })).toBe(true);
    expect(pricedFlat("bedrock", "claude-opus-5-5", noRead)).toBe(false);
    expect(pricedFlat("bedrock", "claude-opus-5-5", { ...rates, longContext: [{ aboveTokens: 200_000, inputMicrosPerMTok: 10 }] })).toBe(false);
    expect(pricedFlat("bedrock", "claude-opus-5-5", { ...rates, operatorReview: true })).toBe(false);
    for (const [provider, model] of [["bedrock", "claude-haiku-5-5"], ["bedrock", "claude-opus-5-6"], ["openai", "claude-opus-5-5"], ["bedrock", "zai.glm-5"], ["vertex", "claude-sonnet-5-5"]] as const) expect(pricedFlat(provider, model, rates)).toBe(false);
  });
  it("without the marker a known price still gets the derived band; with it, never; a stated band beats the marker", () => {
    const known = { ...rates, knownTokenPrice: true } as Price;
    expect(completePrice(known).longContext?.[0]).toMatchObject({ aboveTokens: 200_000, inputMicrosPerMTok: 10 });
    const flat = completePrice({ ...known, flatContext: true });
    expect([flat.longContext, flat.derived, flat.flatContext]).toEqual([undefined, undefined, true]);
    expect(completePrice(flat)).toEqual(flat);
    const banded = completePrice({ ...known, flatContext: true, longContext: [{ aboveTokens: 100_000, inputMicrosPerMTok: 7 }] });
    expect(banded.flatContext).toBeUndefined(); expect(banded.longContext?.[0]?.aboveTokens).toBe(100_000);
  });
  it("two flat prices compare flat; a flat price beside a banded one is banded", () => {
    const flat = completePrice({ ...rates, knownTokenPrice: true, flatContext: true } as Price);
    expect(maxPrice(flat, flat).flatContext).toBe(true);
    const banded = completePrice({ ...rates, knownTokenPrice: true } as Price);
    expect(maxPrice(flat, banded).flatContext).toBeUndefined();
    expect(maxEffectivePrice(flat, banded).longContext).toHaveLength(1);
    expect(samePrice(flat, banded)).toBe(false);
  });
  it("the marker is valid only on a price with no band", () => {
    expect(validPrice({ ...rates, flatContext: true })).toBe(true);
    expect(validPrice({ ...rates, flatContext: false })).toBe(false);
    expect(validPrice({ ...rates, flatContext: true, longContext: [{ aboveTokens: 200_000, inputMicrosPerMTok: 10 }] })).toBe(false);
  });
});

// The server path: a signed run price (the quote the gateway itself issues), then a cached call whose input is over 200k tokens.
const pi = JSON.parse(readFileSync(new URL("../fixtures/model-gateway/pi-ai-1.5.2-anthropic-messages.json", import.meta.url), "utf8")) as { model: string; system: Array<Record<string, unknown>>; messages: Array<{ role: string; content: Array<Record<string, unknown>> }>; tools: Array<Record<string, unknown>> };
const refusals = (logs: readonly unknown[]) => logs.filter((line): line is RefusedLog => (line as { event?: unknown }).event === "refused");
const bigCached = () => {
  const b = structuredClone(pi);
  for (const block of [...b.system, ...b.messages[0]!.content, ...b.tools]) delete block.cache_control;
  b.system[0]!.cache_control = { type: "ephemeral" };
  b.messages[0]!.content.push({ type: "text", text: "x".repeat(260_000) });
  return { ...b, max_tokens: 10, stream: true };
};
async function world(catalog: string) {
  const store = { load: async () => ({ version: 9, sources: { aws: { fetchedAt: now - 100, count: 1, entries: [{ provider: "bedrock", model: catalog.replace(/^us\.anthropic\./u, ""), kind: "chat" as const, inputMicrosPerMTok: 5_000_000, outputMicrosPerMTok: 25_000_000, cacheReadMicrosPerMTok: 500_000, cacheWrite5mMicrosPerMTok: 6_250_000, cacheWrite1hMicrosPerMTok: 10_000_000 }] } } }), save: async () => false };
  const prices = new SnapshotPriceSource(store, { now: () => now, overrides: [] }); await prices.reload();
  const rovara = { sourceId: "operator-account@region", models: new Map([[pi.model, catalog]]), exempt: new Set<string>() };
  const sources = { sourceFor: async () => "rovara" as const };
  const keys = { connected: async () => false, keyFor: async () => undefined };
  const quoted = await answerRateQuote({ prices, now: () => now, region: "us-west-2", switchedOn: new Set(), offeredProviders: new Set(["bedrock"]), sources, keys, rovara,
    verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }) }, { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${pi.model}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
  const grant = (quoted.body as { runPrice: RunPrice }).runPrice;
  expect(grant).toBeDefined();
  const f = setup({ prices, agentKeys: keys, chargeReceipts: { source: (_claims, _model, resolved) => resolved } });
  f.deps.agentAi = { sources, rovara: { ...rovara, transport: f.deps.transport } };
  const sink = await call(f.deps, bigCached(), mint({ mdl: [pi.model], runPrice: grant }));
  return { sink, lines: refusals(f.logs), sent: f.calls.length, grant, logs: f.logs };
}
describe("the server price path for a cached call over 200k input tokens", () => {
  it("Opus 5.5 and Sonnet 5.5 are admitted and sent", async () => {
    for (const id of [OPUS, SONNET]) {
      const w = await world(id);
      expect([id, w.sink.status, w.lines, w.sent]).toEqual([id, 200, [], 1]);
    }
  });
  it("a model not on the list keeps its derived 2x band: the call is logged as cache_write_price_unknown, sent and charged at the derived rates, never refused (D7)", async () => {
    const w = await world(FABLE);
    expect(w.lines).toEqual([]);
    expect([w.sink.status, w.sent]).toEqual([200, 1]);
    expect(w.logs.filter((line) => (line as { event?: unknown }).event === "price_doubt_charged")).toEqual([{ event: "price_doubt_charged", reasons: containing("cache_write_price_unknown"), charge: "completed_rates" }]);
  });
});
