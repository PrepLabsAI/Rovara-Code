// ADMISSION-SAFETY (fresh money review of ESTIMATE-PENDING, PR 2232): a pending broker estimate is never spend and never shown as spent (owner decision 4), but it IS held against the task's limit when deciding whether more
// may be spent (task start, the run-start check, the per-run stop). Without that, each unknown run gave its hold back and the next run was admitted with the whole room again: repeated unreported runs were bounded only by
// the gateway, which holds a task to its own limit only while every gateway task is confirmed to read the token's `tlim` (gateway-capabilities.ts; a token without it is held to the company's cap, or none).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { costPartition, estimatePendingMicrosOf } from "../../packages/broker/src/core/cost/ledger.js";
import { readTaskMoneyFigures } from "../../packages/broker/src/core/cost/task-money.js";
import { TASK_HOLD_SECONDS, holdItems, reservationIdOf } from "../../packages/broker/src/core/cost/holds.js";
import { operationKey, taskKey, taskPointerKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHostedAdmission, createHostedLedger, createHostedMoneyStop, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createCompanyTaskSpend } from "../../packages/broker/src/core-host/company-task-spend.js";
import { UNREPORTED_SETTLE_GRACE_MS, createUnreportedRunSettler } from "../../packages/broker/src/core-host/unreported-run-settle.js";
import { createUsageBooking } from "../../packages/broker/src/core-host/usage-booking.js";
import type { RunCharges } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { modelKeyIssueRecorder, runKeyRecordItem } from "../../packages/broker/src/core/model-gateway/key-issues.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const CAP = 10_000_000;
const SETTINGS: HostedAdmissionSettings = { taskCapMicros: CAP, companyDayCapMicros: 25_000_000 };
const START = Date.parse("2026-12-16T01:00:00.000Z");
const exactMeter = {
  async price() { return null; },
  async record(entry: MeterEntry) { return { cost: { micros: Math.max(entry.usage.tokens.input, entry.reportedCost?.micros ?? 0), currency: "USD" }, source: "price-table" as const }; },
};
const complete = (micros: number): RunCharges => ({ complete: true, actualMicros: micros, final: true, calls: 1, indexedSinceMs: START - 86_400_000 });

async function world(hold: number) {
  const now = () => new Date(START);
  const store = new MemoryDocumentStore();
  const ledger = createHostedLedger({ store, metering: exactMeter, now });
  const moneyStop = createHostedMoneyStop({ store, companyId: A, settings: SETTINGS, now });
  const booking = createUsageBooking({ store, metering: exactMeter, now });
  const taskId = randomUUID(), workspaceId = randomUUID();
  const reservationId = reservationIdOf(A, `task.start:${taskId}`);
  expect((await store.transact(holdItems({ companyId: A, reservationId, action: "task.start", taskId, day: now().toISOString().slice(0, 10), micros: hold, capMicros: SETTINGS.companyDayCapMicros, nowSeconds: Math.floor(START / 1000), holdSeconds: TASK_HOLD_SECONDS }))).applied).toBe(true);
  await store.put({ item: { pk: costPartition(A, taskId), sk: "TOTAL", entityType: "COST_TOTAL", taskId, companyId: A, micros: 0, entries: 0, unpricedEntries: 0, holdId: reservationId } });
  const task = { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, workspaceId, admissionReservationId: reservationId, project: "web", updatedAt: new Date(START).toISOString(), createdAt: new Date(START).toISOString() };
  await store.put({ item: task });
  await store.put({ item: { ...workspaceKey(A, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: A, orgId: A } });
  await store.put({ item: { ...taskPointerKey(A, workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
  const answers = new Map<string, RunCharges | "not_served">();
  const settle = createUnreportedRunSettler({ store, companyId: A, moneyStop, now, keysRecorded: true, gatewayCharges: async (_c, _t, operationId) => answers.get(operationId) ?? "not_served" });
  const spend = createCompanyTaskSpend({ store, companyId: A, settle: async (id) => { await settle(id); } });
  const recorder = modelKeyIssueRecorder(store, now);
  let fence = 0;
  /** A run of this release (with its key record), ended past the grace, whose key WAS minted (so it may have spent). */
  const keyedRun = async () => {
    fence += 1;
    const id = randomUUID();
    const createdAt = new Date(START - 700_000 + fence).toISOString();
    await store.put({ item: { ...operationKey(A, workspaceId, id), entityType: "OPERATION", id, workspaceId, companyId: A, kind: "task", workflowMode: "BUILD", status: "FAILED", fence, machineId: "machine-1", createdAt, updatedAt: new Date(START - UNREPORTED_SETTLE_GRACE_MS - 1_000).toISOString(), eventSequence: 0 } });
    await store.transact([runKeyRecordItem(A, id, createdAt)]);
    await recorder({ companyId: A, taskId, operationId: id });
    return { id, createdAt };
  };
  const report = async (run: { id: string; createdAt: string }, micros: number) => {
    await booking.bookOperationEvents({ id: run.id, workspaceId, companyId: A, createdAt: run.createdAt }, [{ type: "usage", timestamp: new Date(START + fence).toISOString(), payload: { provider: "anthropic", modelId: "m", tokens: { input: micros, output: 0, cacheRead: 0, cacheWrite: 0 } } }]);
  };
  const admission = createHostedAdmission({ settings: SETTINGS, store, ledger, now, runStopWired: true });
  const runStart = async () => await admission.admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: taskId } });
  const pending = async () => estimatePendingMicrosOf(await store.get({ pk: costPartition(A, taskId), sk: "TOTAL" }));
  const page = async () => await readTaskMoneyFigures({ store, companyId: A, task, hosted: true });
  return { store, taskId, answers, keyedRun, report, spend, runStart, pending, page, admission };
}

describe("ADMISSION-SAFETY: a pending estimate is held against the limit, never shown as spent", () => {
  it("a keyed run whose spend nobody can say holds the task at its limit: the next run does not start, and nothing is shown as spent", async () => {
    const w = await world(CAP);
    const plan = await w.keyedRun();
    await w.report(plan, 290_000);
    await w.keyedRun();
    expect(await w.spend(w.taskId), "spent is the real spend only").toBe(0.29);
    expect(await w.pending(), "the hold's room is pending, apart").toBe(CAP - 290_000);
    expect((await w.page()).money.spentMicros, "the page shows the real spend only").toEqual({ state: "available", value: 290_000 });
    const next = await w.runStart();
    expect(next, "the run-start check holds the pending estimate against the limit").toMatchObject({ allowed: false, code: "task_cap" });
    // The stop never says "spent $0.29" of a limit it calls reached: no figures, so the words name the limit only.
    expect(next).not.toHaveProperty("figures");
  });

  it("repeated unknown runs cannot run a task past its limit: a run with no hold room left is estimated at what the task has left", async () => {
    // The hold ($9.21) is below the limit ($10.00): the first unknown run pends the hold's room and one more run may start; the second has no hold room (it was given back) and pends what is left, so a third does not start.
    const w = await world(9_206_115);
    const plan = await w.keyedRun();
    await w.report(plan, 290_000);
    await w.keyedRun();
    expect(await w.spend(w.taskId)).toBe(0.29);
    expect(await w.pending()).toBe(9_206_115 - 290_000);
    expect(await w.runStart(), "Retry starts: the task still has room under its limit").toMatchObject({ allowed: true });
    await w.keyedRun();
    expect(await w.spend(w.taskId), "still never spend").toBe(0.29);
    expect(await w.pending(), "the second unknown run pends what the task had left, not $0").toBe(CAP - 290_000);
    expect(await w.runStart(), "a third run does not start while two runs' spend is unknown").toMatchObject({ allowed: false, code: "task_cap" });
    const start = await w.admission.admit({ companyId: A, idempotencyKey: `task.start:${randomUUID()}`, action: "task.start", projectName: "web", subject: { type: "task", id: w.taskId } });
    expect(start, "nor does a new start of the task").toMatchObject({ allowed: false });
  });

  it("once the gateway's record of the run arrives, the estimate is taken out, the real figure is spent, and the task starts again", async () => {
    const w = await world(CAP);
    const plan = await w.keyedRun();
    await w.report(plan, 290_000);
    const build = await w.keyedRun();
    expect(await w.spend(w.taskId)).toBe(0.29);
    expect(await w.runStart()).toMatchObject({ allowed: false });
    w.answers.set(build.id, complete(1_000_000));
    expect(await w.spend(w.taskId), "the gateway's figure is spent, once").toBe(1.29);
    expect(await w.pending()).toBe(0);
    expect(await w.runStart(), "the limit has room again").toMatchObject({ allowed: true });
  });
});
