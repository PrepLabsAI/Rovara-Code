// OP-ALLREPOS 1226 (independent review): a REAL publication of two repositories (the worker's callbacks, the registrations, the merge sweep between them), through the verify and the reviews to Ready. Nothing is registered by hand.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCandidateManifest, mergeAskOf, PROOF_RULES_VERSION, type WorkflowSnapshot } from "@agentx/contracts";
import { reviewOwedTestsOfTask, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { openPullRequest, recordPublished, startPublication } from "../../packages/broker/src/core/build-step/publish.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { prepareMerge } from "../../packages/broker/src/core/merge/index.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { createStandingFactsSource } from "../../packages/broker/src/services/rovara-check.js";
import { pressAsOwner } from "../support/merge-world.js";
import { makeDue } from "../support/merge-due.js";
import { answersFine, CHECK_1, FLAT, planOf } from "../support/review-owed-world-1225.js";
import { host, ORG } from "../support/service-host.js";

const AT = "2026-11-09T10:00:00.000Z";
const REPOS = ["app", "ui"] as const;

async function world() {
  const w = await host({ repositories: [...REPOS] });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const models = new Map(w.world.prs.map((pr) => [pr.repositoryId, pr.model] as const));
  const manifest = REPOS.map((repositoryId) => {
    const model = models.get(repositoryId)!;
    const commit = model.commit(`candidate-${repositoryId}`, { "src/status.ts": `export const status = "${repositoryId}";\n`, "test/status.test.ts": `test("GET /status in ${repositoryId}", () => { expect(status).toBe("${repositoryId}"); });\n` });
    return { repositoryId, commitSha: commit, treeSha: model.revision(commit).tree, baseCommitSha: model.headOf("main") };
  });
  const candidate = createCandidateManifest(manifest);
  const planBytes = Buffer.from("# Approved plan\n");
  const planSha = createHash("sha256").update(planBytes).digest("hex");
  const workflow: WorkflowSnapshot = {
    ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [{ id: "plan", type: "plan", version: 1, objectKey: "plan.md", sha256: planSha, producer: "op-plan", createdAt: AT }],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at: AT }],
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [CHECK_1] },
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest, results: [{ checkId: CHECK_1.id, status: "PASS" }] as never }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: manifest.map((entry) => ({ repositoryId: entry.repositoryId, baseCommitSha: entry.baseCommitSha })), pullRequests: [],
  };
  await w.h.store.put({ item: toDocument({ ...task, title: "Add status", ownerKey: "owner", preparedBase: workflow.reviewBase, workflow }) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web" } as WorkspaceRecord;
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  const prompts: string[] = [];
  Object.assign(w.h.deps, {
    codeHosts: w.registry, artifacts: { get: async () => planBytes }, installModel: async () => ({ provider: "test", modelId: "reviewer" }), tierReviewMeter: async () => true,
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return answersFine([...new Set([...prompt.matchAll(/"id":"([0-9.]+)"/gu)].map((match) => match[1]!))], prompts.length, prompt.includes("addedText")); },
    designReview: { proofContext: async () => ({ plan: planOf(FLAT), planOnly: true, checkBaseRuns: { [CHECK_1.id]: "failed" }, testProof: { schemaVersion: 1, candidateDigest: candidate.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: CHECK_1.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }] } }) },
  });
  const current = async () => (await readTask(w.h.deps, task.taskId))!;
  const operationOf = async (repository: string): Promise<OperationRecord | undefined> => (await workspaceOperations(w.h.deps, task.workspaceId)).find((entry) => entry.kind === "publish" && entry.publication?.repository === repository);
  /** The worker's callback and result for one repository, as they run. */
  const publish = async (repository: string): Promise<void> => {
    if ((await operationOf(repository)) === undefined) await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: (await current()).workflow!.revision });
    const operation = (await operationOf(repository))!;
    const { headBranch, repositoryUrl, title, body } = operation.publication!;
    const commit = manifest.find((entry) => entry.repositoryId === repository)!.commitSha;
    models.get(repository)!.branches.set(headBranch, commit);
    const opened = await openPullRequest(w.h.deps, operation, { repository, repositoryUrl, headBranch, baseBranch: "main", title, body, commit });
    await w.h.store.put({ item: toDocument({ ...operation, status: "SUCCEEDED" } as never) });
    await w.h.store.put({ item: toDocument({ ...(await readWorkspace(w.h.deps, task.workspaceId))!, status: "READY", activeOperationId: null }) });
    await recordPublished(w.h.deps, await current(), operation, { status: "SUCCEEDED", outcome: { kind: "published", result: { repository, number: opened.number, url: opened.url, commit, headBranch, baseBranch: "main", checks: [], reconciled: opened.reconciled } } } as never);
  };
  /** One round of the background jobs: the merge sweep, the merge job's verify, the reviews pass. */
  const round = async (): Promise<void> => {
    await w.world.store.put({ item: { pk: "WORKFLOW_MERGE_RECOVERY", sk: `TASK#${task.taskId}`, entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: task.taskId, nextAttemptAt: 0 } });
    await makeDue(w.world.store, ORG, task.taskId);
    w.clock.ms += 5_000;
    await w.tracking.sweep();
    await verifyPublishedChanges(w.h.deps, await current(), undefined, { reviewsOwed: async () => undefined });
    await reviewOwedTestsOfTask(w.h.deps, await current(), {});
  };
  const ask = async (): Promise<string | undefined> => { const facts = await createStandingFactsSource(w.h.deps)({ taskId: task.taskId, orgId: ORG } as never); return facts.proof.kind === "summary" ? mergeAskOf(facts.proof.summary).state : facts.proof.kind; };
  const row = async () => w.h.store.get(verifiedFilesKey((await workspaceKeys(w.h.deps, task.workspaceId)).workspaceKey, candidate.digest));
  /** The owner's press of Merge, once both pull requests are out of draft, their checks passed and they are approved, and the sweep has read that. */
  const merge = async (): Promise<string> => {
    for (const entry of (await current()).workflow!.pullRequests!) {
      const model = models.get(entry.repositoryId)!;
      if (model.getChangeRequest(String(entry.number)).draft) model.markReady(String(entry.number));
      model.setChecks(entry.headSha!, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "11" }]);
      model.addReview(String(entry.number), { login: "priya", state: "APPROVED" });
    }
    for (let index = 0; index < 3; index += 1) await round();
    return (await pressAsOwner(w.world.deps, await prepareMerge(w.world.deps, { taskId: task.taskId, requestId: w.world.requestId() }))).status;
  };
  const states = (): string[] => REPOS.map((repository) => { const requests = models.get(repository)!.changeRequests; return requests.at(-1)!.state; });
  return { publish, round, ask, row, prompts, current, merge, states };
}

describe("a real publication of a change in two repositories", () => {
  it("nothing is kept, asked or Proven after the first; after the second, one review of both, then Proven", async () => {
    const w = await world();
    await w.publish("app");
    for (let index = 0; index < 3; index += 1) await w.round();
    expect((await w.current()).workflow!.pullRequests!.map((entry) => entry.repositoryId)).toEqual(["app"]);
    expect(await w.row()).toBeUndefined();
    expect(w.prompts).toEqual([]);
    expect(await w.ask()).toBe("checking");
    await w.publish("ui");
    for (let index = 0; index < 5; index += 1) await w.round();
    const { workflow } = await w.current();
    expect(workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(await w.row()).toMatchObject({ complete: true, repositories: [...REPOS] });
    const reviews = w.prompts.filter((prompt) => !prompt.includes("addedText"));
    expect(reviews).toHaveLength(1);
    for (const repository of REPOS) expect(reviews[0]).toContain(`GET /status in ${repository}`);
    expect(await w.ask()).toBe("proven");
    expect(await w.merge()).toBe("MERGED");
    expect(w.states()).toEqual(["merged", "merged"]);
  });
});
