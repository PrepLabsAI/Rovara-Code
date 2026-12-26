// A two-repository task opens its second pull request while the merge sweep is writing about the first (beta 2026-12-26): the callback compared the task's WHOLE workflow with the copy it read at its start,
// so the sweep's legitimate write made the record refuse (STALE_FENCE), the second pull request stayed open on the host with no record, and the task stopped.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, createCandidateManifest, type WorkflowSnapshot } from "@agentx/contracts";
import { vi } from "vitest";
import { createCallbackHandler } from "../../packages/broker/src/services/callbacks.js";
import { createDocumentObjectStorage } from "../../packages/broker/src/core/proof/evidence-blob-store.js";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { recordMaintained, updatePullRequest } from "../../packages/broker/src/core/build-step/maintain.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { closeRovaraPullRequests } from "../../packages/broker/src/core/task-flow/close-pull-requests.js";
import { closePullRequestsPendingKey, closeTracked, retryPullRequestCloses } from "../../packages/broker/src/core/task-flow/close-pull-request-retry.js";
import { closeUntrackedDraft } from "../../packages/broker/src/core/build-step/untracked-drafts.js";
import { codeHostForRecord } from "../../packages/broker/src/plugins/routing.js";
import { makeDue } from "../support/merge-due.js";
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

/** The merge sweep's pass over the task, as it runs when the first pull request's "opened" event wakes it. */
async function sweepOnce(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  await w.world.store.put({ item: { pk: "WORKFLOW_MERGE_RECOVERY", sk: `TASK#${w.task.taskId}`, entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: w.task.taskId, nextAttemptAt: 0 } });
  await makeDue(w.world.store, ORG, w.task.taskId);
  w.clock.ms += 5_000;
  await w.tracking.sweep();
}

type World = Awaited<ReturnType<typeof world>>;

/**
 * Runs `action` just before the `nth` transaction that holds the task record with a check (every publication callback's authority transaction does): the point where a write of another legitimate writer
 * lands between the callback's read of the task and the transaction built from it. Fires once.
 */
function beforeAuthorityTransaction(w: World, nth: number, action: () => Promise<void>): { fired: () => number; restore: () => void } {
  const transact = w.h.store.transact.bind(w.h.store);
  let seen = 0; let fired = 0; let inside = false;
  const spy = vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
    if (!inside && items.some((item) => item.kind === "check" && item.key.pk === taskKey(w.task.taskId).pk && item.key.sk === taskKey(w.task.taskId).sk)) {
      seen += 1;
      if (seen === nth) { inside = true; fired += 1; try { await action(); } finally { inside = false; } }
    }
    return transact(items);
  });
  return { fired: () => fired, restore: () => spy.mockRestore() };
}

/** What the callback and the worker's result do for a repository's operation, the way they run. */
async function callbackAndResult(w: World, repository: string): Promise<void> {
  const operation = (await w.operationOf(repository))!;
  const opened = await openPullRequest(w.h.deps, operation, w.callbackOf(operation));
  await w.freeWorkspace(operation);
  await recordPublished(w.h.deps, await w.current(), operation, w.ended(operation, opened));
}

const registered = async (w: World): Promise<string[]> => (await w.current()).workflow!.pullRequests!.map((entry) => entry.repositoryId).sort();
const recordsOf = async (w: World, repository: string): Promise<number> => (await w.world.store.query({ pk: workspaceKey(ORG, w.task.workspaceId).pk, sk: { op: "beginsWith", prefix: `PULL_REQUEST#${repository}#` } })).items.length;

describe("the second repository's pull request while the merge sweep writes about the first (beta 2026-12-26)", () => {
  // The sweep's pass over the first pull request writes the workflow's pullRequests, risk and flow without moving its revision; the callback's authority transaction holds the whole workflow.
  it.each([1, 2, 3])("is opened, recorded and registered when the sweep's write lands before the callback's authority transaction number %i", async (nth) => {
    const w = await world();
    await w.publishFirst();
    expect(await w.operationOf("ui")).toBeDefined();
    const race = beforeAuthorityTransaction(w, nth, async () => {
      const before = JSON.stringify((await w.current()).workflow);
      await sweepOnce(w);
      expect(JSON.stringify((await w.current()).workflow)).not.toBe(before);
    });
    try { await callbackAndResult(w, "ui"); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(await recordsOf(w, "ui")).toBe(1);
    expect(await registered(w)).toEqual(["app", "ui"]);
    expect((await w.current()).workflow!.stage).toBe("WAIT_FOR_MERGE");
  });

  it("is recorded when the sweep writes before every one of the callback's authority transactions", async () => {
    const w = await world();
    await w.publishFirst();
    const transact = w.h.store.transact.bind(w.h.store);
    let inside = false; let writes = 0;
    const spy = vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
      if (!inside && writes < 2 && items.some((item) => item.kind === "check" && item.key.pk === taskKey(w.task.taskId).pk)) { inside = true; writes += 1; try { await sweepOnce(w); } finally { inside = false; } }
      return transact(items);
    });
    try { await callbackAndResult(w, "ui"); } finally { spy.mockRestore(); }
    expect(writes).toBe(2);
    expect(await registered(w)).toEqual(["app", "ui"]);
  });

  it("the callback repeated, with the sweep writing in between, answers the same pull request and opens no second one", async () => {
    const w = await world();
    await w.publishFirst();
    const operation = (await w.operationOf("ui"))!;
    const first = await openPullRequest(w.h.deps, operation, w.callbackOf(operation));
    const race = beforeAuthorityTransaction(w, 3, () => sweepOnce(w));
    try { expect(await openPullRequest(w.h.deps, operation, w.callbackOf(operation))).toMatchObject({ number: first.number, reconciled: true }); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(w.models.get("ui")!.changeRequests.filter((entry) => entry.sourceBranch === operation.publication!.headBranch)).toHaveLength(1);
    expect(await recordsOf(w, "ui")).toBe(1);
  });

  it("a revision move by another writer between the worker's result and its registration is read again, not dropped", async () => {
    const w = await world();
    await w.publishFirst();
    const operation = (await w.operationOf("ui"))!;
    const opened = await openPullRequest(w.h.deps, operation, w.callbackOf(operation));
    await w.freeWorkspace(operation);
    const stale = await w.current();
    // Another writer moves the workflow's revision and leaves the task at the same step with the same candidate.
    await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "revision"], stale.workflow!.revision + 1), change.set(["workflow", "updatedAt"], "2026-12-26T07:05:40.000Z")] });
    await recordPublished(w.h.deps, stale, operation, w.ended(operation, opened));
    expect(await registered(w)).toEqual(["app", "ui"]);
    expect((await w.current()).workflow!.stage).toBe("WAIT_FOR_MERGE");
  });

  it("the same write before the only repository's pull request of a one-repository task is read again too", async () => {
    const w = await world(["app"]);
    const operation = await w.start();
    // Nothing tracks the task before its first pull request is registered; any other writer of the workflow does the same (the risk of this code judged again).
    const race = beforeAuthorityTransaction(w, 3, async () => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "risk"], { ...(await w.current()).workflow!.risk!, reasons: ["Judged again."] })] }); });
    try { const opened = await openPullRequest(w.h.deps, operation, w.callbackOf(operation)); await w.freeWorkspace(operation); await recordPublished(w.h.deps, await w.current(), operation, w.ended(operation, opened)); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(await registered(w)).toEqual(["app"]);
  });
});

describe("a write that is NOT the sweep's is still refused (authority is not compared with less)", () => {
  const changes: Record<string, (w: World) => Promise<void>> = {
    "the task was closed": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["closedAt"], "2026-12-26T07:05:40.000Z")] }); },
    "a close of the task has started": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["closeOperationId"], "close-1")] }); },
    "the candidate changed": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "candidate", "digest"], "f".repeat(64))] }); },
    "the tree of the candidate changed": async (w) => {
      const task = await w.current();
      await w.h.store.put({ item: toDocument({ ...task, workflow: { ...task.workflow!, candidate: { ...task.workflow!.candidate!, repositories: task.workflow!.candidate!.repositories.map((entry) => entry.repositoryId === "ui" ? { ...entry, treeSha: "a".repeat(40) } : entry) } } }) });
    },
    "the stage moved": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "stage"], "IMPLEMENT")] }); },
    "the state moved": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "state"], "BLOCKED")] }); },
    "the company changed": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["companyId"], "other-company")] }); },
    "the workspace changed": async (w) => { await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workspaceId"], "99999999-9999-4999-8999-999999999999")] }); },
  };
  for (const [name, apply] of Object.entries(changes)) for (const nth of [1, 2, 3]) it(`${name}, before authority transaction ${nth}: no pull request is recorded for the callback`, async () => {
    const w = await world();
    await w.publishFirst();
    const operation = (await w.operationOf("ui"))!;
    const race = beforeAuthorityTransaction(w, nth, async () => { await sweepOnce(w); await apply(w); });
    try { await expect(openPullRequest(w.h.deps, operation, w.callbackOf(operation))).rejects.toMatchObject({ code: "STALE_FENCE" }); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(await recordsOf(w, "ui")).toBe(0);
    expect(await registered(w)).toEqual(["app"]);
  });
});

describe("the credential release and the update of a pull request hold the same authority on a fresh copy", () => {
  async function credentialPost(w: World, repository: string): Promise<{ post: () => Promise<{ statusCode: number }>; exchange: ReturnType<typeof vi.fn> }> {
    const operation = (await w.operationOf(repository))!;
    const exchange = vi.fn(async () => ({ token: "fixture-token" }));
    const url = `https://github.com/acme/${repository}`;
    const handler = createCallbackHandler({ flow: w.h.deps, blobs: createDocumentObjectStorage(w.h.store, { companyId: ORG }), grants: { exchange, inspect: () => ({ grantId: "fixture-id", version: 3, ownerKey: "owner", projectName: "web", workspaceId: w.task.workspaceId, operationId: operation.id, expiresAt: 4_000_000_000,
      repositories: (["clone", "push"] as const).map((access) => ({ credentialRef: `host-${repository}`, repositoryUrl: url, access })) }) } } as never);
    const post = () => handler({ method: "POST", path: `/v1/internal/workspaces/${w.task.workspaceId}/operations/${operation.id}/repository-credentials`, headers: { "x-agentx-repository-grant": "fixture-grant" },
      body: JSON.stringify({ credentialRef: `host-${repository}`, repositoryUrl: url, access: "push" }) });
    return { post, exchange };
  }

  it("a push credential is released when the sweep's write lands between its read of the task and its transaction", async () => {
    const w = await world(REPOS, "33333333-3333-4333-8333-333333333333");
    await w.publishFirst();
    const { post, exchange } = await credentialPost(w, "ui");
    const race = beforeAuthorityTransaction(w, 1, async () => { await sweepOnce(w); });
    try { expect((await post()).statusCode).toBe(200); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it("and is refused, nothing released, when the same write is a closed task", async () => {
    const w = await world(REPOS, "33333333-3333-4333-8333-333333333333");
    await w.publishFirst();
    const { post, exchange } = await credentialPost(w, "ui");
    const race = beforeAuthorityTransaction(w, 1, async () => { await sweepOnce(w); await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["closedAt"], "2026-12-26T07:05:40.000Z")] }); });
    try { expect((await post()).statusCode).toBe(409); } finally { race.restore(); }
    expect(exchange).not.toHaveBeenCalled();
  });
});

describe("a fix round's push to a pull request the sweep is tracking", () => {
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
    const headOnRecord = async () => (await w.h.store.get(pullRequestRecordKey(workspaceKey(ORG, w.task.workspaceId), "app", opened.number)))?.["expectedHeadCommit"];
    /** The worker's result for the push, as the broker is told it. */
    const result = { status: "SUCCEEDED" as const, outcome: { kind: "published" as const, result: { action: "append", repository: "app", number: opened.number, url: opened.url, state: "open", headBranch, baseBranch: "main", previousCommit: first, commit: fix,
      treeSha: model.revision(fix).tree, checks: [], codeBuildChecks: [], reconciled: false } } };
    return { w, push, headOnRecord, first, fix, maintain, result };
  }

  it.each([1, 2])("is recorded when another writer's write lands before the update's authority transaction number %i", async (nth) => {
    const { w, push, headOnRecord, fix } = await fixRound();
    // A write of the workflow that moves no revision (the risk judged again, as the sweep's and the owed reviews' writes are); a fix round's task is not the sweep's to write while it runs.
    const race = beforeAuthorityTransaction(w, nth, async () => {
      const before = JSON.stringify((await w.current()).workflow);
      await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["workflow", "risk"], { ...(await w.current()).workflow!.risk!, reasons: ["Judged again."] })] });
      expect(JSON.stringify((await w.current()).workflow)).not.toBe(before);
    });
    try { await push(); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(await headOnRecord()).toBe(fix);
  });

  it.each([1, 2])("is refused, and the record keeps its head, when the same write is a closed task (transaction %i)", async (nth) => {
    const { w, push, headOnRecord, first } = await fixRound();
    const race = beforeAuthorityTransaction(w, nth, async () => { await sweepOnce(w); await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set(["closedAt"], "2026-12-26T07:05:40.000Z")] }); });
    try { await expect(push()).rejects.toMatchObject({ code: "STALE_FENCE" }); } finally { race.restore(); }
    expect(await headOnRecord()).toBe(first);
  });

  describe("the end of a fix's push is recorded on the task as it is", () => {
    it("a revision move between the read and the commit is read again", async () => {
      const { w, push, maintain, result, fix } = await fixRound();
      await push();
      const race = beforeTaskWrite(w, 1, () => moveRevision(w));
      try { await recordMaintained(w.h.deps, await w.current(), maintain, result); } finally { race.restore(); }
      expect(race.fired()).toBe(1);
      expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
      expect((await prOf(w, "app"))!.headSha).toBe(fix);
    });

    it("one refused every time, and a failed push whose stop is refused, stop the task as a failed push does", async () => {
      const { w, push, maintain, result } = await fixRound();
      await push();
      const race = beforeTaskWrite(w, 1, async () => { if (race.fired() <= 4) await moveRevision(w); }, true);
      try { await recordMaintained(w.h.deps, await w.current(), maintain, result); } finally { race.restore(); }
      expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", pullRequestUpdateFailure: { cause: "PUSH_REFUSED" } });
      const failed = await fixRound();
      failed.w.models.get("app")!.branches.set(failed.maintain.maintenance!.headBranch, failed.first);
      const one = beforeTaskWrite(failed.w, 1, () => moveRevision(failed.w));
      try { await recordMaintained(failed.w.h.deps, await failed.w.current(), failed.maintain, { status: "FAILED", error: "RUNTIME_UNAVAILABLE: lost" }); } finally { one.restore(); }
      expect(one.fired()).toBe(1);
      expect((await failed.w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED" });
    });

    it("what the sweep confirmed about another pull request of the task meanwhile, with no revision moved, is not written over", async () => {
      const { w, push, maintain, result, fix } = await fixRound();
      await push();
      const own = await w.current();
      const other = { ...own.workflow!.pullRequests![0]!, repositoryId: "ui", number: 9, state: "UNKNOWN" as const, candidateDigest: own.workflow!.candidate!.digest };
      const listed = (state: "UNKNOWN" | "OPEN") => ({ ...own, workflow: { ...own.workflow!, pullRequests: [...own.workflow!.pullRequests!, { ...other, state }] } });
      await w.h.store.put({ item: toDocument(listed("UNKNOWN")) });
      const race = beforeTaskWrite(w, 1, async () => { await w.h.store.put({ item: toDocument(listed("OPEN")) }); });
      try { await recordMaintained(w.h.deps, await w.current(), maintain, result); } finally { race.restore(); }
      expect(race.fired()).toBe(1);
      expect((await prOf(w, "ui"))!.state).toBe("OPEN");
      expect((await prOf(w, "app"))!.headSha).toBe(fix);
    });

    it.each([1, 2])("a push whose run ended meanwhile records nothing (transaction %i), even when Retry pushes the same fix again", async (nth) => {
      const { w, push, maintain, headOnRecord, first } = await fixRound();
      const race = beforeAuthorityTransaction(w, nth, async () => { await w.h.store.put({ item: toDocument({ ...maintain, status: "INTERRUPTED" } as never) }); });
      try { await expect(push()).rejects.toMatchObject({ code: "STALE_FENCE" }); } finally { race.restore(); }
      expect(await headOnRecord()).toBe(first);
    });

    it("a result delivered again while the next pull request's push runs changes nothing", async () => {
      const { w, push, maintain, result } = await fixRound();
      await push();
      await recordMaintained(w.h.deps, await w.current(), maintain, result);
      const recorded = await w.current();
      await w.h.store.put({ item: toDocument({ ...recorded, workflow: { ...recorded.workflow!, stage: "PULL_REQUEST", state: "RUNNING" } }) });
      const before = JSON.stringify((await w.current()).workflow);
      await recordMaintained(w.h.deps, await w.current(), maintain, result);
      expect(JSON.stringify((await w.current()).workflow)).toBe(before);
    });

    it("a task closed meanwhile is left as it is, and a result delivered twice changes nothing", async () => {
      const closed = await fixRound();
      await closed.push();
      const race = beforeTaskWrite(closed.w, 1, async () => { await closed.w.h.store.update({ key: taskKey(closed.w.task.taskId), ops: [change.set(["closedAt"], "2026-12-26T07:05:40.000Z")] }); });
      try { await recordMaintained(closed.w.h.deps, await closed.w.current(), closed.maintain, closed.result); } finally { race.restore(); }
      expect((await closed.w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "RUNNING" });
      const twice = await fixRound();
      await twice.push();
      const task = await twice.w.current();
      await recordMaintained(twice.w.h.deps, task, twice.maintain, twice.result);
      const before = JSON.stringify((await twice.w.current()).workflow);
      await recordMaintained(twice.w.h.deps, task, twice.maintain, twice.result);
      await recordMaintained(twice.w.h.deps, await twice.w.current(), twice.maintain, twice.result);
      expect(JSON.stringify((await twice.w.current()).workflow)).toBe(before);
    });
  });
});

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
const prOf = async (w: World, repository: string) => (await w.current()).workflow!.pullRequests!.find((entry) => entry.repositoryId === repository);

describe("a publication's result is never lost in silence", () => {
  /** The second repository's pull request opened and recorded; its worker's result is what comes next. */
  async function opened() {
    const w = await world();
    await w.publishFirst();
    const operation = (await w.operationOf("ui"))!;
    const pullRequest = await openPullRequest(w.h.deps, operation, w.callbackOf(operation));
    await w.freeWorkspace(operation);
    return { w, operation, result: w.ended(operation, pullRequest), draft: () => w.models.get("ui")!.changeRequests.find((entry) => entry.id === String(pullRequest.number))! };
  }

  it("a registration refused every time stops the task with Retry, and Retry closes the draft it left before opening another", async () => {
    const { w, operation, result, draft } = await opened();
    const race = beforeTaskWrite(w, 1, async () => { if (race.fired() <= 3) await moveRevision(w); }, true);
    try { await recordPublished(w.h.deps, await w.current(), operation, result); } finally { race.restore(); }
    expect(race.fired()).toBe(4);
    expect(await registered(w)).toEqual(["app"]);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "BLOCKED" });
    expect(await startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision }, { ownerRetry: true })).toBe("STARTED");
    expect(draft().state).toBe("closed");
  });

  it("Retry leaves that recorded draft open when a person commented on it", async () => {
    const { w, operation, result, draft } = await opened();
    const race = beforeTaskWrite(w, 1, async () => { if (race.fired() <= 3) await moveRevision(w); }, true);
    try { await recordPublished(w.h.deps, await w.current(), operation, result); } finally { race.restore(); }
    w.models.get("ui")!.addDiscussionComment(draft().id, "priya", "Please keep this one open.");
    expect(await startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision }, { ownerRetry: true })).toBe("STARTED");
    expect(draft().state).toBe("open");
  });

  it("the stop itself is written on a fresh copy when it loses the race too, for a registration and for a failed run", async () => {
    const lost = await opened();
    const race = beforeTaskWrite(lost.w, 1, async () => { if (race.fired() <= 4) await moveRevision(lost.w); }, true);
    try { await recordPublished(lost.w.h.deps, await lost.w.current(), lost.operation, lost.result); } finally { race.restore(); }
    expect((await lost.w.current()).workflow!.state).toBe("BLOCKED");
    const failed = await opened();
    const one = beforeTaskWrite(failed.w, 1, () => moveRevision(failed.w));
    try { await recordPublished(failed.w.h.deps, await failed.w.current(), failed.operation, { status: "FAILED", error: "RUNTIME_UNAVAILABLE: lost" }); } finally { one.restore(); }
    expect(one.fired()).toBe(1);
    expect((await failed.w.current()).workflow!.state).toBe("BLOCKED");
  });

  it("a task that was closed, or moved on, while its registration was refused is left as it is", async () => {
    for (const [field, value] of [[["closedAt"], "2026-12-26T07:05:40.000Z"], [["workflow", "stage"], "IMPLEMENT"]] as const) {
      const { w, operation, result } = await opened();
      const race = beforeTaskWrite(w, 1, async () => { await moveRevision(w); if (race.fired() === 3) await w.h.store.update({ key: taskKey(w.task.taskId), ops: [change.set([...field], value)] }); }, true);
      try { await recordPublished(w.h.deps, await w.current(), operation, result); } finally { race.restore(); }
      expect(race.fired()).toBe(3);
      expect((await w.current()).workflow!.state).toBe("READY");
      expect(await registered(w)).toEqual(["app"]);
    }
  });

  it("the same result delivered twice, one after the other or both at once, registers once and never stops the task", async () => {
    const w = await world();
    const operation = await w.start();
    const pullRequest = await openPullRequest(w.h.deps, operation, w.callbackOf(operation));
    await w.freeWorkspace(operation);
    const task = await w.current();
    const result = w.ended(operation, pullRequest);
    const race = beforeTaskWrite(w, 1, () => recordPublished(w.h.deps, task, operation, result));
    try { await recordPublished(w.h.deps, task, operation, result); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    await recordPublished(w.h.deps, await w.current(), operation, result);
    expect(await registered(w)).toEqual(["app"]);
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
  });

  it("what the sweep recorded about the first pull request while the second is registered is kept: open, merged by a person, closed by a person", async () => {
    for (const [ending, state] of [[undefined, "OPEN"], ["merged", "MERGED"], ["closed", "CLOSED"]] as const) {
      const { w, operation, result } = await opened();
      const race = beforeTaskWrite(w, 1, async () => {
        const model = w.models.get("app")!; const number = String((await prOf(w, "app"))!.number);
        if (ending === "merged") model.markReady(number);
        if (ending === "merged") model.merge(number, { revision: model.headRevisionOf(model.getChangeRequest(number)), method: "squash" }, "priya"); else if (ending === "closed") model.update(number, { state: "closed" });
        await sweepOnce(w);
        expect((await prOf(w, "app"))!.state).toBe(state);
      });
      try { await recordPublished(w.h.deps, await w.current(), operation, result); } finally { race.restore(); }
      expect(race.fired()).toBe(1);
      expect((await prOf(w, "app"))!.state).toBe(state);
      expect(await registered(w)).toEqual(["app", "ui"]);
    }
  });
});

describe("a run that ended writes nothing more, even when the owner's Retry runs another for the same code", () => {
  it.each([1, 2, 3])("its late callback is refused before authority transaction %i", async (nth) => {
    const w = await world();
    await w.publishFirst();
    const operation = (await w.operationOf("ui"))!;
    const race = beforeAuthorityTransaction(w, nth, async () => {
      await w.h.store.put({ item: toDocument({ ...operation, status: "INTERRUPTED" } as never) });
      await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, w.task.workspaceId))!, status: "READY", activeOperationId: null }) });
      await recordPublished(w.h.deps, await w.current(), operation, { status: "INTERRUPTED" });
      expect(await startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision }, { ownerRetry: true })).toBe("STARTED");
      expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    });
    try { await expect(openPullRequest(w.h.deps, operation, w.callbackOf(operation))).rejects.toMatchObject({ code: "STALE_FENCE" }); } finally { race.restore(); }
    expect(race.fired()).toBe(1);
    expect(await recordsOf(w, "ui")).toBe(0);
  });
});

describe("a draft the host opened for a publication whose result was never recorded is not left behind", () => {
  /** The second repository's pull request is opened on the host, the broker fails before recording it (a lost write), and the worker's run ends failed: the task stops with Retry. */
  async function unrecordedDraft() {
    const w = await world();
    await w.publishFirst();
    const operation = (await w.operationOf("ui"))!;
    const headBranch = operation.publication!.headBranch;
    const model = w.models.get("ui")!;
    const transact = w.h.store.transact.bind(w.h.store);
    const spy = vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
      if (items.some((item) => item.kind === "put" && (item.item as { entityType?: string }).entityType === "PULL_REQUEST")) throw new Error("the write was lost");
      return transact(items);
    });
    try { await expect(openPullRequest(w.h.deps, operation, w.callbackOf(operation))).rejects.toThrow("the write was lost"); } finally { spy.mockRestore(); }
    const draft = () => model.changeRequests.find((entry) => entry.sourceBranch === headBranch)!;
    expect(draft().state).toBe("open");
    expect(await recordsOf(w, "ui")).toBe(0);
    await w.h.store.put({ item: toDocument({ ...operation, status: "FAILED" } as never) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, w.task.workspaceId))!, status: "READY", activeOperationId: null }) });
    await recordPublished(w.h.deps, await w.current(), operation, { status: "FAILED", error: "RUNTIME_UNAVAILABLE: worker callback pull-request failed with HTTP 409" });
    expect((await w.current()).workflow!.state).toBe("BLOCKED");
    const retry = async () => startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision }, { ownerRetry: true });
    return { w, operation, model, draft, retry, headBranch };
  }

  it("the owner's Retry closes it when it is still exactly the checked draft, and opens the new one", async () => {
    const { w, draft, retry, headBranch } = await unrecordedDraft();
    expect(await retry()).toBe("STARTED");
    expect(draft().state).toBe("closed");
    const next = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((entry) => entry.kind === "publish" && entry.publication!.repository === "ui" && entry.status !== "FAILED")!;
    expect(next.publication!.headBranch).not.toBe(headBranch);
  });

  const leftAlone: Record<string, (w: World, model: ReturnType<World["models"]["get"]> & object, headBranch: string, draftId: string) => void> = {
    "a person marked it ready": (_w, model, _branch, id) => { model.markReady(id); },
    "a person reviewed it": (_w, model, _branch, id) => { model.addReview(id, { login: "reviewer", state: "COMMENTED" }); },
    "a person pushed to its branch": (_w, model, branch) => { model.commit(branch, { "src/extra.ts": "export const extra = 1;\n" }); },
    "a person commented on it": (_w, model, _branch, id) => { model.addDiscussionComment(id, "priya", "Please keep this one open."); },
    "a person changed its title": (_w, model, _branch, id) => { model.update(id, { title: "Mine now" }); },
    "a person changed its description": (_w, model, _branch, id) => { model.update(id, { body: "Mine now" }); },
    "a person asked for a review": (_w, model, _branch, id) => { model.changeRequests.find((entry) => entry.id === id)!.requestedReviewers.push("priya"); },
    "a person already closed it": (_w, model, _branch, id) => { model.update(id, { state: "closed" }); },
  };
  for (const [name, apply] of Object.entries(leftAlone)) it(`${name}: Retry leaves it as it is and still opens the new one`, async () => {
    const { w, model, draft, retry, headBranch } = await unrecordedDraft();
    apply(w, model, headBranch, draft().id);
    const before = JSON.stringify({ state: draft().state, draft: draft().draft, head: model.headOf(headBranch) });
    expect(await retry()).toBe("STARTED");
    expect(JSON.stringify({ state: draft().state, draft: draft().draft, head: model.headOf(headBranch) })).toBe(before);
    if (name !== "a person already closed it") expect(draft().state).toBe("open");
  });

  it("a person's own draft opened from Rovara's branch, after Rovara's was closed, is not closed", async () => {
    const { model, draft, retry, headBranch } = await unrecordedDraft();
    model.update(draft().id, { state: "closed" });
    const own = model.reconcile({ sourceBranch: headBranch, targetBranch: "main", title: "My take", body: "By hand", draft: true }, "priya").cr;
    expect(await retry()).toBe("STARTED");
    expect(model.changeRequests.find((entry) => entry.id === own.id)!.state).toBe("open");
  });

  it("a host that cannot answer about it leaves it open; one with no comment list is asked for its feedback", async () => {
    const { w, operation, model, draft } = await unrecordedDraft();
    const host = codeHostForRecord(w.h.deps.codeHosts!, {});
    const withRead = (read: string, value: unknown) => new Proxy(host, { get: (target, key) => key === read ? value : Reflect.get(target, key) as unknown });
    const close = (over: typeof host) => closeUntrackedDraft(w.h.deps, w.task, over, operation);
    for (const read of ["openChangeRequestOf", "changeRequestStatus", "tree", "commitParents", "getChangeRequest", "comments"]) {
      expect(await close(withRead(read, async () => { throw new Error("the host is away"); })), read).toBe("failed");
      expect(draft().state, read).toBe("open");
    }
    // A conversation longer than what is read is a person's; an automation's comment is not.
    expect(await close(withRead("comments", async () => ({ comments: [], nextPage: 2 })))).toBe("left");
    model.setAccount("preview-bot", "read", "bot");
    model.addDiscussionComment(draft().id, "preview-bot", "Preview ready.");
    expect(await close(withRead("comments", undefined))).toBe("left");
    expect(draft().state).toBe("open");
    expect(await close(host)).toBe("closed");
    expect(draft().state).toBe("closed");
  });

  it("closing the task with its pull requests closes it too, under the same conditions", async () => {
    const { w, draft } = await unrecordedDraft();
    const task = await w.current();
    const closed = await closeRovaraPullRequests(w.h.deps, task);
    expect(draft().state).toBe("closed");
    expect(closed.closed).toBeGreaterThanOrEqual(1);
  });

  it("a draft the host could not close when the task closed is counted as failed, so the close is tried again and closes it (and the task close itself is as it was)", async () => {
    const { w, draft } = await unrecordedDraft();
    const task = await w.current();
    const codeHost = (await w.world.host.repository("web", 1, "ui", ORG))!.codeHost;
    const away = vi.spyOn(codeHost, "openChangeRequestOf").mockRejectedValueOnce(new Error("the host is away"));
    const first = await closeTracked(w.h.deps, task);
    expect(away).toHaveBeenCalledTimes(1);
    // The tracked pull request of the other repository is closed; only the draft the host could not be asked about is failed.
    expect(first).toMatchObject({ failed: 1 });
    expect(draft().state).toBe("open");
    expect(await w.h.store.get(closePullRequestsPendingKey(ORG, task.taskId))).toMatchObject({ attempts: 1 });
    // The task is closed by now (the step runs after the close); the next pass of the retry finds the marker, asks again, and the host answers.
    await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set(["closedAt"], new Date(w.clock.ms).toISOString())] });
    const counts = await retryPullRequestCloses(w.h.deps, w.clock.ms + 10 * 60_000);
    expect(counts).toMatchObject({ tried: 1, cleared: 1 });
    expect(draft().state).toBe("closed");
    expect(await w.h.store.get(closePullRequestsPendingKey(ORG, task.taskId))).toBeUndefined();
  });

  it("closing the task leaves it open when a person marked it ready", async () => {
    const { w, model, draft } = await unrecordedDraft();
    model.markReady(draft().id);
    await closeRovaraPullRequests(w.h.deps, await w.current());
    expect(draft().state).toBe("open");
  });
});
