// ESTIMATE-PENDING + RUN-KEY-RECORD (Batch A, L2): a ledger invariant over GENERATED run lifecycles (seeded, so a failure names its seed and can be replayed), with the real store, ledger, holds, hosted money stop,
// unreported-run settler, usage booking, spend reader, page money read, run key record and key mint. Each lifecycle is one task with 1 to 3 runs, each of one kind:
//   no_key                      the key mint was refused (the run's record stays "no key"); the gateway does not know the run
//   key_no_calls                a key was minted; the gateway's complete record has no call
//   key_reported                a key was minted; the worker reported what it spent
//   key_unreported_gateway      a key was minted; nothing reported; the gateway's complete record has the calls
//   key_unreported_unknown      a key was minted; nothing reported; the gateway does not know the run (a pending estimate), and later maybe: the worker's late report, the gateway's late record, or both
//   legacy_unreported_unknown   the same, for a run of an older release (no key record)
//   legacy_no_key               a run of an older release whose key was refused (no record: proves nothing, a pending estimate)
// then re-settled 1 to 3 times. After every read of the task's spend, ALL of these hold:
//   1. billed = real usage where it is known: the task's spend is exactly the sum of what the runs really spent that is known (reported, or the gateway's record), never a run counted twice (a late report over a
//      gateway figure, a re-settle), and never an estimate;
//   2. an estimate is never in "spent", and what is pending as an estimate is never more than the task's limit (the hold's room, or what the task had left once the hold was given back);
//   3. ONE number: the spend read (Approve, automatic fixing, the owner's round, Admin's per-task cost), the caps' reading of the total, and the page's money record (`readTaskMoney`) all say the same spend;
//   4. once every run's real figure is known, nothing is pending.
// And Retry works after an estimate: the run-start check of the next run is allowed (UAT-22: "Retry coding did nothing").
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { costPartition, estimatedTaskSpend, estimatePendingMicrosOf, taskCostFromTotal } from "../../packages/broker/src/core/cost/ledger.js";
import { readTaskMoneyFigures } from "../../packages/broker/src/core/cost/task-money.js";
import { TASK_HOLD_SECONDS, holdItems, reservationIdOf } from "../../packages/broker/src/core/cost/holds.js";
import { operationKey, taskKey, taskPointerKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHostedAdmission, createHostedLedger, createHostedMoneyStop, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createCompanyTaskSpend } from "../../packages/broker/src/core-host/company-task-spend.js";
import { UNREPORTED_SETTLE_GRACE_MS, createUnreportedRunSettler } from "../../packages/broker/src/core-host/unreported-run-settle.js";
import { createUsageBooking } from "../../packages/broker/src/core-host/usage-booking.js";
import type { RunCharges } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { mintTaskToken, type TaskTokenDescription } from "../../packages/broker/src/core/model-gateway/token.js";
import { modelKeyIssueRecorder, runKeyRecordItem } from "../../packages/broker/src/core/model-gateway/key-issues.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const SETTINGS: HostedAdmissionSettings = { taskCapMicros: 10_000_000, companyDayCapMicros: 25_000_000 };
const HOLD = 9_206_115;
const v = claimVector();
const START = v.iat * 1000;
/** The meter prices a usage at its input tokens (a usage of N tokens costs N micros), so a run's real spend is exactly what the generator chose. */
const exactMeter = {
  async price() { return null; },
  async record(entry: MeterEntry) { return { cost: { micros: Math.max(entry.usage.tokens.input, entry.reportedCost?.micros ?? 0), currency: "USD" }, source: "price-table" as const }; },
};

const KINDS = ["no_key", "key_no_calls", "key_reported", "key_unreported_gateway", "key_unreported_unknown", "legacy_unreported_unknown", "legacy_no_key"] as const;
type Kind = (typeof KINDS)[number];
type Late = "none" | "report" | "gateway" | "report_then_gateway" | "gateway_then_report";
interface RunPlan { kind: Kind; micros: number; late: Late }

/** mulberry32: a small seeded generator (no dependency), so each lifecycle is replayable from its seed. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296; };
}
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
function lifecycleOf(seed: number): { runs: RunPlan[]; resettles: number } {
  const random = generator(seed);
  const runs = Array.from({ length: 1 + Math.floor(random() * 3) }, (): RunPlan => {
    const kind = pick(random, KINDS);
    const unknown = kind === "key_unreported_unknown" || kind === "legacy_unreported_unknown";
    return { kind, micros: 1 + Math.floor(random() * 4_000_000), late: unknown ? pick(random, ["none", "report", "gateway", "report_then_gateway", "gateway_then_report"] as const) : "none" };
  });
  return { runs, resettles: 1 + Math.floor(random() * 3) };
}

const complete = (micros: number, calls: number): RunCharges => ({ complete: true, actualMicros: micros, final: true, calls, indexedSinceMs: START - 86_400_000 });

async function world() {
  const now = () => new Date(START);
  const store = new MemoryDocumentStore();
  const ledger = createHostedLedger({ store, metering: exactMeter, now });
  const moneyStop = createHostedMoneyStop({ store, companyId: A, settings: SETTINGS, now });
  const booking = createUsageBooking({ store, metering: exactMeter, now });
  const taskId = randomUUID(), workspaceId = randomUUID();
  const reservationId = reservationIdOf(A, `task.start:${taskId}`);
  const day = now().toISOString().slice(0, 10);
  expect((await store.transact(holdItems({ companyId: A, reservationId, action: "task.start", taskId, day, micros: HOLD, capMicros: SETTINGS.companyDayCapMicros, nowSeconds: Math.floor(START / 1000), holdSeconds: TASK_HOLD_SECONDS }))).applied).toBe(true);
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
  const addRun = async (recorded: boolean) => {
    fence += 1;
    const id = randomUUID();
    const createdAt = new Date(START - 700_000 + fence).toISOString();
    await store.put({ item: { ...operationKey(A, workspaceId, id), entityType: "OPERATION", id, workspaceId, companyId: A, kind: "task", workflowMode: "BUILD", status: "FAILED", fence, machineId: "machine-1", createdAt, updatedAt: new Date(START - UNREPORTED_SETTLE_GRACE_MS - 1_000).toISOString(), eventSequence: 0 } });
    if (recorded) await store.transact([runKeyRecordItem(A, id, createdAt)]);
    return { id, createdAt };
  };
  const description = (): TaskTokenDescription => ({ companyId: A, project: v.pid, person: v.per!, payer: v.pay, taskId, step: v.stp, origin: "app", models: v.mdl });
  const mint = async (operationId: string, refused: boolean) => {
    const signing = signingWorld();
    return await mintTaskToken({ signer: signing.signer, issuer: v.iss, now: () => START, describer: { describe: async () => description() }, recordKeyIssued: recorder, ...(refused ? { runPrice: async () => undefined } : {}) }, { workspaceId, operationId, fence: 1 }).catch(() => undefined);
  };
  /** A worker's usage report through the real booking (the path a late flush takes): N tokens, so N micros. */
  const report = async (run: { id: string; createdAt: string }, micros: number) => {
    await booking.bookOperationEvents({ id: run.id, workspaceId, companyId: A, createdAt: run.createdAt }, [{ type: "usage", timestamp: new Date(START + fence).toISOString(), payload: { provider: "anthropic", modelId: "m", tokens: { input: micros, output: 0, cacheRead: 0, cacheWrite: 0 } } }]);
  };
  const totalRow = async () => await store.get({ pk: costPartition(A, taskId), sk: "TOTAL" });
  return { store, ledger, taskId, answers, addRun, mint, report, totalRow, spend, task: task as unknown as TaskRecord, reservationId };
}

/** Plays one lifecycle and checks the invariants after every read. Answers the seed's trace on failure. */
async function play(seed: number): Promise<void> {
  const plan = lifecycleOf(seed);
  const w = await world();
  const runs: Array<RunPlan & { id: string; createdAt: string }> = [];
  for (const run of plan.runs) {
    const legacy = run.kind.startsWith("legacy_");
    const made = await w.addRun(!legacy);
    runs.push({ ...run, ...made });
    if (run.kind !== "no_key" && run.kind !== "legacy_no_key") await w.mint(made.id, false);
    else await w.mint(made.id, true);
    if (run.kind === "key_no_calls") w.answers.set(made.id, complete(0, 0));
    if (run.kind === "key_reported") { await w.report(made, run.micros); w.answers.set(made.id, complete(run.micros, 1)); }
    if (run.kind === "key_unreported_gateway") w.answers.set(made.id, complete(run.micros, 2));
  }
  const known = new Set<string>();
  for (const run of runs) if (run.kind === "key_reported" || run.kind === "key_unreported_gateway") known.add(run.id);
  const expected = () => runs.filter((run) => known.has(run.id)).reduce((sum, run) => sum + run.micros, 0);
  const trace = `seed ${seed}: ${JSON.stringify(plan)}`;

  const check = async (moment: string) => {
    const spent = Math.round((await w.spend(w.taskId)) * 1_000_000);
    const total = await w.totalRow();
    const cap = estimatedTaskSpend(taskCostFromTotal(w.taskId, total));
    const page = await readTaskMoneyFigures({ store: w.store, companyId: A, task: w.task, hosted: true });
    const pending = estimatePendingMicrosOf(total);
    expect(spent, `${trace} @${moment}: billed = real usage where known, never an estimate, never twice`).toBe(expected());
    expect(cap.micros, `${trace} @${moment}: the caps read the same spend`).toBe(spent);
    expect(page.money.spentMicros, `${trace} @${moment}: the page reads the same spend`).toEqual({ state: "available", value: spent });
    expect(page.estimatePendingMicros, `${trace} @${moment}: the page's pending estimate is the total's`).toBe(pending);
    // ADMISSION-SAFETY: the first unknown run pends the hold's room; a later one (the hold given back) pends what the task had left under its limit, so pending never passes the limit.
    expect(pending, `${trace} @${moment}: an estimate is never more than the task's limit`).toBeLessThanOrEqual(SETTINGS.taskCapMicros);
    expect(pending, `${trace} @${moment}: never negative`).toBeGreaterThanOrEqual(0);
    return pending;
  };

  await check("first read");
  for (let index = 0; index < plan.resettles; index += 1) await check(`re-settle ${index + 1}`);
  // The late facts of the runs whose figure was unknown: the worker's late report, the gateway's late record, or both (in either order). Either is the run's real figure, counted ONCE.
  for (const run of runs) {
    const steps = run.late === "report" ? ["report"] : run.late === "gateway" ? ["gateway"] : run.late === "report_then_gateway" ? ["report", "gateway"] : run.late === "gateway_then_report" ? ["gateway", "report"] : [];
    for (const step of steps) {
      if (step === "report") await w.report(run, run.micros);
      else w.answers.set(run.id, complete(run.micros, 1));
      // A late report of a legacy run (no record) is the run's real figure as well; the gateway's late record of any run is.
      known.add(run.id);
      await check(`late ${step} of ${run.kind}`);
    }
  }
  const stillUnknown = runs.some((run) => (run.kind === "key_unreported_unknown" || run.kind === "legacy_unreported_unknown" || run.kind === "legacy_no_key") && !known.has(run.id));
  const pending = await check("end");
  if (!stillUnknown) expect(pending, `${trace}: every run's figure is known, so nothing is pending`).toBe(0);
}

describe("the ledger invariant over generated run lifecycles", () => {
  it("holds for 300 seeded lifecycles (billed = real usage, never more than the limit as an estimate, never twice, never an estimate as spent, one number everywhere)", async () => {
    for (let seed = 1; seed <= 300; seed += 1) await play(seed);
  }, 120_000);

  it("covers every kind and every late order (the generator is not lopsided)", () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 300; seed += 1) for (const run of lifecycleOf(seed).runs) seen.add(`${run.kind}:${run.late}`);
    for (const kind of KINDS) expect([...seen].some((item) => item.startsWith(`${kind}:`)), kind).toBe(true);
    for (const late of ["report", "gateway", "report_then_gateway", "gateway_then_report"]) expect([...seen].some((item) => item.endsWith(`:${late}`)), late).toBe(true);
  });
});

describe("Retry works after an estimate (UAT-22: the estimate filled the $10 limit and Retry coding was refused)", () => {
  it("a run settled at the hold's room ($9.21 of a $10.00 limit) leaves the task at its real spend, and the next run's start is allowed", async () => {
    const w = await world();
    // $0.29 really spent while planning; then the build run's key was minted, it made calls, reported nothing, and the gateway does not know it.
    const plan = await w.addRun(true);
    await w.mint(plan.id, false);
    await w.report(plan, 290_000);
    const build = await w.addRun(true);
    await w.mint(build.id, false);
    expect(await w.spend(w.taskId)).toBe(0.29);
    expect(estimatePendingMicrosOf(await w.totalRow()), "the hold's room is pending, apart").toBe(HOLD - 290_000);
    const admission = createHostedAdmission({ settings: SETTINGS, store: w.store, ledger: w.ledger, now: () => new Date(START), runStopWired: true });
    const retry = await admission.admit({ companyId: A, idempotencyKey: `${RUN_START_ACTION}:${randomUUID()}`, action: RUN_START_ACTION, projectName: "web", subject: { type: "task", id: w.taskId } });
    expect(retry, "Retry coding starts the run").toMatchObject({ allowed: true });
  });
});
