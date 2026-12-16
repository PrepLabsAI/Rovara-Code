// E2E-C alarm 2 (W9), part b1: the diff a pull request changes was kept only by the first publication (`recordPublished` -> `recordPublishedDiff`), never when a follow-up push updated the pull request, so every follow-up
// head had no PUBLISHED_DIFF and its owed test review had no test text in a short pass. The follow-up push (a fix round's `append`) now keeps the host's diff at the head it recorded, for the follow-up code.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCandidateManifest, type WorkflowSnapshot } from "@agentx/contracts";
import { startPublication, openPullRequest, recordPublished } from "../../packages/broker/src/core/build-step/publish.js";
import { recordMaintained, updatePullRequest } from "../../packages/broker/src/core/build-step/maintain.js";
import { publishedDiffKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { host, ORG } from "../support/service-host.js";

const at = "2026-12-16T20:00:00.000Z";

/** A one-repository task published once (its pull request open, its first diff kept). */
async function world() {
  const w = await host({ repositories: ["repo0"] });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const model = w.world.prs[0]!.model;
  const base = model.headOf("main");
  const first = model.commit("candidate", { "src/a.ts": "export const a = 2;\n" });
  const candidate = createCandidateManifest([{ repositoryId: "repo0", commitSha: first, treeSha: model.revision(first).tree, baseCommitSha: base }]);
  const planBytes = Buffer.from("# Approved plan\n");
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const artifact: WorkflowSnapshot["artifacts"][number] = { id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: at };
  const workflow: WorkflowSnapshot = { ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [artifact],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at }],
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: [{ repositoryId: "repo0", baseCommitSha: base }], pullRequests: [],
  };
  await w.h.store.put({ item: toDocument({ ...task, title: "Add status", ownerKey: "owner", preparedBase: [{ repositoryId: "repo0", baseCommitSha: base }], workflow }) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web", workspaceCreatedAt: at, createdAt: at, updatedAt: at };
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  w.h.deps.codeHosts = w.registry;
  w.h.deps.artifacts = { get: async () => planBytes };
  const current = async () => (await readTask(w.h.deps, task.taskId))!;
  const freeWorkspace = async (operation: { id: string } & Record<string, unknown>) => {
    await w.h.store.put({ item: toDocument({ ...operation, status: "SUCCEEDED" } as never) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, task.workspaceId))!, status: "READY", activeOperationId: null }) });
  };
  // The first publication.
  expect(await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: (await current()).workflow!.revision })).toBe("STARTED");
  const publish = (await workspaceOperations(w.h.deps, task.workspaceId)).find((entry) => entry.kind === "publish")!;
  const headBranch = publish.publication!.headBranch;
  model.branches.set(headBranch, first);
  const opened = await openPullRequest(w.h.deps, publish, { repository: "repo0", repositoryUrl: "https://github.com/acme/repo0", headBranch, baseBranch: "main", title: publish.publication!.title, body: publish.publication!.body, commit: first });
  await freeWorkspace(publish as never);
  await recordPublished(w.h.deps, await current(), publish, { status: "SUCCEEDED", outcome: { kind: "published", result: { repository: "repo0", number: opened.number, url: opened.url, commit: first, headBranch, baseBranch: "main", checks: [], reconciled: opened.reconciled } } });
  return { ...w, task, model, first, headBranch, opened, current, freeWorkspace };
}

describe("W9 b1: a follow-up push keeps its diff, as the first publication does", () => {
  it("the fix round's push records a PUBLISHED_DIFF for the follow-up code at the new head", async () => {
    const w = await world();
    const location = (await workspaceKeys(w.h.deps, w.task.workspaceId)).workspaceKey;
    const firstDigest = (await w.current()).workflow!.candidate!.digest;
    expect((await w.h.store.get(publishedDiffKey(location, firstDigest, "repo0")))?.["headSha"]).toBe(w.first);
    // A fix round: new code on top of the pull request's head, and the task back at the publication step for it.
    w.model.branches.set("fix-repo0", w.first);
    const fix = w.model.commit("fix-repo0", { "src/a.ts": "export const a = 99;\n", "test/a.test.ts": "test('a', () => {});\n" });
    const fixTree = w.model.revision(fix).tree;
    const before = await w.current();
    const followUp = createCandidateManifest([{ repositoryId: "repo0", commitSha: fix, treeSha: fixTree, baseCommitSha: before.workflow!.candidate!.repositories[0]!.baseCommitSha }]);
    await w.h.store.put({ item: toDocument({ ...before, workflow: { ...before.workflow!, revision: before.workflow!.revision + 1, stage: "PULL_REQUEST", state: "READY", candidate: followUp,
      verification: { ...before.workflow!.verification!, candidateDigest: followUp.digest }, reviews: before.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: followUp.digest })) } }) });
    expect(await startPublication(w.h.deps, { taskId: w.task.taskId, workflowRevision: (await w.current()).workflow!.revision })).toBe("STARTED");
    const maintain = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((entry) => entry.kind === "maintain")!;
    expect(maintain.maintenance).toMatchObject({ action: "append", expectedHeadCommit: w.first });
    // The worker pushes the fix and calls back; the operation ends and the broker records it.
    w.model.branches.set(w.headBranch, fix);
    await updatePullRequest(w.h.deps, maintain, { repository: "repo0", pullRequestNumber: w.opened.number, action: "append", headBranch: w.headBranch, baseBranch: maintain.maintenance!.baseBranch, previousCommit: w.first, commit: fix });
    await w.freeWorkspace(maintain as never);
    await recordMaintained(w.h.deps, await w.current(), maintain, { status: "SUCCEEDED", outcome: { kind: "published", result: { action: "append", repository: "repo0", number: w.opened.number, url: w.opened.url, state: "open", headBranch: w.headBranch, baseBranch: maintain.maintenance!.baseBranch, previousCommit: w.first, commit: fix, treeSha: fixTree, checks: [], codeBuildChecks: [], reconciled: false } } } as never);
    const after = await w.current();
    expect(after.workflow!.pullRequests![0]).toMatchObject({ headSha: fix, candidateDigest: followUp.digest });
    const kept = await w.h.store.get(publishedDiffKey(location, followUp.digest, "repo0"));
    expect(kept).toMatchObject({ entityType: "PUBLISHED_DIFF", candidateDigest: followUp.digest, headSha: fix, number: w.opened.number });
    expect((kept!["files"] as Array<{ path: string }>).map((file) => file.path).sort()).toEqual(["src/a.ts", "test/a.test.ts"]);
  });
});
