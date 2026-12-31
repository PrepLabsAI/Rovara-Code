// Which of the change's test files ONE check ran (owner 2026-12-27, live task W5). The independent review of a check was shown every test file the change touched, so a check could be credited with the tests of another one: "Existing pricing
// tests pass" (two cases) passed its review on the new file only a doubted check runs. A check's review is now shown, and its rules read, the files that check ran:
//   1. its own test ids, from the report the worker read (`file::name`, or a class or a package: the plan links' own matcher, `testMatchesLink`);
//   2. with ids that name no file at all (a Rust module, a bare name) or none, what its command names (`commandRuns`): a file, a folder, a class, a module;
//   3. a run of the whole suite, a script, a command this code cannot read and one that names only files the change did not touch (an existing test that passed before and passes now) are taken as a run of every one of them (as every review was, before), LESS what only a DOUBTED check is known to run; where a doubted check's own files are not
//      known either, nothing says what to leave out, so nothing is credited (fails closed).
// A file those tests import or read (a fixture, a table of cases) goes with them. Pure: the asker (`test-review-run.ts`), the table (`proof-table.ts`) and the reading of older answers all use this one place.
import { TestProofSchema, testMatchesLink, type PlanDocument, type TestReviewOutcome } from "@agentx/contracts";
import { isTestSuiteRun } from "../build-step/check-results.js";
import { referencedPathsOf } from "../build-step/test-review-context.js";
import { insideRepository, normalFolder, underFolder } from "./check-command.js";
import { commandRuns, filesSurelyRun, foldersOf, joinedPath, moreCanBeOwn, namesSourceFile, suiteLeavesOut, type CommandRuns } from "./command-runs.js";
import { checkIdOfProofItem } from "./readiness-ids.js";
import { KIND_REVIEW_CHECK_ID } from "./row-kind.js";

/** A changed test file: `repository` where it is known, `text` what the change added to it. */
export interface ChangedTest { repository?: string | undefined; path: string; text?: string | undefined }
type PlanCheck = NonNullable<PlanDocument["checks"]>["proposed"][number];

/** What says which files each check ran. */
export interface CheckScope {
  checks: ReadonlyMap<string, PlanCheck>;
  /** Each check's own test ids, from the test proof of this code. */
  tests: ReadonlyMap<string, readonly string[]>;
  /** The checks the worker measured to run no test. */
  notTests: ReadonlySet<string>;
  /** The checks whose tests did not all pass on the old code: what they show is a change, never that something stayed the same. */
  notPassedOnOld: ReadonlySet<string>;
  doubted: ReadonlySet<string>;
}

export function checkScopeOf(input: { plan: PlanDocument; testProof?: unknown; candidateDigest?: string | undefined; recordedCheckIds?: readonly string[] | undefined; doubtedCheckIds: readonly string[] | undefined }): CheckScope {
  const parsed = TestProofSchema.safeParse(input.testProof);
  const tests = new Map<string, string[]>();
  const verdicts = new Map<string, string[]>();
  for (const item of parsed.success && parsed.data.candidateDigest === input.candidateDigest ? parsed.data.items : []) {
    const checkId = checkIdOfProofItem(item.checkId, input.recordedCheckIds);
    if (checkId === undefined) continue;
    verdicts.set(checkId, [...(verdicts.get(checkId) ?? []), item.verdict]);
    if (item.test !== undefined) tests.set(checkId, [...(tests.get(checkId) ?? []), item.test]);
  }
  const checksOf = (wanted: (all: readonly string[]) => boolean): Set<string> => new Set([...verdicts].filter(([, all]) => wanted(all)).map(([checkId]) => checkId));
  return {
    checks: new Map([...(input.plan.checks?.alsoRun ?? []), ...(input.plan.checks?.proposed ?? [])].map((check): [string, PlanCheck] => [check.id, check])), tests,
    notTests: checksOf((all) => all.every((verdict) => verdict === "not_applicable")),
    notPassedOnOld: checksOf((all) => all.some((verdict) => verdict === "proves_change" || verdict === "could_not_run_on_old")),
    doubted: new Set(input.doubtedCheckIds),
  };
}

/** The changed files a test id is in: the one its path names from the check's own folder, else the ones the plan links' matcher ties it to (an absolute path, a class, a package). */
function filesOfTest<File extends ChangedTest>(test: string, cwd: string, files: readonly File[]): File[] {
  const at = test.indexOf("::");
  const named = normalFolder(at < 0 ? test : test.slice(0, at));
  const paths = new Set(foldersOf(cwd).map((folder) => joinedPath(folder, named)));
  const exact = files.filter((file) => paths.has(file.path));
  if (exact.length > 0) return exact;
  const name = at < 0 ? test : test.slice(at + 2);
  return files.filter((file) => testMatchesLink(test, file.path) || testMatchesLink(test, `${file.path}::${name}`));
}

/** In a change in several repositories, the files of the repository the check runs in (`repo/<name>/...`); all of them where that is not said. */
function inRepositoryOf<File extends ChangedTest>(cwd: string, files: readonly File[]): File[] {
  const nameOf = (file: File): string | undefined => file.repository?.split("/").pop();
  const names = new Set(files.map(nameOf));
  const [first, second] = normalFolder(cwd).split("/");
  const name = first === "repo" ? second : undefined;
  return names.size < 2 || name === undefined ? [...files] : files.filter((file) => file.repository === undefined || nameOf(file) === name);
}

/** Whether a test id says which source file the test is in (`tests/test_a.py::test_x`); a class, a package or a module does not. A Go module may end in `.go`: only a test file of Go is one. */
const idNamesFile = (test: string): boolean => { const at = test.indexOf("::"); const file = at < 0 ? "" : test.slice(0, at); return namesSourceFile(file) && (!file.endsWith(".go") || file.endsWith("_test.go")); };

/** What a check ran of these files, by its own report first, then by its command. */
function runOfCheck<File extends ChangedTest>(scope: CheckScope, checkId: string, all: readonly File[]): CommandRuns<File> {
  if (scope.notTests.has(checkId)) return { runs: "files", files: [] };
  const check = scope.checks.get(checkId);
  const files = inRepositoryOf(check?.command.cwd ?? "", all);
  const tests = scope.tests.get(checkId) ?? [];
  const reported = new Set(tests.flatMap((test) => filesOfTest(test, check?.command.cwd ?? "", files)));
  // Ids that name files, none of them a changed one, say it ran none of the changed ones: its command is not asked to say otherwise.
  if (reported.size > 0 || tests.some(idNamesFile)) return { runs: "files", files: files.filter((file) => reported.has(file)) };
  if (check === undefined) return { runs: "unknown" };
  const run = commandRuns(check.command, isTestSuiteRun(check), files);
  // Existing tests that did not pass before and do now would show a change by files its review is never shown: none of the change's own files stands in for them.
  return run.runs === "none" && scope.notPassedOnOld.has(checkId) ? { runs: "files", files: [] } : run;
}

/** The files with those they import or read (their added text says which), as far as the change touches them. */
export function withFilesTheyRead<File extends ChangedTest>(own: readonly File[], files: readonly File[]): File[] {
  const found = new Set(own);
  for (const file of found) {
    const named = new Set(referencedPathsOf(file.path, file.text ?? "").flat());
    for (const other of files) if (named.has(other.path) && other.repository === file.repository) found.add(other);
  }
  return files.filter((file) => found.has(file));
}

/** The files of the folder and repository a check runs in. */
function filesWhereRun<File extends ChangedTest>(cwd: string, files: readonly File[]): File[] {
  const folder = /^repo\//u.test(normalFolder(cwd)) ? insideRepository(cwd) : "";
  return inRepositoryOf(cwd, files).filter((file) => underFolder(file.path, folder));
}

interface OtherRun<File> { doubted: boolean; command: PlanCheck["command"]; run: CommandRuns<File>; /** The files a check measured to run no test still names in its command. */ named: File[] }
/** What each other check ran. */
const othersOf = <File extends ChangedTest>(scope: CheckScope, checkId: string, files: readonly File[]): OtherRun<File>[] =>
  [...scope.checks].filter(([id]) => id !== checkId).map(([id, other]) => ({ doubted: scope.doubted.has(id), command: other.command, run: runOfCheck(scope, id, files), named: scope.notTests.has(id) ? namedByCommand(other, files) : [] }));
const namedByCommand = <File extends ChangedTest>(check: PlanCheck, all: readonly File[]): File[] => { const run = commandRuns(check.command, false, inRepositoryOf(check.command.cwd, all), true); return run.runs === "files" ? run.files : []; };

/** The files the doubted ones of these checks run, or name; undefined where one of them is not known. */
function filesOfDoubted<File extends ChangedTest>(others: readonly OtherRun<File>[], files: readonly File[]): Set<File> | undefined {
  const doubted = others.filter((other) => other.doubted);
  if (doubted.some(({ run }) => run.runs === "unknown" || (run.runs === "files" && run.more === true))) return undefined;
  return new Set(doubted.flatMap(({ command: { cwd }, run, named }) => (run.runs === "files" ? [...run.files, ...named] : run.runs === "suite" ? filesWhereRun(cwd, files) : [])));
}

/** The changed test files a check ran, with those they read; undefined when it is not known. */
export function testFilesOfCheck<File extends ChangedTest>(scope: CheckScope, checkId: string, files: readonly File[]): File[] | undefined {
  const run = runOfCheck(scope, checkId, files);
  if (run.runs === "files") return withFilesTheyRead(run.files, files);
  const check = scope.checks.get(checkId);
  const others = othersOf(scope, checkId, files);
  const byDoubted = filesOfDoubted(others, files);
  if (check === undefined || byDoubted === undefined) return undefined;
  const there = filesWhereRun(check.command.cwd, files);
  // A check whose own words do not say it ran a file: a doubted check that runs it is enough to leave it out, whoever else runs it (the project's own suite runs every file, and proves no requirement).
  if (run.runs !== "suite") return there.filter((file) => !byDoubted.has(file));
  // A whole suite ran them all: only a file a doubted check NAMES, and no undoubted one does, is that check's alone (another whole suite says nothing of it).
  const named = (doubted: boolean): Set<File> => new Set(others.flatMap((other) => (other.doubted === doubted && other.run.runs === "files" ? other.run.files : [])));
  const [namedByDoubted, namedByOthers] = [named(true), named(false)];
  // Nor did it run a file of another language that a doubted run of that language's tests did (`pytest -q` beside `npm test`).
  const leavesOut = suiteLeavesOut(check.command, others.flatMap((other) => (other.doubted && other.run.runs === "suite" ? [other.command] : [])));
  return there.filter((file) => namedByOthers.has(file) || (!namedByDoubted.has(file) && !leavesOut(file.path)));
}

/** The checks KNOWN to have run at least one of these files: their own report has its tests, or their command names it. Never a whole suite or a command nothing is known of, though they may have run them all (`testFilesOfCheck`). */
export const checksRunningSomeOf = (scope: CheckScope, files: readonly ChangedTest[]): string[] => [...scope.checks.keys()].filter((checkId) => { const run = runOfCheck(scope, checkId, files); return run.runs === "files" && run.files.length > 0; });

/** Whether a report's test id is a test of this ADDED file: the id names the file, or (an id that names a package or a class) the file's own text declares a test of that name. The entry a runner writes for a file as a whole is no test. */
function isTestOfAdded(test: string, cwd: string, file: ChangedTest): boolean {
  if (filesOfTest(test, cwd, [file]).length === 0) return false;
  const at = test.indexOf("::");
  const name = (at < 0 ? test : test.slice(at + 2)).trim();
  if (name === "" || normalFolder(name).endsWith(file.path.slice(file.path.lastIndexOf("/") + 1))) return false;
  if (idNamesFile(test)) return true;
  const own = name.replace(/[([/].*$/su, "").replace(/^.*(?:::|\.)/su, "").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return own !== "" && new RegExp(`\\b(?:def|func?|fun|function|void|Task)\\s+${own}(?![\\w$])|(["'\`])${own}\\1`, "u").test(file.text ?? "");
}

/**
 * The checks KNOWN to have run at least one test of the change (owner 2026-12-30): naming a changed file is not enough, it may be a helper, or an old case may have been picked out of it. Known is, for a check that ran some changed source
 * file: its two runs, both read, show more tests passing on the new code than on the old (`more`), and those can be the change's own (`moreCanBeOwn`); or its report has a test of a file the change ADDED; or, with nothing measured, its
 * runner says tests passed (`passedSome`) and its command names such files alone (`filesSurelyRun`).
 */
export function checksRunningNewTests(scope: CheckScope, files: readonly ChangedTest[], added: (file: ChangedTest) => boolean, more: ReadonlyMap<string, boolean>, passedSome: ReadonlySet<string>): string[] {
  const sources = files.filter((file) => namesSourceFile(file.path));
  return checksRunningSomeOf(scope, sources).filter((checkId) => {
    const { command } = scope.checks.get(checkId)!;
    const there = inRepositoryOf(command.cwd, sources).filter(added);
    const tests = scope.tests.get(checkId) ?? [];
    const run = runOfCheck(scope, checkId, sources);
    if (more.get(checkId) === true && run.runs === "files" && moreCanBeOwn(command, run.files)) return true;
    if (tests.some((test) => there.some((file) => isTestOfAdded(test, command.cwd, file)))) return true;
    return !more.has(checkId) && tests.length === 0 && passedSome.has(checkId) && filesSurelyRun(command, isTestSuiteRun(scope.checks.get(checkId)!), there).length > 0;
  });
}

/** A review's answer as it is kept: `scoped` when the reviewer was shown the files of the check alone. The mark is part of the kept answer, so an older broker that writes a new answer over it takes the mark away with the old one. */
export type KeptReviewOutcome = TestReviewOutcome & { scoped?: true };

const hasText = (files: readonly ChangedTest[] | undefined): boolean => (files ?? []).some((file) => (file.text ?? "").trim() !== "");

/** The check a review's key is of (`testReviewKeyForRequirement`); undefined for any other key, and for a kind review's (it reads the requirement's words, not a check's tests). */
function checkIdOfKey(key: string): string | undefined {
  const at = key.lastIndexOf("#claim:");
  const checkId = at > 0 && key.startsWith("check:") ? key.slice("check:".length, at) : undefined;
  return checkId === KIND_REVIEW_CHECK_ID ? undefined : checkId;
}

/** Whether an answer given on every changed test file may stand for this check: none of those files is one that a doubted check runs and this one is not known to have run. */
function mayHaveSeenAll(scope: CheckScope, checkId: string, files: readonly ChangedTest[]): boolean {
  const own = testFilesOfCheck(scope, checkId, files);
  if (own === undefined) return false;
  const byDoubted = filesOfDoubted(othersOf(scope, checkId, files), files);
  return files.every((file) => own.includes(file) || byDoubted?.has(file) === false);
}

/**
 * The kept answers that count, without their mark. An answer given before reviews were scoped was shown every changed test file, those a doubted check runs too: it counts only where it cannot rest on one of those (`mayHaveSeenAll`), and
 * otherwise reads as not asked (an open task asks again, an ended one reads "couldn't check"). A review that did not run says nothing of any file, so it is kept; but one that had nothing to read (`empty`) is no answer once there is
 * something.
 */
export function answersThatCount(reviews: Readonly<Record<string, KeptReviewOutcome | undefined>>, scope: CheckScope, files: readonly ChangedTest[]): Record<string, TestReviewOutcome> {
  const known = new Map<string, boolean>();
  const stands = (checkId: string): boolean => {
    const answer = known.get(checkId) ?? mayHaveSeenAll(scope, checkId, files);
    known.set(checkId, answer);
    return answer;
  };
  return Object.fromEntries(Object.entries(reviews).flatMap(([key, outcome]): [string, TestReviewOutcome][] => {
    if (outcome === undefined) return [];
    const checkId = checkIdOfKey(key);
    if (!outcome.ran) return outcome.failure === "empty" && checkId !== undefined && hasText(testFilesOfCheck(scope, checkId, files)) ? [] : [[key, outcome]];
    return checkId === undefined || outcome.scoped === true || files.length === 0 || stands(checkId) ? [[key, { ran: true, verdict: outcome.verdict }]] : [];
  }));
}
