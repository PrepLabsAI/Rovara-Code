// KEEP-GUARD for the company's own records (COMPANY-MOVE): after the move the limits, AI choice, lessons switch and the install pause live in the gateway's company-records table, so the owner's backup must hold them and
// `check` must fail when one is lost. The export is read-only (Get and Query only), holds nothing of another company, and says "absent" for the pause as a fact. A Cloud row that names another company is exported by key
// (never its values) so the company move can refuse that company.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StoredDocument } from "@agentx/contracts";
import { compareSnapshots } from "../../scripts/keep-guard/check.js";
import { runExport, takeSnapshot } from "../../scripts/keep-guard/export.js";
import { dynamoReader } from "../../scripts/keep-guard/rows.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { A, B, ISSUER, fakeDocumentClient, world } from "../support/keep-guard-world.js";

const partition = (who: string) => `CO#${JSON.stringify([ISSUER, who])}`;
const limit = (who: string, sk: string, amountMicros: number) => ({ pk: partition(who), sk, v: 1, id: `lim_${"a".repeat(20)}`, scope: { kind: "company" }, period: "month", amountMicros, version: 1, createdAt: "t", updatedAt: "t", updatedBy: "p" });

async function recordsWorld(extra: Array<Record<string, unknown>> = []) {
  const w = await world();
  const records = new MemoryDocumentStore();
  for (const item of [limit(A, "LIMIT#d#company#month", 5), limit(A, "LIMIT#o#project#web#month", 7), { pk: partition(A), sk: "AI_SOURCE", companyId: A, source: "rovara", version: 1 }, { pk: partition(A), sk: "LEARNING_SWITCH", companyId: A, on: true, version: 1 }, limit(B, "LIMIT#d#company#month", 99), ...extra]) await records.put({ item: item as StoredDocument });
  const options = { ...w.options, companyRecordsTable: "records-table", companyRecordsIssuer: ISSUER };
  const connections = { ...w.connections, companyRecords: dynamoReader(fakeDocumentClient(records, w.recorder), "records-table") };
  return { w, records, options, connections };
}

describe("the export of the company's own records", () => {
  it("holds this company's limits, AI choice and lessons switch, nothing of another company, and the pause as a fact (absent here); it only reads", async () => {
    const { w, options, connections } = await recordsWorld();
    const { manifest, snapshot } = await runExport(connections, { ...options, out: join(mkdtempSync(join(tmpdir(), "keep-guard-records-")), "out") });
    expect(snapshot.companyRecords.map((row) => [row.kind, row.sk])).toEqual([["COMPANY_AI_SOURCE", "AI_SOURCE"], ["COMPANY_LEARNING_SWITCH", "LEARNING_SWITCH"], ["COMPANY_LIMIT", "LIMIT#d#company#month"], ["COMPANY_LIMIT", "LIMIT#o#project#web#month"], ["COMPANY_RECORDS_PAUSE", "SETTING"]].sort((a, b) => (a[1]! < b[1]! ? -1 : 1)) as never);
    expect(JSON.stringify(snapshot.companyRecords)).not.toContain(partition(B));
    expect(manifest.counts["COMPANY_LIMIT"]).toBe(2);
    expect(w.scanned()).toBe(0);
  });

  it("a record lost, a limit changed by an admin or a pause that appears: a lost record fails the check, the others are changes by a person", async () => {
    const { records, options, connections } = await recordsWorld();
    const before = await takeSnapshot(connections, options);
    await records.put({ item: { ...limit(A, "LIMIT#d#company#month", 6), version: 2 } });
    await records.put({ item: { pk: "INSTALL#ROVARA_AI", sk: "SETTING", enabled: false, version: 1 } });
    const changed = compareSnapshots(before, await takeSnapshot(connections, options));
    expect(changed.failures).toEqual([]);
    expect([...new Set(changed.changedByAPerson.map((finding) => finding.sk))].sort()).toEqual(["LIMIT#d#company#month", "SETTING"]);
    await records.delete({ key: { pk: partition(A), sk: "LIMIT#o#project#web#month" } });
    const lost = compareSnapshots(before, await takeSnapshot(connections, options));
    expect(lost.pass).toBe(false);
    expect(lost.failures.map((finding) => `${finding.table} ${finding.sk}`)).toEqual(["company-records LIMIT#o#project#web#month"]);
  });
});

describe("the gateway's own reachable-models records (C-DISCOVER)", () => {
  const snapshotItem = (who: string, takenAt: number) => ({ pk: partition(who), sk: "REACHABLE#models", v: 1, companyId: who, takenAt, snapshot: "{}" });
  const budgetItem = (who: string, checks: number) => ({ pk: partition(who), sk: "REACHABLE#budget", v: 1, companyId: who, day: "2026-12-07", checks, micros: checks * 1000, failedAt: 5 });
  it("are exported as their own kinds, rewritten by the gateway at every refresh and check as an allowed move, and a deleted one still fails the check", async () => {
    const { records, options, connections } = await recordsWorld([snapshotItem(A, 1), budgetItem(A, 3)]);
    const before = await takeSnapshot(connections, options);
    expect(before.companyRecords.filter((row) => row.kind.startsWith("COMPANY_REACHABLE")).map((row) => [row.kind, row.sk])).toEqual([["COMPANY_REACHABLE_BUDGET", "REACHABLE#budget"], ["COMPANY_REACHABLE_MODELS", "REACHABLE#models"]]);
    await records.put({ item: snapshotItem(A, 2) });
    await records.put({ item: budgetItem(A, 9) });
    const moved = compareSnapshots(before, await takeSnapshot(connections, options));
    expect(moved.failures).toEqual([]);
    expect(moved.changedByAPerson).toEqual([]);
    expect(moved.moved).toBeGreaterThan(0);
    await records.delete({ key: { pk: partition(A), sk: "REACHABLE#budget" } });
    const lost = compareSnapshots(before, await takeSnapshot(connections, options));
    expect(lost.failures.map((finding) => `${finding.kind} ${finding.sk}`)).toEqual(["COMPANY_REACHABLE_BUDGET REACHABLE#budget"]);
  });
});

describe("a Cloud row that names another company", () => {
  it("is exported by key and kind only (never its values), so the company move can refuse that company", async () => {
    const w = await world();
    const pk = `COMPANY#${A}`;
    await w.cloud.put({ item: { pk, sk: "SPEND_LIMIT#PROJECT#web", companyId: B, kind: "project_month", id: "web", monthlyUsdMicros: 123_456_789, version: 1 } });
    const snapshot = await takeSnapshot(w.connections, w.options);
    const left = snapshot.companies.filter((row) => row.kind === "CLOUD_LEFT_OUT");
    expect(left.map((row) => [row.pk, row.sk, row.attrs])).toContainEqual([pk, "SPEND_LIMIT#PROJECT#web", { was: "CLOUD_SPEND_LIMIT" }]);
    expect(JSON.stringify(left)).not.toContain("123456789");
  });
});
