// BATCH B, B1 (DEEP-CHECK-1215 cluster C, step 1): the control run (C) planned from the change's test identity, not copied from the check's command.
//
// The control is the old code with its own tests. It used to run the check's command word for word. When that command selects a test file the change ADDED (`go test ./x/new_test.go`, `pytest tests/test_new.py`,
// `cargo test --test new`, `gradle test --tests pkg.NewTest`, `mvn test -Dtest=NewTest`: the #2211 planner rule asks for exactly that), the old code has no such file, so C ran nothing and said nothing, and the only way left to
// read B was each language's error text. Here C runs the same command WITHOUT the words that select the change's added test files, so it runs the old code's own tests (or, with nothing else selected, the runner's default suite).
// "B failed to load the new test, C passed, H passed" is then read with no error text: B and H differ only in the change's code files, and B and C only in the change's test files.
//
// Only words that name an added test file are dropped, and only for a command the stack table knows as a test runner (its arguments are selections). A word that names an existing file, a test-name filter (`-k`, `-run`,
// `--test-name-pattern`), a wildcard or anything else is kept as it is. Nothing to drop: no plan, and C runs the check's command as before.
import { posix } from "node:path";
import { orderKeptTests, TEST_PROOF_CONTROL_IDS_MAX, type ProjectCommand, type TestProofControlRun } from "@agentx/contracts";
import type { RunnerId } from "@agentx/stacks";
import { isRunnerSettingsFile } from "./fails-without-change.js";

/** A selector word as a path relative to the command's folder (`./a/b_test.go` -> `a/b_test.go`); a pytest node id's file (`tests/t.py::test_x` -> `tests/t.py`). */
const asPath = (word: string): string => posix.normalize(word.split("::")[0]!.replaceAll("\\", "/"));
const stemOf = (path: string): string => path.replace(/\.[^./]+$/u, "");
const WILDCARD = /[*?[\]{}]/u;

/** Whether a dotted or slashed class name (`demo.StringsTest`, `StringsTest`) is the class of an added test file: its path without the extension ends with the name as folders. */
function classIsAdded(name: string, added: readonly string[]): boolean {
  if (name === "" || WILDCARD.test(name)) return false;
  const tail = name.replaceAll(".", "/");
  return added.some((path) => { const stem = stemOf(path); return stem === tail || stem.endsWith(`/${tail}`); });
}

/** Gradle's `--tests` pattern: a class, or a class and a method (`demo.StringsTest.capitalize`). */
const gradlePatternIsAdded = (pattern: string, added: readonly string[]): boolean => classIsAdded(pattern, added) || (pattern.includes(".") && classIsAdded(pattern.slice(0, pattern.lastIndexOf(".")), added));

/** cargo's `--test <name>`: the integration test target `tests/<name>.rs` (or `tests/<name>/main.rs`). */
const cargoTargetIsAdded = (name: string, added: readonly string[]): boolean => added.includes(`tests/${name}.rs`) || added.includes(`tests/${name}/main.rs`);

/** Maven's `-Dtest=A,B#method`: the classes that stay once the added ones are taken out (undefined: none was added). */
function mavenTestsLeft(value: string, added: readonly string[]): string[] | undefined {
  const entries = value.split(",");
  const left = entries.filter((entry) => !classIsAdded(entry.split("#")[0]!.trim(), added));
  return left.length === entries.length ? undefined : left;
}

/** The runner's own flags whose VALUE selects tests by a name that maps to a file, as `[flag, isAdded]`. */
const VALUE_SELECTORS: Partial<Record<RunnerId, ReadonlyArray<readonly [string, (value: string, added: readonly string[]) => boolean]>>> = {
  "cargo-test": [["--test", cargoTargetIsAdded]],
  nextest: [["--test", cargoTargetIsAdded]],
  "gradle-test": [["--tests", gradlePatternIsAdded]],
};

/** One word's fate: kept, dropped, or rewritten (Maven's `-Dtest=` with only some classes added); `skipNext`: the word was a flag whose value (the next word) is dropped with it. */
type WordFate = { kind: "keep" } | { kind: "drop"; skipNext?: boolean } | { kind: "rewrite"; to: string | undefined };

function fateOf(runner: RunnerId, word: string, next: string | undefined, added: readonly string[]): WordFate {
  const selectors = VALUE_SELECTORS[runner] ?? [];
  const pair = selectors.find(([flag]) => word === flag);
  if (pair !== undefined && next !== undefined && pair[1](next, added)) return { kind: "drop", skipNext: true };
  const inline = selectors.find(([flag]) => word.startsWith(`${flag}=`));
  if (inline !== undefined && inline[1](word.slice(inline[0].length + 1), added)) return { kind: "drop" };
  if (runner === "maven-surefire" && word.startsWith("-Dtest=")) {
    const left = mavenTestsLeft(word.slice("-Dtest=".length), added);
    if (left !== undefined) return { kind: "rewrite", to: left.length > 0 ? `-Dtest=${left.join(",")}` : undefined };
  }
  return !word.startsWith("-") && added.includes(asPath(word)) ? { kind: "drop" } : { kind: "keep" };
}

/**
 * Review of #2236: `go test ./x/new_test.go` (a test in package x_test, which needs no other file) with the file left out is `go test`, the module root's package: not the package the check tested, and often one with no Go file.
 * With no Go file left, C runs the dropped files' packages instead (`go test ./x`), so it builds the old code the new test needed. A package the change added is not there on the old code: C then fails, and stays unknown.
 */
function goPackagesOf(runner: RunnerId, dropped: readonly string[], kept: readonly string[]): string[] {
  const files = runner === "go-test" ? dropped.filter((word) => word.endsWith(".go")) : [];
  if (files.length === 0 || kept.some((word) => word.endsWith(".go"))) return [];
  return [...new Set(files.map((word) => { const folder = posix.dirname(asPath(word)); return folder === "." ? "." : `./${folder}`; }))];
}

/** The check's command words without those that select an added test file. */
function wordsAfter(runner: RunnerId, args: readonly string[], added: readonly string[]): { args: string[]; dropped: boolean } {
  const kept: string[] = [];
  const droppedWords: string[] = [];
  let dropped = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const fate = fateOf(runner, word, args[index + 1], added);
    if (fate.kind === "keep") { kept.push(word); continue; }
    dropped = true;
    if (fate.kind === "rewrite") { if (fate.to !== undefined) kept.push(fate.to); continue; }
    droppedWords.push(word);
    if (fate.skipNext === true) index += 1;
  }
  kept.push(...goPackagesOf(runner, droppedWords, kept));
  // `npm test -- tests/new.test.js` without the file leaves a `--` with nothing after it.
  if (dropped && kept.at(-1) === "--") kept.pop();
  return { args: kept, dropped };
}

/**
 * The control command for a check: the check's own command without the words that select a test file the change added (`added`: those files' paths relative to the command's folder). Undefined when the command is not a
 * known test runner or selects no added file: C then runs the check's command exactly, as before.
 */
export function controlCommandOf(command: ProjectCommand, runner: RunnerId | undefined, added: readonly string[]): ProjectCommand | undefined {
  if (runner === undefined || added.length === 0) return undefined;
  const { args, dropped } = wordsAfter(runner, command.args, added);
  if (!dropped || scriptRunnerLeftEmpty(runner, command.executable, command.args, args)) return undefined;
  return { ...command, args };
}

/**
 * Combine review (P4 Minitest x B1): `ruby [flags] test/new_test.rb` runs the script it names and has no default suite. With the only script dropped, `ruby -Itest -Ilib` runs no test (it reads a script from stdin and, with none,
 * exits 0): a C that "passed" while running nothing. So when the interpreter is left with no `.rb` script, C runs the check's command exactly, as before the row existed (`rake test` and `rails test` keep their default suite).
 */
function scriptRunnerLeftEmpty(runner: RunnerId, executable: string, before: readonly string[], after: readonly string[]): boolean {
  if (runner !== "minitest") return false;
  const ruby = /(?:^|\/)ruby(?:\d[\d.]*)?$/u.test(executable) || before.some((word) => /(?:^|\/)ruby(?:\d[\d.]*)?$/u.test(word));
  return ruby && !after.some((word) => !word.startsWith("-") && word.endsWith(".rb"));
}

// ---- Batch P, P1 (DEEP-DIVE-PROVEN-RATE C3b, C5, D5): C read per test beside head's own report, for the broker's keep reading (one-plan-1210/BATCH-P-FIELDS.md).
//
// For a requirement to KEEP behaviour the right "before" is the old code with the old tests (C), not B (the old code with the change's tests: a Go package holding a new test file does not even compile there). So the clean round runs
// C for every compared check and keeps, per check, the tests that PASSED in C and PASSED in H, in no test file the change touched. Facts only: nothing here is a verdict, and a keep requirement still needs the independent review.
// NEVER A FALSE KEEP: a list is given only from two trusted reports that list every test of the status read (a cut list could leave out a failure); a test the change EDITED passes in C as its old self and in H as its new self, so
// when the change edited or deleted any old test file a test is kept only when its id names a test file of head's tree that the change did not touch (a test whose id names no file, a Go package, a JUnit class, is then left out).

/** One run's report as the control reading takes it (a `CommandRunReport` that was read). */
export interface ReadReport { digest: string; truncated: boolean; /** Where the report was read from (`CommandRunReport.source`). */ source?: string | undefined; totals: { passed: number; failed: number; skipped: number; error: number }; tests: ReadonlyArray<{ id: string; status: "passed" | "failed" | "skipped" | "error" }> }

export interface ControlRunInput {
  checkId: string;
  planned: boolean;
  after: TestProofControlRun["after"];
  exitCode: number | null | undefined;
  /** C's own structured report, when one was read (state "read"); "none" when the runner wrote none. */
  control: ReadReport | "none" | undefined;
  /** H's own report of the same check (the clean round's head row). */
  head: ReadReport | undefined;
  /** The reports are Rovara's own (the clean round), not the coding run's sandbox's. */
  trusted: boolean;
  /** Every test file the change added, changed or deleted (paths relative to the workspace or the repository). */
  touchedTests: readonly string[];
  /** The change only ADDED test files. */
  testFilesOnlyAdded: boolean;
  /** Head's test files (needed only when the change edited or deleted an old test file). */
  headTestFiles: readonly string[];
  /** The change edited or deleted a file an old test may run with that no test id names (`changesOldTests`): then no test is kept. */
  harnessTouched?: boolean;
  /** The order the kept tests are written in, before the list is cut (`kept-test-places.ts`). Absent: spread across their files. */
  order?: ((tests: readonly string[]) => readonly string[]) | undefined;
  /** The id as the proof writes it (redacted part by part), or undefined to leave it out. */
  idOut: (id: string) => string | undefined;
}

/** The ids a report lists with one of these statuses, or undefined when the list is not all of them (a report cut at its test limit keeps failures first and drops passed tests). */
export function listedAll(report: ReadReport, statuses: ReadonlyArray<"passed" | "failed" | "skipped" | "error">): string[] | undefined {
  const listed = report.tests.filter((test) => statuses.includes(test.status)).map((test) => test.id);
  const total = statuses.reduce((sum, status) => sum + report.totals[status], 0);
  return listed.length === total ? listed : undefined;
}

/** A path matches a test id's file part: the same path, or one ends with the other at a folder boundary (a check run in a subfolder, a workspace path with the repository's folder in front). */
const fileMatches = (file: string, path: string): boolean => file === path || path.endsWith(`/${file}`) || file.endsWith(`/${path}`);
const fileOfId = (id: string): string | undefined => { const at = id.indexOf("::"); const file = at < 0 ? "" : posix.normalize(id.slice(0, at).replaceAll("\\", "/")).replace(/^\.\//u, ""); return file === "" || file === "." ? undefined : file; };

// Review of #2245: an old test can pass on head's broken code with its own file untouched, when the change rewrote what it checks against or runs with: a stored expected output (a snapshot or golden file), test support (a fixture,
// mock, helper, `conftest.py`), or a helper file in a test folder. A test id names only its own file, so none of these can be tied to a test: when the change edited or deleted one, NO test is kept. An ADDED file cannot change
// an old test, except one the runner loads by itself (`conftest.py`, a runner setup file).
const EXPECTED_OUTPUT = /(?:^|\/)__snapshots__\/|\.(?:snap|golden)$|\.approved\.[^./]+$/u;
const LOADED_BY_RUNNER = /(?:^|\/)(?:conftest\.py|(?:setupTests|jest\.setup|vitest\.setup)\.[cm]?[jt]sx?)$/u;
const TEST_FILE_NAME = /\.(?:test|spec)\.[^./]+$|_(?:test|spec)\.[^./]+$|^test_.+\.py$/u;

/** Whether a changed path can change how an OLD test behaves without being that test's own file (`isTestPath`/`isSupport` are the caller's: `contracts/test-paths.ts`, `fails-without-change.ts` `isTestSupportPath`). */
export function changesOldTests(path: string, added: boolean, kind: { test: boolean; support: boolean }): boolean {
  // Combine review (P1): a compiler, bundler or test-runner settings file, added, edited or deleted, can change which old tests run and what they run against (a test include or exclude list, a module alias): no test is kept.
  if (isRunnerSettingsFile(path)) return true;
  if (added) return kind.support && LOADED_BY_RUNNER.test(path);
  return kind.support || EXPECTED_OUTPUT.test(path) || (kind.test && !TEST_FILE_NAME.test(path.split("/").at(-1) ?? ""));
}

/** Whether a test is surely one the change did not edit: nothing it may run with was rewritten (`harnessTouched`), and every old test file is untouched, or its id names a head test file and no touched one. */
export function untouchedTest(id: string, input: Pick<ControlRunInput, "touchedTests" | "testFilesOnlyAdded" | "headTestFiles" | "harnessTouched">): boolean {
  if (input.harnessTouched === true) return false;
  const file = fileOfId(id);
  if (file !== undefined && input.touchedTests.some((path) => fileMatches(file, path))) return false;
  if (input.testFilesOnlyAdded) return true;
  return file !== undefined && input.headTestFiles.some((path) => fileMatches(file, path));
}

type TestsState = TestProofControlRun["tests"];

/**
 * Whether C's report is C's own and not head's very bytes. Equal digests say the runner wrote nothing of its own (C's file is head's). A Gradle or Maven report is the exception: its digest covers only what the build folder said (class,
 * test name, status), so a check that passes the same tests in C and in H has equal digests; that report is proven fresh by the folder snapshot taken before the run (`readBuildFolders`: a folder holding a file the run did not write is
 * `stale_files`, no report at all). Only when BOTH sides were read that way (`default_folder`) is the digest test skipped; a flagged report (pytest, vitest, jest, dotnet, go, ...) or one of unknown source keeps it.
 */
const ownReport = (control: ReadReport, head: ReadReport): boolean => control.digest !== head.digest || (control.source === "default_folder" && head.source === "default_folder");

/** Why C's and H's lists cannot be read, or the lists. */
function listsOf(input: ControlRunInput): { state: Exclude<TestsState, "read"> } | { state: "read"; controlPassed: string[]; controlFailed: string[]; headPassed: string[]; headFailed: string[] } {
  if (!input.trusted) return { state: "not_trusted" };
  if (input.head === undefined) return { state: "no_head_report" };
  const control = input.control;
  if (control === undefined || control === "none" || !ownReport(control, input.head)) return { state: "no_control_report" };
  const controlPassed = listedAll(control, ["passed"]);
  const controlFailed = listedAll(control, ["failed", "error"]);
  const headPassed = listedAll(input.head, ["passed"]);
  const headFailed = listedAll(input.head, ["failed", "error"]);
  if (control.truncated || controlPassed === undefined || controlFailed === undefined || headPassed === undefined || headFailed === undefined) return { state: "report_cut" };
  return { state: "read", controlPassed, controlFailed, headPassed, headFailed };
}

/** Ids as the proof writes them, at most the cap, with how many there were. */
function written(ids: readonly string[], idOut: ControlRunInput["idOut"]): { ids: string[]; count: number } {
  const out = [...new Set(ids)].flatMap((id) => { const shown = idOut(id); return shown === undefined ? [] : [shown]; });
  return { ids: out.slice(0, TEST_PROOF_CONTROL_IDS_MAX), count: new Set(ids).size };
}

/** One check's control reading (`TestProofControlRun`). */
export function controlRunOf(input: ControlRunInput): TestProofControlRun {
  const base = { checkId: input.checkId, command: input.planned ? "planned" as const : "check" as const, after: input.after, exitCode: input.exitCode ?? null };
  const lists = listsOf(input);
  if (lists.state !== "read") return { ...base, tests: lists.state, keptPassed: [], keptPassedCount: 0, controlPassedCount: 0, headPassedCount: 0, controlFailed: [], controlFailedCount: 0 };
  const head = new Set(lists.headPassed);
  const order = input.order ?? ((tests: readonly string[]) => orderKeptTests({ tests, limit: TEST_PROOF_CONTROL_IDS_MAX }));
  const kept = written(order(lists.controlPassed.filter((id) => head.has(id) && untouchedTest(id, input))), input.idOut);
  const failed = written(lists.controlFailed, input.idOut);
  // Combine review (P1/P2): the tests that passed in C and failed or errored in H. Head broke behaviour the old code had (or the runner exits 0 with failing tests): the keep reading must never show this check unchanged.
  const headFailed = new Set(lists.headFailed);
  const regressedCount = new Set(lists.controlPassed.filter((id) => headFailed.has(id))).size;
  return { ...base, tests: "read", keptPassed: kept.ids, keptPassedCount: kept.count, controlPassedCount: lists.controlPassed.length, headPassedCount: lists.headPassed.length, controlFailed: failed.ids, controlFailedCount: failed.count, regressedCount };
}
