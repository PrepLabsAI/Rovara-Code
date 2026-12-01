import { beforeAll, describe, expect, it, vi } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, caps as defaultCaps, claims, mint, now, scope, setup } from "./model-gateway-fixture.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import { translatedAnswer } from "../../packages/model-gateway/src/agent-openai.js";
import { parseChargeReceiptV1 } from "../../packages/model-gateway/src/charge-receipt.js";
import { NotSentError, type ProviderRequest } from "../../packages/model-gateway/src/provider.js";
import { RunPriceSchema } from "../../packages/contracts/src/run-price.js";
import type { RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import { openRouterRows, type ApiModel } from "./model-gateway-openrouter-rows.js";
beforeAll(denyNetwork);

// OPENROUTER-LIVE PR3 (plan 3.3, 3.3a; review P6 to P9): a FREE model and a model whose price is NOT KNOWN have no worst case. They are held at one micro, sent with no (or a zero) price cap, and settle at what
// OpenRouter reports. Nothing reported is recorded as $0 and flagged; it is never the hold, never "was not sent", and never a reason to stop the company's key.
const source = { kind: "company_key" as const, id: "src_router", name: "Company OpenRouter", provider: "openrouter", connectionRevision: "r1" };
const MODELS: Record<string, ApiModel> = {
  unknown: { id: "openrouter/auto", prompt: "-1", completion: "-1" },
  free: { id: "vendor/model:free", prompt: "0", completion: "0" },
  priced: { id: "vendor/model", prompt: "0.000001", completion: "0.000002" },
};
type Kind = keyof typeof MODELS;
async function world(kind: Kind, usage: Record<string, unknown> | undefined, options: { unpriced?: boolean; notSent?: boolean } = {}) {
  const model = MODELS[kind]!.id;
  const rows = await openRouterRows(Object.values(MODELS), { now, unpriced: options.unpriced ?? true });
  const prices = new SnapshotPriceSource({ load: async () => undefined, save: async () => false }, { now: () => now, openRouter: rows }); await prices.reload();
  const keys = { connected: async () => true, keyFor: async () => "fixture-key", resolveForCharge: async () => ({ source, key: async () => "fixture-key" }), identityFor: async () => ({ sourceId: source.id, versionId: source.connectionRevision }) };
  const sources = { sourceFor: async () => "openrouter_key" as const };
  const quote = await answerRateQuote({ prices, keys, sources, now: () => now, region: "us-west-2", switchedOn: new Set(["openrouter"]), offeredProviders: new Set(["openrouter"]), openRouter: rows, verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }) },
    { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${encodeURIComponent(model)}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
  const sent: ProviderRequest[] = [];
  const f = setup({ prices, agentKeys: keys, openRouter: rows, chargeReceipts: { source: (_c, _m, resolved) => resolved } });
  f.deps.agentAi = { sources, switchedOn: new Set(["openrouter"]), openrouter: { transport: async (request) => {
    if (options.notSent) throw new NotSentError();
    sent.push(request);
    return translatedAnswer("openrouter", { model, streaming: false }, 200, (async function* () { yield Buffer.from(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: usage ?? { prompt_tokens: 20, completion_tokens: 5 } })); })(), () => undefined);
  } } };
  const reserve = vi.spyOn(f.meter, "reserve"); const settle = vi.spyOn(f.meter, "settleV2");
  const runPrice = (quote.body as { runPrice?: RunPrice }).runPrice;
  const run = (extra: Record<string, unknown> = {}) => call(f.deps, { model, messages: [{ role: "user", content: "hello" }], max_tokens: 64, stream: false }, mint({ mdl: [model], ...(runPrice === undefined ? {} : { runPrice }), ...extra }));
  return { ...f, model, sent, reserve, settle, quote, runPrice, run };
}
const lastReceipt = (w: Awaited<ReturnType<typeof world>>) => w.settle.mock.calls.at(-1)![0].receipt;
const task = async (w: Awaited<ReturnType<typeof world>>) => (await w.meter.read(scope)).find((r) => r.item === "task")!;

describe("a model whose price is not known (a router)", () => {
  it("is held at one micro, sent with no price cap, and settles at the cost OpenRouter reports, flagged, with no over-reservation line and no stop", async () => {
    const w = await world("unknown", { prompt_tokens: 20, completion_tokens: 5, cost: 0.0004 });
    const result = await w.run();
    expect(result.status, result.text() + JSON.stringify(w.logs)).toBe(200);
    expect(w.reserve.mock.calls[0]![0]).toMatchObject({ estimateMicros: 1, fit: "spend-first" });
    expect(w.sent[0]!.body.toString()).not.toContain("max_price");
    const receipt = lastReceipt(w);
    expect(receipt).toMatchObject({ status: "final", reason: "reported_cost", priceUnknown: true, amountMicros: { state: "available", value: 400 }, billing: "external_provider" });
    expect(parseChargeReceiptV1(receipt)).toBeDefined();
    expect((await task(w)).spentMicros).toBe(400);
    expect(w.logs.map((l) => (l as { event: string }).event)).not.toContain("openrouter_over_reservation");
    expect(w.logs.map((l) => (l as { event: string }).event)).not.toContain("customer_source_over_reservation");
    expect((await w.meter.sourceStop(claims.iss, claims.cid, "openrouter", "agent", claims.pid))?.stopped ?? false).toBe(false);
    // The next call goes through: nothing about an unknown price latches the company.
    { const r = await w.run(); expect(r.status, r.text() + JSON.stringify(w.logs)).toBe(200); }
  });

  it("is not refused as an estimated price (it is an estimate by nature) and its signed run price is the smallest price, with a marker BESIDE it that an older reader ignores", async () => {
    const w = await world("unknown", undefined);
    expect(w.quote.body).toMatchObject({ state: "available", runPriceClass: "unknown" });
    expect(RunPriceSchema.safeParse(w.runPrice).success).toBe(true);
    expect(w.runPrice).not.toHaveProperty("runPriceClass");
    { const r = await w.run(); expect(r.status, r.text() + JSON.stringify(w.logs)).toBe(200); }
  });

  it("nothing reported: recorded as $0 and flagged, the one-micro hold is released, it is neither 'was not sent' nor a derived rate, and nothing stops the key", async () => {
    const w = await world("unknown", { prompt_tokens: 20, completion_tokens: 5 });
    { const r = await w.run(); expect(r.status, r.text() + JSON.stringify(w.logs)).toBe(200); }
    const receipt = lastReceipt(w);
    expect(receipt).toMatchObject({ status: "estimated", reason: "missing_usage", priceUnknown: true, amountMicros: { state: "available", value: 0 } });
    expect(receipt.reason).not.toBe("confirmed_not_sent");
    expect(parseChargeReceiptV1(receipt)).toBeDefined();
    const row = await task(w);
    expect(row).toMatchObject({ spentMicros: 0, reservedMicros: 0, committed: 0, overrun: false });
    expect((await w.meter.sourceStop(claims.iss, claims.cid, "openrouter", "agent", claims.pid))?.stopped ?? false).toBe(false);
  });

  it("a call that was never sent is still 'was not sent' (from the send state, not from the amount)", async () => {
    const w = await world("unknown", undefined, { notSent: true });
    await w.run();
    expect(lastReceipt(w)).toMatchObject({ status: "final", reason: "confirmed_not_sent", amountMicros: { state: "available", value: 0 } });
    expect(lastReceipt(w)).not.toHaveProperty("priceUnknown");
  });

  it("is not offered or admitted while the one constant is off: refused before any hold or send, and no run price is signed", async () => {
    const w = await world("unknown", undefined, { unpriced: false });
    expect(w.quote.body).toMatchObject({ state: "unavailable" });
    const result = await w.run();
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(w.reserve).not.toHaveBeenCalled(); expect(w.sent).toEqual([]);
  });
});

describe("a free model", () => {
  it("is held at one micro with a zero price cap and no privacy setting, and settles at $0 as a FINAL reported cost (not 'was not sent')", async () => {
    const w = await world("free", { prompt_tokens: 20, completion_tokens: 5 });
    { const r = await w.run(); expect(r.status, r.text() + JSON.stringify(w.logs)).toBe(200); }
    expect(w.reserve.mock.calls[0]![0]).toMatchObject({ estimateMicros: 1, fit: "spend-first" });
    const body = JSON.parse(w.sent[0]!.body.toString()) as { provider: Record<string, unknown> };
    expect(body.provider).toMatchObject({ max_price: { prompt: 0, completion: 0, request: 0 } });
    expect(body.provider).not.toHaveProperty("data_collection");
    const receipt = lastReceipt(w);
    expect(receipt).toMatchObject({ status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 0 }, providerCostMicros: { state: "available", value: 0 } });
    expect(receipt).not.toHaveProperty("priceUnknown");
    expect(parseChargeReceiptV1(receipt)).toBeDefined();
    expect(await task(w)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  });

  it("a free call that reports a charge is recorded at it, never forced to $0", async () => {
    const w = await world("free", { prompt_tokens: 20, completion_tokens: 5, cost: 0.000003 });
    { const r = await w.run(); expect(r.status, r.text() + JSON.stringify(w.logs)).toBe(200); }
    expect(lastReceipt(w)).toMatchObject({ status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 3 } });
    expect((await task(w)).spentMicros).toBe(3);
  });
});

describe("a free call that reports a charge is never a silent stop (review F5)", () => {
  it("its bill is above its one-micro hold: the company's OpenRouter stop latches AND both over-reservation lines are logged, so the stop is visible and alarmed", async () => {
    const w = await world("free", { prompt_tokens: 20, completion_tokens: 5, cost: 0.000003 });
    expect((await w.run()).status).toBe(200);
    const events = w.logs.map((l) => (l as { event: string }).event);
    expect(events).toContain("customer_source_over_reservation");
    expect(events).toContain("openrouter_over_reservation");
    expect(await w.meter.sourceStop(claims.iss, claims.cid, "openrouter", "agent", claims.pid)).toMatchObject({ stopped: true });
  });
});

describe("a listed price keeps its worst-case hold even when the unknown and free classes are on", () => {
  it("is held at its dearest price and sent with that price cap and the privacy setting", async () => {
    const w = await world("priced", { prompt_tokens: 20, completion_tokens: 5, cost: 0.000030 });
    { const r = await w.run(); expect(r.status, r.text() + JSON.stringify(w.logs)).toBe(200); }
    expect(w.reserve.mock.calls[0]![0].estimateMicros).toBeGreaterThan(100);
    expect(JSON.parse(w.sent[0]!.body.toString())).toMatchObject({ provider: { data_collection: "deny", max_price: { prompt: 1, completion: 2 } } });
    expect(lastReceipt(w)).not.toHaveProperty("priceUnknown");
  });
  it("names the hold does not cover (:online, :batch) and a model not on the list are refused before any hold", async () => {
    const w = await world("priced", undefined);
    for (const id of ["vendor/model:online", "vendor/model:batch", "vendor/not-listed"]) {
      const result = await call(w.deps, { model: id, messages: [{ role: "user", content: "hello" }], max_tokens: 64, stream: false }, mint({ mdl: [id], ...(w.runPrice === undefined ? {} : { runPrice: w.runPrice }) }));
      expect(result.status, id).toBeGreaterThanOrEqual(400);
    }
    expect(w.reserve).not.toHaveBeenCalled(); expect(w.sent).toEqual([]);
  });
});

void defaultCaps;
