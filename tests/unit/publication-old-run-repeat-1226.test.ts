// The end of a worker's run is delivered again when its answer was lost (`recordOperationResult` then runs the next move once more, at any later time). By then the owner's Retry may have started ANOTHER run for the same
// code. The end of the earlier run says nothing about that one: it must not stop it (the rule `isCurrentRun`, task-flow/stopped-step.ts, states for a stopped step). And a stop that offers Retry must be one Retry can get past.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { change, createCandidateManifest, registerWorkflowPullRequest, type WorkflowSnapshot } from "@agentx/contracts";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { updatePullRequest } from "../../packages/broker/src/core/build-step/maintain.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { hasNewerRun } from "../../packages/broker/src/core/build-step/newer-run.js";
import { recordLandedPushes } from "../../packages/broker/src/core/build-step/maintain.js";
import { runNotEndedCheck } from "../../packages/broker/src/core/e2e/publication-fence.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { codeHostForRecord } from "../../packages/broker/src/plugins/routing.js";
import { takenUp } from "../../packages/broker/src/core/build-step/untracked-drafts.js";
import { host, ORG } from "../support/service-host.js";

const at = "2026-12-26T07:00:00.000Z";
const REPOS = ["app", "ui"] as const;

/** A two-repository task ready to publish, nothing opened yet. */
async function world(repositories: readonly string[] = REPOS, workspaceId?: string) {
  const w = await host({ repositories: [...repositories] });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  if (workspaceId !== undefined) task.workspaceId = workspaceId;
  const models = new Map(w.world.prs.map((pr) => [pr.repositoryId, pr.model] as const));
  const commits = new Map<string, string>();
  const manifest = repositories.map((repositoryId) => {
    const model = models.get(repositoryId)!;
    const base = model.headOf("main");
    const commit = model.commit(`candidate-${repositoryId}`, { "src/a.ts": `export const a = "${repositoryId}";\n` });
    commits.set(repositoryId, commit);
    return { repositoryId, commitSha: commit, treeSha: model.revision(commit).tree, baseCommitSha: base };
  });
  const candidate = createCandidateManifest(manifest);
  const planBytes = Buffer.from("# Approved plan\n");
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const artifact: WorkflowSnapshot["artifacts"][number] = { id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: at };
  const workflow: WorkflowSnapshot = { ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [artifact],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at }],
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: manifest.map((entry) => ({ repositoryId: entry.repositoryId, baseCommitSha: entry.baseCommitSha })), pullRequests: [],
  };
  await w.h.store.put({ item: toDocument({ ...task, title: "Add status", ownerKey: "owner", preparedBase: workflow.reviewBase, workflow }) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web" } as WorkspaceRecord;
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  w.h.deps.codeHosts = w.registry;
  w.h.deps.artifacts = { get: async () => planBytes };
  const current = async () => (await readTask(w.h.deps, task.taskId))!;
  const freeWorkspace = async (operation: OperationRecord) => {
    await w.h.store.put({ item: toDocument({ ...operation, status: "SUCCEEDED" } as never) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, task.workspaceId))!, status: "READY", activeOperationId: null }) });
  };
  /** The publish operation of a repository: the first is started here; the next one is started by the registration of the one before (the dispatch row it leaves). */
  const operationOf = async (repository: string): Promise<OperationRecord | undefined> => (await workspaceOperations(w.h.deps, task.workspaceId)).find((entry) => entry.kind === "publish" && entry.publication?.repository === repository);
  const start = async (): Promise<OperationRecord> => {
    if ((await operationOf("app")) === undefined) expect(await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: (await current()).workflow!.revision })).toBe("STARTED");
    return (await operationOf("app"))!;
  };
  const callbackOf = (operation: OperationRecord) => {
    const repository = operation.publication!.repository;
    const commit = commits.get(repository)!;
    models.get(repository)!.branches.set(operation.publication!.headBranch, commit);
    return { repository, repositoryUrl: operation.publication!.repositoryUrl, headBranch: operation.publication!.headBranch, baseBranch: "main", title: operation.publication!.title, body: operation.publication!.body, commit };
  };
  const ended = (operation: OperationRecord, opened: { number: number; url: string; reconciled: boolean }) => ({ status: "SUCCEEDED" as const, outcome: { kind: "published" as const, result: { repository: operation.publication!.repository, number: opened.number, url: opened.url,
    commit: commits.get(operation.publication!.repository)!, headBranch: operation.publication!.headBranch, baseBranch: "main", checks: [], reconciled: opened.reconciled } } });
  /** The first repository, opened and registered the way the worker's result lands. */
  const publishFirst = async () => {
    const operation = await start();
    const opened = await openPullRequest(w.h.deps, operation, callbackOf(operation));
    await freeWorkspace(operation);
    await recordPublished(w.h.deps, await current(), operation, ended(operation, opened));
    return { operation, opened };
  };
  return { ...w, task, models, commits, current, freeWorkspace, start, operationOf, callbackOf, ended, publishFirst };
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * Runs `action` just before the `nth` (and, with `every`, each later) transaction that WRITES the task record: the point where another writer lands between the read a result is recorded from and its commit.
 */
function beforeTaskWrite(w: World, nth: number, action: () => Promise<void>, every = false): { fired: () => number; restore: () => void } {
  const transact = w.h.store.transact.bind(w.h.store);
  let seen = 0; let fired = 0; let inside = false;
  const spy = vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
    if (!inside && items.some((item) => item.kind === "update" && item.key.pk === taskKey(w.task.taskId).pk && item.key.sk === taskKey(w.task.taskId).sk)) {
      seen += 1;
      if (seen === nth || (every && seen > nth)) { inside = true; fired += 1; try { await action(); } finally { inside = false; } }
    }
    return transact(items);
  });
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

/** What merge tracking does when the first repository's pull request ends on the host: the workflow's revision moves, its stage does not. */
const moveRevision = async (w: World): Promise<void> => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "revision"], (await w.current()).workflow!.revision + 1)] }); };

/** A one-repository task with its pull request open and tracked, and a fix round started for it (the push is due). */
async function fixRound() {
  const w = await world(["app"]);
  const { operation, opened } = await w.publishFirst();
  const model = w.models.get("app")!;
  const first = w.commits.get("app")!;
  const headBranch = operation.publication!.headBranch;
  model.branches.set("fix-app", first);
  const fix = model.commit("fix-app", { "src/a.ts": "export const a = 99;\n" });
  const before = await w.current();
  const followUp = createCandidateManifest([{ repositoryId: "app", commitSha: fix, treeSha: model.revision(fix).tree, baseCommitSha: before.workflow!.candidate!.repositories[0]!.baseCommitSha }]);
  await w.h.store.put({ item: toDocument({ ...before, workflow: { ...before.workflow!, revision: before.workflow!.revision + 1, stage: "PULL_REQUEST", state: "READY", candidate: followUp,
    verification: { ...before.workflow!.verification!, candidateDigest: followUp.digest }, reviews: before.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: followUp.digest })) } }) });
  expect(await startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision })).toBe("STARTED");
  const maintain = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((entry) => entry.kind === "maintain")!;
  model.branches.set(headBranch, fix);
  const push = () => updatePullRequest(w.h.deps, maintain, { repository: "app", pullRequestNumber: opened.number, action: "append", headBranch, baseBranch: maintain.maintenance!.baseBranch, previousCommit: first, commit: fix });
  /** The worker's result for the push, as the broker is told it. */
  const result = { status: "SUCCEEDED" as const, outcome: { kind: "published" as const, result: { action: "append", repository: "app", number: opened.number, url: opened.url, state: "open", headBranch, baseBranch: "main", previousCommit: first, commit: fix,
    treeSha: model.revision(fix).tree, checks: [], codeBuildChecks: [], reconciled: false } } };
  return { w, push, first, fix, maintain, result };
}

type Result = { status: "SUCCEEDED" | "FAILED"; error?: string; outcome?: unknown };
/** The worker's terminal callback, the way the broker takes it: a repeat runs the next move again from what was recorded. */
const deliver = (w: World, operation: OperationRecord, result: Result) => recordOperationResult(w.h.deps, { workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, ...result } as never);
const LOST: Result = { status: "FAILED", error: "RUNTIME_UNAVAILABLE: lost" };
const retryPublication = async (w: World) => startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision }, { ownerRetry: true });
const retryStep = async (w: World) => retryBlockedStep(w.h.deps, w.task.taskId, (await w.current()).workflow!.revision);
/** The run the owner's Retry started for the first repository, carried to its end. */
async function finishRetried(w: World, earlier: OperationRecord): Promise<void> {
  const next = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((entry) => entry.kind === "publish" && entry.publication?.repository === "app" && entry.id !== earlier.id)!;
  await deliver(w, next, w.ended(next, await openPullRequest(w.h.deps, next, w.callbackOf(next))));
  expect((await w.current()).workflow!.pullRequests!.map((entry) => entry.repositoryId)).toEqual(["app"]);
}

describe("the end of an earlier run, delivered again after the owner's Retry", () => {
  it("does not stop the publication Retry started, when the earlier one succeeded and could not be registered", async () => {
    const w = await world();
    const earlier = await w.start();
    const result = w.ended(earlier, await openPullRequest(w.h.deps, earlier, w.callbackOf(earlier)));
    const race = beforeTaskWrite(w, 1, async () => { if (race.fired() <= 3) await moveRevision(w); }, true);
    try { await deliver(w, earlier, result); } finally { race.restore(); }
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "BLOCKED" });
    expect(await retryPublication(w)).toBe("STARTED");
    expect(await deliver(w, earlier, result)).toEqual({ duplicate: true });
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    await finishRetried(w, earlier);
  });

  it("does not stop it either when the repeat of a failed run read the task just before the stop and the Retry", async () => {
    const w = await world();
    const earlier = await w.start();
    const waiting = await w.current();
    await deliver(w, earlier, LOST);
    const stopped = await w.current();
    expect(stopped.workflow!.state).toBe("BLOCKED");
    // The repeat reads the task as it was; the stop and the owner's Retry land before it writes.
    await w.h.store.put({ item: toDocument(waiting) });
    const race = beforeTaskWrite(w, 1, async () => { await w.h.store.put({ item: toDocument(stopped) }); expect(await retryPublication(w)).toBe("STARTED"); });
    try { await deliver(w, earlier, LOST); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    await finishRetried(w, earlier);
  });

  it("does not stop the push Retry started, when the repeat of a failed push read the task just before the stop and the Retry", async () => {
    const { w, maintain, first } = await fixRound();
    w.models.get("app")!.branches.set(maintain.maintenance!.headBranch, first);
    const waiting = await w.current();
    await deliver(w, maintain, LOST);
    const stopped = await w.current();
    expect(stopped.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED" });
    await w.h.store.put({ item: toDocument(waiting) });
    const race = beforeTaskWrite(w, 1, async () => { await w.h.store.put({ item: toDocument(stopped) }); await retryStep(w); expect((await w.current()).workflow!.state).toBe("RUNNING"); });
    try { await deliver(w, maintain, LOST); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "RUNNING" });
  });
});

describe("the stop of a fix's push that landed and could not be recorded", () => {
  it("is one the owner's Retry gets past: the pull request already holds the reviewed fix", async () => {
    const { w, push, maintain, result, fix } = await fixRound();
    await push();
    const race = beforeTaskWrite(w, 1, async () => { if (race.fired() <= 3) await moveRevision(w); }, true);
    try { await deliver(w, maintain, result); } finally { race.restore(); }
    expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED" });
    await retryStep(w);
    const after = (await w.current()).workflow!;
    expect(after.pullRequestUpdateFailure).toBeUndefined();
    expect(after).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [expect.objectContaining({ headSha: fix })] });
  });
});

describe("whether a draft is still exactly the one Rovara opened", () => {
  it("line endings and outer blanks a host changes are not a person's edit; a draft a person pointed at another base is a person's", async () => {
    const w = await world();
    const operation = await w.start();
    const opened = await openPullRequest(w.h.deps, operation, w.callbackOf(operation));
    const model = w.models.get("app")!;
    const id = String(opened.number);
    const expected = operation.publication!;
    expect(expected.body).toContain("\n");
    const codeHost = codeHostForRecord(w.h.deps.codeHosts!, {});
    const why = () => takenUp(codeHost, expected, { repository: { url: expected.repositoryUrl }, id, url: opened.url }, 0, { orgId: ORG });
    model.update(id, { body: `${expected.body.replaceAll("\n", "\r\n")}\r\n` });
    expect(await why()).toBeUndefined();
    expect(await takenUp(codeHost, { ...expected, baseBranch: "release" }, { repository: { url: expected.repositoryUrl }, id, url: opened.url }, 0, { orgId: ORG })).toBe("its branch changed");
  });
});

// OP-SYNC 1226 (F1, F2): the rule that the end of an earlier run is ignored is "a NEWER run of the same work exists", read again after every re-read; and a push that landed is recorded by the Retry, never a person's commit.
const bumpFence = async (w: World): Promise<void> => {
  const key = workspaceKey(ORG, w.task.workspaceId);
  await w.h.store.update({ key, ops: [change.set("fence", ((await w.h.store.get(key))!["fence"] as number) + 1)] });
};
const newestOf = async (w: World, kind: "publish" | "maintain"): Promise<OperationRecord> => (await workspaceOperations(w.h.deps, w.task.workspaceId)).filter((entry) => entry.kind === kind).sort((left, right) => right.fence - left.fence)[0]!;

describe("F1: the end of an earlier run, with no race at all, after the owner's Retry", () => {
  it("a publication that was lost and comes back (its failed or interrupted end processed again) leaves the run Retry started alone", async () => {
    const w = await world();
    const earlier = await w.start();
    await deliver(w, earlier, LOST);
    expect((await w.current()).workflow!.state).toBe("BLOCKED");
    expect(await retryPublication(w)).toBe("STARTED");
    const revision = (await w.current()).workflow!.revision;
    await recordPublished(w.h.deps, await w.current(), earlier, { status: "INTERRUPTED", error: "RUNTIME_UNAVAILABLE: lost" } as never);
    expect(await deliver(w, earlier, LOST)).toEqual({ duplicate: true });
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY", revision });
    await finishRetried(w, earlier);
  });

  it("the genuine end of the run Retry started IS recorded, also when another hold of the workspace took the next fence meanwhile (the rule is not the fence), and a repeat of it changes nothing", async () => {
    const w = await world();
    const earlier = await w.start();
    await deliver(w, earlier, LOST);
    expect(await retryPublication(w)).toBe("STARTED");
    const next = await newestOf(w, "publish");
    expect(next.id).not.toBe(earlier.id);
    const result = w.ended(next, await openPullRequest(w.h.deps, next, w.callbackOf(next)));
    await w.freeWorkspace(next);
    await bumpFence(w);
    await recordPublished(w.h.deps, await w.current(), next, result);
    expect((await w.current()).workflow!.pullRequests!.map((entry) => entry.repositoryId)).toEqual(["app"]);
    const registered = (await w.current()).workflow!;
    await recordPublished(w.h.deps, await w.current(), next, result);
    expect((await w.current()).workflow!.revision).toBe(registered.revision);
  });

  it("the end of an earlier push, repeated after Retry with no race, leaves the push Retry started alone; the new push's own result is recorded", async () => {
    const { w, maintain, first, fix, result } = await fixRound();
    w.models.get("app")!.branches.set(maintain.maintenance!.headBranch, first);
    await deliver(w, maintain, LOST);
    expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED" });
    await retryStep(w);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "RUNNING" });
    const revision = (await w.current()).workflow!.revision;
    expect(await deliver(w, maintain, LOST)).toEqual({ duplicate: true });
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "RUNNING", revision });
    const next = await newestOf(w, "maintain");
    expect(next.id).not.toBe(maintain.id);
    w.models.get("app")!.branches.set(next.maintenance!.headBranch, fix);
    await updatePullRequest(w.h.deps, next, { repository: "app", pullRequestNumber: next.maintenance!.pullRequestNumber, action: "append", headBranch: next.maintenance!.headBranch, baseBranch: next.maintenance!.baseBranch, previousCommit: first, commit: fix });
    await deliver(w, next, result);
    expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [expect.objectContaining({ headSha: fix })] });
  });
});

describe("the check that holds a publication's callback to its run", () => {
  it("passes only for the run's own fence while it has not ended (a transaction beside it is refused for another fence, and once the run ended)", async () => {
    const w = await world();
    const operation = await w.start();
    const key = (await workspaceKeys(w.h.deps, operation.workspaceId)).operationKey(operation.id);
    expect((await w.h.store.transact([runNotEndedCheck(key, operation.fence)])).applied).toBe(true);
    expect((await w.h.store.transact([runNotEndedCheck(key, operation.fence + 1)])).applied).toBe(false);
    expect((await w.h.store.transact([runNotEndedCheck(key, operation.fence - 1)])).applied).toBe(false);
    await w.h.store.put({ item: toDocument({ ...operation, status: "FAILED" } as never) });
    expect((await w.h.store.transact([runNotEndedCheck(key, operation.fence)])).applied).toBe(false);
  });
});

describe("a publication whose result is repeated", () => {
  it("is recorded once: the same result again changes nothing, and a result with another number for the same repository is NOT taken for a repeat (it is judged, and fails closed)", async () => {
    const w = await world();
    const { operation, opened } = await w.publishFirst();
    const registered = (await w.current()).workflow!;
    expect(registered.pullRequests).toHaveLength(1);
    const same = w.ended(operation, opened);
    await recordPublished(w.h.deps, await w.current(), operation, same);
    expect((await w.current()).workflow!.revision).toBe(registered.revision);
    // Another number: no record of it exists, so it cannot be believed: the task stops with Retry, as an unbelievable result always did.
    await recordPublished(w.h.deps, await w.current(), operation, w.ended(operation, { ...opened, number: opened.number + 50, url: `${opened.url}0` }));
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "BLOCKED" });
  });

  it("the stop of a publication that could not be registered is not made when the registration landed meanwhile (the guard of the stop)", async () => {
    const w = await world();
    const earlier = await w.start();
    const opened = await openPullRequest(w.h.deps, earlier, w.callbackOf(earlier));
    const result = w.ended(earlier, opened);
    const race = beforeTaskWrite(w, 1, async () => {
      await moveRevision(w);
      if (race.fired() < 3) return;
      const task = await w.current();
      const next = registerWorkflowPullRequest(task.workflow!, { repositoryId: "app", number: opened.number, url: opened.url, headSha: w.commits.get("app")!, headTreeSha: w.models.get("app")!.revision(w.commits.get("app")!).tree, candidateDigest: task.workflow!.candidate!.digest, required: true }, at);
      await w.h.store.put({ item: toDocument({ ...task, workflow: next }) });
    }, true);
    try { await recordPublished(w.h.deps, await w.current(), earlier, result); } finally { race.restore(); }
    expect(race.fired()).toBeGreaterThanOrEqual(3);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY", pullRequests: [expect.objectContaining({ repositoryId: "app", number: opened.number })] });
  });
});

describe("F2: a fix push that landed and whose record was refused", () => {
  const stopped = async (reported?: string) => {
    const f = await fixRound();
    const result = reported === undefined ? f.result : { ...f.result, outcome: { ...f.result.outcome, result: { ...f.result.outcome.result, commit: reported } } };
    if (reported === undefined) await f.push();
    else f.w.models.get("app")!.branches.set(f.maintain.maintenance!.headBranch, reported);
    const race = beforeTaskWrite(f.w, 1, async () => { if (race.fired() <= 3) await moveRevision(f.w); }, true);
    try { await deliver(f.w, f.maintain, result); } finally { race.restore(); }
    expect((await f.w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED" });
    const number = (f.result.outcome.result as { number: number }).number;
    const head = async () => (await f.w.h.store.get(pullRequestRecordKey(workspaceKey(ORG, f.w.task.workspaceId), "app", number)))!["expectedHeadCommit"];
    return { ...f, head };
  };

  it("the stop gives the pull request's record the head the task holds (it never keeps a head the workflow has not accepted), and Retry records the landed push without pushing again", async () => {
    const { w, head, first, fix, maintain } = await stopped();
    expect(await head()).toBe(first);
    const operations = (await workspaceOperations(w.h.deps, w.task.workspaceId)).filter((entry) => entry.kind === "maintain").length;
    await retryStep(w);
    expect(await head()).toBe(fix);
    expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [expect.objectContaining({ headSha: fix })] });
    expect((await workspaceOperations(w.h.deps, w.task.workspaceId)).filter((entry) => entry.kind === "maintain")).toHaveLength(operations);
    expect(maintain.id).toBeDefined();
  });

  it("a commit that is not Rovara's own (a person's, with the very same files) is never accepted: Retry stops with HEAD_MOVED as it does today, and nothing is recorded", async () => {
    const { w, head, first, fix, maintain } = await stopped();
    const model = w.models.get("app")!;
    model.branches.set("person", first);
    const theirs = model.commit("person", { "src/a.ts": "export const a = 99;\n" });
    expect(model.revision(theirs).tree).toBe(model.revision(fix).tree);
    expect(theirs).not.toBe(fix);
    model.branches.set(maintain.maintenance!.headBranch, theirs);
    await retryStep(w);
    expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", pullRequestUpdateFailure: { cause: "HEAD_MOVED" }, pullRequests: [expect.objectContaining({ headSha: first })] });
    expect(await head()).toBe(first);
  });

  it("a head that is on other files than the reviewed ones is not recorded either", async () => {
    const { w, first, maintain } = await stopped();
    const model = w.models.get("app")!;
    model.branches.set("person", first);
    const theirs = model.commit("person", { "src/a.ts": "export const a = 7;\n" });
    model.branches.set(maintain.maintenance!.headBranch, theirs);
    await retryStep(w);
    expect((await w.current()).workflow).toMatchObject({ state: "BLOCKED", pullRequestUpdateFailure: { cause: "HEAD_MOVED" }, pullRequests: [expect.objectContaining({ headSha: first })] });
  });

  it("the run's commit is accepted only as the fast-forward of the head the task holds: one with a person's commit under it is not", async () => {
    const f0 = await fixRound();
    const model = f0.w.models.get("app")!;
    model.branches.set("person", f0.first);
    model.commit("person", { "src/a.ts": "export const a = 98;\n" });
    const stacked = model.commit("person", { "src/a.ts": "export const a = 99;\n" });
    expect(model.revision(stacked).tree).toBe(model.revision(f0.fix).tree);
    const result = { ...f0.result, outcome: { ...f0.result.outcome, result: { ...f0.result.outcome.result, commit: stacked } } };
    model.branches.set(f0.maintain.maintenance!.headBranch, stacked);
    const race = beforeTaskWrite(f0.w, 1, async () => { if (race.fired() <= 3) await moveRevision(f0.w); }, true);
    try { await deliver(f0.w, f0.maintain, result); } finally { race.restore(); }
    expect((await f0.w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED" });
    await retryStep(f0.w);
    expect((await f0.w.current()).workflow).toMatchObject({ state: "BLOCKED", pullRequestUpdateFailure: { cause: "HEAD_MOVED" }, pullRequests: [expect.objectContaining({ headSha: f0.first })] });
  });

  it("two presses at once record the landed push once, and the earlier result repeated afterwards changes nothing (no newer run exists)", async () => {
    const { w, fix, maintain, result } = await stopped();
    const presses = await Promise.allSettled([retryStep(w), retryStep(w)]);
    expect(presses.some((press) => press.status === "fulfilled")).toBe(true);
    const recorded = (await w.current()).workflow!;
    expect(recorded).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [expect.objectContaining({ headSha: fix })] });
    expect(await deliver(w, maintain, result)).toEqual({ duplicate: true });
    expect((await w.current()).workflow!.revision).toBe(recorded.revision);
  });

  it("a pull request a person closed since is not taken as holding the fix, and neither is one when the task has a newer candidate", async () => {
    const closed = await stopped();
    closed.w.models.get("app")!.update(String((await closed.w.current()).workflow!.pullRequests![0]!.number), { state: "closed" });
    await retryStep(closed.w);
    expect((await closed.w.current()).workflow).toMatchObject({ state: "BLOCKED", pullRequestUpdateFailure: { cause: "HEAD_MOVED" }, pullRequests: [expect.objectContaining({ headSha: closed.first })] });
    const newer = await stopped();
    const task = await newer.w.current();
    const model = newer.w.models.get("app")!;
    model.branches.set("newer", newer.fix);
    const commit = model.commit("newer", { "src/a.ts": "export const a = 7;\n" });
    const candidate = createCandidateManifest([{ ...task.workflow!.candidate!.repositories[0]!, commitSha: commit, treeSha: model.revision(commit).tree }]);
    await newer.w.h.store.put({ item: toDocument({ ...task, workflow: { ...task.workflow!, candidate, verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })) } }) });
    await retryStep(newer.w);
    expect((await newer.w.current()).workflow).toMatchObject({ state: "BLOCKED", pullRequests: [expect.objectContaining({ headSha: newer.first })] });
  });

  it("one a person merged since ends the task as merged, and the press is not answered with an error", async () => {
    const { w } = await stopped();
    const model = w.models.get("app")!;
    const number = String((await w.current()).workflow!.pullRequests![0]!.number);
    model.markReady(number);
    model.merge(number, { revision: model.headRevisionOf(model.getChangeRequest(number)), method: "squash" }, "priya");
    await retryStep(w);
    expect((await w.current()).workflow).toMatchObject({ stage: "MERGED", state: "COMPLETE" });
  });

  it("one a person merged since stays merged when the close that follows it fails", async () => {
    const { w } = await stopped();
    const model = w.models.get("app")!;
    const number = String((await w.current()).workflow!.pullRequests![0]!.number);
    model.markReady(number);
    model.merge(number, { revision: model.headRevisionOf(model.getChangeRequest(number)), method: "squash" }, "priya");
    const transact = w.h.store.transact.bind(w.h.store);
    const spy = vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
      if (items.some((item) => item.kind === "update" && item.ops.some((op) => op.path[0] === "closedAt" || op.path[0] === "closeOperationId"))) throw new Error("the store is away");
      return transact(items);
    });
    try { await retryStep(w).catch(() => undefined); } finally { spy.mockRestore(); }
    expect((await w.current()).closedAt).toBeUndefined();
    expect((await w.current()).workflow).toMatchObject({ stage: "MERGED", state: "COMPLETE" });
  });
});

// What makes a run "newer" (OP-RETRYENDS 1226): the same kind and the same work, and a higher fence; nothing less.
describe("which run is a newer run of the same work", () => {
  /** A copy of `operation` stored as another run of the workspace, with `over` changed. */
  const stored = async (w: World, operation: OperationRecord, id: string, over: Partial<OperationRecord>): Promise<void> => {
    const key = (await workspaceKeys(w.h.deps, operation.workspaceId)).operationKey(id);
    await w.h.store.put({ item: { ...toDocument({ ...operation, ...over, id } as never), ...key } });
  };

  it("a publication: the same repository and candidate at a higher fence is newer; another repository, candidate or an equal or lower fence is not", async () => {
    const w = await world();
    const run = await w.start();
    expect(await hasNewerRun(w.h.deps, run)).toBe(false);
    await stored(w, run, "same-fence", { fence: run.fence });
    await stored(w, run, "lower-fence", { fence: run.fence - 1 });
    await stored(w, run, "other-repository", { fence: run.fence + 1, publication: { ...run.publication!, repository: "ui" } });
    await stored(w, run, "other-candidate", { fence: run.fence + 1, publication: { ...run.publication!, candidateDigest: "f".repeat(64) } });
    expect(await hasNewerRun(w.h.deps, run)).toBe(false);
    await stored(w, run, "newer", { fence: run.fence + 1 });
    expect(await hasNewerRun(w.h.deps, run)).toBe(true);
  });

  it("a push or a merge: the same pull request and action at a higher fence is newer; another pull request, action or kind is not", async () => {
    const { w, maintain } = await fixRound();
    const maintenance = maintain.maintenance!;
    expect(await hasNewerRun(w.h.deps, maintain)).toBe(false);
    await stored(w, maintain, "other-number", { fence: maintain.fence + 1, maintenance: { ...maintenance, pullRequestNumber: maintenance.pullRequestNumber + 1 } });
    await stored(w, maintain, "other-action", { fence: maintain.fence + 1, maintenance: { ...maintenance, action: "sync" } });
    await stored(w, maintain, "other-repository", { fence: maintain.fence + 1, maintenance: { ...maintenance, repository: "ui" } });
    await stored(w, maintain, "other-kind", { fence: maintain.fence + 1, kind: "publish" });
    expect(await hasNewerRun(w.h.deps, maintain)).toBe(false);
    await stored(w, maintain, "newer", { fence: maintain.fence + 1 });
    expect(await hasNewerRun(w.h.deps, maintain)).toBe(true);
  });
});

describe("the stop of a publication that could not be registered, asked again after each read", () => {
  it("is not made when the owner's Retry started a newer run while the stop itself was being refused", async () => {
    const w = await world();
    const earlier = await w.start();
    const result = w.ended(earlier, await openPullRequest(w.h.deps, earlier, w.callbackOf(earlier)));
    const key = (await workspaceKeys(w.h.deps, earlier.workspaceId)).operationKey("newer-run");
    // Writes 1 to 3 are the registration being refused; the 4th is the stop's own first try: a newer run of the same work exists by then.
    const race = beforeTaskWrite(w, 1, async () => {
      await moveRevision(w);
      if (race.fired() === 4) await w.h.store.put({ item: { ...toDocument({ ...earlier, id: "newer-run", fence: earlier.fence + 1, status: "RUNNING" } as never), ...key } });
    }, true);
    try { await recordPublished(w.h.deps, await w.current(), earlier, result); } finally { race.restore(); }
    expect(race.fired()).toBe(4);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
  });
});

describe("the owner's Retry looking at a stopped push", () => {
  it("writes nothing when the head is not Rovara's own commit: the stop it looked at is exactly as it was", async () => {
    const { w, first, fix, maintain } = await (async () => {
      const f = await fixRound();
      await f.push();
      const race = beforeTaskWrite(f.w, 1, async () => { if (race.fired() <= 3) await moveRevision(f.w); }, true);
      try { await deliver(f.w, f.maintain, f.result); } finally { race.restore(); }
      return f;
    })();
    const model = w.models.get("app")!;
    model.branches.set("person", first);
    const theirs = model.commit("person", { "src/a.ts": "export const a = 99;\n" });
    expect(theirs).not.toBe(fix);
    model.branches.set(maintain.maintenance!.headBranch, theirs);
    const before = await w.current();
    expect(before.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", pullRequestUpdateFailure: { cause: "PUSH_REFUSED" } });
    const lines: unknown[] = [];
    w.h.deps.log = (entry: unknown) => { lines.push(entry); };
    expect(await recordLandedPushes(w.h.deps, before)).toBe("none");
    expect((await w.current()).workflow).toEqual(before.workflow);
    // Not even an attempt to write the stop again (which the workflow would refuse): the form that only looks, only looks.
    expect(JSON.stringify(lines)).not.toContain("landed_push_not_read");
  });
});
