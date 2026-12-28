// Which of the change's test files ONE check ran (owner 2026-12-27, live task W5). The independent review of a check was shown every test file the change touched, so a check could be credited with the tests of another one: "Existing pricing
// tests pass" (two cases) passed its review on the new file only a doubted check runs. A check's review is now shown, and its rules read, the files that check ran:
//   1. its own test ids, from the report the worker read (`file::name`, or a class or a package: the plan links' own matcher, `testMatchesLink`);
//   2. with none that names a changed file, what its command names (`commandRuns`): a file, a folder, a class; a run of the whole suite ran every one of them, less a file only a DOUBTED check is known to run;
//      a test script that does not say which (`npm run test:unit`) and did not pass on the old code with the change's tests laid over it ran the change's one test file, when there is only one;
//   3. otherwise it is not known, and nothing is credited to it (fails closed).
// A file those tests import or read (a fixture, a table of cases) goes with them. Pure: the asker (`test-review-run.ts`), the table (`proof-table.ts`) and the reading of older answers all use this one place.
import { TestProofSchema, testMatchesLink, type PlanDocument, type TestReviewOutcome } from "@agentx/contracts";
import { isTestSuiteRun } from "../build-step/check-results.js";
import { referencedPathsOf } from "../build-step/test-review-context.js";
import { commandRuns, foldersOf, insideRepository, joinedPath, normalFolder, underFolder, type CommandRuns } from "./check-command.js";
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
  /** The checks that did not pass on the old code with the change's tests laid over it: they ran some of them. */
  ranChanged: ReadonlySet<string>;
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
    ranChanged: checksOf((all) => all.some((verdict) => verdict === "proves_change" || verdict === "could_not_run_on_old")),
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

/** What a check ran of these files, by its own report first, then by its command. */
function runOfCheck<File extends ChangedTest>(scope: CheckScope, checkId: string, all: readonly File[]): CommandRuns<File> {
  if (scope.notTests.has(checkId)) return { runs: "files", files: [] };
  const check = scope.checks.get(checkId);
  const files = inRepositoryOf(check?.command.cwd ?? "", all);
  const reported = new Set((scope.tests.get(checkId) ?? []).flatMap((test) => filesOfTest(test, check?.command.cwd ?? "", files)));
  if (reported.size > 0) return { runs: "files", files: files.filter((file) => reported.has(file)) };
  return check === undefined ? { runs: "unknown" } : commandRuns(check.command, isTestSuiteRun(check), files);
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

/** The changed test files a check ran, with those they read; undefined when it is not known. */
export function testFilesOfCheck<File extends ChangedTest>(scope: CheckScope, checkId: string, files: readonly File[]): File[] | undefined {
  const run = runOfCheck(scope, checkId, files);
  if (run.runs === "unknown") return undefined;
  if (run.runs === "files") return withFilesTheyRead(run.files, files);
  const cwd = scope.checks.get(checkId)!.command.cwd;
  if (run.runs === "script") { const there = inRepositoryOf(cwd, files); return new Set(there.map((file) => file.path)).size === 1 && scope.ranChanged.has(checkId) ? there : undefined; }
  const known = [...scope.checks.keys()].flatMap((id) => { const other = id === checkId ? undefined : runOfCheck(scope, id, files); return other?.runs === "files" ? [{ doubted: scope.doubted.has(id), files: other.files }] : []; });
  const named = (file: File, doubted: boolean) => known.some((other) => other.doubted === doubted && other.files.includes(file));
  const folder = /^repo\//u.test(normalFolder(cwd)) ? insideRepository(cwd) : "";
  return inRepositoryOf(cwd, files).filter((file) => underFolder(file.path, folder) && (named(file, false) || !named(file, true)));
}

/** A review's answer as it is kept: `scoped` when the reviewer was shown the files of the check alone. The mark is part of the kept answer, so an older broker that writes a new answer over it takes the mark away with the old one. */
export type KeptReviewOutcome = TestReviewOutcome & { scoped?: true };

/** The check a review's key is of (`testReviewKeyForRequirement`); undefined for any other key, and for a kind review's (it reads the requirement's words, not a check's tests). */
function checkIdOfKey(key: string): string | undefined {
  const at = key.lastIndexOf("#claim:");
  const checkId = at > 0 && key.startsWith("check:") ? key.slice("check:".length, at) : undefined;
  return checkId === KIND_REVIEW_CHECK_ID ? undefined : checkId;
}

/**
 * The kept answers that count, without their mark. An answer given before reviews were scoped was shown every changed test file: it counts only for a check that ran every one of them, and otherwise reads as not asked (an open task asks again, an
 * ended one reads "couldn't check"). A review that did not run says nothing of any file, so it is kept.
 */
export function answersThatCount(reviews: Readonly<Record<string, KeptReviewOutcome | undefined>>, scope: CheckScope, files: readonly ChangedTest[]): Record<string, TestReviewOutcome> {
  const ranAll = new Map<string, boolean>();
  const ran = (checkId: string): boolean => {
    const known = ranAll.get(checkId) ?? (testFilesOfCheck(scope, checkId, files)?.length ?? -1) === files.length;
    ranAll.set(checkId, known);
    return known;
  };
  return Object.fromEntries(Object.entries(reviews).flatMap(([key, outcome]): [string, TestReviewOutcome][] => {
    if (outcome === undefined) return [];
    if (!outcome.ran) return [[key, outcome]];
    const checkId = checkIdOfKey(key);
    return checkId === undefined || outcome.scoped === true || files.length === 0 || ran(checkId) ? [[key, { ran: true, verdict: outcome.verdict }]] : [];
  }));
}
