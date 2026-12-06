// No silent weak gate (owner decision 2026-12-06): a model that is not rated "full" for a checking job (plan check, code review, security review) cannot block in it. Its findings are notes, the task and the pull request
// say so, and the task records the model and the rating used. A "full" model blocks as it always did. Until an owner can accept a weaker gatekeeper, an unrated model is notes only.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  WorkflowReviewReportSchema, WorkflowSnapshotSchema, blockingFindings, createCandidateManifest, createWorkflowSnapshot, findingBlocks, gateRatingFor, reviewCleared, reviewFindingBlocks, reviewGateFor,
  gatedPlanCheck, reviewGateLine, reviewGateOf, reviewNoteFindings, submitWorkflowReview, type WorkflowSnapshot,
} from "@agentx/contracts";
import { recordReviewed } from "../../packages/broker/src/core/build-step/results.js";
import { startReview } from "../../packages/broker/src/core/build-step/start.js";
import { checksViewOf } from "../../packages/broker/src/core/task-view/checks.js";
import { reviewGateLines, reviewModelLines } from "../../packages/broker/src/core/proof/review-model-lines.js";
import { critiqueLines } from "../../packages/broker/src/rovara-code/critique-lines.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";

const NOW = "2026-12-06T10:00:00.000Z";
const taskId = "5a1f2c3b-4a59-4687-8695-a4b3c2d1e0f1";
const workspaceId = "0f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);

const GLM = { provider: "amazon-bedrock", modelId: "zai.glm-4.7" };
const OPUS = { provider: "anthropic", modelId: "claude-opus-5-5" };
const UNKNOWN = { provider: "someone", modelId: "brand-new-model-1" };
const FINDING = { text: "The new route returns the secret", origin: "INTRODUCED", severity: "HIGH", file: "src/route.ts", line: 4 };
const GLM_SECURITY_LINE = "Security review by GLM 4.7 (not yet rated for security review): findings shown as notes, not blocking.";

describe("the ratings are data read by one function", () => {
  it("a rated full model is full in every gating job, whichever route reaches it; a model not in the list is unrated; a listed weak one is notes only", () => {
    for (const job of ["plan_check", "code_review", "security_review"] as const) {
      expect(gateRatingFor(OPUS, job)).toBe("full");
      expect(gateRatingFor({ provider: "amazon-bedrock", modelId: "us.anthropic.claude-opus-5-5-20260101-v1:0" }, job)).toBe("full");
      expect(gateRatingFor(GLM, job)).toBe("notes only");
      expect(gateRatingFor(UNKNOWN, job)).toBe("unrated");
    }
    // A model rated for planning and code but not for security.
    expect(gateRatingFor({ provider: "anthropic", modelId: "claude-sonnet-4-6" }, "code_review")).toBe("full");
    expect(gateRatingFor({ provider: "anthropic", modelId: "claude-sonnet-4-6" }, "security_review")).toBe("notes only");
    // A name that is a built-in object member is not a rating.
    expect(gateRatingFor({ provider: "x", modelId: "constructor" }, "code_review")).toBe("unrated");
  });

  it("only a model that is not full gets a gate to record, and only a review that gave an answer is marked", () => {
    expect(reviewGateFor(OPUS, "security_review")).toBeUndefined();
    expect(reviewGateFor(GLM, "security_review")).toEqual({ job: "security_review", rating: "notes only" });
    expect(reviewGateFor(UNKNOWN, "code_review")).toEqual({ job: "code_review", rating: "unrated" });
    const report = (over: Record<string, unknown>) => ({ role: "SECURITY", provider: GLM.provider, version: GLM.modelId, status: "FINDINGS", ...over });
    expect(reviewGateOf(report({}))).toEqual({ gate: { job: "security_review", rating: "notes only" } });
    expect(reviewGateOf(report({ role: "CRITIC", provider: UNKNOWN.provider, version: UNKNOWN.modelId, status: "PASS" }))).toEqual({ gate: { job: "code_review", rating: "unrated" } });
    expect(reviewGateOf(report({ status: "UNKNOWN" }))).toEqual({});
    expect(reviewGateOf(report({ provider: OPUS.provider, version: OPUS.modelId }))).toEqual({});
    expect(reviewGateOf({})).toEqual({});
  });

  it("the sentence says the model, the job and that the findings are notes, not blocking", () => {
    expect(reviewGateLine({ job: "security_review", rating: "notes only" }, GLM)).toBe(GLM_SECURITY_LINE);
    expect(reviewGateLine({ job: "code_review", rating: "unrated" }, UNKNOWN)).toBe("Code review by Brand New Model 1 (not yet rated for code review): findings shown as notes, not blocking.");
    expect(reviewGateLine({ job: "plan_check", rating: "unrated" }, UNKNOWN)).toBe("Plan check by Brand New Model 1 (not yet rated for plan check): points shown as notes, not blocking.");
  });
});

const report = (role: "CRITIC" | "SECURITY", model: { provider: string; modelId: string }, over: Record<string, unknown> = {}) => WorkflowReviewReportSchema.parse({
  operationId: randomUUID(), candidateDigest: code.digest, role, provider: model.provider, version: model.modelId, status: "FINDINGS", findings: [FINDING], readOnly: true, recordedAt: NOW, ...over,
});

describe("an unrated checker cannot block; a full checker can", () => {
  it("a gated review blocks nothing, even a HIGH security finding that is never a note otherwise; the same review without the gate blocks", () => {
    const full = report("SECURITY", OPUS);
    const gated = report("SECURITY", GLM, { gate: { job: "security_review", rating: "notes only" } });
    expect(blockingFindings(full)).toHaveLength(1);
    expect(reviewCleared(full, undefined)).toBe(false);
    expect(blockingFindings(gated)).toEqual([]);
    expect(reviewCleared(gated, undefined)).toBe(true);
    // findingBlocks itself is unchanged: a security finding still blocks by its own rule; the gate is a property of the review.
    expect(findingBlocks(FINDING, "SECURITY")).toBe(true);
    expect(reviewFindingBlocks(FINDING, gated)).toBe(false);
    expect(reviewFindingBlocks(FINDING, full)).toBe(true);
  });

  it("a gated review's findings are listed as notes; a full review's are not", () => {
    const gated = report("SECURITY", GLM, { gate: { job: "security_review", rating: "unrated" } });
    expect(reviewNoteFindings(gated).map((finding) => finding.text)).toEqual([FINDING.text]);
    expect(reviewNoteFindings(report("SECURITY", OPUS))).toEqual([]);
    const nit = { text: "Rename x", origin: "INTRODUCED", severity: "LOW", blocking: false };
    expect(reviewNoteFindings(report("CRITIC", OPUS, { findings: [nit, { ...FINDING, text: "A bug" }] })).map((finding) => finding.text)).toEqual(["Rename x"]);
  });

  it("the workflow moves on past a gated security review and stops at a full one", () => {
    const reviewing = (): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING", candidate: code,
      verification: { candidateDigest: code.digest, producer: "broker", environmentId: "test", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
    });
    const pass = report("CRITIC", OPUS, { status: "PASS", findings: [] });
    const withGated = submitWorkflowReview(submitWorkflowReview(reviewing(), pass, NOW), report("SECURITY", GLM, { gate: { job: "security_review", rating: "notes only" } }), NOW);
    expect(withGated).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    const withFull = submitWorkflowReview(submitWorkflowReview(reviewing(), pass, NOW), report("SECURITY", OPUS), NOW);
    expect(withFull).toMatchObject({ stage: "REVIEW", state: "BLOCKED" });
  });
});

async function seeded(): Promise<Harness> {
  const h = createHarness({ companyId: COMPANY, audit: "recording" });
  await h.registerProject();
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING", candidate: code,
    checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
  });
  await h.store.put({ item: {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "local-owner", provider: "local-owner", developerName: "Local owner", client: "test", project: "payments", title: "Fix the route",
    workspaceId, ownerKey: "local-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "local-owner" })), shared: false, createdAt: NOW, updatedAt: NOW, workflow: plain(workflow),
  } });
  await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "local-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1,
    workspaceProject: "payments", workspaceCreatedAt: NOW, createdAt: NOW, updatedAt: NOW } });
  return h;
}

async function ends(h: Harness, reviews: Array<Record<string, unknown>>): Promise<WorkflowSnapshot> {
  const row = { taskId, workflowRevision: (await readTask(h.deps, taskId))!.workflow!.revision };
  expect(await startReview(h.deps, row)).toBe("STARTED");
  const operation: OperationRecord = (await workspaceOperations(h.deps, workspaceId)).find((entry) => entry.workflowMode === "REVIEW")!;
  const result = { workflowCandidateRepositories: code.repositories, workflowReviews: reviews.map((review) => ({ ...review, operationId: operation.id })) };
  await recordReviewed(h.deps, (await readTask(h.deps, taskId))!, operation, { status: "SUCCEEDED", outcome: { kind: "reviewed", result } as never });
  return (await readTask(h.deps, taskId))!.workflow!;
}
const raw = (role: "CRITIC" | "SECURITY", model: { provider: string; modelId: string }, over: Record<string, unknown> = {}) => ({
  candidateDigest: code.digest, role, provider: model.provider, version: model.modelId, status: "PASS", findings: [], readOnly: true, recordedAt: NOW, ...over,
});

describe("the broker records the model and the rating on the task", () => {
  it("a security review by a model that is not rated is recorded with its rating, its findings do not block, and the task goes on", async () => {
    const h = await seeded();
    const workflow = await ends(h, [raw("CRITIC", OPUS), raw("SECURITY", GLM, { status: "FINDINGS", findings: [FINDING] })]);
    expect([workflow.stage, workflow.state]).toEqual(["PULL_REQUEST", "READY"]);
    const security = workflow.reviews!.find((review) => review.role === "SECURITY")!;
    expect(security).toMatchObject({ provider: GLM.provider, version: GLM.modelId, gate: { job: "security_review", rating: "notes only" }, status: "FINDINGS" });
    expect(security.findings).toHaveLength(1);
    // The review by a full model carries no gate.
    expect(workflow.reviews!.find((review) => review.role === "CRITIC")!.gate).toBeUndefined();
    expect(reviewGateLines(workflow)).toEqual([GLM_SECURITY_LINE]);
    // Said on the task: the "Reviewed by" line is followed by the gate sentence.
    expect(reviewModelLines(workflow, false)).toEqual([expect.stringContaining("Reviewed by"), GLM_SECURITY_LINE]);
  });

  it("the same finding from a model rated full blocks, and the review carries no gate", async () => {
    const h = await seeded();
    const workflow = await ends(h, [raw("CRITIC", OPUS), raw("SECURITY", OPUS, { status: "FINDINGS", findings: [FINDING] })]);
    expect([workflow.stage, workflow.state]).toEqual(["IMPLEMENT", "READY"]);
    expect(workflow.reviews!.find((review) => review.role === "SECURITY")!.gate).toBeUndefined();
    expect(reviewGateLines(workflow)).toEqual([]);
  });

  it("a worker cannot award itself a gate or remove one: the broker's rating is the one stored", async () => {
    const h = await seeded();
    const workflow = await ends(h, [raw("CRITIC", UNKNOWN, { status: "FINDINGS", findings: [{ ...FINDING, text: "A bug" }], gate: undefined }), raw("SECURITY", OPUS, { gate: { job: "security_review", rating: "unrated" } })]);
    expect(workflow.reviews!.find((review) => review.role === "CRITIC")!.gate).toEqual({ job: "code_review", rating: "unrated" });
    expect(workflow.reviews!.find((review) => review.role === "SECURITY")!.gate).toBeUndefined();
  });
});

describe("the plan check follows the same rule", () => {
  const outcome = { verdict: "revise" as const, points: [{ id: "p1", severity: "blocking" as const, text: "Wrong file" }, { id: "p2", severity: "note" as const, text: "Naming" }], selectedProposedIds: ["x"] };

  it("a plan check by a full model keeps its blocking point and verdict, and records no gate", () => {
    expect(gatedPlanCheck(OPUS, outcome)).toEqual({ verdict: "revise", points: outcome.points });
  });

  it("a plan check by a model that is not rated records its blocking point as a note, cannot ask for a revision, and records the rating", () => {
    const gated = gatedPlanCheck(UNKNOWN, outcome);
    expect(gated).toEqual({ verdict: "ok", points: [{ id: "p1", severity: "note", text: "Wrong file" }, { id: "p2", severity: "note", text: "Naming" }], gate: { job: "plan_check", rating: "unrated" } });
  });
});

describe("the task page and the checks view say it", () => {
  const view = (reviews: unknown[]) => checksViewOf({
    taskId: "t1", plan: undefined, pack: undefined, links: undefined, codeDetails: true, evidenceLinks: true,
    workflow: { stage: "PULL_REQUEST", state: "READY", decisions: [], artifacts: [], candidate: { schemaVersion: 1, digest: code.digest, repositories: code.repositories }, reviews } as unknown as WorkflowSnapshot,
  });

  it("a gated review row lists its findings as notes with the gate sentence and the model; it never reads as findings", () => {
    const rows = view([report("CRITIC", OPUS, { status: "PASS", findings: [] }), report("SECURITY", GLM, { gate: { job: "security_review", rating: "notes only" } })]).reviews;
    const security = rows.find((row) => row.role === "security")!;
    expect(security.findings).toEqual([]);
    expect(security.notes).toEqual([expect.objectContaining({ text: FINDING.text, file: "src/route.ts", line: 4 })]);
    expect(security.state).toBe("passed");
    expect(security.gate).toEqual({ model: "amazon-bedrock/zai.glm-4.7", rating: "notes only", line: GLM_SECURITY_LINE });
    expect(rows.find((row) => row.role === "code")!.gate).toBeUndefined();
  });

  it("the same review by a full model is findings with no gate", () => {
    const security = view([report("SECURITY", OPUS)]).reviews.find((row) => row.role === "security")!;
    expect(security.state).toBe("findings");
    expect(security.findings).toHaveLength(1);
    expect(security.gate).toBeUndefined();
  });

  it("the plan check by a model that is not rated says its points are notes", () => {
    const critique = { status: "done" as const, revisions: 0, critiques: [{ verdict: "ok" as const, points: [{ id: "p1", severity: "note" as const, text: "Check the route name" }], model: { ...UNKNOWN, company: "other" as const }, gate: { job: "plan_check" as const, rating: "unrated" as const } }] };
    const lines = critiqueLines(critique, "Payments");
    expect(lines[0]).toBe("Plan check by Brand New Model 1 (not yet rated for plan check): points shown as notes, not blocking.");
    expect(critiqueLines({ ...critique, critiques: [{ ...critique.critiques[0]!, gate: undefined }] }, "Payments").some((line) => line.includes("not yet rated"))).toBe(false);
  });
});
