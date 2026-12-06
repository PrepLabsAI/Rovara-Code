// The task's proof index (`GET /v1/dev/tasks/{id}/evidence`, Cloud's contract v0 `tasks.evidence.list`): one item per thing the proof page shows as checked for the task's CURRENT code, and the failing tests
// with the change that most likely broke each (TE-A6, DEC 254zt/254zzf) for Cloud's task page. It reads only what the proof page reads (`proofReportOf`): the workflow's recorded verification results and reviews
// for the current candidate, and the evidence pack kept for exactly that code (or none). Nothing is invented: a check with no stored output has no `sha256`, a check is tied to the criteria the approved plan's `proves`
// names (and their parent claims), and a pack that cannot be read leaves only what Rovara recorded itself.
// Every text is the proof page's own plain words (`proofWords`: redacted, one line, made inert); ids are fixed shapes made here, never input. Bounded: at most `PROOF_INDEX_ITEMS_MAX` items and
// `PROOF_INDEX_FAILURES_MAX` failing tests, the rest counted.
import { FAILURE_CAUSES_LISTED_MAX, workflowSelectedChecks, type EvidencePack, type PlanDocument, type WorkflowSnapshot } from "@agentx/contracts";
import { withAncestors } from "../../developer/plan-quality.js";
import { checkIdOfProofItem, flatClaims, leafIds, readinessIdsMatch } from "../../core/proof/proof-table.js";
import { failuresOf, proofWords, reviewDidNotFinish } from "./proof-report.js";

/** The most items one index answers (a pack has at most 64 checks; a candidate's results and two reviews come on top). */
export const PROOF_INDEX_ITEMS_MAX = 100;
/** The most failing tests one index lists, across all checks (the proof page's and the pull request's limit); the rest are counted in `failuresNotListed`. */
export const PROOF_INDEX_FAILURES_MAX = FAILURE_CAUSES_LISTED_MAX;

export type ProofIndexVerdict = "pass" | "fail" | "unknown";
export interface ProofIndexItem {
  /** A fixed-shape id, unique in the index: `check:<n>` (a recorded result), `evidence:<n>` (a check of the kept pack) or `review:code` / `review:security`. */
  id: string;
  /** The digest of the check's stored output, when the pack kept one. */
  sha256?: string;
  title: string;
  kind: "check_result" | "test_report" | "review";
  verdict: ProofIndexVerdict;
  /** The claims the approved plan says this check proves, each with its parent claims (`1.1.1` gives `1.1.1`, `1.1`, `1`), or `nc<N>` for a Not changing entry; empty for a project check, a review or a plan without `proves` (an "also checked" item). */
  criterionIds: string[];
}
export interface ProofIndexFailure { check: string; test: string; cause: string }
export interface ProofIndexResponse {
  taskId: string;
  items: ProofIndexItem[];
  /** TE-A6: the failing tests of the failed checks, each with its likely cause or "unknown (...)". Absent when there is none to show. */
  failures?: ProofIndexFailure[];
  /** How many failing tests with a cause are not listed. Present with `failures` only when more than the limit exist. */
  failuresNotListed?: number;
  /**
   * G1204-100/109: how many of the plan's requirements are proven, counted by the description's own table (`requirementProofOf`), and each requirement's result. A client shows THIS count for "criteria proven", never its own from
   * the items: an item that passed proves a requirement about a file, but not one about behaviour, and only the table knows which is which. Absent when Code has no table for the task (no approved plan with claims, or it could not be read).
   */
  requirements?: { total: number; proven: number; results: Array<{ id: string; title?: string; result: string; basis?: "file_content"; reason?: string }> };
}

const RESULT_VERDICT: Record<string, ProofIndexVerdict> = { PASS: "pass", FAILED: "fail" };
const REVIEW_VERDICT: Record<string, ProofIndexVerdict> = { PASS: "pass", FINDINGS: "fail" };
const PACK_VERDICT: Record<string, ProofIndexVerdict> = { passed: "pass", failed: "fail", timed_out: "fail" };
const SHA256 = /^[a-f0-9]{64}$/u;

const WORSE: Record<ProofIndexVerdict, number> = { pass: 0, unknown: 1, fail: 2 };
const worst = (left: ProofIndexVerdict, right: ProofIndexVerdict): ProofIndexVerdict => (WORSE[left] >= WORSE[right] ? left : right);

/**
 * What ties a check to criteria: the claims its `proves` names, and a parent claim only when every leaf under it has a check (a claim is no better than its weakest part, as in the proof table). Built from the
 * APPROVED plan; without one no item names a criterion.
 */
function criteriaResolver(plan: PlanDocument | undefined): (checkId: string) => string[] {
  const proves = plan?.checks?.proves ?? {};
  const proved = new Set(Object.values(proves).flat());
  const claims = new Map(flatClaims(plan?.claims ?? []).map((claim) => [claim.id, claim]));
  const wholly = (id: string): boolean => leafIds(claims.get(id)!).every((leaf) => proved.has(leaf));
  return (checkId) => {
    const own = proves[checkId] ?? [];
    return [...new Set(own.flatMap(withAncestors).filter((id) => own.includes(id) || (claims.has(id) && wholly(id))))];
  };
}

/**
 * The recorded result a kept pack's check stands for. The worker numbers the pack's checks `readiness:<i>` in the order of the recorded results, so entry i is result i, whatever the check is called there (`required-1`,
 * `proposed-2`), but only when the pack is of the same run (its ids are exactly `readiness:0` to `readiness:<n-1>`, the proof table's rule); otherwise a result stands in for the pack check only by the same id.
 */
function packResultResolver(kept: EvidencePack | undefined, recorded: ReadonlyArray<{ checkId: string; status: string }>): (packCheckId: string) => { checkId: string; status: string } | undefined {
  const recordedIds = recorded.map((result) => result.checkId);
  const sameRun = readinessIdsMatch((kept?.checks ?? []).map((check) => check.checkId), recordedIds);
  return (packCheckId) => {
    const id = sameRun ? checkIdOfProofItem(packCheckId, recordedIds) : packCheckId;
    return recorded.find((result) => result.checkId === id);
  };
}

/**
 * The proof index of one task. `pack` is the pack kept for the workflow's current candidate (the proof page's `packOf`), or undefined. `plan` is the APPROVED coding plan (or undefined): its `checks.proves` ties each check to
 * criteria.
 */
export function proofIndexOf(taskId: string, workflow: WorkflowSnapshot | undefined, pack: EvidencePack | undefined, plan?: PlanDocument, requirements?: ProofIndexResponse["requirements"]): ProofIndexResponse {
  const items: ProofIndexItem[] = [];
  const current = workflow?.candidate?.digest;
  const criteriaOf = criteriaResolver(plan);
  const kept = keptPackOf(pack, current);
  const recorded = recordedResultsOf(workflow, current);
  const resultOfPackCheck = packResultResolver(kept, recorded);
  const packStands = new Set((kept?.checks ?? []).flatMap((check) => resultOfPackCheck(check.checkId)?.checkId ?? check.checkId));
  if (workflow !== undefined && recorded.length > 0) {
    const labels = new Map(workflowSelectedChecks(workflow.checkPolicy).map((check) => [check.id, check.label]));
    recorded.forEach((result, index) => {
      // The kept pack's own entry for the same check says more (its stored output): it stands for the check instead.
      if (packStands.has(result.checkId)) return;
      items.push({ id: `check:${String(index)}`, title: proofWords(labels.get(result.checkId) ?? result.checkId, 200), kind: "check_result", verdict: RESULT_VERDICT[result.status] ?? "unknown", criterionIds: criteriaOf(result.checkId) });
    });
  }
  for (const review of (workflow?.reviews ?? []).filter((entry) => current !== undefined && entry.candidateDigest === current)) {
    const security = review.role === "SECURITY";
    const id = security ? "review:security" : "review:code";
    if (items.some((item) => item.id === id)) continue;
    items.push({ id, title: security ? "Security review" : "Code review", kind: "review", verdict: reviewDidNotFinish(review) ? "unknown" : REVIEW_VERDICT[review.status] ?? "unknown", criterionIds: [] });
  }
  (kept?.checks ?? []).forEach((check, index) => {
    const sha256 = check.outputTailRef?.sha256;
    const result = resultOfPackCheck(check.checkId);
    // Rovara's recorded result decides whether the code may go on: the pack's entry never makes a check that did not pass look passed.
    const verdict = PACK_VERDICT[check.after] ?? "unknown";
    items.push({
      id: `evidence:${String(index)}`, ...(typeof sha256 === "string" && SHA256.test(sha256) ? { sha256 } : {}), title: proofWords(check.label, 200),
      kind: check.tests === undefined ? "check_result" : "test_report", verdict: result === undefined ? verdict : worst(verdict, RESULT_VERDICT[result.status] ?? "unknown"), criterionIds: criteriaOf(result?.checkId ?? check.checkId),
    });
  });
  return { taskId, items: items.slice(0, PROOF_INDEX_ITEMS_MAX), ...failureFieldsOf(kept), ...requirementsField(requirements) };
}

const requirementsField = (requirements: ProofIndexResponse["requirements"]): Pick<ProofIndexResponse, "requirements"> => (requirements === undefined ? {} : { requirements });

/** A pack for other code than the current candidate is never shown (the loader already checks it; this keeps the rule here too). */
const keptPackOf = (pack: EvidencePack | undefined, current: string | undefined): EvidencePack | undefined => (pack !== undefined && current !== undefined && pack.candidateDigest === current ? pack : undefined);

/** The workflow's recorded check results, when they are for the current code. */
const recordedResultsOf = (workflow: WorkflowSnapshot | undefined, current: string | undefined): NonNullable<WorkflowSnapshot["verification"]>["results"] => {
  const verification = workflow?.verification;
  return verification !== undefined && current !== undefined && verification.candidateDigest === current ? verification.results : [];
};

/** The proof page's own list (`failuresOf`): only failed checks, causes that read as the contract says, `PROOF_INDEX_FAILURES_MAX` tests across all checks and the rest counted. */
function failureFieldsOf(kept: EvidencePack | undefined): Pick<ProofIndexResponse, "failures" | "failuresNotListed"> {
  const listed = failuresOf(kept);
  const failures: ProofIndexFailure[] = (listed?.checks ?? []).flatMap((check) => check.tests.map((test) => ({ check: check.check, test: test.test, cause: test.cause })));
  const notListed = listed?.more ?? 0;
  return failures.length === 0 && notListed === 0 ? {} : { failures, ...(notListed > 0 ? { failuresNotListed: notListed } : {}) };
}
