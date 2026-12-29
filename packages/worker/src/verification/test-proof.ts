// TESTPROOF: does a test the change added or changed really fail without the change?
//
// At the end of a CHECKS run, and in the build step once its checks pass (build-test-proof-run.ts), the test files the candidate added or changed (versus the task's start commit) are kept while every other file
// shows the original code (original-code.ts, with an overlay), and the same project checks that just passed on the candidate run once more
// there. A new test that fails on the original code and passes now proves the change; one that passes on both proves nothing.
//
// BINDING for Proven (Rung 1, owner 2026-12-10): a requirement a test Rovara wrote in its own change carries is Proven only when this run shows that test FAILING on the original code and the check passing on the candidate
// (`contracts/test-requirement-proof.ts` reads it; the table's older "could not load there" reading no longer proves it). It still never changes a check result, never blocks and never sends the work back. A timeout, a stop or a fault is only
// "not checked", and a requirement that rests on it then reads "Couldn't check", never proven. The one thing that is not survivable is failing to put the agent's files back (AgentFilesRestoreError), which is rethrown.
//
// How "fails without the change" is read (ONE-PROOF-PATH P3, rules 3: fails-without-change.ts holds the rule, this file runs the sides):
//   per test       when the runner's own report names the change's tests on the candidate (the structured reports in `headReports`: the clean round's, which are trusted, or the coding run's own sandbox's (`untrustedReports`: candidate side only, never credited on the
//                  original code), or a report the check's own command already writes): a test that RAN on the original
//                  code and failed is `failed_on_old`; one that did not run there while the check failed is `needs_change_to_load` only when the CONTROL run (the original code with its own tests) passed, and only after the
//                  build-file guard when a build file changed. No output text is read.
//   per check      with no report: the output text (the patterns below and missing-new-code.ts) still words the failure, and a load failure, an assertion or a missing new name proves only when the control run passed too. A
//                  failure the text cannot tell stays unrecognized. When the control run could not be made, the reading is exactly the older one (never a better one).
//   text patterns  (fallback and wording only) load failure: a module, file or symbol is missing, or the code does not parse or compile; assertion: AssertionError, "expected X to be Y", pytest's `assert` lines, Go's
//                  `--- FAIL`, Expected/Actual pairs; new code (missing-new-code.ts): the failure names only things the change itself added.
// AgentX alters a customer's command only to ask the runner for its report (runner-reports.ts): in the clean round on both sides alike, and in the coding run's sandbox on the candidate's side (workspace-reports.ts). The build step's comparison runs in a clean round first
// and falls back to the sandbox (clean-build-proof.ts).
import { lstat, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { PROOF_RULES_VERSION, TEST_PROOF_CLEAN_NOTE_MAX, TEST_PROOF_RAW_COMMAND_MAX, TEST_PROOF_RAW_RUNS_MAX, TEST_PROOF_RAW_TESTS_MAX, TestProofWriteSchema, TEST_PROOF_CONTROL_RUNS_MAX, type TestProofControlRun, checkOutputTail, type TestProofOriginalRun, isTestRunnerCommand, isValidTestId, shellLineOf, redactText, testIdOf, type CheckEntry, type CommandRun, type CommandRunReport, type ProjectCommand, type TestProof, type TestProofItem, type TestProofReason, type TestProofVerdict, type TestProofNotComparedReason, type TestProofWeakening, type TestResultStatus } from "@agentx/contracts";
import type { ScriptedReplyFacts } from "../model-helper-round.js";
import type { GeneralFakeFacts } from "../general-fakes-round.js";
import { toxIncludes } from "../dependency-test-tools.js";
import type { InstalledNames } from "../installed-names.js";
import { runChecks, withCheckIds, type CheckPlan, type CheckRunners } from "./checks.js";
import { missingRunnerOf } from "./runner-missing.js";
import { isTestPath } from "./test-paths.js";
import { inlineChangeOf } from "./rust-inline-tests.js";
import { testIdResolver, withTestIds, type TestIdContext } from "./test-ids.js";
import { absentOnNew, displayLine, originalRunLooksCut, parseTestReport, skipRise, type ParsedTestReport, type ReportedTest } from "./test-report.js";
import { absentOnBase, addedCodeIn, messageNamesOnlyNewCode, namesOnlyNewCode, queriedByNewTest, type AddedCode } from "./missing-new-code.js";
import { classFileMatches, declaringTestFile, extraReportSourceOf, readFolderRecords, recordsOfReport, type ProofReportSource, type TestRecord } from "./test-proof-reports.js";
import { isUnconfirmedStop, isWorkspaceUnsafe, git, gitOriginalCode, type OriginalCode, type OriginalCodeRepository } from "./original-code.js";
import { STACK_ROWS, type RunnerId, type RunnerRow, type SideFiles } from "@agentx/stacks";
import { failureTextsOf } from "./runner-reports.js";
import { exceptionFromChangedCode } from "./changed-code-exception.js";
import { keptTestFactsOf, keptTestOrder } from "./kept-test-places.js";
import { changesOldTests, controlCommandOf, controlRunOf } from "./old-code-control.js";
import { controlBuiltNothingMatched, decideCheck, decideTest, headBuildAsBase, headBuildReplacesBase, isBuildFile, isTestSupportPath, needsControl, needsHeadBuild, needsHeadControl, perTestMode, type CheckFacts, type SideRun, type SideTests } from "./fails-without-change.js";

/** The whole run on the original code gets this long, inside what is left of the check round's budget. */
export const TEST_PROOF_CAP_MS = 10 * 60_000;
const ITEMS_MAX = 200;
/** Less budget than this left, and the run on the original code is not started: it could not finish a real check. */
export const MIN_TEST_PROOF_BUDGET_MS = 60_000;
/** test-proof.json stays well below the broker loader's 256 KiB read limit. */
const PROOF_MAX_BYTES = 200 * 1024;
const REPORT_MAX_BYTES = 8 * 1024 * 1024;
const START_COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const GITLINK_MODE = "160000";

export interface TestProofRepository {
  repositoryId: string;
  directory: string;
  /** The commit the task started from. */
  startCommit: string;
  /** The candidate's tree (committed and uncommitted files), as readCandidateRepositories captured it. */
  candidateTreeSha: string;
}

export interface RunTestProofOptions {
  plan: CheckPlan;
  /** The entries of the check round on the candidate: only a check that passed there is run on the original code. */
  newEntries: readonly CheckEntry[];
  runners: CheckRunners;
  repositories: readonly TestProofRepository[];
  /** The candidate digest the broker will hold for this code. */
  candidateDigest: string;
  /** The workspace root, where a check's report file path is resolved from its cwd. */
  rootPath: string;
  signal: AbortSignal;
  /** What is left of the check round's budget. */
  budgetMs: number;
  capMs?: number;
  /** Tests supply a fake. Default: the real swap (gitOriginalCode). */
  originalCode?: (repositories: OriginalCodeRepository[]) => OriginalCode;
  now?: () => number;
  /**
   * P3: what the project's test runners reported on the candidate in the clean round (`proof-round.ts` `reports()`): the `head` row of a check names the tests that passed there, so the run on the original code is read per test from its
   * own report. Absent (a coding run's sandbox, the local shell): the reports a command already writes, as before.
   */
  headReports?: readonly CommandRun[] | undefined;
  /**
   * The reports come from the agent's own sandbox (`workspace-reports.ts`), where the code under test runs in the same container and could have written them. Then they give per-test granularity on the candidate's side only, and are compared for
   * weakening (a flag, which can only lower a verdict); the run on the original code is read as it was before (its output text, or the report its own command names), never from a report the sandbox could have written, so no
   * "fails without the change" credit rests on one. Absent: the clean round's reports, which are trusted as before.
   */
  untrustedReports?: boolean | undefined;
  /**
   * Review of #2236 (corpus): keep the raw runs on the original code in the proof (`originalRuns`: redacted, cut). Only the clean round's callers set it (the CHECKS stage and the clean build proof): their runs are Rovara's own. The
   * coding run's sandbox comparison never does.
   */
  keepOriginalRuns?: boolean | undefined;
  /**
   * Batch P, P1 (DEEP-DIVE-PROVEN-RATE C3b): run the control C (the original code with its own tests) for EVERY compared check, not only when B's answer needs it, and keep it per test beside head's report (`controlRuns`), for the
   * broker's keep reading. The worker does not know which checks a keep requirement links to (the plan's `proves` and kinds are the broker's), so it is every compared check. Only with trusted reports (the clean round's: never
   * `untrustedReports`). Default: the clean round's callers, which are the ones that set `keepOriginalRuns`.
   */
  controlEveryCheck?: boolean | undefined;
  /** The plan's links to the tests of its requirements, those of requirements to keep first, when the run was given the plan: these kept tests are written first (`kept-test-places.ts`). Absent: not known. */
  plannedTests?: readonly string[] | undefined;
}

interface ChangedTests {
  /** Every path to keep from the candidate: added, changed or deleted test files. */
  paths: string[];
  /** P3: the change's test-support files that are not test paths (`isTestSupportPath`: `conftest.py`, fixture and mock folders, test utilities), laid over the original code with the tests. */
  support: string[];
  /** P3: the change's build and dependency files (`isBuildFile`), for the build-file guard. */
  build: string[];
  /** P3: how many changed paths are none of these (the change's code): without one, B holds head's very files and no failure there is the change's. */
  source: number;
  /** N5: those paths (the change's non-test code files, deleted ones too): an exception the original code raises in one of them is read as failing there (`exceptionFromChangedCode`). */
  sources: string[];
  /** Paths the candidate has (added or changed), for matching a report's tests. */
  present: string[];
  /** B1: the test paths the change ADDED (the old code has none of them): the words that select one are left out of the control's command (`old-code-control.ts`). */
  addedPaths: string[];
  /** Review of #2245: the changed files an old test may run with that no test id names (`changesOldTests`: snapshots, fixtures, helpers): with one, no old test is kept for the keep reading. */
  harness: string[];
  added: number;
  changed: number;
  deleted: number;
}

/** The test files the candidate added, changed or deleted versus the start commit, in one repository. */
/** Notes a changed path's build-file and test-support roles (P3) and says whether it is a test path (the only kind the rest of `changedTestFiles` keeps). */
function sortedAsTest(result: ChangedTests, path: string, toxIncluded: ReadonlySet<string>): boolean {
  const build = isBuildFile(path) || toxIncluded.has(path);
  if (build) result.build.push(path);
  if (isTestPath(path)) return true;
  if (isTestSupportPath(path)) result.support.push(path);
  else if (!build) { result.source += 1; result.sources.push(path); }
  return false;
}

/** Whether the candidate's version of a Rust source file adds or changes tests beside its code (`rust-inline-tests.ts`); when only its tests changed, it is not a changed code file (`sortedAsTest` counted it as one). */
async function changedInlineTests(repository: Pick<TestProofRepository, "directory" | "startCommit" | "candidateTreeSha">, path: string, status: string | undefined, result: ChangedTests): Promise<boolean> {
  if (status === "D" || !path.endsWith(".rs")) return false;
  try {
    const candidate = await git(repository.directory, ["show", `${repository.candidateTreeSha}:${path}`], {}, false);
    const original = status === "A" ? undefined : await git(repository.directory, ["show", `${repository.startCommit}:${path}`], {}, false).catch(() => undefined);
    const change = inlineChangeOf(original, candidate);
    if (change.tests && !change.code) { result.source -= 1; result.sources = result.sources.filter((source) => source !== path); }
    return change.tests;
  } catch {
    return false;
  }
}

/**
 * Deep check 1227: the files the repository's tox.ini (the original's or the candidate's) reads its test requirements from with `-r` (they declare test tools, so a change to one is a build-file change: `isBuildFile`).
 * Read from the two commits' root tox.ini, as the clean copy's test-tool reader does; a repository with none (or one that cannot be read) names none.
 */
async function toxIncludedFiles(repository: Pick<TestProofRepository, "directory" | "startCommit" | "candidateTreeSha">): Promise<Set<string>> {
  const included = new Set<string>();
  for (const revision of [`${repository.startCommit}`, `${repository.candidateTreeSha}`]) {
    const text = await git(repository.directory, ["show", `${revision}:tox.ini`], {}, false).catch(() => undefined);
    if (text !== undefined) for (const path of toxIncludes(text)) included.add(path);
  }
  return included;
}

export async function changedTestFiles(repository: Pick<TestProofRepository, "directory" | "startCommit" | "candidateTreeSha">): Promise<ChangedTests> {
  const raw = await git(repository.directory, ["diff-tree", "-r", "-z", "--no-renames", "--raw", `${repository.startCommit}^{tree}`, repository.candidateTreeSha], {}, false);
  const result: ChangedTests = { paths: [], support: [], build: [], source: 0, sources: [], present: [], addedPaths: [], harness: [], added: 0, changed: 0, deleted: 0 };
  const fields = raw.split("\0");
  const toxIncluded = await toxIncludedFiles(repository);
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [fromMode, toMode, , , status] = fields[index]!.replace(/^:/, "").split(" ");
    const path = fields[index + 1]!;
    if (path === "" || fromMode === GITLINK_MODE || toMode === GITLINK_MODE) continue;
    result.harness.push(...[path].filter((one) => changesOldTests(one, status === "A", { test: isTestPath(one), support: isTestSupportPath(one) })));
    // X3 Rust: a source file that adds or changes tests in the file itself (`#[cfg(test)] mod tests`) is a changed test file too; its code, if it changed, still counts as the change's code.
    if (!sortedAsTest(result, path, toxIncluded) && !(await changedInlineTests(repository, path, status, result))) continue;
    result.paths.push(path);
    if (status === "D") result.deleted += 1;
    else {
      result.present.push(path);
      if (status === "A") { result.added += 1; result.addedPaths.push(path); } else result.changed += 1;
    }
  }
  return result;
}

/**
 * CLEAN BUILD PROOF: the plan indexes of the checks `runTestProof` would run on the original code, which are the checks that passed and run the change's tests (the same two tests it applies: passed, and `looksLikeTestCheck`). The build step
 * runs only these again in a clean proof round, so no check that proves nothing about a requirement is run twice. Empty when nothing was changed in a test or the plan has no project check.
 */
export async function testChecksToRerun(options: Pick<RunTestProofOptions, "plan" | "newEntries" | "repositories">): Promise<number[]> {
  const commands = options.plan.source === "project" ? options.plan.readiness ?? [] : [];
  if (commands.length === 0) return [];
  const changedPresent = (await Promise.all(options.repositories.map((repository) => changedTestFiles(repository)))).flatMap((changed) => changed.present);
  if (changedPresent.length === 0) return [];
  return commands.flatMap((command, index) => {
    const entry = options.newEntries.find((candidate) => candidate.id === `readiness:${index}`);
    return entry?.after === "passed" && looksLikeTestCheck(command, entry, changedPresent) ? [index] : [];
  });
}

export async function runTestProof(options: RunTestProofOptions): Promise<TestProof> {
  const now = options.now ?? Date.now;
  const started = now();
  const empty = { added: 0, changed: 0, deleted: 0 };
  const result = (status: TestProof["status"], note: TestProof["note"], changedTests = empty, items: TestProofItem[] = [], weakening: Weakened = { compared: [], notCompared: [] }): TestProof => ({
    schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: options.candidateDigest, status, note, changedTests, items,
    ...(weakening.compared.length === 0 ? {} : { weakening: weakening.compared.slice(0, 64) }), ...(weakening.notCompared.length === 0 ? {} : { weakeningNotCompared: weakening.notCompared.slice(0, 64) }), durationMs: Math.max(0, Math.round(now() - started)),
  });

  // Showing the original code in only some repositories would mix two states: every repository needs a usable start commit (as defaultOriginalCode requires).
  if (options.repositories.some((repository) => !START_COMMIT.test(repository.startCommit) || repository.candidateTreeSha === "")) {
    return result("not_checked", "original_code_unavailable");
  }
  const perRepository: Array<{ repository: TestProofRepository; changed: ChangedTests }> = [];
  try {
    for (const repository of options.repositories) perRepository.push({ repository, changed: await changedTestFiles(repository) });
  } catch {
    return result("not_checked", "original_code_unavailable");
  }
  const changedTests = perRepository.reduce((total, { changed }) => ({
    added: total.added + changed.added, changed: total.changed + changed.changed, deleted: total.deleted + changed.deleted,
  }), empty);
  // No test was added or changed (a deleted test proves nothing): no extra run.
  if (perRepository.every(({ changed }) => changed.present.length === 0)) return result("no_changed_tests", "no_changed_tests", changedTests);

  const commands = options.plan.source === "project" ? options.plan.readiness ?? [] : [];
  if (commands.length === 0) return result("not_checked", "no_project_checks", changedTests);
  if (options.signal.aborted) return result("not_checked", "stopped", changedTests);

  const changedPresent = perRepository.flatMap(({ changed }) => changed.present);
  const entryOf = (index: number) => options.newEntries.find((candidate) => candidate.id === `readiness:${index}`);
  const items: TestProofItem[] = [];
  const runIndexes: number[] = [];
  commands.forEach((command, index) => {
    const entry = entryOf(index);
    const base = { checkId: `readiness:${index}`, label: labelOf(entry, command), granularity: "check" as const };
    if (entry?.after !== "passed") items.push({ ...base, verdict: "not_checked", reason: "not_passed_on_new" });
    else if (!looksLikeTestCheck(command, entry, changedPresent)) items.push({ ...base, verdict: "not_applicable", reason: "not_a_test_check" });
    else runIndexes.push(index);
  });
  if (runIndexes.length === 0) {
    return result("not_checked", items.some((item) => item.reason === "not_a_test_check") ? "no_test_checks" : "no_passing_checks", changedTests, items);
  }
  if (options.budgetMs < MIN_TEST_PROOF_BUDGET_MS) {
    for (const index of runIndexes) items.push({ checkId: `readiness:${index}`, label: labelOf(entryOf(index), commands[index]!), granularity: "check", verdict: "not_checked", reason: "budget" });
    return result("not_checked", "budget", changedTests, items);
  }

  // The reports the checks just wrote on the candidate, read before the original code is shown. A report the run on the original code would overwrite is
  // deleted before that run (so a stale one is never read as its result) and put back after it.
  const reports = new Map<number, ReportFile>();
  for (const index of runIndexes) {
    const report = await candidateReportOf(commands[index]!, entryOf(index), options.runners.reportRoot?.() ?? options.rootPath);
    if (report !== undefined) reports.set(index, report);
  }

  const budgetMs = Math.max(0, Math.min(options.capMs ?? TEST_PROOF_CAP_MS, options.budgetMs));
  const deadline = now() + budgetMs;
  // Each run on the original code (B, then C and BH only when the rule needs them: fails-without-change.ts) shares what is left of the budget. Every repository shows its original tree (an empty overlay when it has no changed test), so old
  // and new code are never mixed across repositories.
  const raw = originalRunRecorder(options);
  const onOriginal: OnOriginal = async (indexes, overlayOf, withHeadBuild = false, commandOf) => {
    const shown = commandOf === undefined ? commands : commands.map((command, index) => commandOf(index) ?? command);
    const run = await runOnOriginal({
      options, commands: shown, reports, indexes, budgetMs: Math.max(0, deadline - now()),
      originalCode: (options.originalCode ?? options.runners.originalCode ?? gitOriginalCode)(perRepository.map(({ repository, changed }) => ({
        directory: repository.directory, commit: repository.startCommit, overlay: overlayOf(changed), ...(withHeadBuild ? { withHeadBuild: true as const } : {}),
      }))),
    });
    raw.record(run, indexes, shown, sideOfRun(withHeadBuild, commandOf !== undefined));
    return run;
  };
  let ran: OriginalRun;
  try {
    ran = await onOriginal(runIndexes, withTests);
  } catch (error) {
    // The one fault that must stop the task: the agent's files are not back.
    if (isWorkspaceUnsafe(error)) throw error;
    return result("not_checked", options.signal.aborted ? "stopped" : "original_code_unavailable", changedTests, items);
  }

  const repositories = perRepository.map(({ repository }) => repository);
  const addedInAll = await addedCodeOfRepositories(repositories);
  // What the change added, less every missing name these failures give that the original code already had (`absentOnBase`).
  const newCodeFor = (outputs: readonly string[], queried: readonly string[] = []): Promise<AddedCode | undefined> => (addedInAll === undefined ? Promise.resolve(undefined) : absentOnBase(addedInAll, outputs, repositories, queried));
  // What a changed test looks up when it fails reading a property of a missing value.
  const queried = await queriedWordsOf(ran.entries, perRepository);
  const added = await newCodeFor(ran.entries.map((entry) => entry.output), queried.flatMap((words) => words ?? []));
  // Go and libtest name no test file: their tests are tied to the changed test file that declares them (test-proof-reports.ts `declaringTestFile`), read only when such a report is there.
  const sources = [...reports.values()].some((report) => report.spec.kind !== "json") ? await candidateTests(perRepository) : new Map<string, string>();
  const views: ViewContext = { options, commands, reports, changed: { paths: changedPresent, sources }, headReports: headReportsOf(options.headReports) };
  const buildChanged = perRepository.some(({ changed }) => changed.build.length > 0);
  const sourceChanged = perRepository.some(({ changed }) => changed.source > 0);
  // Deep check 1227: what the candidate has installed, read once (the active side is the candidate's here), beside B's list.
  const installed = installedFactsOf(await installedOf(options.runners), ran.installed, { buildChanged, sourceChanged, onlyCode: onlyCodeChanged(buildChanged, perRepository) });
  const changedSources = perRepository.flatMap(({ changed }) => changed.sources);
  const testFilesOnlyAdded = perRepository.every(({ changed }) => changed.changed === 0 && changed.deleted === 0);
  const pending: PendingCheck[] = [];
  const settledItems = new Map<string, TestProofItem>();
  for (const [position, index] of runIndexes.entries()) {
    const entry = ran.entries[position];
    const base = { checkId: `readiness:${index}`, label: labelOf(entryOf(index), commands[index]!) };
    if (entry === undefined) { settledItems.set(base.checkId, { ...base, granularity: "check", verdict: "not_checked", reason: "infrastructure" }); continue; }
    const view = await withNewCodeMissing(await viewOf(views, index, ran, entry), newCodeFor);
    const text = classifyEntry(entry, options.signal.aborted, added, queried[position], changedSources);
    pending.push({ index, base, baseOutput: entry.output, facts: { base: baseSideOf(views, index, entry, text, view, ran.structured.get(index)), newTests: view?.newTests, buildChanged, sourceChanged, ...installed, ...structuredFactsOf(views, index, testFilesOnlyAdded) } });
  }
  // P3: the control run (C), then the build-file guard (BH), each only for the checks whose answer needs it. B1: C's command leaves out the words that select a test file the change added.
  const runnerOf = (index: number) => runnerIdOf(commands[index]!, options.rootPath);
  const reportsTrusted = options.untrustedReports !== true;
  const everyCheck = controlForEveryCheck(options, views);
  const controls = await addControl(pending, onOriginal, { signal: options.signal, runnerOf, controlOf: (index, runner) => controlCommandOf(commands[index]!, runner, addedFromFolder(perRepository, options.rootPath, commands[index]!.cwd)), passedOf: (index, report) => trustedTestsOf(views, index, report, (status) => status === "passed"), reportsTrusted, everyCheck });
  await addHeadBuild(pending, onOriginal, { views, signal: options.signal, newCodeFor, changedSources });
  const sameOnHead = await addHeadControl(pending, controls, { options, commands, reports, deadline, now, views, reportsTrusted });
  const readOnHeadBuild = await replaceWithHeadBuild(pending, onOriginal, { views, signal: options.signal, newCodeFor, changedSources });
  const controlRuns = await controlRunsOf(pending, controls, { views, perRepository, testFilesOnlyAdded, reportsTrusted, sameOnHead });
  const { perCheck, perTest } = readingsOf(runIndexes, pending, settledItems, options.signal.aborted);
  // TE-B3: what the run on the original code shows about the tests the change did not touch (skips that rose, tests that ran before and are gone now), from the same two reports.
  const weakening: Weakened = { compared: [], notCompared: [] };
  for (const { index, base } of pending) {
    const found = await weakeningOf(base.checkId, ran.entries[runIndexes.indexOf(index)]!, reports.get(index), ran.oldReports.get(index), changedPresent, { root: options.rootPath, cwd: commands[index]!.cwd }, commands[index]!.args,
      { head: views.headReports.get(base.checkId), side: ran.structured.get(index) });
    if ("reason" in found) weakening.notCompared.push({ checkId: base.checkId, reason: found.reason });
    else weakening.compared.push(found);
  }
  // Per test where a report allows it; past the item limit, one summary item per check instead (never dropped).
  const testCount = [...perTest.values()].reduce((total, tests) => total + tests.length, 0);
  const useTests = items.length + perCheck.length - perTest.size + testCount <= ITEMS_MAX;
  const final = [...items, ...perCheck.flatMap((item) => (useTests ? perTest.get(item.checkId) : undefined) ?? [item])];
  const stopped = options.signal.aborted;
  const note = stopped ? "stopped" as const
    : final.some((item) => item.reason === "timed_out" || item.reason === "budget") ? "timed_out" as const : "completed" as const;
  const verdicts = final.filter((item) => item.verdict !== "not_applicable");
  const status = stopped || verdicts.every((item) => item.verdict === "not_checked") ? "not_checked" as const : "checked" as const;
  return withControlParts(raw.attach(result(status, note, changedTests, final.slice(0, ITEMS_MAX), weakening)), controlRuns, readOnHeadBuild);
}

/** Batch P, P1: whether C runs for every compared check (`controlEveryCheck`): only with trusted reports and a head report to read it beside. */
const controlForEveryCheck = (options: RunTestProofOptions, views: ViewContext): boolean => options.untrustedReports !== true && views.headReports.size > 0 && (options.controlEveryCheck ?? options.keepOriginalRuns === true);

/** Batch P, P1: the proof with its control runs and its checks read on BH (absent when empty, so a proof without them keeps its bytes). */
function withControlParts(proof: TestProof, controlRuns: readonly TestProofControlRun[], readOnHeadBuild: readonly string[]): TestProof {
  return { ...proof, ...(controlRuns.length === 0 ? {} : { controlRuns: controlRuns.slice(0, TEST_PROOF_CONTROL_RUNS_MAX) }), ...(readOnHeadBuild.length === 0 ? {} : { readOnHeadBuild: readOnHeadBuild.slice(0, TEST_PROOF_CONTROL_RUNS_MAX) }) };
}

/** Review of #2236 (corpus): keeps the raw runs on the original code, only when the clean round asked (`keepOriginalRuns`) and never with the sandbox's reports, and puts them in the proof. */
function originalRunRecorder(options: Pick<RunTestProofOptions, "keepOriginalRuns" | "untrustedReports">): { record: (run: OriginalRun, indexes: readonly number[], shown: readonly ProjectCommand[], side: TestProofOriginalRun["side"]) => void; attach: (proof: TestProof) => TestProof } {
  const kept: TestProofOriginalRun[] = [];
  const keep = options.keepOriginalRuns === true && options.untrustedReports !== true;
  return {
    record: (run, indexes, shown, side) => { if (keep) kept.push(...originalRunsOf(run, indexes, shown, side)); },
    attach: (proof) => (kept.length === 0 ? proof : { ...proof, originalRuns: kept.slice(0, TEST_PROOF_RAW_RUNS_MAX) }),
  };
}

/** Which original-code run this is: BH (the change's build files too), C (B1's control commands), or B. */
const sideOfRun = (withHeadBuild: boolean, control: boolean): TestProofOriginalRun["side"] => (withHeadBuild ? "base_with_head_build" : control ? "base_control" : "base_with_new_tests");

/** Review of #2236 (corpus): the raw runs of one original-code run, by plan index. */
function originalRunsOf(run: OriginalRun, indexes: readonly number[], shown: readonly ProjectCommand[], side: TestProofOriginalRun["side"]): TestProofOriginalRun[] {
  return indexes.flatMap((index, position) => { const entry = run.entries[position]; return entry === undefined ? [] : [originalRunOf(`readiness:${String(index)}`, side, shown[index]!, entry, run.structured.get(index))]; });
}

/** Review of #2236 (corpus): one raw run on the original code as the proof keeps it: the command redacted as a label is, the output redacted and cut to the checks section's tail, the report's totals and first tests. */
function originalRunOf(checkId: string, side: TestProofOriginalRun["side"], command: ProjectCommand, entry: CheckEntry, report: CommandRunReport | undefined): TestProofOriginalRun {
  const cut = (text: string): string => redactText(text).slice(0, TEST_PROOF_RAW_COMMAND_MAX);
  const tests = report?.state === "read" ? report.tests.filter((test) => redactText(test.id) === test.id).slice(0, TEST_PROOF_RAW_TESTS_MAX).map((test) => ({ id: test.id, status: test.status })) : [];
  return {
    checkId, side, command: cut([command.executable, ...command.args].join(" ")) || "command", cwd: cut(command.cwd), after: entry.after, exitCode: entry.exitCode ?? null,
    output: checkOutputTail(redactText(entry.output)),
    ...(report?.state === "read" ? { report: { totals: { ...report.totals }, truncated: report.truncated, tests } } : {}),
  };
}

interface Weakened { compared: TestProofWeakening[]; notCompared: Array<{ checkId: string; reason: TestProofNotComparedReason }> }

// ---- P3: the runs on the original code, and what each says (the rule itself is fails-without-change.ts)

/** One run of some checks on the original code: their entries, the reports their own commands wrote (read while it was shown), and the runners' structured reports (the clean round's), by plan index. */
interface OriginalRun { entries: CheckEntry[]; oldReports: Map<number, ReadResult>; structured: Map<number, CommandRunReport | undefined>; /** Deep check 1227: the package names the side this run was made on has installed (`installed-names.ts`); absent when the runners keep no list. */ installed?: InstalledNames }
/** `commandOf`: the command to run for a plan index instead of the check's own (B1: the control's, `old-code-control.ts`); undefined keeps the check's. */
type OnOriginal = (indexes: readonly number[], overlayOf: (changed: ChangedTests) => string[], withHeadBuild?: boolean, commandOf?: (index: number) => ProjectCommand | undefined) => Promise<OriginalRun>;
/** B's overlay: the change's test files and its test support. */
const withTests = (changed: ChangedTests): string[] => [...changed.paths, ...changed.support];
/** BH's overlay: the same and the change's build files. */
const withTestsAndBuild = (changed: ChangedTests): string[] => [...withTests(changed), ...changed.build];
const NO_TESTS: SideTests = { kind: "none" };

/**
 * Runs the checks at `indexes` on the original code (the overlay the caller's `originalCode` shows). A report FILE the candidate's command wrote is taken away before the run (so a stale one is never read as its result) and put back after
 * it; a build tool's folder is its own (a run that writes nothing leaves the candidate's there: the same records on both sides, which prove nothing). Each planned id names the check it really is (`withCheckIds`), and the runners'
 * own report of each command is kept. Rethrows every fault; a stop that could not be confirmed puts nothing back (a command that may still be running would write over it).
 */
async function runOnOriginal(input: { options: RunTestProofOptions; commands: readonly ProjectCommand[]; reports: ReadonlyMap<number, ReportFile>; indexes: readonly number[]; originalCode: OriginalCode; budgetMs: number }): Promise<OriginalRun> {
  const { options, commands, reports, indexes } = input;
  const subPlan: CheckPlan = { source: "project", readiness: indexes.map((index) => commands[index]!), projectBefore: indexes.map(() => "unknown" as const) };
  const moved = options.runners.reportRoot !== undefined;
  const capture = capturingReports(options.runners, indexes.map((index) => `readiness:${index}`));
  let unconfirmedStop = false;
  try {
    return await input.originalCode.run(async () => {
      if (!moved) for (const report of reports.values()) if (report.spec.source === "file") await unlink(report.path).catch(() => undefined);
      const ran = await runChecks(subPlan, capture.runners, { budgetMs: input.budgetMs, signal: options.signal });
      // A run whose WHOLE output is its test runner's start-up error ran no test: it is no failure of the old code and no proof (`missing-runner`: closed reading), so it is a check that did not run.
      const round = { ...ran, entries: ran.entries.map((entry, position) => (entry.after === "failed" && missingRunnerOf(entry, commands[indexes[position]!]) !== undefined ? { ...entry, after: "not_run" as const } : entry)) };
      // Read while the original code is shown, before the files are put back.
      const oldReports = new Map<number, ReadResult>();
      for (const [position, index] of indexes.entries()) {
        const report = reports.get(index);
        if (report !== undefined) oldReports.set(index, await oldReportOf(report, { command: commands[index]!, entry: round.entries[position], root: options.runners.reportRoot?.() ?? options.rootPath, moved }));
      }
      const installed = await installedOf(options.runners);
      return { entries: round.entries, oldReports, structured: new Map(indexes.map((index, position) => [index, capture.reports.get(position)])), ...(installed === undefined ? {} : { installed }) };
    });
  } catch (error) {
    if (isWorkspaceUnsafe(error)) unconfirmedStop = isUnconfirmedStop(error);
    throw error;
  } finally {
    if (!unconfirmedStop && !moved) for (const report of reports.values()) if (report.spec.source === "file") await restoreFile(report);
  }
}

/** The package names the side the runners' next command runs on has installed (inside `originalCode.run`, the original code's); a list that cannot be had is "unreadable", never absent. Undefined: these runners keep no list. */
async function installedOf(runners: CheckRunners): Promise<InstalledNames | undefined> {
  if (runners.installedNames === undefined) return undefined;
  try { return await runners.installedNames(); } catch { return { state: "unreadable" }; }
}

/** The facts' part for the package lists: both sides' lists when the runners keep them, else nothing (the check reads as it always did). */
const installedFactsOf = (head: InstalledNames | undefined, base: InstalledNames | undefined, changed: { buildChanged: boolean; sourceChanged: boolean; onlyCode: boolean }): Pick<CheckFacts, "installed"> => (head === undefined || base === undefined ? {} : { installed: { head, base, mayAlterTools: changed.buildChanged || changed.sourceChanged, onlyCode: changed.onlyCode } });

/**
 * Deep check 1227: the changed files that cannot alter what a side installs, so a fix that also touches a `.json`, `.yaml`, `.tsx`, `.png` or shell file keeps its credit when a package name drifts (DR5). The HARMLESS kinds are named: program
 * source, markup, data, scripts, images, and `Dockerfile` and `LICENSE` by their exact names (a clean side starts from the sandbox's image, never one built from the repository's Dockerfile). Anything else is compared: a requirements file can
 * have any name (`-r requirements.dev`, `-r tools.list`, no extension at all), so an unknown name may declare packages. A conda environment file is compared although it is YAML. The build files (`setup.py`, `noxfile.py`, `Pipfile`,
 * `pyproject.toml`, `requirements*.txt`, `tox.ini`, ...) never get here: `isBuildFile` takes them out of `sources`, and one of them changed is `buildChanged`, which is never `onlyCode`.
 */
const HARMLESS_FILE = new RegExp(`(?:^|/)(?:Dockerfile|LICENSE)$|\\.(?:${[
  "pyi?|pyx|pxd|[cm]?[jt]sx?|vue|svelte|go|rs|rb|java|kts?|scala|cs|php|swift|cc?|cpp|hh?|hpp|sql|sh|bash|zsh|ps1",
  "md|mdx|rst|html?|css|scss|sass|less|jinja2?|j2|tmpl|graphql|proto|json|ya?ml|xml|csv|tsv|po|snap",
  "png|jpe?g|gif|svg|ico|webp|pdf|woff2?|ttf",
].join("|")})$`, "u");
const CONDA_ENVIRONMENT_FILE = /(?:^|\/)(?:environment|conda|conda-env|conda-lock)[\w.-]*\.ya?ml$/u;
export const onlyCodeChanged = (buildChanged: boolean, perRepository: ReadonlyArray<{ changed: Pick<ChangedTests, "sources"> }>): boolean => !buildChanged && perRepository.every(({ changed }) => changed.sources.every((path) => HARMLESS_FILE.test(path) && !CONDA_ENVIRONMENT_FILE.test(path)));

/** The runners, with each planned id named as its check, keeping the runners' own report of each planned command by its position in the sub-plan (the first command of a check is its result; a rerun is not). */
function capturingReports(runners: CheckRunners, ids: readonly string[]): { runners: CheckRunners; reports: Map<number, CommandRunReport | undefined> } {
  const reports = new Map<number, CommandRunReport | undefined>();
  const named = withCheckIds(runners, ids);
  if (runners.lastReport === undefined) return { runners: named, reports };
  let position: number | undefined;
  return {
    reports,
    runners: {
      ...named,
      beginCheck(checkId) { const match = /^readiness:(\d+)$/u.exec(checkId); position = match === null ? undefined : Number(match[1]); named.beginCheck?.(checkId); },
      async runProjectCommand(command, signal, session) {
        const at = position;
        position = undefined;
        const result = await named.runProjectCommand(command, signal, session);
        if (at !== undefined && !reports.has(at)) reports.set(at, runners.lastReport?.());
        return result;
      },
    },
  };
}

/** The head rows the rule may read: one per check, of a run that exited 0 (the check passed there), with a report that was read. */
function headReportsOf(rows: readonly CommandRun[] | undefined): ReadonlyMap<string, Extract<CommandRunReport, { state: "read" }>> {
  const map = new Map<string, Extract<CommandRunReport, { state: "read" }>>();
  for (const row of rows ?? []) if (row.side === "head" && row.exitCode === 0 && row.report.state === "read" && !map.has(row.checkId)) map.set(row.checkId, row.report);
  return map;
}

/** B1: the change's added test files, as paths relative to a check's folder (`cwd`, relative to the workspace root); a file outside that folder is left out (no word of the command can name it the same way). */
function addedFromFolder(perRepository: ReadonlyArray<{ repository: TestProofRepository; changed: ChangedTests }>, rootPath: string, cwd: string): string[] {
  const folder = resolve(rootPath, cwd);
  return perRepository.flatMap(({ repository, changed }) => changed.addedPaths.map((path) => relative(folder, resolve(repository.directory, path)).split(sep).join("/"))).filter((path) => path !== "" && !path.startsWith("../"));
}

/**
 * B1: whether a side's own structured report (the clean round's, trusted: never the coding run's sandbox) says no test ran and failed, so the check did not load or build. True when the runner reported on head and wrote nothing
 * here, or when every failure it lists is a test FILE or a package, not a test (`file`, `file::file`, or a name that is one of the change's test paths: how the readers list a file that did not load), each of them one of the change's
 * test files unless nothing else ran at all (Go names the package that did not build, never a file). A report cut short, or one with head's very bytes, says nothing.
 */
function noTestRanOf(context: ViewContext, index: number, side: CommandRunReport | undefined): boolean {
  const head = context.headReports.get(`readiness:${index}`);
  if (context.options.untrustedReports === true || head === undefined || side === undefined) return false;
  if (side.state === "none") return side.reason === "not_written";
  if (side.digest === head.digest || side.truncated) return false;
  const failures = side.tests.filter((test) => test.status === "failed" || test.status === "error");
  if (failures.length === 0 || failures.length !== side.totals.failed + side.totals.error) return false;
  const paths = context.changed.paths;
  const parts = (id: string): [string, string] => { const at = id.indexOf("::"); return at < 0 ? [id, id] : [id.slice(0, at), id.slice(at + 2)]; };
  const fileLevel = (id: string): boolean => { const [file, name] = parts(id); return namesItsOwnFile(file, name, paths); };
  const namesChanged = (id: string): boolean => parts(id).some((part) => changedPathOfId(part, paths) !== undefined);
  return failures.every((test) => fileLevel(test.id)) && (side.totals.passed + side.totals.skipped === 0 || failures.every((test) => namesChanged(test.id)));
}

/** B: one check's run on the old code with the change's tests, with what its own trusted report says for the whole check (B1: no test ran; the tests that failed). */
function baseSideOf(views: ViewContext, index: number, entry: CheckEntry, text: SideRun["text"], view: TestsView | undefined, report: CommandRunReport | undefined): SideRun {
  const noTestRan = noTestRanOf(views, index, report);
  const failedTests = trustedTestsOf(views, index, report, (status) => status === "failed" || status === "error");
  // D5: the failures that were assertions (status `failed`), not errors, from the same trusted report.
  const assertionFailures = failedTests === undefined ? undefined : trustedTestsOf(views, index, report, (status) => status === "failed");
  return { after: entry.after, exitCode: entry.exitCode, text, tests: view?.tests ?? NO_TESTS, ...(noTestRan ? { noTestRan } : {}), ...(failedTests === undefined ? {} : { failedTests: [...failedTests] }), ...(assertionFailures === undefined ? {} : { assertionFailures: [...assertionFailures] }) };
}

/** B1: the facts read from the reports' test ids: whether the change only added test files, and the tests head passed. */
function structuredFactsOf(views: ViewContext, index: number, testFilesOnlyAdded: boolean): Pick<CheckFacts, "testFilesOnlyAdded" | "headPassed"> {
  const headPassed = views.options.untrustedReports === true ? undefined : passedIdsOf(views.headReports.get(`readiness:${index}`));
  return { testFilesOnlyAdded, ...(headPassed === undefined ? {} : { headPassed }) };
}

const passedIdsOf = (report: Extract<CommandRunReport, { state: "read" }> | undefined): ReadonlySet<string> | undefined => (report === undefined ? undefined : new Set(report.tests.filter((test) => test.status === "passed").map((test) => test.id)));

/** B1: the ids of the tests a side's own trusted report (the clean round's, of a runner that reported on head; never head's very bytes) lists with a status `wanted` picks; undefined with no such report. */
function trustedTestsOf(context: ViewContext, index: number, side: CommandRunReport | undefined, wanted: (status: TestResultStatus) => boolean): ReadonlySet<string> | undefined {
  const head = context.headReports.get(`readiness:${index}`);
  if (context.options.untrustedReports === true || head === undefined || side?.state !== "read" || side.digest === head.digest) return undefined;
  const listed = side.tests.filter((test) => wanted(test.status));
  // Review of #2236: a report cut at COMMAND_RUN_TESTS_MAX keeps failures first and drops passed tests: a list that is not all of the run's tests with this status never stands for the run (a flaky old test past the cut would read new).
  const all = (["passed", "failed", "error", "skipped"] as const).filter((status) => wanted(status)).reduce((sum, status) => sum + side.totals[status], 0);
  if (listed.length !== all) return undefined;
  return new Set(listed.map((test) => test.id));
}

interface ViewContext {
  options: RunTestProofOptions; commands: readonly ProjectCommand[]; reports: ReadonlyMap<number, ReportFile>;
  changed: { paths: readonly string[]; sources: ReadonlyMap<string, string> };
  headReports: ReadonlyMap<string, Extract<CommandRunReport, { state: "read" }>>;
}
/** `failures`: the failing tests' own messages in this side, by id, one per failing case; undefined where the whole message is not known. */
interface TestsView { newTests: string[]; tests: SideTests; failures?: ReadonlyMap<string, ReadonlyArray<string | undefined>> }
type NewCodeFor = (outputs: readonly string[], queried?: readonly string[]) => Promise<AddedCode | undefined>;

/** Whether every failing case of one test has its whole own message, and each names only code the change added. */
async function saysOnlyNewCode(messages: ReadonlyArray<string | undefined>, newCodeFor: NewCodeFor): Promise<boolean> {
  const whole = messages.filter((message): message is string => message !== undefined && message.trim() !== "");
  if (whole.length === 0 || whole.length !== messages.length) return false;
  const added = await newCodeFor(whole);
  return added !== undefined && whole.every((message) => messageNamesOnlyNewCode(message, added, ASSERTION_FAILURE));
}

/**
 * F1: the side's view with the change's tests that failed only for want of code the change added (`SideTests.newCodeMissing`): every failing case of the test has its whole own message, and each names only new code. Each test is asked
 * about its own message alone (`newCodeFor` drops the names the original code already had), so another test's failure, or the check's output, never speaks for it.
 */
async function withNewCodeMissing(view: TestsView | undefined, newCodeFor: NewCodeFor): Promise<TestsView | undefined> {
  if (view === undefined || view.tests.kind !== "read" || view.failures === undefined) return view;
  const missing = new Set<string>();
  for (const id of view.newTests) {
    const status = view.tests.statuses.get(id);
    if ((status === "failed" || status === "error") && await saysOnlyNewCode(view.failures.get(id) ?? [], newCodeFor)) missing.add(id);
  }
  return missing.size === 0 ? view : { ...view, tests: { ...view.tests, newCodeMissing: missing } };
}
interface PendingCheck { index: number; base: { checkId: string; label: string }; facts: CheckFacts; /** B's own output (the old code with the change's tests laid over it), for the control's "nothing matched" guard. */ baseOutput?: string }

/** What one run on the original code says per test: from the runners' structured reports (the clean round), else from the report the command itself writes; undefined when neither names the change's tests. */
async function viewOf(context: ViewContext, index: number, run: OriginalRun, entry: CheckEntry): Promise<TestsView | undefined> {
  const head = context.headReports.get(`readiness:${index}`);
  const legacy = (): Promise<TestsView | undefined> => (entry.after !== "passed" && entry.after !== "failed" ? Promise.resolve(undefined)
    : legacyView(context.reports.get(index), run.oldReports.get(index), context.changed, entry.after === "passed", testIdResolver({ root: context.options.rootPath, cwd: context.commands[index]!.cwd })));
  if (context.options.untrustedReports === true) {
    // Reports the agent's sandbox could have written: what the command's own report file says comes first, as before; else the candidate's tests alone, with nothing read from the original code's side.
    return (await legacy()) ?? structuredView(head, undefined, context.changed.paths);
  }
  return structuredView(head, run.structured.get(index), context.changed.paths) ?? legacy();
}

/** A file of a test id (`file::name`; a dotted module name for a collection error) against a changed test path relative to its repository: the same file, or one path ending with the other (a check's own folder, a Java package). */
export function idInChanged(id: string, paths: readonly string[]): boolean {
  const at = id.indexOf("::");
  const file = at >= 0 ? id.slice(0, at) : /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/u.test(id) ? id.replaceAll(".", "/") : undefined;
  if (file === undefined || file === "") return false;
  return paths.some((path) => [path, path.replace(/\.[^./]+$/u, "")].some((candidate) => candidate === file || candidate.endsWith(`/${file}`) || file.endsWith(`/${candidate}`)));
}

/** Whether a report entry's name is a path to its own file (or to one of the change's test files): the entry of a file that did not load, not a test. */
const namesItsOwnFile = (file: string, name: string, paths: readonly string[]): boolean => name === file || name.endsWith(`/${file}`) || changedPathOfId(name, paths) !== undefined;

/**
 * What in B explains why an absent new test never ran (a flake, or a stop at the first failure before it was reached), so the absent test is not read as needing the change to load: a NAMED test (`file::name`) that failed or errored,
 * outside the change's test files or inside them (it ran, so its file loaded), or a whole file outside them that failed. A whole file that did not load (an error with no test name) is left to the control run: inside the change it is
 * the very load failure being read, and outside it the old code's own tests fail there too (`old_code_does_not_build`).
 */
const failedElsewhere = (test: { id: string; status: TestResultStatus }, paths: readonly string[]): boolean => {
  if (test.status !== "failed" && test.status !== "error") return false;
  const at = test.id.indexOf("::");
  // B1 (held-out corpus case held-vitest-adv-missing-module): a reader lists a test FILE that did not load under the file's own path as its name (vitest and jest: `file::/abs/path/file`, node:test: `test::path`); that is no named test.
  if (at >= 0 && test.id.slice(at + 2).trim() !== "" && !namesItsOwnFile(test.id.slice(0, at), test.id.slice(at + 2), paths)) return true;
  return test.status === "failed" && !idInChanged(at >= 0 ? test.id : `${test.id}::`, paths) && !idInChanged(test.id, paths);
};

/** Per test from the runners' structured reports: the change's tests that passed on head, and what the side's report says. A side report with head's very bytes is no report of its own. */
function structuredView(head: Extract<CommandRunReport, { state: "read" }> | undefined, side: CommandRunReport | undefined, paths: readonly string[]): TestsView | undefined {
  if (head === undefined) return undefined;
  const newTests = head.tests.filter((test) => test.status === "passed" && idInChanged(test.id, paths)).map((test) => test.id);
  if (newTests.length === 0) return undefined;
  if (side === undefined) return { newTests, tests: NO_TESTS };
  if (side.state === "none") return { newTests, tests: side.reason === "not_written" ? { kind: "not_written" } : NO_TESTS };
  if (side.digest === head.digest) return { newTests, tests: NO_TESTS };
  const statuses = new Map<string, TestResultStatus>(side.tests.map((test) => [test.id, test.status]));
  return { newTests, tests: { kind: "read", statuses, complete: !side.truncated, failedOutside: side.tests.some((test) => failedElsewhere(test, paths)) }, failures: failureTextsOf(side) };
}

/**
 * Per test from the report the check's own command already writes (`reportSpecOf`, `extraReportSourceOf`): the change's tests that passed on the candidate, and what the original code's report says. No view when the candidate's report
 * names none of them; no report of its own (the candidate's very bytes, a missing folder) or one that disagrees with the check's exit code is `none`; a report FILE the old run did not write again is `not_written`.
 */
async function legacyView(report: ReportFile | undefined, old: ReadResult | undefined, changed: { paths: readonly string[]; sources: ReadonlyMap<string, string> }, checkPassed: boolean, resolve: ReturnType<typeof testIdResolver>): Promise<TestsView | undefined> {
  if (report === undefined || report.before.state !== "ok") return undefined;
  const kind = report.spec.kind;
  const parse = parserOf(kind);
  // Each test tied to its changed test file: by the file the report names, by its dotted class (Java, Kotlin), or (Go, libtest, which name no file) by the ONE changed test file that declares it.
  const placed = (record: TestRecord): TestRecord => placedInChanged(record, kind, changed);
  const inChanged = (record: TestRecord): boolean => record.file !== undefined && changed.paths.some((path) => sameFile(record.file!, path));
  // A test is named by its ID (contracts `testIdOf`): the same string the nightly run, the evidence pack and the marks use.
  const idOf = async (record: TestRecord): Promise<string> => testIdOf(await resolve(record));
  const newTests: string[] = [];
  for (const record of parse(report.before.bytes.toString("utf8")).map(placed)) if (record.status === "passed" && inChanged(record)) newTests.push(await idOf(record));
  if (newTests.length === 0) return undefined;
  if (old !== undefined && old.state === "missing" && report.spec.source === "file" && !checkPassed) return { newTests, tests: { kind: "not_written" } };
  // The very bytes the new run wrote: the old run did not write a report of its own, so this says nothing about the old code.
  if (old === undefined || old.state !== "ok" || old.bytes.equals(report.before.bytes)) return { newTests, tests: NO_TESTS };
  const oldTests = parse(old.bytes.toString("utf8")).map(placed);
  // The report must agree with the check's own exit code: a failed check with no failing test (or a passed one with a failing test) is not a report to trust.
  if (oldTests.length === 0 || oldTests.some((record) => record.status === "failed") === checkPassed) return { newTests, tests: NO_TESTS };
  const statuses = new Map<string, TestResultStatus>();
  for (const record of oldTests) statuses.set(await idOf(record), record.status);
  const failures = await failureMessagesOf(oldTests, kind, idOf);
  return { newTests, tests: { kind: "read", statuses, complete: true, failedOutside: oldTests.some((record) => record.status === "failed" && !inChanged(record)) }, failures };
}

/** A failing record's whole message: only the JSON and JUnit readers here keep the whole failure; an empty one is not known. */
const wholeMessageOf = (record: TestRecord, kind: string | undefined): string | undefined => ((kind === "json" || kind === "junit") && record.message !== "" ? record.message : undefined);

/** `TestsView.failures` of the records of a report the command itself writes. */
async function failureMessagesOf(records: readonly TestRecord[], kind: string | undefined, idOf: (record: TestRecord) => Promise<string>): Promise<ReadonlyMap<string, ReadonlyArray<string | undefined>>> {
  const failures = new Map<string, Array<string | undefined>>();
  for (const record of records.filter((entry) => entry.status === "failed")) {
    const id = await idOf(record);
    failures.set(id, [...(failures.get(id) ?? []), wholeMessageOf(record, kind)]);
  }
  return failures;
}

const unlessUnsafe = (error: unknown): undefined => { if (isWorkspaceUnsafe(error)) throw error; return undefined; };

/**
 * C: the original code as it was, for the checks whose answer needs it. A run that could not be made leaves C unknown (the reading is then today's). B1: a check whose command selects a test file the change added runs, as C,
 * its command without those words (`controlOf`, from `old-code-control.ts`), so C runs the old code's own tests instead of failing on a file the old code does not have.
 */
interface ControlContext {
  signal: AbortSignal;
  runnerOf: (index: number) => Promise<RunnerId | undefined>;
  controlOf: (index: number, runner: RunnerId | undefined) => ProjectCommand | undefined;
  /** The tests C's own trusted report shows passing (`trustedTestsOf`). */
  passedOf: (index: number, report: CommandRunReport | undefined) => ReadonlySet<string> | undefined;
  /** Review of #2236: whether the original side's reports are Rovara's own (the clean round), not the coding run's sandbox's. */
  reportsTrusted: boolean;
  /** Batch P, P1: run C for every compared check (`controlEveryCheck`), not only those whose answer needs it. */
  everyCheck: boolean;
}

/** One check's C run as it was made: its entry, its own report, and whether its command was planned (B1). */
interface ControlRun { entry: CheckEntry; report: CommandRunReport | undefined; planned: boolean; command: ProjectCommand | undefined }

/**
 * Runs C and returns each run by plan index. Batch P, P1: with `everyCheck` it runs for every compared check, but a check whose B answer did not need C never READS it (its facts get no control): the extra run feeds only the
 * per-test control reading (`controlRuns`), so no reading of the change's tests changes.
 */
async function addControl(pending: readonly PendingCheck[], onOriginal: OnOriginal, { signal, runnerOf, controlOf, passedOf, reportsTrusted, everyCheck }: ControlContext): Promise<Map<number, ControlRun>> {
  const runs = new Map<number, ControlRun>();
  const needed = new Set(pending.filter((one) => needsControl(one.facts)).map((one) => one.index));
  // Review of #2245: the checks whose reading needs C run first, so the extra runs (which share the same budget) can never starve them.
  const wanted = [...pending.filter((one) => needed.has(one.index)), ...(everyCheck ? pending.filter((one) => !needed.has(one.index)) : [])];
  if (wanted.length === 0 || signal.aborted) return runs;
  const planned = await plannedControls(wanted, runnerOf, controlOf);
  const run = await onOriginal(wanted.map((one) => one.index), () => [], false, (index) => planned.get(index)).catch(unlessUnsafe);
  if (run === undefined) return runs;
  for (const [position, one] of wanted.entries()) {
    const entry = run.entries[position];
    if (entry === undefined) continue;
    runs.set(one.index, { entry, report: run.structured.get(one.index), planned: planned.has(one.index), command: planned.get(one.index) });
    if (!needed.has(one.index)) continue;
    const control = await controlFactOf(one, entry, run.structured.get(one.index), planned.has(one.index), { runnerOf, passedOf, reportsTrusted });
    if (control !== undefined) one.facts.control = control;
  }
  return runs;
}

/** C's facts for one check (undefined: C says nothing, and stays unknown). */
async function controlFactOf(one: PendingCheck, entry: CheckEntry, report: CommandRunReport | undefined, isPlanned: boolean, context: Pick<ControlContext, "runnerOf" | "passedOf" | "reportsTrusted">): Promise<CheckFacts["control"]> {
  const ran = report?.state === "read" ? report.totals.passed + report.totals.failed + report.totals.error + report.totals.skipped : 0;
  // Review of #2236: a PLANNED control (the check's command with the added test files left out) that ran no test, for a runner that loads code only through its tests, imported nothing of the old code (an old code with no
  // test of its own: pytest's exit 5 "no tests ran", vitest's "No test files found", node --test with no file). It is no control: C stays unknown, exactly as before B1. The issue-3 "nothing matched" reading was made for the check's
  // OWN filter (the runner collected and built everything first), never for a planned command, whose "nothing" means nothing was there. A report the coding run's sandbox could have written never shows that a test ran.
  if (isPlanned && (!context.reportsTrusted || ran === 0) && !BUILDS_BEFORE_TESTS.has((await context.runnerOf(one.index)) ?? "")) return undefined;
  const builtNothingMatched = !isPlanned && await controlBuiltNothing(one, entry, ran > 0, context.runnerOf);
  const passedTests = context.passedOf(one.index, report);
  const listCut = report?.state === "read" && report.truncated;
  return { after: entry.after, exitCode: entry.exitCode, ranAndFailed: report?.state === "read" && report.totals.failed + report.totals.error > 0, ...(builtNothingMatched ? { builtNothingMatched: true } : {}), ...(passedTests === undefined ? {} : { passedTests }), ...(listCut ? { listCut } : {}) };
}

/** Review of #2236: runners that compile the code under test before they look for a test (a planned control of theirs that ran no test still built the old code: Go's file list, cargo's crate, Gradle's and Maven's main sources). */
const BUILDS_BEFORE_TESTS: ReadonlySet<string> = new Set<RunnerId>(["go-test", "cargo-test", "nextest", "gradle-test", "maven-surefire", "dotnet-test"]);

/** B1: the control's own command for each check whose command selects a test file the change added. */
async function plannedControls(wanted: readonly PendingCheck[], runnerOf: ControlContext["runnerOf"], controlOf: ControlContext["controlOf"]): Promise<Map<number, ProjectCommand>> {
  const planned = new Map<number, ProjectCommand>();
  for (const one of wanted) {
    const command = controlOf(one.index, await runnerOf(one.index));
    if (command !== undefined) planned.set(one.index, command);
  }
  return planned;
}

/** Whether the control (C) built on the old code with nothing matching the check's filter, and B did not say the same of itself (see addControl). */
async function controlBuiltNothing(one: PendingCheck, entry: CheckEntry, controlRan: boolean, runnerOf: (index: number) => Promise<RunnerId | undefined>): Promise<boolean> {
  // Issue 3 (owner option A): a filtered check whose filter named no test on the old code, in its runner's exact words and with no build or load error, built there (the new test was not there yet).
  // Review 1214: never when B ITSELF (the old code WITH the change's tests laid over it) says the same "nothing matched": B then did not fail to load the new test, it never had it (a test file the overlay did not
  // carry), so its failure says nothing about the change and must not read "needs the change to load".
  const runner = entry.after === "failed" ? await runnerOf(one.index) : undefined;
  const baseRan = one.facts.base.tests.kind === "read" && one.facts.base.tests.statuses.size > 0;
  const baseNothingMatched = one.baseOutput !== undefined && controlBuiltNothingMatched(runner, { after: one.facts.base.after, exitCode: one.facts.base.exitCode, output: one.baseOutput }, baseRan);
  return entry.after === "failed" && !baseNothingMatched && controlBuiltNothingMatched(runner, { after: entry.after, exitCode: entry.exitCode, output: entry.output }, controlRan);
}

const ALL_RUNNERS: readonly RunnerRow[] = [...new Map(STACK_ROWS.flatMap((row) => row.tests.runners).map((runner) => [runner.id, runner])).values()];

/** The stack table's runner row a check's command runs (its own program, or a package script that is the runner), or undefined. A fault reading the folder's package.json is no runner (the control then stays unknown). */
export async function runnerIdOf(command: ProjectCommand, rootPath: string): Promise<RunnerId | undefined> {
  const side: SideFiles = {
    async read(path) {
      try {
        const real = await realpath(resolve(rootPath, command.cwd, path));
        const root = await realpath(rootPath);
        if (real !== root && !real.startsWith(`${root}${sep}`)) return undefined;
        const info = await stat(real);
        return info.isFile() && info.size <= 1_048_576 ? await readFile(real, "utf8") : undefined;
      } catch { return undefined; }
    },
  };
  const like = { executable: command.executable, args: command.args, ...(command.env === undefined ? {} : { env: command.env }) };
  for (const runner of ALL_RUNNERS) if (await runner.matches(like, side).catch(() => false)) return runner.id;
  return undefined;
}

/** BH: the original source with the change's test and build files, for the checks whose answer is a load failure while a build file changed. A run that could not be made never credits. */
async function addHeadBuild(pending: readonly PendingCheck[], onOriginal: OnOriginal, context: { views: ViewContext; signal: AbortSignal; newCodeFor: (outputs: readonly string[]) => Promise<AddedCode | undefined>; changedSources: readonly string[] }): Promise<void> {
  const wanted = pending.filter((one) => needsHeadBuild(one.facts));
  if (wanted.length === 0 || context.signal.aborted) return;
  const run = await onOriginal(wanted.map((one) => one.index), withTestsAndBuild, true).catch(unlessUnsafe);
  if (run === undefined) return;
  const added = await context.newCodeFor(run.entries.map((entry) => entry.output));
  for (const [position, one] of wanted.entries()) {
    const entry = run.entries[position];
    if (entry === undefined) continue;
    one.facts.headBuild = (await headBuildSideOf(context, one.index, run, entry, added)).side;
    if (one.facts.installed !== undefined) one.facts.installed = { ...one.facts.installed, headBuild: run.installed ?? { state: "unreadable" } };
  }
}

type HeadBuildContext = { views: ViewContext; signal: AbortSignal; newCodeFor: (outputs: readonly string[]) => Promise<AddedCode | undefined>; changedSources: readonly string[] };

/** One check's BH run as a side, with the change's tests head's report names. */
async function headBuildSideOf(context: HeadBuildContext, index: number, run: OriginalRun, entry: CheckEntry, added: AddedCode | undefined): Promise<{ side: SideRun; newTests: string[] | undefined }> {
  const view = await withNewCodeMissing(await viewOf(context.views, index, run, entry), context.newCodeFor);
  const report = run.structured.get(index);
  const noTestRan = noTestRanOf(context.views, index, report);
  const failedTests = trustedTestsOf(context.views, index, report, (status) => status === "failed" || status === "error");
  const side: SideRun = { after: entry.after, exitCode: entry.exitCode, text: classifyEntry(entry, context.signal.aborted, added, undefined, context.changedSources), tests: view?.tests ?? NO_TESTS, ...(noTestRan ? { noTestRan } : {}), ...(failedTests === undefined ? {} : { failedTests: [...failedTests] }) };
  return { side, newTests: view?.newTests };
}

/**
 * Batch P, P1 (C5, cell L2): BH in B's place for the checks whose every B reading is "could not run" while the change edited a build file and code (`headBuildReplacesBase`). A BH that could not answer (stopped, timed out, no
 * run) leaves B's reading. Returns the checks now read from BH.
 */
async function replaceWithHeadBuild(pending: readonly PendingCheck[], onOriginal: OnOriginal, context: HeadBuildContext): Promise<string[]> {
  const wanted = pending.filter((one) => headBuildReplacesBase(one.facts));
  if (wanted.length === 0 || context.signal.aborted) return [];
  const run = await onOriginal(wanted.map((one) => one.index), withTestsAndBuild, true).catch(unlessUnsafe);
  if (run === undefined) return [];
  const added = await context.newCodeFor(run.entries.map((entry) => entry.output));
  const replaced: string[] = [];
  for (const [position, one] of wanted.entries()) {
    const entry = run.entries[position];
    if (entry === undefined) continue;
    const { side, newTests } = await headBuildSideOf(context, one.index, run, entry, added);
    const withNames = one.facts.installed === undefined ? one.facts : { ...one.facts, installed: { ...one.facts.installed, headBuild: run.installed ?? { state: "unreadable" as const } } };
    const facts = headBuildAsBase(withNames, side, newTests);
    if (decideCheck(facts).verdict === "not_checked") continue;
    one.facts = facts;
    replaced.push(one.base.checkId);
  }
  return replaced;
}

/** The code as it is (the candidate): H' runs C's command on head with nothing swapped. */
const CANDIDATE_AS_IS: OriginalCode = { run: (work) => work() };

/** A trusted report's failing tests by id and status, and every test it lists; undefined when it is not one that lists every failing test (cut, or head's very bytes, or not read). */
function failuresOf(views: ViewContext, index: number, report: CommandRunReport | undefined): { failed: Map<string, TestResultStatus>; ids: Set<string> } | undefined {
  const failedIds = trustedTestsOf(views, index, report, (status) => status === "failed" || status === "error");
  if (failedIds === undefined || report?.state !== "read" || report.truncated) return undefined;
  return { failed: new Map(report.tests.filter((test) => failedIds.has(test.id)).map((test) => [test.id, test.status])), ids: new Set(report.tests.map((test) => test.id)) };
}

/**
 * D5 (owner 2026-12-16): for each check whose C failed by the old suite's own tests while B's failure is one D5 can read (`needsHeadControl`), C's PLANNED command (the old suite, without the change's added test files) runs once more on
 * head (H'), so the old failures can be compared with the new code's: the same ones on both sides are the environment's. Only with the clean round's trusted reports; a check whose C ran its own command has H already (it passed,
 * so nothing failed there: never the same failures). A run that could not be made leaves the old refusal. Returns the checks whose failures were the same.
 */
async function addHeadControl(pending: readonly PendingCheck[], controls: ReadonlyMap<number, ControlRun>, context: { options: RunTestProofOptions; commands: readonly ProjectCommand[]; reports: ReadonlyMap<number, ReportFile>; deadline: number; now: () => number; views: ViewContext; reportsTrusted: boolean }): Promise<Set<string>> {
  const same = new Set<string>();
  const wanted = pending.filter((one) => context.reportsTrusted && controls.get(one.index)?.command !== undefined && needsHeadControl(one.facts));
  if (wanted.length === 0 || context.options.signal.aborted) return same;
  const shown = context.commands.map((command, index) => controls.get(index)?.command ?? command);
  const run = await runOnOriginal({ options: context.options, commands: shown, reports: context.reports, indexes: wanted.map((one) => one.index), originalCode: CANDIDATE_AS_IS, budgetMs: Math.max(0, context.deadline - context.now()) }).catch(unlessUnsafe);
  if (run === undefined) return same;
  for (const [position, one] of wanted.entries()) {
    const entry = run.entries[position];
    const control = failuresOf(context.views, one.index, controls.get(one.index)?.report);
    const head = entry === undefined || entry.after !== "failed" ? undefined : failuresOf(context.views, one.index, run.structured.get(one.index));
    if (control === undefined || head === undefined) continue;
    one.facts.oldSuite = { controlFailed: control.failed, headFailed: head.failed, controlIds: control.ids };
    if (control.failed.size > 0 && control.failed.size === head.failed.size && [...control.failed].every(([id, status]) => head.failed.get(id) === status)) same.add(one.base.checkId);
  }
  return same;
}

/** Batch P, P1: each C run read per test beside head's report (`old-code-control.ts` `controlRunOf`). */
async function controlRunsOf(pending: readonly PendingCheck[], controls: ReadonlyMap<number, ControlRun>, context: { views: ViewContext; perRepository: ReadonlyArray<{ repository: TestProofRepository; changed: ChangedTests }>; testFilesOnlyAdded: boolean; reportsTrusted: boolean; sameOnHead: ReadonlySet<string> }): Promise<TestProofControlRun[]> {
  if (controls.size === 0) return [];
  const touchedTests = context.perRepository.flatMap(({ repository, changed }) => changed.paths.map((path) => workspacePath(context.views.options.rootPath, repository.directory, path)));
  const harnessTouched = context.perRepository.some(({ changed }) => changed.harness.length > 0);
  const { rootPath, plannedTests } = context.views.options;
  const testFiles = await headTestFilesOf(rootPath, context.perRepository.map(({ repository }) => repository));
  const headTestFiles = context.testFilesOnlyAdded ? [] : testFiles.flat().map((file) => file.shown);
  // Only a trusted report gives kept tests, so nothing is read for a list that stays empty.
  const order = context.reportsTrusted
    ? keptTestOrder(await keptTestFactsOf(context.perRepository.map(({ repository, changed }, at) => ({ ...repository, sources: changed.sources, testFiles: testFiles[at] ?? [] }))), plannedTests) : undefined;
  return pending.flatMap((one) => {
    const run = controls.get(one.index);
    if (run === undefined) return [];
    const report = run.report;
    const read = controlRunOf({
      checkId: one.base.checkId, planned: run.planned, after: run.entry.after, exitCode: run.entry.exitCode, trusted: context.reportsTrusted,
      control: report === undefined ? undefined : report.state === "read" ? report : "none", head: context.views.headReports.get(one.base.checkId),
      touchedTests, testFilesOnlyAdded: context.testFilesOnlyAdded, headTestFiles, harnessTouched, order, idOut: (id) => (isValidTestId(id) ? redactedTestId(id) : undefined),
    });
    return [context.sameOnHead.has(one.base.checkId) ? { ...read, unrelatedFailuresSameOnHead: true as const } : read];
  });
}

/** A repository path as a path relative to the workspace root (the repository's own path when it is the root, or outside it). */
function workspacePath(rootPath: string, directory: string, path: string): string {
  const relativePath = relative(rootPath, resolve(directory, path)).split(sep).join("/");
  return relativePath === "" || relativePath.startsWith("../") ? path : relativePath;
}

/** Head's test files, per repository (one Git cannot list has none: its tests are then never kept when an old test file was edited). `shown`: the path as the reports name it. */
async function headTestFilesOf(rootPath: string, repositories: readonly TestProofRepository[]): Promise<Array<Array<{ path: string; shown: string }>>> {
  return await Promise.all(repositories.map(async (repository) => {
    const listed = await git(repository.directory, ["ls-tree", "-r", "-z", "--name-only", repository.candidateTreeSha], {}, false).catch(() => "");
    return listed.split("\0").filter((path) => path !== "" && (isTestPath(path) || isTestSupportPath(path))).map((path) => ({ path, shown: workspacePath(rootPath, repository.directory, path) }));
  }));
}

/** The items: per check always, per test where the rule reads the check per test. A stopped run reads "stopped" everywhere. */
function readingsOf(runIndexes: readonly number[], pending: readonly PendingCheck[], settled: ReadonlyMap<string, TestProofItem>, stopped: boolean): { perCheck: TestProofItem[]; perTest: Map<string, TestProofItem[]> } {
  const STOPPED = { verdict: "not_checked" as const, reason: "stopped" as const };
  const byCheck = new Map(pending.map((one) => [one.base.checkId, one] as const));
  const perTest = new Map<string, TestProofItem[]>();
  const perCheck = runIndexes.map((index): TestProofItem => {
    const checkId = `readiness:${index}`;
    const one = byCheck.get(checkId);
    if (one === undefined) return settled.get(checkId)!;
    if (!stopped && perTestMode(one.facts)) perTest.set(checkId, one.facts.newTests!.map((id) => ({ ...one.base, granularity: "test" as const, test: isValidTestId(id) ? redactedTestId(id) : displayLine(id), ...decideTest(one.facts, id) })));
    return { ...one.base, granularity: "check", ...(stopped ? STOPPED : decideCheck(one.facts)) };
  });
  return { perCheck, perTest };
}


/** The runners' own structured reports of one check: the candidate's (the clean round's `head` row) and the run on the original code's. */
interface StructuredSides { head: Extract<CommandRunReport, { state: "read" }> | undefined; side: CommandRunReport | undefined }

const STRUCTURED_STATUS: Record<TestResultStatus, ReportedTest["status"]> = { passed: "passed", failed: "failed", skipped: "skipped", error: "errored" };

/** The changed test path an id with no `::` names (a file that could not load is listed by its path, or by its dotted module name), by the same reading as `idInChanged`; undefined when it names none. */
function changedPathOfId(id: string, paths: readonly string[]): string | undefined {
  const file = /^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/u.test(id) ? id.replaceAll(".", "/") : id;
  return paths.find((path) => [path, path.replace(/\.[^./]+$/u, "")].some((candidate) => candidate === file || candidate.endsWith(`/${file}`) || file.endsWith(`/${candidate}`)));
}

/**
 * D10: the changed test path an entry's NAME is, as a path (as given, absolute, or relative to the check's folder), by no dotted-module reading. node:test's JUnit names no file (every class is `test`), so a test file that did not load
 * is listed as `test::<its path>`: the file's own entry. A test's own name is never read as a dotted module, so `test::adds.two` names no file.
 */
const changedPathNamed = (name: string, paths: readonly string[]): string | undefined => paths.find((path) => name === path || name.endsWith(`/${path}`) || path.endsWith(`/${name}`));

/**
 * The no-file class and name of an id (`class::name`) whose class is no file at all (node:test's `test`: no path separator, no dot) and whose name IS a changed test path (`changedPathNamed`): node:test's entry for a changed test file
 * that did not load. Undefined for any other id: a class that is a file or a dotted module (vitest, jest, pytest) is that test's real file, so an untouched file's test that is only NAMED like a changed path stays an untouched test.
 */
function ownFileEntryOf(id: string, paths: readonly string[]): { file: string; path: string } | undefined {
  const at = id.indexOf("::");
  if (at <= 0) return undefined;
  const file = id.slice(0, at);
  if (/[./\\]/u.test(file) || changedPathOfId(file, paths) !== undefined) return undefined;
  const path = changedPathNamed(id.slice(at + 2), paths);
  return path === undefined ? undefined : { file, path };
}

/**
 * A runner's structured report as the parsed report the weakening reading takes. The ids are already final (`file::name`); a test with no `::` has no file, except an id that names one of the change's test files (a file that did not
 * load): that is the file's own entry, so it is not taken for an untouched test that errored. D10: the same for an id whose name is a changed test path under a class that is no file (node:test's `test::test/x.test.mjs`).
 */
export function parsedOfStructured(report: Extract<CommandRunReport, { state: "read" }>, changedPaths: readonly string[] = []): ParsedTestReport {
  const tests = report.tests.map((test): ReportedTest => {
    const at = test.id.indexOf("::");
    if (at > 0) return { file: ownFileEntryOf(test.id, changedPaths)?.path ?? test.id.slice(0, at), name: test.id.slice(at + 2), status: STRUCTURED_STATUS[test.status] };
    const own = changedPathOfId(test.id, changedPaths);
    return { ...(own === undefined ? {} : { file: own }), name: test.id, status: STRUCTURED_STATUS[test.status] };
  });
  const { passed, failed, skipped, error } = report.totals;
  return { format: "junit", total: passed + failed + skipped + error, passed, failed, skipped, errored: error, tests };
}

/**
 * Both sides' structured reports as parsed reports, or undefined when either is missing, was cut (a cut report would name a test missing that it only did not list), or the original code's run holds the very bytes of the candidate's
 * (the runner wrote nothing of its own there).
 */
function structuredPair(sides: StructuredSides, changedPaths: readonly string[]): { before: ParsedTestReport; after: ParsedTestReport } | undefined {
  const { head, side } = sides;
  if (head === undefined || side === undefined || side.state !== "read" || head.truncated || side.truncated || side.digest === head.digest) return undefined;
  return { before: parsedOfStructured(side, changedPaths), after: withUnloadedFileTests(parsedOfStructured(head, changedPaths), side, changedPaths) };
}

/**
 * D10 (node:test): head's tests of the ONE changed test file that did not load on the original code. Its JUnit names no file, so that file's new tests read on head as untouched tests the original run never had (the original run then
 * "looks cut short"). A head test under the same no-file class as the file's own load-failure entry (`ownFileEntryOf`) whose id the original run never listed is that file's, and is given it. A test the original run listed (an
 * existing test, kept, skipped or gone) is never moved, so a real missing or skipped existing test is still counted. Two or more such files (or classes) leave head as it is: which file a test belongs to is then unknown.
 */
function withUnloadedFileTests(after: ParsedTestReport, side: Extract<CommandRunReport, { state: "read" }>, changedPaths: readonly string[]): ParsedTestReport {
  const unloaded = side.tests.filter((test) => test.status === "failed" || test.status === "error").flatMap((test) => ownFileEntryOf(test.id, changedPaths) ?? []);
  const only = unloaded[0];
  if (only === undefined || unloaded.some((entry) => entry.file !== only.file || entry.path !== only.path)) return after;
  const listed = new Set(side.tests.map((test) => test.id));
  return { ...after, tests: after.tests.map((test) => (test.file === only.file && !listed.has(testIdOf(test)) ? { ...test, file: only.path } : test)) };
}

/** The two parsed reports of the report file a check's own command names: the original code's and the candidate's; undefined when there is no such file on both sides (or the original run wrote the candidate's very bytes). */
async function fileReportPair(report: ReportFile | undefined, old: ReadResult | undefined, context: TestIdContext): Promise<{ before: ParsedTestReport; after: ParsedTestReport } | undefined> {
  if (report === undefined || report.spec.source !== "file" || (report.spec.kind !== "json" && report.spec.kind !== "junit") || report.before.state !== "ok" || old?.state !== "ok" || old.bytes.equals(report.before.bytes)) return undefined;
  const was = parseTestReport(old.bytes.toString("utf8"), report.spec.kind);
  const now = parseTestReport(report.before.bytes.toString("utf8"), report.spec.kind);
  return was === undefined || now === undefined ? undefined : { before: await withTestIds(was, context), after: await withTestIds(now, context) };
}

/**
 * TE-B3: one check's skips among untouched tests (the original code's run, this code's run) and the tests that ran on the original code and are not in this code's report; or why they could not be compared. Only from two
 * real reports: the run on the original code must have ended (a timed-out run leaves a partial report, which would name every test it did not reach), written a report of its own (not the very bytes the candidate's run
 * wrote), and not look cut short (`originalRunLooksCut`: collection errors, a stop-at-first-failure option, far fewer untouched tests), because then a skip count or a missing test would only be the cut. Tests of the
 * change's own test files are not compared: the original run shows them as the change wrote them, and in the usual test-first case the new test fails to load there.
 */
async function weakeningOf(checkId: string, oldEntry: CheckEntry, report: ReportFile | undefined, old: ReadResult | undefined, changedPaths: readonly string[], context: TestIdContext, args: readonly string[], structured?: StructuredSides): Promise<TestProofWeakening | { reason: TestProofNotComparedReason }> {
  // Two sources of the two reports, the report file the check's own command names first (a build tool's folder can keep the candidate's files of classes the old run did not reach, and an output is a cut tail, so only a file is compared),
  // else the runners' own structured reports of the clean round (P2) or the coding run's sandbox (`workspace-reports.ts`): the candidate's (`headReports`) and the run on the original code's. Both sides come from the same source.
  const pair = (await fileReportPair(report, old, context)) ?? (structured === undefined ? undefined : structuredPair(structured, changedPaths));
  if (pair === undefined) return { reason: "no_report" };
  if (oldEntry.after !== "passed" && oldEntry.after !== "failed") return { reason: "original_run_incomplete" };
  const { before, after } = pair;
  if (originalRunLooksCut(before, after, changedPaths, args)) return { reason: "original_run_truncated" };
  const rise = skipRise(before, after, changedPaths);
  const absent = absentOnNew(before, after, changedPaths);
  if (rise === undefined || absent === undefined) return { reason: "no_report" };
  return { checkId, skippedBefore: rise.before, skippedAfter: rise.after, absentOnNew: absent.ids, absentOnNewCount: absent.count };
}

/** Attach only the candidate's project-check facts; absent input preserves the legacy bytes exactly. */
export function withScriptedReplyFacts(proof: TestProof, source: CheckPlan["source"], facts: ScriptedReplyFacts | undefined): TestProof {
  if (source !== "project" || proof.status !== "checked" || facts === undefined) return proof;
  const parsed = TestProofWriteSchema.shape.scriptedReplies.safeParse(facts);
  const ids = new Set(proof.items.map((item) => item.checkId));
  // 1 means "at least one, unknown", not a measured count. An unreadable part never becomes an absent marker.
  const scriptedReplies = facts === "unknown" || !parsed.success
    ? [...ids].map((checkId) => ({ checkId, taskMade: 1, counted: 0 }))
    : (parsed.data ?? []).filter((entry) => ids.has(entry.checkId));
  if (scriptedReplies.length === 0) return proof;
  const written = { ...proof, scriptedReplies };
  if (!TestProofWriteSchema.safeParse(written).success) throw new Error("unsupported scripted reply facts");
  return written;
}

/**
 * #2208, E2E 1215c: why the build's comparison was not made on a clean copy of the code (the note the timeline and the proof pack's `round.cleanRerunNote` already carry), kept in the proof so the pull request and the task page say it
 * beside the test proof. Redacted again and bounded here; an empty or absent note leaves the proof's bytes as they were.
 */
export function withCleanRerunNote(proof: TestProof, note: string | undefined): TestProof {
  const said = note === undefined ? "" : redactText(note).replace(/\s+/gu, " ").trim().slice(0, TEST_PROOF_CLEAN_NOTE_MAX).trim();
  return said === "" ? proof : { ...proof, cleanRerunNote: said };
}

/**
 * General fakes (DEC 234): the checks a Rovara-made fake answered, so the broker never counts them as change proof. Absent facts preserve the legacy bytes exactly. `unknown` (a call no check could be blamed for)
 * marks every check the proof lists as fake-answered too. Facts that cannot be written throw, so the proof is not saved at all rather than saved without them.
 */
export function withGeneralFakeFacts(proof: TestProof, facts: GeneralFakeFacts | undefined): TestProof {
  if (facts === undefined) return proof;
  const served = new Map(facts.checks.map((entry) => [entry.checkId, entry.served]));
  const ids = new Set(served.keys());
  if (facts.unknown) for (const item of proof.items) ids.add(item.checkId);
  if (ids.size === 0) return proof;
  const written = { ...proof, madeByRovara: [...ids].map((checkId) => ({ checkId, served: Math.max(1, served.get(checkId) ?? 1) })) };
  if (!TestProofWriteSchema.safeParse(written).success) throw new Error("unsupported general fake facts");
  return written;
}

/**
 * test-proof.json as the worker saves it: always under PROOF_MAX_BYTES, so the broker's loader (256 KiB) reads all of it. Labels and test names are cut
 * (nothing else is lost) when the full text is too long, and items are dropped from the end only as a last resort.
 */
/** The proof without its raw original-code runs (`originalRuns`). */
const withoutOriginalRuns = (proof: TestProof): TestProof => Object.fromEntries(Object.entries(proof).filter(([key]) => key !== "originalRuns")) as TestProof;

export function serializeTestProof(proof: TestProof): string {
  let current = proof;
  const fits = () => Buffer.byteLength(JSON.stringify(current)) <= PROOF_MAX_BYTES;
  if (fits()) return JSON.stringify(current);
  // The raw runs on the original code go first (corpus material, never a verdict).
  current = withoutOriginalRuns(current);
  if (fits()) return JSON.stringify(current);
  // Batch P, P1: then the control runs' id lists (the counts stay; a keep reading that misses its test in a shorter list is only not proven).
  if (current.controlRuns !== undefined) current = { ...current, controlRuns: current.controlRuns.map((run) => ({ ...run, keptPassed: run.keptPassed.slice(0, 10), controlFailed: run.controlFailed.slice(0, 10) })) };
  if (fits()) return JSON.stringify(current);
  // The weakening names go next (the counts stay), then the labels and test names.
  if (proof.weakening !== undefined) current = { ...current, weakening: proof.weakening.map((item) => ({ ...item, absentOnNew: item.absentOnNew.slice(0, 10).map((id) => id.slice(0, 120)) })) };
  if (fits()) return JSON.stringify(current);
  current = { ...current, items: proof.items.map((item) => ({ ...item, label: item.label.slice(0, 120) || "check", ...(item.test === undefined ? {} : { test: item.test.slice(0, 80) }) })) };
  while (!fits() && current.items.length > 0) {
    const items = current.items.slice(0, Math.floor(current.items.length / 2));
    const ids = new Set(items.map((item) => item.checkId));
    current = { ...current, items, ...(current.scriptedReplies === undefined ? {} : { scriptedReplies: current.scriptedReplies.filter((entry) => ids.has(entry.checkId)) }) };
  }
  return JSON.stringify(current);
}

/** Whether a check looks like a test runner: a known runner command, an npm-style `test:*` script, or output that names one of the changed test files. */
function looksLikeTestCheck(command: ProjectCommand, entry: CheckEntry, changedTestPaths: readonly string[]): boolean {
  // A shell line (`FOO=1 pytest`, stored as `bash -c`) is read as the line it runs.
  const line = shellLineOf(command);
  const words = line === undefined ? [command.executable, ...command.args] : line.split(/\s+/u);
  // Proven-rate fix N3b: a Gradle task or Maven goal that is not a build step (`gradle check-names` running `NamesTest.main`) is compared too. This runs only in a change that edits a test file (both callers return before it
  // otherwise), and only a check the approved plan links to a requirement is credited (`backedChecksOf` reads the plan's `proves`), so an unlinked task measured here credits no requirement; a linked one is credited only by a failure on the original code, the control run and the review.
  if (isTestRunnerCommand(words, { testScripts: true, planLinked: true })) return true;
  // An interpreter run on a changed test file (`python3 tests/test_mathx.py -v`, `node test/index.test.js`, `python3 -m coverage run -m tests.test_mathx`) is a test run (beta 1212: such a check was never compared with the original code, so its requirements could not be proven).
  if (INTERPRETERS.test(command.executable) && command.args.some((arg) => !arg.startsWith("-") && namesChangedTest(arg, changedTestPaths))) return true;
  // The full relative path: a bare file name in a linter's output proves nothing.
  return changedTestPaths.some((path) => entry.output.includes(path));
}

/** Whether an argument is a changed test file's path (whole or its tail) or the dotted module name of one or of a class or test in it (`tests.test_durations`, `tests.test_rr.RRCacheTest.test_clear`). */
function namesChangedTest(arg: string, changedTestPaths: readonly string[]): boolean {
  const modules = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/u.test(arg) ? arg.split(".").map((_, count, parts) => `${parts.slice(0, count + 1).join("/")}.py`).slice(1) : [];
  return changedTestPaths.some((path) => path === arg || path.endsWith(`/${arg}`) || arg.endsWith(`/${path}`) || modules.some((module) => path === module || path.endsWith(`/${module}`)));
}
const INTERPRETERS = /^(?:python[\d.]*|node|deno|bun|ruby|perl|php)$/u;

function labelOf(entry: CheckEntry | undefined, command: ProjectCommand): string {
  const text = entry?.label ?? [command.executable, ...command.args].join(" ");
  return redactText(text).slice(0, 300) || "check";
}

/** One check's verdict from its run on the original code. */
function classifyEntry(entry: CheckEntry, stopped: boolean, added: AddedCode | undefined, queried?: readonly string[], changedSources?: readonly string[]): { verdict: TestProofVerdict; reason: TestProofReason } {
  if (stopped) return { verdict: "not_checked", reason: "stopped" };
  if (entry.after === "passed") return { verdict: "does_not_prove", reason: "passed_on_old" };
  if (entry.after === "timed_out") return { verdict: "not_checked", reason: "timed_out" };
  if (entry.after === "not_run" || entry.after === "unknown") {
    return { verdict: "not_checked", reason: /time budget/.test(entry.output) ? "budget" : "infrastructure" };
  }
  // A failure with no exit code is a command that never ran to an end (it could not be started): nothing is known about the code.
  if (entry.exitCode === undefined || entry.exitCode === null) return { verdict: "not_checked", reason: "infrastructure" };
  return failureVerdict(entry.output, added, queried, changedSources);
}

/** For each entry, the words its failure looks up when it is only a changed test finding nothing (`queriedByNewTest`); the tests' texts are read only when some failure reads a property of a missing value. */
async function queriedWordsOf(entries: readonly CheckEntry[], perRepository: ReadonlyArray<{ repository: TestProofRepository; changed: ChangedTests }>): Promise<Array<string[] | undefined>> {
  const failed = (entry: CheckEntry) => entry.after === "failed" && /Cannot read propert/u.test(entry.output);
  const tests = entries.some(failed) ? await candidateTests(perRepository) : new Map<string, string>();
  return entries.map((entry) => (failed(entry) ? queriedByNewTest(entry.output, tests) : undefined));
}

/** The candidate's text of every changed test file (a file Git cannot show is left out). */
async function candidateTests(perRepository: ReadonlyArray<{ repository: TestProofRepository; changed: ChangedTests }>): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const { repository, changed } of perRepository) {
    for (const path of changed.present) {
      try {
        texts.set(path, await git(repository.directory, ["show", `${repository.candidateTreeSha}:${path}`], {}, false));
      } catch { /* A file that cannot be read adds no words, so such a failure stays unrecognized. */ }
    }
  }
  return texts;
}

/** What the change adds to the code of every repository, together; undefined when any repository's cannot be read (then no failure is taken for missing new code). */
async function addedCodeOfRepositories(repositories: readonly TestProofRepository[]): Promise<AddedCode | undefined> {
  const parts = await Promise.all(repositories.map((repository) => addedCodeIn(repository)));
  if (parts.some((part) => part === undefined)) return undefined;
  return { words: new Set(parts.flatMap((part) => [...part!.words])), files: new Set(parts.flatMap((part) => [...part!.files])) };
}

export const LOAD_FAILURE = [
  /Cannot find (?:module|package)\b/i, /Failed to (?:resolve|load) (?:import|url|module|entry)/i, /does not provide an export named/i,
  /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/, /ModuleNotFoundError|ImportError/, /\bSyntaxError\b/, /error TS\d{3,5}:/, /Test suite failed to run/i,
  /ERROR collecting|errors? during collection/i, /is not exported by|has no exported member|Module '[^']*' has no exported/i,
  /\bis not a (?:function|constructor)\b/, /ReferenceError: [^\n]{0,200} is not defined/,
  /cannot find symbol|cannot find name|undefined reference to|no required module provides package|error\[E\d{4}\]|could not compile|compilation (?:failed|error)|build failed|\[build failed\]/i,
  /\n# [\w./-]+\n[^\n]*\.go:\d+:\d+:/, /undefined: \w+/, /no such file or directory/i,
];
// Output and report messages come from the customer's tests (a report may be 8 MiB), so each pattern here is linear in the text. `^\s*assert` with the `m` flag rescanned a run of blank lines from
// every line of it; after a line start only blanks that are not line breaks are taken, which finds the same text (a match that ran over blank lines matches from the last of them).
const ASSERT_THEN_WHERE = /^[^\S\n\r\u2028\u2029]*assert\b.+\n.*(?:where|AssertionError)/m;
// `\bFAILED [^\n]*::[^\n]* - (?:assert|AssertionError)` rescanned a line from every `FAILED ` and every `::` on it. A line matches exactly when it does from its first `FAILED ` and the first
// `::` after that, so only those are tried: each lookahead takes the shortest run and cannot give it back.
const PYTEST_FAILED_ASSERT = /(?<![^\n])(?=([^\n]*?\bFAILED ))\1(?=([^\n]*?::))\2[^\n]* - (?:assert|AssertionError)/i;
export const ASSERTION_FAILURE = [
  /AssertionError/, /\bexpected\b[\s\S]{0,160}?\b(?:to be|to equal|to deeply equal|to strictly equal|to match|to contain|to have|to throw|to include|received|but got|but was|actual)\b/i,
  /^E\s+assert\b/m, ASSERT_THEN_WHERE, /--- FAIL: /, /\bExpected:?[\s\S]{0,200}\b(?:Actual|Received|Got):?/i, PYTEST_FAILED_ASSERT, /Assertion (?:failed|error)/i, /TestingLibraryElementError/,
];

/**
 * The verdict for a failure on the original code, from the check's output (and, when known, what the change added to the code). See the heuristic at the top of this file.
 * N5: last before "unclear", an exception the test raised inside one of the change's non-test files (`changedSources`), read at its innermost frame (`exceptionFromChangedCode`), is `failed_on_old`. It is a TEXT reading: the rule
 * (`fails-without-change.ts`) credits it only when the control run passed, and never when that run could not be made.
 */
export function failureVerdict(output: string, added?: AddedCode, queried?: readonly string[], changedSources?: readonly string[]): { verdict: TestProofVerdict; reason: TestProofReason } {
  if (added !== undefined && namesOnlyNewCode(output, added)) return { verdict: "proves_change", reason: "new_code_missing_on_old" };
  // `queried` is set only for a failure that is nothing but a changed test's lookup finding nothing (`queriedByNewTest`); it proves the change when that lookup uses a word the change added and the original code did not have.
  if (added !== undefined && queried?.some((word) => added.words.has(word)) === true) return { verdict: "proves_change", reason: "new_code_missing_on_old" };
  if (LOAD_FAILURE.some((pattern) => pattern.test(output))) return { verdict: "could_not_run_on_old", reason: "load_failure_on_old" };
  if (ASSERTION_FAILURE.some((pattern) => pattern.test(output))) return { verdict: "proves_change", reason: "assertion_failed_on_old" };
  if (changedSources !== undefined && exceptionFromChangedCode(output, changedSources)) return { verdict: "proves_change", reason: "failed_on_old" };
  return { verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" };
}

// ---- Per-test verdicts, only from a report the check's own command already writes ----

interface ReportSpec { kind: "json" | "junit"; argument: string }
/** The report TESTPROOF reads per test: a file the command names (`reportSpecOf`), or another source it already produces (`extraReportSourceOf`). */
type ProofReport = { kind: "json" | "junit"; source: "file"; argument: string } | ProofReportSource;
const proofReportOf = (command: ProjectCommand): ProofReport | undefined => {
  const spec = reportSpecOf(command);
  return spec === undefined ? extraReportSourceOf(command) : { ...spec, source: "file" };
};

/** A report path and format the command's arguments name (vitest and jest --outputFile, pytest --junitxml). The command is never altered. */
export function reportSpecOf(command: ProjectCommand): ReportSpec | undefined {
  const args = command.args;
  let path: string | undefined;
  let kind: ReportSpec["kind"] | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const inline = /^--(outputFile|junitxml)(?:\.(json|junit))?(?:=(.*))?$/.exec(arg);
    if (inline !== null) {
      const value = inline[3] ?? args[index + 1];
      if (value !== undefined && value !== "" && !value.startsWith("-") && path === undefined) {
        path = value;
        kind = inline[1] === "junitxml" ? "junit" : inline[2] === "json" ? "json" : inline[2] === "junit" ? "junit" : undefined;
      }
    }
    const reporter = /^--reporter(?:=(.*))?$/.exec(arg);
    if (reporter !== null && kind === undefined) {
      const name = reporter[1] ?? args[index + 1];
      if (name === "junit" || name === "json") kind = name;
    }
    if (arg === "--json" && kind === undefined) kind = "json";
  }
  if (path === undefined) return undefined;
  kind ??= path.endsWith(".xml") ? "junit" : path.endsWith(".json") ? "json" : undefined;
  return kind === undefined ? undefined : { kind, argument: path };
}

type ReadResult = { state: "ok"; bytes: Buffer } | { state: "missing" } | { state: "unreadable" };
interface ReportFile { spec: ProofReport; path: string; before: ReadResult }

/** The candidate's report of one check: its own output (`go test -json`, libtest JSON), or the file or folder it writes; undefined when there is none to read. */
async function candidateReportOf(command: ProjectCommand, entry: CheckEntry | undefined, root: string): Promise<ReportFile | undefined> {
  const spec = proofReportOf(command);
  if (spec === undefined) return undefined;
  if (spec.source === "output") return entry === undefined || entry.output === "" ? undefined : { spec, path: "", before: { state: "ok", bytes: Buffer.from(entry.output) } };
  const path = await safeReportPath(root, command, spec);
  if (path === undefined) return undefined;
  const before = await readReport(spec, path, root);
  return before.state === "unreadable" ? undefined : { spec, path, before };
}

/** The original code's report of one check, read while the original code is shown: its run's output, or the file or folder again (at the clean round's root when the run happened there). */
async function oldReportOf(report: ReportFile, at: { command: ProjectCommand; entry: CheckEntry | undefined; root: string; moved: boolean }): Promise<ReadResult> {
  if (report.spec.source === "output") return at.entry === undefined || at.entry.output === "" ? { state: "missing" } : { state: "ok", bytes: Buffer.from(at.entry.output) };
  const path = at.moved ? await safeReportPath(at.root, at.command, report.spec) : report.path;
  return path === undefined ? { state: "missing" } : readReport(report.spec, path, at.root);
}

/** One side's report: a file's bytes, or a build tool's folder read into records (kept as JSON text, so both sides compare byte for byte). */
const readReport = (spec: ProofReport, path: string, root: string): Promise<ReadResult> => (spec.source === "folder" ? readFolderRecords(path, root) : readBytes(path));

/**
 * The report file's real path, only when it lies inside the workspace root and is not a symlink: AgentX never reads or writes through a link that could
 * lead outside. The file need not exist (its directory must).
 */
async function safeReportPath(root: string, command: ProjectCommand, spec: Pick<ProofReport, "argument"> & { source?: ProofReport["source"] }): Promise<string | undefined> {
  try {
    const realRoot = await realpath(root);
    const target = resolve(root, command.cwd, spec.argument);
    const path = join(await realpath(dirname(target)), basename(target));
    const fromRoot = relative(realRoot, path);
    if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || resolve(realRoot, fromRoot) !== path) return undefined;
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : null));
    if (existing === null || existing?.isSymbolicLink() === true || (existing !== undefined && !(spec.source === "folder" ? existing.isDirectory() : existing.isFile()))) return undefined;
    return path;
  } catch {
    return undefined;
  }
}

/** The file's bytes (within a size cap); `missing` only for a file that is not there. Any other fault is `unreadable`, and such a file is never touched. */
async function readBytes(path: string): Promise<ReadResult> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > REPORT_MAX_BYTES) return { state: "unreadable" };
    return { state: "ok", bytes: await readFile(path) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" };
  }
}

/**
 * Proof and evidence: the report file a check's own command already writes (see `reportSpecOf`), read as it stands now, within the size cap and only through a path inside the workspace that is not a link. Nothing is
 * written, moved or run; undefined when the command names no report, the path is unsafe, or the file is missing or unreadable.
 */
export async function readCheckReport(root: string, command: ProjectCommand): Promise<{ kind: "json" | "junit"; text: string } | undefined> {
  const spec = reportSpecOf(command);
  if (spec === undefined) return undefined;
  const path = await safeReportPath(root, command, spec);
  if (path === undefined) return undefined;
  const read = await readBytes(path);
  return read.state === "ok" ? { kind: spec.kind, text: read.bytes.toString("utf8") } : undefined;
}

/** Puts a report file back as the candidate's run left it: its bytes, or gone when it was not there. A link the run left in its place is replaced, never followed. */
async function restoreFile(report: ReportFile): Promise<void> {
  try {
    const now = await lstat(report.path).catch(() => undefined);
    if (report.before.state === "missing") {
      if (now !== undefined) await unlink(report.path);
      return;
    }
    if (report.before.state !== "ok") return;
    if (now?.isSymbolicLink() === true) await unlink(report.path);
    await writeFile(report.path, report.before.bytes);
  } catch { /* A report file that cannot be put back is only a stale report. */ }
}

/** The per-test reader of a report kind: this file's own JSON and JUnit readers, or the shared ones (test-proof-reports.ts). */
const parserOf = (kind: ProofReport["kind"]): ((text: string) => TestRecord[]) => (kind === "json" ? parseJsonReport : kind === "junit" ? parseJunitReport : (text) => recordsOfReport(kind, text));

/**
 * A record whose file is no changed path, tied to one when that is certain: a JUnit dotted class whose path a changed Java or Kotlin test file ends with, or (Go, libtest) the one changed test file that declares the test. The record then
 * names that file (and no classname, so its id is `file::name`); any other record is as it was.
 */
function placedInChanged(record: TestRecord, kind: ProofReport["kind"], changed: { paths: readonly string[]; sources: ReadonlyMap<string, string> }): TestRecord {
  if (record.file !== undefined && changed.paths.some((path) => sameFile(record.file!, path))) return record;
  const byClass = kind === "junit" || kind === "records" ? changed.paths.filter((path) => classFileMatches(record, path)) : [];
  // gotestsum's JUnit file names a Go package as the classname, as `go test -json` does: the same declaring-file rule places it.
  const file = byClass.length === 1 ? byClass[0] : kind === "libtest" ? declaringTestFile(record, kind, changed.sources) : declaringTestFile(record, "gotest", changed.sources);
  if (file === undefined) return record;
  const { classname: _classname, ...rest } = record;
  void _classname;
  return { ...rest, file, fileGiven: true };
}

/**
 * A test id redacted part by part (the file, then the name): redacting `file::name` whole read `auth_test.go::TestX` as an `auth:` credential and blanked every test of a file named for auth, so no plan link could name it. Each part is
 * still redacted in full; only the joint `::` is never read as a key-value separator.
 */
function redactedTestId(id: string): string {
  const at = id.indexOf("::");
  return at < 0 ? redactText(id) : `${redactText(id.slice(0, at))}::${redactText(id.slice(at + 2))}`;
}

/** A report's file (absolute, relative, or a dotted module path with no extension) against a changed path relative to the repository. */
function sameFile(file: string, path: string): boolean {
  const bare = path.replace(/\.[^./]+$/, "");
  return file === path || file.endsWith(`/${path}`) || file === bare || file.endsWith(`/${bare}`);
}

/** The one failure message of a JSON case; empty (not known whole) with none or with more than one. */
const onlyMessageOf = (messages: readonly string[] | undefined): string => (messages?.length === 1 ? messages[0]! : "");

/** vitest --reporter=json and jest --json: { testResults: [{ name, assertionResults: [{ fullName, status, failureMessages }] }] }. A test with more than one failure message keeps none (`wholeMessageOf`: it is not one whole failure). */
function parseJsonReport(text: string): TestRecord[] {
  try {
    const parsed = JSON.parse(text) as { testResults?: Array<{ name?: string; assertionResults?: Array<{ fullName?: string; title?: string; status?: string; failureMessages?: string[] }> }> };
    const records: TestRecord[] = [];
    for (const file of parsed.testResults ?? []) {
      for (const test of file.assertionResults ?? []) {
        const status = test.status === "passed" ? "passed" : test.status === "failed" ? "failed" : "skipped";
        records.push({ file: file.name, name: test.fullName ?? test.title ?? "", status, message: onlyMessageOf(test.failureMessages) });
      }
    }
    return records;
  } catch {
    return [];
  }
}

/** A testcase's own failure text: the text of its ONE <failure> or <error>. Empty (not known) with none, with more than one, or with markup inside. The case's console output is never part of it. */
function junitFailureText(body: string): string {
  const at = body.search(/<(?:failure|error)\b/u);
  const tag = at === -1 ? -1 : body.indexOf(">", at);
  if (tag === -1 || body[tag - 1] === "/") return "";
  const name = body.startsWith("<error", at) ? "error" : "failure";
  const end = body.indexOf(`</${name}>`, tag + 1);
  if (end === -1 || /<(?:failure|error)\b/u.test(body.slice(end))) return "";
  const text = body.slice(tag + 1, end);
  return text.includes("<") ? "" : unescapeXml(text);
}

/** JUnit XML: <testcase classname name file?> with a <failure>, <error> or <skipped> child when it did not pass. */
function parseJunitReport(text: string): TestRecord[] {
  const records: TestRecord[] = [];
  for (const testcase of junitTestcases(text)) {
    // A name starts where a run of name characters starts: from inside one, the old pattern rescanned the rest of the run from every character of it.
    const attributes = new Map([...testcase.attributes.matchAll(/(?<![\w:-])([\w:-]+)="([^"]*)"/g)].map((attribute) => [attribute[1]!, unescapeXml(attribute[2]!)] as const));
    const body = testcase.body ?? "";
    const status = /<(?:failure|error)\b/.test(body) ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed";
    const classname = attributes.get("classname");
    records.push({
      file: attributes.get("file") ?? (classname !== undefined && /[/\\]/.test(classname) ? classname : classname?.replaceAll(".", "/")),
      name: attributes.get("name") ?? "", status, message: junitFailureText(body),
      ...(classname === undefined || classname === "" ? {} : { classname }), ...(attributes.get("file") === undefined ? {} : { fileGiven: true }),
    });
  }
  return records;
}

/**
 * Each `<testcase …/>` and `<testcase …>…</testcase>` in order: what `/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g` matched, in linear time. That pattern scanned to the end of
 * the report from every opener with no `</testcase>` after it (quadratic: a report of `<testcase>` repeated took 50 ms at 64 KiB, and minutes at the 8 MiB a report may be). Here the
 * next `>` and the next `</testcase>` are each found once and reused while they are still ahead.
 */
function* junitTestcases(text: string): Generator<{ attributes: string; body: string | undefined }> {
  const OPEN = "<testcase";
  const CLOSE = "</testcase>";
  let at = 0;
  let gt = -1;
  let close = -1;
  let noClose = false;
  for (;;) {
    const open = text.indexOf(OPEN, at);
    if (open === -1) return;
    const after = open + OPEN.length;
    if (/\w/.test(text[after] ?? "")) { at = open + 1; continue; }
    if (gt < after) gt = text.indexOf(">", after);
    // No `>` after this opener: none after any later one.
    if (gt === -1) return;
    if (text[gt - 1] === "/") { yield { attributes: text.slice(after, gt - 1), body: undefined }; at = gt + 1; continue; }
    if (!noClose && close <= gt) { close = text.indexOf(CLOSE, gt + 1); noClose = close === -1; }
    if (noClose) { at = open + 1; continue; }
    yield { attributes: text.slice(after, gt), body: text.slice(gt + 1, close) };
    at = close + CLOSE.length;
  }
}

function unescapeXml(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}
