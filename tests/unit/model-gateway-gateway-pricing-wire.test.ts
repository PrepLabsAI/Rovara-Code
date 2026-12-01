import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { claims, MemorySink, mint } from "./model-gateway-fixture.js";
import { failedWithGatewayCost, handleGateway } from "../../packages/model-gateway/src/server.js";
import { admin, change, cid, iss, pid, productCall, productGateway, productScope, storeKit } from "./model-gateway-product-fixture.js";
import type { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { PRODUCT_ENDPOINT_PATH } from "../../packages/model-gateway/src/product-endpoint.js";
import type { ProviderRequest, ProviderResponse } from "../../packages/model-gateway/src/provider.js";
import type { PriceSource } from "../../packages/model-gateway/src/price.js";
import type { ProductRouteOptions } from "../../packages/model-gateway/src/product-route.js";
import type { ChargeReceiptV1 } from "../../packages/model-gateway/src/charge-receipt.js";
beforeAll(denyNetwork);

// GATEWAY-PRICING-1 on the product route: what a project's own gateway call costs, from the gateway's own cost and price list, Rovara's catalog and the cautious rate.
const KEY = `sk-${randomBytes(18).toString("hex")}`;
const text = (models: unknown[]) => JSON.stringify({ scheme: "openai_compatible", baseUrl: "https://llm.example.com/v1", key: KEY, models });
const answer = (usage: Record<string, unknown> = { prompt_tokens: 10, completion_tokens: 5 }): AsyncIterable<Uint8Array> => (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage })); })();
const body = (model: string, extra: Record<string, unknown> = {}) => ({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 100, ...extra });
const taskSpent = async (meter: InMemoryMeter) => (await meter.read(productScope)).find((r) => r.item === "task")!.spentMicros;
const usd = (perMillion: number): number => perMillion / 1_000_000;
const info = (...rows: Array<[string, number, number, string?]>) => ({ data: rows.map(([name, i, o, underlying]) => ({ model_name: name, litellm_params: { model: underlying ?? `openai/${name}` }, model_info: { input_cost_per_token: usd(i), output_cost_per_token: usd(o) } })) });
const catalogOf = (rows: Record<string, [number, number]>): PriceSource => ({ priceFor: (provider, model) => { const r = rows[`${provider}:${model.toLowerCase()}`]; return r === undefined ? undefined : { inputMicrosPerMTok: r[0], outputMicrosPerMTok: r[1] }; } });
const CONFIRM = { by: "admin-1", at: 1_700_000_000_000 };

interface World { calls: ProviderRequest[]; reads: string[] }
async function world(options: { models: unknown[]; reply?: () => ProviderResponse; list?: (path: string) => unknown; prices?: PriceSource; receipts?: boolean; gate?: Promise<void> }) {
  const w: World = { calls: [], reads: [] };
  const kit = storeKit();
  await kit.store.connect({ ...change(pid, 0, admin), sourceId: "src_endpoint", provider: "endpoint", key: text(options.models) });
  const endpoint: NonNullable<ProductRouteOptions["endpoint"]> = {
    transport: () => async (request) => { w.calls.push(request); if (options.gate !== undefined) await options.gate; return options.reply?.() ?? { status: 200, body: answer() }; },
    read: async (_target, path) => { w.reads.push(path); return options.list?.(path); },
  };
  const g = await productGateway({ kit, connect: false, modelLimits: { maxOutputTokens: () => 8192 }, endpoint, overrides: { prices: options.prices ?? catalogOf({}), ...(options.receipts === false ? {} : { chargeReceipts: { source: (_c, _m, resolved) => resolved } }) } });
  // The model list is read in the background and never waited for: a call to an unregistered name (refused before any hold or send) starts the read, and this waits for it to be stored.
  const warm = async (): Promise<void> => {
    await productCall(g.deps, PRODUCT_ENDPOINT_PATH, body("__not-registered__"));
    await vi.waitFor(() => expect(w.reads.length).toBeGreaterThan(0));
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => { setImmediate(r); });
  };
  const receipts = async (): Promise<ChargeReceiptV1[]> => { const r = await g.productMeter.runCharges({ iss, cid, tid: productScope.tid }, claims.op); return r.found ? r.receipts : []; };
  return { ...w, g, receipts, warm };
}
const TYPED = { name: "team/typed", price: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } }; // 10 x $3/M + 5 x $15/M = 105 micros

describe("slice 1: the gateway's reported cost is a floor under tokens x rate", () => {
  it("a reported cost above tokens x rate is what is charged (the typed price alone would have under-counted)", async () => {
    const w = await world({ models: [TYPED], reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 5_000 }) });
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"))).status).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(5_000);
    const [receipt] = await w.receipts();
    expect(receipt).toMatchObject({ amountMicros: { state: "available", value: 5_000 }, providerCostMicros: { state: "available", value: 5_000 }, model: { provider: "endpoint", modelId: "team/typed" } });
  });
  it("a reported cost BELOW tokens x rate never lowers it", async () => {
    const w = await world({ models: [TYPED], reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 10 }) });
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    expect(await taskSpent(w.g.productMeter)).toBe(105);
  });
  it("an answer with no usage and a reported cost: the larger of the hold and the cost (never the cost alone), with receipts", async () => {
    const w = await world({ models: [TYPED], reply: () => ({ status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] })); })(), reportedCostMicros: () => 7 }) });
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    // The hold stays committed (awaiting usage): the 100-token ceiling at the typed output price ($15/M = 1,500 micros), never the small reported cost.
    expect((await w.g.productMeter.read(productScope)).map((r) => r.committed >= 1_500)).toEqual([true, true, true]);
    expect((await w.receipts())[0]).toMatchObject({ status: "awaiting_usage" });
  });
  it("works without charge receipts too (the legacy settle) and counts the cost", async () => {
    const w = await world({ models: [TYPED], receipts: false, reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 4_000 }) });
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    expect(await taskSpent(w.g.productMeter)).toBe(4_000);
  });
});

describe("slice 2: priced as a catalog row, receipted as the endpoint", () => {
  const BEDROCK = { name: "team-sonnet", catalog: { provider: "bedrock", modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0" } };
  it("a Bedrock catalog model is accepted for a project, priced by that row, and its receipt says `endpoint` (never bedrock)", async () => {
    const w = await world({ models: [BEDROCK], prices: catalogOf({ "bedrock:anthropic.claude-sonnet-4-5-20250929-v1:0": [3_000_000, 15_000_000] }) });
    const sink = await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team-sonnet"));
    expect(sink.status, sink.text()).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(105);
    const [receipt] = await w.receipts();
    expect(receipt!.model).toEqual({ provider: "endpoint", modelId: "team-sonnet" });
    expect(receipt!.source).toMatchObject({ kind: "company_key", provider: "endpoint" });
    expect(JSON.parse(Buffer.from(w.calls[0]!.body).toString())).toMatchObject({ model: "team-sonnet" });
  });
  it("an OpenRouter catalog model is the same", async () => {
    const w = await world({ models: [{ name: "or-model", catalog: { provider: "openrouter", modelId: "vendor/some-model" } }], prices: catalogOf({ "openrouter:vendor/some-model": [1_000_000, 2_000_000] }) });
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("or-model"))).status).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(20);
    expect((await w.receipts())[0]!.model.provider).toBe("endpoint");
  });
  it("a model registered by name alone is priced from the gateway's own price list, read once for all calls", async () => {
    const w = await world({ models: [{ name: "team-llama" }], list: (path) => path === "/v1/model/info" ? info(["team-llama", 3, 15]) : undefined }); await w.warm();
    for (let i = 0; i < 2; i++) expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team-llama"))).status).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(210);
    expect(w.reads).toEqual(["/v1/model/info"]);
  });
  it("the gateway's price and Rovara's catalog row: the larger is used; a cheaper gateway price only with an admin's discount confirm", async () => {
    const prices = catalogOf({ "openai:team-gpt": [2_000_000, 8_000_000] }); // 10 x $2/M + 5 x $8/M = 60
    const dear = await world({ models: [{ name: "team-gpt" }], prices, list: () => info(["team-gpt", 4, 6]) }); await dear.warm();  // larger per component: $4 in, $8 out = 40 + 40 = 80
    await productCall(dear.g.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt")); expect(await taskSpent(dear.g.productMeter)).toBe(80);
    const cheap = await world({ models: [{ name: "team-gpt" }], prices, list: () => info(["team-gpt", 0.5, 1]) }); await cheap.warm();
    await productCall(cheap.g.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt")); expect(await taskSpent(cheap.g.productMeter)).toBe(60);
    const confirmed = await world({ models: [{ name: "team-gpt", confirm: { discount: CONFIRM } }], prices, list: () => info(["team-gpt", 0.5, 1]) }); await confirmed.warm(); // 5 + 5 = 10
    await productCall(confirmed.g.deps, PRODUCT_ENDPOINT_PATH, body("team-gpt")); expect(await taskSpent(confirmed.g.productMeter)).toBe(10);
  });
  it("the gateway's own max_output_tokens caps the call (the smaller of it and the catalog's limit)", async () => {
    const w = await world({ models: [{ name: "capped" }], list: () => ({ data: [{ model_name: "capped", model_info: { input_cost_per_token: usd(1), output_cost_per_token: usd(1), max_output_tokens: 50 } }] }) }); await w.warm();
    const over = await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("capped")); // asks for 100
    expect(over.status).toBe(400); expect(w.calls).toHaveLength(0);
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("capped", { max_tokens: 50 }))).status).toBe(200);
    expect(w.calls).toHaveLength(1);
  });
});

describe("slice 3: an unknown price runs at the cautious rate, one call at a time; free needs an admin's confirm", () => {
  it("no list, no catalog row: the call is served at the cautious rate ($100 per million), recorded estimated, never refused and never $0", async () => {
    const w = await world({ models: [{ name: "mystery" }] });
    const sink = await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"));
    expect(sink.status, sink.text()).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(1_500); // 10 x $100/M + 5 x $100/M
    const [receipt] = await w.receipts();
    expect(receipt).toMatchObject({ status: "estimated", reason: "derived_rate", amountMicros: { value: 1_500 } });
  });
  it("the same when the gateway blocks its price list (the read answers nothing) or fails", async () => {
    for (const list of [() => undefined, () => { throw new Error("down"); }]) {
      const w = await world({ models: [{ name: "mystery" }], list });
      expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"))).status).toBe(200);
      expect(await taskSpent(w.g.productMeter)).toBe(1_500);
    }
  });
  it("a reported cost smaller than the cautious figure does not lower it; a larger one is charged", async () => {
    const small = await world({ models: [{ name: "mystery" }], reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 40 }) });
    await productCall(small.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery")); expect(await taskSpent(small.g.productMeter)).toBe(1_500);
    const big = await world({ models: [{ name: "mystery" }], reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 20_000 }) });
    await productCall(big.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery")); expect(await taskSpent(big.g.productMeter)).toBe(20_000);
  });
  it("an unknown-price call is one at a time for the project: a second call while the first runs is busy (429), not refused for want of a price", async () => {
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const w = await world({ models: [{ name: "mystery" }], gate });
    const first = productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"));
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    const second = await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"));
    expect(second.status, second.text()).toBe(429); expect(w.calls).toHaveLength(1);
    open(); expect((await first).status).toBe(200);
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"))).status).toBe(200);
  });
  it("a known price is NOT one at a time (two parallel calls on a priced model both run)", async () => {
    let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
    const w = await world({ models: [TYPED], gate });
    const first = productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    const second = productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    await vi.waitFor(() => expect(w.calls).toHaveLength(2)); open();
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
  });
  it("a $0 price from the gateway is the cautious rate, until an admin confirms the model is free (then 1 micro, with who and when kept in the saved model)", async () => {
    const list = () => info(["free-llama", 0, 0]);
    const unconfirmed = await world({ models: [{ name: "free-llama" }], list }); await unconfirmed.warm();
    await productCall(unconfirmed.g.deps, PRODUCT_ENDPOINT_PATH, body("free-llama")); expect(await taskSpent(unconfirmed.g.productMeter)).toBe(1_500);
    const confirmed = await world({ models: [{ name: "free-llama", confirm: { free: CONFIRM } }], list }); await confirmed.warm();
    await productCall(confirmed.g.deps, PRODUCT_ENDPOINT_PATH, body("free-llama")); expect(await taskSpent(confirmed.g.productMeter)).toBe(1);
  });
  it("a near-zero TYPED price (the old 1-micro workaround) is kept as typed: an admin typed it", async () => {
    const tiny = { name: "tiny", price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 } };
    const w = await world({ models: [tiny] });
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("tiny")); expect(await taskSpent(w.g.productMeter)).toBe(1);
  });
  it("a confirmed-free model still counts what the gateway says the call cost", async () => {
    const w = await world({ models: [{ name: "free-llama", confirm: { free: CONFIRM } }], reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 333 }) });
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("free-llama")); expect(await taskSpent(w.g.productMeter)).toBe(333);
  });
  it("only registered models are served: an unregistered name is refused before any read, hold or send, even if the gateway lists it", async () => {
    const w = await world({ models: [{ name: "mine" }], list: () => info(["other", 1, 1]) });
    const sink = await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("other"));
    expect(sink.status).toBe(400); expect(w.calls).toHaveLength(0);
  });
});

describe("round 2: no call ever waits for the gateway's model list (stale-while-revalidate)", () => {
  it("the first call with no stored list runs at the cautious rate while the read happens in the background; the next call is priced from the list", async () => {
    const w = await world({ models: [{ name: "team-llama" }], list: (path) => path === "/v1/model/info" ? info(["team-llama", 3, 15]) : undefined });
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team-llama"))).status).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(1_500); // cautious: 10 x $100/M + 5 x $100/M
    await vi.waitFor(() => expect(w.reads).toEqual(["/v1/model/info"]));
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => { setImmediate(r); });
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team-llama"))).status).toBe(200);
    expect(await taskSpent(w.g.productMeter)).toBe(1_500 + 105);
    expect(w.reads).toEqual(["/v1/model/info"]);
  });
  it("a read that never answers does not hold a call: the call is served at once at the cautious rate", async () => {
    const w = await world({ models: [{ name: "stuck" }], list: () => new Promise(() => undefined) });
    const started = Date.now();
    const sink = await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("stuck"));
    expect(sink.status, sink.text()).toBe(200); expect(Date.now() - started).toBeLessThan(2_000);
    expect(await taskSpent(w.g.productMeter)).toBe(1_500);
  });
  it("a failing read is remembered: the calls after it are still served and the gateway is not asked again at once", async () => {
    const w = await world({ models: [{ name: "mystery" }], list: () => { throw new Error("down"); } });
    for (let i = 0; i < 3; i++) expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"))).status).toBe(200);
    await vi.waitFor(() => expect(w.reads.length).toBeGreaterThan(0));
    const asked = w.reads.length;
    for (let i = 0; i < 20; i++) await new Promise<void>((r) => { setImmediate(r); });
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("mystery"))).status).toBe(200);
    expect(w.reads.length).toBe(asked);
  });
});

describe("round 3: the pre-review's fixes", () => {
  it("a reported cost is bounded by the call itself: 4 x its hold; above that it counts as the bound and is logged", async () => {
    const w = await world({ models: [TYPED], reply: () => ({ status: 200, body: answer(), reportedCostMicros: () => 900_000_000 }) });
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    // hold = 100 output tokens at $15/M + the prompt, a few thousand micros: the bound is 4 x that, far below the $900 claimed.
    const spent = await taskSpent(w.g.productMeter);
    expect(spent).toBeGreaterThan(105); expect(spent).toBeLessThan(100_000);
    expect(w.g.logs).toContainEqual(expect.objectContaining({ event: "gateway_cost_clamped", reportedMicros: 900_000_000 }));
  });
  it("a call WE cut (the client left) after the gateway reported its cost counts that cost: the larger of it and the estimate of what was used, never less", async () => {
    // One text frame, then the stream stays open; the gateway's cost (read from its last usage chunk) is known when the client leaves.
    const open = (async function* () {
      yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
      await new Promise(() => undefined);
    })();
    // gpt-4o is on the "does not reason" list, so a cut call is priced by the estimate of use (an unlisted model keeps its hold).
    const w = await world({ models: [{ name: "gpt-4o", price: TYPED.price }], reply: () => ({ status: 200, body: open, reportedCostMicros: () => 3_000 }) });
    const controller = new AbortController(); const sink = new MemorySink();
    const bytes = Buffer.from(JSON.stringify(body("gpt-4o", { stream: true })));
    const done = handleGateway(w.g.deps, { method: "POST", url: PRODUCT_ENDPOINT_PATH, headers: { "content-type": "application/json", "x-api-key": mint() }, body: (async function* () { yield bytes; })(), signal: controller.signal }, sink);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 60));
    controller.abort(); await done;
    // The hold of this call is ~1,900 micros; the reported 3,000 (within 4 x the hold) is counted, not the hold.
    expect(await taskSpent(w.g.productMeter)).toBe(3_000);
    expect((await w.receipts())[0]).toMatchObject({ status: "estimated", amountMicros: { value: 3_000 } });
  });
  it("failedWithGatewayCost (the cut-call estimate path): the larger of the estimate and the reported cost while it fits the hold; above the hold the estimate path is given up so the settle keeps max(hold, reported); other routes untouched", () => {
    const gw = { reportedFloor: true } as never; const other = {} as never;
    expect(failedWithGatewayCost(gw, 100, 700, 1_000)).toBe(700); expect(failedWithGatewayCost(gw, 800, 700, 1_000)).toBe(800);
    expect(failedWithGatewayCost(gw, 100, 2_000, 1_000)).toBeUndefined();
    expect(failedWithGatewayCost(gw, 100, undefined, 1_000)).toBe(100); expect(failedWithGatewayCost(gw, undefined, 700, 1_000)).toBeUndefined();
    expect(failedWithGatewayCost(other, 100, 700, 1_000)).toBe(100);
  });
  it("a gateway's own max_output_tokens can only LOWER the limit: a huge one never raises the default ceiling", async () => {
    const w = await world({ models: [{ name: "big" }], list: () => ({ data: [{ model_name: "big", model_info: { input_cost_per_token: usd(1), output_cost_per_token: usd(1), max_output_tokens: 9_000_000_000_000 } }] }) }); await w.warm();
    // a request for more than the default ceiling (32768) is refused, whatever the list says
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("big", { max_tokens: 100_000 }))).status).toBe(400);
    expect(w.calls).toHaveLength(0);
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("big", { max_tokens: 32_768 }))).status).toBe(200);
  });
});

describe("round 4: a reported cost is never lowered by the meter's history estimate", () => {
  const noUsage = (): AsyncIterable<Uint8Array> => (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }] })); })();
  const lastReceipt = async (w: Awaited<ReturnType<typeof world>>) => (await w.receipts()).filter((r) => r.usage.state !== "available").at(-1)!;
  it("20+ earlier calls with usage, then a call with a reported cost and NO usage: it settles at no less than the hold and the reported cost, not at the history estimate", async () => {
    let n = 0;
    const w = await world({ models: [TYPED], reply: () => (n++ < 25 ? { status: 200, body: answer({ prompt_tokens: 10, completion_tokens: 5 }) } : { status: 200, body: noUsage(), reportedCostMicros: () => 1_500 }) });
    for (let i = 0; i < 25; i++) expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"))).status).toBe(200);
    const committedOf = async () => (await w.g.productMeter.read(productScope)).map((r) => r.committed);
    const before = await committedOf();
    expect((await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"))).status).toBe(200);
    const receipt = await lastReceipt(w);
    expect(receipt.amountMicros).toMatchObject({ state: "available" });
    expect((receipt.amountMicros as { value: number }).value).toBeGreaterThanOrEqual(1_500);
    // What the meter holds for that call (every row): at least the reported cost, not the history estimate (about 570).
    expect((await committedOf()).every((c, i) => c - before[i]! >= 1_500)).toBe(true);
  });
  it("a stream cut by the provider after the usage chunk that carries the cost, before [DONE], is the same", async () => {
    let n = 0;
    const broken = (): AsyncIterable<Uint8Array> => (async function* () {
      yield Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
      throw new Error("connection reset");
    })();
    const w = await world({ models: [TYPED], reply: () => (n++ < 25 ? { status: 200, body: answer({ prompt_tokens: 10, completion_tokens: 5 }) } : { status: 200, body: broken(), reportedCostMicros: () => 1_500 }) });
    for (let i = 0; i < 25; i++) await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed"));
    const before = (await w.g.productMeter.read(productScope)).map((r) => r.committed);
    await productCall(w.g.deps, PRODUCT_ENDPOINT_PATH, body("team/typed", { stream: true }));
    const receipt = await lastReceipt(w);
    expect((receipt.amountMicros as { value: number }).value).toBeGreaterThanOrEqual(1_500);
    expect((await w.g.productMeter.read(productScope)).every((r, i) => r.committed - before[i]! >= 1_500)).toBe(true);
  });
});
