// NETWORK-B slice 2 on the real task flow (the fake worker machines): which egress policy each invocation is sent with.
//  - a Get ready session's own two invocations (the clone-only preparation and the setup-agent step) are `open`; every other invocation of every project is `restricted`;
//  - every invocation that runs code carries the policy, built from the project's whole list at the moment it is sent, so an Allow applies from the next one;
//  - a list that cannot be read is restricted with no project hosts, never open; a worker that does not list the feature is sent nothing; a policy that came out of storage is never what is sent.
import { describe, expect, it } from "vitest";
import { EGRESS_POLICY_FEATURE, PREPARE_PINS_FEATURE, WORKER_INVOCATION_FEATURES, type ProjectDefinition, type WorkerInvocation } from "@agentx/contracts";
import { startTask } from "../../packages/broker/src/core/task-flow/start.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { SESSION_LIMITS } from "../../packages/broker/src/core/environment/session.js";
import { commitAddressChange, stageAllow } from "../../packages/broker/src/core/addresses/store.js";
import { EGRESS_POLICY_KINDS, egressPhaseOf, egressPolicyFor } from "../../packages/broker/src/core/egress/policy.js";
import { COMPANY, createHarness, newRequestId, definition, type Harness } from "../support/task-flow-harness.js";

const CURRENT: string[] = [...WORKER_INVOCATION_FEATURES, "task.agentRun", PREPARE_PINS_FEATURE];
const COMMIT = "a".repeat(40);
const TOOLS = "tools.example.org";
const ALLOWED = "allowed.example.net";
const BUCKET = "build-cache.s3.us-east-1.amazonaws.com";

async function drain(h: Harness, rounds = 12): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return;
    h.clock.advance(70);
  }
}
const allow = async (h: Harness, project: string, host: string, expectedRevision: number): Promise<void> => {
  const deps = { store: h.store };
  await commitAddressChange(deps, await stageAllow(deps, { orgId: COMPANY, project, host, by: "person-1", at: new Date(h.clock.now).toISOString(), via: "person", expectedRevision }), host);
};
const policyOf = (invocation: WorkerInvocation | undefined): unknown => (invocation?.payload as { egressPolicy?: unknown } | undefined)?.egressPolicy;
const machineOf = async (h: Harness, workspaceId: string): Promise<string> => ((await h.store.get(workspaceKey(COMPANY, workspaceId))) as unknown as WorkspaceRecord).machine!.machineId;
const lastOf = (h: Harness, machineId: string, kind: string): WorkerInvocation | undefined => h.machines.delivered(machineId).filter((entry) => entry.kind === kind).at(-1);

/** A coding task started the ordinary way: its preparation, and then (once the preparation reported) its first step. */
async function ordinaryTask(h: Harness, project: ProjectDefinition = definition) {
  await h.registerProject(project);
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: project.name, instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
  await drain(h);
  const machineId = await machineOf(h, started.task.workspaceId);
  const prepare = lastOf(h, machineId, "prepare")!;
  h.machines.finish(machineId, prepare.operationId);
  await h.flow.recordResult({ workspaceId: started.task.workspaceId, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared", result: { repositories: [{ repositoryId: "demo", baseCommitSha: COMMIT }] } } as never });
  await drain(h);
  return { machineId, prepare, task: lastOf(h, machineId, "task"), workspaceId: started.task.workspaceId };
}
/** A Get ready session: the same two steps, started as the environment session starts them. */
async function session(h: Harness) {
  await h.registerProject();
  const run = { setupAgent: { limits: { ...SESSION_LIMITS }, seenTaskId: undefined, environment: { reason: "first" as const, repos: [{ repo: "demo", commit: COMMIT, startedFrom: "scan" as const }] } } };
  const started = await startTask(h.deps, h.owner, { requestId: newRequestId(), project: "payments", instructions: "Get the project ready", title: "Get payments ready" }, run);
  await drain(h);
  const machineId = await machineOf(h, started.task.workspaceId);
  const prepare = lastOf(h, machineId, "prepare")!;
  h.machines.finish(machineId, prepare.operationId);
  await h.flow.recordResult({ workspaceId: started.task.workspaceId, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared", result: { repositories: [{ repositoryId: "demo", baseCommitSha: COMMIT }] } } as never });
  await drain(h);
  return { machineId, prepare, task: lastOf(h, machineId, "task"), workspaceId: started.task.workspaceId };
}

describe("which phase an invocation runs under (pure)", () => {
  const prepare = (payload: Record<string, unknown>, requires?: string[]) => ({ kind: "prepare", payload, requires });
  it("is open for a Get ready session's preparation and step and for nothing else", () => {
    const ready = prepare({ readOnly: true, pins: [{ repository: "demo", commit: COMMIT }] }, ["prepare.registries.companyInstallStep.v1"]);
    expect(egressPhaseOf(ready)).toBe("open");
    expect(egressPhaseOf({ kind: "task", payload: { workflowMode: "SETUP_AGENT", setupAgent: { limits: {}, environmentRun: { reason: "first", repos: [] } } } })).toBe("open");
    const closed: Array<{ kind: string; payload: Record<string, unknown>; requires?: string[] | undefined }> = [
      prepare({}), prepare({ setupMode: "best_effort" }), prepare({ readOnly: true, pins: [] }), prepare({ readOnly: true }, ["prepare.registries.companyInstallStep.v1"]),
      prepare({ readOnly: true, pins: [{}], checkout: [{}] }, ["prepare.registries.companyInstallStep.v1"]), prepare({ readOnly: true, pins: [{}], savedEnvBuild: {} }),
      prepare({ readOnly: true, pins: [{}], setupProve: {} }), prepare({ readOnly: true, pins: [{}], evalHealth: {} }),
      // The older Set up run (no environment run), a proposal, a wiki build, a coding step, the checks, a publication, a push, anything unknown.
      { kind: "task", payload: { workflowMode: "SETUP_AGENT", setupAgent: { limits: {} } } }, { kind: "task", payload: { workflowMode: "SETUP_DRAFT" } }, { kind: "task", payload: { workflowMode: "WIKI_BUILD" } },
      { kind: "task", payload: { workflowMode: "IMPLEMENT" } }, { kind: "task", payload: { workflowMode: "CHECKS" } }, { kind: "task", payload: { environmentRun: {} } }, { kind: "task", payload: { setupAgent: { environmentRun: {} } } },
      { kind: "publish", payload: {} }, { kind: "maintain", payload: {} }, { kind: "cancel", payload: {} }, { kind: "", payload: {} },
    ];
    for (const spec of closed) expect(egressPhaseOf(spec), JSON.stringify(spec)).toBe("restricted");
  });

  it("carries a policy for the kinds that run code, and none for a kind that does not", () => {
    expect([...EGRESS_POLICY_KINDS].sort()).toEqual(["maintain", "prepare", "publish", "task"]);
    expect(egressPolicyFor({ kind: "task", payload: { workflowMode: "IMPLEMENT" } }, [TOOLS, "api.openai.com", "*.com"])).toEqual({ phase: "restricted", hosts: [TOOLS] });
    expect(egressPolicyFor({ kind: "publish", payload: {} }, undefined)).toEqual({ phase: "restricted", hosts: [] });
    expect(egressPolicyFor({ kind: "cancel", payload: {} }, [TOOLS])).toBeUndefined();
    expect(egressPolicyFor({ kind: "close", payload: {} }, [TOOLS])).toBeUndefined();
  });
});

describe("what the dispatcher sends", () => {
  it("a Get ready session's preparation and step are open, and another task of the same project right after is not", async () => {
    const h = createHarness({ machines: { features: [...CURRENT, EGRESS_POLICY_FEATURE] } });
    await h.registerProject();
    await allow(h, definition.name, TOOLS, 0);
    const ready = await session(h);
    expect(policyOf(ready.prepare)).toMatchObject({ phase: "open" });
    expect(policyOf(ready.task)).toMatchObject({ phase: "open" });
    const next = await ordinaryTask(createHarness({ machines: { features: [...CURRENT, EGRESS_POLICY_FEATURE] } }));
    expect(policyOf(next.prepare)).toEqual({ phase: "restricted", hosts: [] });
    expect(policyOf(next.task)).toEqual({ phase: "restricted", hosts: [] });
  });

  it("an ordinary task's preparation and every later step carry the project's whole list; an address allowed after the preparation reaches the next step", async () => {
    const h = createHarness({ machines: { features: [...CURRENT, EGRESS_POLICY_FEATURE] } });
    await h.registerProject();
    await allow(h, definition.name, ALLOWED, 0);
    const first = await ordinaryTask(h, { ...definition, network: { allowedDomains: [TOOLS, BUCKET, "*.corp-cdn.example.net"] } });
    expect(policyOf(first.prepare)).toEqual({ phase: "restricted", hosts: ["*.corp-cdn.example.net", ALLOWED, BUCKET, TOOLS].sort() });
    expect(policyOf(first.task)).toEqual(policyOf(first.prepare));
  });

  it("another project of the company is sent nothing of it, and a worker that does not list the feature is sent no policy at all", async () => {
    const h = createHarness({ machines: { features: [...CURRENT, EGRESS_POLICY_FEATURE] } });
    await h.registerProject();
    await allow(h, definition.name, ALLOWED, 0);
    const other = await ordinaryTask(h, { ...definition, name: "other" });
    expect(policyOf(other.prepare)).toEqual({ phase: "restricted", hosts: [] });
    const without = CURRENT.filter((feature) => feature !== EGRESS_POLICY_FEATURE);
    const old = createHarness({ machines: { features: without } });
    const sent = await ordinaryTask(old, { ...definition, network: { allowedDomains: [TOOLS] } });
    expect(Object.hasOwn(sent.prepare.payload, "egressPolicy")).toBe(false);
    expect(Object.hasOwn(sent.task!.payload, "egressPolicy")).toBe(false);
    const ready = await session(createHarness({ machines: { features: without } }));
    expect(Object.hasOwn(ready.prepare.payload, "egressPolicy")).toBe(false);
  });

  it("a list that cannot be read is restricted with no project hosts, never open, and the step still goes", async () => {
    const h = createHarness({ machines: { features: [...CURRENT, EGRESS_POLICY_FEATURE] } });
    await h.registerProject({ ...definition, network: { allowedDomains: [TOOLS] } });
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: definition.name, instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
    await drain(h);
    const machineId = await machineOf(h, started.task.workspaceId);
    const prepare = lastOf(h, machineId, "prepare")!;
    expect(policyOf(prepare)).toEqual({ phase: "restricted", hosts: [TOOLS] });
    h.machines.finish(machineId, prepare.operationId);
    const store = h.deps.store as unknown as { get: (key: { sk?: string }) => Promise<unknown> };
    const original = store.get.bind(store);
    store.get = async (key) => { if (key.sk === "ADDRESSES") throw new Error("storage is down"); return original(key); };
    await h.flow.recordResult({ workspaceId: started.task.workspaceId, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared", result: { repositories: [{ repositoryId: "demo", baseCommitSha: COMMIT }] } } as never });
    await drain(h);
    const task = lastOf(h, machineId, "task");
    expect(task).toBeDefined();
    expect(policyOf(task)).toEqual({ phase: "restricted", hosts: [] });
  });
});

describe("the company's own model gateway hosts (round 2, F4b)", () => {
  const GATEWAY_HOST = "llm.company-gateway.example.org";
  const features = [...CURRENT, EGRESS_POLICY_FEATURE];
  it("every invocation of the project carries them as blocked (the open phase and a task alike), and a company with none sends no field", async () => {
    const h = createHarness({ machines: { features }, extra: () => ({ companyModelGatewayHosts: async () => [GATEWAY_HOST, "UPPER.example.org", "not a host", GATEWAY_HOST] }) });
    const ready = await session(h);
    expect(policyOf(ready.prepare)).toEqual({ phase: "open", hosts: [], blocked: [GATEWAY_HOST, "upper.example.org"] });
    expect(policyOf(ready.task)).toEqual({ phase: "open", hosts: [], blocked: [GATEWAY_HOST, "upper.example.org"] });
    const task = await ordinaryTask(createHarness({ machines: { features }, extra: () => ({ companyModelGatewayHosts: async () => [GATEWAY_HOST] }) }));
    expect(policyOf(task.task)).toEqual({ phase: "restricted", hosts: [], blocked: [GATEWAY_HOST] });
    const none = await session(createHarness({ machines: { features } }));
    expect(policyOf(none.prepare)).toEqual({ phase: "open", hosts: [] });
  });

  it("AI-STORES V3-4 round 4: the reader is asked for the invocation's own project, once per invocation, and a task of that project carries the project's address as blocked", async () => {
    const asked: string[] = [];
    const h = createHarness({ machines: { features }, extra: () => ({ companyModelGatewayHosts: async (project: string) => { asked.push(project); return [GATEWAY_HOST]; } }) });
    const task = await ordinaryTask(h);
    expect(policyOf(task.task)).toEqual({ phase: "restricted", hosts: [], blocked: [GATEWAY_HOST] });
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set([definition.name]));
  });
  it("AI-STORES V3-4 round 4: a project that allows its own AI address does not lift the block (the name is refused by the gateway in every phase)", async () => {
    const h = createHarness({ machines: { features }, extra: () => ({ companyModelGatewayHosts: async () => [GATEWAY_HOST] }) });
    const own: ProjectDefinition = { ...definition, network: { ...(definition.network ?? {}), allowedDomains: [GATEWAY_HOST] } };
    const task = await ordinaryTask(h, own);
    const policy = policyOf(task.task) as { blocked?: string[] };
    expect(policy.blocked).toEqual([GATEWAY_HOST]);
  });
  it("a reader that fails makes the Get ready invocation restricted (base list only), never open without the block", async () => {
    const h = createHarness({ machines: { features }, extra: () => ({ companyModelGatewayHosts: async () => { throw new Error("store down"); } }) });
    const ready = await session(h);
    expect(policyOf(ready.prepare)).toEqual({ phase: "restricted", hosts: [] });
  });
});
