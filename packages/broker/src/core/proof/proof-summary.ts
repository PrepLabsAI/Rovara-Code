// ONE-PLAN 1210 (PLAN.md section 5.5, Appendix A.4, milestone M4): the proof of a task as ONE record (`ProofSummary`), built from the facts the proof table, the check results, the browser pictures and the baseline already hold.
// Every requirement links to the evidence that covers it, the checks and pictures are listed, and `notChecked` says honestly what nothing covers. The pull request description, the task view, Slack and Linear all render from this record
// (contracts `proof-words.ts`), so "Ready to merge" cannot stand beside "0 of 2 proven".
//
// A requirement is PROVEN only by a passing check that verifies it: a test that fails without the change (`rowCountsAsProven`), a file read for a text edit in a document, a scenario that drove the app, or a browser assertion on the
// element, text or behaviour the requirement NAMES, run against the candidate build (`ProofAssertionInput`). A picture is evidence beside a requirement and never proves it (owner 2026-12-10: "complete and proper verification"); a visual
// requirement with only a picture reads "needs a check". Any failing assertion for a requirement makes it not proven. A check that only read files proves nothing about what code does (G1206-286: reading a code file's text is not proof, and Rovara does not
// plan such checks); a pass that stands on a Rovara-made mock, a doubted check or unconfirmed scripted replies is "checked, not proven". Pure: reads nothing, writes nothing, calls no model.
import { ALREADY_FAILING_WORDS, CHECKS_STILL_RUNNING_WORDS, PICTURE_ONLY_WORDS, VISION_HELD_REASON, checkedNotProvenRowWords, PROVEN_BY, proofLevelFor, proofReasonOf, proofSummaryLineOf, shownProofStateOf, type ProofShownState, provenByOfRuleKinds, requirementIsAboutFileText, requirementIsAboutFileTextBeyondNames, type CheckResult, type EvidenceRef, type NotCheckedItem, type ProofCandidate, type ProofCheck, type ProofPicture, type ProofPictureTrace, type ProofRequirement, type ProofSummary, type ProvenBy, type SignInMark } from "@agentx/contracts";
import { NOT_TESTED_REASONS, allAlreadyFailing, placedFieldsOf, PLACEMENT_EVIDENCE_LABEL, type NotTestedItem, type ProofCheckResult, type ProofEvidence, type ProofRow, type ProofScenarioRow, type ProofTable } from "./proof-table.js";
import { inertLine } from "./inert-text.js";

const TEXT_MAX = 300;
/** The longest requirement the words' list reads (a requirement is cut to `TEXT_MAX` only to be SHOWN). */
const WHOLE_TEXT_MAX = 20_000;
const NAME_MAX = 120;
/** The most pictures kept (the record's own cap). */
const PICTURES_MAX = 30;

/** Words for a failure we cannot tell from one that was already there: said until a stored baseline exists (M6a). */
export const NOT_TOLD_APART_WORDS = "failed (not told apart from old failures)";

/** A page picture of the change, from the browser run: where it was, the pictures (as links), and what the page logged before and after. */
export interface ProofPictureInput {
  page: string;
  before?: string | undefined;
  after: string;
  consoleErrors: { before: number; after: number };
  failedRequests: { before: number; after: number };
  /** What the run recorded of the two pictures and the page's visits; each is absent where the run did not record it. */
  bytes?: { before: number; after: number } | undefined;
  trace?: ProofPictureTrace | undefined;
  signedInAs?: string | undefined;
  capturedAt?: string | undefined;
}

/**
 * The stored known-failing baseline, when the parity lane's store (`ROVARA_VERIFICATION_RESULTS`) gives one: the ids of the checks that fail on the base branch. A check that fails now and is in this set is `failing_before`; one
 * that fails and is not in it is a new failure. HOOK: until the baseline is read here (M6a), a failure is `failing_before` only when this task's own run on the original code showed it (`alreadyFailing`), and otherwise it says
 * `NOT_TOLD_APART_WORDS`.
 */
export interface ProofBaseline {
  knownFailingCheckIds: ReadonlySet<string>;
  /**
   * The failing test ids of each check on the code before the change (the stored baseline, M6a, or this task's own run on the original code). With it a check that fails with EXACTLY ids that failed before is "failing before,
   * unchanged" (not proof against the change, not a stop), and one with any id outside the set is a new failure. Absent for a check: only `knownFailingCheckIds` says.
   */
  failingTestsByCheck?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
}

export interface ProofSummaryInput {
  table: ProofTable;
  claimTexts?: ReadonlyMap<string, string> | undefined;
  checkResults: readonly ProofCheckResult[];
  scenarioRows?: readonly ProofScenarioRow[] | undefined;
  pictures?: readonly ProofPictureInput[] | undefined;
  /** The browser assertions recorded for the requirements (see `ProofAssertionInput`); only those that ran against `candidateDigest` count. */
  assertions?: readonly ProofAssertionInput[] | undefined;
  /** The digest of the task's candidate build and of the approved plan the assertions were frozen with. Without them no assertion counts. */
  candidateDigest?: string | undefined;
  planDigest?: string | undefined;
  /** The roles each requirement names (written into the approved plan): an assertion must exist and hold for every one of them. */
  requirementRoles?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Requirement id to the pages whose picture is shown beside it, when the plan says so. Without it a picture is shown beside a requirement that names its page. */
  pictureCovers?: ReadonlyMap<string, readonly string[]> | undefined;
  baseline?: ProofBaseline | undefined;
  /** The failing test ids of each failed check in this run (from the evidence pack), compared with `baseline.failingTestsByCheck`. */
  failingTests?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Where the proof is shown (the task page's Proof tab); the evidence and the checks link there. Absent: no link. */
  proofLink?: string | undefined;
  /** Gaps the table does not know (from the profile and the run): added to the "Not checked" list. */
  notChecked?: readonly NotCheckedItem[] | undefined;
  candidate?: ProofCandidate | undefined;
  /**
   * DEEP-CHECK 1220 Issue 3: the check results of this code are not in yet (`checkResultsNotInYet`, the one rule): a requirement whose check has no result reads Checking, and a check or scenario with no result is not listed as "not checked".
   * Absent: every result that will come is in, and a missing one is final (Couldn't check).
   */
  checksPending?: true | undefined;
  /** The task stopped (blocked, closed or merged, `workflowStopped`): a review or picture check it waits on will not land, so the row reads its final state (Couldn't check), never Checking forever. */
  stopped?: true | undefined;
}

const clean = (text: string, max: number): string => inertLine(text, max);
/**
 * The rules' reasons that say the change weakened a test or the suite, or (N4, integration review 1214c) that a requirement to keep behaviour was not shown unchanged (its test did not pass on the unchanged code, or needed the new code: `test_keep_not_shown`, `test_keep_needed_new_code`): a detail row held back
 * by one still decides the merge.
 */
const WEAKENED_REASONS: ReadonlySet<string> = new Set(["test_weakened_existing", "run_suite_weakened", "test_keep_not_shown", "test_keep_needed_new_code"]);
/**
 * The merge gate's other structural signal (owner 2026-12-14): the table left this implementation-detail row out of its parent's decision (`ProofRow.implementationDetail`), and it reads Not proven or Couldn't check (`shown`: absent for
 * a proven row). A row the weakened-suite rules kept from Proven is never exempt (a weakened test is a fault of the change, not a gap in a detail's proof); a failed row never is; a pending review refuses Merge on its own flag whatever this says.
 */
function detailFieldOf(row: ProofRow, shown: ProofShownState | undefined): { implementationDetail?: true } {
  const exempt = row.implementationDetail === true && shown !== undefined && shown !== "failed" && shown !== "proven" && !WEAKENED_REASONS.has(row.ruleVerdict?.reason ?? "");
  return exempt ? { implementationDetail: true } : {};
}

/**
 * Whether a requirement's row counts as proven under the one rule: a test that fails on the original code proves it, and so does a file read for a text change in a document.
 */
export function rowCountsAsProven(row: ProofRow): boolean {
  // The strict rule of the test proof stays (G1206): the table marks a row "proven" only when the check that covers it passed AND shows it would fail without the change (or reads the file a text change is about). A plain
  // pass (`no_failing_run`, stored as no reason), a mock, a doubt or an always-passing check is "checked, not proven": the record never promotes it. A doubt the table set aside for a separate, reviewed proof carries no reason (`settleDoubts`).
  return row.result === "proven" && !row.evidence.some((item) => item.notProvenReason !== undefined);
}

/** The last path segment of a page (`/admin/orders?x=1` is `orders`), lower case: what a requirement names a page by. */
const pageName = (page: string): string => (page.split(/[?#]/u)[0] ?? "").split("/").filter((part) => part !== "").at(-1)?.toLowerCase() ?? "";

/** A picture of the page a requirement names (or the plan says covers it): shown as evidence beside the requirement, whatever else is true of it. It never proves anything. */
export function pictureShownFor(requirementId: string, text: string, picture: ProofPictureInput, covers?: ReadonlyMap<string, readonly string[]>): boolean {
  if (picture.after === "") return false;
  if (covers?.get(requirementId)?.includes(picture.page) === true) return true;
  const name = pageName(picture.page);
  const lower = text.toLowerCase();
  return lower.includes(picture.page.toLowerCase()) || (name !== "" && new RegExp(`(?:^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?:$|[^\\p{L}\\p{N}])`, "iu").test(lower));
}

/**
 * What a project test or browser check asserted for one requirement, as the run records it (FABLE-VISUAL-PROOF-1210 C.1). The assertion is frozen with the approved plan (`frozenWith` is the plan's digest, so the coder cannot
 * edit it) and runs on BOTH builds: `base` is its result on the unchanged code, `result` on the candidate. A requirement is proven only if every assertion held on the candidate and a positive one FAILED on the base (the existing
 * `expectOnBase: "fail"` rule). A negative assertion (`polarity: "negative"`, "not visible") passes on the base by nature and never proves alone. `role` is the role the assertion ran as, when the requirement names roles.
 */
export interface ProofAssertionInput {
  requirementId: string;
  /** The check's name: the proof says which check proved the requirement. */
  check: string;
  /** What it asserted on: "Export CSV button". It must be named by the requirement's own words to count for it. */
  target: string;
  polarity: "positive" | "negative";
  /** How the assertion ran (owner 2026-12-10): a real browser signed in or out, or a test as a role with a mocked session (sign-in simulated), or a plain test. The proof says it beside "Proven". */
  method: Exclude<ProvenBy, "file-read">;
  /** How a signed-in browser check signed in. A stand-in for a hosted service makes the method `browser-signed-in-standin` whatever `method` says: a stand-in is never worded as the real thing. */
  signIn?: SignInMark | undefined;
  role?: string | undefined;
  /** Its result on the candidate build. */
  result: "pass" | "fail";
  /** Its result on the unchanged code: `not_run` when the base app did not start (then nothing is proven: "couldn't check"). */
  base: "pass" | "fail" | "not_run";
  /** The digest of the candidate build it ran against; an assertion for any other build is ignored. */
  ranAgainst: string;
  /** The digest of the approved plan the assertion was written into; one frozen with any other plan is ignored. */
  frozenWith: string;
}

/** Words that never name a thing on their own: articles, joiners, pronouns and the generic nouns of a page ("the button", "the page", "text"). A target made only of them is not a named target. */
const GENERIC_TARGET_WORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "at", "by", "for", "with", "from", "as", "is", "are", "was", "be", "it", "its", "this", "that", "these", "those", "there", "here", "any", "all", "some", "one", "new", "old", "not", "no",
  "page", "pages", "button", "buttons", "element", "elements", "text", "texts", "link", "links", "field", "fields", "form", "forms", "screen", "screens", "view", "views", "section", "sections", "thing", "things", "item", "items", "content", "label", "labels", "value", "values", "component", "components", "box", "area", "something", "anything", "everything",
]);
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Whether the requirement puts the target in quotes: quoted text is a name the plan gave on purpose. */
const quotedIn = (requirementText: string, flat: string): boolean => new RegExp(`(["'\`\u2018\u2019\u201C\u201D])\\s*${escapeRegExp(flat).replace(/ /gu, "\\s+")}\\s*\\1`, "iu").test(requirementText) || new RegExp(`[\u2018\u201C]\\s*${escapeRegExp(flat).replace(/ /gu, "\\s+")}\\s*[\u2019\u201D]`, "iu").test(requirementText);
/**
 * A REAL named target (owner 2026-12-10): quoted text in the requirement, or at least one identifier-like token (a word of three or more letters or digits, or an identifier with `_`, `-`, `.`, `/`, `#` or a digit) that is not a stopword or a
 * generic noun. "the", "the page" and "button" name nothing; "Export CSV button" and "#export-csv" do.
 */
export function isNamedTarget(flat: string, requirementText: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(flat)) return false;
  if (flat.length >= 2 && quotedIn(requirementText, flat)) return true;
  return flat.split(/\s+/u).some((token) => {
    const word = token.replace(/^[^\p{L}\p{N}#]+|[^\p{L}\p{N}]+$/gu, "");
    if (GENERIC_TARGET_WORDS.has(word.toLowerCase())) return false;
    return Array.from(word.replace(/[^\p{L}\p{N}]/gu, "")).length >= 3 || (/[\p{L}\p{N}]/u.test(word) && /[_\-./#\p{N}]/u.test(word) && word.length >= 2);
  });
}
/** Whether the requirement's own words name the thing the assertion was made on: an assertion on any other element or text proves nothing for it. */
export function requirementNamesTarget(requirementText: string, target: string): boolean {
  const flat = target.replace(/\s+/gu, " ").trim();
  if (!isNamedTarget(flat, requirementText)) return false;
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(flat).replace(/ /gu, "\\s+")}(?:$|[^\\p{L}\\p{N}])`, "iu").test(requirementText);
}

export const ASSERTION_FAILED_WORDS = "a check that asserts it failed";
/** A file read is the weakest proof and proves only a requirement about a document's or file's text; a requirement about what something does is not proven by reading a file. */
export const FILE_READ_NOT_TEXT_WORDS = "reading a file does not show what this requirement asks for";

/** What the assertions say of one requirement: proven by these, or not proven and why (undefined: no assertion is recorded for it at all). */
type AssertionVerdict = { proven: ProofAssertionInput[]; provenBy: ProvenBy } | { notProven: string } | undefined;

/** The method an assertion is proven by: a signed-in check whose sign-in was a stand-in is the stand-in method, whatever the producer wrote. */
const methodOfAssertion = (assertion: ProofAssertionInput): ProvenBy => (assertion.method === "browser-signed-in" && assertion.signIn?.by === "standin" ? "browser-signed-in-standin" : assertion.method);
/** The stand-in mark of the assertions behind a requirement, when one of them signed in through a stand-in (the first names the service). */
const signInOf = (assertions: readonly ProofAssertionInput[]): SignInMark | undefined => assertions.find((assertion) => methodOfAssertion(assertion) === "browser-signed-in-standin")?.signIn ?? undefined;

/** The weakest way of a set of assertions (the last of `PROVEN_BY`): a requirement proven by a signed-in browser check and a plain test says "test", never more than every assertion behind it shows. */
const weakestMethod = (methods: readonly ProvenBy[]): ProvenBy => PROVEN_BY.filter((method) => methods.includes(method)).at(-1) ?? "test";

function assertionVerdict(requirementId: string, text: string, input: ProofSummaryInput): AssertionVerdict {
  const mine = (input.assertions ?? []).filter((assertion) => assertion.requirementId === requirementId && input.candidateDigest !== undefined && assertion.ranAgainst === input.candidateDigest && input.planDigest !== undefined && assertion.frozenWith === input.planDigest);
  if (mine.length === 0) return undefined;
  if (mine.some((assertion) => assertion.result === "fail")) return { notProven: ASSERTION_FAILED_WORDS };
  const named = mine.filter((assertion) => requirementNamesTarget(text, assertion.target));
  if (named.length === 0) return { notProven: "the check asserted something the requirement does not name" };
  const positives = named.filter((assertion) => assertion.polarity === "positive");
  if (positives.length === 0) return { notProven: "only a negative assertion (not visible) was made, and it passes without the change" };
  const missingRole = (input.requirementRoles?.get(requirementId) ?? []).find((role) => !named.some((assertion) => assertion.role === role));
  if (missingRole !== undefined) return { notProven: `no check asserts it for the ${missingRole} role` };
  if (positives.every((assertion) => assertion.base === "not_run")) return { notProven: "couldn't check: the unchanged code was not run" };
  if (!positives.some((assertion) => assertion.base === "fail")) return { notProven: "it passes without the change" };
  return { proven: named, provenBy: weakestMethod(named.map(methodOfAssertion)) };
}

function evidenceOf(row: ProofRow, link: string): EvidenceRef[] {
  // A doubted check set aside for a separate proof (`doubtSetAside`) is not credited with it: the row's note says it passed and does not count, and the checks list still shows it. Nor is an old check whose own review failed (`reviewSetAside`).
  return row.evidence.filter((item: ProofEvidence) => (item.state === "proven" || item.state === "passed") && item.doubtSetAside !== true && item.reviewSetAside !== true).map((item) => ({
    kind: item.kind === "scenario" ? ("browser" as const) : row.basis === "file_content" || (row.ruleVerdict?.kind === "change" && item.label === PLACEMENT_EVIDENCE_LABEL) ? ("file" as const) : ("check" as const),
    // The evidence label is the check's own; its proof note (CLEAN-PROOF-2) rides on the check (`reason` in the checks list) until the one notes[] model (PROOF-NOTES-CONTRACT-1213) carries it on the requirement too.
    label: clean(item.label, NAME_MAX), link,
  }));
}

/** The words of why a requirement is not proven, for the "Not checked" list. */
function whyNotProven(row: ProofRow): string {
  if (row.result === "failed") return "a check for it failed";
  // Every check for it could not run or was already failing: said so, never "no check covers it" beside a check that exists (the pull request says the same, from this record).
  if (row.result === "not_tested" && row.evidence.length > 0 && row.evidence.every((item) => item.state === "not_checked")) return allAlreadyFailing(row.evidence) ? `its check was ${ALREADY_FAILING_WORDS}` : "its check couldn't run";
  if (row.result === "partly_tested") return "part of it is not tested";
  // A check that PASSED for it says so, in the words of the pull request's row (never "no check covers it" beside a passing check): the table, the pull request and the task page read one reason.
  if (row.result === "passed") {
    const mocked = row.evidence.find((item) => item.notProvenReason !== undefined)?.notProvenReason;
    return proofReasonOf(checkedNotProvenRowWords(mocked, row.notProvenWhy)) ?? "it passed, but nothing shows it would fail without the change";
  }
  if (row.readOnly === true) return "its checks only read files; nothing ran the code";
  if (row.notProvenWhy !== undefined) return "the check that passed cannot tell the change from no change";
  if (row.evidence.some((item) => item.notProvenReason !== undefined)) return "the pass stands on a mock, a doubted check or unconfirmed scripted replies";
  return "no check or scenario covers it";
}

/** The verdict's reason, when the assertions say the requirement is not proven. */
const verdictWhy = (verdict: AssertionVerdict): string | undefined => (verdict !== undefined && "notProven" in verdict ? verdict.notProven : undefined);

/**
 * The state a person reads for a requirement that is not proven, one of four (`shownProofStateOf`, the one table): a check or an assertion that failed is Failed; a check that could not run, or an unchanged code that was not run, is Couldn't check;
 * everything else (no check covers it, only partly tested, checked but not proven) is Not proven. The reason sentence goes beside it in the row.
 */
function shownStateOf(row: ProofRow, ruled: string | undefined, assertionWhy: string | undefined): ProofShownState {
  if (row.result === "failed" || ruled === "failed" || assertionWhy === ASSERTION_FAILED_WORDS) return shownProofStateOf("failed");
  const couldNot = row.result === "not_tested" && row.evidence.length > 0 && row.evidence.every((item) => item.state === "not_checked");
  if (ruled === "could_not_check" || couldNot || assertionWhy?.startsWith("couldn't check") === true) return shownProofStateOf("could_not_check");
  return shownProofStateOf(row.result === "partly_tested" ? "partly_tested" : "not_proven");
}

/**
 * DEEP-CHECK 1220 Issue 3: whether a requirement that is not proven is still being checked (Checking), not finally unchecked. A failure is final and never Checking. It is Checking while the review or picture check it waits on is owed
 * (`pendingOf`, the merge gate's own signal), or while the check results of the code are not in yet (`checksPending`) and the requirement waits on a check: one linked to it with no result, or the test rule's "did not run". Any other
 * verdict of the test rule (a weakened test, a review that failed) does not wait on a result and stays as it is.
 */
function isChecking(row: ProofRow, ruled: ProofRow["ruleVerdict"], assertionWhy: string | undefined, checksPending: boolean, stopped: boolean): boolean {
  if (stopped || row.result === "failed" || ruled?.result === "failed" || assertionWhy === ASSERTION_FAILED_WORDS) return false;
  if (pendingOf(row).reviewPending) return true;
  if (!checksPending) return false;
  if (ruled !== undefined) return ruled.reason === "test_not_run";
  return row.evidence.some((item) => item.kind === "check" && item.state === "not_checked");
}

/** Why a requirement is not proven, and whether a check ran for it: a picture alone is evidence beside the requirement, never a check for it. */
function unprovenReading(row: ProofRow, verdict: AssertionVerdict, hasPicture: boolean, fileReadRefused: boolean, checksPending: boolean, stopped: boolean): { status: ProofRequirement["status"]; why: string; state: ProofShownState } {
  // Rung 1: the rule for a test Rovara wrote in its own change says why in its own fixed words (a review that failed names the reviewer's one line).
  const ruled = row.ruleVerdict !== undefined && row.ruleVerdict.result !== "proven" ? row.ruleVerdict : undefined;
  const reason = verdictWhy(verdict);
  if (fileReadRefused) return { status: "not_proven", why: reason ?? FILE_READ_NOT_TEXT_WORDS, state: "not_proven" };
  const checked = row.result === "failed" || row.result === "partly_tested" || row.result === "passed" || reason !== undefined || ruled?.result === "checked_not_proven";
  const status = checked ? "not_proven" : "not_checked";
  // Still being checked: a review on its way says what it waits on (the rule's own words); a check still running says that, never "couldn't run".
  if (isChecking(row, ruled, reason, checksPending, stopped)) return { status, why: pendingOf(row).reviewPending && ruled !== undefined ? ruled.words : CHECKS_STILL_RUNNING_WORDS, state: "checking" };
  return { status, why: ruled?.words ?? reason ?? (hasPicture && row.result === "not_tested" ? PICTURE_ONLY_WORDS : whyNotProven(row)), state: shownStateOf(row, ruled?.result, reason) };
}

/** Assertions on the thing the requirement names, frozen with the plan, held on the candidate and failing on the base: the checks that prove it. They never override a failure of the table's own checks. */
function assertionEvidence(verdict: AssertionVerdict, row: ProofRow, link: string): EvidenceRef[] | undefined {
  if (verdict === undefined || !("proven" in verdict) || (row.result !== "not_tested" && row.result !== "passed")) return undefined;
  return [...new Set(verdict.proven.map((assertion) => clean(`${assertion.check}: ${assertion.target}`, NAME_MAX)))].map((label) => ({ kind: "browser" as const, label, link }));
}

/** How a requirement the table proves says so: the one mapping from the kinds the rule says proved it (`provenByOfRuleKinds`: a test, a scenario, a signed-out page check, a signed-in check; the weakest label wins). A row with no rule verdict is a plain test. */
const testMethodOf = (row: ProofRow): ProvenBy => (row.ruleVerdict?.result === "proven" ? provenByOfRuleKinds(row.ruleVerdict.provenBy, { simulatedSignIn: row.ruleVerdict.simulatedSignIn, scenarioSignedIn: row.ruleVerdict.scenarioSignedIn, signedInStandIn: row.ruleVerdict.signIn?.by === "standin" })
  : provenByOfRuleKinds(["test"], { simulatedSignIn: row.ruleVerdict?.simulatedSignIn }));

/**
 * The merge gate's structural signal (owner 2026-12-13): the rule says the review of Rovara's test is still being asked, or (BV9P) the row is held while its picture check is owed (`picture_check_pending`), which refuses Merge
 * the same way; `picturePending` only changes the words that say what Rovara waits on. The words beside them are for display; Merge reads these flags.
 */
function pendingOf(row: ProofRow): { reviewPending: boolean; picturePending: boolean; measurePending: boolean } {
  const verdict = row.ruleVerdict;
  const reason = verdict === undefined || verdict.result === "proven" ? undefined : verdict.reason;
  // BV9W: a measure check's own "not reviewed yet" (the rule's `page` kind with `review_not_asked`) waits on the review of the browser checks, not on a test's. BVW2: so does a signed-in measure check's (the `signed_in` kind with
  // `review_not_asked`: rung 3's own signed-in rule never gives that reason), so Merge says it waits on the browser checks, never on the tests.
  const measurePending = reason === "review_not_asked" && (verdict?.kind === "page" || verdict?.kind === "signed_in");
  return { picturePending: reason === VISION_HELD_REASON, measurePending, reviewPending: reason === VISION_HELD_REASON || reason === "review_not_asked" };
}
const pendingMarks = (pending: ReturnType<typeof pendingOf>): { reviewPending?: true; picturePending?: true; measurePending?: true } => ({
  ...(pending.reviewPending ? { reviewPending: true as const } : {}), ...(pending.picturePending ? { picturePending: true as const } : {}), ...(pending.measurePending ? { measurePending: true as const } : {}),
});

/**
 * Whether the words' list reads the requirement as about a file's text: both on the shown text (cut to `TEXT_MAX`) and on the WHOLE text, so a behaviour word after the cut is not missed (OP-RULES 1227: tightening only, a row that reads as text
 * on the cut text and as behaviour on the whole one is behaviour). With a confirmed, passed text review (`reviewed`) the review stands over the words where `requirementIsAboutFileTextBeyondNames` allows it.
 */
const aboutFileText = (shown: string, whole: string, reviewed: boolean): boolean => {
  const everywhere = (reads: (text: string) => boolean): boolean => reads(shown) && reads(clean(whole, WHOLE_TEXT_MAX));
  return everywhere(requirementIsAboutFileText) || (reviewed && everywhere(requirementIsAboutFileTextBeyondNames));
};

function requirementOf(row: ProofRow, input: ProofSummaryInput): { requirement: ProofRequirement; why: string | undefined } {
  const rawText = input.claimTexts?.get(row.claimId) ?? row.requirement;
  const text = clean(rawText, TEXT_MAX);
  const link = input.proofLink ?? "";
  const pictures: EvidenceRef[] = (input.pictures ?? []).filter((candidate) => pictureShownFor(row.claimId, text, candidate, input.pictureCovers)).map((picture) => ({ kind: "picture" as const, label: clean(`Picture of ${picture.page}`, NAME_MAX), link: picture.after }));
  const verdict = assertionVerdict(row.claimId, text, input);
  // The independent review of Rovara's test goes on the record with the requirement it was asked about, proven or not.
  const testReview = row.ruleVerdict?.review;
  // The merge gate's structural signals (`pendingOf`): a test review still being asked, or a row held for its picture check.
  const pending = pendingOf(row);
  const make = (status: ProofRequirement["status"], evidence: EvidenceRef[], provenBy?: ProvenBy, signIn?: SignInMark, shown?: { state: ProofShownState; why: string }): ProofRequirement => ({
    id: row.claimId, text, status, evidence, ...(provenBy === undefined ? {} : { provenBy }), ...(provenBy === "change-files" && row.ruleVerdict !== undefined ? placedFieldsOf(row.ruleVerdict) : {}), ...(signIn === undefined || provenBy !== "browser-signed-in-standin" ? {} : { signIn }), ...(testReview === undefined ? {} : { testReview }),
    // The row carries its own state (one of four) and, when it is not proven, the reason (ONE-PLAN 1210 UX), like the pull request table.
    ...(row.notes === undefined ? {} : { notes: row.notes.map((note) => clean(note, 300)) }),
    state: shown?.state ?? "proven", ...(shown === undefined || proofReasonOf(shown.why) === undefined ? {} : { reason: clean(proofReasonOf(shown.why)!, 300) }),
    ...(shown === undefined ? {} : pendingMarks(pending)),
    ...detailFieldOf(row, shown?.state),
  });
  const unproven = (fileReadRefused = false): { requirement: ProofRequirement; why: string | undefined } => {
    const reading = unprovenReading(row, verdict, pictures.length > 0, fileReadRefused, input.checksPending === true, input.stopped === true);
    // X11: a requirement that is not proven still lists the checks that passed for it (the pull request's row does), so the page never reads "Evidence: None" beside a pull request that names them. They are listed, not credited: the state and the reason stay.
    // A requirement still being checked is not a gap: it carries its reason on its row and adds no "Not checked" line.
    return { requirement: make(reading.status, [...evidenceOf(row, link), ...pictures], undefined, undefined, { state: reading.state, why: reading.why }), why: reading.state === "checking" ? undefined : reading.why };
  };
  // A failing assertion for the requirement: not proven, whatever else passed.
  if (verdictWhy(verdict) === ASSERTION_FAILED_WORDS) return unproven();
  // The weakest evidence wins: a requirement the rule for a test in the change kept from Proven is not promoted by a browser assertion beside it.
  if (row.ruleVerdict !== undefined && row.ruleVerdict.result !== "proven") return unproven();
  let fileReadRefused = false;
  if (rowCountsAsProven(row)) {
    // A requirement proven only by reading the file says so ("Proven: file contents read", the weakest method), and only a requirement about a document's or file's text may be proven that way.
    if (row.basis !== "file_content") return { requirement: make("proven", [...evidenceOf(row, link), ...pictures], testMethodOf(row), row.ruleVerdict?.signIn), why: undefined };
    // OP-RULES 1227 (H3): a requirement the independent text review confirmed as file text and passed, for this code (`row.textReviewed`, set in proof-table.ts from the reviews kept for this code), is not overruled by the words' list where a document is the subject and holds text, and the only behaviour words it finds merely name something (`requirementIsAboutFileTextBeyondNames`: a user, an endpoint; an action word such as shows, returns, can, when keeps the words' reading). Without one (none, failed, for other code, doubted: `rowCountsAsProven` above), the words decide as before.
    if (aboutFileText(text, rawText, row.textReviewed === true)) return { requirement: make("proven", [...evidenceOf(row, link), ...pictures], "file-read"), why: undefined };
    fileReadRefused = true;
  }
  const checks = assertionEvidence(verdict, row, link);
  return checks === undefined || verdict === undefined || !("proven" in verdict) ? unproven(fileReadRefused) : { requirement: make("proven", [...checks, ...pictures], verdict.provenBy, signInOf(verdict.proven)), why: undefined };
}

/**
 * A failed check against the stored baseline. With test ids on both sides: failing before only when it fails with ids that ALL failed before (a failing id the baseline does not name is a new failure, never excused by the old ones);
 * without ids, the check as a whole is in the baseline or it is not.
 */
function failedBeforeBy(baseline: ProofBaseline, checkId: string, failing: readonly string[] | undefined): CheckResult {
  const before = baseline.failingTestsByCheck?.get(checkId);
  if (before !== undefined && failing !== undefined && failing.length > 0) return failing.every((id) => before.has(id)) ? "failing_before" : "fail";
  return baseline.knownFailingCheckIds.has(checkId) ? "failing_before" : "fail";
}

/**
 * Whether a failed check failed before the change. Test ids on both sides decide first (a new failing id is a new failure, whatever else was recorded); else the task's own run on the original code (`alreadyFailing`); else the
 * baseline's check ids; else it cannot tell (undefined).
 */
function failedBefore(result: ProofCheckResult, input: ProofSummaryInput): CheckResult | undefined {
  const { baseline } = input;
  const failing = input.failingTests?.get(result.checkId);
  if (baseline?.failingTestsByCheck?.get(result.checkId) !== undefined && failing !== undefined && failing.length > 0) return failedBeforeBy(baseline, result.checkId, failing);
  if (result.alreadyFailing === true) return "failing_before";
  return baseline === undefined ? undefined : failedBeforeBy(baseline, result.checkId, undefined);
}

/** A check's result in the record: a failure is `failing_before` when the baseline (or this task's own run on the original code) says it failed before, else `fail` with the "not told apart" reason while no baseline is stored. */
function checkOf(result: ProofCheckResult, input: ProofSummaryInput): ProofCheck {
  const found = resultOfCheck(result, input);
  // CLEAN-PROOF-2: the note rides in `reason`, which the Proof tab's checks list shows beside every check, a pass included; a check that did not run shows no note (nothing ran for it).
  if (result.proofNote === undefined || found.result === "could_not_run") return found;
  const note = clean(result.proofNote, 300);
  return { ...found, reason: found.reason === undefined ? note : `${found.reason}; ${note}` };
}

function resultOfCheck(result: ProofCheckResult, input: ProofSummaryInput): ProofCheck {
  const name = clean(result.label ?? result.checkId, NAME_MAX);
  const link = input.proofLink ?? "";
  if (result.status === "PASS") return { name, result: "pass", link };
  if (result.couldNotRun === true || result.status === "UNKNOWN") return { name, result: "could_not_run", ...(result.reason === undefined ? {} : { reason: clean(result.reason, 300) }), link };
  const before = failedBefore(result, input);
  if (before !== undefined) return { name, result: before, ...(before === "failing_before" ? { reason: "it fails the same way on the code before this change" } : {}), link };
  return { name, result: "fail", reason: NOT_TOLD_APART_WORDS, link };
}

function scenarioCheckOf(row: ProofScenarioRow, link: string): ProofCheck {
  return { name: clean(row.title, NAME_MAX), result: row.status === "PASSED" ? "pass" : row.status === "FAILED" ? "fail" : "could_not_run", link };
}

const pictureOf = (picture: ProofPictureInput): ProofPicture => ({
  page: clean(picture.page, 300), ...(picture.before === undefined ? {} : { before: picture.before }), after: picture.after,
  consoleErrors: { before: picture.consoleErrors.before, after: picture.consoleErrors.after }, failedRequests: { before: picture.failedRequests.before, after: picture.failedRequests.after },
  ...(picture.bytes === undefined ? {} : { bytes: { before: picture.bytes.before, after: picture.bytes.after } }),
  ...(picture.trace === undefined ? {} : { trace: picture.trace }),
  ...(picture.signedInAs === undefined ? {} : { signedInAs: clean(picture.signedInAs, 80) }),
  ...(picture.capturedAt === undefined ? {} : { capturedAt: picture.capturedAt }),
});

/** The record of a task's proof. The level is derived from the requirements and the checks (`proofLevelFor`), so it can never disagree with them. */
export function buildProofSummary(input: ProofSummaryInput): ProofSummary {
  const rows = input.table.rows;
  const built = rows.map((row) => requirementOf(row, input));
  const requirements = built.map((entry) => entry.requirement);
  // A check that gave no verdict and that no requirement lists as evidence is marked, so a repo with no CI asks the person's tick for it at Merge (`mergeProofStandingOf`).
  // The table names a listed check by its label, and two checks may share one: a label that more than one check result carries ties none of them, so a broken check never hides behind another's place in a requirement (it asks the tick).
  const listed = new Set(rows.flatMap((row) => row.evidence.filter((item) => item.kind === "check").map((item) => clean(item.label, NAME_MAX))));
  const named = input.checkResults.map((result) => checkOf(result, input));
  const shared = new Set(named.filter((check, index) => named.findIndex((other) => other.name === check.name) !== index).map((check) => check.name));
  const unlisted = (check: ProofCheck): ProofCheck => ((check.result === "could_not_run" || check.result === "failing_before") && (!listed.has(check.name) || shared.has(check.name)) ? { ...check, coversNoRequirement: true } : check);
  const checks = [...named.map(unlisted), ...(input.scenarioRows ?? []).map((row) => scenarioCheckOf(row, input.proofLink ?? ""))];
  const provenByPicture = new Set(requirements.filter((requirement) => requirement.status === "proven" && requirement.evidence.some((entry) => entry.kind === "picture")).map((requirement) => requirement.id));
  // What nothing covers: requirements that are not proven (with the reason), the plan's scenarios and checks that did not run, and the gaps the profile and the run name. A requirement a picture proved is not listed.
  // While the results are not in yet (`checksPending`), a check or scenario with no result is still running, not a gap: it is left out until its result is in (one the owner removed stays listed).
  const stillRunning = (item: NotTestedItem): boolean => input.checksPending === true && (item.reason === NOT_TESTED_REASONS.checkCouldNotRun || item.reason === NOT_TESTED_REASONS.scenarioNotExercised);
  const gaps: NotCheckedItem[] = [
    ...built.flatMap((entry) => (entry.why === undefined ? [] : [{ what: `Requirement ${entry.requirement.id}: ${entry.requirement.text}`, why: entry.why }])),
    ...input.table.notTested.filter((item: NotTestedItem) => item.kind !== "claim" && !provenByPicture.has(item.id) && !stillRunning(item)).map((item) => ({ what: `${item.kind === "scenario" ? "Scenario" : "Check"}: ${item.text}`, why: item.reason })),
    ...(input.notChecked ?? []),
  ];
  const notChecked = gaps.slice(0, 50).map((gap) => ({ ...gap, what: clean(gap.what, 200), why: clean(gap.why, 300) }));
  const record: ProofSummary = {
    level: proofLevelFor(requirements, checks), requirements, checks, pictures: (input.pictures ?? []).slice(0, PICTURES_MAX).map(pictureOf), notChecked,
    ...(input.candidate === undefined ? {} : { candidate: input.candidate }),
  };
  // The summary box (four counts and the two sentences) is worked out from the record itself, so it can never disagree with the rows under it.
  return { ...record, summary: proofSummaryLineOf(record) };
}
