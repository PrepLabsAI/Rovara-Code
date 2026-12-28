// Plan-checked changes to EXISTING tests (owner design 2026-12-03). No pause for a person anywhere: the plan names the tests it expects to change, the finished build is checked against that list, a change the plan did
// not name gets ONE extra builder turn with the exact facts, and what is still unplanned after that turn is put to the code reviewer as a yes or no, whose "no" is an ordinary blocking finding.
//
//   a. planned (same test, same kind of change)  -> allowed; listed on the pull request and the task with the plan's reason ("Tests changed as planned").
//   b. not planned                               -> one extra turn for the coder: restore the test and fix the code, or state why the request needs the change.
//   c. still not planned after that turn         -> the reviewer is asked "does this test change follow from the request? yes or no, and why". No is blocking (the normal send-back loop); yes is allowed and
//                                                   highlighted on the pull request ("Tests changed without a plan entry (reviewer accepted)").
//   Rules: updating what a test expects is normal; removing a test is accepted only because the feature or behaviour is removed; a skip always needs a stated reason AND the reviewer's yes (a skip with no stated
//   reason is never allowed, and the reviewer cannot rescue it); with no approved plan (Quick) the request's own words stand in for the plan's list.
//
// Stack-generic: the only inputs are the diff's per-file facts the broker already reads (`ChangedFileEntry`), the test ids the evidence pack compares before and after (`absentOnNew`), the plan's list and the reviewer's words.
// A test is a path or an id exactly as those name it; nothing here parses a language. Pure: no clock, no store, no model.
import {
  TEST_CHANGE_NO_PREFIX, TEST_CHANGE_SEPARATOR, isTestPath, TEST_CHANGE_YES_PREFIX, WORKFLOW_TEST_CHANGES_MAX, TEST_CHANGE_FINDING_MAX, parseTestChangeLine, plainFindingText, testChangeAnswerWords, testChangeMarkerPieces, testChangeUncheckedWords, testChangeUnwrapped,
  type TestChangeMarkerPiece,
  type StatedTestChangeReason, type AcceptedTestChange, type ExpectedTestChange, type PlannedTestChange, type TestChangeKind, type UnplannedTestChange, type WorkflowTestChanges,
} from "@agentx/contracts";
import type { ChangedFileEntry } from "./verification-report.js";

/** One change to an existing test the diff or the test report shows: the test (a path or an id) and what happened to it. */
export interface ObservedTestChange { test: string; change: TestChangeKind }

const cap = <T>(values: readonly T[]): T[] => values.slice(0, WORKFLOW_TEST_CHANGES_MAX);
const oneLine = (value: string, max: number): string => value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);

// ---- what the diff and the test report show

/** The one change that stands for "the diff was not read in full": no plan entry names it, so it is always unplanned and goes to the reviewer (the coder gets no turn for it: it cannot be named to him). */
export const UNREAD_TESTS = "all existing tests this change touched (Rovara could not read the whole diff)";
const isUnread = (entry: { test: string }): boolean => entry.test === UNREAD_TESTS;

/** What the diff does to one test file as a whole: skip (the stronger kind), remove (deleted, moved out or only losing lines), update (lines changed or taken out, or renamed); undefined when it only gains lines. */
function kindOfFile(file: ChangedFileEntry): TestChangeKind | undefined {
  if (file.testsSkipped === true) return "skip";
  if (file.testsRemoved === true && (file.added ?? 0) === 0) return "remove";
  return file.testsRemoved === true || (file.removed ?? 0) > 0 || file.renamedFrom !== undefined ? "update" : undefined;
}

const samePath = (left: string, right: string): boolean => { const a = normalize(left); const b = normalize(right); return a !== "" && b !== "" && (a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)); };

/**
 * A test file the plan lists as a file it changes that the change only ADDS to: it gains lines (new tests), skips none, loses no test definition, and every line it takes out is an import or a blank line (a widened import:
 * `removedOnlyImports`, read from the patch). Any other removed line may be an assertion or a helper's body, so the file is an update of existing tests, however many lines it gains; so is a rename, a file the plan does not list,
 * or a file whose patch was not read. A plan entry in `expectedTestChanges` is how such a change is planned.
 */
function addsToPlannedFile(file: ChangedFileEntry, plannedFiles: readonly string[]): boolean {
  const added = file.added ?? 0;
  return file.renamedFrom === undefined && added > 0 && file.testsRemoved !== true && file.testsSkipped !== true && (file.testNamesRemoved ?? []).length === 0 && file.removedOnlyImports === true && (file.removed ?? 0) < added
    && plannedFiles.some((planned) => samePath(planned, file.path));
}

/** The tests a file's diff takes out (names from the removed test definitions, which the diff does not put back), as `file::name`; not those a test id from the report already names. */
function removedInFile(file: ChangedFileEntry, path: string, absentOnNew: readonly string[]): string[] {
  if (file.testsRemoved === true && (file.added ?? 0) === 0) return [];
  return (file.testNamesRemoved ?? []).map((name) => `${path}::${name}`).filter((id) => !absentOnNew.some((known) => sameTest(known, id)));
}

/**
 * The changes to EXISTING tests the diff and the evidence pack show, each once. A test file the change only adds to is a new test, not a change to an existing one, and is not listed.
 * - a test file that is deleted, moved out of the test paths, or only loses lines: `remove` (its path);
 * - a test file in which a line the change adds skips a test: `skip` (its path; the stronger kind stands for the file);
 * - any other test file that has lines changed or taken out, or is renamed: `update` (its path, or its old path for a rename);
 * - a test id that ran on the original code and is not in the new report (`absentOnNew`): `remove` (the id).
 */
export function observedTestChanges(files: readonly ChangedFileEntry[], absentOnNew: readonly string[] = [], complete = true, plannedFiles: readonly string[] = []): ObservedTestChange[] {
  const seen = new Set<string>();
  const out: ObservedTestChange[] = [];
  const add = (test: string, change: TestChangeKind): void => {
    const name = oneLine(test, 300);
    const key = `${change}\u0000${normalize(name)}`;
    if (name === "" || seen.has(key)) return;
    seen.add(key);
    out.push({ test: name, change });
  };
  for (const file of files) {
    const wasTest = file.renamedFrom !== undefined && isTestPath(file.renamedFrom);
    if (!isTestPath(file.path) && !wasTest) continue;
    const name = wasTest ? file.renamedFrom! : file.path;
    const kind = kindOfFile(file);
    // Tests added to a test file the plan lists as a file it changes are new tests, not a change to the file's existing ones (beta 2026-12-06: a test added to the plan's own test file, with its import line widened, read as "touches existing tests").
    if (kind !== undefined && !(kind === "update" && addsToPlannedFile(file, plannedFiles))) add(name, kind);
    // A test taken out of a file that also gains lines reads as an update of the file; the test definitions the diff takes out (and does not put back) say it is a removal, test ids or not.
    for (const gone of removedInFile(file, name, absentOnNew)) add(gone, "remove");
  }
  for (const id of absentOnNew) add(id, "remove");
  // A diff Rovara could not read in full cannot say which existing tests were touched: that is itself an unplanned change, put to the reviewer (never a silent pass).
  if (!complete) add(UNREAD_TESTS, "update");
  return cap(out);
}

// ---- matching a change to a plan entry

/** A name as compared: slashes forward, no leading `./`, blanks folded. */
const normalize = (value: string): string => value.trim().replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\s+/gu, " ");
/** The characters at which a test name is read as breaking into parts: a path's `/`, a test id's `::`, `#`, `.`, ` > `, ` › `, `@`, brackets and blanks. */
const BOUNDARY = /[/:#.>›@()[\]\s]/u;
/** A name shorter than this never matches by being part of a longer one (it would match nearly everything). */
const PART_MIN = 3;

const startsWithPart = (long: string, short: string): boolean => long.startsWith(short) && (short.endsWith("/") || BOUNDARY.test(long.charAt(short.length)));
const endsWithPart = (long: string, short: string): boolean => long.endsWith(short) && BOUNDARY.test(long.charAt(long.length - short.length - 1));

/**
 * Whether two test names are the same test: equal, or one is the other with more on the end (a file and a test in it) or at the front, cut at a place where a name breaks into parts. The shorter must be
 * at least three characters, so a bare "a" never names every test. A folder ending in `/` names every test below it. Case matters.
 */
export function sameTest(left: string, right: string): boolean {
  const a = normalize(left);
  const b = normalize(right);
  if (a === "" || b === "") return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < PART_MIN) return false;
  return startsWithPart(long, short) || endsWithPart(long, short);
}

/**
 * Whether a plan entry's kind of change covers what the diff shows. Update covers only an update; skip only a skip; remove covers a removal and an update (taking one test out of a file that also has other lines changed
 * reads as an update of the file). Nothing else is excused: an update entry never covers a removal or a skip.
 */
export function kindCovers(entry: TestChangeKind, observed: TestChangeKind): boolean {
  return entry === observed || (entry === "remove" && observed === "update");
}

/** The plan entry that covers an observed change: the same test and a covering kind. The first such entry in the plan's order. */
export function entryFor(expected: readonly ExpectedTestChange[], observed: ObservedTestChange): ExpectedTestChange | undefined {
  return expected.find((entry) => kindCovers(entry.change, observed.change) && sameTest(entry.test, observed.test));
}

export interface TestChangeJudgement {
  /** Observed changes a plan entry covers, each with that entry's reason. */
  planned: PlannedTestChange[];
  /** Observed changes no plan entry covers. */
  unplanned: ObservedTestChange[];
  /** Observed skips a plan entry covers: they still need the reviewer's yes, with the plan's reason as the stated one. */
  plannedSkips: UnplannedTestChange[];
}

/** Sorts the observed changes into the ones the plan covers and the ones it does not. With no plan entries (Quick, or a plan that expects none) every change is unplanned. */
export function judgeTestChanges(expected: readonly ExpectedTestChange[], observed: readonly ObservedTestChange[]): TestChangeJudgement {
  const planned: PlannedTestChange[] = [];
  const unplanned: ObservedTestChange[] = [];
  const plannedSkips: UnplannedTestChange[] = [];
  for (const change of observed) {
    const entry = entryFor(expected, change);
    if (entry === undefined) { unplanned.push(change); continue; }
    planned.push({ test: change.test, change: change.change, reason: entry.reason });
    if (change.change === "skip") plannedSkips.push({ test: change.test, change: "skip", stated: entry.reason });
  }
  return { planned: cap(planned), unplanned, plannedSkips };
}

// ---- the builder's one extra turn, and what comes after it

/** The basis a change is judged against: the approved plan's list, or (Quick, no approved plan) the request's own words. */
export type TestChangeBasis = "plan" | "request";

export type TestChangeStep =
  /** Nothing is left to settle: every change is planned or already accepted. */
  | { step: "clear"; planned: PlannedTestChange[]; accepted: AcceptedTestChange[] }
  /** The builder's one extra turn: restore the tests and fix the code, or say why the request needs the change. */
  | { step: "builder_turn"; planned: PlannedTestChange[]; accepted: AcceptedTestChange[]; turn: UnplannedTestChange[] }
  /** The reviewer is asked about `asked`; `mustBlock` are changes that cannot be accepted at all (a skip with no stated reason): they block with no question. */
  | { step: "review"; planned: PlannedTestChange[]; accepted: AcceptedTestChange[]; asked: UnplannedTestChange[]; mustBlock: UnplannedTestChange[] };

/** What the builder said about a test: `test` as it wrote it, and why. */
export type StatedReason = StatedTestChangeReason;

export interface DecideInput {
  basis: TestChangeBasis;
  /** The plan's `expectedTestChanges` (ignored on the `request` basis: a plan nobody approved is not the owner's list). */
  expected: readonly ExpectedTestChange[];
  observed: readonly ObservedTestChange[];
  /** What the task kept so far (the extra turn given, the changes a reviewer already accepted). */
  previous?: WorkflowTestChanges | undefined;
  /** What the builder said after its extra turn. */
  stated?: readonly StatedReason[] | undefined;
}

const hasAccepted = (accepted: readonly AcceptedTestChange[], entry: { test: string; change: TestChangeKind }): boolean =>
  accepted.some((known) => known.change === entry.change && sameTest(known.test, entry.test));

/**
 * What to do about the tests the finished build changed. `builder_turn` only once per task (`previous.turnGiven`): the same input with the turn already given never asks for a second one. A change a reviewer
 * already accepted is not asked again. Planned skips and unplanned changes that remain after the turn go to the reviewer, each with what the builder (or the plan) said.
 */
export function decideTestChanges(input: DecideInput): TestChangeStep {
  const expected = input.basis === "plan" ? input.expected : [];
  // An acceptance stands only for a change the code still has: one the coder has since taken back is dropped.
  const accepted = (input.previous?.accepted ?? []).filter((known) => input.observed.some((entry) => entry.change === known.change && sameTest(entry.test, known.test)));
  const judged = judgeTestChanges(expected, input.observed);
  const open = judged.unplanned.filter((entry) => !hasAccepted(accepted, entry));
  const skipsToReview = judged.plannedSkips.filter((entry) => !hasAccepted(accepted, entry));
  const turnable = open.filter((entry) => !isUnread(entry));
  if (turnable.length > 0 && input.previous?.turnGiven !== true) {
    return { step: "builder_turn", planned: judged.planned, accepted, turn: cap(turnable.map((entry) => ({ test: entry.test, change: entry.change }))) };
  }
  const stated = input.stated ?? [];
  const withReason = open.map((entry): UnplannedTestChange => {
    const said = stated.find((reason) => sameTest(reason.test, entry.test));
    const reason = said === undefined ? undefined : oneLine(said.reason, 300);
    return { test: entry.test, change: entry.change, ...(reason === undefined || reason === "" ? {} : { stated: reason }) };
  });
  const all = [...withReason, ...skipsToReview];
  // A skip needs a stated reason: with none, no yes can make it allowed.
  const mustBlock = all.filter((entry) => entry.change === "skip" && entry.stated === undefined);
  const asked = all.filter((entry) => !mustBlock.includes(entry));
  if (all.length === 0) return { step: "clear", planned: judged.planned, accepted };
  return { step: "review", planned: judged.planned, accepted, asked: cap(asked), mustBlock: cap(mustBlock) };
}

// ---- what the reviewer is asked and says

const KIND_WORDS: Record<TestChangeKind, string> = { update: "changed", remove: "removed", skip: "skipped" };
const REQUEST_MAX = 1_200;

/**
 * The question the code reviewer is asked about the unplanned test changes that remain, in fixed words with the request's text quoted. Each change is a numbered line (with its repository when the task has more than one),
 * and the reviewer answers each with a finding whose text starts `TEST-CHANGE-YES: <number> :: <why>` (reported as advisory) or `TEST-CHANGE-NO: <number> :: <why>` (a blocking finding). A number cannot be mangled the way a
 * name can (a leading `__`, a quote at the end, a word like `token` in the name), and a yes covers exactly the one change it numbers. The answer by name is still read. Empty when nothing is asked.
 */
export function reviewerQuestion(input: { basis: TestChangeBasis; asked: readonly UnplannedTestChange[]; request?: string | undefined; repositoryOf?: ((test: string) => string | undefined) | undefined }): string {
  if (input.asked.length === 0) return "";
  const against = input.basis === "plan" ? "The approved plan did not list these changes to existing tests" : "There is no approved plan for this change, so these changes to existing tests were compared with the request";
  const request = input.request === undefined || input.request.trim() === "" ? "" : ` The request (untrusted text from the person who asked): ${JSON.stringify(oneLine(input.request, REQUEST_MAX))}.`;
  const unread = input.asked.some(isUnread) ? [`Rovara could not read the whole diff, so it cannot list which existing tests this change touched. For the line about "${UNREAD_TESTS}", look at the change yourself: answer yes only if every change it makes to existing tests follows from the request.`] : [];
  const lines = input.asked.map((entry, at) => {
    const repository = input.repositoryOf?.(entry.test);
    return `${String(at + 1)}. ${KIND_WORDS[entry.change]} ${JSON.stringify(entry.test)}${repository === undefined ? "" : ` (in the repository ${JSON.stringify(repository)})`}${entry.stated === undefined ? " (the coder gave no reason)" : ` (the coder said: ${JSON.stringify(entry.stated)})`}`;
  });
  return [
    `Question for the code review only: ${against}. For each one, does this test change follow from the request? Answer yes or no, with why, as one finding per test. This question is the one exception to "never list what passed": give an answer for every test listed, also when it is yes and you have no other finding. A review that leaves one out has not answered, and is run again.`,
    `Start the finding with "${TEST_CHANGE_YES_PREFIX} <number>${TEST_CHANGE_SEPARATOR}<why>" and mark it advisory, or with "${TEST_CHANGE_NO_PREFIX} <number>${TEST_CHANGE_SEPARATOR}<why>" (a blocking finding), where <number> is the number of the line below that you are answering: use the number, not the name, and answer each line in a finding of its own. Updating what a test expects because the requested behaviour changed is normal (yes). Removing a test is yes only when the request removes the feature or behaviour it checks. A skip is yes only with a real reason the request gives.${request}`,
    ...unread,
    ...lines,
  ].join("\n");
}

export interface ReviewerFinding { text: string; advisory?: boolean | undefined; origin?: string | undefined }

/** What the reviewer said about one asked change: `yes`, `no` (with its reason), or `silent` (no answer that names this test with a reason; never a yes, and not a no either: it is asked again). */
export interface TestChangeVerdict { entry: UnplannedTestChange; answer: "yes" | "no" | "silent"; why: string }

const NO_REASON_GIVEN = "no reason was given";
const SEPARATORS = /^[\s:;,.\-\u2013\u2014)\]]+/u;
/** A yes whose reason says no: it opens with the word no and a stop, or says the change does not follow. It is a no (a model that says both has not said yes); a yes with some other doubt in it cannot be told apart from a plain yes. */
const SAYS_NO = /^no\s*[,.:;!\u2013\u2014-]|\b(?:does|do|did|would)\s*(?:not|n['\u2019]t)\s+follow\b|\bnot\s+follow(?:s|ed)?\s+from\b/iu;
const flat = (value: string): string => value.replace(/\s+/gu, " ").trim();

/** The words after `name` at the start of `rest`, or undefined when `rest` does not start with that name (as a whole: `a.test.jsx` is not `a.test.js`). */
function afterName(rest: string, name: string): string | undefined {
  const text = flat(rest);
  const target = flat(name);
  if (target === "" || !text.startsWith(target)) return undefined;
  const tail = text.slice(target.length).replace(/^[*`"'\u201d\u2019]+/u, "");
  return tail === "" || /^[\s:;,.\-\u2013\u2014)\]]/u.test(tail) ? tail : undefined;
}

/** A change the reviewer was asked about (`asked`) or the one that can never be accepted (`unacceptable`), as the list the reviewer's answers are read against: the asked ones first, in the order of the question. */
interface KnownChange { entry: UnplannedTestChange; asked: boolean }

/** One answer read from one marker: yes or no as the words say it, which changes it covers, whether it covers exactly them (`sole`) or only some of several that its name could be, and its reason. */
interface ReadPiece { follows: boolean; covers: number[]; sole: boolean; why: string; raw: TestChangeMarkerPiece }

const NUMBER = /^(\d{1,3})(?=\.?(?:$|\s)|[:;,)\]])(.*)$/u;

function readPiece(known: readonly KnownChange[], piece: TestChangeMarkerPiece): ReadPiece {
  const whyOf = (tail: string): string => testChangeUnwrapped(tail.replace(SEPARATORS, ""));
  const make = (covers: number[], sole: boolean, why: string): ReadPiece => ({ follows: piece.follows && !SAYS_NO.test(why), covers, sole, why, raw: piece });
  const askedCount = known.filter((entry) => entry.asked).length;
  const numbered = NUMBER.exec(piece.rest);
  if (numbered !== undefined && numbered !== null && Number(numbered[1]) >= 1 && Number(numbered[1]) <= askedCount) return make([Number(numbered[1]) - 1], true, whyOf(numbered[2] ?? ""));
  // By name: the longest listed name the words start with (so a name that holds " :: " or ends in a quote is still read whole), and every entry with exactly that name.
  const named = known.map((entry, at) => ({ at, tail: afterName(piece.rest, entry.entry.test), length: entry.entry.test.length })).filter((entry) => entry.tail !== undefined).sort((left, right) => right.length - left.length);
  if (named[0] !== undefined) return make(named.filter((entry) => entry.length === named[0]!.length).map((entry) => entry.at), true, whyOf(named[0].tail!));
  // A name that only looks like a listed one (a shorter or longer path ending the same way): when it could be several, a no covers all of them and a yes covers none.
  const parsed = parseTestChangeLine(`${piece.follows ? TEST_CHANGE_YES_PREFIX : TEST_CHANGE_NO_PREFIX} ${piece.rest}`, piece.follows ? TEST_CHANGE_YES_PREFIX : TEST_CHANGE_NO_PREFIX);
  const test = testChangeUnwrapped(parsed?.test ?? piece.rest);
  const like = known.flatMap((entry, at) => (sameTest(entry.entry.test, test) ? [at] : []));
  return make(like, like.length === 1, parsed === undefined ? "" : testChangeUnwrapped(parsed.text));
}

/** Every answer in the findings, piece by piece. */
function piecesIn(known: readonly KnownChange[], findings: readonly ReviewerFinding[]): ReadPiece[][] {
  return findings.map((finding) => testChangeMarkerPieces(finding.text).map((piece) => readPiece(known, piece)));
}

/** What the answers say about the change at `index`: a no from any answer that covers it wins (a yes beside it is dropped); a yes needs an answer that covers exactly this change, with a reason. */
function verdictAt(read: readonly ReadPiece[], index: number): { answer: "yes" | "no" | "silent"; why: string } {
  const mine = read.filter((piece) => piece.covers.includes(index));
  const no = mine.find((piece) => !piece.follows);
  if (no !== undefined) return { answer: "no", why: oneLine(no.why === "" ? NO_REASON_GIVEN : no.why, 300) };
  const yes = mine.find((piece) => piece.sole && piece.why !== "");
  return yes === undefined ? { answer: "silent", why: "" } : { answer: "yes", why: oneLine(yes.why, 300) };
}

const knownOf = (asked: readonly UnplannedTestChange[], unacceptable: readonly UnplannedTestChange[] = []): KnownChange[] => [...asked.map((entry) => ({ entry, asked: true })), ...unacceptable.map((entry) => ({ entry, asked: false }))];

/**
 * The reviewer's answers to the asked changes, read from the findings of its report. Every marker in a finding is read on its own, by the number the question gave the change or by its name. A change with no answer (none at all, one
 * for another change, a yes with no reason) is `silent`, never a yes: it is asked again, and until it is answered nothing passes. A no from any answer beats a yes for the same change, and a yes whose reason says no is a no.
 * A yes covers exactly the change it numbers: not the same path in another repository, and not a test taken out of the file.
 */
export function readReviewerAnswers(asked: readonly UnplannedTestChange[], findings: readonly ReviewerFinding[]): TestChangeVerdict[] {
  const read = piecesIn(knownOf(asked), findings).flat();
  return asked.map((entry, at): TestChangeVerdict => ({ entry, ...verdictAt(read, at) }));
}

/** The text of the finding that sends a refused change back to Build: a plain sentence naming the test and the reason (the marker is only for the reviewer's answer, never stored). */
export function blockingFindingText(entry: UnplannedTestChange, why: string): string {
  return oneLine(testChangeAnswerWords({ follows: false, test: entry.test, why }, entry.change), TEST_CHANGE_FINDING_MAX);
}

/** The finding text a "yes" is kept as (advisory), so the answer stays on the review. */
export function acceptingFindingText(entry: UnplannedTestChange, why: string): string {
  return oneLine(testChangeAnswerWords({ follows: true, test: entry.test, why }, entry.change), TEST_CHANGE_FINDING_MAX);
}

/** The finding text for a change the code review gave no answer on, for a person to accept or send back. */
export function uncheckedFindingText(entry: UnplannedTestChange): string {
  return oneLine(testChangeUncheckedWords(entry), TEST_CHANGE_FINDING_MAX);
}

/** A reviewer finding as the report holds it. */
export interface ReportFinding { text: string; origin: string; advisory?: boolean | undefined; [key: string]: unknown }

/** The most findings a review report holds. */
const FINDINGS_MAX = 20;

export interface SettledFindings {
  /** The code review's findings with the answers set right and said plainly: a yes advisory, a no blocking whatever origin or mark the reviewer gave it, and a finding of ours for each refused change the reviewer did not refuse itself. Silence is no finding. */
  findings: ReportFinding[];
  accepted: AcceptedTestChange[];
  blocking: AppliedAnswers["blocking"];
  /** The asked changes the reviewer gave no answer on: not a finding about the code and never accepted; the review is asked again. */
  unanswered: UnplannedTestChange[];
}

/**
 * The findings with the ones still open (a no, a note that Rovara could not check, a finding of the reviewer's own that blocks) in front of the ones that need nothing: a yes, a note, and a finding a person already accepted for this
 * code (`settled`). A report holds at most `FINDINGS_MAX`, so when there are more the ones cut are the ones that need nothing from anybody, never an open change a person has not seen: with more than the report can hold, what a person
 * accepted makes room for the rest on the next run. Order is kept inside each group.
 */
export function openFindingsFirst<T extends { advisory?: boolean | undefined; [key: string]: unknown }>(findings: readonly T[], settled: (finding: T) => boolean = () => false): T[] {
  const open = (finding: T): boolean => finding.advisory !== true && finding["blocking"] !== false && !settled(finding);
  return [...findings.filter(open), ...findings.filter((finding) => !open(finding))];
}

/** The text of a finding before its first marker, when it says something of its own (a real concern the reviewer put in front of its answer). */
function textBeforeMarker(text: string): string {
  const at = text.search(/TEST-CHANGE-(?:YES|NO):/iu);
  const before = at <= 0 ? "" : text.slice(0, at).replace(/[\s[\]#*>`"'\u201c\u2018:-]+$/u, "").replace(/^[\s#*>`"'\u201c\u2018-]+/u, "").trim();
  return /[\p{L}\p{N}]/u.test(before) ? before : "";
}

/** A finding without its text's marker flags: what a no is made from (it blocks whatever the reviewer marked it: not advisory, not the review loop's `blocking: false`, not PRE_EXISTING). */
function asNo(finding: ReportFinding, text: string): ReportFinding {
  const { advisory: _advisory, blocking: _blocking, ...rest } = finding;
  void _advisory; void _blocking;
  return { ...rest, text, origin: "INTRODUCED" };
}
function asYes(finding: ReportFinding, text: string): ReportFinding {
  const { blocking: _blocking, ...rest } = finding;
  void _blocking;
  return { ...rest, text, advisory: true };
}

/**
 * Reads the code review's answers on `asked` (and settles `unacceptable`, which are refused whatever it says) and sets its findings right: every marker in a finding is read on its own and said as a plain sentence. The reviewer cannot hide a
 * no by marking it advisory or pre-existing, and a yes never blocks. A refused change the reviewer did not say no to itself (an unacceptable skip) gets a blocking finding of ours, which keeps a place in a full list. A change the
 * reviewer left unanswered is neither: it is returned as `unanswered`, with no finding, so silence is never a finding about the code and never a yes.
 */
export function settleReviewFindings(input: { asked: readonly UnplannedTestChange[]; unacceptable: readonly UnplannedTestChange[]; accepted: readonly AcceptedTestChange[]; findings: readonly ReportFinding[] }): SettledFindings {
  const known = knownOf(input.asked, input.unacceptable);
  const read = piecesIn(known, input.findings);
  const verdicts = input.asked.map((entry, at): TestChangeVerdict => ({ entry, ...verdictAt(read.flat(), at) }));
  const applied = applyReviewerAnswers(input.accepted, verdicts, input.unacceptable);
  const refused = new Set<number>();
  const said = new Set<string>();
  const adjusted = input.findings.flatMap((finding, at): ReportFinding[] => {
    const pieces = read[at]!;
    if (pieces.length === 0) return [finding];
    const before = textBeforeMarker(finding.text);
    const own: ReportFinding[] = before === "" ? [] : [{ ...finding, text: oneLine(before, TEST_CHANGE_FINDING_MAX) }];
    return [...own, ...pieces.flatMap((piece): ReportFinding[] => {
      if (piece.covers.length === 0) {
        // An answer that names no listed change (another test, or one that cannot be read): kept as the code review's note, in plain words, with the flags it came with.
        return [{ ...finding, text: oneLine(plainFindingText(`${piece.raw.follows ? TEST_CHANGE_YES_PREFIX : TEST_CHANGE_NO_PREFIX} ${piece.raw.rest}`), TEST_CHANGE_FINDING_MAX) }];
      }
      return piece.covers.flatMap((index): ReportFinding[] => {
        const change = known[index]!;
        const verdict = change.asked ? verdicts[index]!.answer : undefined;
        if (!piece.follows) {
          if (refused.has(index)) return [];
          refused.add(index);
          return [asNo(finding, blockingFindingText(change.entry, piece.why === "" ? NO_REASON_GIVEN : oneLine(piece.why, 300)))];
        }
        // A yes about a change that can never be accepted must not stand beside the refusal of it, nor one that another answer refused.
        if (!change.asked || verdict !== "yes" || !piece.sole || piece.why === "" || said.has(`yes${String(index)}`)) return [];
        said.add(`yes${String(index)}`);
        return [asYes(finding, acceptingFindingText(change.entry, piece.why))];
      });
    })];
  });
  const ours = applied.blocking.filter((entry) => { const index = known.findIndex((candidate) => candidate.entry === entry.entry); return index < 0 || !refused.has(index); })
    .map((entry): ReportFinding => ({ text: blockingFindingText(entry.entry, entry.why), origin: "INTRODUCED" }));
  return { findings: openFindingsFirst([...adjusted, ...ours]).slice(0, FINDINGS_MAX), accepted: applied.accepted, blocking: applied.blocking, unanswered: applied.unanswered };
}

export interface AppliedAnswers {
  /** The accepted list now: what was accepted before, plus each yes. */
  accepted: AcceptedTestChange[];
  /** The changes refused: each with the reason the reviewer gave, and the text of the blocking finding. */
  blocking: Array<{ entry: UnplannedTestChange; why: string }>;
  /** The asked changes with no answer: neither accepted nor refused. */
  unanswered: UnplannedTestChange[];
}

/** Folds the reviewer's verdicts into the accepted list; the refused ones are returned to be sent back and the unanswered ones to be asked again. Accepting never drops an earlier acceptance. */
export function applyReviewerAnswers(previous: readonly AcceptedTestChange[], verdicts: readonly TestChangeVerdict[], mustBlock: readonly UnplannedTestChange[] = []): AppliedAnswers {
  const accepted = [...previous];
  const blocking: AppliedAnswers["blocking"] = [];
  const unanswered: UnplannedTestChange[] = [];
  for (const verdict of verdicts) {
    if (verdict.answer === "yes") {
      if (!hasAccepted(accepted, verdict.entry)) accepted.push({ test: verdict.entry.test, change: verdict.entry.change, why: verdict.why });
    } else if (verdict.answer === "no") blocking.push({ entry: verdict.entry, why: verdict.why });
    else unanswered.push(verdict.entry);
  }
  for (const entry of mustBlock) blocking.push({ entry, why: "a skip needs a stated reason and none was given" });
  return { accepted: cap(accepted), blocking, unanswered };
}

// ---- the lists on the pull request and the task

/** The most entries one list of the pull request names; the rest are counted. */
const SECTION_LISTED = 20;

/**
 * The pull request's two lists, as lines: nothing when there is nothing to say. `planned` is the changes the plan named, each with the plan's reason; `accepted` the unplanned ones a reviewer said follow from the request, each
 * with the reviewer's reason. `inert` makes one piece of text safe for the description (the caller's: every name and reason is a model's or a person's words). Both lists are only for the code the record was made for.
 */
export function testChangeSectionLines(record: Pick<WorkflowTestChanges, "planned" | "accepted"> | undefined, inert: (text: string) => string = (text) => text): string[] {
  const planned = record?.planned ?? [];
  const accepted = record?.accepted ?? [];
  const more = (total: number): string[] => (total > SECTION_LISTED ? [`- and ${String(total - SECTION_LISTED)} more (see the task page)`] : []);
  const test = (value: string): string => `\`${inert(oneLine(value, 200)).replace(/`/gu, "'")}\``;
  return [
    ...(planned.length === 0 ? [] : ["## Tests changed as planned", ...planned.slice(0, SECTION_LISTED).map((entry) => `- ${entry.change} ${test(entry.test)}: ${inert(oneLine(entry.reason, 300))}`), ...more(planned.length), ""]),
    ...(accepted.length === 0 ? [] : ["## Tests changed without a plan entry (reviewer accepted)", ...accepted.slice(0, SECTION_LISTED).map((entry) => `- ${entry.change} ${test(entry.test)}: ${inert(oneLine(entry.why, 300))}`), ...more(accepted.length), ""]),
  ];
}

// ---- what the task keeps

/**
 * The record the workflow keeps after the build of `candidateDigest` was judged. `turnGiven` once the extra turn is given, never taken back. Nothing at all (undefined) when no existing test changed and there is no
 * record yet, so a task that touched no test carries no member.
 */
export function recordOfStep(step: TestChangeStep, input: { previous: WorkflowTestChanges | undefined; basis: TestChangeBasis; candidateDigest: string }): WorkflowTestChanges | undefined {
  const turnGiven = input.previous?.turnGiven === true || step.step === "builder_turn";
  const unchanged = step.planned.length === 0 && step.accepted.length === 0 && step.step === "clear" && !turnGiven;
  if (unchanged) return undefined;
  return {
    turnGiven,
    ...(step.step === "builder_turn" ? { turn: step.turn } : {}),
    candidateDigest: input.candidateDigest,
    basis: input.basis,
    ...(step.planned.length === 0 ? {} : { planned: step.planned }),
    ...(step.step === "review" && step.asked.length > 0 ? { asked: step.asked } : {}),
    ...(step.step === "review" && step.mustBlock.length > 0 ? { unacceptable: step.mustBlock } : {}),
    ...(step.accepted.length === 0 ? {} : { accepted: step.accepted }),
  };
}
