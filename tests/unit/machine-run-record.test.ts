// MEASURE: what a person sees after a run: the size and the reason its machine was picked with are on the run and on the task, and what the run used joins the project's measured runs (once).
import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { recordOperationResult, readOperation } from "../../packages/broker/src/core/task-flow/results.js";
import { recordMachineOfRun } from "../../packages/broker/src/core/task-flow/machine-run.js";
import { MACHINE_KEEP_MS, decideMachine, machineSizeView, readMachineChoice, readMachineRuns, recordMachinePick, setMachineChoice } from "../../packages/broker/src/core/test-env/machine-size.js";
import { COMPANY } from "../support/task-flow-harness.js";
import { seedPlain, taskOf, WORKSPACE_ID } from "../support/task-actions-world.js";

const PICK = { rowId: "x86_64-8-32", reason: { code: "measured_memory" as const, runs: 3, peakMemoryMiB: 18_000, wallMs: 300_000 } };
const USE = { peakMemoryMiB: 17_500, wallMs: 420_000, cpuBusyPercent: 63.5 };

async function endedRun(options: { pick?: boolean } = {}) {
  const { h } = await seedPlain({ first: "running" });
  const now = () => h.deps.now?.().getTime() ?? Date.now();
  if (options.pick !== false) await recordMachinePick({ store: h.store, now }, { orgId: COMPANY, project: "payments", workspaceId: WORKSPACE_ID, pick: PICK });
  const operation = (await readOperation(h.deps, WORKSPACE_ID, "op-first"))!;
  await recordOperationResult(h.deps, { workspaceId: WORKSPACE_ID, operationId: "op-first", fence: operation.fence, status: "SUCCEEDED" });
  return { h, now, end: (reportedUse: unknown) => recordMachineOfRun(h.deps, { workspaceId: WORKSPACE_ID, operationId: "op-first", reportedUse }) };
}

describe("a run that ended on a measured machine", () => {
  it("shows its size and reason on the run and on the task, and adds what it used to the project's runs", async () => {
    const { h, now, end } = await endedRun();
    await end({ ...USE, aNewFieldFromALaterWorker: 1 });
    const operation = (await readOperation(h.deps, WORKSPACE_ID, "op-first"))!;
    expect(operation.machine).toEqual({ size: "x86_64-8-32", reason: PICK.reason });
    expect(operation.machineUse).toEqual(USE);
    expect((await taskOf(h)).machine).toEqual({ size: "x86_64-8-32", reason: PICK.reason });
    expect(await readMachineRuns({ store: h.store, now }, COMPANY, "payments")).toEqual([{ rowId: "x86_64-8-32", use: USE }]);
  });

  it("a repeat of the same result adds no second run", async () => {
    const { h, now, end } = await endedRun();
    await end(USE); await end(USE);
    expect(await readMachineRuns({ store: h.store, now }, COMPANY, "payments")).toHaveLength(1);
  });

  it("a report that does not read still records the size and reason, and adds no run", async () => {
    const { h, now, end } = await endedRun();
    await end({ peakMemoryMiB: "lots" });
    expect((await readOperation(h.deps, WORKSPACE_ID, "op-first"))!.machine?.size).toBe("x86_64-8-32");
    expect((await readOperation(h.deps, WORKSPACE_ID, "op-first"))!.machineUse).toBeUndefined();
    expect(await readMachineRuns({ store: h.store, now }, COMPANY, "payments")).toEqual([]);
  });

  it("an older worker (no report) on a machine with no recorded pick leaves the run exactly as it was", async () => {
    const { h, now, end } = await endedRun({ pick: false });
    const before = JSON.stringify(await readOperation(h.deps, WORKSPACE_ID, "op-first"));
    await end(undefined);
    expect(JSON.stringify(await readOperation(h.deps, WORKSPACE_ID, "op-first"))).toBe(before);
    expect(await readMachineRuns({ store: h.store, now }, COMPANY, "payments")).toEqual([]);
  });
});

describe("a project's stored size facts", () => {
  const world = () => { let at = Date.parse("2026-11-29T12:00:00.000Z"); const store = new MemoryDocumentStore(); return { deps: { store, now: () => at }, later: (ms: number) => { at += ms; } }; };

  it("a choice must be one of the x86 sizes; an ARM size or anything else is refused and nothing is stored", async () => {
    const { deps } = world();
    for (const rowId of ["arm64-4-16", "x86_64-64-256", undefined, 12]) await expect(setMachineChoice(deps, { orgId: COMPANY, project: "api", rowId })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    expect(await readMachineChoice(deps, COMPANY, "api")).toBeUndefined();
    await setMachineChoice(deps, { orgId: COMPANY, project: "api", rowId: "x86_64-16-64" });
    expect(await readMachineChoice(deps, COMPANY, "api")).toBe("x86_64-16-64");
  });

  it("the view shows the pick, what Rovara would pick without the choice, and what was measured", async () => {
    const { deps } = world();
    expect(await machineSizeView(deps, COMPANY, "api")).toMatchObject({ pick: { rowId: "x86_64-2-8", reason: { code: "unmeasured_default" } }, override: null, measured: { runs: 0, peakMemoryMiB: null } });
    await setMachineChoice(deps, { orgId: COMPANY, project: "api", rowId: "x86_64-4-16" });
    const view = await machineSizeView(deps, COMPANY, "api");
    expect(view).toMatchObject({ pick: { rowId: "x86_64-4-16", reason: { code: "admin_override" } }, auto: { rowId: "x86_64-2-8" }, override: "x86_64-4-16" });
    expect(view.choices.map((choice) => choice.id)).toEqual(["x86_64-2-8", "x86_64-4-16", "x86_64-8-32", "x86_64-16-64", "x86_64-32-128"]);
  });

  it("measured runs expire after 30 days, so an old project's pick returns to the standard size", async () => {
    const { deps, later } = world();
    const { recordMachineRun } = await import("../../packages/broker/src/core/test-env/machine-size.js");
    for (let i = 0; i < 3; i += 1) await recordMachineRun(deps, { orgId: COMPANY, project: "api", operationId: `op${String(i)}`, endedAt: `2026-11-29T0${String(i)}:00:00.000Z`, use: { peakMemoryMiB: 18_000, wallMs: 1000 } });
    expect((await decideMachine(deps, COMPANY, "api")).rowId).toBe("x86_64-8-32");
    later(MACHINE_KEEP_MS + 1000);
    expect((await decideMachine(deps, COMPANY, "api")).reason.code).toBe("unmeasured_default");
  });
});
