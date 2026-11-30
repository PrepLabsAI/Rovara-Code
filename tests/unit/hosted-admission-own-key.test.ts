// OPENROUTER-LIVE PR3b (owner answer 3): a model call on the customer's OWN credential is checked after it runs, so Code's company-day and task limits stop the NEXT call instead of refusing a call whose worst case does
// not fit. The caller says the source (`ownKey`); a call Rovara pays for is reserved first, as before.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { COMPANY_DAY_CAP_REACHED, createHostedAdmission, createHostedLedger } from "../../packages/broker/src/core-host/hosted-modules.js";
import { holdKey } from "../../packages/broker/src/core/cost/holds.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { chargeReceipt } from "./charge-receipt-fixture.js";

const COMPANY: OrgId = "org_aaaaaaaaaaaaaaaaaaaa";
const TASK = "33333333-3333-4333-8333-333333333333";
const NOW = "2026-11-09T10:00:00.000Z";
const DAY = "2026-11-09";
const DAY_CAP = 2_000_000; // $2
function world() {
  const store = new MemoryDocumentStore();
  const ledger = createHostedLedger({ store, metering: { async price() { return null; }, async record() { return { cost: null, source: "unknown" }; } }, now: () => new Date(NOW) });
  const admission = createHostedAdmission({ store, ledger, settings: { taskCapMicros: 50_000_000, companyDayCapMicros: DAY_CAP }, now: () => new Date(NOW), runStopWired: true });
  const ask = (key: string, extra: Record<string, unknown>) => admission.admit({ companyId: COMPANY, action: "model.call", idempotencyKey: key, subject: { type: "task", id: TASK }, estimate: { cost: { micros: 3_000_000, currency: "USD" } }, ...extra });
  return { store, ledger, admission, ask };
}

describe("the company's day limit and a call on the customer's own key", () => {
  it("a call whose worst case ($3) passes the day ($2) is refused when Rovara pays, and runs when the customer's own key pays (it holds one micro)", async () => {
    const w = world();
    const rovara = await w.ask("rovara-call", {});
    expect(rovara).toMatchObject({ allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED });
    const own = await w.ask("own-call", { ownKey: true });
    expect(own.allowed).toBe(true);
    if (!own.allowed) throw new Error("refused");
    expect(await w.store.get(holdKey(COMPANY, own.reservationId!))).toMatchObject({ state: "open", heldMicros: 1 });
  });

  it("once the day's SPEND has passed its limit the next own-key call is refused, and a raised limit lets it through at once", async () => {
    const w = world();
    const first = await w.ask("own-1", { ownKey: true });
    if (!first.allowed) throw new Error("refused");
    // The call really cost $3 (above the day's $2): booked from its receipt, the hold given back.
    await w.ledger.applyChargeReceipt(chargeReceipt({ companyId: COMPANY, taskId: TASK, callId: "own-1", occurredAt: NOW, recordedAt: NOW, accountingDay: DAY, accountingMonth: "2026-11", status: "final", reason: "reported_cost", amountMicros: { state: "available", value: 3_000_000 }, providerCostMicros: { state: "available", value: 3_000_000 } }));
    await w.admission.release(first.reservationId!);
    const next = await w.ask("own-2", { ownKey: true });
    expect(next).toMatchObject({ allowed: false, code: "company_day_cap" });
    const raised = createHostedAdmission({ store: w.store, ledger: w.ledger, settings: { taskCapMicros: 50_000_000, companyDayCapMicros: 10_000_000 }, now: () => new Date(NOW), runStopWired: true });
    expect((await raised.admit({ companyId: COMPANY, action: "model.call", idempotencyKey: "own-3", subject: { type: "task", id: TASK }, ownKey: true })).allowed).toBe(true);
  });

  it("only a model call can say it: a task start on the same request is still reserved first", async () => {
    const w = world();
    const start = await w.admission.admit({ companyId: COMPANY, action: "task.start", idempotencyKey: "start", subject: { type: "task", id: TASK }, estimate: { cost: { micros: 3_000_000, currency: "USD" } }, ownKey: true });
    expect(start).toMatchObject({ allowed: false });
  });
});
