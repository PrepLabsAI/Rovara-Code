// ONE-PLAN 1210 (PLAN.md section 5.5, P5): the words of a proof, written ONCE from the proof record (`ProofSummary`). The task page, the pull request description, the Slack and Linear messages and the GitHub check all say
// their proof sentence by calling these functions, so no surface can say "passed" beside "0 proven": the record is made consistent first (`consistentProof`), then every sentence is derived from the same counts.
// Pure, browser-safe, no model text: every sentence is fixed words and numbers. Free text (a requirement's own words) is only ever returned as data (`unprovenRequirements`), for the caller to make inert.
import { proofLevelFor, type CheckResult, type ProofLevel, type ProofRequirement, type ProofSummary } from "./proof-record.js";

/** The four proof words a person meets (PLAN.md 7.2). */
export const PROOF_LEVEL_WORDS: Readonly<Record<ProofLevel, string>> = Object.freeze({ proven: "Proven", partly_proven: "Partly proven", not_proven: "Not proven", could_not_run: "Couldn't check" });

export interface ProofCounts {
  /** All requirements. */
  total: number;
  /** A requirement a passed check, a file read, a picture or a browser assertion covers. */
  proven: number;
  /** A check ran for it and it is not proven (a check failed, or only read files, or a mock stood behind the pass). */
  notProven: number;
  /** No check covers it. */
  notChecked: number;
}

/**
 * The record made consistent, so that no contradiction can be rendered from it: a requirement marked proven with no evidence behind it is not proven ("no check covers it"), and the level is always derived from the requirements and
 * the checks (`proofLevelFor`), never taken from what the record says. A record that was consistent is returned as it is (same object).
 */
export function consistentProof(proof: ProofSummary): ProofSummary {
  let changed = false;
  const requirements: ProofRequirement[] = proof.requirements.map((requirement) => {
    if (requirement.status !== "proven" || requirement.evidence.length > 0) return requirement;
    changed = true;
    return { ...requirement, status: "not_checked" as const };
  });
  const level = proofLevelFor(requirements, proof.checks);
  if (!changed && level === proof.level) return proof;
  return { ...proof, level, requirements };
}

export function proofCounts(proof: ProofSummary): ProofCounts {
  const requirements = consistentProof(proof).requirements;
  const proven = requirements.filter((requirement) => requirement.status === "proven").length;
  const notChecked = requirements.filter((requirement) => requirement.status === "not_checked").length;
  return { total: requirements.length, proven, notProven: requirements.length - proven - notChecked, notChecked };
}

const noun = (count: number): string => (count === 1 ? "requirement" : "requirements");

/** How many checks ended each way, for the one-line checks summary. */
export function checkCounts(proof: ProofSummary): Record<CheckResult, number> {
  const counts: Record<CheckResult, number> = { pass: 0, fail: 0, failing_before: 0, could_not_run: 0 };
  for (const check of proof.checks) counts[check.result] += 1;
  return counts;
}

/**
 * The sentence about the requirements: "Proven: 2 of 2 requirements.", "Partly proven: 1 of 3 requirements. Not proven: no check covers 2 requirements.", "Not proven: no check covers 2 requirements." It never says "passed" and
 * never says "proven" with a number that is not the count of proven requirements, because both come from `proofCounts`.
 */
export function proofRequirementsSentence(proof: ProofSummary): string {
  const consistent = consistentProof(proof);
  const counts = proofCounts(consistent);
  if (consistent.level === "could_not_run") return counts.total === 0 ? "Couldn't check: no check could run." : `Couldn't check: no check could run for ${counts.total} ${noun(counts.total)}.`;
  if (counts.total === 0) return "Not proven: the plan names no requirement to prove.";
  if (consistent.level === "proven") return `Proven: ${counts.proven} of ${counts.total} ${noun(counts.total)}.`;
  // "Partly proven" names the count it is partly of; "Not proven" (nothing proven) goes straight to what is missing, so the words never say "Not proven: 0 of 2 ... Not proven: no check covers 2".
  const lead = consistent.level === "partly_proven" ? [`Partly proven: ${counts.proven} of ${counts.total} ${noun(counts.total)}.`] : [];
  return [...lead, ...missingWords(counts)].join(" ");
}

/** What is missing, in words: the requirements no check covers, then the ones a check ran for and did not prove. */
function missingWords(counts: ProofCounts): string[] {
  const parts: string[] = [];
  if (counts.notChecked > 0) parts.push(`Not proven: no check covers ${counts.notChecked} ${noun(counts.notChecked)}.`);
  if (counts.notProven > 0) parts.push(counts.notChecked > 0 ? `${counts.notProven} ${noun(counts.notProven)} ${counts.notProven === 1 ? "was" : "were"} checked but not proven.` : `Not proven: ${counts.notProven} ${noun(counts.notProven)} ${counts.notProven === 1 ? "was" : "were"} checked but not proven.`);
  return parts;
}

/** The one-line summary of the checks: "Checks: 4 passed, 1 already failing before this change, 1 failed, 1 couldn't run." Nothing for a record with no check. With no requirement proven, passed checks read "3 checks ran clean, but none of them proves a requirement." */
export function proofChecksSentence(proof: ProofSummary): string | undefined {
  if (proof.checks.length === 0) return undefined;
  const counts = checkCounts(proof);
  const rest = [
    ...(counts.failing_before > 0 ? [`${counts.failing_before} already failing before this change`] : []),
    ...(counts.fail > 0 ? [`${counts.fail} failed`] : []),
    ...(counts.could_not_run > 0 ? [`${counts.could_not_run} couldn't run`] : []),
  ];
  // "Passed" never stands beside "0 proven": when no requirement is proven, the checks that ran clean are said to prove nothing (the one sentence every surface uses).
  if (counts.pass > 0 && proofCounts(proof).proven === 0) {
    const clean = counts.pass === 1 ? "1 check ran clean, but it does not prove a requirement." : `${counts.pass} checks ran clean, but none of them proves a requirement.`;
    return rest.length === 0 ? clean : `${clean} Checks: ${rest.join(", ")}.`;
  }
  return `Checks: ${[...(counts.pass > 0 ? [`${counts.pass} passed`] : []), ...rest].join(", ")}.`;
}

/** The proof in one line, for a list row, a Slack or Linear message and the GitHub check: the requirements sentence, then the checks sentence when there is one. */
export function proofLine(proof: ProofSummary): string {
  const checks = proofChecksSentence(proof);
  return checks === undefined ? proofRequirementsSentence(proof) : `${proofRequirementsSentence(proof)} ${checks}`;
}

/** The requirements that are not proven, with the plain reason each carries (data: the caller makes the text inert for where it is shown). */
export function unprovenRequirements(proof: ProofSummary): Array<{ id: string; text: string; status: "not_proven" | "not_checked" }> {
  return consistentProof(proof).requirements.flatMap((requirement) => (requirement.status === "proven" ? [] : [{ id: requirement.id, text: requirement.text, status: requirement.status }]));
}

/**
 * The words the merge box puts beside "Ready to merge" (PLAN.md C.8 moment 2): "Proven 2 of 2", or "Not proven: no check covers 2 requirements" and the two choices. One record, one sentence, so "Ready to merge. Everything required is in" can never
 * stand beside "0 of 2 proven".
 */
export function mergeBoxProofWords(proof: ProofSummary): { sentence: string; canAskForChecks: boolean } {
  const consistent = consistentProof(proof);
  const counts = proofCounts(consistent);
  if (consistent.level === "proven") return { sentence: `Proven ${counts.proven} of ${counts.total}`, canAskForChecks: false };
  return { sentence: proofRequirementsSentence(consistent), canAskForChecks: counts.notChecked > 0 || counts.notProven > 0 || consistent.level === "could_not_run" };
}
