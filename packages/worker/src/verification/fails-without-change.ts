// ONE-PROOF-PATH-DESIGN-1213 step P3 (section 2.3): a language-free "fails without the change" rule. Pure: it reads no file and runs nothing; `test-proof.ts` runs the sides and hands their results here.
//
// Three runs of the same check, on the same kind of copy (the clean proof round's, or the in-place swap's):
//   H  head code + head tests (it passed: only a passing check is compared).
//   B  base code + the change's added or changed test files (and its test-support files: `isTestSupportPath`), unchanged bytes.
//   C  the CONTROL: base code + base tests. Run only when B's answer needs it.
// The change's own non-test files are the only difference between B and H; the change's test files are the only difference between B and C. So, per test (when the runner's own report names it on head) or per check:
//   failed_on_old          the report shows the test RAN in B and failed (status failed or error). No text is read for the verdict.
//   new_code_missing_on_old  the same, where the test's OWN message says only that code the change added is missing (`SideTests.newCodeMissing`, DEEP-CHECK-PROOF-DROP-1224 F1). A more exact reason for the same verdict and the same
//                          credit, never a credit of its own; never when a build or dependency file changed (a missing package could be the build file's), and never from another test's message.
//   needs_change_to_load   the test did not run in B (absent from B's report, or the runner wrote no report there while it wrote one on head, or the text reads as a build or load failure), B exited non-zero, and C exited 0: the
//                          old code builds and its own tests pass, and only the change's non-test files make the new test load.
//   old_code_does_not_build  as above but C's own report shows the old code's tests failing here, so B's failure says nothing about the change (couldn't check). A C that failed WITHOUT running a test (a command that names
//                          the change's new test file, which the old code does not have; a suite with no test yet; a build that does not start) says nothing either way: the reading is then the older one, never a credit.
//                          ISSUE 3 (owner option A, 12-14): the one exception is a C whose FILTERED command built and then found no test matching the filter, in the runner's exact words (`controlBuiltNothingMatched`): that is the old code
//                          building with the new test not there yet, read as a C that passed. A compile or load error beside the sentence, a cut output, another exit code, a runner with no such words, or a B that says the same "nothing matched" (B never had the new test: no load failure) stays unknown.
//   passed_on_old          the test ran in B and passed.
// BUILD-FILE GUARD: when the change edited a build or dependency file (`isBuildFile`: the stack table's manifests, lockfiles and steering files, version pins, and the test runners' and compilers' own settings), a load failure in B could
// be the test library the change added, not the feature. Then one more side, BH (base source + the change's test AND build files), decides: it fails to load too -> needs_change_to_load; it passes -> passed_on_old; the test runs and
// fails -> failed_on_old. BH that could not run never credits.
// TEXT ONLY AS A FALLBACK: a check with no report on either side keeps the output reading (`failureVerdict`): an assertion or a missing name the change added proves only when C passed too (an old suite that already failed is no proof),
// a load failure becomes needs_change_to_load only with C, and a failure the text cannot tell stays unrecognized (a flaky old test in B must never read as proof). When C could not run, the reading is exactly today's.
// THE CONTROL'S COMMAND (B1, `old-code-control.ts`): when the check's command selects a test file the change ADDED, C runs it without those words (the old code's own tests), so C answers instead of failing on a file it does not have.
// Per test with C unknown (C could still not answer: no runner, a fault, no budget), a new test that did not run in B reads as B's text when that text is new_code_missing_on_old and no build file changed, as the whole check does (E2E 1215b).
// N5 (PROVEN-RATE-ANALYSIS-1214, S2): an exception the test raised inside a non-test file the change touched, at its innermost frame (`changed-code-exception.ts`: never the test's own setup, import or harness, never a library or an
// unchanged file), reads failed_on_old, and only when C PASSED: with C unknown it stays unrecognized, with C failing it is old_code_does_not_build.
// D5 (owner 2026-12-16): a C that failed by the old suite's own tests no longer blocks a new test's ASSERTION failure in B when C's command fails on exactly the same tests on head (H'): `unrelatedOldFailuresOnly` below.
// NEVER A FALSE PROVEN: every reading here is only "fails without the change"; a requirement is Proven only when the independent reviewer also passes the test (`contracts/test-requirement-proof.ts` T6). Guards here: a report that
// disagrees with its exit code, that is the very bytes head wrote, or that is cut short is no report (the caller's `SideTests`); a failing test OUTSIDE the change's test files in B (a flake, or a stop at the first failure before the new
// test ran) keeps an absent new test from reading needs_change_to_load; a skipped or missing test never proves. Review 1213: a side that holds exactly head's
// files (no code file changed: B when no build file changed either, BH when one did) never credits, since its failure can only be a flake or the environment (`sourceChanged`).
import { NO_TEST_MATCHED, STACK_ROWS, type RunnerId } from "@agentx/stacks";
import type { InstalledNames } from "../installed-names.js";
import type { CheckOutcome, TestProofReason, TestProofVerdict, TestResultStatus } from "@agentx/contracts";

export interface Reading { verdict: TestProofVerdict; reason: TestProofReason }

const reading = (verdict: TestProofVerdict, reason: TestProofReason): Reading => ({ verdict, reason });
export const FAILED_ON_OLD = reading("proves_change", "failed_on_old");
export const NEW_CODE_MISSING_ON_OLD = reading("proves_change", "new_code_missing_on_old");
export const NEEDS_CHANGE_TO_LOAD = reading("proves_change", "needs_change_to_load");
export const OLD_CODE_DOES_NOT_BUILD = reading("could_not_run_on_old", "old_code_does_not_build");
export const PASSED_ON_OLD = reading("does_not_prove", "passed_on_old");
export const TEST_MISSING_ON_OLD = reading("could_not_run_on_old", "test_missing_on_old");
export const LOAD_FAILURE_ON_OLD = reading("could_not_run_on_old", "load_failure_on_old");
export const UNRECOGNIZED_ON_OLD = reading("could_not_run_on_old", "unrecognized_failure_on_old");

/** What one side's run says about each test, from the runner's own report. */
export type SideTests =
  /** A report of this run (agreeing with its exit code, not the bytes head wrote): each test's status; `complete` when no test was cut; `failedOutside` when a test outside the change's test files FAILED (an assertion that ran);
   *  `newCodeMissing`: the change's tests that failed here and whose own message names only code the change added (`messageNamesOnlyNewCode`). */
  | { kind: "read"; statuses: ReadonlyMap<string, TestResultStatus>; complete: boolean; failedOutside: boolean; newCodeMissing?: ReadonlySet<string> }
  /** The runner wrote a report on head and none here: it stopped before any test ran (a build or load failure). */
  | { kind: "not_written" }
  /** No report to read. */
  | { kind: "none" };

/**
 * One side's run of one check: how it ended, today's reading of it from its output (`classifyEntry`), and what its report says. `noTestRan` (B1, DEEP-CHECK-1215 C): the runner's own structured report of this run, read for the
 * whole check, says no test RAN and failed: every failure it lists is a test FILE or package that did not load or build (or it wrote no report where head wrote one). That is a load failure read with no error text.
 */
export interface SideRun {
  after: CheckOutcome; exitCode: number | null | undefined; text: Reading; tests: SideTests; noTestRan?: boolean;
  /** B1: the tests this run's own trusted report shows failing or erroring, by id (only B's, read for the whole check). */
  failedTests?: readonly string[];
  /** D5: of those, the ones the report shows FAILED (an assertion), not errored (an exception, a collection, import or setup error). */
  assertionFailures?: readonly string[];
}

export interface CheckFacts {
  base: SideRun;
  /** The tests of the change's test files that PASSED on head, by id, from head's own report (which agreed with head's exit code). Undefined: head named none. */
  newTests: readonly string[] | undefined;
  /** The change edited a build or dependency file (`isBuildFile`). */
  buildChanged: boolean;
  /**
   * Deep check 1227: the package names each side has installed after its install (`installed-names.ts`): the candidate's, B's and BH's (when it ran). Absent: the runners keep no such list (a fake, the agent's sandbox), and the check reads as
   * it always did. `mayAlterTools`: the change edited a build file or a code file, so the installed packages could differ because of it (a list that cannot be read then credits nothing).
   */
  installed?: { head: InstalledNames; base: InstalledNames; headBuild?: InstalledNames | undefined; mayAlterTools: boolean; /** Only code files changed (no build file, and no changed file that could alter what is installed): both sides declare the same tools, so two readable lists that differ show a package that moved between two fetches (an unpinned dependency), never the change. */ onlyCode?: boolean } | undefined;
  /**
   * The change edited a file that is neither a test, test support nor a build file (its code). Without one, B (or BH, when a build file changed) holds exactly head's files: a failure there that head did not have is a flake or the
   * environment, never the change, so it never reads "fails without the change" (review 1213 P3).
   */
  sourceChanged: boolean;
  /**
   * C, when it ran; `ranAndFailed`: its own report shows a test of the old code failing or erroring (C's failure is then the old suite's, not "nothing to run"). `builtNothingMatched` (issue 3, owner option A): C failed only because the
   * check's filter named no test the old code has, in the runner's exact words and with no build or load error (`controlBuiltNothingMatched`): the old code built, and the new test did not exist there yet. It reads as a control that passed.
   */
  control?: (Pick<SideRun, "after" | "exitCode"> & { ranAndFailed?: boolean; builtNothingMatched?: boolean; /** B1: the tests C's own trusted report shows passing, by id. */ passedTests?: ReadonlySet<string>;
    /** Review of #2236: C's trusted report was cut (more tests than a report keeps), so its list cannot show that an old test failing in B passed in C. */ listCut?: boolean }) | undefined;
  /** B1: every test file the change touched is one it ADDED (no test file of the old code was edited), so no old test's id stands for a test the change rewrote. */
  testFilesOnlyAdded?: boolean;
  /** B1: the tests head's own trusted report shows passing, by id. With C's passing ids and `testFilesOnlyAdded`, a test head passed that the old code's own run does not have is one of the change's new tests, even for a runner whose report names no file. */
  headPassed?: ReadonlySet<string>;
  /** BH, when it ran. */
  headBuild?: SideRun | undefined;
  /**
   * D5 (owner 2026-12-16): when C failed by the old code's own tests, those failures beside the failures of C's SAME command run on head (H'), each from a trusted report that lists every failing test; `controlIds`: every test C's
   * report lists. Absent: H' did not run or could not be read (the old refusal stands).
   */
  oldSuite?: { controlFailed: ReadonlyMap<string, TestResultStatus>; headFailed: ReadonlyMap<string, TestResultStatus>; controlIds: ReadonlySet<string> } | undefined;
}

type CheckClass = { kind: "settled"; reading: Reading } | { kind: "load" | "new_code" | "assertion" | "exception" | "ran" | "unclear" };
const settled = (value: Reading): { kind: "settled"; reading: Reading } => ({ kind: "settled", reading: value });
const failedWithExit = (run: Pick<SideRun, "after" | "exitCode">): boolean => run.after === "failed" && run.exitCode !== null && run.exitCode !== undefined;

/** The whole check's class in one side: settled by how it ended (passed, timed out, not run), else what its failure reads as. A runner that reported on head and wrote nothing here did not get to run a test: a load failure. */
function checkClassOf(run: SideRun, headReported: boolean): CheckClass {
  if (!failedWithExit(run)) return settled(run.text);
  if (headReported && run.tests.kind === "not_written") return { kind: "load" };
  // The text's "missing new code" comes first only because it is the stricter reading where they differ (with no control, and beside a changed build file, `checkWithoutControl`); with a control both read the same.
  if (run.text.reason === "new_code_missing_on_old") return { kind: "new_code" };
  // B1: the structured report's "no test ran" is a load failure in any language, whatever the output says (an assertion's words cannot come from a run in which no test ran).
  if (run.noTestRan === true) return { kind: "load" };
  if (run.text.reason === "load_failure_on_old") return { kind: "load" };
  if (run.text.reason === "assertion_failed_on_old") return { kind: "assertion" };
  // N5: from the text only, the test raised an exception inside one of the change's non-test files (`exceptionFromChangedCode`); credited only with a control that passed (`checkReading`).
  if (run.text.reason === "failed_on_old") return { kind: "exception" };
  // B1: the text says nothing, but the run's own trusted report shows tests that RAN and failed: which tests they are decides, with the control (`ranReading`).
  if ((run.failedTests?.length ?? 0) > 0) return { kind: "ran" };
  return { kind: "unclear" };
}

/** One test's class in one side, from the side's report: settled when the report says what happened to it, `load` when it did not run while the side failed (and nothing else failed that could explain it). */
function testClassOf(run: SideRun, id: string): { kind: "settled"; reading: Reading } | { kind: "load" } {
  if (run.after !== "passed" && !failedWithExit(run)) return settled(run.text);
  const tests = run.tests;
  if (tests.kind === "not_written") return run.after === "failed" ? { kind: "load" } : settled(TEST_MISSING_ON_OLD);
  if (tests.kind === "none") return settled(run.after === "passed" ? PASSED_ON_OLD : UNRECOGNIZED_ON_OLD);
  const status = tests.statuses.get(id);
  if (status === "failed" || status === "error") return settled(FAILED_ON_OLD);
  if (status === "passed") return settled(PASSED_ON_OLD);
  if (status === "skipped" || !tests.complete || run.after === "passed") return settled(TEST_MISSING_ON_OLD);
  return tests.failedOutside ? settled(UNRECOGNIZED_ON_OLD) : { kind: "load" };
}

/** Whether the check is read per test: head's report named the change's tests, and B left a report to read them in (or wrote none where head did). */
export const perTestMode = (facts: CheckFacts): boolean => facts.newTests !== undefined && facts.newTests.length > 0 && facts.base.tests.kind !== "none";

const loadClass = (facts: CheckFacts): boolean => (perTestMode(facts)
  ? facts.newTests!.some((id) => testClassOf(facts.base, id).kind === "load")
  : ["load", "new_code"].includes(checkClassOf(facts.base, facts.newTests !== undefined).kind));

/** Whether C must run: B failed in a way only C can tell (a test that did not load, or, with no report, any failure the text reads). */
export function needsControl(facts: CheckFacts): boolean {
  if (perTestMode(facts)) return loadClass(facts);
  return ["load", "new_code", "assertion", "exception", "ran"].includes(checkClassOf(facts.base, facts.newTests !== undefined).kind);
}

type ControlState = "passed" | "failed" | "unknown";
function controlOf(facts: CheckFacts): ControlState {
  const control = facts.control;
  if (control === undefined) return "unknown";
  if (control.after === "passed") return "passed";
  if (!failedWithExit(control)) return "unknown";
  // A test of the old code that ran and failed always wins: the old suite is broken here, whatever else the output says.
  if (control.ranAndFailed === true) return "failed";
  return control.builtNothingMatched === true ? "passed" : "unknown";
}

/** A control output this long may have been cut at the front (only the tail of a check's output is kept): a build error before the runner's sentence could be gone, so it never reads as built. */
export const NOTHING_MATCHED_OUTPUT_MAX = 60_000;

/**
 * Issue 3 (owner option A, 12-14): whether C, the unchanged code running the check's own FILTERED command, failed only because no test matched the filter: the runner is one with exact words for it (`NO_TEST_MATCHED`, the stack
 * table), its exit code is exactly that case's, one of its sentences is in the output, none of its "did not build" words is, the output was not cut, and no report shows a test that ran. Anything else stays unknown, as before: a
 * module that failed to compile never credits a new test.
 */
export function controlBuiltNothingMatched(runner: RunnerId | undefined, run: { after: CheckOutcome; exitCode: number | null | undefined; output: string }, testsRan: boolean): boolean {
  const words = runner === undefined ? undefined : NO_TEST_MATCHED[runner];
  if (words === undefined || testsRan || run.after !== "failed" || run.exitCode !== words.exitCode) return false;
  if (Buffer.byteLength(run.output, "utf8") >= NOTHING_MATCHED_OUTPUT_MAX) return false;
  return words.sentences.some((sentence) => sentence.test(run.output)) && !words.notBuilt.some((pattern) => pattern.test(run.output));
}

/** A reading from a side that holds exactly head's files (no change to the code; BH, or B when no build file changed either): its failure is not the change's, so a credit there is only "could not tell". */
const sameAsHead = (value: Reading): Reading => (value.verdict === "proves_change" ? UNRECOGNIZED_ON_OLD : value);
/** B holds exactly head's files: nothing but the test and support files (laid over) and no build or code file changed. */
const baseIsHead = (facts: CheckFacts): boolean => !facts.sourceChanged && !facts.buildChanged;

/**
 * Whether BH must run: a build file changed, and either C passed and B's answer is a load failure (BH tells the change's code from its build files), or B's own reading credits the change while a code file changed too
 * (`buildGuarded`: the same tools on both sides, deep check 1227).
 */
export const needsHeadBuild = (facts: CheckFacts): boolean => facts.buildChanged && (controlOf(facts) === "passed" && loadClass(facts) || creditsBeforeGuard(facts));

// ---- Deep check 1227: a test counts as failed before only when both sides had the same test tools
//
// A build or dependency file the change edited can bring a TOOL a new test needs (a pytest plugin in tox.ini, a test library in a requirements file, a test extra or group in pyproject.toml). The original code's side does not have it, so the new test
// fails there for a missing tool, and B's reading was "fails without the change" although nothing the change's code did is in it. With a build file AND a code file changed, a credit from B therefore stands only when BH (the original source with the
// change's test AND build files, so the same tools as head) fails too: then the code is the difference. A BH that passes reads "passes without the change"; a BH that did not run, or that names nothing about the test, is never a credit.

/** Whether a credit from B must be confirmed by BH: the change edited a build file and a code file. */
const buildGuarded = (facts: CheckFacts): boolean => facts.buildChanged && facts.sourceChanged;

/** Whether B alone credits the check or one of its tests while BH is needed to confirm it (BH may not have run yet: the readings then are B's own). */
function creditsBeforeGuard(facts: CheckFacts): boolean {
  if (!buildGuarded(facts)) return false;
  return checkReading(facts).verdict === "proves_change" || (perTestMode(facts) && facts.newTests!.some((id) => testReading(facts, id).verdict === "proves_change"));
}

/**
 * Whether the side that gave the credit lacks a package the candidate has: the original code's side (B) or, when a build file and a code file changed, BH (the guard run). A test that fails where a package is missing fails for the
 * package, not for the code, so such a credit is never given (with or without a code change; the change's files need not be recognised: the two sides are asked what they have). A list that cannot be read credits nothing when the change could have altered
 * the packages. Versions are not compared, and the project's own package is not in a list. When only code files changed, two readable lists are not compared at all (drift, see `onlyCode`).
 */
function toolsLack(facts: CheckFacts, side: "base" | "headBuild"): boolean {
  const lists = facts.installed;
  if (lists === undefined) return false;
  const credit = side === "headBuild" ? lists.headBuild : lists.base;
  if (credit === undefined) return false;
  if (lists.head.state === "unreadable" || credit.state === "unreadable") return lists.mayAlterTools;
  // Only code changed: both sides declare the same tools, so a readable difference is drift (an unpinned dependency fetched again, a release between two rounds), never the change; a tool that could not be installed on one side is refused by the round itself (`recordToolsOf`).
  if (lists.onlyCode === true) return false;
  const have = new Set(credit.names);
  return lists.head.names.some((name) => !have.has(name));
}

/** B's credit for the whole check, confirmed by BH when a build file and a code file changed. Any other reading is B's. */
function guardedCheck(facts: CheckFacts, value: Reading): Reading {
  if (value.verdict !== "proves_change") return value;
  if (!buildGuarded(facts)) return toolsLack(facts, "base") ? UNRECOGNIZED_ON_OLD : value;
  const fromHeadBuild = headBuildCheck(facts.headBuild, facts.newTests !== undefined);
  if (fromHeadBuild.verdict !== "proves_change") return fromHeadBuild;
  return toolsLack(facts, "headBuild") ? UNRECOGNIZED_ON_OLD : value;
}

/** B's credit for one test, confirmed by BH's reading of the same test (no BH, or a BH that names nothing about the test, never confirms). */
function guardedTest(facts: CheckFacts, id: string, value: Reading): Reading {
  if (value.verdict !== "proves_change") return value;
  if (!buildGuarded(facts)) return toolsLack(facts, "base") ? UNRECOGNIZED_ON_OLD : value;
  const run = facts.headBuild;
  if (run === undefined) return UNRECOGNIZED_ON_OLD;
  const own = run.tests.kind === "none" ? undefined : testClassOf(run, id);
  const fromHeadBuild = own === undefined ? headBuildWithoutReport(run) : own.kind === "settled" ? own.reading : NEEDS_CHANGE_TO_LOAD;
  if (fromHeadBuild.verdict !== "proves_change") return fromHeadBuild;
  return toolsLack(facts, "headBuild") ? UNRECOGNIZED_ON_OLD : value;
}

/** The whole check's reading (also what stands for its tests when there are too many to list). */
export function decideCheck(facts: CheckFacts): Reading {
  const value = guardedCheck(facts, checkReading(facts));
  return baseIsHead(facts) ? sameAsHead(value) : value;
}

function checkReading(facts: CheckFacts): Reading {
  const headReported = facts.newTests !== undefined;
  const base = checkClassOf(facts.base, headReported);
  if (base.kind === "settled") return base.reading;
  if (base.kind === "unclear") return facts.base.text;
  const control = controlOf(facts);
  // C could not run (time, a fault): today's reading, never a better one. N5: today's reading of an exception is "unclear", so it needs a control that passed (an old suite that already fails here says nothing).
  // Review of #2216: missing new code with a changed build or dependency file needs BH, which runs only after a control that passed (a missing package segment the change's code imports, kotlinc "Unresolved reference 'gson'", reads as
  // an added name): with no control it is a load failure, never a credit.
  if (control === "unknown") return checkWithoutControl(facts, base.kind);
  if (control === "failed") return failedControlReading(facts, base.kind);
  if (oldTestFlaked(facts) || flakeHiddenByCut(facts, base.kind)) return UNRECOGNIZED_ON_OLD;
  if (base.kind === "ran") return newTestsFailedOnly(facts) ? FAILED_ON_OLD : UNRECOGNIZED_ON_OLD;
  if (base.kind === "assertion" || base.kind === "exception") return facts.base.text;
  if (!facts.buildChanged) return base.kind === "load" ? NEEDS_CHANGE_TO_LOAD : facts.base.text;
  const fromHeadBuild = headBuildCheck(facts.headBuild, headReported);
  return facts.sourceChanged ? fromHeadBuild : sameAsHead(fromHeadBuild);
}

/**
 * B1 (corpus case node-adv-flaky-old-test): a test of the OLD code failed in B and passed in C. B and C differ only in the change's test files, and the change edited no old test file, so that test is the same test on the same code:
 * its failure is a flake (or the new tests disturbing it), never the change. Read from the two reports' test ids, with no text; a report that names no failing test leaves the reading as it was.
 */
function oldTestFlaked(facts: CheckFacts): boolean {
  const passed = facts.control?.passedTests;
  return facts.testFilesOnlyAdded === true && passed !== undefined && (facts.base.failedTests ?? []).some((id) => passed.has(id));
}

/** Review of #2236: tests failed in B, but C's report was cut, so the flake guard cannot see whether one of them is an old test that passed in C: never a credit from a test that ran (an assertion, an exception, the report). */
const flakeHiddenByCut = (facts: CheckFacts, kind: CheckClass["kind"]): boolean => facts.control?.listCut === true && (kind === "assertion" || kind === "exception" || kind === "ran") && (facts.base.failedTests?.length ?? 0) > 0;

/**
 * B1: every test B's report shows failing is one of the change's NEW tests: head passed it, and the old code's own run (C) does not have it (and the change edited no old test file, so a new id is a new test). The test RAN on the old
 * code and failed: `failed_on_old`, read from three reports' ids with no text (node:test's report names no file, so this is its per-test reading).
 */
function newTestsFailedOnly(facts: CheckFacts): boolean {
  const passed = facts.control?.passedTests;
  const failed = facts.base.failedTests ?? [];
  return facts.testFilesOnlyAdded === true && passed !== undefined && facts.headPassed !== undefined && failed.length > 0 && failed.every((id) => facts.headPassed!.has(id) && !passed.has(id));
}

/** The whole check's reading when C could not run: today's reading, never a better one (an exception, or missing new code beside a changed build file, never credits). */
function checkWithoutControl(facts: CheckFacts, kind: CheckClass["kind"]): Reading {
  if (kind === "exception" || kind === "ran") return UNRECOGNIZED_ON_OLD;
  return kind === "new_code" && facts.buildChanged ? LOAD_FAILURE_ON_OLD : facts.base.text;
}

/** BH's reading of the whole check: it decides once a build file changed. BH that did not run never credits. */
function headBuildCheck(run: SideRun | undefined, headReported: boolean): Reading {
  if (run === undefined) return LOAD_FAILURE_ON_OLD;
  const cls = checkClassOf(run, headReported);
  if (cls.kind === "settled") return cls.reading;
  return cls.kind === "load" ? NEEDS_CHANGE_TO_LOAD : run.text;
}

/** One new test's reading (per-test mode only). */
export function decideTest(facts: CheckFacts, id: string): Reading {
  const value = guardedTest(facts, id, testReading(facts, id));
  return baseIsHead(facts) ? sameAsHead(value) : value;
}

/** F1: `failed_on_old` says more where the test's own message names only code the change added, with no build or dependency file changed. Every other reading is as it was. */
function withOwnReason(facts: CheckFacts, id: string, settled: Reading): Reading {
  const missed = !facts.buildChanged && facts.base.tests.kind === "read" && facts.base.tests.newCodeMissing?.has(id) === true;
  return missed && settled === FAILED_ON_OLD ? NEW_CODE_MISSING_ON_OLD : settled;
}

function testReading(facts: CheckFacts, id: string): Reading {
  const base = testClassOf(facts.base, id);
  if (base.kind === "settled") return withOwnReason(facts, id, base.reading);
  const control = controlOf(facts);
  // E2E 1215b (X3 X5 X9 L1): a check that runs the change's NEW test file by its path gets a control that ran nothing (the old code has no such file), so C says nothing. B's own output that names only code the change added
  // (`new_code_missing_on_old`) is then the reading, exactly as the whole check already reads it with C unknown (`checkReading`): it still needs the independent review. Any other failure stays a test missing on the old code, and so
  // does this one when a build or dependency file changed: BH runs only after a control that passed, so nothing tells the change's build files from its code (review of #2216).
  if (control === "unknown") return facts.base.text.reason === "new_code_missing_on_old" && !facts.buildChanged ? facts.base.text : TEST_MISSING_ON_OLD;
  if (control === "failed") return OLD_CODE_DOES_NOT_BUILD;
  if (!facts.buildChanged) return NEEDS_CHANGE_TO_LOAD;
  const run = facts.headBuild;
  if (run === undefined) return TEST_MISSING_ON_OLD;
  const cls = run.tests.kind === "none" ? undefined : testClassOf(run, id);
  const fromHeadBuild = cls === undefined ? headBuildWithoutReport(run) : cls.kind === "settled" ? cls.reading : NEEDS_CHANGE_TO_LOAD;
  return facts.sourceChanged ? fromHeadBuild : sameAsHead(fromHeadBuild);
}

/** BH with no report for a test: it passed (so did the test), or it failed to load again; any other failure cannot be tied to this test. */
function headBuildWithoutReport(run: SideRun): Reading {
  const cls = checkClassOf(run, true);
  if (cls.kind === "settled") return cls.reading;
  return cls.kind === "load" || cls.kind === "new_code" ? NEEDS_CHANGE_TO_LOAD : UNRECOGNIZED_ON_OLD;
}

// ---- D5 (owner decision 2026-12-16, DEEP-DIVE-PROVEN-RATE C6 W7 and C5 S2): the old suite fails here for an unrelated reason
//
// W7: the project's suite needs a secret the sandbox does not have, so C (the old suite) fails, and every reading of the check was "the old code's own tests do not build or pass here" even though the new test itself RAN on the old code
// and failed by its assertion. A new test's failure on the old code is now measured in spite of a failing C only when ALL of these hold (each guard keeps a false Proven out):
//   1. B's text reads an assertion, or B's report shows tests that ran and failed: never a load, import, collection or setup failure, never missing new code, never an exception read from the text, never "no test ran".
//   2. Every new test that failed in B FAILED (report status `failed`, an assertion), never `error`; it passed on head (H), and C's report does not list it (it is a new test: the change only added test files).
//   3. Every OTHER failure in B is one of C's failures, with the same status (the unrelated ones; an old test that passed in C and failed in B is a flake or the new tests disturbing it: no credit).
//   4. C's command run on head (H') fails on EXACTLY the same tests with the same statuses: the failures are the environment's, on old and new code alike. A test failing on H' and not in C is a regression; one failing in C and
//      not on H' is a failure the change touched. Both block. Both reports are trusted and list every failing test (a cut list never counts).
//   5. No build file changed (it could change the test's behaviour on the old code), and C's report was not cut.
// The requirement still needs the independent review.

/** Whether C's command (`needsHeadControl`) must also run on head: C failed by old tests, and B's failure is one D5 can read (an assertion, or tests that ran), with nothing that rules D5 out before the run. */
export function needsHeadControl(facts: CheckFacts): boolean {
  if (controlOf(facts) !== "failed" || facts.buildChanged || facts.testFilesOnlyAdded !== true || facts.headPassed === undefined || facts.control?.listCut === true) return false;
  const kind = checkClassOf(facts.base, facts.newTests !== undefined).kind;
  return (kind === "assertion" || kind === "ran") && (facts.base.assertionFailures?.length ?? 0) > 0;
}

const sameFailures = (control: ReadonlyMap<string, TestResultStatus>, head: ReadonlyMap<string, TestResultStatus>): boolean => control.size > 0 && control.size === head.size && [...control].every(([id, status]) => head.get(id) === status);

/** A C that failed by the old suite's own tests: "the old code does not build here", unless D5 holds. */
const failedControlReading = (facts: CheckFacts, kind: CheckClass["kind"]): Reading => (unrelatedOldFailuresOnly(facts, kind) ? FAILED_ON_OLD : OLD_CODE_DOES_NOT_BUILD);

/** D5: B's failure is a new test's assertion, and C's failures are unrelated and the same on head (the guards above). */
function unrelatedOldFailuresOnly(facts: CheckFacts, kind: CheckClass["kind"]): boolean {
  const suite = facts.oldSuite;
  if (suite === undefined || !needsHeadControl(facts) || facts.base.noTestRan === true || !(kind === "assertion" || kind === "ran")) return false;
  if (!sameFailures(suite.controlFailed, suite.headFailed)) return false;
  const asserted = new Set(facts.base.assertionFailures ?? []);
  const failed = facts.base.failedTests ?? [];
  const fresh = failed.filter((id) => !suite.controlFailed.has(id));
  const freshOk = fresh.length > 0 && fresh.every((id) => asserted.has(id) && facts.headPassed!.has(id) && !suite.controlIds.has(id));
  const unrelatedOk = failed.filter((id) => suite.controlFailed.has(id)).every((id) => (asserted.has(id) ? "failed" : "error") === suite.controlFailed.get(id));
  return freshOk && unrelatedOk;
}

// ---- Batch P, P1 (DEEP-DIVE-PROVEN-RATE C5, cell L2): BH in B's place when the check needs the change's build files
//
// L2: the check is a Gradle task the change ADDS to its build file. On B (the old build) the task does not exist, so every reading is "could not run", and C (the same old build) cannot answer either. BH (the original SOURCE with
// the change's test AND build files) differs from H only in the change's code files, so it can: a test that ran there and failed, or a compile failure naming only code the change added, can come only from those code files, and a BH
// that passes reads "passes without the change" (the safe direction: the build change alone carried it). Read with no control (C ran the old build, not BH's), so only what needs no control credits, exactly as for a B with no build
// change. Never when the old suite itself fails here (C failed), when the build-file guard's BH already decided, or when B already measured something (any reading that is not "could not run" stays B's).

/** Whether BH must run in B's place: a build file and a code file changed, C did not show the old suite failing, no BH ran yet, and every reading of B (the whole check, and each new test when read per test) is "could not run". */
export function headBuildReplacesBase(facts: CheckFacts): boolean {
  if (!facts.buildChanged || !facts.sourceChanged || facts.headBuild !== undefined || controlOf(facts) === "failed") return false;
  const readings = [decideCheck(facts), ...(perTestMode(facts) ? facts.newTests!.map((id) => decideTest(facts, id)) : [])];
  return readings.every((value) => value.verdict === "could_not_run_on_old");
}

/** The facts read on BH in B's place: BH holds head's build files, so the build is no difference any more (`buildChanged` false), and C, a run of the OLD build, is no control for it. */
export function headBuildAsBase(facts: CheckFacts, run: SideRun, newTests: readonly string[] | undefined): CheckFacts {
  return {
    base: run, newTests, buildChanged: false, sourceChanged: facts.sourceChanged,
    ...(facts.installed === undefined ? {} : { installed: { head: facts.installed.head, base: facts.installed.headBuild ?? { state: "unreadable" }, mayAlterTools: facts.installed.mayAlterTools } }),
    ...(facts.testFilesOnlyAdded === undefined ? {} : { testFilesOnlyAdded: facts.testFilesOnlyAdded }), ...(facts.headPassed === undefined ? {} : { headPassed: facts.headPassed }),
  };
}

// ---- which changed files are build files, and which are test support

const STACK_BUILD_FILES: readonly string[] = [...new Set(STACK_ROWS.flatMap((row) => [
  ...row.detect.lockfiles, ...row.detect.getReadyLockfiles, ...row.detect.manifests, ...row.detect.steering, ...(row.detect.markers?.files ?? []), ...row.tools.versionFiles, ...row.tools.pinKeyFiles,
]))];
const STACK_BUILD_PATTERNS: readonly RegExp[] = STACK_ROWS.flatMap((row) => row.detect.markers?.topLevelPatterns ?? []);
/** The settings a test's loading depends on that are no stack row's file yet: compilers, bundlers and test runners. */
const RUNNER_SETTINGS = /^(?:tsconfig(?:\.[\w-]+)?\.json|jsconfig\.json|(?:vite|vitest|jest|babel|webpack|rollup|esbuild|swc|karma|playwright)\.(?:config|workspace)\.(?:[cm]?[jt]s|json)|karma\.conf\.[cm]?js|\.mocharc(?:\.[\w]+)?|\.babelrc(?:\.[cm]?js|\.json)?|\.swcrc|pytest\.ini|tox\.ini|noxfile\.py|Makefile|CMakeLists\.txt|build\.sbt|Directory\.Build\.(?:props|targets)|global\.json|nuget\.config)$/u;

/** Whether a changed path is a compiler, bundler or test-runner settings file (`RUNNER_SETTINGS`): it can change which tests run and how, so an old test passing before and after proves nothing kept (`old-code-control.ts`). */
export const isRunnerSettingsFile = (path: string): boolean => RUNNER_SETTINGS.test(path.split("/").at(-1) ?? "");

/**
 * Review of #2225: Go files that decide where a package comes from and are no stack row's file: a workspace (`go.work`, which can `use` or `replace` a module) and the vendored module list. Without them a changed module source
 * would let a qualified `undefined: lib.Name` read as code the change wrote with no BH run.
 */
const GO_RESOLUTION = /^go\.work(?:\.sum)?$/u;
const GO_VENDOR_LIST = "vendor/modules.txt";

/** Whether a changed path is a build or dependency file of any ecosystem (the build-file guard; a superset is only one more run). */
export function isBuildFile(path: string): boolean {
  const name = path.split("/").at(-1) ?? "";
  if (GO_RESOLUTION.test(name) || path === GO_VENDOR_LIST || path.endsWith(`/${GO_VENDOR_LIST}`)) return true;
  return STACK_BUILD_FILES.some((file) => (file.includes("/") ? path === file || path.endsWith(`/${file}`) : name === file)) || STACK_BUILD_PATTERNS.some((pattern) => pattern.test(name)) || RUNNER_SETTINGS.test(name) || REQUIREMENTS_FILE.test(path);
}

/**
 * Deep check 1227: every Python requirements file the test-tool reader accepts (`requirements-test.txt`, `test-requirements.txt`, `requirements/test.txt`, `tests/requirements.txt`, ...) and the dev requirements Get ready installs
 * (`requirements-dev.txt`): the tools of the tests are declared there, so the change editing one edits the tools the original code's side has. A superset is only one more run. The files `tox.ini` names with `-r` are named by
 * `changedTestFiles` (it reads tox.ini).
 */
const REQUIREMENTS_FILE = /(?:^|\/)(?:[\w.-]*requirements[\w.-]*\.txt|requirements\/[\w.-]+\.txt|(?:[\w.-]*[_.-])?(?:reqs?|deps|dependencies|constraints)(?:[_.-][\w.-]*)?\.(?:txt|in)|(?:reqs?|deps|dependencies|constraints)\/[\w.-]+\.(?:txt|in)|[\w.-]*requirements[\w.-]*\.in)$/u;

/**
 * Test support the change's tests may need that is not on the test-path list: pytest's `conftest.py`, mock and fixture folders, test utilities and the runners' setup files. Laid over the original code with the test files (B and BH),
 * so a new test never reads "fails without the change" only because a helper it imports is missing there. Laying more of the change over B can only make B pass more often: never a credit it would not otherwise get.
 * Combine review (pre-existing false Proven): a stored expected output (a Jest/Vitest `__snapshots__` file, an insta `.snap`, a `.golden` or `.approved.*` file) is the test's own expectation, never the change's code. Counted as code
 * and left off B, a new snapshot test under `--ci` failed on B only because its snapshot was missing there, whatever the old code did, and could read failed_on_old.
 */
const TEST_SUPPORT = /(?:^|\/)(?:conftest\.py$|__mocks__\/|__fixtures__\/|fixtures\/|testdata\/|testing\/|test[-_]?utils?\/|test[-_]?helpers?\/|test[-_]?support\/|(?:setupTests|jest\.setup|vitest\.setup)\.[cm]?[jt]sx?$)|(?:^|\/)__snapshots__\/|\.(?:snap|golden)$|\.approved\.[^./]+$/u;
export const isTestSupportPath = (path: string): boolean => TEST_SUPPORT.test(path);
