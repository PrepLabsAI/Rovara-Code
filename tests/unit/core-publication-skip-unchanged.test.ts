import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCandidateManifest, type WorkflowSnapshot } from "@agentx/contracts";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { host, ORG } from "../support/service-host.js";

const at = "2026-11-09T10:00:00.000Z";

/**
 * A project of `count` repositories whose task changed the first `changed` of them: the others are exactly the commit the task started from, as the worker reports a repository
 * it left alone. The task is ready to publish.
 */
async function world(count: number, changed: number) {
  const names = Array.from({ length: count }, (_, index) => `repo${String(index)}`);
  const w = await host({ repositories: names });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const repos = names.map((name, index) => {
    const model = w.world.prs[index]!.model;
    const base = model.headOf("main");
    // Each repository's new pull request gets its own number (the fake host numbers them from the count it holds), as repositories of one project rarely agree on it.
    for (let extra = 0; extra < index; extra += 1) model.changeRequests.push({ ...model.changeRequests[0]!, id: String(model.changeRequests.length + 1), state: "closed" });
    const commit = index < changed ? model.commit("candidate", { "src/a.ts": `export const a = ${String(index + 2)};\n` }) : base;
    return { name, model, base, commit, tree: model.revision(commit).tree };
  });
  const candidate = createCandidateManifest(repos.map((repo) => ({ repositoryId: repo.name, commitSha: repo.commit, treeSha: repo.tree, baseCommitSha: repo.base })));
  const planBytes = Buffer.from("# Approved plan\n");
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const artifact: WorkflowSnapshot["artifacts"][number] = { id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: at };
  const workflow: WorkflowSnapshot = { ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [artifact],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at }],
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: repos.map((repo) => ({ repositoryId: repo.name, baseCommitSha: repo.base })), pullRequests: [],
  };
  const readyTask = { ...task, title: "Add retry", ownerKey: "owner", preparedBase: repos.map((repo) => ({ repositoryId: repo.name, baseCommitSha: repo.base })), workflow };
  await w.h.store.put({ item: toDocument(readyTask) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web", workspaceCreatedAt: at, createdAt: at, updatedAt: at };
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  w.h.deps.codeHosts = w.registry;
  w.h.deps.artifacts = { get: async () => planBytes };
  const publications = async () => (await workspaceOperations(w.h.deps, task.workspaceId)).filter((operation) => operation.kind === "publish");
  /** Runs one publication through the worker's callback to the broker's record of it, as the worker would after pushing `repo.commit`. */
  const publishNext = async () => {
    const pending = async () => (await publications()).find((entry) => !done.has(entry.id));
    // A recorded pull request dispatches the next publication by itself (when one is due); the first is started here.
    if (await pending() === undefined) {
      const current = (await readTask(w.h.deps, task.taskId))!;
      const started = await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: current.workflow!.revision });
      if (started !== "STARTED") return { repository: undefined };
    }
    const operation = await pending();
    if (operation === undefined) return { repository: undefined };
    done.add(operation.id);
    const repo = repos.find((entry) => entry.name === operation.publication!.repository)!;
    repo.model.branches.set(operation.publication!.headBranch, repo.commit);
    const opened = await openPullRequest(w.h.deps, operation, { repository: repo.name, repositoryUrl: `https://github.com/acme/${repo.name}`, headBranch: operation.publication!.headBranch, baseBranch: "main", title: operation.publication!.title, body: operation.publication!.body, commit: repo.commit });
    // The operation ends and frees the workspace before its result is recorded.
    await w.h.store.put({ item: toDocument({ ...operation, status: "SUCCEEDED" }) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, task.workspaceId))!, status: "READY", activeOperationId: null }) });
    const fresh = (await readTask(w.h.deps, task.taskId))!;
    await recordPublished(w.h.deps, fresh, operation, { status: "SUCCEEDED", outcome: { kind: "published", result: { repository: repo.name, number: opened.number, url: opened.url, commit: repo.commit, headBranch: operation.publication!.headBranch, baseBranch: "main", checks: [], reconciled: opened.reconciled } } });
    return { repository: repo.name };
  };
  const done = new Set<string>();
  return { ...w, task: readyTask, repos, publications, publishNext, current: async () => (await readTask(w.h.deps, task.taskId))! };
}

describe("a repository the task left as it was gets no pull request", () => {
  it.each([2, 4])("opens one pull request and completes the publication when 1 of %i repositories changed", async (count) => {
    const w = await world(count, 1);
    expect((await w.publishNext()).repository).toBe("repo0");
    const task = await w.current();
    expect(task.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(task.workflow!.blockReason).toBeUndefined();
    expect(task.workflow!.pullRequests!.map((pullRequest) => pullRequest.repositoryId)).toEqual(["repo0"]);
    // Nothing else is dispatched: one publication in all, and none of them failed.
    expect(await w.publications()).toHaveLength(1);
  });

  it("opens a pull request for each of two changed repositories (of four), and no other", async () => {
    const w = await world(4, 2);
    expect((await w.publishNext()).repository).toBe("repo0");
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    expect((await w.publishNext()).repository).toBe("repo1");
    const task = await w.current();
    expect(task.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(task.workflow!.pullRequests!.map((pullRequest) => pullRequest.repositoryId)).toEqual(["repo0", "repo1"]);
  });

  it("with no repository changed, still publishes the first repository as before", async () => {
    const w = await world(2, 0);
    expect((await w.publishNext()).repository).toBe("repo0");
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
  });
});
