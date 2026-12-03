import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createCostLedger } from "../../packages/broker/src/core/cost/ledger.js";
import { runUsageKey } from "../../packages/broker/src/core/cost/run-usage.js";
import { EstimateActualV1Schema, estimateActualKey, recordEstimateActual, summarizeEstimateAccuracy, type EstimateActualV1 } from "../../packages/broker/src/core/cost/estimate-actual.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";
import { main, parseArguments } from "../../scripts/estimate-accuracy-report.js";

const company = "org_aaaaaaaaaaaaaaaaaaaa", at = "2026-02-01T00:00:00.000Z";
const base = chargeReceipt();
const awaiting = (callId: string, micros: number, model = base.model) => chargeReceipt({ callId, amountMicros: { state: "available", value: micros }, originalReservationMicros: { state: "available", value: micros }, model });
const final = (callId: string, micros: number, model = base.model) => ({ ...base, callId, status: "final", reason: "reported_cost", billing: "external_provider", billableMicros: { state: "available", value: 0 }, amountMicros: { state: "available", value: micros }, providerCostMicros: { state: "available", value: micros }, priceUnknown: true, model }) as unknown as ReturnType<typeof chargeReceipt>;
const meter = { async price() { return null; }, async record() { return { cost: null, source: "unknown" as const }; } };
const range = { state: "available", value: { lowMicros: 1_000_000, highMicros: 3_000_000 } };

async function seeded(extra: Record<string, unknown> = {}, outcome: string | null = "completed") {
  const store = new MemoryDocumentStore();
  await store.put({ item: { pk: `DEVTASK#${base.taskId}`, sk: "META", companyId: company, project: "web", workflow: { path: "QUICK" }, usageStartQuote: { range, basis: "default" }, runEstimate: { lowUsd: 1, highUsd: 3, runLimitUsd: 6, stopAtUsd: 5, basis: "default", samples: 0 }, ...extra } });
  if (outcome !== null) await store.put({ item: { ...runUsageKey(company, "web", base.taskId), sample: { outcome } } });
  return { store, ledger: createCostLedger({ store, metering: meter }) };
}

describe("estimate versus actual per task", () => {
  it("keeps the Start range, the plan estimate, the ledger total and the sum of receipts per provider and model", async () => {
    const { store, ledger } = await seeded();
    await ledger.applyChargeReceipt(final("00000000-0000-4000-8000-0000000000a1", 2_000_000));
    await ledger.applyChargeReceipt(awaiting("00000000-0000-4000-8000-0000000000a2", 500_000, { provider: "openai", modelId: "gpt-x" }));
    expect(await recordEstimateActual({ store }, { companyId: company, taskId: base.taskId, endedAt: at })).toBe("recorded");
    const stored = await store.get(estimateActualKey(company, "web", base.taskId));
    const row = EstimateActualV1Schema.parse(stored?.["row"]);
    expect(row).toMatchObject({
      path: "QUICK", outcome: "completed", provider: "anthropic", modelId: "claude-x", revision: 1,
      start: { state: "available", value: { typicalMicros: 1_000_000, upToMicros: 3_000_000, upToPercentile: 90, basis: "default" } },
      plan: { state: "available", value: { typicalMicros: 1_000_000, upToMicros: 3_000_000, upToPercentile: 90, runLimitMicros: 6_000_000, basis: "default" } },
      actual: { totalMicros: { state: "available", value: 2_500_000 }, receiptsMicros: 2_500_000, charges: 2, estimatedCharges: 1, estimatedMicros: 500_000, legacyEntries: 0 },
    });
    expect(row.models.map((m) => [m.provider, m.modelId, m.receiptsMicros])).toEqual([["anthropic", "claude-x", 2_000_000], ["openai", "gpt-x", 500_000]]);
    expect(stored?.["entityType"]).toBe("ESTIMATE_ACTUAL");
  });

  it("is idempotent, and a late receipt revises the same row", async () => {
    const { store, ledger } = await seeded();
    await ledger.applyChargeReceipt(awaiting("00000000-0000-4000-8000-0000000000b1", 100));
    expect(await recordEstimateActual({ store }, { companyId: company, taskId: base.taskId, endedAt: at })).toBe("recorded");
    expect(await recordEstimateActual({ store }, { companyId: company, taskId: base.taskId, endedAt: "2026-03-01T00:00:00.000Z" })).toBe("unchanged");
    await ledger.applyChargeReceipt(awaiting("00000000-0000-4000-8000-0000000000b2", 50));
    expect(await recordEstimateActual({ store }, { companyId: company, taskId: base.taskId, endedAt: "2026-03-01T00:00:00.000Z" })).toBe("recorded");
    const row = EstimateActualV1Schema.parse((await store.get(estimateActualKey(company, "web", base.taskId)))?.["row"]);
    expect(row).toMatchObject({ revision: 2, endedAt: at, actual: { receiptsMicros: 150, charges: 2 } });
  });

  it("is refreshed by a receipt that lands after the task closed (the cost ledger's own history refresh)", async () => {
    const { store, ledger } = await seeded({ runCostRecordedAt: at });
    await ledger.applyChargeReceipt(awaiting("00000000-0000-4000-8000-0000000000c1", 70));
    const row = EstimateActualV1Schema.parse((await store.get(estimateActualKey(company, "web", base.taskId)))?.["row"]);
    expect(row.actual.receiptsMicros).toBe(70);
  });

  it("skips what it cannot label and tasks with a purpose, and says so when a quote or estimate is missing", async () => {
    const noLabel = await seeded({}, null);
    expect(await recordEstimateActual({ store: noLabel.store }, { companyId: company, taskId: base.taskId, endedAt: at })).toBe("skipped");
    const purpose = await seeded({ purpose: "setup_agent" });
    expect(await recordEstimateActual({ store: purpose.store }, { companyId: company, taskId: base.taskId, endedAt: at })).toBe("skipped");
    const other = await seeded();
    expect(await recordEstimateActual({ store: other.store }, { companyId: "org_bbbbbbbbbbbbbbbbbbbb", taskId: base.taskId, endedAt: at })).toBe("skipped");
    const bare = await seeded({ usageStartQuote: null, runEstimate: null }, "cap_stopped");
    expect(await recordEstimateActual({ store: bare.store }, { companyId: company, taskId: base.taskId, endedAt: at })).toBe("recorded");
    const row = EstimateActualV1Schema.parse((await bare.store.get(estimateActualKey(company, "web", base.taskId)))?.["row"]);
    expect(row).toMatchObject({ outcome: "cap_stopped", start: { state: "unavailable" }, plan: { state: "unavailable" }, provider: null });
  });
});

const rowOf = (patch: Partial<EstimateActualV1> & { total?: number; receipts?: number; legacy?: number; charges?: number; estimated?: number } = {}): EstimateActualV1 => {
  const { total = 2_000_000, receipts = total, legacy = 0, charges = 2, estimated = 0, ...rest } = patch;
  return { version: 1, companyId: company, project: "web", taskId: "t", path: "QUICK", outcome: "completed", start: { state: "available", value: { typicalMicros: 1_000_000, upToMicros: 3_000_000, upToPercentile: 80, basis: "default" } }, plan: { state: "unavailable" },
    actual: { totalMicros: { state: "available", value: total }, receiptsMicros: receipts, charges, estimatedCharges: estimated, estimatedMicros: 0, legacyEntries: legacy }, models: [], provider: "anthropic", modelId: "claude-x", endedAt: at, revision: 1, ...rest };
};

describe("estimate accuracy summary", () => {
  it("groups by provider and model and works out each measure", () => {
    const rows = [
      rowOf({ taskId: "a", total: 2_000_000 }),                                        // error |2-1|/2 = 0.5, below up-to
      rowOf({ taskId: "b", total: 4_000_000 }),                                        // error 0.75, above up-to
      rowOf({ taskId: "c", total: 1_000_000, estimated: 1, receipts: 900_000 }),       // error 0, total != receipts (gap 100000)
      rowOf({ taskId: "d", outcome: "cap_stopped", total: 2_500_000 }),                // stopped below up-to
      rowOf({ taskId: "e", provider: "openai", modelId: "gpt-x", total: 6_000_000, charges: 1 }), // other group, above
      rowOf({ taskId: "f", total: 1_500_000, legacy: 3 }),                             // not comparable for equality
    ];
    const { groups, total } = summarizeEstimateAccuracy(rows);
    const claude = groups.find((g) => g.modelId === "claude-x")!;
    expect(claude).toMatchObject({ provider: "anthropic", tasks: 5, completed: 4, shareAboveUpTo: 0.25, shareStoppedBelowUpTo: 0.2, shareTotalEqualsReceipts: 3 / 4, maxTotalReceiptGapMicros: 100_000 });
    expect(claude.medianAbsErrorRatio).toBeCloseTo((0.333333 + 0.5) / 2, 4); // errors: 0.5, 0.75, 0, 0.3333 sorted 0,0.3333,0.5,0.75
    expect(claude.shareChargesEstimated).toBeCloseTo(1 / 10, 6);
    expect(groups.find((g) => g.modelId === "gpt-x")).toMatchObject({ tasks: 1, shareAboveUpTo: 1 });
    expect(total).toMatchObject({ tasks: 6, provider: "all" });
  });

  it("says which percentile the shown up-to was, and 'mixed' when a week spans the change to p90", () => {
    const p90 = (id: string) => rowOf({ taskId: id, start: { state: "available", value: { typicalMicros: 1_000_000, upToMicros: 3_000_000, upToPercentile: 90, basis: "history" } } });
    expect(summarizeEstimateAccuracy([rowOf({ taskId: "a" })]).total.upToPercentile).toBe(80);
    expect(summarizeEstimateAccuracy([p90("a"), p90("b")]).total.upToPercentile).toBe(90);
    expect(summarizeEstimateAccuracy([p90("a"), rowOf({ taskId: "b" })]).total.upToPercentile).toBe("mixed");
  });

  it("answers null, never a made-up figure, when there is nothing to measure", () => {
    const { groups } = summarizeEstimateAccuracy([rowOf({ start: { state: "unavailable" }, charges: 0, receipts: 0, total: 0 })]);
    expect(groups[0]).toMatchObject({ upToPercentile: null, medianAbsErrorRatio: null, shareAboveUpTo: null, shareStoppedBelowUpTo: null, shareChargesEstimated: null, shareTotalEqualsReceipts: null });
    expect(summarizeEstimateAccuracy([]).groups).toEqual([]);
  });
});

describe("estimate accuracy report script", () => {
  it("reads rows since N days, groups them, and can write nothing", async () => {
    expect(parseArguments(["--table", "t", "--days", "0"])).toBe("--days is a whole number from 1 to 365");
    expect(parseArguments([])).toBe("--table is required");
    expect(parseArguments(["--table", "t", "--bogus"])).toMatch(/^Unknown option/u);
    expect(parseArguments(["--table", "t"])).toMatchObject({ table: "t", days: 7 });
    const source = readFileSync(new URL("../../scripts/estimate-accuracy-report.ts", import.meta.url), "utf8");
    expect(source).toContain("ScanCommand");
    for (const write of ["PutCommand", "UpdateCommand", "DeleteCommand", "BatchWrite", "TransactWrite", "PutItem", "UpdateItem", "DeleteItem"]) expect(source, write).not.toContain(write);
    const sent: Array<{ filter: string; since: unknown }> = [];
    const client = { send: async (command: { input: { FilterExpression: string; ExpressionAttributeValues: Record<string, unknown>; ExclusiveStartKey?: unknown } }) => {
      sent.push({ filter: command.input.FilterExpression, since: command.input.ExpressionAttributeValues[":since"] });
      return command.input.ExclusiveStartKey === undefined ? { Items: [{ row: rowOf({ taskId: "a" }) }, { row: { broken: true } }], LastEvaluatedKey: { pk: "x" } } : { Items: [{ row: rowOf({ taskId: "b", total: 4_000_000 }) }] };
    } };
    const lines: string[] = []; const log = console.log; console.log = (line: string) => { lines.push(line); };
    try { expect(await main(["--table", "t", "--days", "3", "--now", "2026-02-10T00:00:00.000Z"], client as never)).toBe(0); } finally { console.log = log; }
    expect(sent.map((s) => s.since)).toEqual(["2026-02-07T00:00:00.000Z", "2026-02-07T00:00:00.000Z"]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ provider: "anthropic", modelId: "claude-x", tasks: 2, shareAboveUpTo: 0.5 });
    expect(JSON.parse(lines[1]!)).toMatchObject({ since: "2026-02-07T00:00:00.000Z", total: { tasks: 2 } });
  });
});
