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
async function world(count: number, changed: number, content?: string) {
  const names = Array.from({ length: count }, (_, index) => `repo${String(index)}`);
  const w = await host({ repositories: names });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const repos = names.map((name, index) => {
    const model = w.world.prs[index]!.model;
    const base = model.headOf("main");
    const commit = index < changed ? model.commit("candidate", { "src/a.ts": content ?? `export const a = ${String(index + 2)};\n` }) : base;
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
  const publishNext = async (between?: (opened: { number: number }) => Promise<void>) => {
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
    await between?.(opened);
    // The operation ends and frees the workspace before its result is recorded.
    await w.h.store.put({ item: toDocument({ ...operation, status: "SUCCEEDED" }) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, task.workspaceId))!, status: "READY", activeOperationId: null }) });
    const fresh = (await readTask(w.h.deps, task.taskId))!;
    await recordPublished(w.h.deps, fresh, operation, { status: "SUCCEEDED", outcome: { kind: "published", result: { repository: repo.name, number: opened.number, url: opened.url, commit: repo.commit, headBranch: operation.publication!.headBranch, baseBranch: "main", checks: [], reconciled: opened.reconciled } } });
    return { repository: repo.name };
  };
  const done = new Set<string>();
  /** Puts the task back at the publication step with a new candidate, as a fix round leaves it: `again` repositories have new code. */
  const fixRound = async (again: ReadonlyArray<string>) => {
    const current = (await readTask(w.h.deps, task.taskId))!;
    for (const repo of repos) if (again.includes(repo.name)) { repo.commit = repo.model.commit(`fix-${repo.name}`, { "src/a.ts": "export const a = 99;\n" }); repo.tree = repo.model.revision(repo.commit).tree; }
    const next = createCandidateManifest(repos.map((repo) => ({ repositoryId: repo.name, commitSha: repo.commit, treeSha: repo.tree, baseCommitSha: repo.base })));
    const fixed: WorkflowSnapshot = { ...current.workflow!, revision: current.workflow!.revision + 1, stage: "PULL_REQUEST", state: "READY", candidate: next,
      verification: { ...current.workflow!.verification!, candidateDigest: next.digest }, reviews: current.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: next.digest })) };
    await w.h.store.put({ item: toDocument({ ...current, workflow: fixed }) });
  };
  return { ...w, task: readyTask, repos, publications, publishNext, fixRound, current: async () => (await readTask(w.h.deps, task.taskId))! };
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
    // Both repositories' new pull requests are #2 (a number is only unique inside a repository): both register.
    expect(task.workflow!.pullRequests!.map((pullRequest) => pullRequest.number)).toEqual([2, 2]);
  });

  it("with no repository changed, still publishes the first repository as before", async () => {
    const w = await world(2, 0);
    expect((await w.publishNext()).repository).toBe("repo0");
    expect((await w.current()).workflow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
  });

  it("a repository first changed in a fix round gets its pull request without blocking, and the task does not jump to waiting for the merge", async () => {
    const w = await world(2, 1);
    expect((await w.publishNext()).repository).toBe("repo0");
    expect((await w.current()).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    // The fix round changes repo0 again and repo1 for the first time.
    w.repos[1]!.commit = w.repos[1]!.base;
    await w.fixRound(["repo0", "repo1"]);
    expect((await w.publishNext()).repository).toBe("repo1");
    const task = await w.current();
    expect(task.workflow!.blockReason).toBeUndefined();
    // The pull request of repo0 still holds the earlier code, so its update is pushed (the task is mid-publication, RUNNING) before the wait for the merge.
    expect(task.workflow).toMatchObject({ stage: "PULL_REQUEST", state: "RUNNING" });
    expect((await workspaceOperations(w.h.deps, task.workspaceId)).filter((operation) => operation.kind === "maintain")).toHaveLength(1);
    expect(task.workflow!.pullRequests!.map((pullRequest) => pullRequest.repositoryId)).toEqual(["repo0", "repo1"]);
  });

  it("records the new repository's pull request after the first repository's was merged, and waits for its merge", async () => {
    const w = await world(2, 1);
    expect((await w.publishNext()).repository).toBe("repo0");
    await w.fixRound(["repo0", "repo1"]);
    // A person merged repo0's pull request (which holds the earlier code) before repo1's is opened.
    const before = await w.current();
    await w.h.store.put({ item: toDocument({ ...before, workflow: { ...before.workflow!, pullRequests: before.workflow!.pullRequests!.map((pullRequest) => ({ ...pullRequest, state: "MERGED" as const })) } }) });
    expect((await w.publishNext()).repository).toBe("repo1");
    const task = await w.current();
    expect(task.workflow!.blockReason).toBeUndefined();
    expect(task.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(task.workflow!.pullRequests!.map((pullRequest) => [pullRequest.repositoryId, pullRequest.state])).toEqual([["repo0", "MERGED"], ["repo1", "UNKNOWN"]]);
  });
});

describe("the risk is judged when the last pull request is registered", () => {
  const bodyOf = async (w: Awaited<ReturnType<typeof world>>, name: string, number: number): Promise<string> => {
    const url = `https://github.com/acme/${name}`;
    const codeHost = (w.registry as unknown as { get(kind: string, name: string): unknown }).get("code-host", "github") as { getChangeRequest(ref: unknown, scope: unknown): Promise<{ body: string }> };
    return (await codeHost.getChangeRequest({ repository: { url }, id: String(number), url: `${url}/pull/${String(number)}` }, { orgId: ORG })).body;
  };

  it("does not leave 'Risk not judged yet' on the pull request until the next sweep", async () => {
    const w = await world(1, 1);
    expect((await w.publishNext()).repository).toBe("repo0");
    const task = await w.current();
    const body = await bodyOf(w, "repo0", task.workflow!.pullRequests![0]!.number);
    expect(body).not.toContain("Risk not judged yet");
    expect(body).not.toContain("changed files have not been read yet");
    expect(task.workflow!.risk?.level).toBe("low");
  });

  it("writes the first description with the tier just read from the diff, not the forecast the snapshot still holds (G1204-100)", async () => {
    // The tier the diff gives carries `ai_code_touched`; the snapshot the pass started from holds only the forecast. The body is made from the tier the pass recorded, as the task page reads it.
    const w = await world(1, 1, 'import Anthropic from "@anthropic-ai/sdk";\nexport const client = new Anthropic();\n');
    expect((await w.publishNext()).repository).toBe("repo0");
    const task = await w.current();
    expect(task.workflow!.flow?.tier?.source).toBe("diff");
    expect(task.workflow!.flow?.tier?.reasons.map((reason) => reason.code)).toContain("ai_code_touched");
    expect(await bodyOf(w, "repo0", task.workflow!.pullRequests![0]!.number)).toContain("touches AI code");
  });

  it("never judges on a file list the host has not filled in yet (an empty list is asked again, not trusted)", async () => {
    const w = await world(1, 0);
    expect((await w.publishNext()).repository).toBe("repo0");
    const task = await w.current();
    expect(task.workflow!.risk?.level).toBe("high");
    expect(await bodyOf(w, "repo0", task.workflow!.pullRequests![0]!.number)).toContain("Risk not judged yet");
  });

  it("waits for the last repository: the first of two pull requests is not judged on a list that is not whole", async () => {
    const w = await world(2, 2);
    expect((await w.publishNext()).repository).toBe("repo0");
    expect((await w.current()).workflow!.risk?.level).toBe("high");
    expect((await w.publishNext()).repository).toBe("repo1");
    expect((await w.current()).workflow!.risk?.level).toBe("low");
  });

  it("leaves a description a person edited before the pull request was registered as they left it", async () => {
    const w = await world(1, 1);
    const edited = "A person's own words, written before Rovara judged the risk.";
    expect((await w.publishNext(async (opened) => {
      const codeHost = (w.registry as unknown as { get(kind: string, name: string): unknown }).get("code-host", "github") as { updateChangeRequest(ref: unknown, patch: { body: string }, scope: unknown): Promise<unknown> };
      const url = "https://github.com/acme/repo0";
      await codeHost.updateChangeRequest({ repository: { url }, id: String(opened.number), url: `${url}/pull/${String(opened.number)}` }, { body: edited }, { orgId: ORG });
    })).repository).toBe("repo0");
    const task = await w.current();
    expect(task.workflow!.risk?.level).toBe("low");
    expect(await bodyOf(w, "repo0", task.workflow!.pullRequests![0]!.number)).toBe(edited);
  });
});
