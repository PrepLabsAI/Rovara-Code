// Review of pricing PR 13 (PRICING-CODE-B-1202-OPUS). Paths the first test did not walk:
//  - the broker's run-start gate (`run.start`, the per-run stop before a model run is dispatched) refuses while the staff emergency stop is on, and admits with the stop off even when the company's day is far past
//    the old $25 (nothing reads the day);
//  - a start hold released at its (now 2 h) expiry can never race a booking that is drawing it: the drawdown and the close are both conditioned on the hold's `drawnMicros`, so whichever commits second is refused
//    and re-read, and a released hold is never drawn.
import { describe, expect, it } from "vitest";
import type { AdmissionRequest, MeterEntry, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { companyDayKey, costPartition } from "../../packages/broker/src/core/cost/ledger.js";
import { closeHold, createLedgerHolds, holdKey, openHoldRoom, TASK_HOLD_SECONDS } from "../../packages/broker/src/core/cost/holds.js";
import { RUN_START_ACTION } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { createHostedAdmission, createHostedLedger, type HostedAdmissionSettings } from "../../packages/broker/src/core-host/hosted-modules.js";

const ORG = "org_staging0000000000001" as OrgId;
const NOW = new Date("2026-11-15T10:00:00.000Z");
const TASK = "00000000-0000-4000-8000-000000000001";
const OFF: HostedAdmissionSettings = { taskCapMicros: 5_000_000, companyDayCapMicros: 0 };
const STOPPED: HostedAdmissionSettings = { ...OFF, emergencyStop: true };
const meter = { async price() { return null; }, async record(e: MeterEntry) { return { cost: { micros: e.usage.tokens.input, currency: "USD" }, source: "price-table" as const }; } };

function setup(settings: HostedAdmissionSettings) {
  const store = new MemoryDocumentStore();
  const now = () => NOW;
  const ledger = createHostedLedger({ store, metering: meter, now });
  return { store, ledger, now, admission: createHostedAdmission({ settings, store, ledger, now, runStopWired: true }) };
}
const runStart = (): AdmissionRequest => ({ companyId: ORG, idempotencyKey: "run:1", action: RUN_START_ACTION, subject: { type: "task", id: TASK } } as AdmissionRequest);
const start = (): AdmissionRequest => ({ companyId: ORG, idempotencyKey: `task.start:${TASK}:1`, action: "task.start", subject: { type: "task", id: TASK }, taskStart: { workflow: true, path: "FULL", pathFrom: "request" } } as AdmissionRequest);

describe("emergency stop at the run-start gate", () => {
  it("stop on: a model run is not dispatched; stop off: it is, with the day far past the old $25", async () => {
    const stopped = setup(STOPPED);
    expect(await stopped.admission.admit(runStart())).toMatchObject({ allowed: false, code: "company_day_cap" });
    const off = setup(OFF);
    await off.store.put({ item: { ...companyDayKey(ORG, "2026-11-15"), entityType: "COST_DAY", companyId: ORG, day: "2026-11-15", usdMicros: 90_000_000, entries: 9, uncountedEntries: 0, loadMicros: 90_000_000, reservedMicros: 0 } });
    expect(await off.admission.admit(runStart())).toEqual({ allowed: true });
  });
});

describe("start hold expiry (2 h) against a booking drawing it", () => {
  it("a close and a drawdown planned on the same hold state cannot both commit; a released hold is never drawn", async () => {
    const w = setup(OFF);
    const admitted = await w.admission.admit(start());
    expect(admitted).toMatchObject({ allowed: true });
    const reservationId = (admitted as { reservationId: string }).reservationId;
    const hold = await w.store.get(holdKey(ORG, reservationId));
    expect(hold?.["expiresAt"]).toBe(Math.floor(NOW.getTime() / 1000) + TASK_HOLD_SECONDS);
    const room = await openHoldRoom(w.store, reservationId);
    expect(room).toBeGreaterThan(0);

    // A booking plans to draw 1 micro from the open hold (as the ledger does), then the sweep releases the hold before the booking commits.
    const total = await w.store.get({ pk: costPartition(ORG, TASK), sk: "TOTAL" });
    const planned = await createLedgerHolds(w.store).drawdown({ companyId: ORG, taskId: TASK, total, usdMicros: 1 });
    expect(planned.items.length).toBe(1);
    await closeHold(w.store, reservationId, { kind: "release" }, w.now);
    expect((await w.store.transact(planned.items)).applied).toBe(false);
    expect(await openHoldRoom(w.store, reservationId)).toBe(0);
    // The day gave back the whole hold once and holds nothing for it.
    const day = await w.store.get(companyDayKey(ORG, "2026-11-15"));
    expect(day).toMatchObject({ reservedMicros: 0, loadMicros: 0 });
    // A drawdown planned after the release takes nothing.
    const after = await createLedgerHolds(w.store).drawdown({ companyId: ORG, taskId: TASK, total, usdMicros: 1 });
    expect(after.items).toEqual([]);
  });
});
