// PRICING-CODE-A PR5 Opus money review: the missing-usage path end to end (the hosted way a call "waiting for usage" reaches the ledger), and the lost-run settle against a held call.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AdmissionRequest, MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { UNKNOWN_CALL_HOLD_MICROS, createHostedAdmission, createHostedLedger, createHostedMoneyStop, workerBookedMicros, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";
import { CHECKPOINT_ENTRY_PREFIX, createUsageBooking } from "../../packages/broker/src/core-host/usage-booking.js";
import { companyDayKey, costPartition, estimatedTaskSpend } from "../../packages/broker/src/core/cost/ledger.js";
import { readDayLoad } from "../../packages/broker/src/core/cost/holds.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const DAY = "2026-11-15";
const NOW = new Date(`${DAY}T10:00:00.000Z`);
const SETTINGS: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 25_000_000 };
/** Charges exactly `input` tokens' count in micros, or the reported cost when higher (as the hosted meter does). */
const meter = { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: Math.max(e.usage.tokens.input, e.reportedCost?.micros ?? 0), currency: "USD" }, source: "price-table" as const }; } };

function setup() {
  const store = new MemoryDocumentStore();
  const now = () => NOW;
  const ledger = createHostedLedger({ store, metering: meter, now });
  const admission = createHostedAdmission({ settings: SETTINGS, store, ledger, now, runStopWired: true });
  const booking = createUsageBooking({ store, metering: meter, now });
  const start = async (taskId: string) => {
    const staged = await admission.stage({ companyId: A, idempotencyKey: `task.start:${taskId}`, action: "task.start", subject: { type: "task", id: taskId }, taskStart: { workflow: true, path: "FULL", pathFrom: "request" } } as unknown as AdmissionRequest);
    if (!staged.decision.allowed) throw new Error("start refused");
    expect((await store.transact([...staged.items])).applied).toBe(true);
    return staged.decision.reservationId!;
  };
  const report = (taskId: string, entryId: string, input: number, missing: number) =>
    booking.bookUsageReport({ companyId: A, taskId, entryId, at: NOW.toISOString(), payload: { provider: "anthropic", modelId: "m", tokens: { input, output: 0, cacheRead: 0, cacheWrite: 0 }, usageMissingCalls: missing } });
  return { store, ledger, admission, start, report };
}

describe("a worker report with calls still waiting for usage (the hosted missing-usage path)", () => {
  it("counts each waiting call at the hold, keeps the day readable and admits the next start; nothing is booked as dollars", async () => {
    const s = setup();
    const task = randomUUID();
    await s.report(task, `usage:${randomUUID()}:a`, 0, 2);
    expect(await s.store.get(companyDayKey(A, DAY))).toMatchObject({ usdMicros: 0, uncountedEntries: 0, heldUnknownEntries: 2 });
    expect(await readDayLoad(s.store, A, DAY)).toBe(2 * UNKNOWN_CALL_HOLD_MICROS);
    const cost = await s.ledger.taskCost(A, task);
    // Dollars booked (what any bill reads) stay the priced floor: the hold is a separate, estimated figure.
    expect(cost).toMatchObject({ micros: 0, unpricedEntries: 2, heldUnknownEntries: 2, heldUnknownMicros: 2 * UNKNOWN_CALL_HOLD_MICROS });
    expect(estimatedTaskSpend(cost)).toEqual({ micros: 2 * UNKNOWN_CALL_HOLD_MICROS, unknown: false, estimated: true });
    const next = await s.admission.admit({ companyId: A, idempotencyKey: "next", action: "task.start", subject: { type: "task", id: randomUUID() }, taskStart: { workflow: true, path: "QUICK" } } as unknown as AdmissionRequest);
    expect(next.allowed).toBe(true);
  });

  // REVIEW FINDING F1 (fixed): a lost run's gateway settle subtracts what the total already holds for the run, the worker's priced bookings AND the calls it counted at the hold (the gateway's actual figure includes
  // those calls too), so a held missing call is not counted again. The worker figure above the gateway's stays (over-counting is the safe side): the total is the larger of the gateway's actual and what the
  // worker's bookings and holds already come to.
  it("a lost run settled from the gateway does not count a held missing call twice", async () => {
    const s = setup();
    const task = randomUUID(), op = randomUUID();
    const hold = await s.start(task);
    await s.report(task, `${CHECKPOINT_ENTRY_PREFIX}:${op}:abc`, 1_500_000, 1);
    const stop = createHostedMoneyStop({ store: s.store, companyId: A, settings: SETTINGS, now: () => NOW });
    await stop.settleFromGateway!(hold, { operationId: op, taskId: task }, { actualMicros: 3_250_000, final: true });
    // Priced 1.5 + the held missing call 1.0 + what the gateway's actual adds beyond both (0.75) = the gateway's 3.25, not 4.25.
    expect(estimatedTaskSpend(await s.ledger.taskCost(A, task)).micros).toBe(3_250_000);
  });

  it("when the gateway's actual is below what the worker's bookings and the hold already come to, the larger stays (never under-counted)", async () => {
    const s = setup();
    const task = randomUUID(), op = randomUUID();
    const hold = await s.start(task);
    await s.report(task, `${CHECKPOINT_ENTRY_PREFIX}:${op}:abc`, 1_500_000, 1);
    const stop = createHostedMoneyStop({ store: s.store, companyId: A, settings: SETTINGS, now: () => NOW });
    await stop.settleFromGateway!(hold, { operationId: op, taskId: task }, { actualMicros: 2_250_000, final: true });
    expect(estimatedTaskSpend(await s.ledger.taskCost(A, task)).micros).toBe(2_500_000);
  });

  it("the entry of a call counted at the hold notes the amount, and the worker's booked figure for the run includes it", async () => {
    const s = setup();
    const task = randomUUID(), op = randomUUID();
    await s.report(task, `usage:${op}:a`, 0, 2);
    const rows = (await s.store.query({ pk: costPartition(A, task), sk: { op: "beginsWith", prefix: "ENTRY#usage:" }, limit: 10 })).items;
    expect(rows.map((r) => r["heldMicros"])).toEqual([2 * UNKNOWN_CALL_HOLD_MICROS]);
    expect(await workerBookedMicros(s.store, A, task, op)).toBe(2 * UNKNOWN_CALL_HOLD_MICROS);
  });
});
