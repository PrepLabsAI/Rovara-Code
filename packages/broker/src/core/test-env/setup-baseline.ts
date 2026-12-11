// ONE-PLAN 1210 M6a: Get ready stores the project's test baseline, so "already failing before this change" has something to read on a project whose nightly is off (it is off for every new project).
//
// ===== THE TRUST BOUNDARY (read this before changing anything here) =====
// A baseline decides what counts as passing: a test in it is excused when a task fails it. So there are exactly TWO places in the whole broker that may make one, and no third:
//   1. `recordNightlyResult` (nightly.ts), for the nightly run of an approved environment (slot lock, environment revision and branch);
//   2. `recordSetupBaseline` (this file), for Rovara's OWN Get ready run on the project's default branch.
// Both make the per-commit row through `mintTrustedBaselineRun` and `recordBaselineRow` (baseline-cache.ts), which no task, no CHECKS callback, no evidence keeper and no worker file can reach. A source test lists the
// callers of `mintTrustedBaselineRun` and fails when a third appears. The only caller of THIS function is `recordRepoResult`'s `baseline` hook (core/environment/session.ts), which runs for the `repo_result` of a Get ready
// run; the callback route that carries it is granted only to a SETUP_AGENT operation (core/environment/callback.ts). A task's own run, a CHECKS run and a nightly cannot reach it.
//
// Why a second entry point and not the nightly's: `recordNightlyResult` is tied to an APPROVED test environment and to a scheduler's slot lock, and a new project has neither (nightly off, nothing approved yet). The
// Get ready run is Rovara's own, pinned by the broker, and it is where the tests are first run on a clean copy. So this function asks the SAME four questions, in the Get ready run's own terms, and refuses on the first no:
//   slot lock             -> the run lock: the report is for the project's CURRENT Get ready run (the project's run pointer names this task), the task is a setup run of this company and project, and the broker's own pin of the
//                            repository at that commit exists (the worker cannot name a commit the broker did not pin);
//   environment revision  -> TWO different numbers, never mixed. The project's own revision (its catalog's `latestRevision`, a count of project versions) is read here from the broker's own record and only checks that the
//                            repository is still in the project; the stored SETUP baseline carries it as information (nothing reads it back). The per-commit row is keyed by the APPROVED TEST-ENVIRONMENT revision (the number the
//                            nightly's rows and `baselineFor` use, so a row of another environment revision never answers for this one); a project with no approved environment gets NO per-commit row, only the setup baseline;
//   branch                -> the branch is the project's default branch from the broker's own record. The run is pinned at that branch's head by the broker, never by the worker. A caller that names any other branch is refused;
//   arithmetic            -> the numbers are re-parsed here (`SetupTestSummarySchema` and `NightlyBaselineSchema`): total is passed, failed and skipped; every failing test is listed or counted; the failing set is whole.
// And two more that only a Get ready run needs: the repository's row must be a CLEAN verified run (`ok` and `verified`: the install proved on a new copy at the pinned commit, no tracked file changed), and a project of
// more than one code repository stores none (a baseline is one commit and the failing ids carry no repository; mixing two repositories' ids would excuse a test of one with a failure of the other).
//
// What is stored, and where. The per-commit row (writer `readiness`) through the trusted path when the baseline cache is on (the same switch the nightly's row follows), and the project's SETUP baseline: one item,
// `TESTENV#BASELINE#SETUP#LATEST`. It is a separate item from the nightly's `LATEST` on purpose: the nightly reads its own `LATEST` to decide whether a night is due (the head moved), to keep its coverage map and to
// classify its health, and a Get ready run must not change any of that. `usableNightlyBaseline` (nightly-usable.ts) reads both and takes the NEWER usable one, with the same rules for age (7 days), branch and wholeness.
// A Get ready run has no rerun, so its baseline has no flaky set and a test that failed once is listed as failing.
import { NightlyBaselineSchema, SetupTestSummarySchema, agentXError, codeRepositoriesOf, orgProjectCatalogKey, projectPk, type DocumentKey, type NightlyBaseline, type OrgId, type SetupTestSummary } from "@agentx/contracts";
import { taskKey } from "../task-flow/keys.js";
import { setupAgentKey } from "../environment/keys.js";
import type { ProjectSource } from "../task-flow/deps.js";
import { mintTrustedBaselineRun, recordBaselineRow } from "./baseline-cache.js";
import { documentOf, type TestEnvDeps } from "./deps.js";
import { baselineCacheEnabled } from "./switch.js";
import { failingSetIsWhole } from "./nightly.js";
import { readApprovedTestEnvironment } from "./environment.js";

/** The key of the project's setup baseline (the Get ready run's), beside the nightly's `TESTENV#BASELINE#LATEST`. */
export const setupBaselineKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: "TESTENV#BASELINE#SETUP#LATEST" });

/** What the callback hands over: the repository's stored row (what the broker kept, not what the worker said) and the checks' claims. */
export interface SetupBaselineInput {
  orgId: OrgId;
  project: string;
  /** The Get ready run's task, from the authenticated operation (never from the body). */
  taskId: string;
  repo: string;
  /** The commit the repository's row names; it must be the commit the broker pinned for this repository in this run. */
  commit: string;
  /** The branch the caller says the run is on. It must be the project's default branch; the worker never says one. */
  branch: string;
  /** The stored row's own words: `ok` and verified (the install proved on a clean copy at the pinned commit). */
  outcome: string;
  verified: boolean;
  checks: ReadonlyArray<{ id: string; kind?: string | undefined; result?: { status: "passed" | "failed" | "slow" } | undefined; tests?: unknown }>;
}

export const SETUP_BASELINE_REFUSALS = [
  "run_not_current", "commit_not_pinned", "run_not_clean", "project_unreadable", "not_one_repository", "branch_not_default", "tests_not_reported", "report_inconsistent", "ids_overlap", "store_failed",
] as const;
export type SetupBaselineRefusal = (typeof SETUP_BASELINE_REFUSALS)[number];
export type SetupBaselineOutcome =
  | { stored: true; /** Where the baseline is kept (the setup baseline's key); the profile's Test capability names it. */ baselineRef: string; tests: number; failing: number }
  | { stored: false; reason: SetupBaselineRefusal };

const refused = (reason: SetupBaselineRefusal): SetupBaselineOutcome => ({ stored: false, reason });
type Item = Record<string, unknown>;

/** The test checks' summaries as ONE, or why not. Every test check that ran must have a believable report: a baseline of some of the tests would read as the whole. Failing ids may not repeat across checks. */
function oneSummaryOf(checks: SetupBaselineInput["checks"]): { summary: SetupTestSummary } | { reason: SetupBaselineRefusal } {
  const tests = checks.filter((check) => check.kind === "test" && check.result !== undefined);
  if (tests.length === 0 || tests.some((check) => check.result!.status === "slow" || check.tests === undefined)) return { reason: "tests_not_reported" };
  const parsed = tests.map((check) => SetupTestSummarySchema.safeParse(check.tests));
  if (parsed.some((one) => !one.success)) return { reason: "report_inconsistent" };
  const all = parsed.map((one) => (one as { success: true; data: SetupTestSummary }).data);
  // The check's own exit code must agree with its report: a check that passed names no failing test, one that failed names at least one (a failure with no failing test has nothing to store).
  if (tests.some((check, index) => (check.result!.status === "passed") !== (all[index]!.failed === 0))) return { reason: "report_inconsistent" };
  const failedIds = all.flatMap((one) => one.failedIds);
  if (new Set(failedIds).size !== failedIds.length) return { reason: "ids_overlap" };
  const sum = (pick: (one: SetupTestSummary) => number): number => all.reduce((total, one) => total + pick(one), 0);
  const unlisted = sum((one) => one.unlisted ?? 0);
  const merged = SetupTestSummarySchema.safeParse({ total: sum((one) => one.total), passed: sum((one) => one.passed), failed: sum((one) => one.failed), skipped: sum((one) => one.skipped), failedIds, ...(unlisted === 0 ? {} : { unlisted }) });
  return merged.success && merged.data.total > 0 ? { summary: merged.data } : { reason: "report_inconsistent" };
}

/** The run lock (the first question): the project's run pointer names THIS task, and the task is a setup run of this company and project whose broker-made pin holds this repository at this commit. */
async function runIsCurrent(deps: Pick<TestEnvDeps, "store">, input: SetupBaselineInput): Promise<SetupBaselineRefusal | undefined> {
  const pointer = await deps.store.get(setupAgentKey(input.orgId, input.project)) as Item | undefined;
  if (pointer?.["entityType"] !== "SETUP_AGENT" || pointer["orgId"] !== input.orgId || pointer["taskId"] !== input.taskId) return "run_not_current";
  const task = await deps.store.get(taskKey(input.taskId)) as Item | undefined;
  const company = task?.["companyId"] ?? task?.["orgId"];
  if (task === undefined || task["purpose"] !== "setup_agent" || task["project"] !== input.project || company !== input.orgId) return "run_not_current";
  const pins = (task["environmentRun"] as { repos?: Array<{ repo?: unknown; commit?: unknown }> } | undefined)?.repos ?? [];
  if (!/^[a-f0-9]{40}$/u.test(input.commit) || !pins.some((pin) => pin.repo === input.repo && pin.commit === input.commit)) return "commit_not_pinned";
  // The row must be a clean, verified run: its tests ran on code the install did not change.
  return input.outcome !== "ok" || !input.verified ? "run_not_clean" : undefined;
}

/** The environment revision and the branch (the second and third questions), from the broker's own record of the project: its revision, one code repository, and that repository's default branch, which must be the branch named. */
async function projectFacts(deps: Pick<TestEnvDeps, "store"> & { projects: Pick<ProjectSource, "latest"> }, input: SetupBaselineInput): Promise<{ revision: number; branch: string } | SetupBaselineRefusal> {
  const latest = await deps.projects.latest(input.project);
  const catalog = await deps.store.get(orgProjectCatalogKey(input.orgId, input.project)) as Item | undefined;
  const revision = catalog?.["latestRevision"];
  if (latest === undefined || typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) return "project_unreadable";
  const repositories = codeRepositoriesOf(latest.definition);
  if (repositories.length !== 1 || latest.definition.repositories.length !== 1 || repositories[0]!.name !== input.repo) return "not_one_repository";
  const branch = repositories[0]!.defaultBranch;
  return typeof branch !== "string" || branch === "" || branch !== input.branch ? "branch_not_default" : { revision, branch };
}

/**
 * Stores the project's baseline from a Get ready run's test checks, or says why not (fixed words; it never throws, because a baseline that cannot be stored must not fail the run's report). The caller is
 * `recordRepoResult`'s hook only (see the file header for the boundary).
 */
export async function recordSetupBaseline(deps: Pick<TestEnvDeps, "store" | "now" | "env"> & { projects: Pick<ProjectSource, "latest"> }, input: SetupBaselineInput): Promise<SetupBaselineOutcome> {
  try {
    const notCurrent = await runIsCurrent(deps, input);
    if (notCurrent !== undefined) return refused(notCurrent);
    const facts = await projectFacts(deps, input);
    if (typeof facts === "string") return refused(facts);
    // The fourth question, the arithmetic.
    const one = oneSummaryOf(input.checks);
    if ("reason" in one) return refused(one.reason);
    const { summary } = one;
    const at = new Date(deps.now()).toISOString();
    const baseline = NightlyBaselineSchema.parse({
      recordedAt: at, envRevision: facts.revision /* the PROJECT's revision, information only; the per-commit row takes the approved environment's */, branch: facts.branch, headSha: input.commit, finishedAt: at,
      tests: { total: summary.total, passed: summary.passed, failed: summary.failed, skipped: summary.skipped }, failed: [...summary.failedIds].sort(), flaky: [],
      ...(summary.unlisted === undefined || summary.unlisted === 0 ? {} : { failedUnlisted: summary.unlisted }),
    });
    if (!failingSetIsWhole(baseline)) return refused("report_inconsistent");
    await keepRow(deps, input, baseline);
    const key = setupBaselineKey(input.orgId, input.project);
    await deps.store.put({ item: documentOf({ ...key, entityType: "TEST_ENV_BASELINE_SETUP_LATEST", orgId: input.orgId, project: input.project, taskId: input.taskId, repo: input.repo, baseline }) });
    return { stored: true, baselineRef: key.sk, tests: summary.total, failing: summary.failed };
  } catch {
    return refused("store_failed");
  }
}

/**
 * The per-commit row, through the same trusted path as the nightly's (switch `ROVARA_BASELINE_CACHE`, as the nightly's row; the install's environment is passed in, never read from the process, so no environment given
 * means off). Its key holds the APPROVED TEST-ENVIRONMENT revision, because `baselineFor` and the nightly's rows use that one: the project's own revision (`latestRevision`) counts project versions and is a different number,
 * so a row keyed by it could answer for an unrelated environment. No approved environment (or one that cannot be read): no row; the setup baseline item above is still stored.
 */
async function keepRow(deps: Pick<TestEnvDeps, "store" | "now" | "env">, input: SetupBaselineInput, baseline: NightlyBaseline): Promise<void> {
  if (!baselineCacheEnabled(deps.env ?? {})) return;
  try {
    const approved = await readApprovedTestEnvironment(deps, input.orgId, input.project);
    if (approved === undefined) return;
    const { coverageMapRef: _map, coverageMapBuiltAt: _built, ...row } = baseline;
    void _map; void _built;
    await recordBaselineRow(deps, mintTrustedBaselineRun({ orgId: input.orgId, project: input.project, row: { ...row, envRevision: approved.revision, writer: "readiness" } }));
  } catch { /* the row is an addition */ }
}

/** The project's setup baseline, or undefined when there is none. A stored item that does not read back is an error: a damaged baseline is never "no baseline" (the caller reads it as none, never as "nothing fails"). */
export async function readSetupBaseline(deps: Pick<TestEnvDeps, "store">, orgId: OrgId, project: string): Promise<NightlyBaseline | undefined> {
  const item = await deps.store.get(setupBaselineKey(orgId, project)) as Item | undefined;
  if (item === undefined) return undefined;
  if (item["entityType"] !== "TEST_ENV_BASELINE_SETUP_LATEST" || item["orgId"] !== orgId || item["project"] !== project) throw agentXError("RUNTIME_UNAVAILABLE", "the setup baseline could not be read");
  const parsed = NightlyBaselineSchema.safeParse(item["baseline"]);
  if (!parsed.success) throw agentXError("RUNTIME_UNAVAILABLE", "the setup baseline could not be read");
  return parsed.data;
}
