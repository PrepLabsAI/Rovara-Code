// ONE-PLAN 1210 (PLAN.md section 5.5, P5): the words of a proof, written ONCE from the proof record (`ProofSummary`). The task page, the pull request description, the Slack and Linear messages and the GitHub check all say
// their proof sentence by calling these functions, so no surface can say "passed" beside "0 proven": the record is made consistent first (`consistentProof`), then every sentence is derived from the same counts.
// Pure, browser-safe, no model text: every sentence is fixed words and numbers. Free text (a requirement's own words) is only ever returned as data (`unprovenRequirements`), for the caller to make inert.
import { standInProvenByNote } from "./sign-in-mark.js";
import type { RequirementEvidenceKind } from "./requirement-proof-rule.js";
import { PROVEN_BY, proofLevelFor, type CheckResult, type ProofLevel, type ProofRequirement, type ProofSummary, type ProvenBy } from "./proof-record.js";

/** The four proof words a person meets (PLAN.md 7.2). */
export const PROOF_LEVEL_WORDS: Readonly<Record<ProofLevel, string>> = Object.freeze({ proven: "Proven", partly_proven: "Partly proven", not_proven: "Not proven", could_not_run: "Couldn't check" });

/** HOW a requirement was proven, in the owner's exact words (2026-12-10). Every surface says one of these beside every "Proven". */
export const PROVEN_BY_WORDS: Readonly<Record<ProvenBy, string>> = Object.freeze({
  "browser-signed-in": "Proven: signed-in browser check",
  "browser-signed-in-standin": `Proven: signed-in browser check (${standInProvenByNote(undefined)})`,
  "browser-signed-out": "Proven: browser check (signed out)",
  "test-simulated-sign-in": "Proven: test (sign-in simulated)",
  test: "Proven: test",
  "file-read": "Proven: file contents read",
});

/** How one method reads for these requirements: a stand-in sign-in names the service when the requirements agree on one (read from the record's `signIn`), else says "the sign-in service". */
export function provenByWordFor(method: ProvenBy, requirements: readonly Pick<ProofRequirement, "signIn">[] = []): string {
  if (method !== "browser-signed-in-standin") return PROVEN_BY_WORDS[method];
  const providers = new Set(requirements.map((requirement) => requirement.signIn?.provider));
  const only = providers.size === 1 ? [...providers][0] : undefined;
  return `Proven: signed-in browser check (${standInProvenByNote(only)})`;
}

/**
 * THE one mapping from the kinds of evidence the one rule says proved a requirement (`RequirementProofVerdict.provenBy`) to how it was proven. Every surface that says "Proven: <how>" reads this: the proof table, the proof record, the
 * pull request verdict line, the task page, Slack, Linear and the GitHub check. A test is "test" (or "test, sign-in simulated" when the requirement is about a role); a signed-out page check is "browser check (signed out)"; a browser scenario is
 * signed in or out by the scenario's own session path; a signed-in page check is "signed-in browser check". When several kinds prove it, the WEAKEST label wins (the last of `PROVEN_BY`), never more than every kind behind it shows.
 */
export function provenByOfRuleKinds(kinds: readonly RequirementEvidenceKind[], facts: { simulatedSignIn?: boolean | undefined; scenarioSignedIn?: boolean | undefined; signedInStandIn?: boolean | undefined } = {}): ProvenBy {
  const labelOf = (kind: RequirementEvidenceKind): ProvenBy => kind === "test" ? (facts.simulatedSignIn === true ? "test-simulated-sign-in" : "test")
    : kind === "scenario" ? (facts.scenarioSignedIn === true ? "browser-signed-in" : "browser-signed-out")
      : kind === "page" ? "browser-signed-out" : (facts.signedInStandIn === true ? "browser-signed-in-standin" : "browser-signed-in");
  const labels = kinds.map(labelOf);
  return PROVEN_BY.filter((method) => labels.includes(method)).at(-1) ?? "test";
}

/** The distinct methods, in the fixed order of `PROVEN_BY` (strongest first), so the same record always reads the same. */
export const distinctProvenBy = (methods: Iterable<ProvenBy>): ProvenBy[] => {
  const seen = new Set(methods);
  return PROVEN_BY.filter((method) => seen.has(method));
};

/** One sentence per method: "Proven: signed-in browser check. Proven: test." (the verdict line's way of saying how, without the check names). */
export const provenByWordsOf = (methods: Iterable<ProvenBy>): string[] => distinctProvenBy(methods).map((method) => `${PROVEN_BY_WORDS[method]}.`);

export interface ProofCounts {
  /** All requirements. */
  total: number;
  /** A requirement a passed check, a file read, a picture or a browser assertion covers. */
  proven: number;
  /** A check ran for it and it is not proven (a check failed, or only read files, or a mock stood behind the pass). */
  notProven: number;
  /** No check covers it. */
  notChecked: number;
  /** Requirements no check covers that have a picture attached (a picture is evidence beside a requirement, never its proof). */
  pictureOnly: number;
}

/**
 * The record made consistent, so that no contradiction can be rendered from it: a requirement marked proven with no evidence behind it, or that does not say how it was proven, is not proven ("no check covers it"), and the level is always derived from the requirements and
 * the checks (`proofLevelFor`), never taken from what the record says. A record that was consistent is returned as it is (same object).
 */
export function consistentProof(proof: ProofSummary): ProofSummary {
  let changed = false;
  const requirements: ProofRequirement[] = proof.requirements.map((requirement) => {
    // A proven requirement needs evidence AND the way it was proven; without either it is "no check covers it" (never a bare "Proven").
    if (requirement.status !== "proven" || (requirement.evidence.length > 0 && requirement.provenBy !== undefined)) return requirement;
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
  const pictureOnly = requirements.filter((requirement) => requirement.status === "not_checked" && requirement.evidence.some((item) => item.kind === "picture")).length;
  return { total: requirements.length, proven, notProven: requirements.length - proven - notChecked, notChecked, pictureOnly };
}

/** A requirement a picture is attached to and no check asserts: the one sentence every surface says (FABLE-VISUAL-PROOF-1210). A picture is evidence beside a requirement, never what proves it. */
export const PICTURE_ONLY_WORDS = "Not proven: no check asserts this. Picture attached.";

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
  if (consistent.level === "partly_proven") return [`Partly proven: ${counts.proven} of ${counts.total} ${noun(counts.total)}.`, ...missingWords(counts)].join(" ");
  // A failed check: nothing is "Proven" or "Partly proven" beside it, whatever else has passing evidence.
  if (checkCounts(consistent).fail > 0) {
    const passing = counts.proven > 0 ? [`${counts.proven} of ${counts.total} ${noun(counts.total)} had passing evidence.`] : [];
    return ["Not proven: a check failed.", ...passing, ...missingWords(counts).map((words) => words.replace(/^Not proven: (.)/u, (_all, first: string) => first.toUpperCase()))].join(" ");
  }
  return missingWords(counts).join(" ");
}

/** What is missing, in words: the requirements no check covers, then the ones a check ran for and did not prove. */
function missingWords(counts: ProofCounts): string[] {
  const parts: string[] = [];
  if (counts.notChecked > 0) parts.push(`Not proven: no check covers ${counts.notChecked} ${noun(counts.notChecked)}.`);
  if (counts.notProven > 0) parts.push(counts.notChecked > 0 ? `${counts.notProven} ${noun(counts.notProven)} ${counts.notProven === 1 ? "was" : "were"} checked but not proven.` : `Not proven: ${counts.notProven} ${noun(counts.notProven)} ${counts.notProven === 1 ? "was" : "were"} checked but not proven.`);
  if (counts.pictureOnly > 0) parts.push(counts.pictureOnly === 1 ? "1 requirement has a picture attached, but no check asserts it." : `${counts.pictureOnly} requirements have a picture attached, but no check asserts them.`);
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

/**
 * How and by which checks the requirements were proven: "Proven: signed-in browser check - Export CSV button is visible for an admin. Proven: test - pytest unit tests, 2 more." One sentence per method, in the owner's words
 * (`PROVEN_BY_WORDS`), then the labels of the evidence behind the requirements it proved (a picture is evidence beside a requirement, never what proves it). Undefined when nothing is proven or any check failed. The label is data; the caller makes it inert.
 */
export function provedByWords(proof: ProofSummary): string | undefined {
  // Never "Proven" beside a failed check: when any check failed, no method is named (the sentence says "Not proven: a check failed.").
  if (checkCounts(proof).fail > 0) return undefined;
  const proven = consistentProof(proof).requirements.filter((requirement) => requirement.status === "proven" && requirement.provenBy !== undefined);
  const sentences = distinctProvenBy(proven.map((requirement) => requirement.provenBy!)).map((method) => {
    const labels = [...new Set(proven.filter((requirement) => requirement.provenBy === method).flatMap((requirement) => requirement.evidence.filter((item) => item.kind !== "picture").map((item) => item.label)))];
    const how = provenByWordFor(method, proven.filter((requirement) => requirement.provenBy === method));
    return labels.length === 0 ? `${how}.` : `${how} - ${labels.slice(0, 3).join(", ")}${labels.length > 3 ? `, ${labels.length - 3} more` : ""}.`;
  });
  return sentences.length === 0 ? undefined : sentences.join(" ");
}

/**
 * The proof for a surface everyone in a channel or on a ticket reads (UX lane I): the level and the method, never the names of checks or files. "Proven: 1 of 1 requirement. Proven: file contents read." The requirements
 * sentence, then one sentence per method that proved a requirement (none when any check failed: the requirements sentence already says so). No evidence label, no check count, nothing from the repository.
 */
export function proofLineForChannels(proof: ProofSummary): string {
  const consistent = consistentProof(proof);
  const methods = checkCounts(proof).fail > 0 ? [] : consistent.requirements.flatMap((requirement) => (requirement.status === "proven" && requirement.provenBy !== undefined ? [requirement.provenBy] : []));
  return [proofRequirementsSentence(proof), ...provenByWordsOf(methods)].join(" ");
}

/** The proof in one line, for a list row, a Slack or Linear message and the GitHub check: the requirements sentence, which checks proved them, then the checks sentence when there is one. */
export function proofLine(proof: ProofSummary): string {
  return [proofRequirementsSentence(proof), provedByWords(proof), proofChecksSentence(proof)].filter((part): part is string => part !== undefined).join(" ");
}

/** The requirements that are not proven, with the plain reason each carries (data: the caller makes the text inert for where it is shown). */
export function unprovenRequirements(proof: ProofSummary): Array<{ id: string; text: string; status: "not_proven" | "not_checked"; why?: string }> {
  return consistentProof(proof).requirements.flatMap((requirement) => (requirement.status === "proven" ? [] : [{ id: requirement.id, text: requirement.text, status: requirement.status, ...(requirement.status === "not_checked" && requirement.evidence.some((item) => item.kind === "picture") ? { why: PICTURE_ONLY_WORDS } : {}) }]));
}

/**
 * The words the merge box puts beside "Ready to merge" (PLAN.md C.8 moment 2): "Proven 2 of 2", or "Not proven: no check covers 2 requirements" and the two choices. One record, one sentence, so "Ready to merge. Everything required is in" can never
 * stand beside "0 of 2 proven".
 */
export function mergeBoxProofWords(proof: ProofSummary): { sentence: string; canAskForChecks: boolean } {
  const consistent = consistentProof(proof);
  const counts = proofCounts(consistent);
  if (consistent.level === "proven") return { sentence: `Proven ${counts.proven} of ${counts.total}`, canAskForChecks: false };
  return { sentence: proofRequirementsSentence(consistent), canAskForChecks: true };
}
