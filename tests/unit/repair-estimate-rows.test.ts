// Owner decision 5: the audited repair of the two beta estimate rows ($9.21 task a487b1ce run 59995161; $9.71 UAT-22). Real in-memory store. The repair is planned read-only, refuses on any doubt, and is written in ONE
// conditioned transaction with an audit row, so a second run does nothing.
import { describe, expect, it } from "vitest";
import { INDEX_EXPIRY_ATTRIBUTE, companyScoped, type OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { ENTRY_KEPT_SECONDS, companyDayKey, costPartition, recordPendingEstimate } from "../../packages/broker/src/core/cost/ledger.js";
import { modelKeyIssuedKey } from "../../packages/broker/src/core/model-gateway/key-issues.js";
import { applyEstimateRepair, gatewayHasNoCalls, parseArguments, planEstimateRepair } from "../../scripts/repair-estimate-rows.js";
import { COMPANY_A_ID } from "../../packages/testing/src/isolation/two-company.js";

const A = COMPANY_A_ID as OrgId;
const TASK = "a487b1ce-0000-4000-8000-000000000001", RUN = "59995161-0000-4000-8000-000000000001";
const AMOUNT = 9_206_115;
const AT = "2026-12-15T22:40:00.000Z";

/** The beta shape: the old settler booked the hold's room as spend (in the total and the day). */
async function betaRow(store = new MemoryDocumentStore()) {
  const pk = costPartition(A, TASK);
  const entryId = `usage:${RUN}:settled`;
  await store.put({ item: { pk, sk: `ENTRY#${entryId}`, entityType: "COST_ENTRY", companyId: A, taskId: TASK, entryId, provider: "rovara-unflushed-estimate", modelId: "hold-estimate", micros: AMOUNT, currency: "USD", chargeStatus: "estimated", at: AT, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(AT) / 1000) + ENTRY_KEPT_SECONDS } });
  await store.put({ item: { pk: companyScoped(A, "COST_ENTRY"), sk: entryId, entityType: "COST_ENTRY_ONCE", micros: AMOUNT, currency: "USD" } });
  await store.put({ item: { pk, sk: "TOTAL", entityType: "COST_TOTAL", companyId: A, taskId: TASK, micros: AMOUNT + 793_885, entries: 3, unpricedEntries: 0, currency: "USD", revision: 4 } });
  await store.put({ item: { ...companyDayKey(A, "2026-12-15"), entityType: "COST_DAY", usdMicros: 20_000_000, loadMicros: 20_000_000 } });
  return store;
}
const plan = (store: MemoryDocumentStore, gatewayAnswer: unknown = "not_served", expectMicros = AMOUNT) => planEstimateRepair(store, { companyId: A, taskId: TASK, runId: RUN, expectMicros, gatewayAnswer });

describe("repair of a beta estimate row of a run that never had a model key", () => {
  it("dry plan, then one transaction: the total and the day lose the estimate, the entry is resolved, the audit row says why; a second run does nothing", async () => {
    const store = await betaRow();
    const planned = await plan(store);
    expect(planned).toMatchObject({ repair: true, kind: "legacy_spend", micros: AMOUNT, day: "2026-12-15" });
    if (!planned.repair) throw new Error("planned");
    expect(await applyEstimateRepair(store, { companyId: A, taskId: TASK }, planned, () => new Date("2026-12-17T00:00:00.000Z"))).toBe(true);
    expect(await store.get({ pk: costPartition(A, TASK), sk: "TOTAL" })).toMatchObject({ micros: 793_885, revision: 5 });
    expect(await store.get(companyDayKey(A, "2026-12-15"))).toMatchObject({ usdMicros: 20_000_000 - AMOUNT, loadMicros: 20_000_000 });
    expect(await store.get({ pk: costPartition(A, TASK), sk: `ENTRY#usage:${RUN}:settled` })).toMatchObject({ micros: 0, estimatePending: false, estimateResolution: "repair_no_key", repairedFromMicros: AMOUNT });
    expect(await store.get({ pk: costPartition(A, TASK), sk: `REPAIR#usage:${RUN}:settled` })).toMatchObject({ entityType: "COST_REPAIR", fromMicros: AMOUNT, resolution: "repair_no_key" });
    expect(await plan(store)).toMatchObject({ repair: false, reason: "already resolved" });
    expect(await applyEstimateRepair(store, { companyId: A, taskId: TASK }, planned)).toBe(false);
    expect(await store.get({ pk: costPartition(A, TASK), sk: "TOTAL" })).toMatchObject({ micros: 793_885 });
  });

  it("refuses on any doubt: another amount, a key mark, a worker report, a gateway receipt, or a gateway answer with calls", async () => {
    expect(await plan(await betaRow(), "not_served", AMOUNT + 1)).toMatchObject({ repair: false, reason: "the amount is not the expected one" });
    const keyed = await betaRow();
    await keyed.put({ item: { ...modelKeyIssuedKey({ companyId: A, taskId: TASK, operationId: RUN }), companyId: A } });
    expect(await plan(keyed)).toMatchObject({ repair: false, reason: "the run had a model key" });
    for (const sk of [`ENTRY#usage:${RUN}:end`, `ENTRY#usage-checkpoint:${RUN}:1`, `ENTRY#usage-charge:${RUN}:c1`]) {
      const reported = await betaRow();
      await reported.put({ item: { pk: costPartition(A, TASK), sk, micros: 1 } });
      expect(await plan(reported), sk).toMatchObject({ repair: false, reason: "the run has a worker report or a gateway receipt" });
    }
    expect(await plan(await betaRow(), { version: 1, seen: true, complete: true, receipts: [{}] })).toMatchObject({ repair: false });
    expect(await plan(await betaRow(), null), "no evidence").toMatchObject({ repair: false });
    expect(gatewayHasNoCalls({ seen: false })).toBe(true);
  });

  it("an estimate this release booked as PENDING is only marked resolved (it was never in the total)", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingEstimate(store, { companyId: A, taskId: TASK, entryId: `usage:${RUN}:settled`, at: AT, provider: "rovara-unflushed-estimate", modelId: "hold-estimate", micros: AMOUNT });
    const planned = await plan(store);
    expect(planned).toMatchObject({ repair: true, kind: "pending" });
    if (!planned.repair) throw new Error("planned");
    expect(await applyEstimateRepair(store, { companyId: A, taskId: TASK }, planned)).toBe(true);
    expect(await store.get({ pk: costPartition(A, TASK), sk: "TOTAL" })).toMatchObject({ micros: 0, estimateMicros: 0, estimateEntries: 0 });
  });

  it("the command line needs every guard (account, amount, evidence) and writes only with --apply", () => {
    expect(parseArguments(["--table", "t", "--company", A, "--task", TASK, "--run", RUN, "--expect-micros", "9206115", "--gateway-charges", "f.json", "--expect-account", "123456789012"])).toMatchObject({ apply: false, expectMicros: AMOUNT });
    expect(typeof parseArguments(["--table", "t", "--company", A, "--task", TASK, "--run", RUN, "--gateway-charges", "f.json", "--expect-account", "123456789012"])).toBe("string");
    expect(typeof parseArguments(["--table", "t", "--company", A, "--task", TASK, "--run", RUN, "--expect-micros", "0", "--gateway-charges", "f.json", "--expect-account", "1"])).toBe("string");
  });
});
