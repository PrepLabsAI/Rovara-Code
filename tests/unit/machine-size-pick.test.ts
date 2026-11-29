// MEASURE: the size a workspace's next worker launches as comes from its own project: its admin's choice, its recent measured runs, the defaults. A fault never stops a worker from starting.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { companyScoped } from "@agentx/contracts";
import { machineSizePicker } from "../../packages/broker/src/aws/worker-machines/machine-size-pick.js";
import { machinePickKey, machineUseKey, readMachinePick, testEnvMachineChoiceKey } from "../../packages/broker/src/core/test-env/machine-size.js";
import { DynamoDocumentStore } from "@rovara/aws-adapters";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { wireDocumentClient } from "../support/wire-document-client.js";

const COMPANY_A = "org_aaaaaaaaaaaaaaaaaaaa";
const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb";
const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const DEFAULT_PICK = { rowId: "x86_64-4-16", machine: { instanceType: "m6i.xlarge" }, reason: { code: "unmeasured_default", runs: 0 } };

function world() {
  const db = new FakeDynamoDb();
  const client = wireDocumentClient(db) as never;
  const log = vi.fn();
  const workspace = (companyId: string, projectName: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    db.set({ pk: companyScoped(companyId, `WORKSPACE#${id}`), sk: "META", entityType: "WORKSPACE", id, companyId, orgId: companyId, projectName, ...extra });
    db.set({ pk: `WORKSPACE#${id}`, sk: "META", entityType: "WORKSPACE_COMPANY_POINTER", companyId, orgId: companyId });
    return id;
  };
  const choose = (companyId: string, project: string, rowId: unknown) => db.set({ ...testEnvMachineChoiceKey(companyId, project), entityType: "TEST_ENV_MACHINE_CHOICE", orgId: companyId, project, rowId, chosenAt: "2026-11-17T00:00:00.000Z" });
  const ran = (companyId: string, project: string, peakMemoryMiB: number, count: number, extra: Record<string, unknown> = {}) => {
    for (let i = 0; i < count; i += 1) db.set({ ...machineUseKey(companyId, project, `2026-11-29T0${String(i)}:00:00.000Z`, `op-${String(i)}`), entityType: "TEST_ENV_MACHINE_USE", orgId: companyId, project, operationId: `op-${String(i)}`, use: { peakMemoryMiB, wallMs: 60_000, ...extra } });
  };
  const pick = machineSizePicker({ documentClient: client, tableName: "state", now: () => NOW, log });
  const store = new DynamoDocumentStore({ client, tableName: "state" });
  return { db, log, workspace, choose, ran, pick, store };
}

describe("the size a worker launches as", () => {
  it("a project with no measurements and no choice launches the standard x86 size, 4 vCPU / 16 GB", async () => {
    const w = world();
    expect(await w.pick(w.workspace(COMPANY_A, "api"))).toEqual(DEFAULT_PICK);
  });

  it("the project admin's choice is used, and reported as the reason", async () => {
    const w = world();
    const id = w.workspace(COMPANY_A, "api");
    w.choose(COMPANY_A, "api", "x86_64-16-64");
    expect(await w.pick(id)).toEqual({ rowId: "x86_64-16-64", machine: { instanceType: "m6i.4xlarge" }, reason: { code: "admin_override" } });
    // A choice stored before ARM was retired reads as the x86 size with the same shape.
    w.choose(COMPANY_A, "api", "arm64-8-32");
    expect((await w.pick(id)).machine).toEqual({ instanceType: "m6i.2xlarge" });
  });

  it("measured runs of the project move the size, and only that project's runs count", async () => {
    const w = world();
    w.ran(COMPANY_A, "api", 18_000, 3);
    w.ran(COMPANY_A, "other", 100, 5);
    w.ran(COMPANY_B, "api", 100, 5);
    expect(await w.pick(w.workspace(COMPANY_A, "api"))).toMatchObject({ rowId: "x86_64-8-32", reason: { code: "measured_memory", runs: 3 } });
    expect(await w.pick(w.workspace(COMPANY_B, "api"))).toMatchObject({ rowId: "x86_64-4-16", reason: { code: "measured_default", runs: 5 } });
  });

  it("remembers the pick for the workspace, so the runs that end on that machine are recorded against it", async () => {
    const w = world();
    const id = w.workspace(COMPANY_A, "api");
    w.choose(COMPANY_A, "api", "x86_64-8-32");
    await w.pick(id);
    expect(await readMachinePick({ store: w.store, now: () => NOW }, COMPANY_A, "api", id)).toEqual({ rowId: "x86_64-8-32", reason: { code: "admin_override" } });
    expect(w.db.get(machinePickKey(COMPANY_A, "api", id).pk, machinePickKey(COMPANY_A, "api", id).sk)).toMatchObject({ rowId: "x86_64-8-32" });
  });

  it("a workspace whose record disagrees about its company, names no project, or does not exist still launches the standard size", async () => {
    const w = world();
    w.choose(COMPANY_A, "api", "x86_64-32-128");
    const mixed = w.workspace(COMPANY_A, "api", { orgId: COMPANY_B });
    const unnamed = w.workspace(COMPANY_A, "api", { projectName: "" });
    for (const id of [mixed, unnamed, randomUUID()]) expect(await w.pick(id)).toEqual(DEFAULT_PICK);
  });

  it("an older workspace record whose orgId names another company, or with no valid company, is nobody's", async () => {
    const w = world();
    w.choose(COMPANY_A, "api", "x86_64-8-32");
    const legacy = (fields: Record<string, unknown>) => { const id = randomUUID(); w.db.set({ pk: `WORKSPACE#${id}`, sk: "META", entityType: "WORKSPACE", id, projectName: "api", ...fields }); return id; };
    for (const fields of [{ companyId: COMPANY_A, orgId: COMPANY_B }, { companyId: "not-a-company" }, {}]) expect(await w.pick(legacy(fields))).toEqual(DEFAULT_PICK);
  });

  it("a storage fault gives the standard size, and logs a fixed event, never the error", async () => {
    const w = world();
    const id = w.workspace(COMPANY_A, "api");
    const broken = machineSizePicker({ documentClient: { send: async () => { throw new Error("CANARY-secret"); } } as never, tableName: "state", log: w.log });
    expect(await broken(id)).toEqual(DEFAULT_PICK);
    expect(w.log).toHaveBeenCalledWith("machine_size.pick_failed");
    expect(JSON.stringify(w.log.mock.calls)).not.toContain("CANARY");
  });

  // N4: a denied read of the picker's rows (an IAM gap on one of the Lambdas that provision) falls back to the standard size; it must leave a line in that Lambda's log, with no option wired.
  it("with no logger given, a fault is still logged as one fixed JSON line (never silent), and carries nothing of the error", async () => {
    const w = world();
    const id = w.workspace(COMPANY_A, "api");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      const denied = machineSizePicker({ documentClient: { send: async () => { throw Object.assign(new Error("CANARY-secret is not authorized to perform: dynamodb:Query"), { name: "AccessDeniedException" }); } } as never, tableName: "state" });
      expect(await denied(id)).toEqual(DEFAULT_PICK);
    } finally { spy.mockRestore(); }
    expect(lines).toEqual([JSON.stringify({ component: "broker", event: "machine_size.pick_failed" })]);
  });
});
