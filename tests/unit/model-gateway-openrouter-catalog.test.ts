// OPENROUTER-LIVE PR2: the daily public OpenRouter model list (GET https://openrouter.ai/api/v1/models, no key) the gateway keeps beside its price snapshot.
// Nothing reads it for a price yet; these tests pin what a person relies on: the list is the real one's shape, a bad feed never replaces a good list, the last good list is
// served for as long as it takes to fetch a new one, and OpenRouter's feed can never disturb the Anthropic, OpenAI or Bedrock prices.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoOpenRouterCatalogStore, OPENROUTER_MAX_BYTES, OpenRouterCatalogSource, catalogFromModels, refreshOpenRouterCatalog, validCatalog, type OpenRouterCatalogSnapshot } from "../../packages/model-gateway/src/openrouter-catalog.js";
import { DynamoPriceSnapshotStore } from "../../packages/model-gateway/src/dynamo-prices.js";
import { fetchOpenRouterCatalog, fetchTransport, OPENROUTER_MODELS_URL } from "../../packages/model-gateway/src/price-sources.js";
import { GATEWAY_LOG_EVENTS } from "../../packages/model-gateway/src/deploy.js";
import { readGatewayConfig, runPriceFetch } from "../../packages/model-gateway/src/process.js";
import { LITELLM_URL } from "../../packages/model-gateway/src/price-sources.js";
import { GATEWAY_ENV } from "../../packages/model-gateway/src/deploy.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const PRICES = "gw-prices";
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
type Json = Record<string, unknown>;
const live = (JSON.parse(readFileSync(new URL("../fixtures/openrouter-catalogue-20261122.json", import.meta.url), "utf8")) as { data: Json[] }).data;
const model = (id: string, extra: Json = {}): Json => ({
  id, canonical_slug: id, name: `Name of ${id}`, context_length: 128_000, architecture: { input_modalities: ["text"], output_modalities: ["text"] },
  pricing: { prompt: "0.000001", completion: "0.000005" }, top_provider: { context_length: 128_000, max_completion_tokens: 16_384 },
  supported_parameters: ["tools", "max_tokens"], expiration_date: null, ...extra,
});
/** A list big enough to pass the size check, with named rows added. */
const listOf = (rows: Json[], filler = 60): Json[] => [...Array.from({ length: filler }, (_, i) => model(`filler/m-${String(i)}`)), ...rows];
const built = (rows: Json[], previous?: OpenRouterCatalogSnapshot, filler = 60) => catalogFromModels(listOf(rows, filler), NOW, previous === undefined ? {} : { previous: previous.entries });
function entries(rows: Json[]) {
  const result = built(rows);
  if (!result.ok) throw new Error(`catalog refused: ${result.reason}`);
  return new Map(result.entries.map((entry) => [entry.id, entry]));
}
const snapshot = (version: number, fetchedAt: number, list: Json[]): OpenRouterCatalogSnapshot => {
  const result = catalogFromModels(list, fetchedAt, {});
  if (!result.ok) throw new Error("fixture refused");
  return { version, fetchedAt, count: result.entries.length, entries: result.entries };
};
const dynamo = () => {
  const wire = new WireDynamo([PRICES]);
  return { wire, db: new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport }) };
};

describe("reading OpenRouter's list", () => {
  it("keeps what an agent can use from a real list: a text answer, tool calls, not expired, a name Rovara can offer", () => {
    const result = catalogFromModels(live, NOW, {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = new Set(result.entries.map((entry) => entry.id));
    expect(result.entries.length).toBeGreaterThan(300);
    expect(result.entries.length).toBeLessThan(live.length);
    // A model with no text answer, one with no tool calls, and a "~latest" alias (a name Rovara cannot offer) are not kept.
    for (const row of live) {
      const outputs = (row["architecture"] as { output_modalities: string[] }).output_modalities;
      const tools = (row["supported_parameters"] as string[]).includes("tools");
      if (!outputs.includes("text") || !tools || String(row["id"]).startsWith("~")) expect(ids.has(String(row["id"])), String(row["id"])).toBe(false);
    }
    expect(ids.has("openrouter/auto")).toBe(true);
    expect([...ids].every((id) => /^[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}(?::[a-z0-9][a-z0-9._-]{0,31})?$/u.test(id))).toBe(true);
    expect(validCatalog({ version: 1, fetchedAt: NOW, count: result.entries.length, entries: result.entries })).toBe(true);
  });

  it("holds a model at its dearest listed price: the dearest of its base price and every condition (a long prompt, a time of day)", () => {
    const map = entries([model("vendor/long-context", { pricing: { prompt: "0.000008", completion: "0.00004", input_cache_read: "0.0000004", input_cache_write: "0.00001", overrides: [{ min_prompt_tokens: 272000, prompt: "0.000016", completion: "0.00006", input_cache_read: "0.0000008", input_cache_write: "0.00002" }, { utc_start: 1, utc_end: 5, prompt: "0.000002" }] } })]);
    const row = map.get("vendor/long-context")!;
    expect(row.priceKnown).toBe(true);
    expect(row.pricing).toEqual({ prompt: "0.000008", completion: "0.00004", input_cache_read: "0.0000004", input_cache_write: "0.00001" });
    expect(row.worstCase).toEqual({ prompt: "0.000016", completion: "0.00006", input_cache_read: "0.0000008", input_cache_write: "0.00002" });
  });

  it("counts the one-hour cache write price as a cache write price when it is dearer", () => {
    const row = entries([model("vendor/cache", { pricing: { prompt: "0.000001", completion: "0.000005", input_cache_write: "0.00000125", input_cache_write_1h: "0.000002" } })]).get("vendor/cache")!;
    expect(row.worstCase?.input_cache_write).toBe("0.000002");
  });

  it("rounds a price UP to the whole micro-dollar per million tokens the money core stores, never down", () => {
    const row = entries([model("vendor/odd", { pricing: { prompt: "0.00000007512341", completion: "0.0000010000001" } })]).get("vendor/odd")!;
    expect(row.pricing).toEqual({ prompt: "0.000000075124", completion: "0.000001000001" });
  });

  it("marks a router (price -1), a missing price and an unreadable price as 'price unknown', never as an invented number", () => {
    const map = entries([
      model("openrouter/auto", { pricing: { prompt: "-1", completion: "-1" } }), model("vendor/no-completion", { pricing: { prompt: "0.000001" } }),
      model("vendor/negative", { pricing: { prompt: "-0.5", completion: "0.000001" } }), model("vendor/text", { pricing: { prompt: "cheap", completion: "0.000001" } }),
      model("vendor/odd-cache", { pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "n/a" } }),
    ]);
    for (const id of ["openrouter/auto", "vendor/no-completion", "vendor/negative", "vendor/text", "vendor/odd-cache"]) {
      const row = map.get(id)!;
      expect(row, id).toMatchObject({ priceKnown: false, isFree: false });
      expect(row.pricing, id).toBeUndefined();
      expect(row.worstCase, id).toBeUndefined();
    }
  });

  it("knows a free model by its zero prices, and a priced model is never free", () => {
    const map = entries([model("vendor/m:free", { pricing: { prompt: "0", completion: "0" } }), model("openrouter/free", { pricing: { prompt: "0", completion: "0" } }), model("vendor/paid")]);
    expect(map.get("vendor/m:free")).toMatchObject({ priceKnown: true, isFree: true, worstCase: { prompt: "0", completion: "0" } });
    expect(map.get("openrouter/free")).toMatchObject({ isFree: true });
    expect(map.get("vendor/paid")).toMatchObject({ priceKnown: true, isFree: false });
  });

  it("leaves out a model priced beyond what the money core can hold ($1,000 per million tokens), a model past its expiry date, and a row with no usable shape", () => {
    const map = entries([
      model("vendor/absurd", { pricing: { prompt: "0.002", completion: "0.003" } }), model("vendor/gone", { expiration_date: "2026-01-01" }), model("vendor/later", { expiration_date: "2099-01-01" }),
      { id: 7 }, { ...model("vendor/no-context"), context_length: undefined, top_provider: {} }, model("Vendor/Upper"), model("vendor/two/slashes"),
    ]);
    for (const id of ["vendor/absurd", "vendor/gone", "vendor/no-context", "Vendor/Upper", "vendor/two/slashes"]) expect(map.has(id), id).toBe(false);
    expect(map.get("vendor/later")).toMatchObject({ expirationDate: "2099-01-01" });
  });

  it("reads the model's own longest answer and window (an unknown longest answer is null, never a guess)", () => {
    const map = entries([model("vendor/a", { context_length: 200_000, top_provider: { context_length: 200_000, max_completion_tokens: 65_536 } }), model("vendor/b", { top_provider: { context_length: 128_000, max_completion_tokens: null } }), model("vendor/c", { supported_parameters: ["tools", "reasoning"] })]);
    expect(map.get("vendor/a")).toMatchObject({ contextLength: 200_000, maxCompletion: 65_536, supportsReasoning: false });
    expect(map.get("vendor/b")).toMatchObject({ maxCompletion: null });
    expect(map.get("vendor/c")).toMatchObject({ supportsReasoning: true });
  });
});

describe("a bad list never replaces a good one", () => {
  it("refuses a list that is too short to be OpenRouter's, or that lost a fifth of the last list", () => {
    expect(catalogFromModels(Array.from({ length: 30 }, (_, i) => model(`v/m-${String(i)}`)), NOW, {})).toEqual({ ok: false, reason: "too few models" });
    const previous = snapshot(1, NOW - DAY, Array.from({ length: 100 }, (_, i) => model(`v/m-${String(i)}`)));
    expect(catalogFromModels(Array.from({ length: 79 }, (_, i) => model(`v/m-${String(i)}`)), NOW, { previous: previous.entries }).ok).toBe(false);
    expect(catalogFromModels(Array.from({ length: 80 }, (_, i) => model(`v/m-${String(i)}`)), NOW, { previous: previous.entries }).ok).toBe(true);
    expect(catalogFromModels({ data: [] }, NOW, {}).ok).toBe(false);
    expect(catalogFromModels(null, NOW, {}).ok).toBe(false);
  });

  it("holds a model's last price for one run when the new price is 100 times higher or lower, and takes it once the next run says the same", () => {
    const previous = snapshot(1, NOW - DAY, listOf([model("vendor/steady", { pricing: { prompt: "0.000001", completion: "0.000005" } })]));
    const typo = [model("vendor/steady", { pricing: { prompt: "0.0000000001", completion: "0.000005" } })];
    const first = built(typo, previous);
    expect(first.ok && first.entries.find((e) => e.id === "vendor/steady")?.pricing).toEqual({ prompt: "0.000001", completion: "0.000005" });
    if (!first.ok) throw new Error("refused");
    const held = { ...previous, version: 2, entries: first.entries };
    // The same new price again: it is real.
    const second = built(typo, held);
    expect(second.ok && second.entries.find((e) => e.id === "vendor/steady")?.pricing?.prompt).toBe("0.0000000001");
    // A different new price after a held one starts over.
    const third = built([model("vendor/steady", { pricing: { prompt: "0.0000000002", completion: "0.000005" } })], held);
    expect(third.ok && third.entries.find((e) => e.id === "vendor/steady")?.pricing?.prompt).toBe("0.000001");
    // An ordinary move (20 percent) is taken at once.
    const moved = built([model("vendor/steady", { pricing: { prompt: "0.0000012", completion: "0.000005" } })], previous);
    expect(moved.ok && moved.entries.find((e) => e.id === "vendor/steady")?.pricing?.prompt).toBe("0.0000012");
  });
});

describe("a price that vanishes or hides a fee", () => {
  it("holds a known price for one run when the new row says 'price unknown' (a garbled feed cannot drop every max_price at once), and takes it once the next run says the same", () => {
    const previous = snapshot(1, NOW - DAY, listOf([model("vendor/steady")]));
    const garbled = [model("vendor/steady", { pricing: { prompt: "-1", completion: "-1" } })];
    const first = built(garbled, previous);
    expect(first.ok && first.entries.find((e) => e.id === "vendor/steady")).toMatchObject({ priceKnown: true, pricing: { prompt: "0.000001", completion: "0.000005" } });
    if (!first.ok) throw new Error("refused");
    expect(first.held).toBe(1);
    const second = built(garbled, { ...previous, version: 2, entries: first.entries });
    expect(second.ok && second.entries.find((e) => e.id === "vendor/steady")).toMatchObject({ priceKnown: false });
  });

  it("refuses the whole list when more than a fifth of the models that had a price lost it", () => {
    const rows = (lost: number) => Array.from({ length: 100 }, (_, i) => model(`v/m-${String(i)}`, i < lost ? { pricing: { prompt: "-1", completion: "-1" } } : {}));
    const previous = snapshot(1, NOW - DAY, rows(0));
    expect(catalogFromModels(rows(20), NOW, { previous: previous.entries }).ok).toBe(true);
    expect(catalogFromModels(rows(21), NOW, { previous: previous.entries })).toEqual({ ok: false, reason: "prices lost" });
    // A model that was already "price unknown" going on being unknown is not a loss.
    const routers = snapshot(1, NOW - DAY, rows(100));
    expect(catalogFromModels(rows(100), NOW, { previous: routers.entries }).ok).toBe(true);
  });

  it("is free only when every price is zero, in every condition: a request fee or a reasoning fee is not free", () => {
    const map = entries([
      model("vendor/a:free", { pricing: { prompt: "0", completion: "0" } }),
      model("vendor/b", { pricing: { prompt: "0", completion: "0", request: "0.01" } }),
      model("vendor/c", { pricing: { prompt: "0", completion: "0", internal_reasoning: "0.000002" } }),
      model("vendor/d", { pricing: { prompt: "0", completion: "0", overrides: [{ min_prompt_tokens: 100000, prompt: "0.000001" }] } }),
    ]);
    expect(map.get("vendor/a:free")).toMatchObject({ isFree: true });
    for (const id of ["vendor/b", "vendor/c", "vendor/d"]) expect(map.get(id), id).toMatchObject({ priceKnown: true, isFree: false });
  });
});

describe("the fetch", () => {
  const body = (rows: Json[]) => Buffer.from(JSON.stringify({ data: rows }));
  const fetchOf = (answer: () => Response): typeof fetch => async (input) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const response = answer();
    Object.defineProperty(response, "url", { value: url });
    return response;
  };

  it("asks only OpenRouter's public list URL, with no key, and returns the rows it can use", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const transport = fetchTransport(async (input, init) => { const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url; seen.push({ url, ...(init === undefined ? {} : { init }) }); const response = new Response(body(listOf([])), { status: 200 }); Object.defineProperty(response, "url", { value: url }); return response; });
    const result = await fetchOpenRouterCatalog(transport, { now: NOW });
    expect(result.ok && result.entries.length).toBe(60);
    expect(seen.map((call) => call.url)).toEqual([OPENROUTER_MODELS_URL]);
    expect(OPENROUTER_MODELS_URL).toBe("https://openrouter.ai/api/v1/models");
    expect(JSON.stringify(seen[0]!.init)).not.toMatch(/authorization|bearer|key/iu);
  });

  it("does not follow a redirect, or read a URL that is not exactly the list (a query, another path, plain http)", async () => {
    const transport = fetchTransport(fetchOf(() => new Response(body(listOf([])), { status: 200 })));
    for (const url of ["https://openrouter.ai/api/v1/models?x=1", "https://openrouter.ai/api/v1/chat/completions", "http://openrouter.ai/api/v1/models", "https://openrouter.ai.evil.example/api/v1/models", "https://user@openrouter.ai/api/v1/models"]) {
      await expect(transport.get(url, { maxBytes: 1_000_000, timeoutMs: 1_000, signal: new AbortController().signal }), url).rejects.toThrow("price fetch unavailable");
    }
    const redirected = fetchTransport(async () => { throw new TypeError("redirect"); });
    expect((await fetchOpenRouterCatalog(redirected, { now: NOW })).ok).toBe(false);
  });

  it("refuses an answer that is not the list: an error status, not JSON, over the size limit", async () => {
    for (const answer of [() => new Response("oops", { status: 503 }), () => new Response("<html>", { status: 200 }), () => new Response(JSON.stringify({ data: "no" }), { status: 200 }), () => new Response(Buffer.alloc(2_000, 32), { status: 200 })]) {
      const small = await fetchOpenRouterCatalog(fetchTransport(fetchOf(answer)), { now: NOW, maxBytes: 1_000 });
      expect(small.ok).toBe(false);
    }
  });

  // OpenRouter's public list is untrusted input: a size cap, a time limit, and every row checked on its own (a malformed row is dropped, never a reason to trust the rest less or more).
  it("caps the answer at a few MB: the real list fits with room to spare, an oversized answer is refused whole (the last good list keeps serving)", async () => {
    expect(OPENROUTER_MAX_BYTES).toBeLessThanOrEqual(4_000_000);
    const real = Buffer.from(JSON.stringify({ data: live }));
    expect(real.byteLength * 4).toBeLessThanOrEqual(OPENROUTER_MAX_BYTES);
    expect((await fetchOpenRouterCatalog(fetchTransport(fetchOf(() => new Response(real, { status: 200 }))), { now: NOW })).ok).toBe(true);
    // Valid JSON just over the cap (one long name pads it), with no size header to warn first: refused by the default cap, not by a test-only limit.
    const huge = Buffer.from(JSON.stringify({ data: [...listOf([]), model("vendor/pad", { name: "x".repeat(OPENROUTER_MAX_BYTES) })] }));
    expect(huge.byteLength).toBeGreaterThan(OPENROUTER_MAX_BYTES);
    expect(await fetchOpenRouterCatalog(fetchTransport(fetchOf(() => new Response(huge, { status: 200 }))), { now: NOW })).toEqual({ ok: false, reason: "invalid source" });
  });

  it("gives up on an answer that never comes, within the time limit", async () => {
    const hanging = fetchTransport(async (_input, init) => await new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => { reject(new Error("aborted")); }); }));
    const started = performance.now();
    expect(await fetchOpenRouterCatalog(hanging, { now: NOW, timeoutMs: 50, deadlineMs: 200 })).toEqual({ ok: false, reason: "invalid source" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("drops each malformed row and keeps the good ones: no id, an unsafe id, a row that is not an object, a broken shape", () => {
    const malformed: unknown[] = [
      null, "vendor/string-row", 42, [model("vendor/in-array")], {},
      model("vendor/space id"), model("../etc/passwd"), model("vendor/../up"), model("vendor/ctl\u0007"), model("vendor/semi;rm"), model(`vendor/${"a".repeat(80)}`), model("/vendor-leading"), model("vendor/"),
      model("vendor/no-tools", { supported_parameters: ["max_tokens"] }), model("vendor/no-text", { architecture: { output_modalities: ["image"] } }), model("vendor/arch-string", { architecture: "text" }),
      model("vendor/params-object", { supported_parameters: { tools: true } }), { ...model("vendor/no-id"), id: undefined },
      model("vendor/bad-window", { context_length: -5, top_provider: { context_length: "big" } }), model("vendor/bad-expiry", { expiration_date: "soon" }),
    ];
    const result = catalogFromModels([...listOf([model("vendor/good")]), ...malformed], NOW, {});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = result.entries.map((entry) => entry.id);
    expect(ids).toContain("vendor/good");
    expect(ids.filter((id) => !id.startsWith("filler/"))).toEqual(["vendor/good"]);
    for (const id of ids) expect(id, id).toMatch(/^[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}(?::[a-z0-9][a-z0-9._-]{0,31})?$/u);
    expect(result.skipped).toBe(malformed.length);
  });

  it("never keeps a negative, non-finite or non-decimal price: such a model is 'price unknown', and every kept price is a finite number of at least zero", () => {
    const map = entries([
      model("vendor/neg-prompt", { pricing: { prompt: "-0.000001", completion: "0.000002" } }), model("vendor/neg-completion", { pricing: { prompt: "0.000001", completion: "-0.000002" } }),
      model("vendor/neg-number", { pricing: { prompt: -1, completion: 0.000002 } }), model("vendor/neg-cache", { pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "-0.1" } }),
      model("vendor/neg-override", { pricing: { prompt: "0.000001", completion: "0.000002", overrides: [{ prompt: "-0.5" }] } }),
      model("vendor/infinite", { pricing: { prompt: "Infinity", completion: "0.000002" } }), model("vendor/nan", { pricing: { prompt: "NaN", completion: "0.000002" } }),
      model("vendor/exponent", { pricing: { prompt: "1e-6", completion: "0.000002" } }), model("vendor/hex", { pricing: { prompt: "0x1", completion: "0.000002" } }),
      model("vendor/huge-digits", { pricing: { prompt: "9".repeat(400), completion: "0.000002" } }), model("vendor/pricing-array", { pricing: ["0.1", "0.2"] }),
    ]);
    for (const id of ["vendor/neg-prompt", "vendor/neg-completion", "vendor/neg-number", "vendor/neg-cache", "vendor/neg-override", "vendor/infinite", "vendor/nan", "vendor/exponent", "vendor/hex", "vendor/huge-digits", "vendor/pricing-array"]) {
      const row = map.get(id);
      expect(row, id).toMatchObject({ priceKnown: false, isFree: false });
      expect(row!.pricing, id).toBeUndefined();
      expect(row!.worstCase, id).toBeUndefined();
    }
    for (const entry of map.values()) {
      for (const amount of [...Object.values(entry.pricing ?? {}), ...Object.values(entry.worstCase ?? {})]) {
        expect(Number.isFinite(Number(amount)), `${entry.id} ${amount}`).toBe(true);
        expect(Number(amount), `${entry.id} ${amount}`).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe("the stored list", () => {
  it("is its own item in the prices table: saving it never touches the price snapshot, and the price snapshot never touches it", async () => {
    const { wire, db } = dynamo();
    const prices = new DynamoPriceSnapshotStore(db, PRICES);
    const catalog = new DynamoOpenRouterCatalogStore(db, PRICES);
    expect(await catalog.load()).toBeUndefined();
    const first = snapshot(1, NOW, listOf([]));
    expect(await catalog.save(first, 0)).toBe(true);
    expect(await catalog.load()).toEqual(first);
    expect(await prices.load()).toBeUndefined();
    expect(wire.items(PRICES).map((item) => String(item.sk)).sort()).toEqual(["OPENROUTER#HEAD", "OPENROUTER#SLOT#0#0"]);
    // The price snapshot's head and slots are not the list's.
    expect(await prices.save({ version: 1, sources: {} }, 0)).toBe(true);
    expect(await catalog.load()).toEqual(first);
    expect(wire.calls.map((call) => call.operation).filter((op) => !["GetItem", "PutItem", "UpdateItem"].includes(op))).toEqual([]);
  });

  it("moves forward only from the version it read, and alternates two slots (a second writer loses)", async () => {
    const { wire, db } = dynamo();
    const catalog = new DynamoOpenRouterCatalogStore(db, PRICES);
    expect(await catalog.save(snapshot(1, NOW, listOf([])), 0)).toBe(true);
    expect(await catalog.save(snapshot(2, NOW, listOf([])), 0)).toBe(false);
    expect(await catalog.save(snapshot(3, NOW, listOf([])), 1)).toBe(false);
    expect(await catalog.save(snapshot(2, NOW, listOf([model("a/b")])), 1)).toBe(true);
    expect(wire.items(PRICES).find((item) => item.sk === "OPENROUTER#HEAD")).toMatchObject({ version: 2, slot: 1 });
    expect((await catalog.load())?.entries.some((entry) => entry.id === "a/b")).toBe(true);
    expect(await catalog.save({ version: 3, fetchedAt: NOW, count: 5, entries: [] }, 2)).toBe(false);
  });
});

describe("refreshing the stored list", () => {
  const ok = (rows: Json[]) => async (previous: OpenRouterCatalogSnapshot | undefined) => catalogFromModels(listOf(rows), NOW, previous === undefined ? {} : { previous: previous.entries });

  it("saves a good list, and a failed fetch leaves the last good list exactly as it was", async () => {
    const { db } = dynamo();
    const catalog = new DynamoOpenRouterCatalogStore(db, PRICES);
    expect(await refreshOpenRouterCatalog({ store: catalog, fetch: ok([model("a/first")]), now: NOW })).toEqual({ ok: true, count: 61 });
    const saved = await catalog.load();
    expect(saved).toMatchObject({ version: 1, fetchedAt: NOW, count: 61 });
    const failed = await refreshOpenRouterCatalog({ store: catalog, fetch: async () => ({ ok: false, reason: "invalid source" }), now: NOW + DAY });
    expect(failed.ok).toBe(false);
    expect(await catalog.load()).toEqual(saved);
    const threw = await refreshOpenRouterCatalog({ store: catalog, fetch: async () => { throw new Error("socket hang up"); }, now: NOW + DAY });
    expect(threw.ok).toBe(false);
    expect(await catalog.load()).toEqual(saved);
  });

  it("never lets an older run overwrite a newer list (a clock that went backwards)", async () => {
    const { db } = dynamo();
    const catalog = new DynamoOpenRouterCatalogStore(db, PRICES);
    await refreshOpenRouterCatalog({ store: catalog, fetch: ok([]), now: NOW });
    expect((await refreshOpenRouterCatalog({ store: catalog, fetch: ok([model("a/older")]), now: NOW - DAY })).ok).toBe(false);
    expect((await catalog.load())?.entries.some((entry) => entry.id === "a/older")).toBe(false);
  });
});

describe("the reader", () => {
  it("serves the last good list for as long as it takes to fetch a new one: no age ever expires it", async () => {
    const { db } = dynamo();
    const catalog = new DynamoOpenRouterCatalogStore(db, PRICES);
    await catalog.save(snapshot(1, NOW, listOf([model("a/served")])), 0);
    let clock = NOW;
    const source = new OpenRouterCatalogSource(catalog, { now: () => clock });
    expect(source.entry("a/served")).toBeUndefined();
    await source.reload();
    expect(source.entry("a/served")).toMatchObject({ id: "a/served", priceKnown: true });
    expect(source.health()).toEqual({ fetchedAt: NOW, ageMs: 0, count: 61 });
    clock = NOW + 400 * DAY;
    expect(source.entry("a/served")).toBeDefined();
    expect(source.health().ageMs).toBe(400 * DAY);
  });

  it("keeps the list it has when the store cannot be read, holds a damaged item, and never goes back to an older version", async () => {
    const { wire, db } = dynamo();
    const catalog = new DynamoOpenRouterCatalogStore(db, PRICES);
    await catalog.save(snapshot(1, NOW, listOf([model("a/kept")])), 0);
    const source = new OpenRouterCatalogSource(catalog, { now: () => NOW });
    await source.reload();
    // A chunk that does not match its head: the list in memory stays.
    const chunk = wire.items(PRICES).find((item) => item.sk === "OPENROUTER#SLOT#0#0")!;
    await db.put(PRICES, { pk: "PRICES", sk: "OPENROUTER#SLOT#0#0", version: 99, data: chunk.data as Uint8Array });
    await expect(source.reload()).resolves.toBeUndefined();
    expect(source.entry("a/kept")).toBeDefined();
    // A store that throws.
    let answer: () => Promise<OpenRouterCatalogSnapshot | undefined> = async () => snapshot(5, NOW, listOf([model("a/five")]));
    const flip = new OpenRouterCatalogSource({ load: () => answer() }, { now: () => NOW });
    await flip.reload();
    answer = async () => { throw new Error("prices unavailable"); };
    await expect(flip.reload()).resolves.toBeUndefined();
    expect(flip.entry("a/five")).toBeDefined();
    // An older version than the one in memory (a stale read) is ignored.
    answer = async () => snapshot(4, NOW, listOf([model("a/four")]));
    await flip.reload();
    expect(flip.entry("a/five")).toBeDefined();
    expect(flip.entry("a/four")).toBeUndefined();
    // A list that is not the shape is ignored.
    answer = async () => ({ version: 9, fetchedAt: NOW, count: 3, entries: [] });
    await flip.reload();
    expect(flip.entry("a/five")).toBeDefined();
  });
});

describe("the daily price job runs both fetches, and one cannot fail the other", () => {
  const litellm = Buffer.from(JSON.stringify(Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`model-${String(i)}`, { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }]))));
  // AWS's Bedrock price list: twelve named models (the fetch wants at least ten), the same in both regions.
  const names = Array.from({ length: 12 }, (_, i) => `Example ${String(i)}`);
  const sku = (kind: "I" | "O", i: number) => `${kind}${String(i)}`;
  const aws = Buffer.from(JSON.stringify({
    products: Object.fromEntries(names.flatMap((model, i) => [[sku("I", i), { attributes: { model, usagetype: "USW2_input_tokens_standard-Units" } }], [sku("O", i), { attributes: { model, usagetype: "USW2_output_tokens_standard-Units" } }]])),
    terms: { OnDemand: Object.fromEntries(names.flatMap((_, i) => [[sku("I", i), { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: "1" } } } } }], [sku("O", i), { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: "5" } } } } }]])) },
  }));
  const fakeFetch = (options: { litellm: boolean; openrouter: boolean }): typeof fetch => async (input) => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const send = (data: Uint8Array | string) => { const response = new Response(data, { status: 200 }); Object.defineProperty(response, "url", { value: url }); return response; };
    if (url.startsWith("https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/") && options.litellm) return send(aws);
    if (url === LITELLM_URL && options.litellm) return send(litellm);
    if (url === OPENROUTER_MODELS_URL && options.openrouter) return send(JSON.stringify({ data: listOf([model("a/daily")]) }));
    throw new Error("unreachable in this test");
  };
  const run = async (options: { litellm: boolean; openrouter: boolean; off?: boolean }, db: Dynamo) => {
    const lines: Array<Record<string, unknown>> = [];
    const code = await runPriceFetch({ mode: "price-fetch", region: "us-west-2", tables: { prices: PRICES }, ...(options.off === true ? {} : { openRouterList: true as const }) }, { db, fetch: fakeFetch(options), log: (line) => lines.push(line), now: () => NOW });
    return { code, events: lines.map((line) => line["event"]) };
  };

  it("OpenRouter's list fails, the prices still save (and the price job logs only its own events)", async () => {
    const { wire, db } = dynamo();
    const { code, events } = await run({ litellm: true, openrouter: false }, db);
    expect(code).toBe(1);
    expect(events).toContain(GATEWAY_LOG_EVENTS.openRouterCatalogFetchFailed);
    expect(events).not.toContain(GATEWAY_LOG_EVENTS.openRouterCatalogFetched);
    expect(wire.items(PRICES).some((item) => item.sk === "HEAD")).toBe(true);
    expect(wire.items(PRICES).some((item) => item.sk === "OPENROUTER#HEAD")).toBe(false);
    expect(events).not.toContain(GATEWAY_LOG_EVENTS.priceFetchFailed);
  });

  it("the prices fail, OpenRouter's list still saves, and the old failure event is still the price job's", async () => {
    const { wire, db } = dynamo();
    const { code, events } = await run({ litellm: false, openrouter: true }, db);
    expect(code).toBe(1);
    expect(events).toContain(GATEWAY_LOG_EVENTS.priceFetchFailed);
    expect(events).toContain(GATEWAY_LOG_EVENTS.openRouterCatalogFetched);
    expect(wire.items(PRICES).find((item) => item.sk === "OPENROUTER#HEAD")).toMatchObject({ version: 1 });
  });

  it("both succeed: exit 0, both saved events, and both fetch failures leave the stored list untouched", async () => {
    const { wire, db } = dynamo();
    const good = await run({ litellm: true, openrouter: true }, db);
    expect(good.code).toBe(0);
    expect(good.events).toEqual(expect.arrayContaining([GATEWAY_LOG_EVENTS.priceFetched, GATEWAY_LOG_EVENTS.openRouterCatalogFetched]));
    const before = JSON.stringify(wire.items(PRICES).filter((item) => String(item.sk).startsWith("OPENROUTER#")).map((item) => [item.sk, item.version]));
    const bad = await run({ litellm: false, openrouter: false }, db);
    expect(bad.code).toBe(1);
    expect(JSON.stringify(wire.items(PRICES).filter((item) => String(item.sk).startsWith("OPENROUTER#")).map((item) => [item.sk, item.version]))).toBe(before);
    expect(new Set(wire.calls.map((call) => call.table))).toEqual(new Set([PRICES]));
  });
});

describe("OpenRouter's list is fetched only where openrouter is switched on", () => {
  const base = { [GATEWAY_ENV.mode]: "price-fetch", AWS_REGION: "us-west-2", [GATEWAY_ENV.pricesTable]: PRICES };
  it("the job's settings say so only when the install names the openrouter kind", () => {
    expect(readGatewayConfig(base)).toEqual({ mode: "price-fetch", region: "us-west-2", tables: { prices: PRICES } });
    expect(readGatewayConfig({ ...base, [GATEWAY_ENV.aiSourceKinds]: "openai,bedrock" })).toEqual({ mode: "price-fetch", region: "us-west-2", tables: { prices: PRICES } });
    expect(readGatewayConfig({ ...base, [GATEWAY_ENV.aiSourceKinds]: "openai,openrouter" })).toEqual({ mode: "price-fetch", region: "us-west-2", tables: { prices: PRICES }, openRouterList: true });
    expect(() => readGatewayConfig({ ...base, [GATEWAY_ENV.aiSourceKinds]: "bogus" })).toThrow();
  });
  it("without it the job asks OpenRouter nothing, writes no list item and logs no list event; the prices are unaffected", async () => {
    const { wire, db } = dynamo();
    const asked: string[] = [];
    const lines: string[] = [];
    const watching: typeof fetch = async (input) => { asked.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url); return fetchFor(input); };
    const fetchFor = async (input: Parameters<typeof fetch>[0]): Promise<Response> => { const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url; throw new Error(`unreachable: ${url}`); };
    const code = await runPriceFetch({ mode: "price-fetch", region: "us-west-2", tables: { prices: PRICES } }, { db, fetch: watching, log: (line) => lines.push(String(line["event"])), now: () => NOW });
    expect(code).toBe(1);
    expect(asked.some((url) => url.includes("openrouter.ai"))).toBe(false);
    expect(lines).toEqual([GATEWAY_LOG_EVENTS.priceFetchFailed]);
    expect(wire.items(PRICES).some((item) => String(item.sk).startsWith("OPENROUTER#"))).toBe(false);
  });
});
