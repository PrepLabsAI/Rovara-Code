// Lane L4-C (design pr-redesign.md, sections 2.1 to 2.3 and 4): the verdict of a pull request, as one pure object. It is what the description's heading and six lines, the "Check these before you approve" list and the
// drawers' one-line summaries are written from, and what the "Rovara" Check's text is written from (its title is the gate's own sentence), so every surface says the same words (rule 7).
//
// PURE and browser-safe: no clock (the caller gives `asOf`), no network, no model. It decides what is said where, and the rules below are the reason it exists. A layout puts text on a page; this object decides which facts
// may NOT be left inside a fold. Every rule has a test and a mutant that the test kills (tests/unit/contracts-pr-verdict.test.ts).
//
// Rules this module keeps:
//   V1  The result is never better than the worst row it was made from: a failed or blocked row never reads as "Verified", whatever a Testing view says. Without a Testing view the words are the fixed ones in `VERDICT_RESULT_WORDS`
//       ("Checks passed", never "Verified"): nothing here decides that a task is Verified, only the classifier does. A pass whose checks skipped tests says so in the reply's own words ("Passed, 4 tests skipped",
//       "Not tested: every test was skipped"; TEST-RESULT-HONESTY), also without a Testing view.
//   V2  A requirement is "proven" only when it says so AND no Rovara-made mock, unconfirmed scripted reply or made-up answer stands behind it. `notProvenReason` or a labelled check always wins over `result: "proven"`.
//   V3  Every exception (2.3) is an ITEM, listed above the fold and counted in the heading. Every kind has an owner here and nothing else produces it. A drawer summary only repeats counts and result words.
//   V4  A service the checks used is always named on the "Tested against" line, a quiet one too. A fake is never dropped from the line (only plain real services are ever cut, beyond ten). A fake that is fresh, recorded and made up no
//       answers is quiet (no item), and so is a fake the project's own tests make; every other kind of fake, an emulator, a missing service, a made-up answer and a fallback is an item.
//   V5  The changed files come from the code host. `changed.source: "worker"` is "reported by the worker, not checked": no counts are printed, and it never lowers the risk. Risk that was not judged from the host's file list is HIGH
//       ("treated as high"), whatever level was passed in. The level printed is the one the risk module judged (it already folds evidence in, and only ever raises); this object never lowers it.
//   V6  A fresh pull request's risk says "not judged yet (treated as high)" and counts the unread file list as one thing to check, not two (no separate "Risk is High" item).
//   V7  A second review's "agreed" is said only when the caller says the mode is on (it passes no second review for a shadow one), and only as "no blocking finding". A blocking or missing one is an item.
//   V8  "No flag" is never "no weakening": a "could not compare" line is an item. Nothing is printed as "none".
//   V9  Free text a repository, a person or a model wrote goes through `inertEvidenceText` (redacted, one line, no tag, link, mention or issue key, `<` and `&` as entities). A line the caller says is already inert (`lines`)
//       is still made structural-safe here: control characters out, no `<` (so nothing can close a drawer or open a comment), cut. Summary lines of drawers hold fixed words and counts only.
import { docsFakeOf, docsFakeSupportWords } from "./outside-api-docs.js";
import { NOT_VERIFIED_WORDS, TEST_RESULT_WORDS, skippedResultOf } from "./check-result-notes.js";
import { inertEvidenceText } from "./evidence-inert.js";
import type { EvidenceDependency } from "./evidence.js";
import { EVIDENCE_FALLBACK_REASON_WORDS, EVIDENCE_TIERS } from "./evidence.js";
import { AWS_EMULATOR_ENGINE_VERSION } from "./generated/aws-emulator-services.js";
import type { ProofSummary, ProvenBy } from "./proof-record.js";
import { ALREADY_FAILING_WORDS, behavioursProvenWords, onlyDetailsUnproven, proofChecksSentence, provenByWordsOf } from "./proof-words.js";
import { TESTING_REASON_CLASS, TESTING_REASON_TEXT, TESTING_RESULT_LABELS, type TestingReason, type TestingResult, type TestingRowStatus } from "./verification-result.js";

// ---- inputs

/** A passed row a Rovara-made fake answered that is NOT an approved docs fake: the one case still an item to check. */
const isPlainMadePass = (row: VerdictCheckRow): boolean => row.status === "passed" && row.madeByRovara === true && docsFakeOf(row) === undefined;
const docsSummaryPart = (services: readonly string[]): string[] => (services.length === 0 ? [] : [`${String(services.length)} ${docsFakeSupportWords(services)}`]);
/** The service of an approved docs fake that answered a passed row (owner decision 12-13), as a list of one or none. */
const docsServiceOfPassed = (row: VerdictCheckRow): string[] => { const service = row.status === "passed" ? docsFakeOf(row) : undefined; return service === undefined ? [] : [service]; };

export interface VerdictCheckRow {
  /** Raw text: made inert here. */
  label: string;
  status: TestingRowStatus;
  reason?: TestingReason | undefined;
  passedTests?: number | undefined;
  /** A Rovara-made mock answered this check: it is never counted as a plain pass. */
  madeByRovara?: true | undefined;
  /** With `madeByRovara`: the fake was an APPROVED one drafted from this service's public API docs (owner decision 12-13). It is added evidence, never an item to check, and never lowers the verdict. */
  docsFake?: string | undefined;
  /** Why a check could not run, in Rovara's own plain words; shown as "couldn't run: <detail>". */
  detail?: string | undefined;
}

export type VerdictRequirementResult = "proven" | "passed" | "failed" | "partly_tested" | "not_tested";
/** How a requirement was proven, when its row does not say: a requirement whose every check only read files was proven by reading them, any other by a test. */
const provenByOf = (requirement: Pick<VerdictRequirement, "provenBy" | "readOnly">): ProvenBy => requirement.provenBy ?? (requirement.readOnly === true ? "file-read" : "test");
export interface VerdictRequirement {
  id: string;
  /** Raw text: made inert here. */
  text: string;
  result: VerdictRequirementResult;
  /** `proven` only: how it was proven (owner 2026-12-10). Absent: a plain test, the only way the requirement table itself proves a row. */
  provenBy?: ProvenBy | undefined;
  notProvenReason?: "made_by_rovara" | "agent_replies_unconfirmed" | "agent_replies_disagreed" | "doubted_by_plan_check" | undefined;
  /** Every check that names it only READS files: nothing was run for it. The headline says "Checks ran: 2 of 2 passed (they read files)" ("No tests ran" only when no check ran), or "proven by reading the changed file", never "checks passed" beside "0 proven". */
  readOnly?: true | undefined;
  /** `not_tested` only: every check that names it could not run, so it reads "Not proven (its check couldn't run)", never "not tested". */
  checkCouldNotRun?: true | undefined;
  /** `not_tested` only: every check that names it was already failing before this change, so it gives no verdict on the change: "Not proven (already failing before this change)", never failed and never "not tested". */
  checkAlreadyFailing?: true | undefined;
  /** What the proof record says of a requirement it does not count as proven: its state and reason, the same the task page reads. The count words use them, so the pull request and the task page never give two reasons. */
  shown?: { state: "not_proven" | "could_not_check" | "failed"; reason?: string | undefined } | undefined;
}

export interface VerdictSecondReviewFinding { text: string; file?: string | undefined; line?: number | undefined }
/** Only for a second review in mode `on`. A shadow second review is never passed (rule V7). */
export type VerdictSecondReview =
  | { state: "agreed" }
  | { state: "blocking"; count: number; model?: string | undefined; findings: readonly VerdictSecondReviewFinding[] }
  | { state: "did_not_run"; /** Fixed words from the second-review module (already inert). */ reasonLine: string };

export interface VerdictAcceptedFinding { role: "CRITIC" | "SECURITY"; text: string; reason: string; by?: string | undefined }

export interface VerdictEval {
  label: "Improved on eval" | "No regression measured" | "Worse on eval" | "Not run";
  /** The change touched a prompt. */
  promptChanged: boolean;
}

/**
 * L4-EVP: the change touches likely-AI code (a prompt location the project confirmed, or code that names a model SDK) and no eval ran. Never silent, and advisory: it is a thing to check, never a held draft or a red Check.
 * `reason`: `no_eval_configured` (the project has no eval), `not_a_prompt_change` (the AI code changed but no confirmed prompt location did, or no eval call used the changed prompt), `not_connected` (the eval cannot run on this install:
 * spend not approved or no model meter), `other` (the eval was asked for and said why it did not run, in `detail`: a fixed sentence of the eval's own).
 */
export const NO_EVAL_REASONS = ["no_eval_configured", "not_a_prompt_change", "not_connected", "other"] as const;
export type NoEvalReason = (typeof NO_EVAL_REASONS)[number];
export const NO_EVAL_TITLE = "No eval ran for this change.";
export const NO_EVAL_WORDS: Readonly<Record<Exclude<NoEvalReason, "other">, string>> = {
  no_eval_configured: "Reason: this project has no AI eval set up, so AI quality was not measured.",
  not_a_prompt_change: "Reason: it touches AI code, but not a prompt location the project confirmed, so Rovara did not ask for the eval. Add the prompt's location in setup if a prompt lives here.",
  not_connected: "Reason: the eval is not connected on this install, or its spend is not approved, so AI quality was not measured.",
};
export interface VerdictNoEval { reason: NoEvalReason; /** `other` only: the eval's own fixed sentence (made inert here). */ detail?: string | undefined }

export interface PrVerdictInput {
  /** The date of the pull request (ISO), for the age of a recorded fake. */
  asOf: string;
  /**
   * ONE-PLAN 1210 (PLAN.md 5.5): the task's proof record. The Proven line then ends with the record's own checks sentence ("Checks: 3 passed, 1 already failing before this change."), the words the task page, Slack and Linear
   * say, so a check that failed before the change reads the same in the description as everywhere else. Absent: the line is what it was.
   */
  proof?: ProofSummary | undefined;
  /** The Testing view's result, when the task has one. Absent: the fixed words of a task with no classified result (rule V1). */
  testing?: { result: TestingResult; reasons?: readonly TestingReason[] | undefined } | undefined;
  checks: readonly VerdictCheckRow[];
  /** A selected check ran the project's code (not only read a file) and gave a result: the headline never says the checks only read files then (2.9). */
  checksRanCode?: true | undefined;
  /** TEST-RESULT-HONESTY: what the passing checks' own output said about skipped tests. Read only when the task has no Testing view (a Testing view says it in its own words). */
  testResult?: { skipped: number; allSkipped: boolean } | undefined;
  /** No automated check applied, and why (raw text). The task was reviewed only. */
  reviewOnly?: { why?: string | undefined } | undefined;
  /** Review only, but Rovara reran the tests the builder found and ran: the sentence that says what the rerun showed (its commands are the check rows). The Proven line starts with it. */
  rerun?: string | undefined;
  /** Absent: the task has no approved plan with requirements. */
  requirements?: readonly VerdictRequirement[] | undefined;
  /** The plan's "Not changing" items, counted beside the requirements (the plan card lists them too): how many a passing check covers, and how many a failing check covers. Said on the Proven line only when a check covers at least one. */
  notChanging?: { total: number; checked: number; failed: number } | undefined;
  /** The task has an approved plan, but its requirements are not linked to checks (no requirement table): the Proven line then says that, never "no requirements". */
  planRecorded?: true | undefined;
  /** The requirement table could not be rebuilt in time for this code: its results are not known yet (never read as "no requirements"). */
  requirementsPending?: true | undefined;
  /** What the plan or the evidence says was not tested beyond the requirements' own rows: a planned browser or API scenario that did not run, a check that could not run, a mocked service no dependency row explains. Raw text, made inert here. */
  notTested?: readonly { kind: "scenario" | "check" | "mocked_service"; text: string }[] | undefined;
  /** What the checks ran against; absent: nothing was recorded. */
  dependencies?: readonly EvidenceDependency[] | undefined;
  /** Where the checks ran: one of the pack's fixed tiers. Any other value is ignored (a drawer summary holds fixed words only). */
  testedIn?: (typeof EVIDENCE_TIERS)[number] | undefined;
  changed?: { source: "host" | "worker"; files: number; added?: number | undefined; removed?: number | undefined; uncounted?: number | undefined; complete: boolean; testsAdded?: number | undefined; codeChanged: boolean } | undefined;
  risk: { level: "low" | "medium" | "high"; /** Already-inert, fixed-vocabulary reasons from the risk module. */ reasons: readonly string[]; /** Judged from the host's list of changed files. */ judged: boolean };
  /** Lines already made inert by their modules (weakening and flags words, from contracts `weakeningLines` and `notComparedLines`). */
  weakening?: { weaker: readonly string[]; flags: readonly string[]; notCompared: readonly string[] } | undefined;
  reviews: {
    code: "passed" | "passed_after_accepted"; security: "passed" | "passed_after_accepted";
    accepted: readonly VerdictAcceptedFinding[]; partialDiff: boolean; sameModel: boolean;
    /** No silent weak gate: the reviews whose model is not rated "full" for its job, each with its plain sentence (already inert). Their findings were notes and nothing blocked; absent when every review's model may block. */
    notesOnly?: readonly { role: "code" | "security"; line: string }[] | undefined;
  };
  secondReview?: VerdictSecondReview | undefined;
  evalCheck?: VerdictEval | undefined;
  /** L4-EVP: AI code was touched and no eval ran (see `NO_EVAL_REASONS`). Absent: today's verdict, byte for byte. */
  noEval?: VerdictNoEval | undefined;
  /** Lines already inert from the merge-order module. */
  mergeOrder?: readonly string[] | undefined;
  /** Tests that failed once and passed on the round's rerun: a failure that was set aside is never only in a fold. */
  flakyReruns?: number | undefined;
  /** How many pages the browser evidence covered, and the lines (already inert) about a page or the run that did not run, was not shown, kept no video or had console errors. Absent: no browser evidence ran. */
  browser?: { pages: number; problems: readonly string[] } | undefined;
  used?: { lessons: number; wikiPages: number } | undefined;
}

// ---- outputs

export const PR_EXCEPTION_KINDS = [
  "review_only", "check_failed", "check_blocked", "check_not_run", "check_already_failing", "check_made_by_rovara", "testing_reason",
  "requirements_pending", "other_not_tested", "requirement_failed", "requirement_partly_tested", "requirement_not_tested", "requirement_not_proven", "code_without_tests",
  "service_not_available", "service_made_by_rovara", "service_hand_written", "service_made_up_answers", "service_fell_back", "service_emulated", "service_old_fake", "service_spec_check",
  "tests_weaker", "weakening_not_compared", "flagged_files",
  "finding_accepted", "second_review_blocking", "second_review_not_run", "reviews_partial", "review_same_model", "review_notes_only",
  "flaky_rerun", "browser_problem", "eval_worse", "eval_prompt_without_run", "eval_no_run", "files_incomplete", "files_not_read", "merge_order",
] as const;
export type PrExceptionKind = (typeof PR_EXCEPTION_KINDS)[number];

export interface PrVerdictItem {
  kind: PrExceptionKind;
  /** Fixed words, bold in the page. */
  title: string;
  /** One inert line after the title; may be empty. */
  detail: string;
  /** Further inert lines (at most 10), shown as a sub-list. */
  lines: string[];
}

export const VERDICT_RESULT_WORDS = {
  // G1204-100: the description is written once, when the pull request opens, and the "Rovara" Check is still running then (it waits for the project's CI and any full suite). So the heading says whose checks passed
  // (Rovara's own, in its sandbox), never a bare "Checks passed" that a reader takes for the whole gate. The Check says the gate's own state in its own title and text (rovara-check.ts).
  checks_passed: "Rovara's checks passed", checks_not_tested: TEST_RESULT_WORDS.allSkipped, checks_failed: "Checks failed", checks_could_not_run: "Checks couldn't run", checks_incomplete: "Some checks did not run", no_checks: "No checks recorded", review_only: "Not verified: no tests ran",
} as const;
export type VerdictResultKind = TestingResult | keyof typeof VERDICT_RESULT_WORDS;

export interface PrVerdict {
  /** Which result the heading says; the one an automatic reader (the Check) switches on. */
  resultKind: VerdictResultKind;
  result: string;
  /** The level printed: `high` whenever it was not judged from the host. */
  riskLevel: "low" | "medium" | "high";
  riskJudged: boolean;
  riskPhrase: string;
  count: number;
  /** The heading's text without the markdown: `Verified · Low risk · nothing extra to check`. */
  heading: string;
  /** The six lines, each inert, without their bold labels. `risk` has the reasons after the first line. */
  lines: { changed: string; proven: string; testedAgainst: string; reviews: string; risk: string[]; needsYou: string };
  items: PrVerdictItem[];
  /** One-line summaries of the folded sections: fixed words and counts only. A section with nothing to say is absent. */
  drawers: { requirements?: string; checks: string; setup: string; reviews: string; screenshots?: string; used?: string };
}

// ---- text

const LINE_MAX = 300;
const LIST_MAX = 10;
const RISK_WORDS = { low: "Low", medium: "Medium", high: "High" } as const;
const OLD_FAKE_DAYS = 90;

/** Raw text a repository, person or model wrote: made inert (rule V9). */
const raw = (text: string, max = 120): string => inertEvidenceText(text, max);
/**
 * A line a module already made inert (it holds `&amp;`, `&lt;` and zero-width joiners, which are read back first so none turns into a space): made inert again WITHOUT escaping its entities a second time. The entities are read back first, so a line that was already inert comes out the
 * same, and a line that was not (a caller's mistake) is made inert here, so nothing can open a tag, a link, a mention or a block whoever wrote the line.
 */
function safeLine(text: string, max = LINE_MAX): string {
  // `inertEvidenceText` also breaks anything shaped like an issue key (`V1-2`, `node-22`, `SHA-256`), which is right for a name but would change the technical words of a line a module made inert already (a path, a risk reason). A Linear
  // closing word before a real key is the layout's own seal (`sealLinearText`, over the whole block), so only that one rule is not repeated here.
  return inertEvidenceText(text.replaceAll("\u200D", "").replaceAll("&lt;", "<").replaceAll("&amp;", "&"), max).replace(/\b([A-Za-z][A-Za-z0-9]{0,9})-\u200D(?=\d)/gu, "$1-");
}
/** A count as a whole number: anything else (NaN, a fraction, a negative, infinity) is read as 0 where it is only printed. Where a count decides whether to say something, `some` fails closed instead. */
const whole = (count: number | undefined): number => (typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : 0);
/** Whether a count says "some": anything that is not a whole 0 is some (a count that cannot be read is never read as none). */
const some = (count: number | undefined): boolean => count !== undefined && !(Number.isInteger(count) && count === 0);
const plural = (count: number, one: string, many = `${one}s`): string => `${whole(count)} ${whole(count) === 1 ? one : many}`;
const number = (count: number): string => whole(count).toLocaleString("en-US");
/** At most `LIST_MAX` entries, then a count. */
function bounded(entries: readonly string[]): string[] {
  return entries.length <= LIST_MAX ? [...entries] : [...entries.slice(0, LIST_MAX), `and ${entries.length - LIST_MAX} more`];
}

// ---- the result (rule V1)

const SEVERITY: Record<TestingResult, number> = { verified: 0, partially_verified: 1, blocked_by_environment: 2, code_failed: 3 };
const RESULT_OF_SEVERITY: TestingResult[] = ["verified", "partially_verified", "blocked_by_environment", "code_failed"];

/** The worst result any row alone allows. */
function rowsResult(rows: readonly VerdictCheckRow[]): TestingResult {
  let worst = 0;
  for (const row of rows) {
    const severity = row.status === "failed" ? 3 : row.status === "blocked" ? 2 : row.status === "passed" ? 0 : 1;
    worst = Math.max(worst, severity);
  }
  // No row at all is not a pass.
  return rows.length === 0 ? "partially_verified" : RESULT_OF_SEVERITY[worst]!;
}

function resultOf(input: PrVerdictInput): { kind: VerdictResultKind; words: string } {
  const fromRows = rowsResult(input.checks);
  if (input.testing !== undefined) {
    const kind = RESULT_OF_SEVERITY[Math.max(SEVERITY[input.testing.result], SEVERITY[fromRows])]!;
    return { kind, words: TESTING_RESULT_LABELS[kind] };
  }
  if (input.reviewOnly !== undefined) return { kind: "review_only", words: VERDICT_RESULT_WORDS.review_only };
  const kind: VerdictResultKind = input.checks.length === 0 ? "no_checks" : fromRows === "code_failed" ? "checks_failed" : fromRows === "blocked_by_environment" ? "checks_could_not_run" : fromRows === "partially_verified" ? "checks_incomplete" : "checks_passed";
  // TEST-RESULT-HONESTY: a pass is never "Checks passed" when the checks said they skipped tests: the heading uses the same words as the reply (`TEST_RESULT_WORDS`).
  const said = kind === "checks_passed" ? skippedResultOf(input.testResult) : undefined;
  if (said !== undefined) return said;
  // The checks passed but a requirement is not proven: the heading says both, with the count the Proven line below it gives ("Rovara's checks passed · 0 of 2 requirements proven"), never "passed" alone above "0 proven" (the kind stays, the Check switches on it).
  const words = requirementHeadlineWords(input, kind);
  if (words !== undefined) return { kind, words };
  return { kind, words: VERDICT_RESULT_WORDS[kind as keyof typeof VERDICT_RESULT_WORDS] };
}

/**
 * The heading's words for a task with a requirement table: checks that passed beside requirements that may not be proven (`provenHeadlineWords`), or, 2.9, checks that only read files and some failed ("Checks ran: 1 of 2 passed (they read files)."
 * instead of the bare "Checks failed"). None for any other result: the plain words of the result stand.
 */
function requirementHeadlineWords(input: PrVerdictInput, kind: VerdictResultKind): string | undefined {
  const requirements = input.requirements;
  if (requirements === undefined || requirements.length === 0) return undefined;
  const only = onlyDetailsOf(input);
  if (kind === "checks_passed") return provenHeadlineWords(requirements, ranCode(input), input.checks, only);
  const counts = provenRequirementCount(requirements);
  return kind === "checks_failed" && !ranCode(input) && counts.proven < counts.total && requirements.every((requirement) => requirement.readOnly === true) ? readOnlyChecksProofWords(counts, input.checks, only) : undefined;
}

/** The "Tested against" words for checks that used no outside service (a recorded empty list, or checks that all passed with nothing recorded): a clean run, not a missing record. */
export const NO_SERVICES_WORDS = "No outside services needed.";

const allChecksPassed = (checks: readonly VerdictCheckRow[]): boolean => checks.length > 0 && checks.every((check) => check.status === "passed");

/** The "Tested against" words when no service is recorded: a clean run says so; a missing record on checks that did not all pass keeps its words. */
const noServicesWords = (input: PrVerdictInput): string => (input.dependencies !== undefined || allChecksPassed(input.checks) ? NO_SERVICES_WORDS : "Rovara has no record of which services the checks used.");

/**
 * What the Proven line says with no requirement table: with an approved plan whose requirements are not matched to checks, what is known (how many checks passed), without saying there are no requirements; with no plan, that there is none.
 */
function noRequirementsWords(input: PrVerdictInput): string {
  if (input.planRecorded !== true) return "No approved requirements to prove.";
  const checks = input.checks;
  const passed = checks.filter((check) => check.status === "passed").length;
  const known = checks.length === 0 ? "" : ` ${passed} of ${checks.length} ${checks.length === 1 ? "check" : "checks"} passed.`;
  return `The plan's requirements are not matched to individual checks.${known}`;
}

// ---- requirements (rule V2)

interface RequirementCounts { total: number; proven: number; failed: number; partly: number; notTested: number; couldNotRun: number; passedNotProven: number; passed: number; alreadyFailing: number; /** Requirements checked but not proven, and requirements that could not be checked, by the record's own reason. */ checkedWhy: Map<string, number>; couldNotWhy: Map<string, number> }
const bump = (counts: Map<string, number>, reason: string): void => void counts.set(reason, (counts.get(reason) ?? 0) + 1);
const CHECKED_DEFAULT_WHY = "it passed, but nothing shows it would fail without the change";
function requirementCounts(requirements: readonly VerdictRequirement[]): RequirementCounts {
  const counts: RequirementCounts = { total: requirements.length, proven: 0, failed: 0, partly: 0, notTested: 0, couldNotRun: 0, passedNotProven: 0, passed: 0, alreadyFailing: 0, checkedWhy: new Map(), couldNotWhy: new Map() };
  for (const requirement of requirements) {
    if (requirement.result === "failed") counts.failed += 1;
    else if (requirement.result === "partly_tested") counts.partly += 1;
    else if (requirement.result === "not_tested") countNotTested(counts, requirement);
    else if (provenRequirementCount([requirement]).proven === 1) counts.proven += 1;
    else countChecked(counts, requirement);
  }
  return counts;
}
/** A requirement no check gave a verdict on: already failing before the change, could not run, or simply not covered. */
function countNotTested(counts: RequirementCounts, requirement: VerdictRequirement): void {
  if (requirement.checkAlreadyFailing === true && requirement.checkCouldNotRun !== true) { counts.alreadyFailing += 1; return; }
  counts.notTested += 1;
  if (requirement.checkCouldNotRun === true) counts.couldNotRun += 1;
}
/** A requirement a check passed for that is not proven, counted by the proof record's own reason (the task page's sentence): it could not be checked, or the pass shows nothing. */
function countChecked(counts: RequirementCounts, requirement: VerdictRequirement): void {
  const shown = requirement.shown;
  if (requirement.result === "passed" && shown?.state === "could_not_check") { bump(counts.couldNotWhy, shown.reason ?? "its check couldn't run"); return; }
  if (requirement.notProvenReason === undefined) counts.passed += 1; else counts.passedNotProven += 1;
  bump(counts.checkedWhy, shown?.reason ?? CHECKED_DEFAULT_WHY);
}

/**
 * G1204-100: the one count of "requirements proven": the Proven line's number and the task page's "criteria proven" are both this (the evidence index sends it, so the page never counts again with a looser rule). A requirement is
 * proven when its result says so and no Rovara-made mock or unconfirmed scripted reply stands behind it (rule V2).
 */
export function provenRequirementCount(requirements: readonly Pick<VerdictRequirement, "result" | "notProvenReason">[]): { total: number; proven: number } {
  return { total: requirements.length, proven: requirements.filter((requirement) => requirement.result === "proven" && requirement.notProvenReason === undefined).length };
}

/** How many requirements a check passed for that the record says could not be checked (the drawer counts them too, so its parts add up to the total). */
const couldNotCheckWords = (counts: RequirementCounts): string => {
  const count = [...counts.couldNotWhy.values()].reduce((sum, each) => sum + each, 0);
  return count > 0 ? `, ${String(count)} couldn't check` : "";
};

/** One phrase per reason the proof record gives: "2 couldn't check (the run on the unchanged code gave no clear answer)." */
const reasonWords = (lead: string, reasons: ReadonlyMap<string, number>): string[] => [...reasons].map(([why, count]) => `${count} ${lead} (${why}).`);

/** The Proven line's words about the requirement table, then (when a check covers one) about the plan's "Not changing" items. */
function requirementWords(counts: RequirementCounts, kept: PrVerdictInput["notChanging"], only?: OnlyDetails): string[] {
  const parts = [counts.total === 0 ? "No requirements." : only === undefined ? `${counts.proven} of ${counts.total} requirements proven.` : `${behavioursProvenWords(only)}.`];
  // Only implementation details are not proven (the merge card says "Ready to merge"): the count says so, and the reasons below belong to those rows (the table lists each).
  if (only !== undefined) return [...parts, ...keptWords(kept)];
  if (counts.failed > 0) parts.push(`${counts.failed} failed.`);
  if (counts.partly > 0) parts.push(`${counts.partly} not proven (only partly tested).`);
  // ONE-PLAN 1210 (proof record, PLAN.md 5.5): a requirement no check covers is said plainly, with the number, in the words every surface uses ("Not proven: no check covers 2 requirements.").
  const uncovered = counts.notTested - counts.couldNotRun;
  if (uncovered > 0) parts.push(`Not proven: no check covers ${uncovered} ${uncovered === 1 ? "requirement" : "requirements"}.`);
  if (counts.couldNotRun > 0) parts.push(`${counts.couldNotRun} couldn't check (the check couldn't run).`);
  if (counts.alreadyFailing > 0) parts.push(`${counts.alreadyFailing} not proven (${ALREADY_FAILING_WORDS}).`);
  // A requirement whose checks passed but that is not proven (a kind of check that cannot prove it, no test shown failing on the original code, a Rovara-made mock behind it) is "checked, not proven": the table row says the same words,
  // so "0 of 1 proven" never reads as "no check passed" and a row never says "passed" for a requirement this line does not count as proven.
  parts.push(...reasonWords("couldn't check", counts.couldNotWhy), ...reasonWords("not proven", counts.checkedWhy));
  parts.push(...keptWords(kept));
  return parts;
}

/** The plan's "Not changing" items that a check covers, as the Proven line says them (none when no check covers one). */
const keptWords = (kept: PrVerdictInput["notChanging"]): string[] => (kept !== undefined && kept.total > 0 && kept.checked + kept.failed > 0
  ? [`${whole(kept.checked)} of ${whole(kept.total)} "Not changing" ${kept.total === 1 ? "item" : "items"} checked.${kept.failed > 0 ? ` ${whole(kept.failed)} failed.` : ""}`] : []);

/** What `onlyDetailsUnproven` says of the proof record: every behaviour proven, and only implementation details (which do not decide the merge) are not. */
type OnlyDetails = NonNullable<ReturnType<typeof onlyDetailsUnproven>>;
/** The proof record's reading, when the verdict has both it and the requirement table (and no table row failed): the same test the merge card, the merge box and the channel lines use, so every surface counts the details the same way. */
const onlyDetailsOf = (input: Pick<PrVerdictInput, "proof" | "requirements">): OnlyDetails | undefined =>
  input.proof === undefined || input.requirements === undefined || input.requirements.length === 0 || input.requirements.some((requirement) => requirement.result === "failed") ? undefined : onlyDetailsUnproven(input.proof);

/** The table row of a requirement that is counted as not proven (the words of the task page): the reason is the mock or scripted reply behind the pass, or, when none, that this kind of check cannot prove it. */
export const CHECKED_NOT_PROVEN_WORDS = "Not proven";
export const CHECK_CANNOT_PROVE_WORDS = "this kind of check can't prove it";
/**
 * Why a check that passed does not prove its requirement, in plain words (owner 2026-12-08: a "not proven" row says WHY, never only "this kind of check can't prove it"). `no_failing_run` is the one said when nothing more
 * specific is known: the check passed, but nothing shows it would fail without the change.
 */
export const NOT_PROVEN_WHY_WORDS = {
  always_passes: "this check always passes",
  passes_without_change: "this check also passes without the change",
  runs_code_text: "this check runs code, so it can't show the text is there",
  other_file: "this check doesn't read the changed file",
  no_failing_run: "it passed, but nothing shows it would fail without the change",
  // D4 (P3): a requirement about a file's text is proven by reading only after an independent read of the added text confirmed it says what the requirement asks.
  text_not_confirmed: "an independent read of the added text has not confirmed it says this",
  /** BV9: a row the measurements proved that the picture check says looks wrong (`visionLoweredResult`). Never set from a check; only the picture check lowers a row to it. */
  picture_check_disagrees: "the picture check disagrees",
} as const;
export type NotProvenWhy = keyof typeof NOT_PROVEN_WHY_WORDS;
/** The order a row with several unproven checks names one reason in: the first that applies to any of them. */
export const NOT_PROVEN_WHY_ORDER: readonly NotProvenWhy[] = ["always_passes", "passes_without_change", "runs_code_text", "other_file", "text_not_confirmed", "no_failing_run"];
export function checkedNotProvenRowWords(reason?: keyof typeof NOT_PROVEN_WORDS, why?: NotProvenWhy): string {
  return `${CHECKED_NOT_PROVEN_WORDS}: ${reason !== undefined ? NOT_PROVEN_WORDS[reason] : NOT_PROVEN_WHY_WORDS[why ?? "no_failing_run"]}`;
}

/** The heading's words before G1204-173. No longer said; kept so the contract only grows (an older reader may still import it). */
export const CHECKS_RAN_NOT_PROVEN_WORDS = "Rovara's checks ran, but not every requirement is proven";

/**
 * G1204-173: the heading's words when the checks passed but not every requirement is proven. The proof is in the headline, with the same count the "Proven" line gives (`provenRequirementCount`), so a reader never sees
 * "checks passed" above "Proven 0 of 14" with nothing to tell the two apart: "Rovara's checks passed · 0 of 2 requirements proven".
 */
export function checksPassedProofWords(counts: { proven: number; total: number }, only?: OnlyDetails): string {
  // ONE-PLAN 1210: "passed" never stands beside "0 proven": when no requirement is proven the heading says "Not proven" (the kind stays `checks_passed`, so the Check still switches on it).
  if (counts.proven === 0) return `Not proven · ${whole(counts.proven)} of ${whole(counts.total)} requirements proven`;
  return `${VERDICT_RESULT_WORDS.checks_passed} · ${only === undefined ? `${whole(counts.proven)} of ${whole(counts.total)} requirements proven` : behavioursProvenWords(only)}`;
}

/** Whether a check ran the project's code (a test run, a call): said by the caller, or shown by a check that counted passing tests. */
const ranCode = (input: Pick<PrVerdictInput, "checksRanCode" | "checks">): boolean => input.checksRanCode === true || input.checks.some((check) => (check.passedTests ?? 0) > 0);

/** The headline words for checks that passed beside requirements that may not be proven; none when every requirement is proven by a run (the plain "checks passed" stands). */
function provenHeadlineWords(requirements: readonly VerdictRequirement[], ranCode: boolean, checks: readonly VerdictCheckRow[], only?: OnlyDetails): string | undefined {
  const counts = provenRequirementCount(requirements);
  // 2.9: when every check only read files, nothing ran: the headline says so, and a document proven by reading says that, instead of "checks passed" beside "0 of 2 proven". Never when a check ran the project's code.
  if (!ranCode && requirements.every((requirement) => requirement.readOnly === true)) return counts.proven < counts.total ? readOnlyChecksProofWords(counts, checks, only) : [`${whole(counts.proven)} of ${whole(counts.total)} requirements proven.`, ...provenByWordsOf(requirements.map(provenByOf))].join(" ");
  return counts.proven < counts.total ? checksPassedProofWords(counts, only) : undefined;
}

/** 2.9: the headline when no check ran at all and not every requirement is proven. "No tests ran" is said only then. */
export function noTestsRanProofWords(counts: { proven: number; total: number }, only?: OnlyDetails): string {
  return `No tests ran. ${only === undefined ? `${whole(counts.proven)} of ${whole(counts.total)} requirements proven` : behavioursProvenWords(only)}.`;
}

/**
 * 2.9 (owner 2026-12-08): the headline when every check that ran only read files (no code ran) and not every requirement is proven. It says what happened, with the real counts: "Checks ran: 2 of 2 passed (they read files). 0 of 1 requirements proven."
 * "No tests ran" is kept for the case that no check ran at all (a check that was not run, or could not run, is not one that ran).
 */
export function readOnlyChecksProofWords(counts: { proven: number; total: number }, checks: readonly Pick<VerdictCheckRow, "status">[], only?: OnlyDetails): string {
  const ran = checks.filter((check) => check.status === "passed" || check.status === "failed" || check.status === "known_failing").length;
  if (ran === 0) return noTestsRanProofWords(counts, only);
  const passed = checks.filter((check) => check.status === "passed").length;
  return `Checks ran: ${whole(passed)} of ${whole(ran)} passed (they read files). ${only === undefined ? `${whole(counts.proven)} of ${whole(counts.total)} requirements proven` : behavioursProvenWords(only)}.`;
}

const NOT_PROVEN_WORDS = {
  doubted_by_plan_check: "the plan check doubted the check that passed",
  made_by_rovara: "it was tested only against a Rovara-made mock", agent_replies_unconfirmed: "it was tested only with scripted AI replies the real model did not confirm", agent_replies_disagreed: "the real model did not agree with the scripted AI replies it was tested with",
} as const;

// ---- services (rule V4)

type ServiceClass = "quiet" | "not_available" | "made_by_rovara" | "hand_written" | "emulated" | "old_fake";
function ageDays(recordedAt: string | undefined, asOf: string): number | undefined {
  if (recordedAt === undefined) return undefined;
  const then = Date.parse(recordedAt);
  const now = Date.parse(asOf);
  // A date in the future is not a date a recording can have: the age is unknown, so the fake is not fresh.
  return Number.isFinite(then) && Number.isFinite(now) && then <= now ? Math.floor((now - then) / 86_400_000) : undefined;
}

/** What the "Tested against" line says of one service, in a few words. */
function serviceWords(dependency: EvidenceDependency, asOf: string): string {
  const name = raw(dependency.name, 40) || "a service";
  const made = dependency.madeUpAnswers ?? 0;
  const madeText = Number.isInteger(made) && made >= 0 ? `${number(made)} made-up ${made === 1 ? "answer" : "answers"}` : "made-up answers";
  const age = dependency.label === "recorded_fake" ? ageDays(dependency.approvedAt ?? dependency.recordedAt, asOf) : undefined;
  const base: Record<EvidenceDependency["label"], string> = {
    real: "real", real_project_image: "real, the project's image", company_approved: "real, the company's own image", rovara_local_aws: "emulated, not real AWS", test_account: "a test account", vendor_test: "the vendor's test mode",
    recorded_fake: `recorded fake${age === undefined ? (dependency.approvedAt === undefined ? ", date unknown" : ", approval date unknown") : `, ${dependency.approvedAt === undefined ? "recorded" : "approved"} ${number(age)} ${age === 1 ? "day" : "days"} ago`}`, hand_written_fake: "fake written by hand", rovara_made_fake: "fake made by Rovara", faked_by_tests: "faked by the tests themselves", not_available: "not available",
  };
  const extra = [...(some(dependency.madeUpAnswers) ? [madeText] : []), ...(dependency.fellBack === undefined ? [] : [`fell back: ${EVIDENCE_FALLBACK_REASON_WORDS[dependency.fellBack.reason]}`])];
  return `${name} (${[Object.hasOwn(base, dependency.label) ? base[dependency.label] : "unknown kind, treated as a fake", ...extra].join(", ")})`;
}

function serviceClass(dependency: EvidenceDependency, asOf: string): ServiceClass {
  switch (dependency.label) {
    case "not_available": return "not_available";
    case "rovara_made_fake": return "made_by_rovara";
    case "hand_written_fake": return "hand_written";
    case "rovara_local_aws": return "emulated";
    case "recorded_fake": {
      const age = ageDays(dependency.approvedAt ?? dependency.recordedAt, asOf);
      // An unknown age is not fresh: the fake cannot be called recent.
      return age === undefined || age > OLD_FAKE_DAYS ? "old_fake" : "quiet";
    }
    case "real": case "real_project_image": case "company_approved": case "test_account": case "vendor_test": case "faked_by_tests": return "quiet";
    // A label this build does not know is the weakest class, never a real service (the pack's own rule).
    default: return "hand_written";
  }
}

// ---- the verdict

const ROW_STATUSES: readonly string[] = ["passed", "failed", "blocked", "not_run", "pending", "known_failing"];

/** The verdict's items about the plan's requirements: not met, partly tested, not tested, not proven because their check could not run, and checked but not proven. */
function requirementItems(requirements: readonly VerdictRequirement[], add: (kind: PrExceptionKind, title: string, detail?: string, lines?: readonly string[]) => void): void {
  const line = (requirement: VerdictRequirement) => `${raw(requirement.id, 20)}: ${raw(requirement.text, 100)}`;
  const failedRequirements = requirements.filter((requirement) => requirement.result === "failed");
  const partly = requirements.filter((requirement) => requirement.result === "partly_tested");
  const untested = requirements.filter((requirement) => requirement.result === "not_tested");
  const couldNot = untested.filter((requirement) => requirement.checkCouldNotRun === true);
  const failingBefore = untested.filter((requirement) => requirement.checkAlreadyFailing === true && requirement.checkCouldNotRun !== true);
  const notTested = untested.filter((requirement) => requirement.checkCouldNotRun !== true && requirement.checkAlreadyFailing !== true);
  const weak = requirements.filter((requirement) => requirement.notProvenReason !== undefined && requirement.result !== "failed" && requirement.result !== "not_tested" && requirement.result !== "partly_tested");
  if (failedRequirements.length > 0) add("requirement_failed", failedRequirements.length === 1 ? "Failed: a requirement is not met." : `Failed: ${failedRequirements.length} requirements are not met.`, "", failedRequirements.map(line));
  if (partly.length > 0) add("requirement_partly_tested", partly.length === 1 ? "Not proven: a requirement is only partly tested." : `Not proven: ${partly.length} requirements are only partly tested.`, "", partly.map(line));
  if (notTested.length > 0) add("requirement_not_tested", notTested.length === 1 ? "Not proven: a requirement is not tested." : `Not proven: ${notTested.length} requirements are not tested.`, "", notTested.map(line));
  if (couldNot.length > 0) add("requirement_not_proven", couldNot.length === 1 ? "Couldn't check: its check couldn't run." : `Couldn't check: ${couldNot.length} requirements, their checks couldn't run.`, "", couldNot.map(line));
  if (failingBefore.length > 0) add("requirement_not_proven", failingBefore.length === 1 ? `Not proven (${ALREADY_FAILING_WORDS}).` : `${failingBefore.length} requirements are not proven (${ALREADY_FAILING_WORDS}).`, "", failingBefore.map(line));
  // OP-FIX-PROOFWORDS 1227: each line gives the reason the requirement's own row gives (the proof record's reading, `shown`); the words of the doubt or mock behind the pass are only the fallback when the record has none.
  if (weak.length > 0) add("requirement_not_proven", weak.length === 1 ? "Not proven: a requirement was checked but is not proven." : `Not proven: ${weak.length} requirements were checked but are not proven.`, "A check that passed is not proof: it does not show the new tests fail on the original code.", weak.map((requirement) => `${line(requirement)} (${requirement.shown?.reason === undefined || requirement.shown.reason === "" ? NOT_PROVEN_WORDS[requirement.notProvenReason!] : safeLine(requirement.shown.reason, 300)})`));
}

/** The rerun sentence as the first part of the Proven line, or nothing. */
function rerunPart(rerun: string | undefined): string[] {
  return rerun === undefined ? [] : [raw(rerun, 600)];
}

export function prVerdictOf(rawInput: PrVerdictInput): PrVerdict {
  // A row whose status this build does not know did not run: it is never a pass (fail closed).
  const input: PrVerdictInput = { ...rawInput, checks: rawInput.checks.map((row) => (ROW_STATUSES.includes(row.status) ? row : { ...row, status: "not_run" as const })) };
  const result = resultOf(input);
  const items: PrVerdictItem[] = [];
  const add = (kind: PrExceptionKind, title: string, detail = "", lines: readonly string[] = []): void => { items.push({ kind, title, detail, lines: bounded(lines) }); };

  // Review only: no automated check applied.
  if (input.reviewOnly !== undefined) add("review_only", "Not verified: no tests ran.", input.reviewOnly.why === undefined || input.reviewOnly.why === "" ? NOT_VERIFIED_WORDS.detail : `${NOT_VERIFIED_WORDS.detail} Why: ${raw(input.reviewOnly.why, 200)}`);

  // Checks
  const rowsOf = (...statuses: TestingRowStatus[]) => input.checks.filter((row) => statuses.includes(row.status));
  const rowLine = (row: VerdictCheckRow) => `${raw(row.label, 80)}${row.detail !== undefined && row.status === "blocked" ? `: ${raw(row.detail, 160)}` : row.reason === undefined ? "" : `: ${TESTING_REASON_TEXT[row.reason]}`}`;
  /** Why one check that did not give a verdict could not run, in the row's own plain words, without a closing full stop. */
  const whyOf = (row: VerdictCheckRow): string => (row.detail !== undefined ? raw(row.detail, 160) : row.reason === undefined ? "it did not run" : TESTING_REASON_TEXT[row.reason]).replace(/\.+$/u, "");
  const failed = rowsOf("failed"); const blocked = rowsOf("blocked"); const notRun = rowsOf("not_run", "pending"); const known = rowsOf("known_failing");
  if (failed.length > 0) add("check_failed", failed.length === 1 ? "A check failed." : `${failed.length} checks failed.`, "The code is at fault, not the environment.", failed.map(rowLine));
  // A check that could not run says so, with its reason (owner and website wording): never "blocked", never "the environment gave no verdict".
  if (blocked.length > 0) add("check_blocked", blocked.length === 1 ? `Couldn't run: ${whyOf(blocked[0]!)}.` : `${blocked.length} checks couldn't run.`, "", blocked.length === 1 ? [raw(blocked[0]!.label, 80)] : blocked.map(rowLine));
  if (notRun.length > 0) add("check_not_run", notRun.length === 1 ? "A check did not run." : `${notRun.length} checks did not run.`, "", notRun.map(rowLine));
  if (known.length > 0) add("check_already_failing", known.length === 1 ? "A check was already failing before this change." : `${known.length} checks were already failing before this change.`, "", known.map(rowLine));
  // A pass against an approved docs fake is added evidence (its own summary part below), not an item a person must check.
  const madeRows = input.checks.filter((row) => isPlainMadePass(row));
  if (madeRows.length > 0) add("check_made_by_rovara", madeRows.length === 1 ? "A check passed against a Rovara-made mock." : `${madeRows.length} checks passed against a Rovara-made mock.`, "A pass against a Rovara-made mock is not proven.", madeRows.map((row) => raw(row.label, 80)));
  // The classifier's own reasons that no row shows (a full run still pending, a claim not tested, no checks ran).
  const rowReasons = new Set(input.checks.map((row) => row.reason));
  const spare = (input.testing?.reasons ?? []).filter((reason) => !rowReasons.has(reason));
  // A reason of the code failing or of the environment belongs under the item of the rows it explains (said once); the others (what did not run) are their own item.
  const unplaced: TestingReason[] = [];
  for (const reason of spare) {
    const home = TESTING_REASON_CLASS.code.has(reason) ? items.find((item) => item.kind === "check_failed") : TESTING_REASON_CLASS.blocked.has(reason) ? items.find((item) => item.kind === "check_blocked") : undefined;
    if (home === undefined) unplaced.push(reason);
    else home.lines = bounded([...home.lines, TESTING_REASON_TEXT[reason]]);
  }
  if (unplaced.length > 0) add("testing_reason", `The test result is ${result.words.toLowerCase()}.`, "", unplaced.map((reason) => TESTING_REASON_TEXT[reason]));
  // A result that is not a pass always has something to check: whatever way it came about (no rows, a downgrade from the rows, a view with no reasons), it is never "nothing extra to check".
  const PASS_KINDS: readonly string[] = ["verified", "checks_passed"];
  if (!PASS_KINDS.includes(result.kind) && !items.some((item) => ["review_only", "check_failed", "check_blocked", "check_not_run", "check_already_failing", "testing_reason"].includes(item.kind))) {
    add("testing_reason", `The test result is ${result.words.toLowerCase()}.`, input.checks.length === 0 ? "No check was recorded for this change." : "The recorded checks do not show a clean pass.");
  }

  // Requirements
  if (input.requirementsPending === true) add("requirements_pending", "The requirements are being checked against the latest change.", "Their results are not known yet for this code.");
  const requirements = input.requirements;
  const counts = requirements === undefined ? undefined : requirementCounts(requirements);
  if (requirements !== undefined) requirementItems(requirements, add);
  // Counts that are not whole numbers cannot be printed as a count: the list is read as not read (never as 0 files).
  const others = input.notTested ?? [];
  if (others.length > 0) {
    const noun = { scenario: "Scenario", check: "Check", mocked_service: "Mocked service" } as const;
    add("other_not_tested", others.length === 1 ? "Something was not tested." : `${others.length} things were not tested.`, "", others.map((entry) => `${noun[entry.kind] ?? "Item"}: ${raw(entry.text, 100)}`));
  }
  const changed = input.changed !== undefined && [input.changed.files, input.changed.added ?? 0, input.changed.removed ?? 0, input.changed.uncounted ?? 0, input.changed.testsAdded ?? 0].every((count) => Number.isInteger(count) && count >= 0) ? input.changed : undefined;
  if (changed !== undefined && changed.source === "host" && changed.complete && changed.codeChanged && changed.testsAdded === 0) add("code_without_tests", "The change adds no test.", "Code changed and no test file was added or changed.");

  // Services
  const dependencies = input.dependencies ?? [];
  const byClass = (cls: ServiceClass) => dependencies.filter((dependency) => serviceClass(dependency, input.asOf) === cls);
  const madeUp = dependencies.filter((dependency) => some(dependency.madeUpAnswers));
  const fellBack = dependencies.filter((dependency) => dependency.fellBack !== undefined);
  const named = (dependency: EvidenceDependency) => raw(dependency.name, 40) || "a service";
  const notAvailable = byClass("not_available");
  if (notAvailable.length > 0) add("service_not_available", notAvailable.length === 1 ? "A service was not available." : `${notAvailable.length} services were not available.`, "Tests that need it did not run.", notAvailable.map((dependency) => `${named(dependency)}${dependency.testsNotRun === undefined ? "" : `: ${plural(dependency.testsNotRun, "test")} did not run`}`));
  const madeFakes = byClass("made_by_rovara");
  if (madeFakes.length > 0) add("service_made_by_rovara", madeFakes.length === 1 ? "A service was a fake made by Rovara." : `${madeFakes.length} services were fakes made by Rovara.`, madeFakes.length === 1 ? "Its answers were made, not recorded from the real service. A pass against it is not proven." : "Their answers were made, not recorded from the real service. A pass against them is not proven.", madeFakes.map(named));
  const handFakes = byClass("hand_written");
  if (handFakes.length > 0) add("service_hand_written", handFakes.length === 1 ? "A service was a fake written by hand." : `${handFakes.length} services were fakes written by hand.`, handFakes.length === 1 ? "Its answers were not recorded from the real service." : "Their answers were not recorded from the real service.", handFakes.map(named));
  if (madeUp.length > 0) add("service_made_up_answers", "A fake made up answers.", "A request with no recording got an answer that was made up.", madeUp.map((dependency) => `${named(dependency)}: ${Number.isInteger(dependency.madeUpAnswers) ? plural(dependency.madeUpAnswers ?? 0, "request") : "some requests"}`));
  if (fellBack.length > 0) add("service_fell_back", fellBack.length === 1 ? "A service fell back to a fake." : `${fellBack.length} services fell back to fakes.`, "", fellBack.map((dependency) => `${named(dependency)}: ${EVIDENCE_FALLBACK_REASON_WORDS[dependency.fellBack!.reason]}`));
  const emulated = byClass("emulated");
  if (emulated.length > 0) add("service_emulated", "AWS was emulated, not real.", "The emulator does not check permissions, so nothing here shows the change is allowed to do it on real AWS.", emulated.map(named));
  const oldFakes = byClass("old_fake");
  if (oldFakes.length > 0) add("service_old_fake", oldFakes.length === 1 ? "A recorded fake is old." : `${oldFakes.length} recorded fakes are old.`, `More than ${OLD_FAKE_DAYS} days old (or the date is unknown). Real behaviour may have changed.`, oldFakes.map((dependency) => { const age = ageDays(dependency.approvedAt ?? dependency.recordedAt, input.asOf); const verb = dependency.approvedAt === undefined ? "recorded" : "approved"; return `${named(dependency)}: ${age === undefined ? `${verb} on an unknown date` : `${verb} ${number(age)} days before this pull request`}`; }));
  const specMismatches = dependencies.filter((dependency) => dependency.mockSpecResult === "mismatch");
  const specMissing = dependencies.filter((dependency) => dependency.mockSpecResult === "no_spec");
  if (specMismatches.length + specMissing.length > 0) add("service_spec_check", "A mock needs a spec check.", "A mock mismatch raises merge risk one level. No published spec is stated when a catalog entry has no matching operation.", [...specMismatches.map((dependency) => `${named(dependency)}: does not match ${dependency.mockSpecVendor === "stripe" ? "Stripe" : dependency.mockSpecVendor === "github" ? "GitHub" : "the pinned vendor"}'s published API; check this mock.`), ...specMissing.map((dependency) => `${named(dependency)}: no published spec to check against.`)]);

  // Weakened tests and flags
  const weakening = input.weakening;
  if (weakening !== undefined) {
    if (weakening.weaker.length > 0) add("tests_weaker", "Tests may be weaker.", "", weakening.weaker.map((entry) => safeLine(entry)));
    if (weakening.flags.length > 0) add("flagged_files", "Instruction files or files CI runs changed.", "", weakening.flags.map((entry) => safeLine(entry)));
    if (weakening.notCompared.length > 0) add("weakening_not_compared", "Rovara could not compare the tests before and after.", "No flag here does not mean no tests were weakened.", weakening.notCompared.map((entry) => safeLine(entry)));
  }

  // Reviews
  const accepted = input.reviews.accepted;
  if (accepted.length > 0) {
    add("finding_accepted", accepted.length === 1 ? "The owner accepted a review finding." : `The owner accepted ${accepted.length} review findings.`, "", accepted.slice(0, 3).map((finding) => `[${finding.role === "SECURITY" ? "security" : "code"}] ${raw(finding.text, 140)}: accepted because ${raw(finding.reason, 140)}${finding.by === undefined ? "" : ` (by ${raw(finding.by, 60)})`}`).concat(accepted.length > 3 ? [`and ${accepted.length - 3} more, listed on the task page`] : []));
  }
  const second = input.secondReview;
  if (second?.state === "blocking") {
    add("second_review_blocking", "The second review disagrees with the first.", `${second.model === undefined ? "The second review" : `Second review (${raw(second.model, 80)})`} has ${plural(second.count, "blocking finding")}.`,
      second.findings.slice(0, 5).map((finding) => `${raw(finding.text, 200)}${finding.file === undefined ? "" : ` (${raw(finding.file, 120)}${typeof finding.line === "number" && Number.isInteger(finding.line) && finding.line > 0 ? `:${finding.line}` : ""})`}`));
  } else if (second?.state === "did_not_run") {
    add("second_review_not_run", "The second review did not run.", safeLine(second.reasonLine, 200));
  }
  if (input.reviews.partialDiff) add("reviews_partial", "The reviews saw only part of the change.", "The change was too large to show the reviewers in full. Review the rest by hand.");
  const notesOnly = input.reviews.notesOnly ?? [];
  if (notesOnly.length > 0) add("review_notes_only", notesOnly.length === 1 ? `The ${notesOnly[0]!.role} review gave notes only.` : "The reviews gave notes only.", "The model that ran it is not rated to block for that job, so its findings are notes. No blocking review ran for it.", notesOnly.map((entry) => safeLine(entry.line, 300)));
  if (input.reviews.sameModel) add("review_same_model", "The review used the same model as the build.", "It is not an independent review. Enable another model for one.");

  // Failures set aside, and browser evidence that did not fully run
  if (some(input.flakyReruns)) add("flaky_rerun", input.flakyReruns === 1 ? "A test failed once and passed on a rerun." : Number.isInteger(input.flakyReruns) ? `${input.flakyReruns} tests failed once and passed on a rerun.` : "Tests failed once and passed on a rerun.", "A failure that was set aside is not the same as a pass.");
  if (input.browser !== undefined && input.browser.problems.length > 0) add("browser_problem", "The browser evidence did not fully run.", "", input.browser.problems.map((entry) => safeLine(entry)));

  // AI evaluation
  const EVAL_LABELS: readonly string[] = ["Improved on eval", "No regression measured", "Worse on eval", "Not run"];
  // An eval label this build does not know is not printed (only the four fixed ones are), and a missing result on a changed prompt is the "no evaluation ran" item.
  const evalCheck = input.evalCheck === undefined ? undefined : EVAL_LABELS.includes(input.evalCheck.label) ? input.evalCheck : { ...input.evalCheck, label: "Not run" as const };
  if (evalCheck?.label === "Worse on eval") add("eval_worse", "The AI evaluation got worse.", "Worse on eval: the answers the change gives are worse than before.");
  else if (evalCheck !== undefined && evalCheck.label === "Not run" && evalCheck.promptChanged) add("eval_prompt_without_run", "A prompt changed and no evaluation ran.", "AI quality was not measured.");
  // L4-EVP: AI code was touched and no eval ran, with the reason. Never together with a result or with the "prompt changed" item above (one line per fact).
  else if (input.noEval !== undefined && (NO_EVAL_REASONS as readonly string[]).includes(input.noEval.reason) && evalCheck?.label !== "Improved on eval" && evalCheck?.label !== "No regression measured") {
    const noEval = input.noEval;
    add("eval_no_run", NO_EVAL_TITLE, noEval.reason === "other" ? `Reason: ${safeLine(noEval.detail ?? "the eval did not run", 200)}` : NO_EVAL_WORDS[noEval.reason]);
  }

  // Files and merge order
  if (changed === undefined) add("files_not_read", "The changed files have not been read yet.", "The risk counts as high until they are.");
  else if (changed.source === "worker") add("files_not_read", "The changed files are what the worker reported, not what the code host shows.", "Not checked. The risk counts as high until they are read from the code host.");
  else if (!changed.complete) add("files_incomplete", "The list of changed files may be incomplete.", "Rovara could not read all of them.");
  if (input.mergeOrder !== undefined && input.mergeOrder.length > 0) add("merge_order", "The order of merging matters.", "", [...input.mergeOrder.slice(0, 4).map((entry) => safeLine(entry, 400)), ...(input.mergeOrder.length > 4 ? [`and ${input.mergeOrder.length - 4} more`] : [])]);

  // ---- risk (rules V5, V6)
  const judged = input.risk.judged && changed !== undefined && changed.source === "host";
  const hasSpecMismatch = dependencies.some((dependency) => dependency.mockSpecResult === "mismatch");
  const riskLevel: "low" | "medium" | "high" = !judged ? "high" : hasSpecMismatch ? input.risk.level === "low" ? "medium" : "high" : input.risk.level;
  const riskJudged = judged;
  const riskPhrase = riskJudged ? `${RISK_WORDS[riskLevel]} risk` : "Risk not judged yet (treated as high)";

  // The heading
  const count = items.length;
  const heading = `${result.words} · ${riskPhrase} · ${count === 0 ? "nothing extra to check" : `${plural(count, "thing")} to check`}`;

  // The six lines
  const proven = ((): string => {
    const parts: string[] = [];
    parts.push(...rerunPart(input.rerun));
    if (input.requirementsPending === true) parts.push("Requirements are being checked against the latest change.");
    else if (requirements === undefined || counts === undefined) parts.push(noRequirementsWords(input));
    else {
      // The count, then HOW the proven ones were proven (owner 2026-12-10), then what else the requirements say.
      const [count, ...others] = requirementWords(counts, input.notChanging, onlyDetailsOf(input));
      // Never "Proven: <how>" beside a failed check (owner 2026-12-10): the record's failed checks leave the methods out.
      const checkFailed = input.proof?.checks.some((check) => check.result === "fail") === true || input.checks.some((check) => check.status === "failed");
      parts.push(count ?? "", ...(checkFailed ? [] : provenByWordsOf(requirements.filter((requirement) => provenRequirementCount([requirement]).proven === 1).map(provenByOf))), ...others);
    }
    if (evalCheck !== undefined && evalCheck.label !== "Not run") parts.push(`${evalCheck.label}.`);
    // Only when a check did not simply pass: a description whose checks all passed says nothing more than it did (the table below lists them).
    const recorded = input.proof === undefined || input.proof.checks.every((check) => check.result === "pass") ? undefined : proofChecksSentence(input.proof);
    if (recorded !== undefined && input.requirementsPending !== true) parts.push(recorded);
    return parts.filter((part) => part !== "").join(" ");
  })();

  const changedLine = ((): string => {
    if (changed === undefined) return "The changed files have not been read yet.";
    if (changed.source === "worker") return "Reported by the worker, not checked against the code host.";
    const counted = changed.uncounted === undefined || changed.uncounted === 0 ? `+${number(changed.added ?? 0)} -${number(changed.removed ?? 0)}` : `at least +${number(changed.added ?? 0)} -${number(changed.removed ?? 0)}`;
    const files = `${number(changed.files)}${changed.complete ? "" : " or more"} ${changed.files === 1 && changed.complete ? "file" : "files"}, ${counted}${changed.complete ? "" : "; the list may be incomplete"}.`;
    const tests = changed.testsAdded === undefined ? "" : changed.testsAdded === 0 ? "" : ` ${plural(changed.testsAdded, "test")} added.`;
    return `${files}${tests}`;
  })();

  const testedAgainst = ((): string => {
    if (dependencies.length === 0) return noServicesWords(input);
    // Only plain real services are ever left out of the line (and counted); every fake, emulator, missing service and test account stays named.
    const plain = (dependency: EvidenceDependency) => dependency.label === "real" || dependency.label === "real_project_image" || dependency.label === "company_approved";
    const plainKept = new Set(dependencies.filter(plain).slice(0, Math.max(3, LIST_MAX - dependencies.filter((dependency) => !plain(dependency)).length)));
    // EMULATOR 1213: the services Rovara local AWS served are ONE entry that names the emulator and its release (`Rovara local AWS (AWS Emulator 1.0.1222, not real AWS): S3, DynamoDB, SQS`), where it first appears.
    const emulatedNames = dependencies.filter((dependency) => dependency.label === "rovara_local_aws").map((dependency) => raw(dependency.name, 40) || "a service");
    let emulatedSaid = false;
    const shown = dependencies.filter((dependency) => !plain(dependency) || plainKept.has(dependency)).flatMap((dependency) => {
      if (dependency.label !== "rovara_local_aws") return [serviceWords(dependency, input.asOf)];
      if (emulatedSaid) return [];
      emulatedSaid = true;
      return [`Rovara local AWS (AWS Emulator ${AWS_EMULATOR_ENGINE_VERSION}, not real AWS): ${emulatedNames.join(", ")}`];
    });
    const hidden = dependencies.filter(plain).length - plainKept.size;
    return `${[...shown, ...(hidden > 0 ? [`and ${hidden} more real ${hidden === 1 ? "service" : "services"}`] : [])].join(". ")}.`;
  })();

  const reviewsLine = ((): string => {
    const code = input.reviews.code; const security = input.reviews.security;
    const noted = new Set((input.reviews.notesOnly ?? []).map((entry) => entry.role));
    // A review that gave notes only never reads as passed: it did not block, so it is not a blocking review.
    const word = (role: "code" | "security", state: typeof code): string => noted.has(role) ? "gave notes only (not blocking)" : state === "passed" ? "passed" : "passed after the owner accepted its findings";
    const first = noted.size > 0 ? `Code review ${word("code", code)}. Security review ${word("security", security)}.` : code === security ? `Code review and security review ${code === "passed" ? "passed" : "passed after the owner accepted their findings"}.`
      : `Code review ${code === "passed" ? "passed" : "passed after the owner accepted its findings"}. Security review ${security === "passed" ? "passed" : "passed after the owner accepted its findings"}.`;
    const parts = [first];
    if (accepted.length > 0) parts.push(`**The owner accepted ${plural(accepted.length, "review finding")}.**`);
    if (second?.state === "agreed") parts.push("The second review found no blocking finding.");
    if (second?.state === "blocking") parts.push("**The second review did not pass.**");
    if (second?.state === "did_not_run") parts.push("**The second review did not run.**");
    if (input.reviews.partialDiff) parts.push("**The reviews saw only part of the change.**");
    if (input.reviews.sameModel) parts.push("**Same model as the build.**");
    return parts.join(" ");
  })();

  const riskLines = ((): string[] => {
    const reasons = [...input.risk.reasons.map((reason) => safeLine(reason, 200)), ...(hasSpecMismatch ? ["A mock does not match the pinned vendor API spec; check it before merging."] : [])];
    const first = riskJudged ? `${RISK_WORDS[riskLevel]}.${reasons[0] === undefined ? "" : ` ${reasons[0]}`}`
      : changed === undefined ? "Not judged yet, so it counts as high. Rovara is still reading the changed files."
        : "Not judged from the code host's list of changed files, so it counts as high.";
    // The evidence can only raise the level above what the caller gave; the caller's reasons are all kept (rule V5), the rest one per line.
    return [first, ...(riskJudged ? reasons.slice(1) : reasons)];
  })();

  const needsYou = ((): string => {
    // High risk is never "nothing else". The words claim no sign-in step: the Merge button does not ask for one (owner DEC 254zzz540).
    return count === 0 ? (riskLevel === "high" ? "The normal code review." : "The normal code review. Nothing else.") : `The ${count === 1 ? "item" : `${count} items`} below, then the normal code review.`;
  })();

  // ---- the drawers' summaries: fixed words and counts only
  const docsPassed = input.checks.flatMap(docsServiceOfPassed);
  const passedRows = input.checks.filter((row) => row.status === "passed" && row.madeByRovara !== true).length + docsPassed.length;
  const madePassed = input.checks.filter(isPlainMadePass).length;
  const tests = input.checks.reduce((sum, row) => sum + (row.status === "passed" ? row.passedTests ?? 0 : 0), 0);
  const checkParts = [
    `${passedRows + madePassed} of ${input.checks.length} passed${tests > 0 ? ` (${number(tests)} tests)` : ""}`,
    ...(madePassed > 0 ? [`${madePassed} with a Rovara-made mock`] : []), ...docsSummaryPart(docsPassed), ...(failed.length > 0 ? [`${failed.length} failed`] : []), ...(blocked.length > 0 ? [`${blocked.length} couldn't run`] : []),
    ...(notRun.length > 0 ? [`${notRun.length} not run`] : []), ...(known.length > 0 ? [`${known.length} already failing`] : []),
  ];
  const checksSummary = input.checks.length === 0 ? "Checks: none recorded" : `Checks: ${checkParts.join(", ")}`;

  const requirementsSummary = input.requirementsPending === true ? "Requirements and proof: being updated for the latest change" : counts === undefined ? undefined : `Requirements and proof: ${counts.proven} of ${counts.total} proven${counts.failed > 0 ? `, ${counts.failed} failed` : ""}${counts.passed + counts.passedNotProven > 0 ? `, ${counts.passed + counts.passedNotProven} not proven (checked)` : ""}${couldNotCheckWords(counts)}${counts.partly > 0 ? `, ${counts.partly} not proven (partly tested)` : ""}${counts.notTested > 0 ? `, ${counts.notTested} not proven (not tested)` : ""}${counts.alreadyFailing > 0 ? `, ${counts.alreadyFailing} not proven (${ALREADY_FAILING_WORDS})` : ""}`;

  const setupParts = ((): string[] => {
    const tally = new Map<string, number>();
    for (const dependency of dependencies) {
      const word = dependency.label === "recorded_fake" ? (serviceClass(dependency, input.asOf) === "old_fake" ? "old recorded fake" : "recorded fake") : dependency.label === "real" || dependency.label === "real_project_image" || dependency.label === "company_approved" ? "real service" : dependency.label === "rovara_made_fake" ? "fake made by Rovara" : dependency.label === "hand_written_fake" ? "hand-written fake" : dependency.label === "rovara_local_aws" ? "emulated AWS" : dependency.label === "not_available" ? "service not available" : dependency.label === "faked_by_tests" ? "service faked by the tests" : dependency.label === "test_account" ? "test account" : "vendor test mode";
      tally.set(word, (tally.get(word) ?? 0) + 1);
    }
    return [...tally].map(([word, n]) => (n === 1 ? `1 ${word}` : `${n} ${word}s`));
  })();
  const setupDetails = dependencies.filter((dependency) => dependency.label === "recorded_fake").map((dependency) => {
    const age = ageDays(dependency.approvedAt ?? dependency.recordedAt, input.asOf);
    return age === undefined ? undefined : `${raw(dependency.name, 40) || "a service"} recorded fake, ${dependency.approvedAt === undefined ? "recorded" : "approved"} ${number(age)} ${age === 1 ? "day" : "days"} ago`;
  }).filter((detail): detail is string => detail !== undefined);
  const setupSummary = `Test setup: ${[...(input.testedIn !== undefined && EVIDENCE_TIERS.includes(input.testedIn) ? [input.testedIn] : []), ...setupParts, ...setupDetails].join(", ") || "where the checks ran"}`;

  const reviewsNotesOnly = (input.reviews.notesOnly ?? []).length;
  const reviewsSummary = `Reviews: ${reviewsNotesOnly > 0 ? `${2 - reviewsNotesOnly} passed, ${reviewsNotesOnly} notes only (not blocking)` : input.reviews.code === "passed" && input.reviews.security === "passed" ? "2 passed" : "2 passed after accepted findings"}, ${plural(accepted.length, "finding")} accepted${second === undefined ? "" : second.state === "agreed" ? ", second review found no blocking finding" : second.state === "blocking" ? `, second review has ${plural(second.count, "blocking finding")}` : ", second review did not run"}${input.reviews.partialDiff ? ", saw only part of the change" : ""}${input.reviews.sameModel ? ", same model as the build" : ""}`;

  const drawers: PrVerdict["drawers"] = {
    ...(requirementsSummary === undefined ? {} : { requirements: requirementsSummary }), checks: checksSummary, setup: setupSummary, reviews: reviewsSummary,
    ...(input.browser === undefined ? {} : { screenshots: `Screenshots: ${plural(input.browser.pages, "page")} on the task page` }),
    ...(input.used === undefined || input.used.lessons + input.used.wikiPages <= 0 ? {} : { used: `What Rovara used: ${[...(input.used.lessons > 0 ? [plural(input.used.lessons, "lesson")] : []), ...(input.used.wikiPages > 0 ? [plural(input.used.wikiPages, "wiki page")] : [])].join(", ")}` }),
  };

  return {
    resultKind: result.kind, result: result.words, riskLevel, riskJudged, riskPhrase, count, heading,
    lines: { changed: changedLine, proven, testedAgainst, reviews: reviewsLine, risk: riskLines, needsYou }, items, drawers,
  };
}

// ---- the words of the verdict as markdown lines (one function, so the description and the Check say the same thing)

/** At most this many things to check are listed; the rest are counted in a last line. */
export const VERDICT_ITEMS_LISTED = 10;

/**
 * The verdict's six lines and its numbered list of things to check, as markdown lines (the heading and the drawers are the caller's). The six lines carry their bold labels; the list is empty when nothing needs a person; beyond
 * `listed` items the rest are one counted line. Every line is one inert line with no tag, so it can go in the description and, unchanged, in the "Rovara" Check's text (design rule 2.1.7: the same words everywhere).
 */
export function prVerdictMarkdown(verdict: PrVerdict, listed = VERDICT_ITEMS_LISTED): { six: string[]; list: string[] } {
  const six = [
    `**Changed** ${verdict.lines.changed}`, `**Proven** ${verdict.lines.proven}`, `**Tested against** ${verdict.lines.testedAgainst}`, `**Reviews** ${verdict.lines.reviews}`,
    `**Risk** ${verdict.lines.risk[0] ?? ""}`, ...verdict.lines.risk.slice(1).map((reason) => `  - ${reason}`), `**Needs you** ${verdict.lines.needsYou}`,
  ];
  const shown = verdict.items.slice(0, listed);
  const list = verdict.count === 0 ? [] : [
    "### Check these before you approve", "",
    ...shown.flatMap((item, index) => [`${index + 1}. **${item.title}**${item.detail === "" ? "" : ` ${item.detail}`}`, ...item.lines.map((line) => `${" ".repeat(String(index + 1).length + 2)}- ${line}`)]),
    ...(verdict.items.length > shown.length ? [`${shown.length + 1}. and ${verdict.items.length - shown.length} more things to check, listed on the task page.`] : []), "",
  ];
  return { six, list };
}

/** What the "Rovara" Check is given of a verdict (`RovaraCheckInput.verdict`): the result kind, the heading, and the six lines and the list as body lines. */
export function prVerdictForCheck(verdict: PrVerdict): { resultKind: string; heading: string; body: string[] } {
  const { six, list } = prVerdictMarkdown(verdict, verdict.items.length);
  return { resultKind: verdict.resultKind, heading: Array.from(verdict.heading).slice(0, 200).join(""), body: [...six, ...(list.length === 0 ? [] : ["", ...list.slice(0, -1)])] };
}
