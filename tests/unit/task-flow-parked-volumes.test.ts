// What parked tasks keep (core/task-flow/parked-volumes.ts, re-prepare.ts): a task that waits on a person always gives its place back; the workspace volumes parked tasks hold are bounded. Past 25, the OLDEST parked task whose work is
// all published has its machine and volume released (as a close releases them) and says so on its workspace; unpublished work is never released; nothing safe to release is logged once a day and the task is parked all the same; and the
// next step of a released task prepares its workspace again first.
import { describe, expect, it } from "vitest";
import type { Admission } from "@agentx/contracts";
import { PREPARE_PINNED_BEST_EFFORT_FEATURE, PREPARE_PINS_FEATURE, PREPARE_RESUME_AT_FEATURE, WORKER_INVOCATION_FEATURES, WorkerInvocationSchema, change, type JsonValue } from "@agentx/contracts";
import { RE_PREPARE_NO_HEAD, rePreparing, reopenFailedRePrepare, resumeAtOf, startRePrepare } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { REPREPARE_FAILED_TASK, NEVER_STARTED_TASK, requireStartableWorkspace } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { locate } from "../../packages/broker/src/core/build-step/start.js";
import { retakeItems } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { iso } from "../../packages/broker/src/core/task-flow/support.js";
import { taskHasEnded } from "../../packages/broker/src/core/proof/review-owed.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { OPERATION_SK_PREFIX, chargeMarkerKey, operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { PARKED_VOLUMES_MAX, PARKED_VOLUMES_TEST_BOUND_VARIABLE, boundParkedVolumes, parkedRowKey, parkedVolumesBoundFor, parkedVolumesTestBoundOf, releaseParkedVolume, releaseReasonOf } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { repairWrongRelease } from "../../packages/broker/src/core/task-flow/wrong-release-repair.js";
import { releaseItems } from "../../packages/broker/src/core/task-flow/limits.js";
import { loadTaskAsOwner } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { confirmedOpenOnly } from "../../packages/broker/src/core/stale-wait/published-work.js";
import { fromDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { BASE, finish, nextJob, taskOf, world, type World } from "../support/design-review-flow-world.js";

const DIGEST = "d".repeat(64);
const MEMBER = { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" };
const counter = async (h: Harness): Promise<number | undefined> => (await h.store.get(MEMBER))?.count as number | undefined;
const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}
const HEAD = "a".repeat(40);
const TREE = "7".repeat(40);
const pullRequest = { repositoryId: "demo", number: 1, url: "https://examplehost/example/demo/pull/1", headSha: HEAD, headTreeSha: TREE, candidateDigest: DIGEST, required: true, state: "OPEN" };
/** The same pull request recorded before its head tree was kept. */
const { headTreeSha: _tree, ...pullRequestWithoutTree } = pullRequest;
void _tree;
/** A pull request open and holding exactly the reviewed code: everything the task made is published. */
const published = { stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo", treeSha: TREE }] }, pullRequests: [pullRequest] };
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
async function parked(h: Harness, label: string, workflow: Record<string, unknown>, options: { base?: false } = {}): Promise<{ taskId: string; machineId: string }> {
  const { task } = await start(h, label);
  const machineId = await idleWithMachine(h, task.taskId);
  // The commit the task started from (the first preparation reports it once); a re-prepare is pinned to it.
  if (options.base !== false) await h.store.update({ key: taskKey(task.taskId), ops: [change.set("preparedBase", [{ repositoryId: "demo", baseCommitSha: BASE }] as JsonValue)] });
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
  it("is a pull request open with exactly the reviewed code, and nothing else: a task that is still planning built nothing, and its plan is made against a base a later preparation would not give back", () => {
    expect(releaseReasonOf(wf(published))).toBe("work_published");
    expect(releaseReasonOf(wf(planWaiting))).toBeUndefined();
    expect(releaseReasonOf(wf({ stage: "UNDERSTAND", state: "WAITING" }))).toBeUndefined();
    expect(releaseReasonOf(wf({ stage: "PLAN", state: "BLOCKED" }))).toBeUndefined();
    expect(releaseReasonOf(wf({ stage: "PLAN_CRITIQUE", state: "WAITING" }))).toBeUndefined();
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
    tasks.push(await parked(h, "the 27th", published));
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

  it("a task that is still planning is never released, however many are parked: past the bound the person is logged and every one is parked all the same", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const lines = logsOf(h);
    const ids: string[] = [];
    for (let n = 0; n < PARKED_VOLUMES_MAX + 2; n += 1) ids.push((await parked(h, `plan ${String(n)}`, n % 2 === 0 ? planWaiting : { stage: "UNDERSTAND", state: "WAITING" })).taskId);
    expect(h.machines.released, "a plan waiting for its owner keeps its volume").toEqual([]);
    for (const id of ids) {
      const task = (await readTask(h.deps, id))!;
      expect((await workspaceOf(h, task.workspaceId)).volumeReleasedAt, id).toBeUndefined();
      expect(task.placeParkedAt, id).toBeDefined();
    }
    expect(await counter(h)).toBe(0);
    expect(eventsOf(lines, "task_flow.parked_over_bound")).toHaveLength(1);
    expect(eventsOf(lines, "task_flow.parked_volume_released")).toEqual([]);
  });

  it("a task whose one pull request head tree is not known (and no reviewed tree stands in for it) is never released: nothing could put its workspace back on the head", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const noTree = await parked(h, "no tree", { ...published, candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo" }] }, pullRequests: [pullRequestWithoutTree] });
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, noTree.taskId))!)).toBe(false);
    // The reviewed tree of the candidate the pull request holds stands in for a head tree recorded before trees were kept.
    const candidateTree = await parked(h, "candidate tree", { ...published, pullRequests: [pullRequestWithoutTree] });
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, candidateTree.taskId))!)).toBe(true);
    expect(h.machines.released).toEqual([candidateTree.machineId]);
  });

  it("PV2 (owner 2026-12-23): a task whose pull request is OPEN only by the merge observation's confirm fact may still be released (its volume only; the stale-wait close never acts on it)", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const confirmed = await parked(h, "confirmed open", published);
    await h.store.update({ key: taskKey(confirmed.taskId), ops: [change.set("pullRequestOpenConfirmed", { repositoryId: "demo", number: 1, headSha: HEAD, at: iso(h.deps) })] });
    const task = (await readTask(h.deps, confirmed.taskId))!;
    expect(confirmedOpenOnly(task)).toBe(true);
    expect(await releaseParkedVolume(h.deps, task)).toBe(true);
    expect(h.machines.released).toEqual([confirmed.machineId]);
  });

  it("a task with no recorded base, or with more than one, is never released: the preparation made again has no one commit to be pinned to", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const none = await parked(h, "no base", published, { base: false });
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, none.taskId))!)).toBe(false);
    const two = await parked(h, "two repositories", published);
    await h.store.update({ key: taskKey(two.taskId), ops: [change.set("preparedBase", [{ repositoryId: "demo", baseCommitSha: BASE }, { repositoryId: "other", baseCommitSha: BASE }] as JsonValue)] });
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, two.taskId))!)).toBe(false);
    expect(h.machines.released).toEqual([]);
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

/** An admission that allows everything, hands out one reservation per asked key, and records the reservations given back. */
function recordingAdmission(released: string[]): Admission {
  return {
    async admit(request) { return { allowed: true, reservationId: `res:${request.idempotencyKey}` }; },
    async stage(request) { return { decision: { allowed: true, reservationId: `res:${request.idempotencyKey}` }, items: [] }; },
    async settle() {},
    async release(id) { released.push(id); },
  };
}

const prepared = { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] };
const operationKeyOf = (w: World, operationId: string) => operationKey(w.company, w.workspaceId, operationId);
const workspaceId = (w: World): Promise<WorkspaceRecord> => workspaceOf(w.h, w.workspaceId);
const operationsOf = async (w: World): Promise<OperationRecord[]> => {
  const page = await w.h.store.query({ pk: workspaceKey(w.company, w.workspaceId).pk, sk: { op: "beginsWith", prefix: OPERATION_SK_PREFIX } });
  return page.items.map((item) => fromDocument<OperationRecord>(item)!).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
};

/** A task whose plan was approved, coded and published: the world's own first preparation recorded its base, and the task now waits for the merge with its pull request open. Parked, and its volume released. */
async function releasedPullRequestTask(features?: readonly string[], admission?: Admission): Promise<World> {
  const w = await world({ mode: "never", ...(features === undefined ? {} : { features }), ...(admission === undefined ? {} : { admission }) });
  await finish(w, (await nextJob(w)).operation, prepared);
  // The first step the task started (its understanding) is on the machine; the test takes the workspace as idle when that step ended.
  await nextJob(w);
  await setWorkflow(w.h, w.taskId, published);
  await syncParkedPlaces(w.h.deps, (await taskOf(w)).charge);
  expect((await taskOf(w)).placeParkedAt, "waiting for the merge gave its place back").toBeDefined();
  expect((await taskOf(w)).preparedBase).toEqual([{ repositoryId: "demo", baseCommitSha: BASE }]);
  // The first preparation ended with the workspace idle: a machine for the later steps.
  await idleWithMachine(w.h, w.taskId);
  expect(await releaseParkedVolume(w.h.deps, await taskOf(w))).toBe(true);
  expect(await workspaceId(w)).toMatchObject({ status: "READY", activeOperationId: null, volumeReleasedAt: expect.any(String) as string });
  return w;
}

/** The step gate for the task's next step: starts the preparation again and hands its job to the (new) machine. */
async function startedRePreparation(w: World) {
  expect(await rePreparing(w.h.deps, await taskOf(w), await workspaceId(w))).toBe(true);
  return nextJob(w);
}

describe("a released task resumes: its workspace is prepared again first, at the commit the task started from", () => {
  it("the preparation made again is pinned to the recorded base (the first one was not), runs on a new machine, and its success clears the mark without moving the base", async () => {
    const w = await releasedPullRequestTask();
    const first = (await operationsOf(w)).find((operation) => operation.kind === "prepare" && operation.rePrepare !== true)!;
    expect(first.dispatch.payload).not.toHaveProperty("pins");
    const releasedMachine = (await workspaceId(w)).releasedMachineId;
    expect(releasedMachine, "the id of the machine whose volume went is kept for a close").toBeDefined();
    const job = await startedRePreparation(w);
    // The preparation is the first one's own payload plus the pins: the worker prepares each repository AT the pin, so the files, the "before" checks and the candidate's base are the ones the pull request was made against.
    expect(job.invocation.kind).toBe("prepare");
    expect(job.invocation.payload).toMatchObject({ setupMode: "best_effort", pins: [{ repository: "demo", commit: BASE }] });
    // And it is put back on the pull request's recorded head, with the tree that head must hold: the step after it (a feedback review, a fix) works on the published code, never on the base.
    expect((job.invocation.payload as Record<string, unknown>)["resumeAt"]).toEqual([{ repository: "demo", pullRequest: 1, headSha: HEAD, headTreeSha: TREE }]);
    expect(job.operation.dispatch.requires).toEqual(expect.arrayContaining([PREPARE_PINS_FEATURE, PREPARE_PINNED_BEST_EFFORT_FEATURE, PREPARE_RESUME_AT_FEATURE]));
    // The worker's own strict parse takes it (a test that only matched the payload would hide a schema that refuses the pair).
    expect(WorkerInvocationSchema.safeParse(job.invocation).success).toBe(true);
    expect(job.operation.rePrepare).toBe(true);
    expect((await workspaceId(w)).machine!.machineId, "a new machine with a new volume").not.toBe(releasedMachine);
    expect((await operationsOf(w)).filter((operation) => operation.kind === "prepare" && operation.rePrepare === true)).toHaveLength(1);
    // Main moved on while the task waited: a worker that could not pin would report today's head. The base the task keeps is still the recorded one.
    await finish(w, job.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }] });
    expect((await taskOf(w)).preparedBase).toEqual([{ repositoryId: "demo", baseCommitSha: BASE }]);
    const after = await workspaceId(w);
    expect(after).toMatchObject({ status: "READY", activeOperationId: null });
    for (const field of ["volumeReleasedAt", "releasedMachineId", "rePrepareFailedRevision"]) expect(after, field).not.toHaveProperty(field);
  });

  it("is sent only to a worker that takes the pins together with the best-effort setup: an older worker is refused with the plain words and the preparation is not started on it", async () => {
    const old = await releasedPullRequestTask(WORKER_INVOCATION_FEATURES.filter((feature) => feature !== PREPARE_PINNED_BEST_EFFORT_FEATURE));
    expect(await rePreparing(old.h.deps, await taskOf(old), await workspaceId(old))).toBe(true);
    const asked = (await operationsOf(old)).find((operation) => operation.rePrepare === true)!;
    expect(asked.dispatch.requires).toEqual(expect.arrayContaining([PREPARE_PINS_FEATURE, PREPARE_PINNED_BEST_EFFORT_FEATURE]));
    // The new machine takes a few checks to be ready, as `nextJob` allows.
    let ended = asked;
    for (let attempt = 0; attempt < 30 && ended.status !== "FAILED"; attempt += 1) {
      await old.h.flow.relayOnce();
      await old.h.flow.dispatchOnce({ maxMessages: 10 });
      ended = (await operationsOf(old)).find((operation) => operation.id === asked.id)!;
      old.h.clock.advance(20);
    }
    expect(ended).toMatchObject({ status: "FAILED", error: "this worker is too old to run this step; upgrade it" });
    const machineId = (await workspaceId(old)).machine?.machineId;
    expect(machineId === undefined ? [] : old.h.machines.delivered(machineId).filter((job) => job.operationId === asked.id), "nothing was sent to it").toEqual([]);
    // A worker that lists the feature is sent the preparation.
    const current = await releasedPullRequestTask();
    expect((await startedRePreparation(current)).invocation.kind).toBe("prepare");
  });

  it("an older worker (no prepare.resumeAt.v1) with this broker is refused with the plain words: nothing is sent to it, so nothing is prepared at the base in its place", async () => {
    const old = await releasedPullRequestTask(WORKER_INVOCATION_FEATURES.filter((feature) => feature !== PREPARE_RESUME_AT_FEATURE));
    expect(await rePreparing(old.h.deps, await taskOf(old), await workspaceId(old))).toBe(true);
    const asked = (await operationsOf(old)).find((operation) => operation.rePrepare === true)!;
    let ended = asked;
    for (let attempt = 0; attempt < 30 && ended.status !== "FAILED"; attempt += 1) {
      await old.h.flow.relayOnce();
      await old.h.flow.dispatchOnce({ maxMessages: 10 });
      ended = (await operationsOf(old)).find((operation) => operation.id === asked.id)!;
      old.h.clock.advance(20);
    }
    expect(ended).toMatchObject({ status: "FAILED", error: "this worker is too old to run this step; upgrade it" });
    const machineId = (await workspaceId(old)).machine?.machineId;
    expect(machineId === undefined ? [] : old.h.machines.delivered(machineId).filter((job) => job.operationId === asked.id), "nothing was sent to it").toEqual([]);
    // The failed preparation keeps the mark: the workspace is never taken as resumed.
    expect(await workspaceId(old)).toMatchObject({ status: "PREPARATION_FAILED", volumeReleasedAt: expect.any(String) as string });
  });

  it("the payload's resume field is refused by the strict contract unless it is a pinned preparation of the task's own, with one recorded head per pinned repository", () => {
    const resume = { repository: "demo", pullRequest: 1, headSha: HEAD, headTreeSha: TREE };
    const invocation = (payload: Record<string, unknown>) => ({
      protocolVersion: 1, kind: "prepare", operationId: crypto.randomUUID(), workspaceId: crypto.randomUUID(), fence: 2, projectRevision: 1, callbackCapability: "c".repeat(64),
      payload: { project: { name: "payments", revision: 1, repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "demo" }], setup: [], readiness: [], orchestratorInstructions: "x" }, repositoryGrant: "g", ...payload },
    });
    const pins = [{ repository: "demo", commit: BASE }];
    expect(WorkerInvocationSchema.safeParse(invocation({ pins, resumeAt: [resume], setupMode: "best_effort" })).success, "with the best-effort setup").toBe(true);
    expect(WorkerInvocationSchema.safeParse(invocation({ resumeAt: [resume] })).success, "not pinned").toBe(false);
    expect(WorkerInvocationSchema.safeParse(invocation({ pins, resumeAt: [{ ...resume, repository: "other" }] })).success, "a repository with no pin").toBe(false);
    expect(WorkerInvocationSchema.safeParse(invocation({ pins, resumeAt: [resume, resume] })).success, "two heads for one repository").toBe(false);
    expect(WorkerInvocationSchema.safeParse(invocation({ pins, resumeAt: [resume], readOnly: true })).success, "read only").toBe(false);
    expect(WorkerInvocationSchema.safeParse(invocation({ pins, resumeAt: [resume], checkout: [{ repository: "demo", pullRequest: 1, headSha: HEAD }] })).success, "with an agent run's checkout").toBe(false);
    expect(WorkerInvocationSchema.safeParse(invocation({ pins, resumeAt: [{ ...resume, headTreeSha: undefined }] })).success, "no tree").toBe(false);
  });

  it("is never started without one recorded pull request head and tree to put the workspace back on: nothing is prepared at the base alone, and the step is not left waiting for it", async () => {
    const w = await releasedPullRequestTask();
    await setWorkflow(w.h, w.taskId, { candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo" }] }, pullRequests: [pullRequestWithoutTree] });
    const lines = logsOf(w.h);
    expect(await rePreparing(w.h.deps, await taskOf(w), await workspaceId(w))).toBe(RE_PREPARE_NO_HEAD);
    // The preparation's own guard refuses too, whoever calls it.
    expect(await startRePrepare(w.h.deps, await taskOf(w), await workspaceId(w))).toBe(false);
    expect((await operationsOf(w)).filter((operation) => operation.rePrepare === true)).toEqual([]);
    expect(eventsOf(lines, "task_flow.re_prepare_no_pull_request_head")).toHaveLength(1);
  });


  it("names the one recorded head: its own tree, else the reviewed tree of the candidate it holds; never with two pull requests, an unknown head, or a candidate it does not hold", () => {
    const wf = (patch: Record<string, unknown>) => ({ ...published, ...patch }) as never;
    expect(resumeAtOf(wf({}))).toEqual({ repository: "demo", pullRequest: 1, headSha: HEAD, headTreeSha: TREE });
    expect(resumeAtOf(wf({ pullRequests: [pullRequestWithoutTree] }))).toEqual({ repository: "demo", pullRequest: 1, headSha: HEAD, headTreeSha: TREE });
    expect(resumeAtOf(wf({ pullRequests: [{ ...pullRequestWithoutTree, candidateDigest: "e".repeat(64) }] }))).toBeUndefined();
    expect(resumeAtOf(wf({ pullRequests: [{ ...pullRequest, headSha: undefined }] }))).toBeUndefined();
    expect(resumeAtOf(wf({ pullRequests: [pullRequest, { ...pullRequest, number: 2 }] }))).toBeUndefined();
    expect(resumeAtOf(wf({ pullRequests: [] }))).toBeUndefined();
    expect(resumeAtOf(undefined)).toBeUndefined();
  });

  it("a step asked for again while the preparation runs does not start a second one", async () => {
    const w = await releasedPullRequestTask();
    await startedRePreparation(w);
    expect(await rePreparing(w.h.deps, await taskOf(w), await workspaceId(w))).toBe(true);
    expect((await operationsOf(w)).filter((operation) => operation.rePrepare === true)).toHaveLength(1);
  });
});

describe("a preparation made again that fails is tried again by the person's next action", () => {
  async function failed(): Promise<{ w: World; revision: number }> {
    const w = await releasedPullRequestTask();
    const job = await startedRePreparation(w);
    await finish(w, job.operation, undefined, "FAILED", "the worker could not clone the repository");
    const workspace = await workspaceId(w);
    const revision = (await taskOf(w)).workflow.revision;
    expect(workspace).toMatchObject({ status: "PREPARATION_FAILED", volumeReleasedAt: expect.any(String) as string, rePrepareFailedRevision: revision });
    return { w, revision };
  }

  it("the step that waited for the failed preparation is dropped (nothing retries it by itself), and a step asked for after the failure opens the workspace so it prepares again and then runs", async () => {
    const { w, revision } = await failed();
    expect(await locate(w.h.deps, { taskId: w.taskId, workflowRevision: revision }, () => true), "the old step is dropped as a failed preparation's step is").toBe("stale");
    expect((await workspaceId(w)).status).toBe("PREPARATION_FAILED");
    // The person acts (a fix, a retry, a send back): the workflow moves on, and its step finds the workspace opened. PV2: meanwhile an approved fix was pushed on top, so the pull request's recorded head moved.
    const pushed = { ...pullRequest, headSha: "e".repeat(40), headTreeSha: "8".repeat(40) };
    await setWorkflow(w.h, w.taskId, { pullRequests: [pushed] });
    const next = (await taskOf(w)).workflow.revision;
    const found = await locate(w.h.deps, { taskId: w.taskId, workflowRevision: next }, () => true);
    expect(found).not.toBe("stale");
    expect(found).not.toBe("waiting");
    expect((await workspaceId(w)).status).toBe("READY");
    const job = await startedRePreparation(w);
    expect(job.operation.rePrepare).toBe(true);
    // The Retry's preparation is put back on the head the pull request holds now, never on the base or the head of the failed try.
    expect((job.invocation.payload as Record<string, unknown>)["resumeAt"]).toEqual([{ repository: "demo", pullRequest: 1, headSha: pushed.headSha, headTreeSha: pushed.headTreeSha }]);
    expect((await operationsOf(w)).filter((operation) => operation.rePrepare === true), "a new preparation, not the failed one").toHaveLength(2);
    await finish(w, job.operation, prepared);
    expect(await workspaceId(w)).toMatchObject({ status: "READY" });
    expect(await workspaceId(w)).not.toHaveProperty("volumeReleasedAt");
  });

  it("a fix's preparation made again that fails keeps the task OPEN: it never writes `releasedAt` (the mark of an ended task), keeps its place and its allowance, and the Retry that then works and the close that follows count once", async () => {
    const released: string[] = [];
    const w = await releasedPullRequestTask(undefined, recordingAdmission(released));
    const charge = (await taskOf(w)).charge;
    expect(await counter(w.h), "parked: no place held").toBe(0);
    // The owner asks for a fix: the workflow moves again, so the preparation's run takes the place back before it starts.
    await setWorkflow(w.h, w.taskId, { stage: "IMPLEMENT", state: "READY" });
    const job = await startedRePreparation(w);
    expect(await counter(w.h), "the fix's run took the place back").toBe(1);
    await finish(w, job.operation, undefined, "FAILED", "the machine was lost");
    const failedTask = (await readTask(w.h.deps, w.taskId))!;
    expect((failedTask as { releasedAt?: string }).releasedAt, "a failed re-preparation is not the task's end").toBeUndefined();
    expect(taskHasEnded(failedTask, failedTask.workflow!)).toBe(false);
    expect(await w.h.store.get(chargeMarkerKey(charge, w.taskId)), "the place is still held, once").toBeDefined();
    expect(await counter(w.h)).toBe(1);
    expect(released.filter((id) => id.includes("task.start")), "the task's start allowance is still held: the task ran").toEqual([]);
    await requireStartableWorkspace(w.h.deps, await workspaceId(w));
    await setWorkflow(w.h, w.taskId, {});
    await finish(w, (await startedRePreparation(w)).operation, prepared);
    expect(await workspaceId(w)).toMatchObject({ status: "READY" });
    const task = (await readTask(w.h.deps, w.taskId))!;
    expect(task.closedAt).toBeUndefined();
    expect((task as { releasedAt?: string }).releasedAt).toBeUndefined();
    expect(await counter(w.h)).toBe(1);
    // The close gives the place back once and says the task is over.
    await w.h.flow.close(w.h.owner, w.taskId);
    const closed = (await readTask(w.h.deps, w.taskId))!;
    expect(closed.closedAt).toBeDefined();
    expect((closed as { releasedAt?: string }).releasedAt).toBeDefined();
    expect(await w.h.store.get(chargeMarkerKey(charge, w.taskId))).toBeUndefined();
    expect(await counter(w.h)).toBe(0);
    expect(released.filter((id) => id.includes("task.start")), "the close gives the start allowance back once").toHaveLength(1);
  });

  it("a task that waits for its merge when its preparation made again fails goes back to waiting parked: its place is given back once, the way a waiting task's is, and Merge is not refused", async () => {
    const w = await releasedPullRequestTask();
    const charge = (await taskOf(w)).charge;
    await setWorkflow(w.h, w.taskId, { stage: "IMPLEMENT", state: "READY" });
    const job = await startedRePreparation(w);
    expect(await counter(w.h)).toBe(1);
    await finish(w, job.operation, undefined, "FAILED", "the machine was lost");
    // The task goes back to waiting for the merge: the next pass parks it (one transaction, once).
    await setWorkflow(w.h, w.taskId, published);
    expect(await syncParkedPlaces(w.h.deps, charge)).toBe(1);
    expect(await syncParkedPlaces(w.h.deps, charge)).toBe(0);
    const task = (await readTask(w.h.deps, w.taskId))!;
    expect(task.placeParkedAt).toBeDefined();
    expect((task as { releasedAt?: string }).releasedAt).toBeUndefined();
    expect(await counter(w.h)).toBe(0);
    expect(await w.h.store.get(chargeMarkerKey(charge, w.taskId))).toBeUndefined();
  });

  it("when the failure's revision could not be written, a waiting step never opens the workspace (it cannot be told from the step that waited); only a person's action does", async () => {
    const { w, revision } = await failed();
    const location = workspaceKey(w.company, w.workspaceId);
    await w.h.store.update({ key: location, ops: [change.remove("rePrepareFailedRevision")] });
    const workspace = await workspaceId(w);
    expect(workspace).not.toHaveProperty("rePrepareFailedRevision");
    expect(await reopenFailedRePrepare(w.h.deps, workspace, revision + 1)).toBeUndefined();
    expect(await reopenFailedRePrepare(w.h.deps, workspace, revision)).toBeUndefined();
    expect((await workspaceId(w)).status).toBe("PREPARATION_FAILED");
    await setWorkflow(w.h, w.taskId, {});
    expect(await locate(w.h.deps, { taskId: w.taskId, workflowRevision: (await taskOf(w)).workflow.revision }, () => true), "the step is dropped, not run on a workspace that failed").toBe("stale");
    expect((await workspaceId(w)).status).toBe("PREPARATION_FAILED");
    expect(await reopenFailedRePrepare(w.h.deps, workspace), "a person's action has no revision and opens it").toMatchObject({ status: "READY" });
  });

  it("a person's action opens it directly; the words for one that could not be opened say to try again or close, and a task that never started keeps its own words", async () => {
    const { w } = await failed();
    const workspace = await workspaceId(w);
    // Changed meanwhile (an older read): not opened, and the words are the re-preparation's.
    await expect(requireStartableWorkspace(w.h.deps, { ...workspace, fence: workspace.fence - 1 })).rejects.toThrow(REPREPARE_FAILED_TASK);
    expect(REPREPARE_FAILED_TASK).toBe("Rovara couldn't set up this task's workspace again. Try again, or close the task.");
    await expect(requireStartableWorkspace(w.h.deps, { ...workspace, volumeReleasedAt: undefined } as unknown as WorkspaceRecord)).rejects.toThrow(NEVER_STARTED_TASK);
    await requireStartableWorkspace(w.h.deps, workspace);
    expect((await workspaceId(w)).status).toBe("READY");
    // Opening it again changes nothing: it is not failed any more.
    expect(await reopenFailedRePrepare(w.h.deps, await workspaceId(w))).toBeUndefined();
  });
});

describe("what a released workspace leaves behind", () => {
  it("a close of the task ends the released machine's session for good (so the session is no longer resumable)", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const one = await parked(h, "published", published);
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, one.taskId))!)).toBe(true);
    const terminated: string[] = [];
    const terminate = h.machines.terminate.bind(h.machines);
    h.machines.terminate = async (id: string) => { terminated.push(id); await terminate(id); };
    await h.flow.close(h.owner, one.taskId);
    expect(terminated).toContain(one.machineId);
  });

  it("a task parked again after a resume whose workspace is still released says it holds no volume, so the bound does not count it; one that holds a volume says nothing", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    const one = await parked(h, "published", published);
    expect(await releaseParkedVolume(h.deps, (await readTask(h.deps, one.taskId))!)).toBe(true);
    const task = (await readTask(h.deps, one.taskId))!;
    expect((await h.store.get(parkedRowKey(task.charge, one.taskId)))?.["volumeReleasedAt"]).toBeDefined();
    // The person resumes it (the place is taken again and the row goes), and it waits again before the workspace was prepared.
    expect((await h.store.transact(retakeItems(task, iso(h.deps)))).applied).toBe(true);
    expect((await h.store.get(parkedRowKey(task.charge, one.taskId)))).toBeUndefined();
    await syncParkedPlaces(h.deps, task.charge);
    expect((await h.store.get(parkedRowKey(task.charge, one.taskId)))?.["volumeReleasedAt"], "no volume is held").toBeDefined();
    // The same with a workspace that holds one: counted.
    const held = await parked(h, "holds a volume", published);
    const heldTask = (await readTask(h.deps, held.taskId))!;
    expect((await h.store.get(parkedRowKey(heldTask.charge, held.taskId)))?.["volumeReleasedAt"]).toBeUndefined();
  });
});

// FX3 item 7: a lower bound for ONE named test company, set on beta only, so the release of parked volumes can be proven there without parking 26 tasks. Production sets nothing and keeps 25.
describe("the beta-only test bound for one company", () => {
  const VAR = PARKED_VOLUMES_TEST_BOUND_VARIABLE;
  // Kills: a bound that applies when the variable is unset, or a default other than 25.
  it("is not set by default: the bound stays 25 for every company", async () => {
    expect(PARKED_VOLUMES_MAX).toBe(25);
    expect(parkedVolumesTestBoundOf({})).toBeUndefined();
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    expect(h.deps.parkedVolumesTestBound).toBeUndefined();
    expect(parkedVolumesBoundFor(h.deps)).toBe(25);
  });
  // Kills: a loose parse that lets a malformed, raising, zero or non-beta value change the bound (fails closed on each).
  it("reads only the exact beta form and only a bound that lowers", () => {
    expect(parkedVolumesTestBoundOf({ [VAR]: "beta:org_test:2" })).toEqual({ companyId: "org_test", bound: 2 });
    expect(parkedVolumesTestBoundOf({ [VAR]: "beta:org_test:24" })).toEqual({ companyId: "org_test", bound: 24 });
    for (const bad of ["org_test:2", "production:org_test:2", "Beta:org_test:2", "beta::2", "beta: :2", "beta:org_test", "beta:org_test:0", "beta:org_test:25", "beta:org_test:26", "beta:org_test:100", "beta:org_test:-1", "beta:org_test:2.5", "beta:org_test:02", "beta:org_test:two", "beta:org_test:2:3", "", "2"]) {
      expect(parkedVolumesTestBoundOf({ [VAR]: bad }), bad).toBeUndefined();
    }
  });
  // Kills: the lower bound applying to a company that was not named, or not lowering the bound for the named one.
  it("lowers the bound for the named company only", () => {
    const named = { companyId: "org_test", parkedVolumesTestBound: { companyId: "org_test", bound: 2 } } as never;
    const other = { companyId: "org_other", parkedVolumesTestBound: { companyId: "org_test", bound: 2 } } as never;
    expect(parkedVolumesBoundFor(named)).toBe(2);
    expect(parkedVolumesBoundFor(other)).toBe(25);
  });
  // Kills: the sweep still reading the constant: with bound 2, the third parked published task releases the oldest.
  it("with a bound of 2 on the flow's own company, the third parked task releases the oldest published one; the default does not", async () => {
    const h = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await h.registerProject();
    h.deps.parkedVolumesTestBound = { companyId: String(h.deps.companyId), bound: 2 };
    const tasks: Array<{ taskId: string; machineId: string }> = [];
    for (let n = 0; n < 2; n += 1) tasks.push(await parked(h, `published ${String(n)}`, published));
    expect(h.machines.released, "at the bound nothing is released").toEqual([]);
    tasks.push(await parked(h, "the third", published));
    expect(h.machines.released).toEqual([tasks[0]!.machineId]);
    // A bound named for another company changes nothing for this one.
    const g = createHarness({ limits: { member: 100, organization: 200 }, understandFirst: true });
    await g.registerProject();
    g.deps.parkedVolumesTestBound = { companyId: "someone-else", bound: 2 };
    for (let n = 0; n < 3; n += 1) await parked(g, `published ${String(n)}`, published);
    expect(g.machines.released).toEqual([]);
  });
  // Kills: the host never passing the bound to the flow (the parser would work and nothing would use it).
  it("the broker's core root hands the parsed bound from its own environment to every company's flow", async () => {
    const { readFileSync } = await import("node:fs");
    const root = readFileSync(new URL("../../packages/broker/src/aws/core-engine-root.ts", import.meta.url), "utf8");
    expect(root).toContain("parkedVolumesTestBound: parkedVolumesTestBoundOf(env)");
    expect(root.match(/parkedVolumesTestBoundOf\(/gu)).toHaveLength(2);
  });
});


describe("a task an earlier failed preparation made again marked ended by mistake (OP-FIX 1227) is put back", () => {
  type Marked = { releasedAt?: string; placeParkedAt?: string; closedAt?: string };
  /** The record the failure used to leave: the place given back (marker gone, both counters down) and `releasedAt` written in the request that recorded the failed result. */
  async function storedAsBefore(): Promise<World> {
    const w = await releasedPullRequestTask();
    await setWorkflow(w.h, w.taskId, { stage: "IMPLEMENT", state: "READY" });
    const job = await startedRePreparation(w);
    await finish(w, job.operation, undefined, "FAILED", "the machine was lost");
    const task = (await readTask(w.h.deps, w.taskId))!;
    expect(await counter(w.h)).toBe(1);
    const failedAt = (await operationsOf(w)).filter((operation) => operation.rePrepare === true).at(-1)!.updatedAt;
    const result = await w.h.store.transact([
      ...releaseItems(task.charge, w.taskId),
      { kind: "update", key: taskKey(w.taskId), ops: [change.set("releasedAt", failedAt)] },
    ]);
    expect(result.applied).toBe(true);
    expect(await counter(w.h)).toBe(0);
    return w;
  }
  const marked = async (w: World): Promise<Marked> => (await readTask(w.h.deps, w.taskId)) as unknown as Marked;

  it("its mark goes and it is parked: no place is taken or given back again, the counters stay, and its next run takes a place once and the close gives it back once", async () => {
    const w = await storedAsBefore();
    expect((await marked(w)).releasedAt).toBeDefined();
    const repaired = await repairWrongRelease(w.h.deps, (await readTask(w.h.deps, w.taskId))!);
    expect((repaired as unknown as Marked).releasedAt).toBeUndefined();
    expect((repaired as unknown as Marked).placeParkedAt).toBeDefined();
    expect(await w.h.store.get(parkedRowKey(repaired.charge, w.taskId))).toBeDefined();
    expect(await w.h.store.get(chargeMarkerKey(repaired.charge, w.taskId))).toBeUndefined();
    expect(await counter(w.h)).toBe(0);
    // Repeating (or two readers at once) changes nothing more.
    const again = await repairWrongRelease(w.h.deps, (await readTask(w.h.deps, w.taskId))!);
    expect(again).toEqual(repaired);
    expect(await counter(w.h)).toBe(0);
    // The person's fix: the workspace opens, prepares again, and the run takes the place back once.
    await requireStartableWorkspace(w.h.deps, await workspaceId(w));
    await setWorkflow(w.h, w.taskId, {});
    await finish(w, (await startedRePreparation(w)).operation, prepared);
    expect(await counter(w.h)).toBe(1);
    expect(await w.h.store.get(chargeMarkerKey(repaired.charge, w.taskId))).toBeDefined();
    expect((await marked(w)).placeParkedAt).toBeUndefined();
    await w.h.flow.close(w.h.owner, w.taskId);
    expect(await counter(w.h)).toBe(0);
    expect((await marked(w)).closedAt).toBeDefined();
  });

  it("an owner's move reads the task repaired, so the task is not read as ended", async () => {
    const w = await storedAsBefore();
    const { task } = await loadTaskAsOwner(w.h.deps, w.h.owner, w.taskId);
    expect((task as unknown as Marked).releasedAt).toBeUndefined();
    expect(taskHasEnded(task, task.workflow!)).toBe(false);
  });

  it("is never done to a task that really ended: closed, merged or closed by its workflow, or one that holds its place", async () => {
    const closed = await storedAsBefore();
    await closed.h.store.update({ key: taskKey(closed.taskId), ops: [change.set("closedAt", "2026-11-09T10:05:00.000Z")] });
    const merged = await storedAsBefore();
    await setWorkflow(merged.h, merged.taskId, { stage: "MERGED", state: "COMPLETE", outcome: "MERGED" });
    const answered = await storedAsBefore();
    await setWorkflow(answered.h, answered.taskId, { stage: "CLOSED", state: "COMPLETE" });
    const holding = await storedAsBefore();
    await holding.h.store.put({ item: { ...chargeMarkerKey((await readTask(holding.h.deps, holding.taskId))!.charge, holding.taskId), entityType: "DEVELOPER_LIMIT_TASK", taskId: holding.taskId, memberSk: "MEMBER", chargedAt: "2026-11-09T10:00:00.000Z" } });
    for (const [label, w] of [["closed", closed], ["merged", merged], ["closed by its workflow", answered], ["holding a place", holding]] as const) {
      const before = (await readTask(w.h.deps, w.taskId))!;
      const after = await repairWrongRelease(w.h.deps, before);
      expect(after, label).toEqual(before);
      expect((await marked(w)).releasedAt, label).toBeDefined();
      expect((await marked(w)).placeParkedAt, label).toBeUndefined();
    }
  });

  it("is never done to a task whose FIRST preparation failed: that is the task's end, it gives everything back and keeps its mark", async () => {
    const released: string[] = [];
    const w = await world({ mode: "never", admission: recordingAdmission(released) });
    expect(await counter(w.h)).toBe(1);
    await finish(w, (await nextJob(w)).operation, undefined, "FAILED", "the worker could not clone the repository");
    const task = (await readTask(w.h.deps, w.taskId))!;
    expect((task as unknown as Marked).releasedAt, "a first preparation's failure still ends the task").toBeDefined();
    expect(await counter(w.h)).toBe(0);
    expect(released.filter((id) => id.includes("task.start")), "its start allowance goes back").toHaveLength(1);
    expect(await repairWrongRelease(w.h.deps, task)).toEqual(task);
    expect(await counter(w.h)).toBe(0);
  });

  it("is never done to a task with no failed preparation made again (the mark is not that failure's)", async () => {
    const w = await storedAsBefore();
    const failed = (await operationsOf(w)).filter((operation) => operation.rePrepare === true).at(-1)!;
    await w.h.store.update({ key: operationKeyOf(w, failed.id), ops: [change.set("status", "SUCCEEDED")] });
    const before = (await readTask(w.h.deps, w.taskId))!;
    expect(await repairWrongRelease(w.h.deps, before)).toEqual(before);
    // And a mark written long after the failure is not that failure's either.
    await w.h.store.update({ key: operationKeyOf(w, failed.id), ops: [change.set("status", "FAILED")] });
    await w.h.store.update({ key: taskKey(w.taskId), ops: [change.set("releasedAt", new Date(Date.parse(failed.updatedAt) + 3_600_000).toISOString())] });
    const late = (await readTask(w.h.deps, w.taskId))!;
    expect(await repairWrongRelease(w.h.deps, late)).toEqual(late);
  });
});
