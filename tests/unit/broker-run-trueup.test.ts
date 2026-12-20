// RUN-TRUEUP (Batch TU): a run's spend is brought to the model gateway's own figure ONCE, after the run has ended, instead of on each session's final report.
// The beta case (E2E-C r16c8 R3): a REVIEW run had three sessions on one model; the session that had checkpointed reported first and was booked at "the gateway's figure for the whole run less what the ledger
// held", so its siblings' spend was counted twice (ledger 43,387 against a gateway figure of 24,665). Fakes only: no gateway, no AWS.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { change, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createHostedLedger, createHostedMetering, createHostedMoneyStop, unreportedSettleEntryId } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createUsageBooking, trueUpEntryId, UNREADABLE_USAGE_PROVIDER } from "../../packages/broker/src/core-host/usage-booking.js";
import { gatewayRunActualsFrom, usageModelKey, type GatewayRunChargesReader } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { companyDayKey, costPartition, recordRunTrueUp } from "../../packages/broker/src/core/cost/ledger.js";
import { createModelPrices } from "../../packages/broker/src/core/cost/price-table.js";
import { readTaskMoney } from "../../packages/broker/src/core/cost/task-money.js";
import { recordClosedRunUsage, runUsageKey } from "../../packages/broker/src/core/cost/run-usage.js";
import { taskPointerKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createCallbackHandler, CAPABILITY_HEADER } from "../../packages/broker/src/services/callbacks.js";
import { CallbackCapabilities } from "../../packages/broker/src/callbacks.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const NOW = new Date("2026-12-18T09:39:10.000Z");
const HAIKU = "us.anthropic.claude-haiku-5-5";
const PRICED = "priced-model";
// No price rows: a report that carries the worker's cost and no tokens books exactly that cost (the worker's figure wins over the table's), so the sums below are exact.
const noRows = createModelPrices({ providers: () => [] });
const meter = (prices = noRows) => createHostedMetering(prices, { log: () => undefined });
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const usage = (micros: number, extra: Record<string, unknown> = {}, modelId = HAIKU, at = NOW, tokens = NO_TOKENS) => ({
  type: "usage", timestamp: at.toISOString(),
  payload: { schemaVersion: 1, outcome: "SUCCEEDED", provider: "amazon-bedrock", modelId, cacheRetention: "short", tokens, cacheReadRatio: 0, costUsd: micros / 1_000_000, ...extra },
});

async function world(figures: () => Array<[string, number]> | undefined, prices = noRows) {
  const store = new MemoryDocumentStore();
  const operation = { id: randomUUID(), workspaceId: randomUUID(), companyId: COMPANY, createdAt: "2026-12-18T09:30:00.000Z" };
  const taskId = randomUUID();
  await store.put({ item: { ...taskPointerKey(COMPANY, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
  const reads = { count: 0 };
  const reader: GatewayRunChargesReader = async () => {
    reads.count += 1;
    const byModel = figures();
    return byModel === undefined ? undefined : { complete: true, actualMicros: byModel.reduce((sum, [, micros]) => sum + micros, 0), final: true, calls: byModel.length, indexedSinceMs: 0, byModel: new Map(byModel.map(([id, micros]) => [usageModelKey(id), { micros, final: true }])) };
  };
  const booking = createUsageBooking({ store, metering: meter(prices), now: () => NOW, gatewayActuals: gatewayRunActualsFrom(reader) });
  const spent = async () => (await createHostedLedger({ store, metering: meter(prices), now: () => NOW }).taskCost(COMPANY, taskId)).micros;
  const trueUps = async () => (await store.query({ pk: costPartition(COMPANY, taskId), sk: { op: "beginsWith", prefix: `ENTRY#${trueUpEntryId(operation.id, "")}` } })).items;
  return { store, operation, taskId, booking, spent, trueUps, reads };
}

/** Every order of `items` in which `before` comes ahead of `after` (a session's checkpoint always reaches the broker before its own end report). */
function orders<T>(items: readonly T[], before: T, after: T): T[][] {
  const every = (rest: readonly T[]): T[][] => (rest.length <= 1 ? [rest.slice()] : rest.flatMap((item, index) => every([...rest.slice(0, index), ...rest.slice(index + 1)]).map((tail) => [item, ...tail])));
  return every(items).filter((order) => order.indexOf(before) < order.indexOf(after));
}

describe("a run with several sessions on one model (the R3 case)", () => {
  // R3's figures (µ$): session A (the code reviewer) checkpointed 1,394 and ended with 2,842 (`final`); B (the security reviewer) 3,095; C (the main session) 17,334. The gateway's figure: 24,665.
  const GATEWAY = 24_665;
  const batches = {
    aCheckpoint: [usage(1_394, { checkpoint: true })],
    aFinal: [usage(2_842, { final: true }, HAIKU, new Date(NOW.getTime() + 1_000))],
    b: [usage(1_389, {}, HAIKU, new Date(NOW.getTime() + 2_000)), usage(1_706, {}, HAIKU, new Date(NOW.getTime() + 3_000))],
    c: [usage(17_334, {}, HAIKU, new Date(NOW.getTime() + 4_000))],
  };
  const names = Object.keys(batches) as Array<keyof typeof batches>;

  it("booked in any order, each session books its own figure (none absorbs a sibling's), and the run's one true-up brings the ledger to the gateway's figure", async () => {
    const all = orders(names, "aCheckpoint", "aFinal");
    expect(all).toHaveLength(12);
    for (const order of all) {
      const w = await world(() => [[HAIKU, GATEWAY]]);
      for (const name of order) await w.booking.bookOperationEvents(w.operation, batches[name]);
      // Before the run ends: the sessions' own figures only (the old booking read the gateway here and gave A its siblings' spend: 43,387).
      const sessions = await w.spent();
      expect(sessions, order.join(",")).toBe(1_394 + 2_842 + 1_389 + 1_706 + 17_334);
      expect(w.reads.count, order.join(",")).toBe(0);
      expect(await w.booking.trueUpRun(w.operation), order.join(",")).toEqual({ trued: [usageModelKey(HAIKU)] });
      expect(await w.spent(), order.join(",")).toBe(GATEWAY);
      const [entry] = await w.trueUps();
      expect(entry, order.join(",")).toMatchObject({ entryId: trueUpEntryId(w.operation.id, usageModelKey(HAIKU)), micros: GATEWAY - sessions, trueUp: true });
    }
  });

  it("a gateway figure above the sessions' (calls the worker did not price in full) is added; one below is taken off; the task page shows the same figure as the total", async () => {
    for (const gateway of [GATEWAY + 4_000, GATEWAY - 4_000]) {
      const w = await world(() => [[HAIKU, gateway]]);
      for (const name of names) await w.booking.bookOperationEvents(w.operation, batches[name]);
      await w.booking.trueUpRun(w.operation);
      expect(await w.spent()).toBe(gateway);
      expect(await w.store.get(companyDayKey(COMPANY, "2026-12-18"))).toMatchObject({ usdMicros: gateway });
      const workspaceId = w.operation.workspaceId;
      await w.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), companyId: COMPANY, activeOperationId: null } });
      const money = await readTaskMoney({ store: w.store, companyId: COMPANY, task: { taskId: w.taskId, companyId: COMPANY, workspaceId, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), closedAt: NOW.toISOString() } });
      expect(money.spentMicros).toEqual({ state: "available", value: gateway });
      // The true-up is no call: the page counts the sessions' calls only.
      expect(money.coverage.estimatedCalls).toBe(5);
    }
  });
});

describe("a run with one session is unchanged", () => {
  it("its report books its own figure, and the run ends at the gateway's figure, as the per-session booking did", async () => {
    for (const gateway of [10_000, 12_345, 8_000]) {
      const w = await world(() => [[HAIKU, gateway]]);
      await w.booking.bookOperationEvents(w.operation, [usage(10_000)]);
      expect(await w.spent()).toBe(10_000);
      await w.booking.trueUpRun(w.operation);
      expect(await w.spent()).toBe(gateway);
      expect((await w.trueUps()).map((entry) => entry["micros"])).toEqual([gateway - 10_000]);
    }
  });
});

describe("a model the broker cannot price still gets the gateway's figure", () => {
  it("its sessions are booked at the cautious price, and the true-up lowers the run to the gateway's figure (never below zero)", async () => {
    const w = await world(() => [[HAIKU, 1_234]]);
    const tokens = { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, total: 1_100 };
    await w.booking.bookOperationEvents(w.operation, [usage(0, { costUsd: null, checkpoint: true }, HAIKU, NOW, tokens)]);
    await w.booking.bookOperationEvents(w.operation, [usage(0, { costUsd: null, final: true }, HAIKU, new Date(NOW.getTime() + 1_000), tokens)]);
    await w.booking.bookOperationEvents(w.operation, [usage(0, { costUsd: null }, HAIKU, new Date(NOW.getTime() + 2_000), tokens)]);
    const cautious = await w.spent();
    expect(cautious).toBeGreaterThan(1_234);
    await w.booking.trueUpRun(w.operation);
    expect(await w.spent()).toBe(1_234);
    expect((await w.trueUps())[0]).toMatchObject({ micros: 1_234 - cautious });
    // The company's day gives the credit back too.
    expect(await w.store.get(companyDayKey(COMPANY, "2026-12-18"))).toMatchObject({ usdMicros: 1_234, loadMicros: 1_234 });
  });

  it("an unreadable report (calls of no known model) leaves the run as booked: nothing is trued up", async () => {
    const w = await world(() => [[HAIKU, 1]]);
    await w.booking.bookOperationEvents(w.operation, [usage(5_000), { type: "usage", timestamp: NOW.toISOString(), payload: { modelId: 7 } }]);
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [] });
    expect(await w.trueUps()).toEqual([]);
    expect((await w.store.query({ pk: costPartition(COMPANY, w.taskId), sk: { op: "beginsWith", prefix: "ENTRY#" } })).items.some((entry) => entry["provider"] === UNREADABLE_USAGE_PROVIDER)).toBe(true);
  });

  it("a model whose session has no dollar figure is left unknown (never trued up against a partial sum); a priced model of the same run is trued up", async () => {
    const store = new MemoryDocumentStore();
    const operation = { id: randomUUID(), workspaceId: randomUUID(), companyId: COMPANY, createdAt: "2026-12-18T09:30:00.000Z" };
    const taskId = randomUUID();
    await store.put({ item: { ...taskPointerKey(COMPANY, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
    // A meter that has no figure for one model (another install's meter may answer so): its entries carry no dollars.
    const metering = { price: async () => null, record: async (entry: { usage: { modelId: string }; reportedCost?: { micros: number } | null }) => (entry.usage.modelId === PRICED && entry.reportedCost == null ? { cost: null, source: "unknown" as const } : { cost: { micros: entry.reportedCost?.micros ?? 0, currency: "USD" }, source: "provider-reported" as const }) };
    const reader: GatewayRunChargesReader = async () => ({ complete: true, actualMicros: 5_000, final: true, calls: 2, indexedSinceMs: 0, byModel: new Map([[usageModelKey(PRICED), { micros: 1_000, final: true }], [usageModelKey(HAIKU), { micros: 4_000, final: true }]]) });
    const booking = createUsageBooking({ store, metering, now: () => NOW, gatewayActuals: gatewayRunActualsFrom(reader) });
    // The model's other session HAS a figure: a sum over part of its sessions is no basis either.
    await booking.bookOperationEvents(operation, [usage(2_000, {}, PRICED), usage(0, { costUsd: null }, PRICED, new Date(NOW.getTime() + 2), { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, total: 10 }), usage(3_000, {}, HAIKU, new Date(NOW.getTime() + 1))]);
    expect(await booking.trueUpRun(operation)).toEqual({ trued: [usageModelKey(HAIKU)] });
    expect((await store.get({ pk: costPartition(COMPANY, taskId), sk: "TOTAL" }))).toMatchObject({ micros: 6_000, unpricedEntries: 1 });
  });

  it("a model the gateway has no final figure for is left at its sessions' figures, and trued up once a later call finds one; another model is trued up meanwhile", async () => {
    let figures: Array<[string, number]> | undefined;
    const w = await world(() => figures);
    await w.booking.bookOperationEvents(w.operation, [usage(5_000), usage(3_000, {}, PRICED)]);
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [] });
    figures = [[PRICED, 2_500]];
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [usageModelKey(PRICED)] });
    expect(await w.spent()).toBe(7_500);
    figures = [[PRICED, 2_500], [HAIKU, 6_000]];
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [usageModelKey(HAIKU)] });
    expect(await w.spent()).toBe(8_500);
  });
});

describe("exactly once", () => {
  it("a true-up asked again, or many times at once, books one entry per model; a late report of a trued-up model is acknowledged, not booked", async () => {
    const w = await world(() => [[HAIKU, 9_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000), usage(3_000, {}, HAIKU, new Date(NOW.getTime() + 1))]);
    const answers = await Promise.all(Array.from({ length: 6 }, () => w.booking.trueUpRun(w.operation)));
    expect(answers.flatMap((answer) => answer.trued)).toEqual([usageModelKey(HAIKU)]);
    await w.booking.trueUpRun(w.operation);
    expect(await w.trueUps()).toHaveLength(1);
    expect(await w.spent()).toBe(9_000);
    expect(await w.booking.bookOperationEvents(w.operation, [usage(2_000, {}, HAIKU, new Date(NOW.getTime() + 9_000))])).toEqual({ booked: 0, unreadable: 0 });
    expect(await w.spent()).toBe(9_000);
  });

  it("a report booked while the true-up is worked out moves the total: the true-up is worked out again, never counted on a stale sum", async () => {
    const w = await world(() => [[HAIKU, 9_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000)]);
    const total = await w.store.get({ pk: costPartition(COMPANY, w.taskId), sk: "TOTAL" });
    // A sibling's report lands after the revision was read.
    await w.booking.bookOperationEvents(w.operation, [usage(3_000, {}, HAIKU, new Date(NOW.getTime() + 1))]);
    expect(await recordRunTrueUp({ store: w.store, now: () => NOW }, { companyId: COMPANY, taskId: w.taskId, entryId: trueUpEntryId(w.operation.id, usageModelKey(HAIKU)), at: NOW.toISOString(), modelId: usageModelKey(HAIKU), micros: 5_000, revision: total!["revision"] as number })).toBe("moved");
    expect(await w.spent()).toBe(7_000);
    await w.booking.trueUpRun(w.operation);
    expect(await w.spent()).toBe(9_000);
  });

  it("a booking that lands between the true-up's read of the total and its write fails the write (the total's revision is its condition)", async () => {
    const w = await world(() => undefined);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000)]);
    const revision = (await w.store.get({ pk: costPartition(COMPANY, w.taskId), sk: "TOTAL" }))!["revision"] as number;
    const racing = {
      get: (key: Parameters<MemoryDocumentStore["get"]>[0]) => w.store.get(key),
      transact: async (items: Parameters<MemoryDocumentStore["transact"]>[0]) => {
        await w.booking.bookOperationEvents(w.operation, [usage(3_000, {}, HAIKU, new Date(NOW.getTime() + 5))]);
        return await w.store.transact(items);
      },
    } as unknown as MemoryDocumentStore;
    expect(await recordRunTrueUp({ store: racing, now: () => NOW }, { companyId: COMPANY, taskId: w.taskId, entryId: trueUpEntryId(w.operation.id, usageModelKey(HAIKU)), at: NOW.toISOString(), modelId: usageModelKey(HAIKU), micros: 1_000, revision })).toBe("moved");
    expect(await w.spent()).toBe(7_000);
  });

  it("a true-up never takes the task's total below zero", async () => {
    const w = await world(() => undefined);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000)]);
    const revision = (await w.store.get({ pk: costPartition(COMPANY, w.taskId), sk: "TOTAL" }))!["revision"] as number;
    await expect(recordRunTrueUp({ store: w.store }, { companyId: COMPANY, taskId: w.taskId, entryId: "x", at: NOW.toISOString(), modelId: "m", micros: -4_001, revision })).rejects.toThrow("does not fit");
    expect(await w.spent()).toBe(4_000);
  });
});

describe("the closed run's usage sample", () => {
  it("counts the sessions' calls only: a true-up is an amount, never a call", async () => {
    const w = await world(() => [[HAIKU, 9_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000), usage(3_000, {}, HAIKU, new Date(NOW.getTime() + 1))]);
    await w.booking.trueUpRun(w.operation);
    await w.store.put({ item: { pk: `DEVTASK#${w.taskId}`, sk: "META", companyId: COMPANY, project: "payments" } });
    await recordClosedRunUsage({ store: w.store }, { companyId: COMPANY, project: "payments", taskId: w.taskId }, NOW.toISOString());
    const sample = (await w.store.get(runUsageKey(COMPANY, "payments", w.taskId)))!["sample"] as { calls: unknown[]; settledAmounts: Array<{ entryId: string }> };
    expect(sample.calls).toHaveLength(2);
    expect(sample.settledAmounts.map((amount) => amount.entryId)).toContain(trueUpEntryId(w.operation.id, usageModelKey(HAIKU)));
  });
});

describe("a lost run is still settled by the lost-run settle", () => {
  it("a run that never reported books no true-up; the settle books the gateway's figure; a later true-up or report adds nothing", async () => {
    const w = await world(() => [[HAIKU, 6_000]]);
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [] });
    expect(await w.trueUps()).toEqual([]);
    const stop = createHostedMoneyStop({ store: w.store, companyId: COMPANY, now: () => NOW });
    await stop.settleFromGateway!(undefined, { operationId: w.operation.id, taskId: w.taskId }, { actualMicros: 6_000, final: true });
    expect(await w.spent()).toBe(6_000);
    expect(await w.store.get({ pk: costPartition(COMPANY, w.taskId), sk: `ENTRY#${unreportedSettleEntryId(w.operation.id)}` })).toBeDefined();
    await w.booking.bookOperationEvents(w.operation, [usage(5_000)]);
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [] });
    expect(await w.spent()).toBe(6_000);
  });

  it("a run with a partial report settled by the lost-run settle is never trued up on top (the settlement already holds the gateway's figure)", async () => {
    const w = await world(() => [[HAIKU, 6_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(5_000)]);
    const stop = createHostedMoneyStop({ store: w.store, companyId: COMPANY, now: () => NOW });
    await stop.settleFromGateway!(undefined, { operationId: w.operation.id, taskId: w.taskId }, { actualMicros: 6_000, final: true });
    expect(await w.spent()).toBe(6_000);
    expect(await w.booking.trueUpRun(w.operation)).toEqual({ trued: [] });
    expect(await w.spent()).toBe(6_000);
  });

  it("a run trued up and then settled by the lost-run settle adds nothing more (the settle counts the true-up as booked)", async () => {
    const w = await world(() => [[HAIKU, 6_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(5_000)]);
    await w.booking.trueUpRun(w.operation);
    const stop = createHostedMoneyStop({ store: w.store, companyId: COMPANY, now: () => NOW });
    await stop.settleFromGateway!(undefined, { operationId: w.operation.id, taskId: w.taskId }, { actualMicros: 6_000, final: true });
    expect(await w.spent()).toBe(6_000);
  });
});

describe("the callback layer asks for the true-up once the run has ended", () => {
  it("after the run's result is recorded, and a true-up that fails never fails the result", async () => {
    const { reviewedFeedbackWorld } = await import("../support/pr-feedback-world.js");
    for (const fails of [false, true]) {
      const trueUpRun = vi.fn(async () => { if (fails) throw new Error("secret-canary-tu store detail"); return { trued: [] }; });
      const logged: Array<Record<string, unknown>> = [];
      await reviewedFeedbackWorld("COMPLETE", undefined, async (world, operation, result) => {
        const flow = { ...world.h.deps, log: (entry: Record<string, unknown>) => { logged.push(entry); } };
        const handler = createCallbackHandler({ flow, blobs: world.registry.require("object-storage"), grants: world.h.deps.repositoryGrants as never, trueUpRun });
        const token = new CallbackCapabilities(Buffer.from(world.h.deps.callbackSigningKey)).issue({ workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, actions: ["result"], expiresInSeconds: 100 });
        const response = await handler({ method: "POST", path: `/v1/internal/workspaces/${operation.workspaceId}/operations/${operation.id}/result`, headers: { [CAPABILITY_HEADER]: token }, body: JSON.stringify({ status: "SUCCEEDED", result: { workflowFeedbackReviewResult: result } }) });
        expect(response.statusCode).toBe(200);
        expect(trueUpRun).toHaveBeenCalledOnce();
        expect((trueUpRun.mock.calls[0] as unknown as [{ id: string }])[0].id).toBe(operation.id);
      });
      expect(logged.some((entry) => entry["event"] === "usage_trueup_not_booked")).toBe(fails);
      expect(JSON.stringify(logged)).not.toContain("secret-canary-tu");
    }
  });

  it("after a late usage batch of an ended run is booked; not after a batch of a run still going", async () => {
    const { feedbackWorld } = await import("../support/pr-feedback-world.js");
    const { collectPrFeedback } = await import("../../packages/broker/src/core/pr-feedback/collect.js");
    const { readTask, workspaceOperations } = await import("../../packages/broker/src/core/task-flow/reads.js");
    const { createBuildSteps } = await import("../../packages/broker/src/core/build-step/index.js");
    const w = await feedbackWorld();
    await collectPrFeedback(w.deps, w.task, w.budget);
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    await createBuildSteps().runRow(w.h.deps, { taskId: task.taskId, workflowRevision: task.workflow!.revision, kind: "REVIEW" });
    const operation = (await workspaceOperations(w.h.deps, task.workspaceId))[0]!;
    const trueUpRun = vi.fn(async () => ({ trued: [] }));
    const handler = createCallbackHandler({ flow: w.h.deps, blobs: w.registry.require("object-storage"), grants: w.h.deps.repositoryGrants as never, bookUsage: async () => undefined, trueUpRun });
    const token = new CallbackCapabilities(Buffer.from(w.h.deps.callbackSigningKey)).issue({ workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, actions: ["events"], expiresInSeconds: 100 });
    const post = () => handler({ method: "POST", path: `/v1/internal/workspaces/${operation.workspaceId}/operations/${operation.id}/events`, headers: { [CAPABILITY_HEADER]: token },
      body: JSON.stringify({ events: [{ type: "usage", timestamp: new Date(w.clock.ms).toISOString(), payload: {} }] }) });
    expect((await post()).statusCode).toBe(200);
    expect(trueUpRun).not.toHaveBeenCalled();
    await w.h.store.update({ key: operation, ops: [change.set("status", "SUCCEEDED")] });
    expect((await post()).statusCode).toBe(200);
    expect(trueUpRun).toHaveBeenCalledOnce();
  });
});

describe("a late report racing the true-up (review of #2289)", () => {
  it("a report whose check found no true-up, written after the true-up landed, is not booked on top of it (the true-up's entry is the report's condition)", async () => {
    const w = await world(() => [[HAIKU, 9_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000)]);
    // The late report (a sibling session's 3,000, which the gateway's 9,000 holds) is read and checked, and its write is held until the run's true-up has landed.
    let hook: (() => Promise<unknown>) | undefined = () => w.booking.trueUpRun(w.operation);
    const racing = new Proxy(w.store, {
      get(target, name, receiver) {
        if (name !== "transact") { const value = Reflect.get(target, name, receiver) as unknown; return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value; }
        return async (items: Parameters<MemoryDocumentStore["transact"]>[0]) => {
          const late = items.some((item) => item.kind === "put" && String(item.item.sk).startsWith(`ENTRY#usage:${w.operation.id}:`) && item.item["trueUp"] !== true);
          if (late && hook !== undefined) { const run = hook; hook = undefined; await run(); }
          return await target.transact(items);
        };
      },
    });
    const lateBooking = createUsageBooking({ store: racing, metering: meter(), now: () => NOW, gatewayActuals: gatewayRunActualsFrom(async () => ({ complete: true, actualMicros: 9_000, final: true, calls: 2, indexedSinceMs: 0, byModel: new Map([[usageModelKey(HAIKU), { micros: 9_000, final: true }]]) })) });
    expect(await lateBooking.bookOperationEvents(w.operation, [usage(3_000, {}, HAIKU, new Date(NOW.getTime() + 1))])).toEqual({ booked: 0, unreadable: 0 });
    expect(hook).toBeUndefined();
    expect(await w.trueUps()).toHaveLength(1);
    expect(await w.spent()).toBe(9_000);
    expect(await w.store.get(companyDayKey(COMPANY, "2026-12-18"))).toMatchObject({ usdMicros: 9_000 });
  });
});

describe("a credit across a day boundary (review of #2289)", () => {
  it("a run booked yesterday and trued up below its sessions today leaves today's row as it is (yesterday keeps its high figure); the task's total still takes the credit", async () => {
    const store = new MemoryDocumentStore();
    const operation = { id: randomUUID(), workspaceId: randomUUID(), companyId: COMPANY, createdAt: "2026-12-17T23:50:00.000Z" };
    const taskId = randomUUID();
    await store.put({ item: { ...taskPointerKey(COMPANY, operation.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
    let clock = new Date("2026-12-17T23:55:00.000Z");
    const reader: GatewayRunChargesReader = async () => ({ complete: true, actualMicros: 6_000, final: true, calls: 1, indexedSinceMs: 0, byModel: new Map([[usageModelKey(HAIKU), { micros: 6_000, final: true }]]) });
    const booking = createUsageBooking({ store, metering: meter(), now: () => clock, gatewayActuals: gatewayRunActualsFrom(reader) });
    await booking.bookOperationEvents(operation, [usage(10_000, {}, HAIKU, clock)]);
    clock = new Date("2026-12-18T00:05:00.000Z");
    // Another task's spend today.
    const other = { ...operation, id: randomUUID(), workspaceId: randomUUID() };
    await store.put({ item: { ...taskPointerKey(COMPANY, other.workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId: randomUUID() } });
    await booking.bookOperationEvents(other, [usage(8_000, {}, PRICED, clock)]);
    expect(await booking.trueUpRun(operation)).toEqual({ trued: [usageModelKey(HAIKU)] });
    expect((await store.get({ pk: costPartition(COMPANY, taskId), sk: "TOTAL" }))).toMatchObject({ micros: 6_000 });
    expect(await store.get(companyDayKey(COMPANY, "2026-12-18"))).toMatchObject({ usdMicros: 8_000 });
    expect(await store.get(companyDayKey(COMPANY, "2026-12-17"))).toMatchObject({ usdMicros: 10_000 });
  });
});

describe("a run marked unflushed is the lost-run settle's (review of #2289)", () => {
  it("is never trued up, so the settle's own sum cannot race a true-up", async () => {
    const w = await world(() => [[HAIKU, 9_000]]);
    await w.booking.bookOperationEvents(w.operation, [usage(4_000)]);
    expect(await w.booking.trueUpRun({ ...w.operation, usageUnflushed: true })).toEqual({ trued: [] });
    expect(w.reads.count).toBe(0);
    const stop = createHostedMoneyStop({ store: w.store, companyId: COMPANY, now: () => NOW });
    await stop.settleFromGateway!(undefined, { operationId: w.operation.id, taskId: w.taskId }, { actualMicros: 9_000, final: true });
    expect(await w.spent()).toBe(9_000);
  });
});
