// The setup scorecard's pure rules: how what a setup run and a setup check leave behind becomes a whole proposal, a partial one or Failed; how two scorecards compare; the spending ceiling; and where a scorecard may
// be written. No network, no clock, no file reads. The live runner (run.ts) is operator-run on beta and never in CI.
//
// What the classification reads, and nothing else: the run view's `status`, `stop` and `partial` (the fixed end words of contracts/setup-run.ts) and the check view's `status` and `failedStage`. It never reads a sentence
// a run, a check or a person wrote (`failure`, `failedStep`), so repository text cannot move a result, and a scorecard never holds one.
//
// The three results keep their enum codes (`ready`, `works_with_limits`, `failed`) so a later rename is one table, but they are SHOWN as "Proposal whole", "Partial proposal" and "Failed" (`RESULT_LABELS`): the word
// Ready waits for a step that checks the run's proposal as a candidate on a fresh workspace, which this scorecard does not do (`SCORECARD_MEANING`). "Partial proposal" has no state in the product yet (M3a makes
// one): here it means the setup was shown to work in part, from existing facts only. Anything this module does not recognise is Failed, never a whole proposal.
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { SETUP_AGENT_LIMITS_MAX, SETUP_RUN_END_WORDS, SETUP_RUN_LIMIT_STOPS } from "../../packages/contracts/src/setup-run.js";
import type { SetupEvalExpectedClass } from "./repos.js";

export const SETUP_EVAL_RESULTS = ["ready", "works_with_limits", "failed"] as const;
export type SetupEvalResult = (typeof SETUP_EVAL_RESULTS)[number];
/** What each result is called on screen and in the scorecard's printed output. Never "Ready": see the header. */
export const RESULT_LABELS: Record<SetupEvalResult, string> = { ready: "Proposal whole", works_with_limits: "Partial proposal", failed: "Failed" };
/** What a whole proposal does and does not mean. Printed first in every report and stored in every scorecard. */
export const SCORECARD_MEANING = "Proposal whole = the run ended with a complete proposal whose citations held, and the project's current setup passed its check. The proposal itself was not applied or proven on a fresh workspace.";
/** How far a repository got: the project was found, the setup run, the setup check, the project's tests, or all of it. */
export const SETUP_EVAL_STAGES = ["project", "setup_run", "setup_check", "tests", "done"] as const;
export type SetupEvalStage = (typeof SETUP_EVAL_STAGES)[number];

/** The runner's own words for why a repository could not be judged (it never reached, or never finished, a part of the flow). */
export const SETUP_EVAL_PROBLEMS = ["project_missing", "start_refused", "check_refused", "check_timeout", "unreadable"] as const;
type SetupEvalProblem = (typeof SETUP_EVAL_PROBLEMS)[number];

const FAILED_REASONS = [
  "project_missing", "start_refused", "unreadable_state", "run_timeout", "run_failed", "run_stopped_by_person", "setup_needs_code_change", "setup_changed_repository_files", "run_infrastructure",
  "check_refused", "check_timeout", "check_outdated", "setup_check_failed", "setup_check_failed_other", "unknown_state", "not_run_ceiling",
] as const;
const LIMITS_REASONS = ["tests_failing", "partial_proposal", "proposal_unverified", ...SETUP_RUN_LIMIT_STOPS.map((stop) => `partial_${stop}` as const)] as const;
/** Every reason a scorecard may hold. A reason is always one of these: a code, never a sentence. */
export const SETUP_EVAL_REASONS = [...FAILED_REASONS, ...LIMITS_REASONS, "proposed_and_current_setup_checked"] as const;
export type SetupEvalReason = (typeof SETUP_EVAL_REASONS)[number];

export interface SetupEvalOutcome { result: SetupEvalResult; reason: SetupEvalReason; stage: SetupEvalStage }

const failed = (reason: SetupEvalReason, stage: SetupEvalStage): SetupEvalOutcome => ({ result: "failed", reason, stage });
const UNKNOWN_RUN = failed("unknown_state", "setup_run");
const UNKNOWN_CHECK = failed("unknown_state", "setup_check");

const PROBLEM_OUTCOME: Record<SetupEvalProblem, SetupEvalOutcome> = {
  project_missing: failed("project_missing", "project"),
  start_refused: failed("start_refused", "setup_run"),
  check_refused: failed("check_refused", "setup_check"),
  check_timeout: failed("check_timeout", "setup_check"),
  unreadable: failed("unreadable_state", "project"),
};

/** Run ends that settle the result without a check. */
const RUN_END_FAILURE: Partial<Record<string, SetupEvalOutcome>> = {
  stopped_by_person: failed("run_stopped_by_person", "setup_run"),
  needs_code_change: failed("setup_needs_code_change", "setup_run"),
  changed_repository_files: failed("setup_changed_repository_files", "setup_run"),
  infrastructure: failed("run_infrastructure", "setup_run"),
};

const record = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const isEndWord = (value: unknown): value is (typeof SETUP_RUN_END_WORDS)[number] => typeof value === "string" && (SETUP_RUN_END_WORDS as readonly string[]).includes(value);

/** The outcome of a run that ended with a word, before the check: a settled failure, or undefined to go on to the check. */
function runEndOutcome(run: Record<string, unknown>): SetupEvalOutcome | undefined {
  const stop = run["stop"];
  if (!isEndWord(stop) || typeof run["partial"] !== "boolean") return UNKNOWN_RUN;
  return RUN_END_FAILURE[stop];
}

/** The run's own verdict on its proposal: every citation re-read held (`verified` true, and no item `fails`). Anything missing is not verified. */
const verifiedWhole = (run: Record<string, unknown>): boolean => run["verified"] === true && run["verifyFails"] === 0;

/** The outcome when the check passed: a whole proposal only for a run that ended `proposed`, whole, and verified; otherwise a partial one naming why. */
function passedCheckOutcome(run: Record<string, unknown>): SetupEvalOutcome {
  const stop = run["stop"] as string;
  const partial = (reason: SetupEvalReason): SetupEvalOutcome => ({ result: "works_with_limits", reason, stage: "setup_run" });
  if (stop !== "proposed") return partial(`partial_${stop}` as SetupEvalReason);
  if (run["partial"] !== false) return partial("partial_proposal");
  return verifiedWhole(run) ? { result: "ready", reason: "proposed_and_current_setup_checked", stage: "done" } : partial("proposal_unverified");
}

/** The outcome once the run has ended well enough to be checked: what the check says, against how the run ended. */
function checkedOutcome(run: Record<string, unknown>, check: Record<string, unknown>): SetupEvalOutcome {
  const status = check["status"];
  if (status === "ready") return passedCheckOutcome(run);
  if (status === "failed") {
    const stage = check["failedStage"];
    if (stage === "test_command") return { result: "works_with_limits", reason: "tests_failing", stage: "tests" };
    return stage === "setup_command" ? failed("setup_check_failed", "setup_check") : failed("setup_check_failed_other", "setup_check");
  }
  if (status === "checking") return failed("check_timeout", "setup_check");
  if (status === "outdated") return failed("check_outdated", "setup_check");
  return UNKNOWN_CHECK;
}

/**
 * The scorecard's judgment of one repository from the facts the runner collected: `{ problem? , run?: { status, stop?, partial?, verified?, verifyFails? }, check?: { status, failedStage? } }`. Pure; never throws; takes `unknown`, because
 * the facts come off the wire. A whole proposal (`ready`) only when the run ended `proposed` and whole, its own verification held (`verified` true, `verifyFails` 0) AND the check passed; any state this does not recognise is Failed (`unknown_state`).
 */
export function classifyOutcome(facts: unknown): SetupEvalOutcome {
  const input = record(facts);
  if (input === undefined) return UNKNOWN_RUN;
  const problem = input["problem"];
  if (problem !== undefined) return (SETUP_EVAL_PROBLEMS as readonly unknown[]).includes(problem) ? PROBLEM_OUTCOME[problem as SetupEvalProblem] : UNKNOWN_RUN;
  const run = record(input["run"]);
  if (run === undefined) return UNKNOWN_RUN;
  if (run["status"] === "running") return failed("run_timeout", "setup_run");
  if (run["status"] === "failed") return failed("run_failed", "setup_run");
  if (run["status"] !== "ready") return UNKNOWN_RUN;
  const settled = runEndOutcome(run);
  if (settled !== undefined) return settled;
  const check = record(input["check"]);
  return check === undefined ? UNKNOWN_CHECK : checkedOutcome(run, check);
}

// ---- the scorecard file

const REASON = z.enum(SETUP_EVAL_REASONS);
export const SetupEvalEntrySchema = z.object({
  repo: z.string().regex(/^[a-z0-9][a-z0-9-]{0,48}$/u),
  result: z.enum(SETUP_EVAL_RESULTS),
  reason: REASON,
  stage: z.enum(SETUP_EVAL_STAGES),
  seconds: z.number().min(0).max(1_000_000),
  usd: z.number().min(0).max(10_000),
}).strict();
export type SetupEvalEntry = z.infer<typeof SetupEvalEntrySchema>;

export const SetupEvalScorecardSchema = z.object({
  version: z.literal(1),
  date: z.string().min(10).max(40),
  /** `SCORECARD_MEANING` as it was when the scorecard was written. */
  meaning: z.string().min(1).max(500),
  pass: z.enum(["full", "quick", "custom"]),
  ceilingUsd: z.number().positive().max(10_000),
  entries: z.array(SetupEvalEntrySchema).max(64),
}).strict();
export type SetupEvalScorecard = z.infer<typeof SetupEvalScorecardSchema>;

// ---- the diff

const RANK: Record<SetupEvalResult, number> = { failed: 0, works_with_limits: 1, ready: 2 };
export type SetupEvalChange = "new" | "same" | "better" | "worse" | "reason_changed" | "not_run";
export interface SetupEvalDiffEntry { repo: string; change: SetupEvalChange; from?: SetupEvalResult; to: SetupEvalResult }
export interface SetupEvalDiff { entries: SetupEvalDiffEntry[]; backwards: string[]; notRun: string[]; ok: boolean; lines: string[] }

const NOT_RUN: SetupEvalReason = "not_run_ceiling";
const label = (result: SetupEvalResult | undefined): string => (result === undefined ? "?" : RESULT_LABELS[result]);

function changeOf(before: SetupEvalEntry | undefined, after: SetupEvalEntry): SetupEvalChange {
  if (after.reason === NOT_RUN) return "not_run";
  if (before === undefined || before.reason === NOT_RUN) return "new";
  if (RANK[after.result] < RANK[before.result]) return "worse";
  if (RANK[after.result] > RANK[before.result]) return "better";
  return after.reason === before.reason ? "same" : "reason_changed";
}

/**
 * Compares the scorecard of this pass with the previous one, over the repositories THIS pass ran. A repository whose result is lower than before is "backwards" and fails the comparison; one this pass did not run
 * (the small pass leaves most out, or the ceiling stopped it) is listed as not run and never counted against it. No previous scorecard: everything is new.
 */
export function diffScorecards(previous: SetupEvalScorecard | undefined, next: SetupEvalScorecard): SetupEvalDiff {
  const before = new Map((previous?.entries ?? []).map((entry) => [entry.repo, entry]));
  const entries = next.entries.map((entry): SetupEvalDiffEntry => {
    const prior = before.get(entry.repo);
    const change = changeOf(prior, entry);
    return { repo: entry.repo, change, ...(prior === undefined || prior.reason === NOT_RUN ? {} : { from: prior.result }), to: entry.result };
  });
  const backwards = entries.filter((entry) => entry.change === "worse").map((entry) => entry.repo);
  const notRun = [
    ...entries.filter((entry) => entry.change === "not_run").map((entry) => entry.repo),
    ...[...before.keys()].filter((repo) => !next.entries.some((entry) => entry.repo === repo)),
  ];
  const lines = entries.map((entry) => `${entry.repo}: ${entry.change === "worse" ? `backwards, ${label(entry.from)} -> ${label(entry.to)}` : `${entry.change}${entry.from === undefined ? "" : ` (${label(entry.from)} -> ${label(entry.to)})`}`}`);
  const ok = backwards.length === 0;
  lines.push(ok ? "nothing went backwards" : `went backwards: ${backwards.join(", ")}`);
  return { entries, backwards, notRun, ok, lines };
}

// ---- the spending ceiling

/** What one pass may spend in AI dollars, by kind: every repository, or the small pass (three repositories). */
export const CEILING_USD = { full: 45, quick: 15 } as const;
export type SetupEvalPassKind = "full" | "quick" | "custom";

/** Which kind of pass this is, from how many repositories it runs against the whole file and the small pass's size. Any other selection is custom, and uses the full ceiling unless the operator sets one. */
export function passKindOf(selected: number, total: number, quickSize: number): SetupEvalPassKind {
  if (selected === total) return "full";
  return selected === quickSize ? "quick" : "custom";
}

/** Whether the next repository may start: what is spent plus its worst case (the run's own budget limit) must stay within the ceiling. A number that is not finite and non-negative stops the pass. */
export function mayStartNext(input: { spentUsd: number; worstCaseUsd: number; ceilingUsd: number }): boolean {
  const { spentUsd, worstCaseUsd, ceilingUsd } = input;
  if (![spentUsd, worstCaseUsd, ceilingUsd].every((value) => Number.isFinite(value) && value >= 0)) return false;
  return Math.round((spentUsd + worstCaseUsd) * 100) <= Math.round(ceilingUsd * 100);
}

/** The most one run can cost, in dollars, from the budget limit the server says a run started now would use: a whole number of cents from 1 to the contract's maximum. Anything else (0, negative, not a number, above the maximum) is the maximum, never 0. */
export function worstCaseUsdFrom(budgetCents: unknown): number {
  const valid = typeof budgetCents === "number" && Number.isInteger(budgetCents) && budgetCents >= 1 && budgetCents <= SETUP_AGENT_LIMITS_MAX.budgetCents;
  return (valid ? budgetCents : SETUP_AGENT_LIMITS_MAX.budgetCents) / 100;
}

/** Why a live pass must not start, or undefined: the operator must say it is beta (`--i-am-on-beta`) and the CLI's signed-in environment must be the one `--env` names. */
export function betaGuardProblem(input: { confirmed: boolean; requestedEnv: string | undefined; signedInEnv: string }): string | undefined {
  if (input.requestedEnv === undefined) return "--env <the CLI environment name of beta> is required";
  if (!input.confirmed) return "--i-am-on-beta is required: a pass costs real AI money and creates workspaces, so say the environment is beta";
  return input.signedInEnv === input.requestedEnv ? undefined : "the signed-in CLI environment does not match --env; nothing was run";
}

// ---- expectations and where scorecards go

/** The baseline's expectation: a repository that should install green must come out with a whole proposal; the others (a missing toolchain, a browser download, a private package) may come out any way. */
export function expectationMet(expected: SetupEvalExpectedClass, result: SetupEvalResult): boolean {
  return expected !== "install_green" || result === "ready";
}

/** Whether `path` is an absolute path outside `repoRoot`. A relative path has no stable place, so it is refused. */
export function isOutsideRepo(path: string, repoRoot: string): boolean {
  if (!isAbsolute(path)) return false;
  const away = relative(resolve(repoRoot), resolve(path));
  return away === ".." || away.startsWith("../") || isAbsolute(away);
}
