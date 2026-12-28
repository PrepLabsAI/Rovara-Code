// OP-RULES 1227: the proof table and summary for ONE requirement, with a chosen state of independent reviews, as the old code (no review marker) and the new code read it. Shared by the file-text review tests.
import { randomUUID } from "node:crypto";
import { PROOF_RULES_VERSION, builtinFileCheckCommand, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { kindReviewKeyFor } from "../../packages/broker/src/core/proof/row-kind.js";

const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c24";
const now = "2026-12-27T09:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const READER = { id: "proposed-1", label: "README holds the section", command: { cwd: "app", executable: "grep", args: ["-q", "## New user questions", "README.md"], timeoutSeconds: 30 } };
const READER_DOCS = { id: "proposed-1", label: "README holds the section", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "app", path: "README.md", text: "## New user questions" }), timeoutSeconds: 30 } };
const SUITE = { id: "proposed-2", label: "order tests pass", command: { cwd: "app", executable: "vitest", args: ["run"], timeoutSeconds: 120 } };
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const kindReview = (kind: RequirementKind, says = true): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(says), failsForRightReason: answer(true), real: answer(true), kind } });
const unreadReview: TestReviewOutcome = { ran: false, failure: "malformed" };

const workflow = (docsOnly = false) => {
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: docsOnly ? [READER_DOCS] : [READER, SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: docsOnly ? [{ checkId: "proposed-1", status: "PASS" }] : [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [reviewed("CRITIC"), reviewed("SECURITY")], flow: { rulesVersion: 1, tier: docsOnly ? { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } : { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};

export type State = "none" | "confirmed" | "says_no" | "read_behaviour" | "read_detail" | "not_ran" | "other_claim" | "test_review_disputes" | "doubted" | "no_failing_reader";
export const STATES: State[] = ["none", "confirmed", "says_no", "read_behaviour", "read_detail", "not_ran", "other_claim", "test_review_disputes", "doubted", "no_failing_reader"];

/** The table and the summary for ONE requirement tagged file-text, read by the plan's reader check, with this state of reviews. */
export function build(text: string, state: State, tag: RequirementKind | null = "file-text", docsOnly = false) {
  const claims: PlanClaim[] = [{ id: "1", text, ...(tag === null ? {} : { kind: tag }) }];
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Docs", why: [{ text: "Readers need it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: { proposed: docsOnly ? [READER_DOCS] : [READER, SUITE], proves: { "proposed-1": ["1"], ...(docsOnly ? {} : { "proposed-2": [] }) }, expectOnBase: { "proposed-1": state === "no_failing_reader" ? "pass" : "fail", ...(docsOnly ? {} : { "proposed-2": "fail" }) } },
  };
  const reviews: Record<string, TestReviewOutcome> = {
    none: {}, confirmed: { [kindReviewKeyFor("1")]: kindReview("file-text", true) }, says_no: { [kindReviewKeyFor("1")]: kindReview("file-text", false) },
    read_behaviour: { [kindReviewKeyFor("1")]: kindReview("behaviour") }, read_detail: { [kindReviewKeyFor("1")]: kindReview("detail") }, not_ran: { [kindReviewKeyFor("1")]: unreadReview },
    other_claim: { [kindReviewKeyFor("2")]: kindReview("file-text", true) },
    test_review_disputes: { [kindReviewKeyFor("1")]: kindReview("file-text", true), [testReviewKeyForRequirement("proposed-2", "1")]: kindReview("behaviour") },
    doubted: { [kindReviewKeyFor("1")]: kindReview("file-text", true) }, no_failing_reader: { [kindReviewKeyFor("1")]: kindReview("file-text", true) },
  }[state];
  const patched = [{ path: "README.md", status: "modified", patch: "@@ -1 +1,2 @@\n+## New user questions" }];
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": state === "no_failing_reader" ? "passed" : "failed", "proposed-2": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: READER.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test" }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
  };
  const files = { files: [{ repository: "app", path: "README.md", added: 4, removed: 0 }], complete: true };
  const built = proofParts(workflow(docsOnly), proof, files)!.table;
  if (state === "doubted") for (const row of built.rows) for (const item of row.evidence) item.notProvenReason = "doubted_by_plan_check";
  const checkResults = [{ checkId: "proposed-1", label: READER.label, status: "PASS" as const }, { checkId: "proposed-2", label: SUITE.label, status: "PASS" as const }];
  const summary = buildProofSummary({ table: built, checkResults, claimTexts: new Map([["1", text]]) });
  /** The summary as the OLD code reads it: the same table with the marker taken off every row. */
  const oldRows = built.rows.map((row): ProofRow => { const { textReviewed: _drop, ...rest } = row; void _drop; return rest; });
  const old = buildProofSummary({ table: { ...built, rows: oldRows }, checkResults, claimTexts: new Map([["1", text]]) });
  return { row: built.rows[0]!, summary, old, status: summary.requirements[0]!.status, oldStatus: old.requirements[0]!.status, provenBy: summary.requirements[0]!.provenBy };
}

