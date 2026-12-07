import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { toChatCompletions } from "../../packages/model-gateway/src/agent-openai.js";
import { denyNetwork } from "./model-gateway-no-network.js";
import { OPENROUTER_MAX_OUTPUT_TOKENS, openRouterAdmittedPolicy, openRouterHold, openRouterPolicyOf, openRouterRates, openRouterRequest, perMillionPrice } from "../../packages/model-gateway/src/openrouter-policy.js";
import { openRouterRows, type ApiModel } from "./model-gateway-openrouter-rows.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { STALE_ALARM_MS } from "../../packages/model-gateway/src/price-constants.js";
beforeAll(denyNetwork);
const now = Date.UTC(2026, 10, 29);
const ID = "vendor/model";
const policyOf = async (model: ApiModel, unpriced = false) => { const rows = await openRouterRows([model], { now, unpriced }); return { rows, policy: openRouterPolicyOf(rows, model.id) }; };
const body = (model = ID, max = 1280) => ({ model, messages: [{ role: "user", content: "hello" }], max_tokens: max });

describe("a listed price is held at its dearest price and sent with a price cap, with no route pinned", () => {
  it("holds prompt, dearer reasoning/output, request and every possible cache write, rounded up, and caps the wire price at the same numbers", async () => {
    const { policy } = await policyOf({ id: ID, prompt: "0.000001", completion: "0.000002", extra: { internal_reasoning: "0.000003", request: "0.000004", input_cache_read: "0.0000005", input_cache_write: "0.000001" }, maxCompletion: 2048 });
    expect(policy).toMatchObject({ class: "priced", model: ID, max_completion_tokens: 2048 });
    expect(openRouterHold(policy!, 3, 2048)).toBe(6154);
    const request = openRouterRequest(body(ID, 2048), policy!)!;
    expect(request).toMatchObject({ usage: { include: true }, provider: { allow_fallbacks: false, require_parameters: true, data_collection: "deny", max_price: { prompt: 1, completion: 3, request: 0.000004 } } });
    // No route pin and no reasoning object: the model's own defaults, inside max_tokens.
    expect(request.provider).not.toHaveProperty("order"); expect(request.provider).not.toHaveProperty("only"); expect(request).not.toHaveProperty("reasoning");
  });

  it("a price that depends on the prompt size is held and capped at the dearest one", async () => {
    const { policy } = await policyOf({ id: ID, prompt: "0.000001", completion: "0.000002", overrides: [{ min_prompt_tokens: "200000", prompt: "0.000004", completion: "0.000008" }] });
    expect(openRouterRates(policy!)).toMatchObject({ inputMicrosPerMTok: 4_000_000, outputMicrosPerMTok: 8_000_000 });
    expect(openRouterRequest(body(), policy!)).toMatchObject({ provider: { max_price: { prompt: 4, completion: 8 } } });
  });

  it("converts per-token decimal prices to per-million caps exactly, including nanodollars", () => {
    expect(perMillionPrice("0.000000001")).toBe("0.001");
    expect(perMillionPrice("0.00003")).toBe("30");
    expect(perMillionPrice("1e-9")).toBe("0.001");
    expect(perMillionPrice("0.000001234567")).toBe("1.234567");
  });

  it("a very dear listed model has no price ceiling: it is admitted, held and capped at its own price (a price over $1,000 per million is not in the list at all)", async () => {
    const dear = await policyOf({ id: ID, prompt: "0.0001", completion: "0.0006" });
    expect(openRouterAdmittedPolicy(dear.rows, ID)).toMatchObject({ class: "priced" });
    expect(openRouterRequest(body(), dear.policy!)).toMatchObject({ provider: { max_price: { prompt: 100, completion: 600 } } });
    const absurd = await openRouterRows([{ id: ID }, { id: "vendor/dearer", prompt: "0.002", completion: "0.002" }], { now });
    expect(absurd.entry("vendor/dearer")).toBeUndefined();
  });
});

describe("how long an answer may be", () => {
  it("is the model's own longest answer, at most 32,768; a model that does not say gets 16,384; a larger request is clamped, never refused", async () => {
    expect((await policyOf({ id: ID, maxCompletion: 65_536 })).policy?.max_completion_tokens).toBe(OPENROUTER_MAX_OUTPUT_TOKENS);
    expect(OPENROUTER_MAX_OUTPUT_TOKENS).toBe(32_768);
    expect((await policyOf({ id: ID, maxCompletion: null })).policy?.max_completion_tokens).toBe(16_384);
    expect((await policyOf({ id: ID, maxCompletion: 1000 })).policy?.max_completion_tokens).toBe(1000);
    const { policy } = await policyOf({ id: ID, maxCompletion: 4096 });
    expect(openRouterRequest(body(ID, 4097), policy!)).toBeUndefined(); // the gateway clamps first (server.ts); the request builder never sends more than the row allows
  });
});

describe("free and unknown-price models have no worst case", () => {
  it("a free model is held at one micro, capped at zero, and asks for no privacy setting (it cannot be given one)", async () => {
    const { policy } = await policyOf({ id: "vendor/model:free", prompt: "0", completion: "0" });
    expect(policy).toMatchObject({ class: "free" });
    expect(openRouterHold(policy!, 100_000, 1280)).toBe(1);
    const request = openRouterRequest(body("vendor/model:free"), policy!)!;
    expect(request.provider).toMatchObject({ max_price: { prompt: 0, completion: 0, request: 0 } });
    expect(request.provider).not.toHaveProperty("data_collection");
  });

  it("a model listed at $0 that is NOT a :free variant is free to hold but still asks for no data collection (only :free cannot be given the setting)", async () => {
    const { policy } = await policyOf({ id: "vendor/promo", prompt: "0", completion: "0" });
    expect(policy).toMatchObject({ class: "free" });
    expect(openRouterRequest(body("vendor/promo"), policy!)!.provider).toMatchObject({ data_collection: "deny", max_price: { prompt: 0, completion: 0, request: 0 } });
  });

  it("a model whose price is not known (a router) is held at one micro and sent with no price cap at all", async () => {
    const { policy } = await policyOf({ id: "openrouter/auto", prompt: "-1", completion: "-1" });
    expect(policy).toMatchObject({ class: "unknown" });
    expect(openRouterHold(policy!, 100_000, 1280)).toBe(1);
    const request = openRouterRequest(body("openrouter/auto"), policy!)!;
    expect(request.provider).not.toHaveProperty("max_price");
    expect(request.provider).toMatchObject({ data_collection: "deny", require_parameters: true });
  });

  it("neither class is offered or admitted while the one constant says so (and both are once it does)", async () => {
    const models = [{ id: ID }, { id: "vendor/model:free", prompt: "0", completion: "0" }, { id: "openrouter/auto", prompt: "-1", completion: "-1" }];
    const off = await openRouterRows(models, { now });
    expect([ID, "vendor/model:free", "openrouter/auto"].map((id) => openRouterAdmittedPolicy(off, id)?.class)).toEqual(["priced", undefined, undefined]);
    const on = await openRouterRows(models, { now, unpriced: true });
    expect([ID, "vendor/model:free", "openrouter/auto"].map((id) => openRouterAdmittedPolicy(on, id)?.class)).toEqual(["priced", "free", "unknown"]);
  });
});

describe("names the hold does not cover are refused; the rest of a name is the list's", () => {
  it("refuses :online and :batch, lets other variants through, and refuses a name that is not on the list", async () => {
    const rows = await openRouterRows([{ id: ID }, { id: `${ID}:online` }, { id: `${ID}:batch` }, { id: `${ID}:nitro` }], { now });
    expect(openRouterPolicyOf(rows, `${ID}:online`)).toBeUndefined();
    expect(openRouterPolicyOf(rows, `${ID}:batch`)).toBeUndefined();
    expect(openRouterPolicyOf(rows, `${ID}:nitro`)).toMatchObject({ class: "priced" });
    expect(openRouterPolicyOf(rows, "vendor/other")).toBeUndefined();
    expect(openRouterPolicyOf(undefined, ID)).toBeUndefined();
  });

  it("a row's hash is the list row's own: a refresh that did not change this model leaves it alone", async () => {
    const a = (await policyOf({ id: ID, prompt: "0.000001" })).policy!;
    const same = (await policyOf({ id: ID, prompt: "0.000001" })).policy!;
    const moved = (await policyOf({ id: ID, prompt: "0.000002" })).policy!;
    expect(a.hash).toBe(same.hash);
    expect(a.hash).not.toBe(moved.hash);
  });
});

describe("what may be sent", () => {
  it("refuses server search tools, search controls, cache hints, caller overrides and a model other than the policy's", async () => {
    const { policy } = await policyOf({ id: ID });
    const base = body();
    const searchAndTools = [{ plugins: [{ id: "web" }] }, { web_search_options: {} }, ...["web_search", "web_search_preview", "web_search_20250305", "unknown"].map((type) => ({ tools: [{ type }] }))];
    for (const patch of searchAndTools) {
      expect(openRouterRequest({ ...base, ...patch }, policy!)).toBeUndefined();
      expect(toChatCompletions({ ...base, ...patch }, ID, 1280, "openrouter", policy)).toBeUndefined();
    }
    const overrides = [{ provider: {} }, { reasoning: {} }, { models: ["other"] }, { max_tokens: 0 }, { model: "vendor/other" }, { messages: [{ role: "user", content: [{ type: "image_url" }] }] }, { messages: [{ role: "user", content: "x", cache_control: { type: "ephemeral" } }] }];
    for (const patch of overrides) expect(openRouterRequest({ ...base, ...patch }, policy!)).toBeUndefined();
    expect(openRouterRequest({ ...base, tools: [{ type: "function", function: { name: "search_local", parameters: {} } }] }, policy!)).toHaveProperty("tools");
  });

  it("a row that lists no cache-write price is held with none and says the gateway never requests a write; a row that lists one is held at it", async () => {
    const none = (await policyOf({ id: ID })).policy!;
    expect(none.cacheWriteBasis).toBe("never_requested_enforced");
    const priced = (await policyOf({ id: ID, extra: { input_cache_write: "0.000003" } })).policy!;
    expect(priced.cacheWriteBasis).toBeUndefined();
    expect(openRouterHold(priced, 10, 100)).toBeGreaterThan(openRouterHold(none, 10, 100));
  });
});

it("'Tested' is read from the live catalog's own probe, never a typed list of models", () => {
  expect(readFileSync("packages/model-gateway/src/openrouter-policy.ts", "utf8")).not.toContain("OPENROUTER_TESTED_MODELS");
});

describe("the health signal the release checks read (/healthz runPrice) is the snapshot's, not the live list's (review F4)", () => {
  const snapshot = (fetchedAt: number) => ({ version: 9, sources: { litellm: { fetchedAt, count: 1, entries: [{ provider: "anthropic", model: "claude-haiku-4-5", kind: "chat" as const, inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 }] } } });
  const source = async (loaded: ReturnType<typeof snapshot> | undefined, withRows: boolean) => {
    const prices = new SnapshotPriceSource({ load: async () => loaded, save: async () => false }, { now: () => now, overrides: [], ...(withRows ? { openRouter: await openRouterRows([{ id: ID }], { now }) } : {}) });
    await prices.reload();
    return prices;
  };
  it("a stale AWS/LiteLLM snapshot is NOT ready even though the OpenRouter list (which never ages) has rows", async () => {
    expect((await source(snapshot(now - STALE_ALARM_MS - 1), true)).runPriceSnapshotVersion()).toBeUndefined();
  });
  it("a fresh snapshot is ready with or without OpenRouter rows", async () => {
    expect((await source(snapshot(now - 1000), true)).runPriceSnapshotVersion()).toBe(9);
    expect((await source(snapshot(now - 1000), false)).runPriceSnapshotVersion()).toBe(9);
  });
  it("an install with no snapshot at all is ready only through its OpenRouter rows", async () => {
    expect((await source(undefined, true)).runPriceSnapshotVersion()).toBe(1);
    expect((await source(undefined, false)).runPriceSnapshotVersion()).toBeUndefined();
  });
});
