// What parked tasks keep (core/task-flow/parked-volumes.ts, re-prepare.ts): a task that waits on a person always gives its place back; the workspace volumes parked tasks hold are bounded. Past 25, the OLDEST parked task whose work is
// all published has its machine and volume released (as a close releases them) and says so on its workspace; unpublished work is never released; nothing safe to release is logged once a day and the task is parked all the same; and the
// next step of a released task prepares its workspace again first.
import { describe, expect, it } from "vitest";
import { change, decideWorkflow, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { OPERATION_SK_PREFIX, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { PARKED_VOLUMES_MAX, boundParkedVolumes, parkedRowKey, releaseParkedVolume, releaseReasonOf } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { fromDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { BASE, NOW, finish, nextJob, plannedStructured, taskOf, world, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";

const DIGEST = "d".repeat(64);
const MEMBER = { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" };
const counter = async (h: Harness): Promise<number | undefined> => (await h.store.get(MEMBER))?.count as number | undefined;
const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}
const pullRequest = { repositoryId: "demo", number: 1, url: "https://examplehost/example/demo/pull/1", headSha: "a".repeat(40), candidateDigest: DIGEST, required: true, state: "OPEN" };
/** A pull request open and holding exactly the reviewed code: everything the task made is published. */
const published = { stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo" }] }, pullRequests: [pullRequest] };
/** A plan waiting for its owner: nothing was built. */
const planWaiting = { stage: "PLAN_REVIEW", state: "WAITING" };
/** Code was built and checked, and a step stopped before any pull request: the work lives only on the volume. */
const unpublished = { stage: "REVIEW", state: "BLOCKED", blockReason: "a review found a problem", candidate: { digest: DIGEST } };

const workspaceOf = async (h: Harness, workspaceId: string): Promise<WorkspaceRecord> => fromDocument<WorkspaceRecord>(await h.store.get(workspaceKey(h.deps.companyId, workspaceId)))!;
/** The workspace idle with a machine, as a task that waits for a person has it: the preparation ended and a machine was started for it. */
async function idleWithMachine(h: Harness, taskId: string): Promise<string> {
  const task = (await readTask(h.deps, taskId))!;
  const handle = await h.machines.start({ machineKey: task.workspaceId, companyId: h.deps.companyId });
  await h.store.update({ key: workspaceKey(h.deps.companyId, task.workspaceId), ops: [change.set("status", "READY"), change.set("activeOperationId", null), change.set("machine", { machineId: handle.machineId, machineKey: handle.machineKey })] });
  return handle.machineId;
}
/** Starts a task, leaves it waiting on a person with a machine, and parks it. Time moves on so the parked order is the start order. */
async function parked(h: Harness, label: string, workflow: Record<string, unknown>): Promise<{ taskId: string; machineId: string }> {
  const { task } = await start(h, label);
  const machineId = await idleWithMachine(h, task.taskId);
  await setWorkflow(h, task.taskId, workflow);
  h.clock.advance(1);
  await syncParkedPlaces(h.deps, (await readTask(h.deps, task.taskId))!.charge);
  return { taskId: task.taskId, machineId };
}
function logsOf(h: Harness): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = [];
  h.deps.log = (line) => { lines.push(line); };
  return lines;
}
const eventsOf = (lines: Array<Record<string, unknown>>, event: string) => lines.filter((line) => line["event"] === event);

describe("which parked work is all published", () => {
  const wf = (patch: Record<string, unknown>) => ({ stage: "PLAN_REVIEW", state: "WAITING", ...patch }) as never;
  it("is a pull request open with exactly the reviewed code, or a task that built nothing", () => {
    expect(releaseReasonOf(wf(published))).toBe("work_published");
    expect(releaseReasonOf(wf(planWaiting))).toBe("nothing_to_publish");
    expect(releaseReasonOf(wf({ stage: "UNDERSTAND", state: "WAITING" }))).toBe("nothing_to_publish");
    expect(releaseReasonOf(wf({ stage: "PLAN", state: "BLOCKED" }))).toBe("nothing_to_publish");
  });

  it("is never code that was built and is not on an open pull request holding exactly it", () => {
    expect(releaseReasonOf(wf(unpublished))).toBeUndefined();
    expect(releaseReasonOf(wf({ stage: "IMPLEMENT", state: "BLOCKED" }))).toBeUndefined();
    expect(releaseReasonOf(wf({ stage: "VERIFY", state: "BLOCKED" }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...planWaiting, candidate: { digest: DIGEST } }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, pullRequests: [{ ...pullRequest, state: "CLOSED" }] }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, pullRequests: [{ ...pullRequest, candidateDigest: "e".repeat(64) }] }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, pullRequests: [pullRequest, { ...pullRequest, repositoryId: "other", state: "UNKNOWN" }] }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, pullRequests: [{ ...pullRequest, headSha: undefined }] }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, pullRequests: [] }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, fixSource: "feedback" }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, branchSync: { baseCommit: BASE } }))).toBeUndefined();
    expect(releaseReasonOf(wf({ ...published, state: "BLOCKED" }))).toBeUndefined();
  });

  it("is never a task with more than one repository or pull request: a fix after a re-prepare would start on the base, not the pull request's head", () => {
    // Two open pull requests, both at exactly the reviewed code: the worker restores a fix's start only for one pull request in a one-repository workspace.
    expect(releaseReasonOf(wf({ ...published, candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo" }, { repositoryId: "other" }] }, pullRequests: [pullRequest, { ...pullRequest, repositoryId: "other", number: 2 }] }))).toBeUndefined();
    // One pull request in a two-repository workspace (the other repository unchanged): the same.
    expect(releaseReasonOf(wf({ ...published, candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo" }, { repositoryId: "other" }] } }))).toBeUndefined();
    // A candidate that names no repositories cannot be shown to hold one.
    expect(releaseReasonOf(wf({ ...published, candidate: { digest: DIGEST } }))).toBeUndefined();
  });
});

describe("the bound on the volumes parked tasks hold", () => {
  it(`past ${String(PARKED_VOLUMES_MAX)} parked tasks the OLDEST published ones are released, the task stays open and parked, its workspace says so, and the counters do not move`, async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const lines = logsOf(h);
    const tasks: Array<{ taskId: string; machineId: string }> = [];
    for (let n = 0; n < PARKED_VOLUMES_MAX; n += 1) tasks.push(await parked(h, `published ${String(n)}`, published));
    expect(h.machines.released, "at the bound nothing is released").toEqual([]);
    const before = await counter(h);
    tasks.push(await parked(h, "the 26th", published));
    tasks.push(await parked(h, "the 27th", planWaiting));
    // The two oldest went, in the order they were parked; nobody else was touched.
    expect(h.machines.released).toEqual([tasks[0]!.machineId, tasks[1]!.machineId]);
    for (const [index, entry] of tasks.entries()) {
      const task = (await readTask(h.deps, entry.taskId))!;
      const workspace = await workspaceOf(h, task.workspaceId);
      const row = await h.store.get(parkedRowKey(task.charge, entry.taskId));
      expect(task.closedAt, "still open").toBeUndefined();
      expect(task.placeParkedAt, "still parked").toBeDefined();
      expect(row, "its parked row stays").toBeDefined();
      if (index < 2) {
        expect(workspace.volumeReleasedAt, "the record says the workspace was released").toBeDefined();
        expect(workspace.machine).toBeUndefined();
        expect(workspace).toMatchObject({ status: "READY", activeOperationId: null });
        expect(row?.["volumeReleasedAt"]).toBeDefined();
        expect((await h.machines.health(entry.machineId)).state).toBe("terminated");
      } else {
        expect(workspace.volumeReleasedAt).toBeUndefined();
        expect(workspace.machine?.machineId).toBe(entry.machineId);
        expect(row?.["volumeReleasedAt"]).toBeUndefined();
      }
    }
    // The places were given back when the tasks parked; releasing a volume is not a place: the counters are where they were.
    expect(await counter(h)).toBe(before);
    expect(await counter(h)).toBe(0);
    expect((await h.store.get((await readTask(h.deps, tasks[0]!.taskId))!.charge.organization))?.["count"] ?? 0).toBe(0);
    // Each step leaves one structured line with the task and the reason.
    expect(eventsOf(lines, "task_flow.park")).toHaveLength(PARKED_VOLUMES_MAX + 2);
    expect(eventsOf(lines, "task_flow.park")[0]).toMatchObject({ taskId: tasks[0]!.taskId, reason: "pull_request" });
    expect(eventsOf(lines, "task_flow.parked_volume_released")).toEqual([
      expect.objectContaining({ taskId: tasks[0]!.taskId, reason: "work_published" }),
      expect.objectContaining({ taskId: tasks[1]!.taskId, reason: "work_published" }),
    ]);
    // Counted by what they still hold: another pass finds the person at the bound and does nothing.
    expect(await boundParkedVolumes(h.deps, (await readTask(h.deps, tasks[0]!.taskId))!.charge)).toBe(0);
  });

  it("unpublished work is never released: the oldest tasks with work only on the volume are skipped, the next oldest safe ones go", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const tasks: Array<{ taskId: string; machineId: string }> = [];
    for (let n = 0; n < 3; n += 1) tasks.push(await parked(h, `unpublished ${String(n)}`, unpublished));
    for (let n = 0; n < PARKED_VOLUMES_MAX - 3; n += 1) tasks.push(await parked(h, `published ${String(n)}`, published));
    expect(h.machines.released).toEqual([]);
    tasks.push(await parked(h, "one past the bound", published));
    // One over: the oldest SAFE one (the fourth parked) went; the three older ones with unpublished work were left alone.
    expect(h.machines.released).toEqual([tasks[3]!.machineId]);
    for (const entry of tasks.slice(0, 3)) {
      const workspace = await workspaceOf(h, (await readTask(h.deps, entry.taskId))!.workspaceId);
      expect(workspace.volumeReleasedAt).toBeUndefined();
      expect(workspace.machine?.machineId).toBe(entry.machineId);
      expect((await h.machines.health(entry.machineId)).state, "its machine and volume are untouched").not.toBe("terminated");
    }
  });

  it("nothing safe to release: the task is parked anyway, no place is kept, and the person is logged once a day", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const lines = logsOf(h);
    const ids: string[] = [];
    for (let n = 0; n < PARKED_VOLUMES_MAX + 3; n += 1) ids.push((await parked(h, `unpublished ${String(n)}`, unpublished)).taskId);
    expect(h.machines.released).toEqual([]);
    expect(await counter(h), "every one gave its place back").toBe(0);
    for (const id of ids) expect((await readTask(h.deps, id))?.placeParkedAt, id).toBeDefined();
    // Three tasks went past the bound with nothing to release, yet there is ONE line for the day.
    expect(eventsOf(lines, "task_flow.parked_over_bound")).toHaveLength(1);
    expect(eventsOf(lines, "task_flow.parked_over_bound")[0]).toMatchObject({ bound: PARKED_VOLUMES_MAX, reason: "no_parked_task_safe_to_release" });
    // The next day says it once more.
    h.clock.advance(86_400);
    await parked(h, "another one", unpublished);
    expect(eventsOf(lines, "task_flow.parked_over_bound")).toHaveLength(2);
    expect(await counter(h)).toBe(0);
  });

  it("an adapter that cannot release a volume of an open task releases nothing: the same as nothing safe", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    Object.defineProperty(h.machines, "releaseVolume", { value: undefined });
    const lines = logsOf(h);
    for (let n = 0; n < PARKED_VOLUMES_MAX + 1; n += 1) await parked(h, `published ${String(n)}`, published);
    expect(h.machines.released).toEqual([]);
    expect(eventsOf(lines, "task_flow.parked_volume_released")).toEqual([]);
    expect(eventsOf(lines, "task_flow.parked_over_bound")).toHaveLength(1);
  });

  it("a row whose task ended is dropped and counts for nothing, so a live task is not released for it", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const tasks: Array<{ taskId: string; machineId: string }> = [];
    for (let n = 0; n < PARKED_VOLUMES_MAX; n += 1) tasks.push(await parked(h, `published ${String(n)}`, published));
    await h.flow.close(h.owner, tasks[0]!.taskId);
    tasks.push(await parked(h, "the 26th", published));
    expect(h.machines.released, "25 live parked tasks hold volumes: at the bound").toEqual([]);
    expect(await h.store.get(parkedRowKey((await readTask(h.deps, tasks[1]!.taskId))!.charge, tasks[0]!.taskId)), "the closed task's row is gone").toBeUndefined();
  });
});

describe("a release is made once", () => {
  it("is idempotent: a second call, and calls made together, release nothing more and say so once", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const lines = logsOf(h);
    const one = await parked(h, "published", published);
    const task = (await readTask(h.deps, one.taskId))!;
    const answers = await Promise.all([1, 2, 3].map(() => releaseParkedVolume(h.deps, task)));
    expect(answers.filter(Boolean), "exactly one call did the release").toHaveLength(1);
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, one.taskId))!)).toBe(false);
    expect(h.machines.released).toEqual([one.machineId]);
    expect(eventsOf(lines, "task_flow.parked_volume_released")).toHaveLength(1);
    expect((await workspaceOf(h, task.workspaceId)).volumeReleasedAt).toBeDefined();
  });

  it("a preparation started between the claim and the destroy keeps its machine: nothing is destroyed and the pass says it did not release", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const one = await parked(h, "published", published);
    const task = (await readTask(h.deps, one.taskId))!;
    const key = workspaceKey(h.deps.companyId, task.workspaceId);
    // Right after the claim commits, a resume starts the preparation again: it holds the workspace BUSY under the next fence (re-prepare.ts).
    const transact = h.deps.store.transact.bind(h.deps.store);
    let resumed = false;
    h.deps.store.transact = async (items, ...rest) => {
      const result = await transact(items, ...rest);
      const claim = items.some((item) => item.kind === "update" && item.key.sk === key.sk && item.ops.some((op) => op.op === "set" && String(op.path) === "volumeReleasedAt"));
      if (result.applied && claim && !resumed) {
        resumed = true;
        const before = (await workspaceOf(h, task.workspaceId)).fence;
        await h.store.update({ key, ops: [change.set("status", "BUSY"), change.set("activeOperationId", "re-prepare"), change.set("fence", before + 1)] });
      }
      return result;
    };
    expect(await releaseParkedVolume(h.deps, task)).toBe(false);
    expect(resumed, "the claim committed").toBe(true);
    expect(h.machines.released, "the machine the preparation runs on is not destroyed").toEqual([]);
  });

  it("releases nothing for a task that is not parked, closed, or whose workspace is busy", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const running = await start(h, "running");
    await idleWithMachine(h, running.task.taskId);
    await setWorkflow(h, running.task.taskId, { stage: "IMPLEMENT", state: "RUNNING" });
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, running.task.taskId))!), "a task that holds its place").toBe(false);
    const busy = await parked(h, "busy", published);
    await h.store.update({ key: workspaceKey(h.deps.companyId, (await readTask(h.deps, busy.taskId))!.workspaceId), ops: [change.set("status", "BUSY"), change.set("activeOperationId", "op")] });
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, busy.taskId))!), "a workspace that runs something").toBe(false);
    const closing = await parked(h, "closed", published);
    await h.flow.close(h.owner, closing.taskId);
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, closing.taskId))!)).toBe(false);
    expect(h.machines.released).toEqual([]);
  });
});

// ---- resume after a release

const prepared = { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] };
const workspaceId = (w: World): Promise<WorkspaceRecord> => workspaceOf(w.h, w.workspaceId);
const operationsOf = async (w: World): Promise<OperationRecord[]> => {
  const page = await w.h.store.query({ pk: workspaceKey(w.company, w.workspaceId).pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX } });
  return page.items.map((item) => fromDocument<OperationRecord>(item)!).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
};

/** Understand, the Quick plan and its check: the plan now waits for its owner. */
async function toPlanForOwner(w: World): Promise<void> {
  await finish(w, (await nextJob(w)).operation, prepared);
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [] } });
  const planning = await nextJob(w);
  await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "Small.", evidence: [{ kind: "code", path: "src/a.ts", startLine: 1, endLine: 2 }] }] }), 1));
  await finish(w, (await nextJob(w)).operation, { kind: "ended" });
  expect((await taskOf(w)).workflow).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
}
async function approvePlan(w: World): Promise<void> {
  const waiting = (await taskOf(w)).workflow;
  const after = decideWorkflow(waiting, { requestId: newRequestId(), expectedRevision: waiting.revision, decision: "APPROVE", artifactDigest: waiting.artifacts.at(-1)!.sha256, reason: "ok" }, { actorId: waiting.ownerId, role: "TASK_OWNER" }, { now: NOW, allowedSkipStages: [] });
  const written = await w.h.store.transact([
    { kind: "update", key: taskKey(w.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify(after)) as never }], condition: { op: "eq", path: ["workflow", "revision"], value: waiting.revision } },
    dispatchRowItem(w.h.deps, w.taskId, after.revision, "IMPLEMENT", NOW),
  ]);
  expect(written.applied).toBe(true);
}

describe("a released task resumes: its workspace is prepared again first", () => {
  it("the plan is approved after the volume was released: a preparation runs on a new machine, then the coding step, and the task never ran on an empty volume", async () => {
    const w = await world({ mode: "never" });
    await toPlanForOwner(w);
    const first = (await operationsOf(w)).find((operation) => operation.kind === "prepare")!;
    const firstMachine = (await workspaceId(w)).machine!.machineId;
    const charge = (await taskOf(w)).charge;
    // The plan waits for its owner: the task is parked, and (nothing was built) its volume is released.
    await syncParkedPlaces(w.h.deps, charge);
    expect((await taskOf(w)).placeParkedAt, "the waiting plan gave its place back").toBeDefined();
    expect(await releaseParkedVolume(w.h.deps, await taskOf(w))).toBe(true);
    expect(await workspaceId(w)).toMatchObject({ status: "READY", activeOperationId: null, volumeReleasedAt: expect.any(String) as string });
    expect((await workspaceId(w)).machine).toBeUndefined();
    expect(w.h.machines.released).toEqual([firstMachine]);

    await approvePlan(w);
    await w.h.flow.sweepOnce();
    // The coding step did not start: the workspace is held by a new preparation, made from the task's own first one.
    const again = (await operationsOf(w)).filter((operation) => operation.kind === "prepare" && operation.rePrepare === true);
    expect(again).toHaveLength(1);
    expect(again[0]!.dispatch.payload).toEqual(first.dispatch.payload);
    expect((await operationsOf(w)).filter((operation) => operation.workflowMode === "IMPLEMENT"), "no coding on a released workspace").toEqual([]);
    expect(await workspaceId(w)).toMatchObject({ status: "BUSY", activeOperationId: again[0]!.id });

    const job = await nextJob(w);
    expect(job.invocation).toMatchObject({ kind: "prepare" });
    expect(job.operation.id).toBe(again[0]!.id);
    const secondMachine = (await workspaceId(w)).machine!.machineId;
    expect(secondMachine, "a new machine with a new volume").not.toBe(firstMachine);
    await finish(w, job.operation, prepared);
    // The preparation's success clears the mark, and the coding step that waited starts on the new machine.
    expect((await workspaceId(w)).volumeReleasedAt).toBeUndefined();
    const coding = await nextJob(w);
    expect(coding.invocation).toMatchObject({ kind: "task", payload: { workflowMode: "IMPLEMENT" } });
    expect((await workspaceId(w)).machine!.machineId).toBe(secondMachine);
    // The task holds its place again, once.
    expect((await w.h.store.get({ pk: MEMBER.pk, sk: "MEMBER" }))?.["count"]).toBe(1);
    expect((await taskOf(w)).placeParkedAt).toBeUndefined();
  });

  it("a step that is asked for again while the preparation runs does not start a second one", async () => {
    const w = await world({ mode: "never" });
    await toPlanForOwner(w);
    await syncParkedPlaces(w.h.deps, (await taskOf(w)).charge);
    expect(await releaseParkedVolume(w.h.deps, await taskOf(w))).toBe(true);
    await approvePlan(w);
    await w.h.flow.sweepOnce();
    await w.h.flow.sweepOnce();
    await w.h.flow.sweepOnce();
    expect((await operationsOf(w)).filter((operation) => operation.rePrepare === true)).toHaveLength(1);
  });
});
