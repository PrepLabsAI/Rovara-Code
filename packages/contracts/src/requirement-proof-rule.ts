import { SCENARIO_PROOF_WORDS, scenarioProofOf, type ScenarioProofInput, type ScenarioProofReason, type ScenarioProofResult } from "./scenario-proof.js";
import { testRequirementProofOf, testRequirementSentence, type TestRequirementInput, type TestRequirementReason } from "./test-requirement-proof.js";
import type { TestReviewOutcome } from "./test-review-verdict.js";

/**
 * One rule for what proves a requirement, over the kinds of evidence that can carry it: a test in the task's own change (`test-requirement-proof.ts`) and a browser or API scenario
 * (`scenario-proof.ts`). A pure function. The two kinds are judged by their own rules; this only puts their verdicts together, per claim:
 *
 *  - Any evidence that FAILED fails the claim: a pass of another kind never covers it.
 *  - Otherwise any evidence that PROVES it proves it (and the claim says which kinds).
 *  - Otherwise the plainest reason wins: "checked, not proven" (a measurement that came out against it) before "could not check".
 *
 * Words are the fixed sentences of the kind that decided the claim. A claim no evidence is linked to has no verdict here.
 */

export type RequirementEvidenceKind = "test" | "scenario";
export type RequirementProofReason = TestRequirementReason | ScenarioProofReason;

export interface RequirementProofVerdict {
  claimId: string;
  result: ScenarioProofResult;
  reason: RequirementProofReason;
  /** The kind whose verdict is shown. */
  kind: RequirementEvidenceKind;
  /** Every kind that proves the claim; empty unless `result` is `proven`. */
  provenBy: RequirementEvidenceKind[];
  /** The independent review of Rovara's test, when the verdict of the test kind rests on one (kept on the proof record). */
  review?: TestReviewOutcome | undefined;
}

export interface RequirementProofInput {
  tests?: TestRequirementInput | undefined;
  scenarios?: ScenarioProofInput | undefined;
}

const RANK: Readonly<Record<ScenarioProofResult, number>> = { failed: 3, proven: 2, checked_not_proven: 1, could_not_check: 0 };

/** The fixed sentence of a verdict. */
export function requirementProofWords(verdict: Pick<RequirementProofVerdict, "kind" | "reason" | "review">): string {
  return verdict.kind === "test" ? testRequirementSentence({ reason: verdict.reason as TestRequirementReason, review: verdict.review }) : SCENARIO_PROOF_WORDS[verdict.reason as ScenarioProofReason];
}

/** The verdicts of every kind, per claim, in the order the claims first appear (tests first, then scenarios). */
export function requirementProofOf(input: RequirementProofInput): RequirementProofVerdict[] {
  const candidates = [
    ...(input.tests === undefined ? [] : testRequirementProofOf(input.tests).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "test" as const, review: verdict.review }))),
    ...(input.scenarios === undefined ? [] : scenarioProofOf(input.scenarios).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "scenario" as const, review: undefined }))),
  ];
  const order = [...new Set(candidates.map((candidate) => candidate.claimId))];
  return order.map((claimId) => {
    const own = candidates.filter((candidate) => candidate.claimId === claimId);
    // "failed" ranks first; between "proven" and the rest a failure was already taken, so "proven" wins over the weaker readings.
    const best = own.reduce((top, next) => (RANK[next.result] > RANK[top.result] ? next : top));
    return { ...best, provenBy: best.result === "proven" ? own.filter((candidate) => candidate.result === "proven").map((candidate) => candidate.kind) : [] };
  });
}
