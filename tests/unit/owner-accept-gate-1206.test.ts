// "An unrated model blocks only with an owner's accept" (owner decision 2026-12-06). A company owner's LIVE accept of a model for a checking job lets that model's findings block; without one they are notes. The accept is
// for one company, one model and one job; it is read from the company's record at the moment the review or plan check is recorded (a read that fails is no accept), and nothing new is stored on the strict report: a review
// recorded under an accept is recorded without the gate marker, so every older build still reads the task (rollback safe). Taking the accept away applies to every review recorded after.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCEPT_WORDS_VERSION, REVIEW_GATE_MARKER, WorkflowReviewReportSchema, WorkflowSnapshotSchema, clearCompanyAccepts, createCandidateManifest, createWorkflowSnapshot, gatedPlanCheck, liveAcceptFor, rememberCompanyAccepts,
  reviewFindingBlocks, reviewGateOfReport, type WorkflowSnapshot,
} from "@agentx/contracts";
import { recordReviewed } from "../../packages/broker/src/core/build-step/results.js";
import { startReview } from "../../packages/broker/src/core/build-step/start.js";
import { reviewGateLines, reviewModelLines } from "../../packages/broker/src/core/proof/review-model-lines.js";
import { ACCEPT_UNNAMED, forgetAcceptReads, personNameFor, syncCompanyAccepts, useAcceptNames } from "../../packages/broker/src/core/model-selection/company-accepts.js";
import { modelSelectionPolicyKey, policyWrite } from "../../packages/broker/src/core/model-selection/policy-store.js";
import { DEFAULT_MODEL_RULES } from "@agentx/contracts";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";

const NOW = "2026-12-06T10:00:00.000Z";
const taskId = "5a1f2c3b-4a59-4687-8695-a4b3c2d1e0f1";
const workspaceId = "0f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const WEAK = { provider: "fakeco", modelId: "weak-model-1" };
const OTHER_WEAK = { provider: "fakeco", modelId: "weak-model-2" };
const STRONG = { provider: "anthropic", modelId: "claude-opus-5-5" };
const FINDING = { text: "The new route returns the secret", origin: "INTRODUCED", severity: "HIGH", file: "src/route.ts", line: 4 };
const ACCEPT = { by: "person-priya", at: "2026-12-03T09:00:00.000Z", wordsVersion: ACCEPT_WORDS_VERSION };

afterEach(() => { clearCompanyAccepts(); forgetAcceptReads(); useAcceptNames(COMPANY, undefined); });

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
  await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "local-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 0,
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
/** The owner's accept as the company's record holds it (what a save writes): the review gate's book is read from it when a review is recorded. */
async function acceptedInRecord(h: Harness, job: "security_review" | "code_review" | "plan_check", model: { provider: string; modelId: string }): Promise<void> {
  const pin = { model, source: "rovara", by: ACCEPT.by, at: ACCEPT.at, accept: ACCEPT };
  await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: { [job]: pin }, by: ACCEPT.by, at: ACCEPT.at }));
}
const security = (workflow: WorkflowSnapshot) => workflow.reviews!.find((review) => review.role === "SECURITY")!;

describe("the accept book", () => {
  it("is for one company, one model and one job; replacing a company's accepts removes the ones no longer held", () => {
    rememberCompanyAccepts(COMPANY, [{ job: "security_review", model: WEAK, accept: { by: "p", at: ACCEPT.at, wordsVersion: 1 } }]);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeDefined();
    expect(liveAcceptFor(COMPANY, WEAK, "code_review")).toBeUndefined();
    expect(liveAcceptFor(COMPANY, OTHER_WEAK, "security_review")).toBeUndefined();
    expect(liveAcceptFor("org_someoneelse0000000000", WEAK, "security_review")).toBeUndefined();
    rememberCompanyAccepts(COMPANY, []);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeUndefined();
  });
});

describe("the review gate with and without an owner's accept", () => {
  it("without an accept a model that is not rated is notes only; with one its finding blocks; a worker cannot claim an accept", async () => {
    const without = await ends(await seeded(), [raw("CRITIC", STRONG), raw("SECURITY", WEAK, { status: "FINDINGS", findings: [FINDING] })]);
    expect([without.stage, without.state]).toEqual(["PULL_REQUEST", "READY"]);
    expect(security(without)).toMatchObject({ reviewGate: REVIEW_GATE_MARKER });
    expect(reviewGateLines(without)).toHaveLength(1);

    const held = await seeded();
    await acceptedInRecord(held, "security_review", WEAK);
    // A worker's own marker or accept claim is dropped: only the broker decides, from the company's record.
    const withAccept = await ends(held, [raw("CRITIC", STRONG), raw("SECURITY", WEAK, { status: "FINDINGS", findings: [FINDING], reviewGate: REVIEW_GATE_MARKER, reviewAccept: { org: COMPANY, by: "forged", at: NOW, v: 1 } })]);
    expect([withAccept.stage, withAccept.state]).toEqual(["IMPLEMENT", "READY"]);
    // Recorded under the accept: no marker, nothing new on the report (an older build reads it as it always read a report).
    expect(security(withAccept)).not.toHaveProperty("reviewGate");
    expect(security(withAccept)).not.toHaveProperty("reviewAccept");
    expect(reviewGateOfReport(security(withAccept))).toBeUndefined();
    expect(reviewGateLines(withAccept)).toEqual([]);
    expect(reviewModelLines(withAccept, false).join(" ")).not.toContain("not yet rated");
  });

  it("a review recorded under an accept keeps its meaning after the accept is taken away (the past record stays honest); the stored report has only keys an older build knows", async () => {
    const held = await seeded();
    await acceptedInRecord(held, "security_review", WEAK);
    const workflow = await ends(held, [raw("CRITIC", STRONG), raw("SECURITY", WEAK, { status: "FINDINGS", findings: [FINDING] })]);
    const report = security(workflow);
    rememberCompanyAccepts(COMPANY, []);
    expect(reviewFindingBlocks(report.findings[0] as never, report as never)).toBe(true);
    // Rollback safety: the report parses with the report schema's own keys only (no key this PR added).
    const known = new Set(Object.keys(WorkflowReviewReportSchema.shape));
    expect(known.has("reviewAccept")).toBe(false);
    for (const key of Object.keys(report)) expect(known.has(key)).toBe(true);
    expect(Object.keys(report)).not.toContain("reviewAccept");
  });

  it("after the accept is taken away in the record, the NEXT review by that model is gated and its findings are notes", async () => {
    const h = await seeded();
    await acceptedInRecord(h, "security_review", WEAK);
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 1, rules: DEFAULT_MODEL_RULES, pins: {}, by: ACCEPT.by, at: ACCEPT.at }));
    const workflow = await ends(h, [raw("CRITIC", STRONG), raw("SECURITY", WEAK, { status: "FINDINGS", findings: [FINDING] })]);
    expect(security(workflow)).toMatchObject({ reviewGate: REVIEW_GATE_MARKER });
    expect(reviewFindingBlocks(security(workflow).findings[0] as never, security(workflow) as never)).toBe(false);
    expect([workflow.stage, workflow.state]).toEqual(["PULL_REQUEST", "READY"]);
  });

  it("FAIL CLOSED: a record that cannot be read when the review is recorded is no accept, even when the book held one a moment before", async () => {
    const h = await seeded();
    await acceptedInRecord(h, "security_review", WEAK);
    await syncCompanyAccepts(h.store, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeDefined();
    // The company's record row is unreadable now (a value no reader accepts): the review is recorded with no accept.
    const row = await h.store.get(modelSelectionPolicyKey(COMPANY));
    expect(row).toBeDefined();
    await h.store.put({ item: { ...row!, entityType: "NOT_A_POLICY" } });
    const workflow = await ends(h, [raw("CRITIC", STRONG), raw("SECURITY", WEAK, { status: "FINDINGS", findings: [FINDING] })]);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeUndefined();
    expect(security(workflow)).toMatchObject({ reviewGate: REVIEW_GATE_MARKER });
    expect([workflow.stage, workflow.state]).toEqual(["PULL_REQUEST", "READY"]);
  });

  it("the next plan check after a revoke is notes only; one recorded while the accept stood keeps the severity it was recorded with (the past record stays honest about what applied then)", async () => {
    const h = await seeded();
    const outcome = { points: [{ severity: "blocking" as const, text: "x" }], verdict: "revise" as const };
    // The check.ts rule: read the record now, then ask the book.
    const check = async () => { await syncCompanyAccepts(h.store, COMPANY); return gatedPlanCheck(WEAK, outcome, liveAcceptFor(COMPANY, WEAK, "plan_check") !== undefined); };
    await acceptedInRecord(h, "plan_check", WEAK);
    const whileAccepted = await check();
    expect(whileAccepted).toEqual(outcome);
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 1, rules: DEFAULT_MODEL_RULES, pins: {}, by: ACCEPT.by, at: ACCEPT.at }));
    expect(await check()).toEqual({ verdict: "ok", points: [{ severity: "note", text: "x" }] });
    // The earlier outcome is a stored value: a revoke does not rewrite it.
    expect(whileAccepted.points[0]!.severity).toBe("blocking");
  });

  it("the accept's person is the name from the company's name lookup, never their id", async () => {
    const h = await seeded();
    useAcceptNames(COMPANY, async (id) => (id === ACCEPT.by ? "  Priya   Rao " : undefined));
    await acceptedInRecord(h, "security_review", WEAK);
    await syncCompanyAccepts(h.store, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")!.by).toBe("Priya Rao");
    expect(await personNameFor(COMPANY, ACCEPT.by)).toBe("Priya Rao");
    // A name that cannot be read is never replaced by the id.
    useAcceptNames(COMPANY, async () => { throw new Error("down"); });
    await syncCompanyAccepts(h.store, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")!.by).toBe(ACCEPT_UNNAMED);
  });

  it("an accept for another model or another job does not let this model block", async () => {
    for (const [job, model] of [["security_review", OTHER_WEAK], ["code_review", WEAK]] as const) {
      const held = await seeded();
      await acceptedInRecord(held, job, model);
      const workflow = await ends(held, [raw("CRITIC", STRONG), raw("SECURITY", WEAK, { status: "FINDINGS", findings: [FINDING] })]);
      expect([workflow.stage, workflow.state]).toEqual(["PULL_REQUEST", "READY"]);
      expect(security(workflow)).toMatchObject({ reviewGate: REVIEW_GATE_MARKER });
    }
    // Another company's accept is never this company's.
    rememberCompanyAccepts("org_someoneelse0000000000", [{ job: "security_review", model: WEAK, accept: ACCEPT }]);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeUndefined();
  });

  it("a plan check by an accepted model keeps its blocking points", () => {
    const outcome = { points: [{ severity: "blocking" as const, text: "x" }], verdict: "revise" as const };
    expect(gatedPlanCheck(WEAK, outcome).verdict).toBe("ok");
    expect(gatedPlanCheck(WEAK, outcome, true)).toEqual(outcome);
  });
});

describe("the book is read from the company's record", () => {
  it("a save's pins give the book; a record with the accept gone takes it away; a record that cannot be read takes every accept away (fail closed)", async () => {
    const h = await seeded();
    const pin = { model: WEAK, source: "rovara", by: "person-priya", at: ACCEPT.at, accept: ACCEPT };
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 0, rules: DEFAULT_MODEL_RULES, pins: { security_review: pin }, by: "person-priya", at: ACCEPT.at }));
    await syncCompanyAccepts(h.store, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toMatchObject({ by: "person-priya" });
    // An accept under older words is no accept.
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 1, rules: DEFAULT_MODEL_RULES, pins: { security_review: { ...pin, accept: { ...ACCEPT, wordsVersion: ACCEPT_WORDS_VERSION + 1 } } }, by: "person-priya", at: ACCEPT.at }));
    await syncCompanyAccepts(h.store, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeUndefined();
    // Re-accepted: a read that fails takes it away at once, and the next read (even within the TTL) asks again and finds it.
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 2, rules: DEFAULT_MODEL_RULES, pins: { security_review: pin }, by: "person-priya", at: ACCEPT.at }));
    await syncCompanyAccepts(h.store, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeDefined();
    await syncCompanyAccepts({ get: async () => { throw new Error("down"); } }, COMPANY);
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeUndefined();
    await syncCompanyAccepts(h.store, COMPANY, { maxAgeMs: 60_000 });
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeDefined();
    await h.store.transact(policyWrite({ orgId: COMPANY, seenRevision: 3, rules: DEFAULT_MODEL_RULES, pins: {}, by: "person-priya", at: ACCEPT.at }));
    // The TTL: a read within it is not repeated, so the removal is felt only after it (or at once through a save).
    await syncCompanyAccepts(h.store, COMPANY, { maxAgeMs: 60_000 });
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeDefined();
    await syncCompanyAccepts(h.store, COMPANY, { maxAgeMs: 0 });
    expect(liveAcceptFor(COMPANY, WEAK, "security_review")).toBeUndefined();
  });
});
