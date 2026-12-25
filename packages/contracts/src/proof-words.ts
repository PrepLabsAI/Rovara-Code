// ONE-PLAN 1210 (PLAN.md section 5.5, P5): the words of a proof, written ONCE from the proof record (`ProofSummary`). The task page, the pull request description, the Slack and Linear messages and the GitHub check all say
// their proof sentence by calling these functions, so no surface can say "passed" beside "0 proven": the record is made consistent first (`consistentProof`), then every sentence is derived from the same counts.
// Pure, browser-safe, no model text: every sentence is fixed words and numbers. Free text (a requirement's own words) is only ever returned as data (`unprovenRequirements`), for the caller to make inert.
import { standInProvenByNote } from "./sign-in-mark.js";
import type { RequirementEvidenceKind } from "./requirement-proof-rule.js";
import { MERGE_DETAIL_IDS_MAX, uncheckedCount, type MergeProofStanding } from "./merge-proof-rules.js";
import { redactText } from "./redaction.js";
import { TEST_REQUIREMENT_WORDS } from "./test-requirement-proof.js";
import { placementProofWords } from "./placement-proof.js";
import { PROOF_SHOWN_STATES, PROVEN_BY, proofLevelFor, type CheckResult, type ProofCheck, type ProofLevel, type ProofRequirement, type ProofShownCounts, type ProofShownState, type ProofSummary, type ProofSummaryLine, type ProvenBy } from "./proof-record.js";

/**
 * The four words a person meets on EVERY surface (ONE-PLAN 1210 UX, FABLE-E2E-REVIEW-1211 section 4): Proven (how), Not proven (why), Couldn't check (why), Failed. One spelling: "Couldn't check", never "Could not check". Every internal
 * state maps to one of them (`SHOWN_PROOF_STATE_OF`) and carries its reason as a sentence; the internal codes themselves never change.
 */
export const PROOF_SHOWN_WORDS: Readonly<Record<ProofShownState, string>> = Object.freeze({ proven: "Proven", not_proven: "Not proven", could_not_check: "Couldn't check", failed: "Failed", checking: "Checking" });

/** DEEP-CHECK 1220 Issue 3: the reason a requirement reads Checking while the check results of its code are not in yet (never "couldn't check": nothing has failed to run). */
export const CHECKS_STILL_RUNNING_WORDS = "its checks are still running";

/**
 * The one table from every internal proof state a surface used to say to the four it says now. The keys are the internal codes of the requirement status (`proven`, `not_proven`, `not_checked`), the proof level (`partly_proven`,
 * `could_not_run`), the proof table's result (`passed` = checked, not proven; `partly_tested`; `not_tested`; `failed`), the one rule's result (`checked_not_proven`, `could_not_check`) and a check's result (`fail`, `failing_before`).
 * A check that `pass`ed is not a state of a requirement (it proves nothing alone): the sentence says "ran, but does not prove a requirement" with the reason, under Not proven.
 */
export const SHOWN_PROOF_STATE_OF: Readonly<Record<string, ProofShownState>> = Object.freeze({
  proven: "proven", not_proven: "not_proven", not_checked: "not_proven",
  partly_proven: "not_proven", could_not_run: "could_not_check",
  passed: "not_proven", partly_tested: "not_proven", not_tested: "not_proven", failed: "failed",
  checked_not_proven: "not_proven", could_not_check: "could_not_check",
  fail: "failed", failing_before: "not_proven",
  // DEEP-CHECK 1220 Issue 3: a result that is not in yet.
  checking: "checking",
});

/** The state a person reads for any internal proof state; an unknown one reads Not proven (never a false Proven). */
export const shownProofStateOf = (internal: string): ProofShownState => SHOWN_PROOF_STATE_OF[internal] ?? "not_proven";
/** "Proven", "Not proven: no check covers it", "Couldn't check: the test did not run on the change". The reason is Code's own fixed sentence (a leading state word of its own is dropped, so a word is never said twice). */
export function proofShownWords(state: ProofShownState, reason?: string  ): string {
  const word = PROOF_SHOWN_WORDS[state];
  const plain = proofReasonOf(reason);
  return plain === undefined ? word : `${word}: ${plain}`;
}
/** A reason without a state word of its own at its start ("Not proven: no check covers it" is the reason "no check covers it"), or undefined when nothing is left: the row carries the state and the reason apart. */
export function proofReasonOf(words: string | undefined): string | undefined {
  const plain = words?.replace(/^(?:Proven|Not proven|Couldn't check|Failed|Checked, not proven)\s*[:-]\s*/iu, "").trim();
  return plain === undefined || plain === "" ? undefined : plain;
}
/** Every state a person can meet, for a surface that lists them. */
export const PROOF_SHOWN_ORDER: readonly ProofShownState[] = PROOF_SHOWN_STATES;

/** The proof level in the four words (a partly proven task and a task whose checks all ran clean are both Not proven; the reason is the sentence beside it). */
export const PROOF_LEVEL_WORDS: Readonly<Record<ProofLevel, string>> = Object.freeze({
  proven: PROOF_SHOWN_WORDS[shownProofStateOf("proven")], partly_proven: PROOF_SHOWN_WORDS[shownProofStateOf("partly_proven")],
  not_proven: PROOF_SHOWN_WORDS[shownProofStateOf("not_proven")], could_not_run: PROOF_SHOWN_WORDS[shownProofStateOf("could_not_run")],
});

/** HOW a requirement was proven, in the owner's exact words (2026-12-10). Every surface says one of these beside every "Proven". */
export const PROVEN_BY_WORDS: Readonly<Record<ProvenBy, string>> = Object.freeze({
  "browser-signed-in": "Proven: signed-in browser check",
  "browser-signed-in-standin": `Proven: signed-in browser check (${standInProvenByNote(undefined)})`,
  "browser-signed-out": "Proven: browser check (signed out)",
  "test-simulated-sign-in": "Proven: test (sign-in simulated)",
  test: "Proven: test",
  "prompt-check": "Proven: old and new prompt run on the same inputs; old failed, new passed",
  "run-record": "Proven: shown by the run",
  "file-read": "Proven: file contents read",
  // A placement requirement's own row names the path (`provenByWordFor` with `placedPaths`: "Proven: the change adds test/clamp.test.js"); this is the line for a surface that says how without the row.
  "change-files": "Proven: the change adds the file it names",
});

/** How one method reads for these requirements: a stand-in sign-in names the service when the requirements agree on one (read from the record's `signIn`), else says "the sign-in service". */
export function provenByWordFor(method: ProvenBy, requirements: readonly (Pick<ProofRequirement, "signIn"> & Partial<Pick<ProofRequirement, "placedPaths" | "placedEdited">>)[] = []): string {
  if (method === "change-files") {
    // One requirement's own paths (owner wording 12-20); several requirements, or none named, say the fixed line.
    const paths = requirements.length === 1 ? (requirements[0]!.placedPaths ?? []) : [];
    return paths.length === 0 ? PROVEN_BY_WORDS[method] : placementProofWords(requirements[0]!.placedEdited === true ? "placement_edited" : "placement_added", paths);
  }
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
  const labelOf = (kind: RequirementEvidenceKind): ProvenBy => ({
    test: facts.simulatedSignIn === true ? "test-simulated-sign-in" : "test", scenario: facts.scenarioSignedIn === true ? "browser-signed-in" : "browser-signed-out", page: "browser-signed-out", prompt: "prompt-check", run: "run-record", change: "change-files",
    signed_in: facts.signedInStandIn === true ? "browser-signed-in-standin" : "browser-signed-in",
  } as const satisfies Record<RequirementEvidenceKind, ProvenBy>)[kind];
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
 * The sentence about the requirements: "Proven: 2 of 2 requirements.", "Not proven: 1 of 3 requirements proven. No check covers 2 requirements.", "Not proven: no check covers 2 requirements." It never says "passed" and
 * never says "proven" with a number that is not the count of proven requirements, because both come from `proofCounts`.
 */
export function proofRequirementsSentence(proof: ProofSummary): string {
  const consistent = consistentProof(proof);
  const counts = proofCounts(consistent);
  // DEEP-CHECK 1220 Issue 3: results still coming in are said as that, never "Couldn't check". A failure is final and wins: a failed check or a failed requirement is never hidden behind "Checking".
  const checking = checkingSentence(consistent);
  if (checking !== undefined && checkCounts(consistent).fail === 0 && proofShownCounts(consistent).failed === 0) return checking;
  if (consistent.level === "could_not_run") return counts.total === 0 ? "Couldn't check: no check could run." : `Couldn't check: no check could run for ${counts.total} ${noun(counts.total)}.`;
  if (counts.total === 0) return "Not proven: the plan names no requirement to prove.";
  if (consistent.level === "proven") return `Proven: ${counts.proven} of ${counts.total} ${noun(counts.total)}.`;
  // Only implementation details are not proven (owner 2026-12-14, `onlyDetailsUnproven`): the merge card says "Ready to merge", so this line says the same count in the card's words, never "Not proven: 1 of 2 requirements proven" beside it.
  const details = onlyDetailsUnproven(consistent);
  if (details !== undefined) return `Proven: ${details.proven} of ${details.total} ${behaviours(details.total)} (${detailsNotProvenWords(details.details)}).`;
  // A partly proven task says "Not proven: 1 of 3 requirements proven."; "Not proven" (nothing proven) goes straight to what is missing, so the words never say "Not proven: 0 of 2 ... Not proven: no check covers 2".
  if (consistent.level === "partly_proven") return [`${PROOF_SHOWN_WORDS.not_proven}: ${counts.proven} of ${counts.total} ${noun(counts.total)} proven.`, ...missingWords(counts).map(lowerLead)].join(" ");
  // A failed check: nothing is "Proven" beside it, whatever else has passing evidence.
  if (checkCounts(consistent).fail > 0) {
    const passing = counts.proven > 0 ? [`${counts.proven} of ${counts.total} ${noun(counts.total)} had passing evidence.`] : [];
    return [`${PROOF_SHOWN_WORDS.failed}: a check failed.`, ...passing, ...missingWords(counts).map(lowerLead)].join(" ");
  }
  return missingWords(counts).join(" ");
}

/**
 * "Still checking: results for 6 of 8 requirements; 4 proven." (`stillCheckingWords`, the one form every surface builds) while any requirement's result is not in yet (`proofShownCounts().checking`); undefined when every result is in. Fixed words and numbers.
 */
export function checkingSentence(proof: ProofSummary): string | undefined {
  const counts = proofShownCounts(proof);
  const checking = counts.checking ?? 0;
  if (checking === 0) return undefined;
  return `${stillCheckingWords(counts.total - checking, counts.total)}${counts.proven > 0 ? `; ${String(counts.proven)} proven` : ""}.`;
}

/** The one form of "results are still coming in" (owner wording 12-20): "Still checking: results for 6 of 8 requirements". The sentence, the count line and the safe sentence all build it here. */
export const stillCheckingWords = (arrived: number, total: number): string => `Still checking: results for ${String(arrived)} of ${lines(total)}`;

/** A missing-words sentence without its own leading "Not proven:", for after a sentence that already says the state ("Not proven: 1 of 3 requirements proven. No check covers 2 requirements."). */
const lowerLead = (words: string): string => words.replace(/^Not proven: (.)/u, (_all, first: string) => first.toUpperCase());

/** What is missing, in words: the requirements no check covers, then the ones a check ran for and did not prove. */
function missingWords(counts: ProofCounts): string[] {
  const parts: string[] = [];
  if (counts.notChecked > 0) parts.push(`Not proven: no check covers ${counts.notChecked} ${noun(counts.notChecked)}.`);
  if (counts.notProven > 0) parts.push(counts.notChecked > 0 ? `${counts.notProven} ${noun(counts.notProven)} ${counts.notProven === 1 ? "was" : "were"} checked but not proven.` : `Not proven: ${counts.notProven} ${noun(counts.notProven)} ${counts.notProven === 1 ? "was" : "were"} checked but not proven.`);
  if (counts.pictureOnly > 0) parts.push(counts.pictureOnly === 1 ? "1 requirement has a picture attached, but no check asserts it." : `${counts.pictureOnly} requirements have a picture attached, but no check asserts them.`);
  return parts;
}

/**
 * The notes beside verdicts that did not change them ("the page check couldn't run: the app did not start"), as one sentence for a one-line surface (Slack, Linear, the GitHub check, the merge box): the distinct notes, the first three, then a count of the rest.
 * Undefined when no requirement carries one. A note never turns a verdict: the requirements sentence beside it still says what is proven.
 */
export function proofNotesSentence(proof: ProofSummary): string | undefined {
  const notes = [...new Set([...consistentProof(proof).requirements.flatMap((requirement) => requirement.notes ?? []), ...proof.checks.flatMap((check) => check.notes ?? [])])];
  if (notes.length === 0) return undefined;
  const shown = notes.slice(0, 3).map((note) => note.replace(/\.$/u, ""));
  return `Note: ${shown.join("; ")}${notes.length > 3 ? `; and ${String(notes.length - 3)} more` : ""}.`;
}

/** The one-line summary of the checks: "Checks: 4 passed, 1 already failing before this change, 1 failed, 1 couldn't run." Nothing for a record with no check. With no requirement proven, passed checks read "3 checks ran, but none of them proves a requirement." (the requirements sentence beside it says Not proven) */
export function proofChecksSentence(proof: ProofSummary): string | undefined {
  if (proof.checks.length === 0) return undefined;
  const counts = checkCounts(proof);
  const rest = [
    ...(counts.failing_before > 0 ? [`${counts.failing_before} already failing before this change`] : []),
    ...(counts.fail > 0 ? [`${counts.fail} failed`] : []),
    ...(counts.could_not_run > 0 ? [`${counts.could_not_run} couldn't run`] : []),
  ];
  // "Passed" never stands beside "0 proven": when no requirement is proven, the checks that ran are said to prove nothing (the one sentence every surface uses).
  if (counts.pass > 0 && proofCounts(proof).proven === 0) {
    const clean = counts.pass === 1 ? "1 check ran, but it does not prove a requirement." : `${counts.pass} checks ran, but none of them proves a requirement.`;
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
  // PROMPT-CHECKS (finish b): the AI behaviour checks' own one-line verdict, from the same record, last.
  return [proofRequirementsSentence(proof), ...provenByWordsOf(methods), ...(proofNotesSentence(proof) === undefined ? [] : [proofNotesSentence(proof)!]), ...(proof.aiBehaviour === undefined ? [] : [proof.aiBehaviour])].join(" ");
}

/** The proof in one line, for a list row, a Slack or Linear message and the GitHub check: the requirements sentence, which checks proved them, then the checks sentence when there is one. */
export function proofLine(proof: ProofSummary): string {
  return [proofRequirementsSentence(proof), provedByWords(proof), proofChecksSentence(proof), proofNotesSentence(proof)].filter((part): part is string => part !== undefined).join(" ");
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
  // Only implementation details are not proven: the box is Ready to merge, so it says so and offers no "Ask for more checks" (the same counts as the card's headline).
  const details = onlyDetailsUnproven(consistent);
  if (details !== undefined) return { sentence: `Proven ${details.proven} of ${details.total} ${behaviours(details.total)} (${detailsNotProvenWords(details.details)})`, canAskForChecks: false };
  return { sentence: proofRequirementsSentence(consistent), canAskForChecks: true };
}

/** HOW a requirement was proven, short, for after "by" in a count line ("Proven 6 of 8 by test"). The full words stay `PROVEN_BY_WORDS`. */
export const PROVEN_BY_SHORT_WORDS: Readonly<Record<ProvenBy, string>> = Object.freeze({
  "browser-signed-in": "signed-in browser check", "browser-signed-in-standin": "signed-in browser check (stand-in sign-in)", "browser-signed-out": "browser check (signed out)",
  "test-simulated-sign-in": "test (sign-in simulated)", test: "test", "prompt-check": "prompt check", "run-record": "the run", "change-files": "the change's files", "file-read": "reading the file",
});

/**
 * DEEP-CHECK 1220 Issue 3 (for the compact line): the counts in one line with HOW folded into the proven count, so no bare "Proven: test." stands beside it. "Proven 6 of 8 by test · 2 not proven"; while results are still coming in,
 * "Still checking: results for 6 of 8 requirements · 4 proven by test · 2 not proven". No method is named beside a failed check (nothing is "proven by" anything then). Fixed words and numbers.
 */
export function proofCountLine(proof: ProofSummary): string {
  const line = proofCountLineOf(proof);
  return proof.earlierVersion === true && proofShownCounts(proof).total > 0 ? earlierVersionWords(line) : line;
}

/**
 * CW 1220: the counts of a record that belongs to the version a fix round is replacing, said as the earlier version's and not as the task's standing: "Last version: Proven 2 of 6 · 4 couldn't check · building a fix". Fixed words around the
 * counts; the counts themselves are unchanged.
 */
export const earlierVersionWords = (line: string): string => `Last version: ${line} · building a fix`;

function proofCountLineOf(proof: ProofSummary): string {
  const counts = proofShownCounts(proof);
  const checking = counts.checking ?? 0;
  if (counts.total === 0) return "No requirement to prove";
  const methods = checkCounts(proof).fail > 0 ? [] : distinctProvenBy(consistentProof(proof).requirements.flatMap((requirement) => (requirement.status === "proven" && requirement.provenBy !== undefined ? [requirement.provenBy] : [])));
  const by = methods.length === 0 ? "" : ` by ${methods.map((method) => PROVEN_BY_SHORT_WORDS[method]).join(" and ")}`;
  const rest = [
    ...(counts.notProven > 0 ? [`${String(counts.notProven)} not proven`] : []), ...(counts.couldNotCheck > 0 ? [`${String(counts.couldNotCheck)} couldn't check`] : []), ...(counts.failed > 0 ? [`${String(counts.failed)} failed`] : []),
  ];
  if (checking === 0) return [`Proven ${String(counts.proven)} of ${String(counts.total)}${by}`, ...rest].join(" · ");
  return [stillCheckingWords(counts.total - checking, counts.total), ...(counts.proven > 0 ? [`${String(counts.proven)} proven${by}`] : []), ...rest].join(" · ");
}

// ---- the summary box (ONE-PLAN 1210 mock 06): the four counts and the two sentences, from fixed parts

/** The state a requirement row shows: its own `state` when it carries one, else what its status maps to. A requirement made not proven by `consistentProof` reads Not proven, never Proven. */
export const requirementShownState = (requirement: Pick<ProofRequirement, "status" | "state">): ProofShownState => requirement.state ?? shownProofStateOf(requirement.status);

/**
 * The four counts a person reads, over EVERY requirement line of the record (`total` is 3 for 1, 1.1 and 2). A requirement with no own state reads from its status; the record is made consistent first, so a "Proven" with no evidence counts
 * as Not proven. The four always add up to `total`.
 */
export function proofShownCounts(proof: ProofSummary): ProofShownCounts {
  const requirements = consistentProof(proof).requirements;
  const states = requirements.map((requirement) => (requirement.status !== "proven" && requirementShownState(requirement) === "proven" ? "not_proven" : requirementShownState(requirement)));
  const count = (state: ProofShownState): number => states.filter((entry) => entry === state).length;
  // `checking` only when there is one, so a record with every result in reads exactly as it always did.
  return { total: requirements.length, proven: count("proven"), notProven: count("not_proven"), couldNotCheck: count("could_not_check"), failed: count("failed"), ...(count("checking") > 0 ? { checking: count("checking") } : {}) };
}

/**
 * The counts Merge reads (DEEP-CHECK 1220 Issue 3): `proofShownCounts` with the requirements still being checked counted as Couldn't check, exactly as they were counted before Checking existed. A result that is not in yet can never
 * make the merge ask less: it asks the same tick (and a pending review refuses Merge on its own flag), so the merge gate does not move.
 */
export function proofMergeCounts(proof: ProofSummary): ProofShownCounts {
  const { checking, ...counts } = proofShownCounts(proof);
  return { ...counts, couldNotCheck: counts.couldNotCheck + (checking ?? 0) };
}

/**
 * Whether a requirement row does not decide the merge (owner 2026-12-14): an implementation detail its parent's decision left out (the record's structural `implementationDetail`, never the note's words), that reads Not proven or
 * Couldn't check. A row that failed, is proven, or waits on a test review (its own refusal) always decides; so does any row without the flag.
 */
export const detailNotDeciding = (requirement: Pick<ProofRequirement, "status" | "state" | "implementationDetail" | "reviewPending">): boolean => {
  const shown = requirementShownState(requirement);
  return requirement.implementationDetail === true && requirement.status !== "proven" && requirement.reviewPending !== true && (shown === "not_proven" || shown === "could_not_check");
};

/**
 * The counts that decide the merge: `proofShownCounts` without the implementation-detail rows that do not decide it (`detailNotDeciding`), and how many those are (`detailsNotProven`). The ONE reading both the merge ask (the card) and
 * the merge standing (the door, the tick, the merge core) take, so they cannot disagree. Every row still reads its own state on the page; only what Merge asks changes.
 */
export function mergeDecidingCounts(proof: ProofSummary): ProofShownCounts & { detailsNotProven: number; detailIds: string[] } {
  const shown = proofMergeCounts(proof);
  const details = consistentProof(proof).requirements.filter(detailNotDeciding);
  const notProven = details.filter((requirement) => requirementShownState(requirement) === "not_proven").length;
  const couldNotCheck = details.filter((requirement) => requirementShownState(requirement) === "could_not_check").length;
  return { total: shown.total - details.length, proven: shown.proven, notProven: shown.notProven - notProven, couldNotCheck: shown.couldNotCheck - couldNotCheck, failed: shown.failed, detailsNotProven: details.length, detailIds: details.map((requirement) => requirement.id) };
}

/** The words that say why a check gave no verdict on the change because it failed the same way before it. */
export const ALREADY_FAILING_WORDS = "already failing before this change";

/** One line for a check that gave no verdict, in the words the checks sentence uses: "The test suite couldn't run (missing DATABASE_URL)." or "The test suite was already failing before this change." Redacted: the merge card is read by every decider. */
const noVerdictCheckWords = (check: ProofCheck): string => {
  const why = check.result === "could_not_run" && check.reason !== undefined ? ` (${check.reason.replace(/\.$/u, "")})` : "";
  return redactText(`${check.name} ${check.result === "could_not_run" ? "couldn't run" : `was ${ALREADY_FAILING_WORDS}`}${why}.`);
};

/**
 * What Merge asks of a proof: the requirements that "Couldn't check", the requirements that read "Not proven" (the same tick, owner 2026-12-13) and the failures (requirements that read "Failed" plus the checks that failed: the box says "Not safe to merge yet" for either, so Merge needs a reason for either).
 * In a repo with no CI (`noCi`) Rovara's own checks are the only testing, so a check that couldn't run or was already failing, and that no requirement lists, is named too (`uncheckedChecks`, one line each) and asks the same tick.
 * The one function the task view, the action door and the merge core's own read all use, so none counts differently.
 */
export function mergeProofStandingOf(proof: ProofSummary, options: { noCi?: boolean | undefined } = {}): MergeProofStanding {
  // The implementation-detail rule (owner 2026-12-14): read with the detail rows left out (`mergeDecidingCounts`), a proof whose standing then asks NOTHING (no tick, no reason, no pending review) is ready, and says how many details are not proven.
  // Anything else is read exactly as before, every row counted: a detail beside a couldn't-check behaviour, a check with no result or a failure asks what it always asked, details included in the count.
  const deciding = mergeDecidingCounts(proof);
  if (deciding.detailsNotProven > 0 && deciding.total > 0) {
    const ready = standingOfCounts(proof, deciding, options, true);
    if (uncheckedCount(ready) === 0 && ready.failed === 0 && (ready.reviewPending ?? 0) === 0) return { ...ready, detailsNotProven: deciding.detailsNotProven, detailIds: deciding.detailIds.slice(0, MERGE_DETAIL_IDS_MAX) };
  }
  return standingOfCounts(proof, proofMergeCounts(proof), options);
}

/** The standing for these requirement counts (`mergeProofStandingOf`): the checks, the no-CI lines, the pending reviews and the gaps are read from the record. */
function standingOfCounts(proof: ProofSummary, counts: ProofShownCounts, options: { noCi?: boolean | undefined }, detailsLeftOut = false): MergeProofStanding {
  const ids = uncheckedIdsOf(proof, detailsLeftOut);
  const checks = checkCounts(proof).fail;
  const unchecked = options.noCi === true ? proof.checks.filter((check) => check.coversNoRequirement === true && (check.result === "could_not_run" || check.result === "failing_before")).map(noVerdictCheckWords) : [];
  // The merge gate (owner 2026-12-13): the merge ask table says "Review needed" in three more cases, and each asks the same tick: the plan names no requirement; every requirement is proven but a check gave no result (the no-CI ones already ride as
  // `uncheckedChecks`, so only the others are added); and (in `NO_PROOF_RECORD_STANDING`) no record at all. A requirement not proven or couldn't be checked already asks it, so those two are only added where every requirement is proven.
  // Where something failed the table says "Not safe to merge yet" (not "Review needed") and the person's reason is what Merge asks, so neither gap is added there.
  const allProven = counts.proven === counts.total && counts.failed + checks === 0;
  const noResult = allProven ? Math.max(0, noResultCheckCount(proof) - unchecked.length) : 0;
  const pending = reviewPendingCount(proof);
  const pictures = pending > 0 ? picturePendingCount(proof) : 0;
  const measures = pending > 0 ? measurePendingCount(proof) : 0;
  return {
    couldNotCheck: counts.couldNotCheck, ...(counts.notProven > 0 ? { notProvenCount: counts.notProven } : {}), failed: counts.failed + checks, ...(checks > 0 ? { failedChecks: checks } : {}), ...(unchecked.length > 0 ? { uncheckedChecks: unchecked } : {}),
    ...(pending > 0 ? { reviewPending: pending } : {}), ...(pictures > 0 ? { picturePending: pictures } : {}), ...(measures > 0 ? { measurePending: measures } : {}), ...(counts.total === 0 && counts.failed + checks === 0 ? { noRequirements: true as const } : {}), ...(noResult > 0 ? { noResultChecks: noResult } : {}),
    ...(ids.length > 0 ? { uncheckedIds: ids } : {}),
  };
}

/**
 * OP-REPOS 1225: the ids of the requirements the tick accepts, sorted: those that read "Couldn't check" (a requirement still being checked counts as one, as `proofMergeCounts` counts it) and those that read "Not proven" (a requirement that
 * is not proven but is shown Proven reads Not proven). `detailsLeftOut`: the implementation details that do not decide the merge are not among them (`detailNotDeciding`), as they are not among the counts.
 */
function uncheckedIdsOf(proof: ProofSummary, detailsLeftOut: boolean): string[] {
  const rows = consistentProof(proof).requirements.filter((requirement) => {
    if (detailsLeftOut && detailNotDeciding(requirement)) return false;
    const shown = requirement.status !== "proven" && requirementShownState(requirement) === "proven" ? "not_proven" : requirementShownState(requirement);
    return shown === "could_not_check" || shown === "not_proven" || shown === "checking";
  });
  return [...new Set(rows.map((requirement) => requirement.id))].sort();
}

/** How many checks gave no result (could not run, or were already failing before the change): the checks the merge ask table counts as "gave no result". */
export function noResultCheckCount(proof: ProofSummary): number {
  const counts = checkCounts(proof);
  return counts.could_not_run + counts.failing_before;
}

/**
 * How many requirements wait on the independent review of Rovara's test: a requirement not proven that carries the record's structural flag (`ProofRequirement.reviewPending`, set from the rule's reason `review_not_asked`), so a rewording of the
 * displayed sentence never switches the merge refusal off. A record an older Code wrote has no flag: there the review's own "being asked" sentence, as that Code wrote it, still counts. The fallback can only add a refusal, never remove one.
 */
export function reviewPendingCount(proof: ProofSummary): number {
  const asked = TEST_REQUIREMENT_WORDS.review_not_asked;
  return consistentProof(proof).requirements.filter((requirement) => requirement.status !== "proven" && (requirement.reviewPending === true || requirement.reason?.trim().replace(/\.$/u, "") === asked)).length;
}

/** BV9W: how many requirements wait only on the review of their browser (measure) checks (`ProofRequirement.measurePending`, never without `reviewPending`): a subset of `reviewPendingCount`, read only for the words. */
export function measurePendingCount(proof: ProofSummary): number {
  return consistentProof(proof).requirements.filter((requirement) => requirement.status !== "proven" && requirement.reviewPending === true && requirement.measurePending === true).length;
}

/** BV9P: how many requirements wait only on the picture check (`ProofRequirement.picturePending`, never without `reviewPending`): a subset of `reviewPendingCount`, read only for the words. */
export function picturePendingCount(proof: ProofSummary): number {
  return consistentProof(proof).requirements.filter((requirement) => requirement.status !== "proven" && requirement.reviewPending === true && requirement.picturePending === true).length;
}

const lines = (count: number): string => `${String(count)} ${count === 1 ? "requirement" : "requirements"}`;

/** "5 files changed in 2 repositories (+40, -12)", or nothing when the record has no candidate. Fixed words and numbers. */
export function proofChangedSentence(proof: Pick<ProofSummary, "candidate">): string | undefined {
  const candidate = proof.candidate;
  if (candidate === undefined) return undefined;
  const repositories = candidate.repos.length;
  return `${String(candidate.files)} ${candidate.files === 1 ? "file" : "files"} changed${repositories === 0 ? "" : ` in ${String(repositories)} ${repositories === 1 ? "repository" : "repositories"}`} (+${String(candidate.plus)}, -${String(candidate.minus)}).`;
}

/**
 * Why the change is, or is not, safe to merge, in one or two sentences built from the counts and the checks, never from a model. `safe`: every requirement proven and every check gave a verdict that is not a failure: "Safe to merge" never
 * stands beside a tick (Merge asks none then, except in a repo with no CI, where a check that gave no verdict asks one, and that is `check`). `blocked`: a requirement or a check failed (Merge then needs the person's reason). `check`: nothing
 * failed, but something is not proven, could not be checked or gave no verdict, so the person looks first (Merge then needs their yes: one tick for all of it).
 */
export function proofSafeSentence(proof: ProofSummary): { tone: ProofSummaryLine["tone"]; sentence: string } {
  const counts = proofShownCounts(proof);
  const checksFailed = checkCounts(proof).fail;
  if (counts.failed > 0 || checksFailed > 0) {
    const what = [counts.failed > 0 ? `${lines(counts.failed)} failed` : undefined, checksFailed > 0 ? `${String(checksFailed)} ${checksFailed === 1 ? "check" : "checks"} failed` : undefined].filter((part): part is string => part !== undefined).join(" and ");
    return { tone: "blocked", sentence: `Not safe to merge yet: ${what}.` };
  }
  if (counts.total === 0) return { tone: "check", sentence: "Look before you merge: the plan names no requirement, so nothing was proven." };
  // DEEP-CHECK 1220 Issue 3: results still coming in: never "safe", never "couldn't be checked".
  if ((counts.checking ?? 0) > 0) return { tone: "check", sentence: `${stillCheckingWords(counts.total - counts.checking!, counts.total)}. Wait for the rest before you merge.` };
  // A check that gave no verdict (it couldn't run, or was already failing) is no pass: never "Safe to merge" beside it, whatever a repo with CI does about it at Merge.
  if (counts.proven === counts.total) return allProvenSentence(proof, counts.total);
  const onlyDetails = onlyDetailsSentence(proof);
  if (onlyDetails !== undefined) return onlyDetails;
  return { tone: "check", sentence: `Look before you merge: ${String(counts.proven)} of ${lines(counts.total)} proven; ${unprovenParts(counts)}.` };
}

const behaviours = (count: number): string => (count === 1 ? "behaviour" : "behaviours");
/** "1 implementation detail not proven": the card headline's, the box's and every line's words for the details a merge does not wait on. */
const detailsNotProvenWords = (details: number): string => `${String(details)} implementation ${details === 1 ? "detail" : "details"} not proven`;

/** "1 of 1 behaviour proven (1 implementation detail not proven)": the count the merge card's headline, the pull request description's Proven line and its heading say for `onlyDetailsUnproven`. */
export const behavioursProvenWords = (only: { proven: number; total: number; details: number }): string => `${String(only.proven)} of ${String(only.total)} ${behaviours(only.total)} proven (${detailsNotProvenWords(only.details)})`;

/**
 * Whether the only requirements not proven are implementation details that do not decide the merge, and nothing else keeps the pull request from "Ready to merge" (owner 2026-12-14): every other requirement proven, no check failed
 * or gave no result, no test review pending. The ONE test every wording surface takes (the card headline, the summary box, the Check title, `proofRequirementsSentence`, `mergeBoxProofWords`), the same ready reading as `mergeProofStandingOf`. Undefined otherwise.
 */
export function onlyDetailsUnproven(proof: ProofSummary): { proven: number; total: number; details: number } | undefined {
  const deciding = mergeDecidingCounts(proof);
  if (deciding.detailsNotProven === 0 || deciding.total === 0 || deciding.proven !== deciding.total) return undefined;
  if (noResultCheckCount(proof) > 0 || checkCounts(proof).fail > 0 || reviewPendingCount(proof) > 0) return undefined;
  return { proven: deciding.proven, total: deciding.total, details: deciding.detailsNotProven };
}

/** Only implementation details are not proven and every check gave a verdict (owner 2026-12-14): the box says what the merge card says. Undefined otherwise. */
function onlyDetailsSentence(proof: ProofSummary): { tone: ProofSummaryLine["tone"]; sentence: string } | undefined {
  const only = onlyDetailsUnproven(proof);
  if (only === undefined) return undefined;
  return { tone: "safe", sentence: `Safe to merge as far as Rovara can check: all ${String(only.total)} ${behaviours(only.total)} proven and no check failed (${detailsNotProvenWords(only.details)}).` };
}

/** Every requirement is proven and no check failed: safe, unless a check gave no verdict (it couldn't run, or was already failing), which asks a look. */
function allProvenSentence(proof: ProofSummary, total: number): { tone: ProofSummaryLine["tone"]; sentence: string } {
  const counts = checkCounts(proof);
  const noVerdict = counts.could_not_run + counts.failing_before;
  if (noVerdict > 0) return { tone: "check", sentence: `Look before you merge: all ${lines(total)} proven, but ${String(noVerdict)} ${noVerdict === 1 ? "check" : "checks"} gave no result.` };
  return { tone: "safe", sentence: `Safe to merge as far as Rovara can check: all ${lines(total)} proven and no check failed.` };
}

/** "2 couldn't be checked and 1 is not proven": what keeps a record from all-proven, in the counts' own words. */
function unprovenParts(counts: ProofShownCounts): string {
  return [counts.couldNotCheck > 0 ? `${String(counts.couldNotCheck)} couldn't be checked` : undefined, counts.notProven > 0 ? `${String(counts.notProven)} ${counts.notProven === 1 ? "is" : "are"} not proven` : undefined].filter((part): part is string => part !== undefined).join(" and ");
}

/** The summary box of a record: counts, what changed (when the record knows) and why it is or is not safe. Pure; the same record always gives the same box. */
export function proofSummaryLineOf(proof: ProofSummary): ProofSummaryLine {
  const changed = proofChangedSentence(proof);
  const safe = proofSafeSentence(proof);
  return { counts: proofShownCounts(proof), ...(changed === undefined ? {} : { changed }), safe: safe.sentence, tone: safe.tone };
}
