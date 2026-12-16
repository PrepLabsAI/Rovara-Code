// START (S2): the broker's ordering of a task's two-phase preparation, on the task flow's fakes. The task starts with the clone phase only; Understand, the plan and the plan check run at once; the install phase (its own
// prepare-kind operation, `phase: "install"`) starts when the plan is ready for its owner; a step that edits or checks waits for it. An older worker is never sent the phase and prepares in one pass. A failed install is the
// failed preparation's own stop; a Stop of it keeps the task and starts it again with the next step that needs it; a close gives the machine back.
import { describe, expect, it } from "vitest";
import { PREPARE_PHASES_FEATURE, WORKER_INVOCATION_FEATURES, decideWorkflow } from "@agentx/contracts";
import { cancelTask } from "../../packages/broker/src/core/task-flow/cancel.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { clonePhaseFields, isInstallPhase, withoutIdleClonePhase } from "../../packages/broker/src/core/task-flow/install-phase.js";
import { OPERATION_SK_PREFIX, operationEventPrefix, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { prepareWatchKey } from "../../packages/broker/src/core/task-flow/prepare-watch.js";
import { taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { fromDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { definition, newRequestId } from "../support/task-flow-harness.js";
import { BASE, NOW, finish, nextJob, plannedStructured, saveInstallLine, taskOf, world, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { SETUP_UNFINISHED_NOTICE } from "@agentx/contracts";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { setupOutcomeFacts } from "../../packages/broker/src/core/prepare/outcome.js";

const WITHOUT_PHASES = WORKER_INVOCATION_FEATURES.filter((feature) => feature !== PREPARE_PHASES_FEATURE);
const prepared = (extra: Record<string, unknown> = {}) => ({ kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }], ...extra });
const SETUP_OK = { setup: "ok", checks: "ok", steps: [] };

const workspaceOf = async (w: World) => fromDocument<WorkspaceRecord>(await w.h.store.get(workspaceKey(w.company, w.workspaceId)))!;
const operationsOf = async (w: World): Promise<OperationRecord[]> => {
  const page = await w.h.store.query({ pk: workspaceKey(w.company, w.workspaceId).pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX } });
  return page.items.map((item) => fromDocument<OperationRecord>(item)!).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
};
const prepares = async (w: World) => (await operationsOf(w)).filter((operation) => operation.kind === "prepare");
const viewOf = async (w: World) => taskViewOf(w.h.deps, await taskOf(w));

/** The clone phase's result: the workspace is readable and its install is pending. */
async function startPhased(options: { features?: readonly string[]; reportPending?: boolean } = {}): Promise<{ w: World; clone: Awaited<ReturnType<typeof nextJob>> }> {
  const w = await world({ mode: "never", install: true, ...(options.features === undefined ? {} : { features: options.features }) });
  const clone = await nextJob(w);
  await finish(w, clone.operation, prepared(options.reportPending === false ? {} : { installPending: true }));
  return { w, clone };
}

/** Understand, the Quick plan and its check: the plan now waits for its owner. */
async function toPlanForOwner(w: World): Promise<void> {
  const understand = await nextJob(w);
  expect(understand.invocation.payload).toMatchObject({ workflowMode: "UNDERSTAND" });
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [] } });
  const planning = await nextJob(w);
  expect(planning.invocation.payload).toMatchObject({ workflowMode: "PLAN" });
  await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "Small.", evidence: [{ kind: "code", path: "src/a.ts", startLine: 1, endLine: 2 }] }] }), 1));
  const check = await nextJob(w);
  expect(check.invocation.payload).toMatchObject({ workflowMode: "PLAN_CRITIQUE" });
  await finish(w, check.operation, { kind: "ended" });
  expect((await taskOf(w)).workflow).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
}

/** The owner's approval of the plan waiting, as the decision gate applies it: the workflow moves to coding and its row is due. */
async function approvePlan(w: World): Promise<void> {
  const waiting = (await taskOf(w)).workflow;
  const after = decideWorkflow(waiting, { requestId: newRequestId(), expectedRevision: waiting.revision, decision: "APPROVE", artifactDigest: waiting.artifacts.at(-1)!.sha256, reason: "ok" }, { actorId: waiting.ownerId, role: "TASK_OWNER" }, { now: NOW, allowedSkipStages: [] });
  const written = await w.h.store.transact([
    { kind: "update", key: taskKey(w.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify(after)) as never }], condition: { op: "eq", path: ["workflow", "revision"], value: waiting.revision } },
    dispatchRowItem(w.h.deps, w.taskId, after.revision, "IMPLEMENT", NOW),
  ]);
  expect(written.applied).toBe(true);
}

describe("the clone phase and the old worker", () => {
  it("a workflow task starts with the clone phase only; the clone's result leaves the install pending and Understand runs at once, with no install between", async () => {
    const { w, clone } = await startPhased();
    expect(clone.invocation).toMatchObject({ kind: "prepare", payload: { setupMode: "best_effort", phase: "clone" } });
    expect(clone.operation.dispatch.payload).toMatchObject({ phase: "clone" });
    expect(await workspaceOf(w), "the mark is kept and Understand holds the workspace already").toMatchObject({ installPending: true });
    const understand = await nextJob(w);
    expect(understand.invocation).toMatchObject({ kind: "task", payload: { workflowMode: "UNDERSTAND" } });
    expect(await prepares(w), "the install does not run before the reading steps").toHaveLength(1);
    // Where the task is: reading its request, not starting up, and not stopped.
    expect(await viewOf(w)).toMatchObject({ status: "RUNNING" });
  });

  it("a worker that does not list the phases is sent no `phase`, prepares in one pass, reports nothing pending, and no install ever follows", async () => {
    const { w, clone } = await startPhased({ features: WITHOUT_PHASES, reportPending: false });
    expect(clone.invocation.payload).toMatchObject({ setupMode: "best_effort" });
    expect(clone.invocation.payload).not.toHaveProperty("phase");
    expect(await workspaceOf(w)).not.toHaveProperty("installPending");
    await toPlanForOwner(w);
    expect(await prepares(w), "one preparation, no install phase").toHaveLength(1);
    expect(await workspaceOf(w)).toMatchObject({ status: "READY", activeOperationId: null });
  });

  it("a worker that lists the phases but ran one pass (it reports no pending install) is believed: nothing is started afterwards", async () => {
    const { w } = await startPhased({ reportPending: false });
    await toPlanForOwner(w);
    expect(await prepares(w)).toHaveLength(1);
  });

  it("a project with a dev container stays one-phase (Q2), and so does a task that is not a workflow, and a project with nothing to install", async () => {
    const other = await world({ mode: "never", install: true });
    await other.h.registerProject({ ...definition, name: "boxed", devcontainer: { repository: "demo" } });
    await saveInstallLine(other.h, other.company, "boxed");
    const boxed = await other.h.flow.start(other.h.owner, { requestId: newRequestId(), project: "boxed", instructions: "Fix it", workflow: true });
    expect((await prepareOf(other, boxed.task.workspaceId)).dispatch.payload).toEqual({ setupMode: "best_effort" });
    const plain = await other.h.flow.start(other.h.owner, { requestId: newRequestId(), project: "payments", instructions: "Fix it" });
    expect((await prepareOf(other, plain.task.workspaceId)).dispatch.payload).toEqual({ setupMode: "best_effort" });
    await other.h.registerProject({ ...definition, name: "bare" });
    const bare = await other.h.flow.start(other.h.owner, { requestId: newRequestId(), project: "bare", instructions: "Fix it", workflow: true });
    // The repository has no saved setup: the stored operation asks for the clone phase (G1205-246); see the next block for what the dispatcher sends.
    expect((await prepareOf(other, bare.task.workspaceId)).dispatch.payload).toEqual({ setupMode: "best_effort", phase: "clone" });
  });
});

async function prepareOf(w: World, workspaceId: string): Promise<OperationRecord> {
  const page = await w.h.store.query({ pk: workspaceKey(w.company, workspaceId).pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX } });
  return fromDocument<OperationRecord>(page.items.find((item) => item["kind"] === "prepare"))!;
}

describe("the install phase", () => {
  it("starts when the plan is ready for its owner (not before, not on a plan check still to run), holds the workspace, and waits for the worker's feature", async () => {
    const { w } = await startPhased();
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [] } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "Small.", evidence: [{ kind: "code", path: "src/a.ts", startLine: 1, endLine: 2 }] }] }), 1));
    // The plan check is next: a reading step runs at once, so no install is started between the plan and its check.
    expect(await prepares(w)).toHaveLength(1);
    const check = await nextJob(w);
    expect(check.invocation.payload).toMatchObject({ workflowMode: "PLAN_CRITIQUE" });
    await finish(w, check.operation, { kind: "ended" });

    const install = await nextJob(w);
    expect(install.invocation).toMatchObject({ kind: "prepare", payload: { setupMode: "best_effort", phase: "install" } });
    expect(isInstallPhase(install.operation)).toBe(true);
    expect(install.operation.dispatch.requires).toContain(PREPARE_PHASES_FEATURE);
    expect(install.operation.dispatch.payload, "the install carries no meta and no pins: the clone made them").not.toHaveProperty("meta");
    expect(await workspaceOf(w)).toMatchObject({ status: "BUSY", activeOperationId: install.operation.id, installPending: true });
    // The person sees the plan while the install runs: the task is not "starting" and not failed.
    expect((await taskOf(w)).workflow).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
    expect((await viewOf(w)).status).not.toMatch(/STARTING|FAILED/u);
    // The install is watched like any preparation (a lost start or a stuck run ends as a failed preparation).
    expect(await w.h.store.get(prepareWatchKey(w.company, install.operation.createdAt, w.workspaceId))).toBeDefined();
    // Its timeline starts with a line saying what it does.
    const events = await w.h.store.query({ pk: workspaceKey(w.company, w.workspaceId).pk, sk: { op: "beginsWith", prefix: operationEventPrefix(install.operation.id) } });
    expect(JSON.stringify(events.items)).toContain("Installing the project");
  });

  it("a coding step waits for it: approving the plan while the install runs starts nothing, and the install's end starts coding at once", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "no coding while the install runs").toEqual([]);
    expect(await workspaceOf(w)).toMatchObject({ status: "BUSY", activeOperationId: install.operation.id });
    await finish(w, install.operation, prepared({ setup: SETUP_OK }));
    expect(await workspaceOf(w), "the install mark goes with the workspace's release").not.toHaveProperty("installPending");
    expect(await w.h.store.get(prepareWatchKey(w.company, install.operation.createdAt, w.workspaceId)), "its watch row is gone").toBeUndefined();
    // The install's own report is kept (the pull request's setup line reads it).
    expect((await taskOf(w)) as unknown as { setupOutcome?: unknown }).toMatchObject({ setupOutcome: SETUP_OK });
    const coding = (await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT");
    expect(coding, "coding started when the install ended").toHaveLength(1);
    expect(await prepares(w), "one clone and one install").toHaveLength(2);
  });

  it("a coding step that is due on an idle workspace with its install pending starts the install first (the gate in acceptStep), and does not start coding", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    // The person stopped the install (see below): the workspace is idle with the install still pending. Approving then makes the coding row due.
    const install = await nextJob(w);
    expect(await cancelTask(w.h.deps, w.taskId)).toEqual({ nothingRunning: false });
    expect(await workspaceOf(w)).toMatchObject({ status: "READY", installPending: true, activeOperationId: null });
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    const all = await operationsOf(w);
    expect(all.filter((operation) => operation.workflowMode === "IMPLEMENT"), "no coding yet").toEqual([]);
    const installs = all.filter(isInstallPhase);
    expect(installs.map((operation) => operation.status).sort()).toEqual(["ACCEPTED", "CANCELLED"]);
    const stopped = installs.find((operation) => operation.status === "CANCELLED")!;
    const again = installs.find((operation) => operation.status !== "CANCELLED")!;
    expect(stopped.id).toBe(install.operation.id);
    expect(await workspaceOf(w)).toMatchObject({ status: "BUSY", activeOperationId: again.id });
  });

  it("a failed install is the failed preparation's own stop: the task reads setup failed with the install's words, coding never starts, and the task's slot goes back", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    await finish(w, install.operation, undefined, "FAILED", "the install ran out of disk space");
    expect(await workspaceOf(w)).toMatchObject({ status: "PREPARATION_FAILED", activeOperationId: null });
    const view = await viewOf(w);
    expect(view).toMatchObject({ status: "FAILED", failure: { category: "setup_failed" } });
    expect(JSON.stringify(view)).toContain("the install ran out of disk space");
    expect(await w.h.store.get(prepareWatchKey(w.company, install.operation.createdAt, w.workspaceId))).toBeUndefined();
    // The place is given back once, whichever comes first: the failed preparation's release, or the parking of a task that waits on a person (this one waits for the owner's plan).
    const gone = (await taskOf(w)) as unknown as { releasedAt?: string; placeParkedAt?: string };
    expect(gone.releasedAt ?? gone.placeParkedAt, "the slot is given back, as for a failed preparation").toBeDefined();
    expect((await w.h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }))?.["count"], "and only once").toBe(0);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "nothing runs on a workspace that never installed").toEqual([]);
    expect(await prepares(w)).toHaveLength(2);
  });

  it("a worker rolled back after the clone (it no longer lists the phases, and would read the pending clone as ready) is never sent the install: it ends as a failed preparation with the too-old words, and nothing is coded", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    // From here the machine's worker is an older build.
    const health = w.h.machines.health.bind(w.h.machines);
    w.h.machines.health = async (id) => ({ ...(await health(id)), features: WITHOUT_PHASES });
    await w.h.flow.dispatchOnce({ maxMessages: 10 });
    const install = (await prepares(w)).find(isInstallPhase)!;
    expect(install).toMatchObject({ status: "FAILED", error: "this worker is too old to run this step; upgrade it" });
    expect(await workspaceOf(w)).toMatchObject({ status: "PREPARATION_FAILED" });
    expect(w.h.machines.delivered(((await workspaceOf(w)).machine)!.machineId).filter((job) => job.kind === "prepare" && job.payload["phase"] === "install"), "nothing was delivered").toEqual([]);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT")).toEqual([]);
  });

  it("an install that never answers is ended by the preparation watch after its 50 minutes, never left hanging", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    w.h.clock.advance(51 * 60);
    await w.h.flow.sweepRunsOnce();
    const ended = (await operationsOf(w)).find((operation) => operation.id === install.operation.id)!;
    expect(ended).toMatchObject({ status: "FAILED" });
    expect(ended.error).toContain("setup did not finish");
    expect(await workspaceOf(w)).toMatchObject({ status: "PREPARATION_FAILED" });
    expect(await viewOf(w)).toMatchObject({ status: "FAILED" });
  });

  it("a Stop of the install stops its machine and keeps the task: the workspace is idle and still pending, nothing is given back, and the next step starts the install again", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    const machineId = ((await workspaceOf(w)).machine)!.machineId;
    const stopped: string[] = [];
    const stop = w.h.machines.stop.bind(w.h.machines);
    w.h.machines.stop = async (id) => { stopped.push(id); return stop(id); };
    expect(await cancelTask(w.h.deps, w.taskId)).toEqual({ nothingRunning: false });
    expect(stopped, "the machine is released").toEqual([machineId]);
    expect((await operationsOf(w)).find((operation) => operation.id === install.operation.id)).toMatchObject({ status: "CANCELLED" });
    expect(await workspaceOf(w)).toMatchObject({ status: "READY", activeOperationId: null, installPending: true });
    expect(((await taskOf(w)) as unknown as { releasedAt?: string }).releasedAt, "the task keeps its slot").toBeUndefined();
    expect(await viewOf(w), "not failed").not.toMatchObject({ status: "FAILED" });
    expect(await w.h.store.get(prepareWatchKey(w.company, install.operation.createdAt, w.workspaceId)), "the stopped install's watch row is gone").toBeUndefined();
  });

  it("closing the task while the install runs interrupts it, closes the workspace and terminates the machine", async () => {
    const { w } = await startPhased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    const machineId = ((await workspaceOf(w)).machine)!.machineId;
    const terminated: string[] = [];
    const terminate = w.h.machines.terminate.bind(w.h.machines);
    w.h.machines.terminate = async (id) => { terminated.push(id); return terminate(id); };
    await w.h.flow.close(w.h.owner, w.taskId);
    expect((await operationsOf(w)).find((operation) => operation.id === install.operation.id)).toMatchObject({ status: "INTERRUPTED" });
    expect(await workspaceOf(w)).toMatchObject({ status: "CLOSED", activeOperationId: null });
    expect(terminated).toEqual([machineId]);
    // The install's late answer changes nothing (the workspace is closed under a new fence).
    expect(await finish(w, install.operation, prepared({ setup: SETUP_OK }))).toEqual({ duplicate: true });
    expect(await workspaceOf(w)).toMatchObject({ status: "CLOSED" });
  });
});

describe("a project with no saved setup takes the clone phase (G1205-246: a question task never pays for the install)", () => {
  const unset = [{ repo: "demo", state: "not_set_up" }];
  const nothing = { setup: [], readiness: [] };

  it("with no saved setup and nothing detected to install, the stored preparation asks for the clone phase and the worker is sent one pass: no phase, no install pending", async () => {
    const w = await world({ mode: "never" });
    expect((await prepareOf(w, w.workspaceId)).dispatch.payload).toEqual({ setupMode: "best_effort", phase: "clone" });
    const job = await nextJob(w);
    expect(job.invocation.kind).toBe("prepare");
    expect(job.invocation.payload).not.toHaveProperty("phase");
    expect(job.invocation.payload).toMatchObject({ setupMode: "best_effort", project: { setup: [], readiness: [] } });
  });

  it("asks for the clone phase when a repository has no saved setup, though nothing is known to install yet", () => {
    expect(clonePhaseFields(true, {}, { ...nothing, pins: unset })).toEqual({ phase: "clone" });
    expect(clonePhaseFields(true, {}, { setup: [{}], readiness: [], pins: [] })).toEqual({ phase: "clone" });
  });

  it("never for a project with a dev container, a task that is not a workflow, or nothing unset and nothing to run", () => {
    expect(clonePhaseFields(true, { devcontainer: {} }, { ...nothing, pins: unset })).toEqual({});
    expect(clonePhaseFields(false, {}, { ...nothing, pins: unset })).toEqual({});
    expect(clonePhaseFields(true, {}, { ...nothing, pins: [{ state: "saved" }] })).toEqual({});
    expect(clonePhaseFields(true, {}, nothing)).toEqual({});
  });

  it("the dispatcher keeps the phase when the worker has lines to run (setup or readiness), and drops it only when both are empty lists", () => {
    const kept = (forWorker: { setup?: unknown; readiness?: unknown }) => { const payload: Record<string, unknown> = { phase: "clone" }; withoutIdleClonePhase(payload, forWorker); return payload["phase"]; };
    expect(kept({ setup: [{}], readiness: [] })).toBe("clone");
    expect(kept({ setup: [], readiness: [{}] })).toBe("clone");
    expect(kept({ setup: [], readiness: [] })).toBeUndefined();
    // A shape this does not know is left as it was: only an empty pair of lists is known to need nothing.
    expect(kept({})).toBe("clone");
    const install: Record<string, unknown> = { phase: "install" };
    withoutIdleClonePhase(install, { setup: [], readiness: [] });
    expect(install["phase"]).toBe("install");
  });

  it("a question task's setup is not news: an answered task's view carries no setup notice and no setup failure, while an ordinary task's still does", async () => {
    const w = await world({ mode: "never" });
    const task = await taskOf(w);
    const failed = { setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", summary: "it stopped" }], steps: [] };
    const base = { ...task, setupOutcome: failed } as typeof task;
    expect(await taskViewOf(w.h.deps, base)).toHaveProperty("setupFailure");
    const answered = { ...base, workflow: { ...task.workflow, outcome: "ANSWERED" } } as typeof task;
    const view = await taskViewOf(w.h.deps, answered);
    expect(view).not.toHaveProperty("setupFailure");
    expect(view).not.toHaveProperty("setupRecheck");
  });
});

describe("a CODE task on a project with no saved setup, end to end on the broker (G1205-246: the install starts on demand, with the lines Rovara detects)", () => {
  const PNPM_FILES: Record<string, string> = { "README.md": "readme", "package.json": "{\"private\":true,\"packageManager\":\"pnpm@9.12.0\"}", "pnpm-lock.yaml": "lock", "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "packages/a/package.json": "{\"name\":\"a\"}" };
  const INSTALL_LINE = "corepack pnpm install --frozen-lockfile";
  const FAILED_SETUP = { setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 1, reason: "exited", summary: "ERR_PNPM_FETCH_404" }], steps: [] };

  /** The default project (no saved setup: its repository's pin is `not_set_up`) over a code host that holds a pnpm workspace, so the dispatcher detects its install lines. */
  async function unsetWithHost(): Promise<World> {
    const w = await world({ mode: "never" });
    const registry = createAdapterRegistry();
    const host = new FakeCodeHost(new FakeHostModel({ url: definition.repositories[0]!.url, id: "1", fullName: "example/demo", initialFiles: PNPM_FILES }));
    // The project's repository names no host, so it is served by the standard one; the fake stands in for it.
    registry.register("code-host", "github", Object.assign(Object.create(host) as FakeCodeHost, { kind: "github" }));
    w.h.deps.codeHosts = registry;
    return w;
  }
  /** The setup lines a preparation's invocation carries, each as one command line. */
  const setupOf = (job: Awaited<ReturnType<typeof nextJob>>): string[] => ((job.invocation.payload as { project?: { setup?: Array<{ executable: string; args: string[] }> } }).project?.setup ?? []).map((step) => [step.executable, ...step.args].join(" "));

  it("clone first with the detected lines withheld, the reading steps at once, then the install with those lines before any coding; a failed install is the setup's note, never a stop or Rovara's failure, and coding goes on", async () => {
    const w = await unsetWithHost();
    expect((await taskOf(w)).environmentPin, "the project has no saved setup").toEqual([{ repo: "demo", state: "not_set_up" }]);
    const clone = await nextJob(w);
    // The clone phase is kept: there is something to install (the detected pnpm lines), so it is put off. The worker's clone phase runs none of them (tests/integration/prepare-pnpm-workspace-1206b.test.ts).
    expect(clone.invocation).toMatchObject({ kind: "prepare", payload: { setupMode: "best_effort", phase: "clone" } });
    expect(setupOf(clone)).toContain(INSTALL_LINE);
    await finish(w, clone.operation, prepared({ installPending: true }));
    expect(await workspaceOf(w)).toMatchObject({ installPending: true });

    // Understand, the plan and its check are reading steps: they run on the clone, and no install is started between them.
    await toPlanForOwner(w);
    expect((await operationsOf(w)).filter((operation) => operation.kind === "task").map((operation) => operation.workflowMode).sort()).toEqual(["PLAN", "PLAN_CRITIQUE", "UNDERSTAND"]);

    // The install phase: its own preparation, sent the same detected lines (detected again at its dispatch).
    const install = await nextJob(w);
    expect(install.invocation).toMatchObject({ kind: "prepare", payload: { setupMode: "best_effort", phase: "install" } });
    expect(setupOf(install)).toContain(INSTALL_LINE);

    // Coding (the first step that edits or runs a check) waits for it.
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "nothing edits or checks before the install ends").toEqual([]);
    expect(await workspaceOf(w)).toMatchObject({ status: "BUSY", activeOperationId: install.operation.id, installPending: true });

    // The install's pnpm line fails (best effort: the preparation itself succeeds and says which step stopped).
    await finish(w, install.operation, prepared({ setup: FAILED_SETUP }));
    expect(["READY", "BUSY"], "the workspace is released (or already holds coding), never failed").toContain((await workspaceOf(w)).status);
    expect(await workspaceOf(w)).not.toHaveProperty("installPending");
    const task = await taskOf(w);
    expect((task as unknown as { setupOutcome?: unknown }).setupOutcome).toMatchObject({ setup: "failed" });
    // Its checks that cannot run are the environment's (the auto-fix signal), never the agent's or Rovara's failure.
    expect(setupOutcomeFacts(task as never)).toEqual({ setupFailedInTask: true });
    const view = await viewOf(w);
    expect(view.status).not.toMatch(/FAILED/u);
    expect(view).toMatchObject({ setupRecheck: SETUP_UNFINISHED_NOTICE });
    expect(view.setupFailure, "the step that stopped the setup is named").toBeDefined();
    expect(task.workflow.state, "never a block").not.toBe("BLOCKED");
    const coding = await nextJob(w);
    expect(coding.invocation.payload, "coding starts once the install has run").toMatchObject({ workflowMode: "IMPLEMENT" });
    expect(await prepares(w), "one clone and one install").toHaveLength(2);
  });
});


// HO-03 (E2E-C alarm 4): an install whose restore could not REACH its package registry stops the task at setup, before any coding round, and says which registry.
describe("an install that could not reach its package registry stops at setup, before any coding round", () => {
  const NET_FAILED = { setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 1, command: "dotnet restore", outputTail: "Demo.Tests.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n  Name or service not known (api.nuget.org:443)" }], steps: [] };
  const seen = new WeakMap<World, Array<Record<string, unknown>>>();
  /** Starts a task whose flow's log lines are kept. */
  const phased = async (): Promise<{ w: World }> => {
    const { w } = await startPhased();
    const lines: Array<Record<string, unknown>> = [];
    seen.set(w, lines);
    w.h.deps.log = (entry) => { lines.push(entry); };
    return { w };
  };
  const logsOf = (w: World) => (seen.get(w) ?? []).filter((line) => line["event"] === "task_flow.setup_registry_unreachable");

  it("blocks the coding step that was waiting with INSTALL_FAILED worded for the registry, keeps no setup outcome, and starts no coding", async () => {
    const { w } = await phased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    await finish(w, install.operation, prepared({ setup: NET_FAILED }));
    const task = await taskOf(w);
    expect(task.workflow).toMatchObject({ stage: "IMPLEMENT", state: "BLOCKED" });
    expect((task as unknown as { setupOutcome?: unknown }).setupOutcome, "the outcome of a run that installed nothing is not kept as the task's setup").toBeUndefined();
    expect(task.workflow.blockStop?.stop).toMatchObject({ code: "INSTALL_FAILED", params: { registry: "NuGet", host: "api.nuget.org" }, fixer: "admin" });
    expect(task.workflow.blockReason).toContain("Rovara could not reach the NuGet package registry (api.nuget.org)");
    expect(task.workflow.blockReason?.toLowerCase()).not.toContain("test");
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "no coding round").toEqual([]);
    expect(await workspaceOf(w)).toMatchObject({ status: "READY", installPending: true, activeOperationId: null });
    expect(logsOf(w)).toEqual([expect.objectContaining({ taskId: w.taskId, registry: "NuGet", host: "api.nuget.org", stepDue: true, installPendingMarked: true })]);
    const view = await viewOf(w);
    expect(JSON.stringify(view)).toContain("Rovara could not reach the NuGet package registry (api.nuget.org)");
  });

  it("Retry runs the install again, and coding starts only when it ends well", async () => {
    const { w } = await phased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    await finish(w, install.operation, prepared({ setup: NET_FAILED }));
    expect((await taskOf(w)).workflow.state).toBe("BLOCKED");
    await retryBlockedStep(w.h.deps, w.taskId);
    const again = await nextJob(w);
    expect(again.invocation).toMatchObject({ kind: "prepare", payload: { setupMode: "best_effort", phase: "install" } });
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "still no coding while the install runs").toEqual([]);
    await finish(w, again.operation, prepared({ setup: SETUP_OK }));
    expect((await taskOf(w)) as unknown as { setupOutcome?: unknown }).toMatchObject({ setupOutcome: SETUP_OK });
    const coding = await nextJob(w);
    expect(coding.invocation.payload).toMatchObject({ workflowMode: "IMPLEMENT" });
    expect(await prepares(w), "one clone and two installs").toHaveLength(3);
  });

  it("stops nothing while the plan waits for its owner, and the owner's approval meets the install again", async () => {
    const { w } = await phased();
    await toPlanForOwner(w);
    const install = await nextJob(w);
    await finish(w, install.operation, prepared({ setup: NET_FAILED }));
    const waiting = await taskOf(w);
    expect(waiting.workflow).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
    expect(await workspaceOf(w)).toMatchObject({ status: "READY", installPending: true });
    expect(logsOf(w)).toEqual([expect.objectContaining({ stepDue: false })]);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "coding waits for a restore that worked").toEqual([]);
    expect((await prepares(w)).filter(isInstallPhase), "the install is asked for again").toHaveLength(2);
  });

  it("is only for a registry that could not be reached: a setup that failed for any other reason still goes on to coding as before", async () => {
    for (const failure of [
      { stage: "setup", index: 0, reason: "exited", exitCode: 1, command: "dotnet restore", outputTail: "error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n  Response status code does not indicate success: 401 (Unauthorized)." },
      { stage: "setup", index: 0, reason: "exited", exitCode: 2, command: "make setup", outputTail: "make: *** [setup] Error 2" },
    ]) {
      const { w } = await phased();
      await toPlanForOwner(w);
      const install = await nextJob(w);
      await approvePlan(w);
      await w.h.flow.sweepOnce();
      await finish(w, install.operation, prepared({ setup: { setup: "failed", readinessSkipped: true, failed: [failure], steps: [] } }));
      expect((await taskOf(w)).workflow.state, "never a block").not.toBe("BLOCKED");
      expect((await taskOf(w)) as unknown as { setupOutcome?: unknown }).toMatchObject({ setupOutcome: { setup: "failed" } });
      expect((await nextJob(w)).invocation.payload).toMatchObject({ workflowMode: "IMPLEMENT" });
      expect(logsOf(w)).toEqual([]);
    }
  });

  it("an older worker's one-pass preparation is unchanged: its outcome is kept and the task goes on", async () => {
    const w = await world({ mode: "never", install: true, features: WITHOUT_PHASES });
    seen.set(w, []);
    w.h.deps.log = (entry) => { seen.get(w)!.push(entry); };
    const first = await nextJob(w);
    await finish(w, first.operation, prepared({ setup: NET_FAILED }));
    expect((await taskOf(w)) as unknown as { setupOutcome?: unknown }).toMatchObject({ setupOutcome: { setup: "failed" } });
    expect(logsOf(w)).toEqual([]);
  });
});
