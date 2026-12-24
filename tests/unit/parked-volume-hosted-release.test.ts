// A parked task's machine and volume are released on hosted through the broker's OWN worker wiring (brokerCoreWorkerMachines over the real SessionManager), not a fake adapter: the broker's wiring once left out
// `releaseForResume`, so every release was refused after the workspace had already been marked released, and the machine and its volume were kept for ever (parked-volumes.ts, session-worker-machines.ts).
// Park, release, resume: the deleter takes the instance and the volume, the task stays parked with its published work, and the next start makes a new machine with a new, empty volume (never the deleted one).
import { describe, expect, it } from "vitest";
import { MachineError, agentXError, change, type JsonValue, type WorkerMachines } from "@agentx/contracts";
import { brokerCoreWorkerMachines } from "../../packages/broker/src/aws/worker-machines/broker-core.js";
import { SessionWorkerFleet } from "../../packages/broker/src/aws/worker-machines/session-worker-machines.js";
import type { SessionManager } from "../../packages/broker/src/aws/sessions.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { parkedRowKey, releaseParkedVolume } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { startRePrepare } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { fromDocument, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { COMPANY, createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { DELETER_ARN, PROVISIONER_ARN, TABLE, createSessionMachinesWorld, type SessionMachinesWorld } from "../support/session-machines-world.js";

const DIGEST = "d".repeat(64);
const BASE = "b".repeat(40);
const pullRequest = { repositoryId: "demo", number: 1, url: "https://examplehost/example/demo/pull/1", headSha: "a".repeat(40), headTreeSha: "7".repeat(40), candidateDigest: DIGEST, required: true, state: "OPEN" };
/** A pull request open and holding exactly the reviewed code: everything the task made is published. */
const published = { stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo" }] }, pullRequests: [pullRequest] };

type BrokerSessions = Pick<SessionManager, "get" | "deleteSession" | "requestStop" | "releaseForResume">;

interface Hosted {
  h: Harness;
  world: SessionMachinesWorld;
  /** The dispatcher's adapter: the only one that starts machines. */
  dispatcher: WorkerMachines;
  /** The task flow as the broker runs it: its machines are the broker's own wiring. */
  deps: TaskFlowDeps;
  lines: Array<Record<string, unknown>>;
}

function hosted(sessions?: (world: SessionMachinesWorld) => BrokerSessions): Hosted {
  const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
  const world = createSessionMachinesWorld();
  const broker = new SessionWorkerFleet(brokerCoreWorkerMachines({ sessions: sessions?.(world) ?? world.sessions, documentClient: world.db, tableName: TABLE })).forCompany(COMPANY);
  const lines: Array<Record<string, unknown>> = [];
  h.deps.log = (line) => { lines.push(line); };
  return { h, world, dispatcher: world.machinesFor(COMPANY), deps: { ...h.deps, machines: broker }, lines };
}

const workspaceOf = async (h: Harness, workspaceId: string): Promise<WorkspaceRecord> => fromDocument<WorkspaceRecord>(await h.store.get(workspaceKey(h.deps.companyId, workspaceId)))!;
const deleterRuns = (world: SessionMachinesWorld) => world.executions.filter((execution) => execution.stateMachineArn === DELETER_ARN);
const eventsOf = (lines: Array<Record<string, unknown>>, event: string) => lines.filter((line) => line["event"] === event);

/** A task waiting on its open pull request, its workspace idle on a real session (instance and volume) that the dispatcher started, parked. */
async function parkedOnSession(w: Hosted): Promise<{ taskId: string; workspaceId: string; machineId: string; instanceId: string; volumeId: string }> {
  const { h, world } = w;
  await h.registerProject();
  h.clock.advance(1);
  const { task } = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true as const });
  const workspaceId = task.workspaceId;
  // The broker reads the workspace's company from its record before every operation.
  world.db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", status: "READY", fence: 1, projectName: "payments", projectRevision: 1, companyId: COMPANY, orgId: COMPANY });
  const handle = await w.dispatcher.start({ machineKey: workspaceId, companyId: COMPANY });
  await world.settle();
  const session = (await world.sessions.get(workspaceId))!;
  expect(session).toMatchObject({ state: "READY" });
  await h.store.update({ key: workspaceKey(h.deps.companyId, workspaceId), ops: [change.set("status", "READY"), change.set("activeOperationId", null), change.set("machine", { machineId: handle.machineId, machineKey: handle.machineKey })] });
  const current = (await readTask(h.deps, task.taskId))!;
  await h.store.update({ key: taskKey(task.taskId), ops: [
    change.set("preparedBase", [{ repositoryId: "demo", baseCommitSha: BASE }] as JsonValue),
    change.set("workflow", { ...current.workflow!, revision: current.workflow!.revision + 1, ...published } as unknown as JsonValue),
  ] });
  h.clock.advance(1);
  await syncParkedPlaces(h.deps, current.charge);
  return { taskId: task.taskId, workspaceId, machineId: handle.machineId, instanceId: session.instanceId!, volumeId: session.volumeId! };
}

describe("a parked task's machine and volume are released through the broker's own wiring", () => {
  it("the deleter takes the instance and the volume, the session stays resumable, and the task stays open and parked with its published work", async () => {
    const w = hosted();
    const one = await parkedOnSession(w);
    const task = (await readTask(w.h.deps, one.taskId))!;
    expect(await releaseParkedVolume(w.deps, task)).toBe(true);
    expect(deleterRuns(w.world)).toMatchObject([{ input: { workspaceId: one.workspaceId, volumeId: one.volumeId } }]);
    await w.world.settle();
    expect(await w.world.sessions.get(one.workspaceId)).toMatchObject({ state: "DELETED", resumable: true });
    expect(w.world.instances.get(one.instanceId)?.running).toBe(false);
    const workspace = await workspaceOf(w.h, one.workspaceId);
    expect(workspace.volumeReleasedAt).toBeDefined();
    expect(workspace.machine, "the workspace no longer says it holds a machine").toBeUndefined();
    expect(workspace).toMatchObject({ status: "READY", activeOperationId: null, releasedMachineId: one.machineId });
    expect((await w.h.store.get(parkedRowKey(task.charge, one.taskId)))?.["volumeReleasedAt"]).toBeDefined();
    const after = (await readTask(w.h.deps, one.taskId))!;
    expect(after.closedAt).toBeUndefined();
    expect(after.placeParkedAt).toBeDefined();
    expect(after.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", pullRequests: [pullRequest] });
    expect(after.preparedBase).toEqual([{ repositoryId: "demo", baseCommitSha: BASE }]);
    expect(eventsOf(w.lines, "task_flow.parked_volume_released")).toEqual([expect.objectContaining({ taskId: one.taskId, reason: "work_published" })]);
    expect(eventsOf(w.lines, "task_flow.parked_volume_release_failed")).toEqual([]);
    // Released once: another pass destroys nothing more.
    expect(await releaseParkedVolume(w.deps, (await readTask(w.h.deps, one.taskId))!)).toBe(false);
    expect(deleterRuns(w.world)).toHaveLength(1);
  });

  it("resumes on a new machine with a new, empty volume: a start while the deletion runs waits and never reaches the old volume, and the workspace is prepared again at the task's base first", async () => {
    const w = hosted();
    const one = await parkedOnSession(w);
    expect(await releaseParkedVolume(w.deps, (await readTask(w.h.deps, one.taskId))!)).toBe(true);
    // The deletion has not ended: the dispatcher's start is told to try again (the core retries), and no machine is started on the volume being deleted.
    await expect(w.dispatcher.start({ machineKey: one.workspaceId, companyId: COMPANY })).rejects.toMatchObject({ code: "unavailable" });
    expect(w.world.executions.filter((execution) => execution.stateMachineArn === PROVISIONER_ARN)).toHaveLength(1);
    await w.world.settle();
    const again = await w.dispatcher.start({ machineKey: one.workspaceId, companyId: COMPANY });
    await w.world.settle();
    const provisions = w.world.executions.filter((execution) => execution.stateMachineArn === PROVISIONER_ARN);
    expect(provisions).toHaveLength(2);
    expect(provisions[1]!.input, "the new generation makes a new, empty volume").toMatchObject({ volumeId: null });
    const session = (await w.world.sessions.get(one.workspaceId))!;
    expect(session.state).toBe("READY");
    expect(session.volumeId).toBeDefined();
    expect(session.volumeId).not.toBe(one.volumeId);
    expect(session.resumable).toBeUndefined();
    expect((await w.dispatcher.health(again.machineId)).state).toBe("ready");
    // The next step prepares the workspace again first, pinned to the commit the task started from.
    const task = (await readTask(w.h.deps, one.taskId))!;
    expect(await startRePrepare(w.deps, task, await workspaceOf(w.h, one.workspaceId))).toBe(true);
    expect(eventsOf(w.lines, "task_flow.re_prepare_started")).toHaveLength(1);
  });

  it("a workspace an earlier pass marked released but whose machine was kept (the release was refused) is released by the next pass, volume and all, after its idle instance was already stopped", async () => {
    const w = hosted();
    const one = await parkedOnSession(w);
    // As the ones left behind are found: the idle instance ended, the session STOPPED, its volume kept and unattached.
    await w.dispatcher.stop(one.machineId);
    await w.world.reap();
    await w.world.reap();
    expect(await w.world.sessions.get(one.workspaceId)).toMatchObject({ state: "STOPPED", volumeId: one.volumeId });
    await w.h.store.update({ key: workspaceKey(w.h.deps.companyId, one.workspaceId), ops: [change.set("volumeReleasedAt", "2026-11-09T09:00:00.000Z")] });
    expect(await releaseParkedVolume(w.deps, (await readTask(w.h.deps, one.taskId))!)).toBe(true);
    expect(deleterRuns(w.world)).toMatchObject([{ input: { workspaceId: one.workspaceId, volumeId: one.volumeId } }]);
    await w.world.settle();
    expect(await w.world.sessions.get(one.workspaceId)).toMatchObject({ state: "DELETED", resumable: true });
    expect(w.world.instances.get(one.instanceId)?.running).toBe(false);
    expect((await workspaceOf(w.h, one.workspaceId)).machine).toBeUndefined();
  });
});

describe("a release that fails keeps the machine and the work", () => {
  it("a fault that may pass keeps the claim, logs its code, and the next pass releases it", async () => {
    let faults = 1;
    const w = hosted((world) => ({
      get: (id) => world.sessions.get(id), deleteSession: (id) => world.sessions.deleteSession(id), requestStop: (id) => world.sessions.requestStop(id),
      releaseForResume: async (id) => {
        if (faults > 0) { faults -= 1; throw agentXError("WORKSPACE_BUSY", "workspace compute is starting; retry the close"); }
        return world.sessions.releaseForResume(id);
      },
    }));
    const one = await parkedOnSession(w);
    expect(await releaseParkedVolume(w.deps, (await readTask(w.h.deps, one.taskId))!)).toBe(false);
    expect(eventsOf(w.lines, "task_flow.parked_volume_release_failed")).toEqual([expect.objectContaining({ taskId: one.taskId, code: "unavailable" })]);
    expect(deleterRuns(w.world)).toEqual([]);
    expect(await w.world.sessions.get(one.workspaceId)).toMatchObject({ state: "READY", volumeId: one.volumeId });
    // The claim stays (a step that starts meanwhile prepares again rather than trust a volume about to go); the machine is still the workspace's.
    const held = await workspaceOf(w.h, one.workspaceId);
    expect(held.volumeReleasedAt).toBeDefined();
    expect(held.machine?.machineId).toBe(one.machineId);
    expect(await releaseParkedVolume(w.deps, (await readTask(w.h.deps, one.taskId))!)).toBe(true);
    await w.world.settle();
    expect(await w.world.sessions.get(one.workspaceId)).toMatchObject({ state: "DELETED", resumable: true });
  });

  it("a refusal takes the claim back: the workspace never says released while it keeps its machine and volume", async () => {
    const w = hosted();
    const one = await parkedOnSession(w);
    const broker = w.deps.machines;
    const refusing = new Proxy(broker, {
      get(target, property) {
        if (property === "releaseVolume") return async () => { throw new MachineError("rejected", "this adapter cannot release a volume of an open workspace"); };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect(await releaseParkedVolume({ ...w.deps, machines: refusing }, (await readTask(w.h.deps, one.taskId))!)).toBe(false);
    expect(eventsOf(w.lines, "task_flow.parked_volume_release_failed")).toEqual([expect.objectContaining({ taskId: one.taskId, code: "rejected" })]);
    const workspace = await workspaceOf(w.h, one.workspaceId);
    expect(workspace.volumeReleasedAt).toBeUndefined();
    expect(workspace.machine?.machineId).toBe(one.machineId);
    expect(await w.world.sessions.get(one.workspaceId)).toMatchObject({ state: "READY", volumeId: one.volumeId });
    expect(deleterRuns(w.world)).toEqual([]);
  });

  it("a refusal never takes back a claim a newer step holds", async () => {
    const w = hosted();
    const one = await parkedOnSession(w);
    const broker = w.deps.machines;
    const key = workspaceKey(w.h.deps.companyId, one.workspaceId);
    // A resume took the workspace between the destroy's check and the refusal: it holds it under the next fence.
    const refusing = new Proxy(broker, {
      get(target, property) {
        if (property === "releaseVolume") {
          return async () => {
            const at = await workspaceOf(w.h, one.workspaceId);
            await w.h.store.update({ key, ops: [change.set("fence", at.fence + 1), change.set("status", "BUSY"), change.set("activeOperationId", "op-resume")] });
            throw new MachineError("rejected", "refused");
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect(await releaseParkedVolume({ ...w.deps, machines: refusing }, (await readTask(w.h.deps, one.taskId))!)).toBe(false);
    expect((await workspaceOf(w.h, one.workspaceId)).volumeReleasedAt, "the resume's preparation reads the mark it started under").toBeDefined();
  });
});
