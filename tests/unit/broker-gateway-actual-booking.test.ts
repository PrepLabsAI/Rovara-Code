// Money: the broker books the gateway's actual cost for a call (one source of price truth), prices every model the gateway offers, and a spending-limit stop says so.
// Fakes only: no gateway, no AWS. The beta case: four Ergo calls cost $0.0754 at the gateway; the broker's table had no Ergo row and booked the Opus-rate fallback ($1.195).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { companyScoped, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createHostedLedger, createHostedMetering, hostedSecurityModules } from "../../packages/broker/src/core-host/hosted-modules.js";
import { buildCoreRegistry, coreAdapter } from "../../packages/broker/src/core-host/registry.js";
import { createUsageBooking } from "../../packages/broker/src/core-host/usage-booking.js";
import { gatewayRunActualsFrom, readRunCharges, usageModelKey, type GatewayRunChargesReader } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { taskPointerKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { costPartition, companyDayKey } from "../../packages/broker/src/core/cost/ledger.js";
import { createModelPrices, costMicrosOf } from "../../packages/broker/src/core/cost/price-table.js";
import { readTaskMoney } from "../../packages/broker/src/core/cost/task-money.js";
import { GATEWAY_OFFERED_EXTRA_PRICES, listPricesPerMillion } from "../../packages/model-runtime/src/catalog.js";
import { runEndedReason } from "../../packages/broker/src/core/build-step/results.js";
import { stepEndedWords } from "../../packages/contracts/src/failure-words.js";
import { stopWords } from "../../packages/contracts/src/budget-stop.js";
import { parseRovaraAiModels, ROVARA_AI_US_CONVERSE_MODELS, ROVARA_AI_US_MODELS } from "../../packages/model-gateway/src/agent-ai.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { PriceRefresher } from "../../packages/model-gateway/src/price-refresh.js";
import { InMemoryPriceSnapshotStore } from "../../packages/model-gateway/src/price-snapshot.js";
import { fetchAWS, fetchLiteLLM } from "../../packages/model-gateway/src/price-sources.js";
import { resolvePrice } from "../../packages/model-gateway/src/price.js";
import { accountGuard, applyCorrection, main as correctionMain, parseArguments, planCorrections } from "../../scripts/correct-unknown-source-bookings.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const NOW = new Date("2026-12-05T15:00:00.000Z");
const ERGO = "us.amazon.ergo-1.0";
const GLM = "zai.glm-5";
const tokens = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };
const usageEvent = (provider: string, modelId: string, input: number, output: number, extra: Record<string, unknown> = {}) => ({
  type: "usage", timestamp: NOW.toISOString(),
  payload: { schemaVersion: 1, outcome: "SUCCEEDED", provider, modelId, cacheRetention: "short", tokens: { input, output, cacheRead: 0, cacheWrite: 0, total: input + output }, cacheReadRatio: 0, costUsd: null, final: true, ...extra },
});
const warnings: Array<Record<string, unknown>> = [];
const meterOver = (prices = createModelPrices({ providers: () => [], catalog: listPricesPerMillion })) => createHostedMetering(prices, { log: (entry) => warnings.push(entry) });

describe("a booking with the gateway's actual cost uses it", () => {
  it("the meter books the gateway's figure as it is, never its own table or the fallback", async () => {
    const meter = meterOver();
    const result = await meter.record({ companyId: COMPANY, entryId: "e1", at: NOW.toISOString(), usage: { provider: "amazon-bedrock", modelId: ERGO, tokens }, gatewayActualCost: { micros: 75_400, currency: "USD" } } as never);
    expect(result).toEqual({ cost: { micros: 75_400, currency: "USD" }, source: "provider-reported" });
  });
  it("RUN-TRUEUP: the session books its own figure; once the run has ended, the run's true-up brings the model to the gateway's figure, and a retry books nothing more", async () => {
    const store = new MemoryDocumentStore();
    const operation = { id: randomUUID(), workspaceId: randomUUID(), companyId: COMPANY, createdAt: "2026-12-05T14:00:00.000Z" };
    const taskId = randomUUID();
    await store.put({ item: { ...taskPointerKey(COMPANY, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
    const reader: GatewayRunChargesReader = async () => ({ complete: true, actualMicros: 75_400, final: true, calls: 4, indexedSinceMs: Date.parse("2026-12-01T00:00:00.000Z"), byModel: new Map([[usageModelKey(ERGO), { micros: 75_400, final: true }]]) });
    // Even with NO catalog row (the pre-fix broker), the gateway's figure is what the run ends at: the session's cautious figure is lowered by the true-up.
    const none = createModelPrices({ providers: () => [] });
    const booking = createUsageBooking({ store, metering: meterOver(none), now: () => NOW, gatewayActuals: gatewayRunActualsFrom(reader) });
    await booking.bookOperationEvents(operation, [usageEvent("amazon-bedrock", ERGO, 400_000, 20_000)]);
    const ledger = createHostedLedger({ store, metering: meterOver(none), now: () => NOW });
    expect((await ledger.taskCost(COMPANY, taskId)).micros).toBeGreaterThan(75_400);
    expect(await booking.trueUpRun(operation)).toEqual({ trued: [usageModelKey(ERGO)] });
    expect((await ledger.taskCost(COMPANY, taskId)).micros).toBe(75_400);
    expect(await store.get(companyDayKey(COMPANY, "2026-12-05"))).toMatchObject({ usdMicros: 75_400 });
    // The same report told again, and the true-up asked again, count once.
    await booking.bookOperationEvents(operation, [usageEvent("amazon-bedrock", ERGO, 400_000, 20_000)]);
    expect(await booking.trueUpRun(operation)).toEqual({ trued: [] });
    expect((await ledger.taskCost(COMPANY, taskId)).micros).toBe(75_400);
    warnings.length = 0;
  });
  it("a session's checkpoints and its final report book their own figures; the run's true-up adds what the gateway's figure still lacks", async () => {
    const store = new MemoryDocumentStore();
    const operation = { id: randomUUID(), workspaceId: randomUUID(), companyId: COMPANY, createdAt: "2026-12-05T14:00:00.000Z" };
    const taskId = randomUUID();
    await store.put({ item: { ...taskPointerKey(COMPANY, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
    const gateway = (micros: number): GatewayRunChargesReader => async () => ({ complete: true, actualMicros: micros, final: true, calls: 2, indexedSinceMs: 0, byModel: new Map([[usageModelKey(ERGO), { micros, final: true }]]) });
    const ledger = createHostedLedger({ store, metering: meterOver(), now: () => NOW });
    const checkpoint = usageEvent("amazon-bedrock", ERGO, 400_000, 0, { checkpoint: true, final: false });
    const booking = createUsageBooking({ store, metering: meterOver(), now: () => NOW, gatewayActuals: gatewayRunActualsFrom(gateway(500_000)) });
    await booking.bookOperationEvents(operation, [checkpoint]);
    expect((await ledger.taskCost(COMPANY, taskId)).micros).toBe(440_000);
    await booking.bookOperationEvents(operation, [usageEvent("amazon-bedrock", ERGO, 10_000, 0)]);
    expect((await ledger.taskCost(COMPANY, taskId)).micros).toBe(451_000);
    await booking.trueUpRun(operation);
    expect((await ledger.taskCost(COMPANY, taskId)).micros).toBe(500_000);
  });
  // Shared setup for the convergence cases below: one run, the gateway's figure per model, a ledger over a memory store.
  async function convergence() {
    const store = new MemoryDocumentStore();
    const operation = { id: randomUUID(), workspaceId: randomUUID(), companyId: COMPANY, createdAt: "2026-12-05T14:00:00.000Z" };
    const taskId = randomUUID();
    await store.put({ item: { ...taskPointerKey(COMPANY, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
    const gateway = (figures: Array<[string, number]>): GatewayRunChargesReader => async () => ({ complete: true, actualMicros: figures.reduce((sum, [, micros]) => sum + micros, 0), final: true, calls: 2, indexedSinceMs: 0, byModel: new Map(figures.map(([id, micros]) => [usageModelKey(id), { micros, final: true }])) });
    const bookingOver = (figures: Array<[string, number]>, prices = createModelPrices({ providers: () => [], catalog: listPricesPerMillion })) => createUsageBooking({ store, metering: meterOver(prices), now: () => NOW, gatewayActuals: gatewayRunActualsFrom(gateway(figures)) });
    const book = (figures: Array<[string, number]>, events: ReturnType<typeof usageEvent>[], prices?: ReturnType<typeof createModelPrices>) => bookingOver(figures, prices).bookOperationEvents(operation, events);
    const end = (figures: Array<[string, number]>) => bookingOver(figures).trueUpRun(operation);
    const spent = async () => (await createHostedLedger({ store, metering: meterOver(), now: () => NOW }).taskCost(COMPANY, taskId)).micros;
    return { book, end, spent, store };
  }
  const NO_ERGO_ROW = createModelPrices({ providers: () => [], catalog: (model) => (model.modelId === ERGO ? undefined : listPricesPerMillion(model)) });

  it("sessions booked HIGHER than the gateway's figure (the cautious fallback): the run's true-up lowers the model to the gateway's figure, never below zero, and a retried true-up changes nothing", async () => {
    const w = await convergence();
    await w.book([], [usageEvent("amazon-bedrock", ERGO, 400_000, 0, { checkpoint: true, final: false })], NO_ERGO_ROW);
    await w.book([], [usageEvent("amazon-bedrock", ERGO, 10_000, 0)], NO_ERGO_ROW);
    expect(await w.spent()).toBeGreaterThan(75_400);
    await w.end([[ERGO, 75_400]]);
    expect(await w.spent()).toBe(75_400);
    await w.end([[ERGO, 75_400]]);
    await w.end([[ERGO, 1]]);
    expect(await w.spent()).toBe(75_400);
    warnings.length = 0;
  });
  it("a retried final report is booked once, and a report of a trued-up model that arrives late is acknowledged, not booked (the figure held its calls)", async () => {
    const w = await convergence();
    await w.book([], [usageEvent("amazon-bedrock", ERGO, 400_000, 0, { checkpoint: true, final: false })]);
    const final = usageEvent("amazon-bedrock", ERGO, 10_000, 0);
    await w.book([[ERGO, 500_000]], [final]);
    await w.book([[ERGO, 500_000]], [final, final]);
    await w.end([[ERGO, 500_000]]);
    expect(await w.spent()).toBe(500_000);
    expect(await w.book([[ERGO, 500_000]], [usageEvent("amazon-bedrock", ERGO, 20_000, 0)])).toEqual({ booked: 0, unreadable: 0 });
    expect(await w.spent()).toBe(500_000);
  });
  it("two models in one run: each model is trued up to that model's figure, from that model's own sessions only", async () => {
    const w = await convergence();
    await w.book([], [usageEvent("amazon-bedrock", ERGO, 400_000, 0, { checkpoint: true, final: false }), usageEvent("amazon-bedrock", GLM, 100_000, 0, { checkpoint: true, final: false })]);
    const glmCheckpoint = costMicrosOf(createModelPrices({ providers: () => [], catalog: listPricesPerMillion }).find({ provider: "amazon-bedrock", modelId: GLM })!.price, { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 });
    const figures: Array<[string, number]> = [[ERGO, 500_000], [GLM, glmCheckpoint + 7_000]];
    await w.book(figures, [usageEvent("amazon-bedrock", ERGO, 1, 0), usageEvent("amazon-bedrock", GLM, 1, 0)]);
    expect((await w.end(figures)).trued.sort()).toEqual([usageModelKey(ERGO), usageModelKey(GLM)].sort());
    expect(await w.spent()).toBe(500_000 + glmCheckpoint + 7_000);
  });
  it("a gateway record that is not complete, started before its index or holds an estimate gives no figure", async () => {
    const base = { actualMicros: 5, final: true, calls: 1, indexedSinceMs: Date.parse("2026-12-01T00:00:00.000Z"), byModel: new Map([[usageModelKey(ERGO), { micros: 5, final: true }]]) };
    const run = { id: "op", companyId: COMPANY, taskId: "t", createdAt: "2026-12-05T14:00:00.000Z" };
    expect((await gatewayRunActualsFrom(async () => ({ ...base, complete: true }))(run))?.get(usageModelKey(ERGO))).toBe(5);
    expect(await gatewayRunActualsFrom(async () => ({ ...base, complete: false }))(run)).toBeUndefined();
    expect(await gatewayRunActualsFrom(async () => ({ ...base, complete: true }))({ ...run, createdAt: "2026-11-01T00:00:00.000Z" })).toBeUndefined();
    expect(await gatewayRunActualsFrom(async () => ({ ...base, complete: true }))({ ...run, createdAt: undefined })).toBeUndefined();
    expect(await gatewayRunActualsFrom(async () => "not_served")(run)).toBeUndefined();
    expect((await gatewayRunActualsFrom(async () => ({ ...base, complete: true, byModel: new Map([[usageModelKey(ERGO), { micros: 5, final: false }]]) }))(run))?.size).toBe(0);
  });
});

describe("no actual cost: the cautious fallback stays, and says so", () => {
  it("an unknown-price model with no actual still books the fallback (source unknown) and logs a warning", async () => {
    warnings.length = 0;
    const result = await meterOver(createModelPrices({ providers: () => [] })).record({ companyId: COMPANY, entryId: "e2", at: NOW.toISOString(), usage: { provider: "amazon-bedrock", modelId: "never-heard-of", tokens } });
    expect(result).toMatchObject({ source: "unknown", cost: { micros: 15_000_000 + 75_000_000 + 1_500_000 + 18_750_000, currency: "USD" } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ event: "broker.usage_priced_at_fallback", modelId: "never-heard-of", entryId: "e2" });
  });
});

describe("the fallback warning goes to the caller's own sink, never a console call", () => {
  it("the hosted modules hand their meter the root's log: one line, owned by the company; no sink, no line and no console", async () => {
    const usage = { companyId: COMPANY, entryId: "e3", at: NOW.toISOString(), usage: { provider: "amazon-bedrock", modelId: "never-heard-of", tokens } };
    const lines: Array<Record<string, unknown>> = [];
    const meter = async (log?: (entry: Record<string, unknown>) => void) => {
      const modules = hostedSecurityModules({ env: {}, identity: { membershipOf: async () => undefined, displayNameOf: async () => undefined }, ...(log === undefined ? {} : { log }) });
      const registry = await buildCoreRegistry({ modules: [coreAdapter({ point: "storage", name: "memory", owner: "test", create: () => new MemoryDocumentStore() }), ...modules], context: { now: () => NOW, env: {}, clients: {}, log: () => undefined }, areas: [] });
      return registry.require("metering");
    };
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(await (await meter((entry) => lines.push(entry))).record(usage)).toMatchObject({ source: "unknown" });
      expect(lines).toEqual([expect.objectContaining({ companyId: COMPANY, level: "warn", component: "broker", event: "broker.usage_priced_at_fallback", modelId: "never-heard-of" })]);
      expect(await (await meter()).record(usage)).toMatchObject({ source: "unknown" });
      expect(consoleLog).not.toHaveBeenCalled();
    } finally { consoleLog.mockRestore(); }
  });
});

describe("every offered model is priced in the broker, equal to the gateway's price", () => {
  const ALL = `${ROVARA_AI_US_MODELS},${ROVARA_AI_US_CONVERSE_MODELS}`;
  const offered = [...new Set(parseRovaraAiModels(ALL, "us-east-1").values())];
  const prices = createModelPrices({ providers: () => [], catalog: listPricesPerMillion });
  const micros = (usd: number) => Math.round(usd * 1_000_000);

  it("the offered list is not empty and every id has a broker price (a model without one would be booked at the Opus-rate fallback)", () => {
    expect(offered.length).toBeGreaterThan(5);
    const missing = offered.filter((id) => prices.find({ provider: "amazon-bedrock", modelId: id }) === undefined);
    expect(missing).toEqual([]);
  });
  it("the extra rows (models Pi's catalog lacks) equal the gateway's price for the same id, read from the same AWS rates the gateway prices Ergo at", async () => {
    const store = new InMemoryPriceSnapshotStore();
    const gateway = new SnapshotPriceSource(store, { now: () => Date.UTC(2026, 11, 5), overrides: [] });
    const transport = (body: unknown) => ({ get: async () => ({ status: 200, body: Buffer.from(JSON.stringify(body)) }) });
    const litellm = { [ERGO]: { litellm_provider: "bedrock_converse", mode: "chat", cache_creation_input_token_cost: 1.375e-6, cache_read_input_token_cost: 3.3e-8, input_cost_per_token: 1.1e-6, output_cost_per_token: 3.3e-6, max_input_tokens: 868928, max_output_tokens: 131072 },
      // OpenAI's GPT-6 models, US profile (AWS Marketplace offers, 2026-12-07): the broker's extra rows must equal the gateway's price from an exact row.
      "us.openai.gpt-6.1-terra": { litellm_provider: "bedrock_converse", mode: "chat", cache_creation_input_token_cost: 1.375e-6, cache_read_input_token_cost: 5.5e-8, input_cost_per_token: 1.1e-6, output_cost_per_token: 5.5e-6, max_input_tokens: 400000, max_output_tokens: 128000 },
      "us.openai.gpt-6.2-sol": { litellm_provider: "bedrock_converse", mode: "chat", cache_creation_input_token_cost: 2.75e-6, cache_read_input_token_cost: 1.1e-7, input_cost_per_token: 2.2e-6, output_cost_per_token: 1.1e-5, max_input_tokens: 400000, max_output_tokens: 128000 },
      "us.openai.gpt-6-luna": { litellm_provider: "bedrock_converse", mode: "chat", cache_creation_input_token_cost: 1.375e-7, cache_read_input_token_cost: 1.1e-8, input_cost_per_token: 1.1e-7, output_cost_per_token: 5.5e-7, max_input_tokens: 400000, max_output_tokens: 128000 } };
    const aws = { products: { S1: { attributes: { model: "Claude Haiku 5.5", usagetype: "USW2-MP:USW2_input_tokens_standard-Units" } }, S2: { attributes: { model: "Claude Haiku 5.5", usagetype: "USW2-MP:USW2_output_tokens_standard-Units" } } },
      terms: { OnDemand: { S1: { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: "0.11" } } } } }, S2: { T: { priceDimensions: { D: { unit: "1M tokens", pricePerUnit: { USD: "0.55" } } } } } } } };
    const run = await new PriceRefresher({ store, prices: gateway, litellm: (previous) => fetchLiteLLM(transport(litellm), { previous, now: Date.UTC(2026, 11, 5), minModels: 1 }), aws: (previous) => fetchAWS(transport(aws), { previous, now: Date.UTC(2026, 11, 5), minModels: 1, regions: ["us-west-2"] }) }).run(Date.UTC(2026, 11, 5));
    expect(run.ok).toBe(true);
    expect(Object.keys(GATEWAY_OFFERED_EXTRA_PRICES)).toContain(ERGO);
    for (const id of Object.keys(GATEWAY_OFFERED_EXTRA_PRICES)) {
      const theirs = await resolvePrice(gateway, "bedrock", id);
      const ours = prices.find({ provider: "amazon-bedrock", modelId: id })!.price;
      expect(theirs.estimated, id).toBe(false);
      expect([ours.inputMicrosPerMillionTokens, ours.outputMicrosPerMillionTokens, ours.cacheReadMicrosPerMillionTokens, ours.cacheWriteMicrosPerMillionTokens], id)
        .toEqual([theirs.inputMicrosPerMTok, theirs.outputMicrosPerMTok, theirs.cacheReadMicrosPerMTok, theirs.cacheWrite5mMicrosPerMTok]);
    }
    expect(prices.find({ provider: "amazon-bedrock", modelId: ERGO })?.price).toEqual({ inputMicrosPerMillionTokens: micros(1.1), outputMicrosPerMillionTokens: micros(3.3), cacheReadMicrosPerMillionTokens: micros(0.033), cacheWriteMicrosPerMillionTokens: micros(1.375) });
  });
  it("only the exact US profile id is priced from the extra rows (the Global profile is cheaper, so it is never taken at the US figure)", () => {
    expect(listPricesPerMillion({ provider: "amazon-bedrock", modelId: "global.amazon.ergo-1.0" })).toBeUndefined();
    expect(listPricesPerMillion({ provider: "anthropic", modelId: ERGO })).toBeUndefined();
  });
});

describe("the task header equals the ledger sum for a mixed GLM + Ergo task", () => {
  it("Ergo is booked at the gateway's figure and GLM at its table row; the header (task money) is their sum, not the Opus-rate fallback", async () => {
    const store = new MemoryDocumentStore();
    const taskId = randomUUID();
    const workspaceId = randomUUID();
    const glmRun = { id: randomUUID(), workspaceId, companyId: COMPANY, createdAt: "2026-12-05T14:00:00.000Z" };
    const ergoRun = { ...glmRun, id: randomUUID() };
    await store.put({ item: { ...taskPointerKey(COMPANY, workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
    await store.put({ item: { ...workspaceKey(COMPANY, workspaceId), companyId: COMPANY, activeOperationId: null } });
    const actuals = (byModel: Array<[string, number]>): GatewayRunChargesReader => async () => ({ complete: true, actualMicros: byModel.reduce((sum, [, micros]) => sum + micros, 0), final: true, calls: 1, indexedSinceMs: 0, byModel: new Map(byModel.map(([id, micros]) => [usageModelKey(id), { micros, final: true }])) });
    const prices = createModelPrices({ providers: () => [], catalog: listPricesPerMillion });
    const glmPrice = prices.find({ provider: "amazon-bedrock", modelId: GLM })!.price;
    const glmTokens = { input: 300_000, output: 40_000, cacheRead: 0, cacheWrite: 0 };
    const glmMicros = costMicrosOf(glmPrice, glmTokens);
    const noErgoRow = createModelPrices({ providers: () => [], catalog: (model) => (model.modelId === ERGO ? undefined : listPricesPerMillion(model)) });
    const book = async (run: typeof glmRun, byModel: Array<[string, number]>, events: ReturnType<typeof usageEvent>[]) => {
      const booking = createUsageBooking({ store, metering: meterOver(noErgoRow), now: () => NOW, gatewayActuals: gatewayRunActualsFrom(actuals(byModel)) });
      await booking.bookOperationEvents(run, events);
      await booking.trueUpRun(run);
    };
    await book(glmRun, [], [usageEvent("amazon-bedrock", GLM, glmTokens.input, glmTokens.output)]);
    await book(ergoRun, [[ERGO, 75_400]], [usageEvent("amazon-bedrock", ERGO, 400_000, 20_000)]);
    const ledger = await createHostedLedger({ store, metering: meterOver(noErgoRow), now: () => NOW }).taskCost(COMPANY, taskId);
    expect(ledger.micros).toBe(glmMicros + 75_400);
    const header = await readTaskMoney({ store, companyId: COMPANY, task: { taskId, companyId: COMPANY, workspaceId, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), closedAt: NOW.toISOString() } });
    expect(header.spentMicros).toEqual({ state: "available", value: glmMicros + 75_400 });
    expect((await store.get({ pk: costPartition(COMPANY, taskId), sk: "TOTAL" }))?.["micros"]).toBe(glmMicros + 75_400);
  });
});

describe("a run a spending limit stopped says so, not that the build step failed", () => {
  it("the build step's words are the stop's own (limit, and raise it then Continue); no stop keeps the plain failure; a person's cancel is unchanged", () => {
    const stop = { limit: "task" as const, spentMicros: 1_780_000, limitMicros: 1_260_000 };
    expect(runEndedReason("IMPLEMENT", "FAILED", undefined, stop)).toBe(stopWords(stop));
    // A limit a card can raise says so and names the card; the install's own task maximum, which nobody can raise, says to close the task.
    expect(runEndedReason("IMPLEMENT", "FAILED", undefined, { ...stop, limit: "keep_going" })).toMatch(/^Stopped: this task reached its spending limit \(about \$1\.78 spent of \$1\.26\)\..*Open the decision "Keep going\?" to add more, or close the task\.$/u);
    expect(runEndedReason("IMPLEMENT", "FAILED", undefined, stop)).toMatch(/^Stopped: this task reached its own spending limit \(about \$1\.78 spent of \$1\.26\)\. Close it, or start a new task\.$/u);
    expect(runEndedReason("REVIEW", "FAILED", undefined, { limit: "other" })).toMatch(/^Stopped: the AI budget for this task ran out\. Raise the budget and choose Continue/u);
    expect(runEndedReason("IMPLEMENT", "FAILED")).toBe("The build step failed.");
    expect(runEndedReason("IMPLEMENT", "CANCELLED", undefined, stop)).toBe("The build step was cancelled.");
    expect(stepEndedWords("implementation", "failed", "Stopped: x")).toBe("Stopped: x");
  });
});

describe("the one-off correction of bookings made at the fallback", () => {
  const ids = { companyId: COMPANY, taskId: "task-1", operationId: "op-1" };
  const available = (value: number) => ({ state: "available" as const, value });
  const receipt = (callId: string, micros: number) => chargeReceipt({ ...ids, callId, model: { provider: "bedrock", modelId: ERGO }, amountMicros: available(micros), status: "final", reason: "rated_usage", usageComplete: true,
    usage: { state: "available", value: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWriteUnknown: 0 } }, price: { state: "available", value: { authority: "gateway", version: "v", hash: "h", fetchedAt: "2026-12-05T10:00:00.000Z" } } });
  const body = (receipts: unknown[], over: Record<string, unknown> = {}) => ({ version: 1, operationId: ids.operationId, seen: true, complete: true, indexedSince: "2026-12-01T00:00:00.000Z", receipts, ...over });
  const charges = { [ids.operationId]: body([receipt("c1", 30_000), receipt("c2", 45_400)]) };
  const priced = (_provider: string, modelId: string) => listPricesPerMillion({ provider: "amazon-bedrock", modelId }) !== undefined;
  const entryId = `usage:${ids.operationId}:abc`;
  const row = (over: Record<string, unknown> = {}) => ({ entryId, modelId: ERGO, provider: "amazon-bedrock", source: "unknown", micros: 1_195_000, currency: "USD", at: "2026-12-05T14:30:00.000Z", ...over });

  it("reads the per-model sum of the gateway's receipts", () => {
    expect(readRunCharges(charges[ids.operationId], ids)?.byModel).toEqual(new Map([[usageModelKey(ERGO), { micros: 75_400, final: true }]]));
  });
  it("plans the entry down to the gateway's figure, and leaves everything it cannot be sure of", () => {
    expect(planCorrections({ ...ids, rows: [row()], charges, priced })).toEqual({ corrections: [{ entryId, operationId: "op-1", modelId: ERGO, fromMicros: 1_195_000, toMicros: 75_400, day: "2026-12-05" }], skipped: [] });
    const skipReason = (over: { rows?: unknown[]; charges?: Record<string, unknown>; priced?: typeof priced }) => planCorrections({ ...ids, rows: (over.rows ?? [row()]) as never, charges: over.charges ?? charges, priced: over.priced ?? priced }).skipped[0]?.reason;
    expect(skipReason({ priced: () => false })).toMatch(/no price yet/u);
    expect(skipReason({ charges: {} })).toMatch(/missing, unreadable or not complete/u);
    expect(skipReason({ charges: { [ids.operationId]: body([receipt("c1", 30_000)], { complete: false }) } })).toMatch(/not complete/u);
    expect(skipReason({ rows: [row({ source: "price-table" })] })).toBeUndefined();
    expect(skipReason({ rows: [row({ micros: 40_000 }), row({ entryId: `usage-checkpoint:${ids.operationId}:def`, micros: 35_400 })] })).toMatch(/already at or under/u);
    expect(skipReason({ rows: [row({ micros: 75_400 })] })).toMatch(/already at or under/u);
    expect(skipReason({ rows: [row({ modelId: "never-heard-of" })] })).toMatch(/no price yet|no final figure/u);
  });
  it("several unknown entries of one run and model (checkpoints and a final): together they come down to the gateway's figure, split by what each held, on the day each was booked", () => {
    const second = `usage-checkpoint:${ids.operationId}:def`;
    // Booked 2026-12-06 (its expiry is 400 days after the booking), though the worker's report names 2026-12-05.
    const bookedAt = Date.parse("2026-12-06T00:10:00.000Z") / 1000;
    const rows = [row({ micros: 900_000 }), row({ entryId: second, micros: 295_000, indexExpiresAt: bookedAt + 400 * 86_400 }), row({ entryId: `usage:${ids.operationId}:priced`, source: "price-table", micros: 5_400 })];
    const plan = planCorrections({ ...ids, rows, charges, priced });
    expect(plan.skipped).toEqual([]);
    expect(plan.corrections).toEqual([
      { entryId, operationId: "op-1", modelId: ERGO, fromMicros: 900_000, toMicros: Math.floor((70_000 * 900_000) / 1_195_000), day: "2026-12-05" },
      { entryId: second, operationId: "op-1", modelId: ERGO, fromMicros: 295_000, toMicros: 70_000 - Math.floor((70_000 * 900_000) / 1_195_000), day: "2026-12-06" },
    ]);
    expect(plan.corrections.reduce((sum, correction) => sum + correction.toMicros, 0) + 5_400).toBe(75_400);
  });
  it("applies a group as one transaction, the total and each booking day by its own difference; a repeat or a changed entry changes nothing; nothing is deleted", async () => {
    const store = new MemoryDocumentStore();
    const pk = costPartition(COMPANY, ids.taskId);
    const second = `usage-checkpoint:${ids.operationId}:def`;
    for (const [id, micros] of [[entryId, 900_000], [second, 295_000]] as const) {
      await store.put({ item: { pk, sk: `ENTRY#${id}`, entryId: id, source: "unknown", micros, currency: "USD", modelId: ERGO, provider: "amazon-bedrock", at: "2026-12-05T14:30:00.000Z" } });
      await store.put({ item: { pk: companyScoped(COMPANY, "COST_ENTRY"), sk: id, entityType: "COST_ENTRY_ONCE", source: "unknown", micros, currency: "USD" } });
    }
    await store.put({ item: { pk, sk: "TOTAL", micros: 1_195_000, revision: 3 } });
    await store.put({ item: { ...companyDayKey(COMPANY, "2026-12-05"), usdMicros: 900_000, loadMicros: 900_000 } });
    await store.put({ item: { ...companyDayKey(COMPANY, "2026-12-06"), usdMicros: 295_000, loadMicros: 295_000 } });
    const group = [
      { entryId, operationId: "op-1", modelId: ERGO, fromMicros: 900_000, toMicros: 56_789, day: "2026-12-05" },
      { entryId: second, operationId: "op-1", modelId: ERGO, fromMicros: 295_000, toMicros: 18_611, day: "2026-12-06" },
    ];
    // An entry that moved since it was read: the whole group is refused, nothing written.
    expect(await applyCorrection(store, COMPANY, ids.taskId, [{ ...group[0]!, fromMicros: 1 }, group[1]!], () => NOW)).toBe(false);
    expect(await store.get({ pk, sk: "TOTAL" })).toMatchObject({ micros: 1_195_000, revision: 3 });
    expect(await applyCorrection(store, COMPANY, ids.taskId, group, () => NOW)).toBe(true);
    expect(await store.get({ pk, sk: "TOTAL" })).toMatchObject({ micros: 75_400, revision: 4 });
    expect(await store.get(companyDayKey(COMPANY, "2026-12-05"))).toMatchObject({ usdMicros: 56_789, loadMicros: 900_000 });
    expect(await store.get(companyDayKey(COMPANY, "2026-12-06"))).toMatchObject({ usdMicros: 18_611, loadMicros: 295_000 });
    expect(await store.get({ pk: companyScoped(COMPANY, "COST_ENTRY"), sk: second })).toMatchObject({ micros: 18_611, source: "provider-reported" });
    expect(await applyCorrection(store, COMPANY, ids.taskId, group, () => NOW)).toBe(false);
    expect(await store.get({ pk, sk: "TOTAL" })).toMatchObject({ micros: 75_400, revision: 4 });
    expect(await store.get({ pk, sk: `ENTRY#${second}` })).toMatchObject({ micros: 18_611, correctedFromMicros: 295_000 });
    // A re-plan over the corrected rows finds nothing to do.
    const rows = await Promise.all([entryId, second].map(async (id) => (await store.get({ pk, sk: `ENTRY#${id}` }))!));
    expect(planCorrections({ ...ids, rows: rows as never, charges, priced }).corrections).toEqual([]);
  });
  it("the script never deletes", () => {
    const source = readFileSync(new URL("../../scripts/correct-unknown-source-bookings.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/kind: "delete"|\.delete\(|DeleteItem|DeleteCommand/u);
  });
  it("is a dry run unless --apply is given", () => {
    expect(parseArguments(["--table", "t", "--company", COMPANY, "--task", "x", "--gateway-charges", "f.json", "--expect-account", "123456789012"])).toMatchObject({ apply: false });
    expect(parseArguments(["--table", "t", "--company", COMPANY, "--task", "x", "--gateway-charges", "f.json", "--expect-account", "123456789012", "--apply"])).toMatchObject({ apply: true });
    // The account to expect is always required, and must be an account id.
    expect(typeof parseArguments(["--table", "t", "--company", COMPANY, "--task", "x", "--gateway-charges", "f.json"])).toBe("string");
    expect(typeof parseArguments(["--table", "t", "--company", COMPANY, "--task", "x", "--gateway-charges", "f.json", "--expect-account", "prod"])).toBe("string");
    expect(typeof parseArguments(["--table", "t"])).toBe("string");
  });
  it("stops before any read or write when the profile's account is not the expected one, or cannot be read", async () => {
    expect(await accountGuard("123456789012", async () => "123456789012")).toBeUndefined();
    expect(await accountGuard("123456789012", async () => "999999999999")).toMatch(/999999999999, not the expected 123456789012: nothing was read or written/u);
    expect(await accountGuard("123456789012", async () => undefined)).toMatch(/could not read the AWS account/u);
    expect(await accountGuard("123456789012", async () => { throw new Error("denied"); })).toMatch(/could not read the AWS account/u);
    const args = ["--table", "t", "--company", COMPANY, "--task", "x", "--gateway-charges", "/nonexistent/f.json", "--expect-account", "123456789012", "--apply"];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A wrong account ends with exit 2 at the guard, before the charges file is even opened (it does not exist here).
    expect(await correctionMain(args, async () => "999999999999")).toBe(2);
    error.mockRestore();
  });
  it("applies once: the task total and the day move by the difference, a second run changes nothing", async () => {
    const store = new MemoryDocumentStore();
    const pk = costPartition(COMPANY, ids.taskId);
    await store.put({ item: { pk, sk: `ENTRY#${entryId}`, entryId, source: "unknown", micros: 1_195_000, currency: "USD", modelId: ERGO, provider: "amazon-bedrock", at: "2026-12-05T14:30:00.000Z" } });
    await store.put({ item: { pk: companyScoped(COMPANY, "COST_ENTRY"), sk: entryId, entityType: "COST_ENTRY_ONCE", source: "unknown", micros: 1_195_000, currency: "USD" } });
    await store.put({ item: { pk, sk: "TOTAL", micros: 1_195_000, revision: 3 } });
    await store.put({ item: { ...companyDayKey(COMPANY, "2026-12-05"), usdMicros: 1_195_000, loadMicros: 1_195_000 } });
    const [correction] = planCorrections({ ...ids, rows: [row()], charges, priced }).corrections;
    expect(await applyCorrection(store, COMPANY, ids.taskId, correction!, () => NOW)).toBe(true);
    expect(await store.get({ pk, sk: `ENTRY#${entryId}` })).toMatchObject({ micros: 75_400, source: "provider-reported", correctedFromMicros: 1_195_000 });
    expect(await store.get({ pk, sk: "TOTAL" })).toMatchObject({ micros: 75_400, revision: 4 });
    expect(await store.get({ pk: companyScoped(COMPANY, "COST_ENTRY"), sk: entryId })).toMatchObject({ micros: 75_400, source: "provider-reported" });
    expect(await store.get(companyDayKey(COMPANY, "2026-12-05"))).toMatchObject({ usdMicros: 75_400, loadMicros: 1_195_000 });
    expect(await applyCorrection(store, COMPANY, ids.taskId, correction!, () => NOW)).toBe(false);
    expect(await store.get({ pk, sk: "TOTAL" })).toMatchObject({ micros: 75_400, revision: 4 });
  });
});
