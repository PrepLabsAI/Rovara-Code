// PILOT-FIXES (B): a Get ready session installs the company's private packages in its clone-only preparation, through the same step and the same exchange a task's preparation uses (REGISTRY-WIRE), and nowhere else.
//   - with a stored token, the session's preparation carries the company's registries (where they are, never a credential) and the exchange treats it as a preparation that may be given a credential;
//   - with none, it carries none (nothing changes); a worker that cannot run the install step is refused the preparation (the session ends in the fixed words), as for any company registry;
//   - settings that cannot be read do not stop the session (the worker is told, in its own words); a wiki build's read-only preparation never carries registries.
import { describe, expect, it, vi } from "vitest";
import { PREPARE_COMPANY_REGISTRIES_FEATURE, PREPARE_PINS_FEATURE, PREPARE_REGISTRIES_FEATURE, PREPARE_REGISTRIES_WITHHELD_FEATURE, WORKER_INVOCATION_FEATURES, queryAll, type CompanyRegistryEntry, type WorkerInvocation } from "@agentx/contracts";
import { startTask } from "../../packages/broker/src/core/task-flow/start.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { SESSION_LIMITS } from "../../packages/broker/src/core/environment/session.js";
import type { CompanyRegistryStore } from "../../packages/broker/src/core/project-registries/mint.js";
import { registryExchangeContext } from "../../packages/broker/src/core/project-registries/operations.js";
import { COMPANY, createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";

const PAT = `${"gh"}${"p"}_${Buffer.from("session-fake-material-".repeat(4)).toString("base64url").replace(/[^A-Za-z0-9]/g, "").slice(0, 36)}`;
const ENTRY: CompanyRegistryEntry = { host: "npm.pkg.github.com", scopes: ["@acme"] };
const COMMIT = "a".repeat(40);
const BASE: string[] = [...WORKER_INVOCATION_FEATURES.filter((feature) => feature !== PREPARE_COMPANY_REGISTRIES_FEATURE), "task.agentRun", PREPARE_PINS_FEATURE, PREPARE_REGISTRIES_FEATURE, PREPARE_REGISTRIES_WITHHELD_FEATURE];
const CURRENT: string[] = [...BASE, PREPARE_COMPANY_REGISTRIES_FEATURE];

function build(options: { features?: string[]; entries?: CompanyRegistryEntry[]; failEntries?: boolean } = {}) {
  const tokenReads = vi.fn();
  const company: CompanyRegistryStore = {
    entries: async () => { if (options.failEntries === true) throw new Error(`down ${PAT}`); return options.entries ?? [ENTRY]; },
    token: async (...args) => { tokenReads(...args); return { token: PAT }; },
  };
  const h = createHarness({ machines: { features: options.features ?? CURRENT }, extra: () => ({ projectRegistries: { company } }) });
  return { h, tokenReads };
}
async function drain(h: Harness): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return;
    h.clock.advance(70);
  }
}
async function startSession(h: Harness) {
  await h.registerProject();
  const run = { setupAgent: { limits: { ...SESSION_LIMITS }, seenTaskId: undefined, environment: { reason: "first" as const, repos: [{ repo: "demo", commit: COMMIT, startedFrom: "scan" as const }] } } };
  const { task } = await startTask(h.deps, h.owner, { requestId: newRequestId(), project: "payments", instructions: "Get the project ready", title: "Get payments ready" }, run);
  await drain(h);
  return task;
}
const operationsOf = async (h: Harness, workspaceId: string): Promise<OperationRecord[]> =>
  (await queryAll(h.store, { pk: workspaceKey(COMPANY, workspaceId).pk, sk: { op: "beginsWith", prefix: "OPERATION#" } })).map((item) => item as unknown as OperationRecord).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.fence - b.fence);
async function preparationOf(h: Harness, workspaceId: string): Promise<Extract<WorkerInvocation, { kind: "prepare" }>> {
  const workspace = (await h.store.get(workspaceKey(COMPANY, workspaceId))) as unknown as { machine?: { machineId: string } };
  const prepare = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.kind === "prepare");
  if (prepare?.kind !== "prepare") throw new Error("the preparation was not delivered");
  return prepare;
}

describe("a Get ready session's preparation and the company's package token", () => {
  it("carries the company's registries (never a credential), and the exchange gives that read-only preparation a credential while any other read-only one gets none", async () => {
    const { h, tokenReads } = build();
    const task = await startSession(h);
    const prepare = await preparationOf(h, task.workspaceId);
    expect(prepare.payload).toMatchObject({ readOnly: true, pins: [{ repository: "demo", commit: COMMIT }] });
    expect(prepare.payload.registries).toStrictEqual([{ name: "ghnpm-1", kind: "npm", format: "npm", url: "https://npm.pkg.github.com/", scope: "@acme" }]);
    expect(Object.hasOwn(prepare.payload, "registriesWithheld")).toBe(false);
    expect(JSON.stringify(prepare)).not.toContain(PAT);
    expect(tokenReads).not.toHaveBeenCalled();
    const context = registryExchangeContext({ companyId: COMPANY, store: h.store, projects: h.deps.projects, install: h.deps.projectRegistries, inspectGrant: () => { throw new Error("not asked"); }, audit: h.deps.audit });
    expect(await context.readOperation(task.workspaceId, prepare.operationId)).toMatchObject({ kind: "prepare", readOnly: false });
    const stored = (await operationsOf(h, task.workspaceId))[0]!;
    await h.store.put({ item: { ...stored, sk: stored.sk, dispatch: { ...stored.dispatch, requires: (stored.dispatch.requires ?? []).filter((feature) => feature !== PREPARE_COMPANY_REGISTRIES_FEATURE) } } as never });
    expect(await context.readOperation(task.workspaceId, prepare.operationId)).toMatchObject({ readOnly: true });
  });

  it("carries none for a company with no token: the preparation is the clone-only one as before", async () => {
    const { h } = build({ entries: [] });
    const prepare = await preparationOf(h, (await startSession(h)).workspaceId);
    expect(Object.hasOwn(prepare.payload, "registries")).toBe(false);
    expect(Object.hasOwn(prepare.payload, "registriesWithheld")).toBe(false);
    expect(prepare.payload).toMatchObject({ readOnly: true });
  });

  it("a worker that cannot run the company install step is never sent the preparation: the session ends in the fixed words, not hung", async () => {
    const { h } = build({ features: BASE });
    const task = await startSession(h);
    expect((await operationsOf(h, task.workspaceId))[0]).toMatchObject({ kind: "prepare", status: "FAILED" });
    expect(h.machines.delivered((await h.store.get(workspaceKey(COMPANY, task.workspaceId)) as unknown as { machine: { machineId: string } }).machine.machineId)).toEqual([]);
  });

  it("settings that cannot be read do not stop the session: the preparation goes on with no registries and tells the worker (words: could not read, not no token)", async () => {
    const { h } = build({ failEntries: true });
    const prepare = await preparationOf(h, (await startSession(h)).workspaceId);
    expect(Object.hasOwn(prepare.payload, "registries")).toBe(false);
    expect(prepare.payload.registriesWithheld).toBe(true);
    expect(JSON.stringify(prepare)).not.toContain(PAT);
    expect(JSON.stringify(prepare)).not.toContain("down ");
  });
});
