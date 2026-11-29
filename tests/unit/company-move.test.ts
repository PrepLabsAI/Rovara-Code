// COMPANY-MOVE part A, the operator copy of a company's settings from a KEEP-GUARD export into Code's records, and its check. What the owner relies on: the copy never turns something the old readers refused into "no limit",
// "no rules" or "Rovara's AI on"; a side limit that would go back to a default that spends more is named and needs the owner's go; a record a person changed through the routes is never overwritten; a second run changes
// nothing; the pilot's rules keep counting from the version they had; the check fails when anything differs, including the install pause. Nothing printed holds an amount or a rule's words.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { CompanyRecords, limitSortKey } from "../../packages/model-gateway/src/company-records.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { COPY_BY, copyCompany, main, mapCompanyRows, renderPlan, resolveTargets, sideLimitRisk, verifyCompany, type CopyDeps, type Plan } from "../../scripts/company-move.js";
import type { Row } from "../../scripts/keep-guard/rows.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const ISS = "https://install.example/v1/auth";
const CID = `org_${"a".repeat(20)}`;
const PK = `COMPANY#${CID}`;
const PERSON = "cd".repeat(32);
const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const AUDIT = "audit@example.test";
void AUDIT;
const row = (kind: string, pk: string, sk: string, attrs: Record<string, unknown>): Row => ({ pk, sk, kind, entityType: kind, attrs });
const budgets = { companyMonthlyUsdMicros: 50_000_000, memberMonthlyUsdMicros: 10_000_000, projectMonthlyUsdMicros: 20_000_000, taskUsdMicros: 2_000_000 };
const settings = (overrides: { budgets?: Record<string, unknown>; instructions?: unknown; gates?: unknown; version?: unknown; companyId?: unknown } = {}) =>
  row("CLOUD_SETTINGS", PK, "SETTINGS", { companyId: overrides.companyId ?? CID, version: overrides.version ?? 7, settings: { budgets: overrides.budgets ?? budgets, instructions: overrides.instructions ?? [{ text: "Write tests first.", priority: "required" }], featureGates: overrides.gates ?? { lessons: true } } });
const override = (prefix: string, kind: string, id: string, amount: unknown, extra: Record<string, unknown> = {}) => row("CLOUD_SPEND_LIMIT", PK, `${prefix}${id}`, { companyId: CID, kind, id, monthlyUsdMicros: amount, version: 1, updatedAt: "2026-11-01T00:00:00.000Z", updatedBy: "someone", ...extra });
const absent = row("CLOUD_INSTALL_PAUSE", "INSTALL#ROVARA_AI", "SETTING", { absent: true });
const pilot = (): Row[] => [settings(), absent,
  row("CLOUD_AGENT_AI", PK, "AGENT_AI", { companyId: CID, source: "bedrock_byo", fallback: ["rovara"], version: 2, updatedAt: "t", updatedBy: "admin" }),
  override("SPEND_LIMIT#PROJECT#", "project_month", "web", 5_000_000), override("SPEND_LIMIT#PERSON#", "person_month", PERSON, 1_000_000)];

describe("mapCompanyRows: read as the old readers read it", () => {
  it("maps a pilot-shaped export to its records, and says nothing is refused", () => {
    const plan = mapCompanyRows(pilot(), CID);
    expect(plan.refusals).toEqual([]);
    expect(plan.limits.map((limit) => [limitSortKey(limit.target), limit.amountMicros])).toEqual([
      ["LIMIT#d#company#month", 50_000_000], ["LIMIT#d#each_task#task", 2_000_000], ["LIMIT#d#person#month", 10_000_000], ["LIMIT#d#project#month", 20_000_000],
      [`LIMIT#o#person#${PERSON}#month`, 1_000_000], ["LIMIT#o#project#web#month", 5_000_000],
    ]);
    expect(plan).toMatchObject({ ai: { source: "bedrock_byo", fallback: ["rovara"] }, learningOn: true, rules: { version: 7, rules: [{ text: "Write tests first." }] }, pause: "absent" });
  });

  it("null budgets are no limit of that kind; a company with no company limit gets no company row, as the old reader refused it", () => {
    const plan = mapCompanyRows([settings({ budgets: { ...budgets, companyMonthlyUsdMicros: null, projectMonthlyUsdMicros: null, taskUsdMicros: null } }), absent], CID);
    expect(plan.refusals).toEqual([]);
    expect(plan.limits.map((limit) => limitSortKey(limit.target))).toEqual(["LIMIT#d#person#month"]);
  });

  it.each([
    ["a budget field is missing", { companyMonthlyUsdMicros: 5, memberMonthlyUsdMicros: null, projectMonthlyUsdMicros: null }],
    ["a budget is negative", { ...budgets, taskUsdMicros: -1 }],
    ["a budget is a string", { ...budgets, projectMonthlyUsdMicros: "20" }],
    ["a budget is over the ceiling", { ...budgets, companyMonthlyUsdMicros: 1_000_000_000_001 }],
    ["a budget is fractional", { ...budgets, memberMonthlyUsdMicros: 1.5 }],
    ["the learning limit is garbled", { ...budgets, learningMonthlyUsdMicros: "x" }],
  ])("%s: the company is NOT copied and the reason is named (never 'no limit')", (_name, bad) => {
    const plan = mapCompanyRows([settings({ budgets: bad }), absent], CID);
    expect(plan.refusals.length).toBeGreaterThan(0);
  });

  it.each([
    ["settings of another company", () => settings({ companyId: "org_other" })],
    ["rules that are not a list", () => settings({ instructions: "do it" })],
    ["a rule with an unknown priority", () => settings({ instructions: [{ text: "x", priority: "must" }] })],
    ["a rule with an extra member", () => settings({ instructions: [{ text: "x", priority: "required", extra: 1 }] })],
    ["rules over the size limit", () => settings({ instructions: Array.from({ length: 31 }, () => ({ text: "x", priority: "required" })) })],
    ["a settings version that is not a number", () => settings({ version: "7" })],
  ])("%s: the company is NOT copied", (_name, make) => {
    expect(mapCompanyRows([make(), absent], CID).refusals.length).toBeGreaterThan(0);
  });

  it("an override that does not read, or an AI choice that does not read, is a named refusal and is never dropped", () => {
    for (const bad of [override("SPEND_LIMIT#PROJECT#", "project_month", "web", -5), override("SPEND_LIMIT#PROJECT#", "project_month", "web", 5, { version: 0 }), override("SPEND_LIMIT#PROJECT#", "person_month", "web", 5), override("SPEND_LIMIT#PERSON#", "person_month", "short", 5), override("SPEND_LIMIT#PROJECT#", "project_month", "web", 5, { companyId: "org_other" })]) {
      expect(mapCompanyRows([settings(), absent, bad], CID).refusals, JSON.stringify(bad.attrs)).toEqual(["a spending-limit override does not read"]);
    }
    expect(mapCompanyRows([settings(), absent, row("CLOUD_AGENT_AI", PK, "AGENT_AI", { companyId: CID, source: "mystery" })], CID).refusals).toEqual(["the AI choice does not read"]);
    expect(mapCompanyRows([settings(), absent, row("CLOUD_AGENT_AI", PK, "AGENT_AI", { companyId: CID, source: "rovara", fallback: ["rovara"] })], CID).refusals).toEqual(["the AI choice does not read"]);
  });

  it("the old backfill's Bedrock row is not a choice (no record, no refusal); an export that says nothing about the pause is refused", () => {
    const backfill = row("CLOUD_AGENT_AI", PK, "AGENT_AI", { companyId: CID, source: "bedrock_byo", version: 1, updatedBy: "backfill:2026-11" });
    const plan = mapCompanyRows([settings(), absent, backfill], CID);
    expect(plan.refusals).toEqual([]);
    expect(plan.ai).toBeUndefined();
    expect(mapCompanyRows([settings()], CID).refusals).toEqual(["the export says nothing about the install pause; take a fresh export"]);
    expect(mapCompanyRows([settings(), row("CLOUD_INSTALL_PAUSE", "INSTALL#ROVARA_AI", "SETTING", { enabled: false })], CID).pause).toEqual({ enabled: false });
    expect(mapCompanyRows([settings(), row("CLOUD_INSTALL_PAUSE", "INSTALL#ROVARA_AI", "SETTING", { enabled: "no" })], CID).refusals).toEqual(["the install pause does not read"]);
  });
});

describe("rows the export left out", () => {
  it.each([["a spending-limit override", "SPEND_LIMIT#PROJECT#web", "CLOUD_SPEND_LIMIT"], ["the AI choice", "AGENT_AI", "CLOUD_AGENT_AI"], ["the settings", "SETTINGS", "CLOUD_SETTINGS"]])("%s that names another company is a refusal of this company, never 'no limit' (the old gateway refused the calls it governed)", (_name, sk, was) => {
    const plan = mapCompanyRows([...pilot(), row("CLOUD_LEFT_OUT", PK, sk, { was })], CID);
    expect(plan.refusals).toEqual([`a Cloud row (${was}) names another company`]);
    expect(renderPlan(plan)[0]).toBe(`company ${CID}: NOT COPIED`);
  });
});

describe("the issuer and the table names come from the deployed stacks", () => {
  const stacks = (gateway: Record<string, string>, control: Record<string, string> = { StateTableName: "state-table" }): Parameters<typeof resolveTargets>[1] => (args) => {
    const outputs = args[args.indexOf("--stack-name") + 1] === "gateway-stack" ? gateway : control;
    return { Stacks: [{ Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
  };
  const given = { "--profile": ["p"], "--region": ["r"], "--gateway-stack": ["gateway-stack"] };
  const good = { Issuer: ISS, CompanyRecordsTableName: "records-table" };

  it("reads all three from the stacks, and a value typed beside them must equal the stack's (an issuer one character off would write a partition the gateway never reads)", () => {
    expect(resolveTargets(given, stacks(good))).toEqual({ issuer: ISS, recordsTable: "records-table", stateTable: "state-table" });
    expect(resolveTargets({ ...given, "--issuer": [ISS], "--records-table": ["records-table"], "--state-table": ["state-table"] }, stacks(good)).issuer).toBe(ISS);
    expect(() => resolveTargets({ ...given, "--issuer": [`${ISS}/`] }, stacks(good))).toThrow(/--issuer .* is not the stack's/u);
    expect(() => resolveTargets({ ...given, "--state-table": ["other"] }, stacks(good))).toThrow(/--state-table other is not the stack's state-table/u);
    expect(() => resolveTargets({ ...given, "--records-table": ["other"] }, stacks(good))).toThrow(/--records-table/u);
  });

  it("refuses when a stack does not name them (a gateway released without the company records), or the gateway stack is not named", () => {
    expect(() => resolveTargets(given, stacks({ Issuer: ISS }))).toThrow(/do not name/u);
    expect(() => resolveTargets(given, stacks(good, {}))).toThrow(/do not name/u);
    expect(() => resolveTargets({ "--profile": ["p"], "--region": ["r"] }, stacks(good))).toThrow("--gateway-stack is required");
  });
});

describe("the side limits (reset to their defaults, not copied)", () => {
  const side = (...rows: Row[]) => mapCompanyRows([settings({ budgets: { ...budgets, learningMonthlyUsdMicros: 20_000_000 } }), absent, ...rows], CID);
  it("each is named as at-or-above its default, below it, or zero; a zero or below-default one is a risk the owner confirms; amounts are never printed", () => {
    const calm = side(override("SPEND_LIMIT#UPKEEP#", "upkeep_month", "web", 25_000_000), override("SPEND_LIMIT#ANSWERS#", "answers_month", CID, 30_000_000));
    expect(calm.sideLimits.map((limit) => limit.state)).toEqual(["at_or_above_default", "at_or_above_default", "at_or_above_default"]);
    expect(sideLimitRisk(calm)).toBe(false);
    const zero = side(override("SPEND_LIMIT#UPKEEP#", "upkeep_month", "web", 0));
    expect(zero.sideLimits).toContainEqual({ name: "upkeep", id: "web", state: "zero" });
    expect(sideLimitRisk(zero)).toBe(true);
    expect(sideLimitRisk(side(override("SPEND_LIMIT#ANSWERS#", "answers_month", CID, 1)))).toBe(true);
    const text = renderPlan(zero).join("\n");
    expect(text).toContain("RESET to default (not copied): upkeep web is zero");
    expect(text).not.toMatch(/50000000|5000000|2000000|Write tests/u);
  });

  it("--apply refuses while a side limit is below its default or zero unless the owner's go for the reset is named; a dry run only prints", async () => {
    const dir = mkdtempSync(join(tmpdir(), "company-move-"));
    const rows = [settings(), absent, override("SPEND_LIMIT#UPKEEP#", "upkeep_month", "web", 0)];
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ options: { company: CID } }));
    writeFileSync(join(dir, "companies-rows.jsonl"), rows.map((entry) => JSON.stringify(entry)).join("\n"));
    const lines: string[] = [];
    expect(await main(["copy", "--export", dir], (line) => lines.push(line))).toBe(0);
    expect(lines.at(-1)).toBe("dry run: nothing written");
    lines.length = 0;
    expect(await main(["copy", "--export", dir, "--apply"], (line) => lines.push(line))).toBe(2);
    expect(lines.at(-1)).toMatch(/^REFUSED: a side limit is below its default or zero; give --side-limit-reset-go/u);
    lines.length = 0;
    // with the go named, it moves on to needing a profile (nothing is written without one)
    expect(await main(["copy", "--export", dir, "--apply", "--side-limit-reset-go", "owner-2026-11-29"], (line) => lines.push(line))).toBe(1);
    expect(lines.at(-1)).toBe("error: --profile is required");
  });
});

function world() {
  const wire = new WireDynamo(["records"]);
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
  const records = new CompanyRecords(db, "records", () => NOW);
  const store = new MemoryDocumentStore();
  const events: Array<{ action: string; eventId: string }> = [];
  const audit = { stage: () => [], record: async (event: { action: string; eventId: string }) => { events.push(event); } };
  const deps: CopyDeps = { records, rules: { store, audit: audit }, audit: audit, issuer: ISS, now: () => NOW };
  return { wire, db, records, store, events, deps };
}
const plan = (): Plan => mapCompanyRows(pilot(), CID);

describe("copyCompany", () => {
  it("writes every record, starts the rules at the version Cloud had, audits each record, and a second run changes nothing", async () => {
    const w = world();
    const first = await copyCompany(w.deps, plan(), "run1");
    expect(first.refused).toEqual([]);
    expect(first.written).toEqual(expect.arrayContaining(["LIMIT#d#company#month", "LIMIT#o#project#web#month", "AI_SOURCE", "LEARNING_SWITCH", "COMPANY_RULES"]));
    expect(first.written).not.toContain("INSTALL#ROVARA_AI");
    expect(w.events.filter((event) => event.action === "company.records_copied").length).toBeGreaterThanOrEqual(8);
    expect(await w.records.readLimit(ISS, CID, { kind: "company", period: "month" })).toMatchObject({ state: "live", row: { amountMicros: 50_000_000, updatedBy: COPY_BY, version: 1 } });
    const { readCompanyRules } = await import("../../packages/broker/src/core/company-records/rules.js");
    expect(await readCompanyRules(w.store, CID)).toMatchObject({ version: 7, rules: [{ text: "Write tests first." }] });
    const writes = w.wire.calls.filter((call) => call.operation !== "GetItem" && call.operation !== "Query").length;
    const second = await copyCompany(w.deps, plan(), "run2");
    expect([second.written, second.refused]).toEqual([[], []]);
    expect(w.wire.calls.filter((call) => call.operation !== "GetItem" && call.operation !== "Query").length).toBe(writes);
  });

  it("a record a person changed through the routes is refused and left as the person set it; one still the copy's own is brought to the export; one that left the export is removed", async () => {
    const w = world();
    await copyCompany(w.deps, plan(), "run1");
    const company = { kind: "company", period: "month" } as const;
    // a person lowers the company limit through the routes
    await w.records.writeLimits({ iss: ISS, cid: CID, by: "person-1", requestId: "route-0000001", changes: [{ target: company, amountMicros: 1, expectedVersion: 1 }] });
    const changed = mapCompanyRows([settings({ budgets: { ...budgets, projectMonthlyUsdMicros: 21_000_000 } }), absent, ...pilot().slice(2).filter((entry) => !entry.sk.endsWith("web"))], CID);
    const report = await copyCompany(w.deps, changed, "run3");
    expect(report.refused).toEqual(["LIMIT#d#company#month was changed through the routes"]);
    expect(await w.records.readLimit(ISS, CID, company)).toMatchObject({ row: { amountMicros: 1, updatedBy: "person-1" } });
    expect(await w.records.readLimit(ISS, CID, { kind: "project", period: "month" })).toMatchObject({ row: { amountMicros: 21_000_000, updatedBy: COPY_BY, version: 2 } });
    expect(await w.records.readLimit(ISS, CID, { kind: "project", id: "web", period: "month" })).toMatchObject({ state: "removed" });
  });

  it("the install pause is copied when the export has it, and a pause set through Code's own script is not undone", async () => {
    const w = world();
    const paused = mapCompanyRows([settings(), row("CLOUD_INSTALL_PAUSE", "INSTALL#ROVARA_AI", "SETTING", { enabled: false })], CID);
    expect((await copyCompany(w.deps, paused, "run1")).written).toContain("INSTALL#ROVARA_AI");
    expect((await w.records.readPause())?.["enabled"]).toBe(false);
    await w.records.writePause({ enabled: true, by: "operator:pause" });
    const report = await copyCompany(w.deps, paused, "run2");
    expect(report.refused).toEqual(["INSTALL#ROVARA_AI was changed through Code's pause script"]);
  });
});

describe("verifyCompany", () => {
  it("passes after the copy, and fails when a record, the rules, the AI choice or the pause differs", async () => {
    const w = world();
    const p = plan();
    await copyCompany(w.deps, p, "run1");
    expect(await verifyCompany(w.deps, p)).toEqual([]);
    await w.records.writeLimits({ iss: ISS, cid: CID, by: "person-1", requestId: "route-0000001", changes: [{ target: { kind: "project", id: "web", period: "month" }, amountMicros: 6, expectedVersion: 1 }] });
    expect(await verifyCompany(w.deps, p)).toEqual(["LIMIT#o#project#web#month differs"]);
    await w.records.writePause({ enabled: false, by: "operator:pause" });
    expect(await verifyCompany(w.deps, p)).toEqual(["LIMIT#o#project#web#month differs", "INSTALL#ROVARA_AI differs"]);
    const missing = world();
    expect(await verifyCompany(missing.deps, p)).toEqual(expect.arrayContaining(["LIMIT#d#company#month is missing", "AI_SOURCE differs", "LEARNING_SWITCH differs", "COMPANY_RULES differs"]));
  });

  it("a pause made in Cloud since the export is seen when Cloud's pause row is read live, and a Code pause the Cloud row does not have is named", async () => {
    const w = world();
    const p = plan();
    await copyCompany(w.deps, p, "run1");
    expect(await verifyCompany({ ...w.deps, cloudPause: async () => undefined }, p)).toEqual([]);
    expect(await verifyCompany({ ...w.deps, cloudPause: async () => ({ pk: "INSTALL#ROVARA_AI", sk: "SETTING", enabled: false }) }, p)).toEqual(["Cloud's pause row (read now) differs from Code's"]);
    await w.records.writePause({ enabled: false, by: "operator:pause" });
    expect(await verifyCompany({ ...w.deps, cloudPause: async () => undefined }, p)).toContain("Cloud's pause row (read now) differs from Code's");
  });

  it("a copied record the export no longer has is named; the output never holds a value", async () => {
    const w = world();
    await copyCompany(w.deps, plan(), "run1");
    const smaller = mapCompanyRows([settings(), absent], CID);
    const problems = await verifyCompany(w.deps, smaller);
    expect(problems).toContain("LIMIT#o#project#web#month is a copied record the export does not have");
    expect(problems.join("\n")).not.toMatch(/5000000|Write tests/u);
  });
});
