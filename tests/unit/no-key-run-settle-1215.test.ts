// NO-KEY-RUN-SETTLE (1215): an ended run with no usage report that the broker provably never issued a model key for is settled at $0 and its hold given back, never at the hold's whole room.
// The live case (beta, a REVIEW run): the key mint was refused (the run price could not be had, HTTP 503) before any model call, and about two minutes later the hold's room ($9.21) was booked as a marked
// estimate (`rovara-unflushed-estimate`), which put the task at exactly its $10.00 limit.
//
// Real in-memory store, the real ledger, holds, hosted money stop, settler, spend reader and the real `mintTaskToken`. The cases:
//   a key refused                                  -> $0 (no mark was written, so no key exists)
//   a key minted, the gateway records zero calls   -> $0 (the gateway's own complete record)
//   a key minted, calls made, nothing reported     -> today's behaviour (the hold's room as a marked estimate), or the gateway's real figure when it has one
//   a run created before keys were recorded, or an install without a model gateway -> today's behaviour (a missing mark proves nothing there)
//   settling again books nothing more
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { costPartition, companyDayKey } from "../../packages/broker/src/core/cost/ledger.js";
import { TASK_HOLD_SECONDS, holdItems, holdKey, reservationIdOf } from "../../packages/broker/src/core/cost/holds.js";
import { operationKey, taskKey, taskPointerKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHostedLedger, createHostedMoneyStop, runsOwed, unreportedSettleEntryId, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createCompanyTaskSpend } from "../../packages/broker/src/core-host/company-task-spend.js";
import { UNREPORTED_SETTLE_GRACE_MS, countUnreportedRuns, createUnreportedRunSettler } from "../../packages/broker/src/core-host/unreported-run-settle.js";
import type { GatewayRunChargesReader, RunCharges } from "../../packages/broker/src/core-host/gateway-run-charges-http.js";
import { mintTaskToken, type TaskTokenDescription } from "../../packages/broker/src/core/model-gateway/token.js";
import { KEY_RECORD_MARGIN_MS, ensureModelKeysSince, modelKeyIssueRecorder, modelKeyIssuedKey, modelKeysSinceKey } from "../../packages/broker/src/core/model-gateway/key-issues.js";
import { claimVector, signingWorld } from "../support/model-gateway.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const SETTINGS: HostedAdmissionSettings = { taskCapMicros: 10_000_000, companyDayCapMicros: 25_000_000 };
const HOLD = 9_206_115;
const v = claimVector();
const START = v.iat * 1000;
const exactMeter = {
  async price() { return null; },
  async record(entry: MeterEntry) { return { cost: { micros: Math.max(entry.usage.tokens.input, entry.reportedCost?.micros ?? 0), currency: "USD" }, source: "price-table" as const }; },
};

interface RunSpec { createdAt?: number; status?: string; workflowMode?: string }
interface WorldOptions { installRecordsKeys?: boolean; gateway?: GatewayRunChargesReader; since?: number | "none" }

async function world(options: WorldOptions = {}) {
  const clock = { now: START };
  const now = () => new Date(clock.now);
  const store = new MemoryDocumentStore();
  const ledger = createHostedLedger({ store, metering: exactMeter, now });
  const moneyStop = createHostedMoneyStop({ store, companyId: A, settings: SETTINGS, now });
  const taskId = randomUUID(), workspaceId = randomUUID();
  const reservationId = reservationIdOf(A, `task.start:${taskId}`);
  const day = now().toISOString().slice(0, 10);
  expect((await store.transact(holdItems({ companyId: A, reservationId, action: "task.start", taskId, day, micros: HOLD, capMicros: SETTINGS.companyDayCapMicros, nowSeconds: Math.floor(START / 1000), holdSeconds: TASK_HOLD_SECONDS }))).applied).toBe(true);
  await store.put({ item: { pk: costPartition(A, taskId), sk: "TOTAL", entityType: "COST_TOTAL", taskId, companyId: A, micros: 0, entries: 0, unpricedEntries: 0, holdId: reservationId } });
  await store.put({ item: { ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: A, workspaceId, admissionReservationId: reservationId } });
  await store.put({ item: { ...workspaceKey(A, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: A, orgId: A } });
  await store.put({ item: { ...taskPointerKey(A, workspaceId), entityType: "DEVELOPER_TASK_POINTER", taskId } });
  // The company's keys have been recorded since well before the run (the first key this release minted for it).
  if (options.since !== "none") await ensureModelKeysSince(store, A, () => new Date(options.since === undefined ? START - 3 * KEY_RECORD_MARGIN_MS : options.since));
  const logs: Array<Record<string, unknown>> = [];
  const settle = createUnreportedRunSettler({ store, companyId: A, moneyStop, now, log: (entry) => logs.push(entry), keysRecorded: options.installRecordsKeys ?? true, ...(options.gateway === undefined ? {} : { gatewayCharges: options.gateway }) });
  const spend = createCompanyTaskSpend({ store, companyId: A, refused: () => undefined, settle: async (id) => { await settle(id); } });
  let fence = 0;
  /** A REVIEW run that reached a machine and ended FAILED with no usage report, as on beta. */
  const addRun = async (spec: RunSpec = {}) => {
    fence += 1;
    const id = randomUUID();
    await store.put({ item: {
      ...operationKey(A, workspaceId, id), entityType: "OPERATION", id, workspaceId, companyId: A, kind: "task", workflowMode: spec.workflowMode ?? "REVIEW", status: spec.status ?? "FAILED", fence, machineId: "machine-1",
      createdAt: new Date(spec.createdAt ?? START - 700_000).toISOString(), updatedAt: new Date(START - UNREPORTED_SETTLE_GRACE_MS - 1_000).toISOString(), eventSequence: 0,
    } });
    return id;
  };
  const recorder = modelKeyIssueRecorder(store, now);
  const description = (): TaskTokenDescription => ({ companyId: A, project: v.pid, person: v.per!, payer: v.pay, taskId, step: v.stp, origin: "app", models: v.mdl });
  /** The real mint, with the install's recorder; `price` is the gateway's run price (undefined: it could not be had, so the mint is refused before any key exists). */
  const mint = async (operationId: string, price: "unavailable" | "none" = "none") => {
    const signing = signingWorld();
    return await mintTaskToken({ signer: signing.signer, issuer: v.iss, now: () => START, describer: { describe: async () => description() }, recordKeyIssued: recorder, ...(price === "unavailable" ? { runPrice: async () => undefined } : {}) }, { workspaceId, operationId, fence: 1 });
  };
  const entry = async (entryId: string) => await store.get({ pk: costPartition(A, taskId), sk: `ENTRY#${entryId}` });
  const total = async () => (await store.get({ pk: costPartition(A, taskId), sk: "TOTAL" }))?.["micros"];
  const read = async () => await spend(taskId).then((value) => value, (error: Error) => error.message);
  return { store, ledger, clock, taskId, workspaceId, reservationId, addRun, mint, entry, total, read, logs, settle, hold: () => store.get(holdKey(A, reservationId)), day: () => store.get(companyDayKey(A, day)) };
}

const complete = (micros: number, calls: number): RunCharges => ({ complete: true, actualMicros: micros, final: true, calls, indexedSinceMs: START - 86_400_000 });
const settledCases = (logs: Array<Record<string, unknown>>) => logs.filter((entry) => entry["event"] === "task_flow.unreported_run_settled").map((entry) => entry["case"]);

describe("a run the broker never issued a model key for is settled at $0", () => {
  it("the key was refused (run price unavailable): no mark is written, the run settles at $0 and the whole hold goes back", async () => {
    const w = await world();
    const id = await w.addRun();
    await expect(w.mint(id, "unavailable")).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(await w.store.get(modelKeyIssuedKey({ companyId: A, taskId: w.taskId, operationId: id })), "a refused key leaves no mark").toBeUndefined();
    expect(await w.read()).toBe(0);
    expect(await w.entry(unreportedSettleEntryId(id))).toMatchObject({ provider: "rovara-unreported-settle", modelId: "no-key", micros: 0, currency: "USD" });
    expect(await w.total()).toBe(0);
    expect(await w.hold()).toMatchObject({ state: "released", drawnMicros: 0, keptMicros: 0 });
    expect(settledCases(w.logs)).toEqual(["no_key"]);
    expect(await runsOwed(w.store, A, w.taskId), "the run now counts as booked").toBe(false);
  });

  it("the beta shape: no key, and the gateway does not know the run (404): $0, never the hold's room", async () => {
    const asked: string[] = [];
    const w = await world({ gateway: async (_company, _task, operationId) => { asked.push(operationId); return "not_served"; } });
    const id = await w.addRun();
    expect(await w.read()).toBe(0);
    expect(await w.entry(unreportedSettleEntryId(id))).toMatchObject({ modelId: "no-key", micros: 0 });
    expect(await w.entry(unreportedSettleEntryId(id))).not.toMatchObject({ provider: "rovara-unflushed-estimate" });
    expect(asked, "the gateway is asked, and has no record of the run").toEqual([id]);
    expect(await w.hold()).toMatchObject({ state: "released", drawnMicros: 0 });
  });

  it("no key recorded, but the gateway has a record of calls for the run: its real figure, never $0", async () => {
    const w = await world({ gateway: async () => complete(700_000, 2) });
    const id = await w.addRun();
    expect(await w.read()).toBe(0.7);
    expect(await w.entry(unreportedSettleEntryId(id))).toMatchObject({ modelId: "gateway-actual", micros: 700_000 });
    expect(settledCases(w.logs)).toEqual(["gateway_actual"]);
  });

  it("no key recorded and the gateway read fails: not $0 at once; the actual-figure path waits (spend stays unread)", async () => {
    const w = await world({ gateway: async () => undefined });
    const id = await w.addRun();
    expect(await w.read()).not.toBe(0);
    expect(await w.entry(unreportedSettleEntryId(id))).toBeUndefined();
  });

  it("a key was minted and the gateway records zero calls for the run: $0 from the gateway's own complete record, hold given back", async () => {
    const w = await world({ gateway: async () => complete(0, 0) });
    const id = await w.addRun();
    await w.mint(id);
    expect(await w.store.get(modelKeyIssuedKey({ companyId: A, taskId: w.taskId, operationId: id })), "the mark is written before the key is returned").toMatchObject({ operationId: id, entityType: "MODEL_KEY_ISSUED" });
    expect(await w.read()).toBe(0);
    expect(await w.entry(unreportedSettleEntryId(id))).toMatchObject({ modelId: "gateway-actual", micros: 0 });
    expect(await w.hold()).toMatchObject({ state: "released", drawnMicros: 0 });
    expect(settledCases(w.logs)).toEqual(["gateway_actual"]);
  });

  it("a key was minted, calls were made and nothing was reported: the gateway's real figure when it has one", async () => {
    const w = await world({ gateway: async () => complete(1_250_000, 3) });
    const id = await w.addRun();
    await w.mint(id);
    expect(await w.read()).toBe(1.25);
    expect(await w.entry(unreportedSettleEntryId(id))).toMatchObject({ modelId: "gateway-actual", micros: 1_250_000 });
    expect(await w.hold()).toMatchObject({ state: "released", drawnMicros: 1_250_000 });
  });

  it("a key was minted, calls may have been made, and the gateway cannot say: today's conservative estimate (the hold's room), never $0", async () => {
    const w = await world({ gateway: async () => "not_served" });
    const id = await w.addRun();
    await w.mint(id);
    expect(await w.read()).toBe(HOLD / 1_000_000);
    expect(await w.entry(unreportedSettleEntryId(id))).toMatchObject({ provider: "rovara-unflushed-estimate", modelId: "hold-estimate", micros: HOLD, chargeStatus: "estimated" });
    expect(settledCases(w.logs)).toEqual(["estimate"]);
  });

  it("a missing mark proves nothing for a run created before keys were recorded (or too soon after), for a company with no record yet, or on an install with no model gateway: today's estimate", async () => {
    const older = await world({ since: START - 700_000 - KEY_RECORD_MARGIN_MS + 1 });
    const id = await older.addRun();
    expect(await older.read()).toBe(HOLD / 1_000_000);
    expect(await older.entry(unreportedSettleEntryId(id))).toMatchObject({ provider: "rovara-unflushed-estimate", micros: HOLD });
    for (const options of [{ installRecordsKeys: false }, { since: "none" as const }]) {
      const w = await world(options);
      const other = await w.addRun();
      expect(await w.read()).toBe(HOLD / 1_000_000);
      expect(await w.entry(unreportedSettleEntryId(other))).toMatchObject({ provider: "rovara-unflushed-estimate", micros: HOLD });
    }
  });

  it("settling again books nothing more: one $0 entry, the hold released once, the day not touched twice", async () => {
    const w = await world();
    const id = await w.addRun();
    expect(await w.read()).toBe(0);
    const hold = await w.hold(), day = await w.day(), entries = (await w.store.query({ pk: costPartition(A, w.taskId), sk: { op: "beginsWith", prefix: "ENTRY#" } })).items;
    expect(await w.settle(w.taskId)).toEqual([]);
    expect(await w.read()).toBe(0);
    expect(await w.hold()).toEqual(hold);
    expect(await w.day()).toEqual(day);
    expect((await w.store.query({ pk: costPartition(A, w.taskId), sk: { op: "beginsWith", prefix: "ENTRY#" } })).items).toEqual(entries);
    expect(entries.map((item) => item["entryId"])).toEqual([unreportedSettleEntryId(id)]);
    // A worker report that arrives after all is counted on top of the $0 (never lost).
    await w.ledger.recordUsage({ companyId: A, entryId: `usage:${id}:end`, at: new Date(START).toISOString(), taskId: w.taskId, usage: { provider: "anthropic", modelId: "m", tokens: { input: 400_000, output: 0, cacheRead: 0, cacheWrite: 0 } } });
    expect(await w.total()).toBe(400_000);
  });

  it("two owed runs, the first never keyed and the second keyed with nothing the gateway can say: the $0 leaves the hold open, so the second is still counted at the hold's room (never $0)", async () => {
    const w = await world({ gateway: async () => "not_served" });
    const first = await w.addRun({ createdAt: START - 800_000 });
    const second = await w.addRun();
    await w.mint(second);
    expect(await w.read()).toBe(HOLD / 1_000_000);
    expect(await w.entry(unreportedSettleEntryId(first))).toMatchObject({ modelId: "no-key", micros: 0 });
    expect(await w.entry(unreportedSettleEntryId(second))).toMatchObject({ provider: "rovara-unflushed-estimate", modelId: "hold-estimate", micros: HOLD });
    expect(settledCases(w.logs)).toEqual(["no_key", "estimate"]);
  });

  it("the read-only count names the case", async () => {
    const w = await world();
    await w.addRun();
    expect((await countUnreportedRuns(w.store, A, [w.taskId], { keysRecorded: true })).runs).toEqual({ gateway_record: 0, no_call: 0, no_key: 1, estimate: 0 });
    expect((await countUnreportedRuns(w.store, A, [w.taskId])).runs, "without the install's word: the conservative case").toEqual({ gateway_record: 0, no_call: 0, no_key: 0, estimate: 1 });
  });
});

describe("a key never exists without its mark", () => {
  it("a mark that cannot be written refuses the key", async () => {
    const signing = signingWorld();
    const operationId = randomUUID();
    const description: TaskTokenDescription = { companyId: A, project: v.pid, person: v.per!, payer: v.pay, taskId: v.tid, step: v.stp, origin: "app", models: v.mdl };
    await expect(mintTaskToken({ signer: signing.signer, issuer: v.iss, now: () => START, describer: { describe: async () => description }, recordKeyIssued: async () => { throw new Error("store down"); } }, { workspaceId: v.ws, operationId, fence: 1 })).rejects.toThrow("store down");
  });

  it("the company's SINCE row is written once, before the first mark, and kept", async () => {
    const store = new MemoryDocumentStore();
    const clock = { now: START };
    const record = modelKeyIssueRecorder(store, () => new Date(clock.now));
    await record({ companyId: A, taskId: "t1", operationId: "op-1" });
    clock.now += 5_000;
    await modelKeyIssueRecorder(store, () => new Date(clock.now))({ companyId: A, taskId: "t1", operationId: "op-2" });
    expect(await store.get(modelKeysSinceKey(A))).toMatchObject({ entityType: "MODEL_KEYS_SINCE", companyId: A, at: new Date(START).toISOString() });
    expect(await store.get(modelKeyIssuedKey({ companyId: A, taskId: "t1", operationId: "op-2" }))).toMatchObject({ entityType: "MODEL_KEY_ISSUED" });
  });
});
