import { describe, expect, it, vi } from "vitest";
import {
  GATEWAY_MODELS_FAILED_MS, GATEWAY_MODELS_STALE_MS, GATEWAY_MODELS_TTL_MS, GatewayModelCache, modelListPaths, NEAR_FREE_MICROS_PER_MTOK, parseGatewayModels, readGatewayModels, resolveEndpointPrice, servedKey, unknownPrice,
  type EndpointPricing, type GatewayModels,
} from "../../packages/model-gateway/src/endpoint-prices.js";
import { parseEndpointConnect, serializeEndpointConnection, type EndpointConnection } from "../../packages/model-gateway/src/endpoint-source.js";
import type { PriceSource } from "../../packages/model-gateway/src/price.js";
import { FLAT_CEILING_MICROS_PER_MTOK } from "../../packages/model-gateway/src/price-constants.js";

// GATEWAY-PRICING-1: the ladder (typed > larger of gateway and catalog > one of them > cautious), the gateway's price list parser and its cache.

const usd = (perMillion: number): number => perMillion / 1_000_000; // USD per token of a USD-per-million price
const info = (...rows: Array<Record<string, unknown>>) => ({ data: rows });
const row = (name: string, inUsdPerM: number, outUsdPerM: number, extra: { underlying?: string; max?: number; mode?: string } = {}) => ({
  model_name: name,
  litellm_params: { model: extra.underlying ?? `openai/${name}` },
  model_info: { input_cost_per_token: usd(inUsdPerM), output_cost_per_token: usd(outUsdPerM), ...(extra.max === undefined ? {} : { max_output_tokens: extra.max }), ...(extra.mode === undefined ? {} : { mode: extra.mode }) },
});

describe("parseGatewayModels: LiteLLM's /v1/model/info, tolerantly, keeping only names, rates and limits", () => {
  it("reads per-token dollars as micros per million, the underlying model and the output limit", () => {
    const rows = parseGatewayModels(info(row("team-claude", 3, 15, { underlying: "bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0", max: 8192 })))!;
    expect(rows.get("team-claude")).toEqual({ input: 3_000_000, output: 15_000_000, underlying: "bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0", maxOutputTokens: 8192 });
  });
  it("a name served by several deployments keeps the larger price; a price override on the deployment counts too", () => {
    const a = row("gpt-x", 1, 2); const b = row("gpt-x", 5, 1);
    expect(parseGatewayModels(info(a, b))!.get("gpt-x")).toMatchObject({ input: 5_000_000, output: 2_000_000 });
    const over = { model_name: "m1", litellm_params: { model: "x", input_cost_per_token: usd(9), output_cost_per_token: usd(9) }, model_info: { input_cost_per_token: usd(1), output_cost_per_token: usd(1) } };
    expect(parseGatewayModels(info(over))!.get("m1")).toMatchObject({ input: 9_000_000, output: 9_000_000 });
  });
  it("OpenAI's /v1/models (names only) is a list with no prices; a bare array is read too", () => {
    expect([...parseGatewayModels({ object: "list", data: [{ id: "a-model" }, { id: "b/model" }] })!.entries()]).toEqual([["a-model", {}], ["b/model", {}]]);
    expect(parseGatewayModels([{ model_name: "x" }])!.has("x")).toBe(true);
  });
  it("hostile or odd rows never throw and never put anything but a name, two rates, a model name and a limit in the list", () => {
    const hostile = info(
      { model_name: "../../etc", model_info: {} }, { model_name: "x".repeat(300) }, { model_name: 5 }, null as never, "str" as never, [] as never,
      { model_name: "neg", model_info: { input_cost_per_token: -1, output_cost_per_token: -1 } },
      { model_name: "nan", model_info: { input_cost_per_token: Number.NaN, output_cost_per_token: "1" } },
      { model_name: "huge", model_info: { input_cost_per_token: 1e9, output_cost_per_token: 1e9 } },
      { model_name: "emb", model_info: { mode: "embedding", input_cost_per_token: 1, output_cost_per_token: 1 } },
      { model_name: "evil", litellm_params: { model: "https://10.0.0.1/steal?x=y z" }, model_info: { max_output_tokens: -4 }, secret: "k", api_base: "http://169.254.169.254" },
    );
    const rows = parseGatewayModels(hostile)!;
    expect([...rows.keys()].sort()).toEqual(["evil", "huge", "nan", "neg"]);
    expect(rows.get("neg")).toEqual({}); expect(rows.get("nan")).toEqual({}); expect(rows.get("huge")).toEqual({});
    expect(rows.get("evil")).toEqual({});
    expect(JSON.stringify([...rows.values()])).not.toMatch(/10\.0\.0\.1|169\.254|steal/u);
  });
  it.each([[undefined], [null], [5], ["x"], [{}], [{ data: "no" }], [{ data: {} }]])("%j is not a list", (value) => { expect(parseGatewayModels(value)).toBeUndefined(); });
  it("keeps at most 2000 rows and never reads a price as more than a price can be", () => {
    const many = info(...Array.from({ length: 2_500 }, (_, i) => ({ model_name: `m${String(i)}` })));
    expect(parseGatewayModels(many)!.size).toBe(2_000);
  });
  it("a zero price is kept as zero (the gateway said free); it is never turned into a price", () => {
    expect(parseGatewayModels(info(row("free-one", 0, 0)))!.get("free-one")).toMatchObject({ input: 0, output: 0 });
  });
});

describe("modelListPaths / readGatewayModels: fixed paths, in order, names only as the last resort", () => {
  it("the saved base path comes first; nothing is taken from an answer", () => {
    expect(modelListPaths("/v1/chat/completions")).toEqual(["/v1/model/info", "/model/info", "/v1/models"]);
    expect(modelListPaths("/gw/chat/completions")).toEqual(["/gw/model/info", "/v1/model/info", "/model/info", "/gw/models", "/v1/models"]);
    expect(modelListPaths("/chat/completions")).toEqual(["/model/info", "/v1/model/info", "/models", "/v1/models"]);
  });
  it("the first path that answers a list with a price wins; later paths are not read", async () => {
    const seen: string[] = [];
    const rows = await readGatewayModels("/v1/chat/completions", async (path) => { seen.push(path); return path === "/v1/model/info" ? info(row("m", 1, 2)) : undefined; });
    expect(rows!.get("m")).toMatchObject({ input: 1_000_000 }); expect(seen).toEqual(["/v1/model/info"]);
  });
  it("a gateway that blocks the price list but lists names gives names only; one that answers nothing gives no list; a throw is no list", async () => {
    const names = await readGatewayModels("/v1/chat/completions", async (path) => path === "/v1/models" ? { data: [{ id: "only-name" }] } : undefined);
    expect([...names!.keys()]).toEqual(["only-name"]);
    expect(await readGatewayModels("/v1/chat/completions", async () => undefined)).toBeUndefined();
    expect(await readGatewayModels("/v1/chat/completions", async () => { throw new Error("boom"); })).toBeUndefined();
  });
});

describe("GatewayModelCache: read once a day, one read in flight, a blocked list is remembered, the last good list stands in", () => {
  const list = (n: string): GatewayModels => new Map([[n, {}]]);
  it("reads once, serves the cached list inside the day and reads again after it", async () => {
    let clock = 1_000; const cache = new GatewayModelCache(() => clock); const load = vi.fn(async () => list("a"));
    expect(await cache.get("k", load)).toEqual(list("a")); expect(await cache.get("k", load)).toEqual(list("a")); expect(load).toHaveBeenCalledTimes(1);
    clock += GATEWAY_MODELS_TTL_MS + 1; await cache.get("k", load); expect(load).toHaveBeenCalledTimes(2);
  });
  it("`force` (Check again) reads at once; parallel callers share one read", async () => {
    const cache = new GatewayModelCache(() => 5); let release: (() => void) | undefined; const gate = new Promise<void>((r) => { release = r; });
    const load = vi.fn(async () => { await gate; return list("a"); });
    const both = Promise.all([cache.get("k", load), cache.get("k", load)]); release!(); await both; expect(load).toHaveBeenCalledTimes(1);
    await cache.get("k", async () => list("b"), true);
    expect(await cache.get("k", load)).toEqual(list("b"));
  });
  it("a failed read is remembered for ten minutes (no list, no hammering), then tried again", async () => {
    let clock = 0; const cache = new GatewayModelCache(() => clock); const load = vi.fn(async (): Promise<GatewayModels | undefined> => undefined);
    expect(await cache.get("k", load)).toBeUndefined(); expect(await cache.get("k", load)).toBeUndefined(); expect(load).toHaveBeenCalledTimes(1);
    clock += GATEWAY_MODELS_FAILED_MS + 1; await cache.get("k", load); expect(load).toHaveBeenCalledTimes(2);
  });
  it("a refresh that fails keeps the last good list for up to a week, then gives up on it", async () => {
    let clock = 0; const cache = new GatewayModelCache(() => clock);
    await cache.get("k", async () => list("good"));
    clock += GATEWAY_MODELS_TTL_MS + 1;
    expect(await cache.get("k", async () => undefined)).toEqual(list("good"));
    clock += GATEWAY_MODELS_STALE_MS;
    expect(await cache.get("k", async () => { throw new Error("down"); })).toBeUndefined();
  });
  it("peek never waits: nothing stored is no list and starts one read; the next peek serves it", async () => {
    const clock = 0; const cache = new GatewayModelCache(() => clock); const load = vi.fn(async () => list("a"));
    expect(cache.peek("k", load)).toBeUndefined(); expect(cache.peek("k", load)).toBeUndefined(); expect(load).toHaveBeenCalledTimes(1);
    await cache.get("k", load);
    expect(cache.peek("k", load)).toEqual(list("a")); expect(load).toHaveBeenCalledTimes(1);
  });
  it("peek serves the stored list after a day and refreshes in the background (one read); a failed refresh keeps serving the last good list", async () => {
    let clock = 0; const cache = new GatewayModelCache(() => clock);
    await cache.get("k", async () => list("old"));
    clock += GATEWAY_MODELS_TTL_MS + 1;
    let release!: (v: GatewayModels | undefined) => void; const gate = new Promise<GatewayModels | undefined>((r) => { release = r; });
    const load = vi.fn(() => gate);
    expect(cache.peek("k", load)).toEqual(list("old")); expect(cache.peek("k", load)).toEqual(list("old")); expect(load).toHaveBeenCalledTimes(1);
    release(undefined); await gate; await Promise.resolve(); await Promise.resolve();
    expect(cache.peek("k", async () => list("never"))).toEqual(list("old"));
  });
  it("peek retries a failed read only after ten minutes, and never throws", async () => {
    let clock = 0; const cache = new GatewayModelCache(() => clock); const load = vi.fn(async (): Promise<GatewayModels | undefined> => { throw new Error("down"); });
    expect(cache.peek("k", load)).toBeUndefined(); await cache.get("k", async () => undefined);
    expect(cache.peek("k", load)).toBeUndefined(); const n = load.mock.calls.length;
    clock += GATEWAY_MODELS_FAILED_MS + 1; cache.peek("k", load); expect(load.mock.calls.length).toBe(n + 1);
  });
  it("keys are separate (another project's list is never served)", async () => {
    const cache = new GatewayModelCache(() => 1);
    await cache.get("p1", async () => list("one")); expect(await cache.get("p2", async () => list("two"))).toEqual(list("two"));
  });
});

// A catalog: only the named (provider, model) pairs have a price.
const catalogOf = (rows: Record<string, [number, number]>): PriceSource => ({
  priceFor: (provider, model) => { const r = rows[`${provider}:${model.toLowerCase()}`]; return r === undefined ? undefined : { inputMicrosPerMTok: r[0], outputMicrosPerMTok: r[1] }; },
});
const rowOf = (input: number, output: number, extra: Partial<{ underlying: string }> = {}) => ({ input, output, ...extra });
const ladder = (priced: EndpointPricing, prices: PriceSource = catalogOf({})) => resolveEndpointPrice(prices, undefined, priced);
const CONFIRM = { by: "admin-1", at: 1_700_000_000_000 };

describe("the price ladder", () => {
  it("a typed price is the price", async () => {
    const r = await ladder({ name: "m", typed: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 }, gateway: rowOf(1, 1) });
    expect(r.source).toBe("typed"); expect(r.price).toMatchObject({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, estimated: false, knownTokenPrice: true });
  });
  it("only the gateway knows the model: the gateway's price", async () => {
    const r = await ladder({ name: "m", gateway: rowOf(2_000_000, 8_000_000) });
    expect(r.source).toBe("gateway"); expect(r.price).toMatchObject({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000, estimated: false });
  });
  it("only Rovara's catalog knows the model (exact folded name, any provider): the catalog price", async () => {
    const r = await ladder({ name: "Claude-Haiku" }, catalogOf({ "anthropic:claude-haiku": [800_000, 4_000_000] }));
    expect(r.source).toBe("catalog"); expect(r.price).toMatchObject({ inputMicrosPerMTok: 800_000, outputMicrosPerMTok: 4_000_000, estimated: false });
  });
  it("the gateway names what the model stands for: matched on that name (bedrock/ prefix dropped, region and version folded by the catalog)", async () => {
    const prices: PriceSource = { priceFor: (provider, model) => provider === "bedrock" && model === "anthropic.claude-sonnet-4-5-20250929-v1:0" ? { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } : undefined };
    const r = await ladder({ name: "team-sonnet", gateway: { underlying: "bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0" } }, prices);
    expect(r.source).toBe("catalog"); expect(r.price.outputMicrosPerMTok).toBe(15_000_000);
  });
  it("the catalog model the admin pointed at is the only one looked at (a Bedrock or OpenRouter row is fine: it is only a price)", async () => {
    const prices = catalogOf({ "bedrock:x.y": [1_000_000, 5_000_000], "openai:team-m": [9_000_000, 9_000_000] });
    const r = await ladder({ name: "team-m", catalog: { provider: "bedrock", modelId: "x.y" } }, prices);
    expect(r.source).toBe("catalog"); expect(r.price).toMatchObject({ inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 5_000_000 });
  });
  it("several providers match: the dearest, per component", async () => {
    const r = await ladder({ name: "shared" }, catalogOf({ "openai:shared": [1_000_000, 8_000_000], "anthropic:shared": [3_000_000, 4_000_000] }));
    expect(r.price).toMatchObject({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 8_000_000 });
  });
  it("both know it: the LARGER per component (a dearer gateway price is used; a cheaper one is shown, not used)", async () => {
    const prices = catalogOf({ "openai:m": [2_000_000, 8_000_000] });
    const dearer = await ladder({ name: "m", gateway: rowOf(3_000_000, 6_000_000) }, prices);
    expect(dearer.source).toBe("gateway_and_catalog"); expect(dearer.price).toMatchObject({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 8_000_000 });
    const cheaper = await ladder({ name: "m", gateway: rowOf(500_000, 1_000_000) }, prices);
    expect(cheaper.price).toMatchObject({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000 });
  });
  it("a cheaper gateway price is used only when an admin confirmed a discount", async () => {
    const r = await ladder({ name: "m", gateway: rowOf(500_000, 1_000_000), confirm: { discount: CONFIRM } }, catalogOf({ "openai:m": [2_000_000, 8_000_000] }));
    expect(r.price).toMatchObject({ inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 1_000_000 });
  });
  it("nothing knows the model: the cautious flat rate, an estimate (so one call at a time), never zero", async () => {
    const r = await ladder({ name: "mystery" });
    expect(r.source).toBe("unknown"); expect(r.price).toEqual(unknownPrice(undefined));
    expect(r.price).toMatchObject({ inputMicrosPerMTok: FLAT_CEILING_MICROS_PER_MTOK, outputMicrosPerMTok: FLAT_CEILING_MICROS_PER_MTOK, estimated: true });
    expect(r.price.knownTokenPrice).toBeUndefined();
    expect((await resolveEndpointPrice(undefined, 50_000_000, { name: "mystery" })).price.inputMicrosPerMTok).toBe(50_000_000);
  });
  it.each([[0, 0], [1, 1], [NEAR_FREE_MICROS_PER_MTOK - 1, NEAR_FREE_MICROS_PER_MTOK - 1], [1, 5_000_000], [5_000_000, 1], [0, 5_000_000], [5_000, 5_000]])("a gateway price of (%i, %i) micros (either side near zero) is never taken silently: unknown, even beside no catalog row", async (a, b) => {
    const r = await ladder({ name: "m", gateway: rowOf(a, b) });
    expect(r.source).toBe("unknown"); expect(r.price.estimated).toBe(true);
  });
  it("a near-zero gateway price beside a catalog row: the catalog row decides", async () => {
    const r = await ladder({ name: "m", gateway: rowOf(0, 0) }, catalogOf({ "openai:m": [2_000_000, 8_000_000] }));
    expect(r.source).toBe("catalog"); expect(r.price.inputMicrosPerMTok).toBe(2_000_000);
  });
  it("a TYPED price is kept as typed, even a near-zero one: an admin typed it (the old 1-micro workaround keeps working until the confirm screen exists)", async () => {
    const typed = { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 };
    const r = await ladder({ name: "m", typed });
    expect(r.source).toBe("typed"); expect(r.price).toMatchObject({ inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, estimated: false });
    expect((await ladder({ name: "m", typed, confirm: { free: CONFIRM } })).source).toBe("typed");
  });
  it("a floor-known catalog row (estimated, but with a known token price) is NOT replaced by a cheaper gateway price; a dearer gateway component still wins", async () => {
    const floor: PriceSource = { priceFor: () => undefined, floorFor: () => ({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000 }) };
    const cheaper = await resolveEndpointPrice(floor, undefined, { name: "m", gateway: rowOf(500_000, 1_000_000) });
    expect(cheaper.price).toMatchObject({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000 });
    const mixed = await resolveEndpointPrice(floor, undefined, { name: "m", gateway: rowOf(3_000_000, 1_000_000) });
    expect(mixed.price).toMatchObject({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 8_000_000 });
    const discounted = await resolveEndpointPrice(floor, undefined, { name: "m", gateway: rowOf(500_000, 1_000_000), confirm: { discount: CONFIRM } });
    expect(discounted.price).toMatchObject({ inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 1_000_000 });
  });
  it("confirmed free: the smallest price a price can be, known; it is never free without the confirm", async () => {
    const r = await ladder({ name: "m", gateway: rowOf(0, 0), confirm: { free: CONFIRM } });
    expect(r.source).toBe("confirmed_free"); expect(r.price).toMatchObject({ inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, estimated: false, knownTokenPrice: true });
    expect((await ladder({ name: "m", gateway: rowOf(0, 0) })).source).toBe("unknown");
  });
  it("a gateway row with only one of the two rates is not a price", async () => {
    expect((await ladder({ name: "m", gateway: { input: 5_000_000 } })).source).toBe("unknown");
  });
  it("a catalog row that is itself only an estimate (the cautious guess for an unknown model) is not a match", async () => {
    const guess: PriceSource = { priceFor: () => undefined, cautiousFor: () => ({ inputMicrosPerMTok: 9, outputMicrosPerMTok: 9 }) };
    expect((await resolveEndpointPrice(guess, undefined, { name: "m" })).source).toBe("unknown");
  });
  it("a catalog that throws is the cautious rate, never an error", async () => {
    const broken: PriceSource = { priceFor: () => { throw new Error("down"); } };
    expect((await resolveEndpointPrice(broken, undefined, { name: "m" })).source).toBe("unknown");
  });
  it("servedKey is the exact folded name: trimmed, lower case, nothing else", () => {
    expect(servedKey("  Team-GPT ")).toBe("team-gpt"); expect(servedKey("team-gpt-4")).not.toBe(servedKey("team-gpt"));
  });
});

describe("the saved connection shape (a project's models: typed, catalog of any provider, or a bare name, each with optional confirmations)", () => {
  const connection: EndpointConnection = {
    scheme: "openai_compatible", baseUrl: "https://llm.example.com/v1", key: "sk-testkey-123456",
    models: [
      { name: "typed", price: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } },
      { name: "catalog", catalog: { provider: "bedrock", modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0" }, confirm: { discount: CONFIRM } },
      { name: "bare" },
      { name: "free-one", confirm: { free: CONFIRM, discount: { by: "admin-2", at: 1_700_000_000_001 } } },
    ],
  };
  it("serializes and parses back to the same connection, and the parse keeps nothing but the known fields", () => {
    expect(parseEndpointConnect(serializeEndpointConnection(connection))).toEqual(connection);
    const text = JSON.parse(serializeEndpointConnection(connection)) as { models: Array<Record<string, unknown>> };
    expect(Object.keys(text.models[2]!)).toEqual(["name"]);
  });
  it("the Coding AI endpoint (project: false) holds catalog-priced models only", () => {
    const coding = JSON.stringify({ ...JSON.parse(serializeEndpointConnection(connection)) as object, models: [{ name: "c", catalog: { provider: "bedrock", modelId: "x.y" } }] });
    expect(parseEndpointConnect(coding, { project: false })).toBeDefined();
    expect(parseEndpointConnect(serializeEndpointConnection(connection), { project: false })).toBeUndefined();
  });
});
