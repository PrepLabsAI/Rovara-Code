// The end of a worker's run is delivered again when its answer was lost (`recordOperationResult` then runs the next move once more, at any later time). By then the owner's Retry may have started ANOTHER run for the same
// code. The end of the earlier run says nothing about that one: it must not stop it (the rule `isCurrentRun`, task-flow/stopped-step.ts, states for a stopped step). And a stop that offers Retry must be one Retry can get past.
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { change, createCandidateManifest, type WorkflowSnapshot } from "@agentx/contracts";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { updatePullRequest } from "../../packages/broker/src/core/build-step/maintain.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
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
