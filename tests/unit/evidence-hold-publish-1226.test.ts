// OP-EVIDENCE-HOLD 1226: the first text of a pull request (written at publication, before the verify) is never written from a proof whose input could not be read.
// Harness: the first repository of publication-old-run-repeat-1226.test.ts, with a structured plan approved for the code.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalPlanJson, createCandidateManifest, type PlanDocument, type WorkflowSnapshot } from "@agentx/contracts";
import { startPublication } from "../../packages/broker/src/core/build-step/publish.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { host, ORG } from "../support/service-host.js";

const at = "2026-12-26T07:00:00.000Z";
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Status", why: [{ text: "Clients need the route.", author: "Priya N." }],
  claims: [{ id: "1", text: "GET /status answers 200" }], notChanging: ["Nothing else changes."], risks: ["The route could be wrong."], decisions: [],
  // A page check: the browser run's reason (`notRunOf`) is an input this plan gives a use.
  pageChecks: [{ id: "pc1", route: "/status", proves: ["1"], expect: [{ kind: "visible", by: { text: "service name" } }] }],
  checks: { proposed: [{ id: "proposed-1", label: "The route test passes", command: { cwd: "repo/app", executable: "npm", args: ["run", "lint"], timeoutSeconds: 30 } }], proves: { "proposed-1": ["1"] } },
};

/** A one-repository task ready to publish, nothing opened yet, the plan approved (structured) for the code. */
async function world() {
  const w = await host({ repositories: ["app"] });
  const task = (await readTask(w.h.deps, w.state.facts.taskId))!;
  const model = w.world.prs.find((pr) => pr.repositoryId === "app")!.model;
  const base = model.headOf("main");
  const commit = model.commit("candidate-app", { "src/a.ts": "export const a = 1;\n" });
  const manifest = [{ repositoryId: "app", commitSha: commit, treeSha: model.revision(commit).tree, baseCommitSha: base }];
  const candidate = createCandidateManifest(manifest);
  const planText = canonicalPlanJson(PLAN);
  const planSha = createHash("sha256").update(planText, "utf8").digest("hex");
  const artifact = { id: "plan", type: "plan", version: 1, objectKey: "plan.json", sha256: planSha, producer: "op-plan", createdAt: at, format: "structured" } as unknown as WorkflowSnapshot["artifacts"][number];
  const workflow: WorkflowSnapshot = { ...task.workflow!, stage: "PULL_REQUEST", state: "READY", candidate, artifacts: [artifact],
    decisions: [{ requestId: "11111111-1111-4111-8111-111111111111", workflowRevision: 2, decision: "APPROVE", actorId: task.developerId, actorRole: "TASK_OWNER", reason: "Approved", artifactDigest: planSha, at }],
    verification: { ...task.workflow!.verification!, candidateDigest: candidate.digest, results: [{ checkId: "proposed-1", status: "PASS" }] }, reviews: task.workflow!.reviews!.map((review) => ({ ...review, candidateDigest: candidate.digest })),
    reviewBase: manifest.map((entry) => ({ repositoryId: entry.repositoryId, baseCommitSha: entry.baseCommitSha })), pullRequests: [],
  };
  await w.h.store.put({ item: toDocument({ ...task, title: "Add status", ownerKey: "owner", preparedBase: workflow.reviewBase, workflow }) });
  const workspace: WorkspaceRecord = { ...workspaceKey(ORG, task.workspaceId), sk: "META", entityType: "WORKSPACE", companyId: ORG, orgId: ORG, id: task.workspaceId, ownerKey: "owner", projectName: "web", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1, workspaceProject: "web" } as WorkspaceRecord;
  await w.h.store.put({ item: toDocument(workspace) });
  await w.h.store.put({ item: { pk: workspace.pk, sk: "DEVELOPER_TASK", taskId: task.taskId } });
  w.h.deps.codeHosts = w.registry;
  w.h.deps.artifacts = { get: async () => Buffer.from(planText) };
  /** The text the publication wrote for the first pull request. */
  const firstText = async (): Promise<string> => {
    expect(await startPublication(w.h.deps, { taskId: task.taskId, workflowRevision: (await readTask(w.h.deps, task.taskId))!.workflow!.revision })).toBe("STARTED");
    return (await workspaceOperations(w.h.deps, task.workspaceId)).find((entry) => entry.kind === "publish")!.publication!.body ?? "";
  };
  return { w, firstText };
}

describe("the first text of a pull request", () => {
  // Kills: `publish.ts` reading the inputs of the proof unwatched: the table was written from a proof that lost what it could not read.
  it("holds no proof table when an input of the proof could not be read, and has one when it reads (or is simply absent)", async () => {
    const ok = await world();
    ok.w.h.deps.browserEvidence = { linesOf: async () => [], notRunOf: async () => undefined } as never;
    expect(await ok.firstText()).toContain("Requirements and proof");
    const bad = await world();
    bad.w.h.deps.browserEvidence = { linesOf: async () => [], notRunOf: async () => { throw new Error("down"); } } as never;
    expect(await bad.firstText()).not.toContain("Requirements and proof");
  });
});
