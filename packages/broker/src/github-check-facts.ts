// TE-E0 option A: the GitHub answers the customer's pipeline evidence reads, parsed field by field (pure, like github-pull-status.ts). Three reads, all with permissions the App already asks
// (`checks`, `statuses`, `actions` at read), none new:
//  - one check run's times and, for a GitHub Actions job, its run attempt ("passed on run 2" is never guessed: no attempt read, no number said);
//  - the latest run of a named check on a commit or branch (the base commit's run for the change proof, the main branch's run for "your environment"), from check runs, then commit statuses;
//  - the check names seen on recent pull requests, for the setup screen.
// An answer that does not fit is refused (undefined, or a throw the caller treats as "not known"), never read as fine.
import { GITHUB_ACTIONS_APP_ID } from "@agentx/contracts";
import { cleanName, mergeRequiredChecks, requiredChecksFromProtection, requiredChecksFromRules, rulesetsNotOffered, type PullRequestCheck, type RequiredCheck, type PullRequestCheckConclusion } from "./github-pull-status.js";

const SHA = /^[a-f0-9]{40}$/u;
/** ISO times as GitHub writes them; anything else is not a time. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
/** The most run attempts a GitHub Actions run can have is far below this; a larger number is a bad read. */
export const RUN_ATTEMPT_MAX = 1_000;
/** The most check names a setup listing returns. */
export const SEEN_CHECKS_MAX = 100;

const record = (value: unknown): Record<string, unknown> | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);
const time = (value: unknown): string | undefined => (typeof value === "string" && ISO.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined);
const positiveId = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined);

/** One check run's facts: its times, and for an Actions job its run attempt and workflow run. Each field is present only when GitHub gave it in a form that can be believed. */
export interface CheckRunFacts {
  startedAt?: string;
  completedAt?: string;
  attempt?: number;
  workflowRunId?: string;
}

/** `GET check-runs/{id}` (times) and, for an Actions job, `GET actions/jobs/{id}` (attempt, run). A job answer for another run id than the one asked is ignored whole. */
export function parseCheckRunFacts(checkRun: unknown, job: unknown, checkRunId: string): CheckRunFacts | undefined {
  const run = record(checkRun);
  if (run === undefined || String(run["id"]) !== checkRunId) return undefined;
  const facts: CheckRunFacts = {};
  const started = time(run["started_at"]);
  const completed = time(run["completed_at"]);
  if (started !== undefined) facts.startedAt = started;
  if (completed !== undefined && (started === undefined || Date.parse(completed) >= Date.parse(started))) facts.completedAt = completed;
  const actions = record(job);
  if (actions !== undefined && String(actions["id"]) === checkRunId) {
    const attempt = actions["run_attempt"];
    if (typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= RUN_ATTEMPT_MAX) facts.attempt = attempt;
    const runId = positiveId(actions["run_id"]);
    if (runId !== undefined) facts.workflowRunId = String(runId);
  }
  return facts;
}

const REST_CONCLUSIONS: Readonly<Record<string, PullRequestCheckConclusion>> = {
  success: "success", failure: "failure", neutral: "neutral", cancelled: "cancelled", skipped: "skipped", timed_out: "timed_out", action_required: "action_required", stale: "stale", startup_failure: "startup_failure",
};

/** A link GitHub gave: https only, no credentials, at most 2,048 characters; else empty. */
function safeUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return "";
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? url.toString() : "";
  } catch {
    return "";
  }
}

/** The latest run of a named check on one commit, with the commit GitHub says it ran on. */
export interface LatestCheckRun {
  headSha: string;
  check: PullRequestCheck;
  startedAt?: string;
}

/**
 * The latest run of `name` among `GET commits/{ref}/check-runs?check_name=` (REST). `appId` narrows it to one app when the mark names one. A run on another commit than `expectedSha` (when the ref was
 * a sha) is not this commit's and is refused. Undefined when none matches; a run that does not parse throws (not known).
 */
export function latestCheckRunOf(list: unknown, input: { name: string; appId?: number | undefined; expectedSha?: string | undefined }): LatestCheckRun | undefined {
  const runs = record(list)?.["check_runs"];
  if (!Array.isArray(runs)) throw new Error("check runs list unreadable");
  // A list past one page is not the whole answer: the named check could be on the next page, so nothing is read from it.
  const total = record(list)?.["total_count"];
  if (runs.length > 100 || (typeof total === "number" && total > runs.length)) throw new Error("check runs list cut");
  const found: LatestCheckRun[] = [];
  for (const value of runs.slice(0, 100)) {
    const run = record(value);
    if (run === undefined) throw new Error("check run unreadable");
    if (typeof run["name"] !== "string" || cleanName(run["name"]) !== input.name) continue;
    const appId = positiveId(record(run["app"])?.["id"]);
    if (input.appId !== undefined && appId !== input.appId) continue;
    const headSha = run["head_sha"];
    if (typeof headSha !== "string" || !SHA.test(headSha)) throw new Error("check run head unreadable");
    if (input.expectedSha !== undefined && headSha !== input.expectedSha) continue;
    const completed = run["status"] === "completed";
    const conclusion = typeof run["conclusion"] === "string" ? REST_CONCLUSIONS[run["conclusion"]] : undefined;
    if (completed && conclusion === undefined) throw new Error("check run conclusion unknown");
    const id = positiveId(run["id"]);
    const started = time(run["started_at"]);
    found.push({
      headSha,
      check: { name: input.name, status: completed ? "completed" : "pending", ...(completed && conclusion !== undefined ? { conclusion } : {}), required: false, url: safeUrl(run["html_url"] ?? run["details_url"]), ...(id === undefined ? {} : { jobId: String(id) }), ...(appId === undefined ? {} : { appId }) },
      ...(started === undefined ? {} : { startedAt: started }),
    });
  }
  // The newest start speaks for the commit; a run with no start time is older than any that has one. Between runs that cannot be told apart, a failed one wins.
  const failedRank = (run: LatestCheckRun): number => (run.check.conclusion !== undefined && run.check.conclusion !== "success" && run.check.conclusion !== "neutral" && run.check.conclusion !== "skipped" ? 1 : 0);
  return found.sort((left, right) => (Date.parse(right.startedAt ?? "1970-01-01T00:00:00Z") - Date.parse(left.startedAt ?? "1970-01-01T00:00:00Z")) || failedRank(right) - failedRank(left))[0];
}

/** The latest commit status of `name` from `GET commits/{ref}/status` (combined: one entry per context). A status has no app, so a mark that names one never matches a status. */
export function latestStatusOf(combined: unknown, input: { name: string; appId?: number | undefined; expectedSha?: string | undefined }): LatestCheckRun | undefined {
  if (input.appId !== undefined) return undefined;
  const body = record(combined);
  const sha = body?.["sha"];
  const statuses = body?.["statuses"];
  if (typeof sha !== "string" || !SHA.test(sha) || !Array.isArray(statuses)) throw new Error("combined status unreadable");
  if (input.expectedSha !== undefined && sha !== input.expectedSha) return undefined;
  for (const value of statuses.slice(0, 100)) {
    const status = record(value);
    if (status === undefined || typeof status["context"] !== "string" || cleanName(status["context"]) !== input.name) continue;
    const state = status["state"];
    if (state !== "error" && state !== "failure" && state !== "pending" && state !== "success") throw new Error("status state unknown");
    const finished = state !== "pending";
    return {
      headSha: sha,
      check: { name: input.name, status: finished ? "completed" : "pending", ...(finished ? { conclusion: state === "success" ? "success" as const : state === "error" ? "error" as const : "failure" as const } : {}), required: false, url: safeUrl(status["target_url"]) },
    };
  }
  return undefined;
}

/** A check name seen on recent pull requests, with the app that reported it (absent for a commit status). */
export interface SeenCheckName { name: string; source?: string }

/**
 * The names in one commit's check runs and combined status, added to `into` (distinct by name and app), at most `SEEN_CHECKS_MAX` in all. Returns false when anything was left out (an entry that does not
 * parse, a list past one page, the cap reached, or a part not given): the listing is then incomplete, and the caller says so.
 */
export function addSeenCheckNames(into: Map<string, SeenCheckName>, checkRuns: unknown, combined: unknown): boolean {
  let whole = true;
  const add = (name: unknown, source: string | undefined): void => {
    if (typeof name !== "string") { whole = false; return; }
    let clean: string;
    try {
      clean = cleanName(name);
    } catch {
      whole = false;
      return;
    }
    if (into.size >= SEEN_CHECKS_MAX && !into.has(`${clean}\u0000${source ?? ""}`)) { whole = false; return; }
    const key = `${clean}\u0000${source ?? ""}`;
    if (!into.has(key)) into.set(key, { name: clean, ...(source === undefined ? {} : { source }) });
  };
  const runsBody = record(checkRuns);
  const runs = runsBody?.["check_runs"];
  if (!Array.isArray(runs)) whole = false;
  else {
    const total = runsBody?.["total_count"];
    if (runs.length > 100 || (typeof total === "number" && total > runs.length)) whole = false;
    for (const value of runs.slice(0, 100)) {
      const run = record(value);
      const appId = positiveId(record(run?.["app"])?.["id"]);
      add(run?.["name"], appId === undefined ? undefined : String(appId));
    }
  }
  const statuses = record(combined)?.["statuses"];
  if (!Array.isArray(statuses)) whole = false;
  else {
    if (statuses.length > 100) whole = false;
    for (const value of statuses.slice(0, 100)) add(record(value)?.["context"], undefined);
  }
  return whole;
}

/** The head commits of `GET pulls?state=all` (recent first), at most `max`, each a full sha. */
export function recentPullRequestHeads(list: unknown, max: number): string[] {
  if (!Array.isArray(list)) return [];
  const heads: string[] = [];
  for (const value of list.slice(0, max)) {
    const sha = record(record(value)?.["head"])?.["sha"];
    if (typeof sha === "string" && SHA.test(sha) && !heads.includes(sha)) heads.push(sha);
  }
  return heads;
}

/** Whether a check run is a GitHub Actions job (its run attempt can be read). */
export const isActionsApp = (appId: number | undefined): boolean => appId === GITHUB_ACTIONS_APP_ID;

// ---- PR-SYNC-1: how a base branch is doing

/** The most check runs (or statuses) read from a base head: five pages of a hundred. A matrix build with more is not read whole. */
export const BASE_CHECKS_MAX = 500;

type Verdict = "failing" | "pending" | "action_required" | "ok" | "unknown";
/** A finished check run's conclusion as it counts against a base: a superseded, skipped or neutral run does not; a run that waits for approval is its own word; a conclusion not in the list is not known. */
const RUN_VERDICTS: Readonly<Record<string, Verdict>> = {
  failure: "failing", timed_out: "failing", startup_failure: "failing", action_required: "action_required", success: "ok", neutral: "ok", skipped: "ok", cancelled: "ok", stale: "ok",
};
const STATUS_VERDICTS: Readonly<Record<string, Verdict>> = { failure: "failing", error: "failing", pending: "pending", success: "ok" };

interface Named { name: string | undefined; verdict: Verdict }

function namedRun(value: unknown): Named {
  const run = record(value);
  const name = typeof run?.["name"] === "string" ? run["name"] : undefined;
  if (run === undefined || typeof run["status"] !== "string") return { name, verdict: "unknown" };
  return { name, verdict: run["status"] !== "completed" ? "pending" : RUN_VERDICTS[String(run["conclusion"])] ?? "unknown" };
}
function namedStatus(value: unknown): Named {
  const status = record(value);
  return { name: typeof status?.["context"] === "string" ? status["context"] : undefined, verdict: STATUS_VERDICTS[String(status?.["state"])] ?? "unknown" };
}

/** The entries of one page of an answer's list, and whether the list is whole (an answer past one page, or not a list at all, is not). */
function pageOf(body: unknown, key: string): { entries: unknown[]; whole: boolean } {
  const list = record(body)?.[key];
  if (!Array.isArray(list)) return { entries: [], whole: false };
  const total = record(body)?.["total_count"];
  return { entries: list.slice(0, BASE_CHECKS_MAX), whole: list.length <= BASE_CHECKS_MAX && !(typeof total === "number" && total > list.length) };
}

/** The worst verdict of a set, worst first: failing, not known, waiting for approval, running, fine. Nothing at all is fine here (the caller says `none`). */
function worst(verdicts: readonly Verdict[]): Verdict {
  for (const bad of ["failing", "unknown", "action_required", "pending"] as const) if (verdicts.includes(bad)) return bad;
  return "ok";
}

export type BaseChecks = { checks: "passing" | "failing" | "pending" | "action_required" | "none" | "unknown"; basis: "required" | "all" };

/**
 * What the checks on a base branch's head commit say, from `GET commits/{sha}/check-runs` (all pages the caller read, merged into one list) and `GET commits/{sha}/status`.
 * With `required` (the checks the branch requires, from its protection and rulesets) only those count, and a required check no run has reported yet is `pending`; without them every check on the head counts.
 * A failed or timed-out run (or a failed status) is `failing` even on a cut list; anything that cannot be read whole is `unknown`; a run that waits for someone to approve it is `action_required`; a run still going is `pending`; nothing at all is `none`.
 */
export function baseChecksOf(checkRuns: unknown, combined: unknown, required?: readonly { name: string }[]): BaseChecks {
  const runs = pageOf(checkRuns, "check_runs");
  const statuses = pageOf(combined, "statuses");
  const named = [...runs.entries.map(namedRun), ...statuses.entries.map(namedStatus)];
  const whole = runs.whole && statuses.whole;
  if (required !== undefined && required.length > 0) {
    const verdicts = required.flatMap((entry) => {
      const found = named.filter((candidate) => candidate.name === entry.name).map((candidate) => candidate.verdict);
      return found.length > 0 ? [worst(found)] : [whole ? "pending" as const : "unknown" as const];
    });
    const verdict = worst(verdicts);
    return { checks: verdict === "ok" ? "passing" : verdict, basis: "required" };
  }
  const verdict = worst(named.map((entry) => entry.verdict));
  if (verdict === "failing" || verdict === "action_required") return { checks: verdict, basis: "all" };
  if (verdict === "unknown" || !whole) return { checks: "unknown", basis: "all" };
  if (verdict === "pending") return { checks: "pending", basis: "all" };
  return { checks: named.length === 0 ? "none" : "passing", basis: "all" };
}

/** When the branch's head commit was made, from `GET branches/{branch}` (the committer's date). Undefined when GitHub did not give a time that can be believed. */
export function branchHeadCommittedAt(branch: unknown): string | undefined {
  const committer = record(record(record(branch)?.["commit"])?.["commit"])?.["committer"];
  return time(record(committer)?.["date"]);
}

/** Whether the rulesets that apply to a branch (`GET rules/branches/{branch}`) include a merge queue. Undefined when the answer is not a list of rules. */
export function mergeQueueInRules(rules: unknown): boolean | undefined {
  if (!Array.isArray(rules)) return undefined;
  return rules.some((rule) => record(rule)?.["type"] === "merge_queue");
}

/**
 * PR-SYNC-2: whether the base dismisses an approval when new commits are pushed. A ruleset's pull request rule says it (`dismiss_stale_reviews_on_push`), and any ruleset saying so is a yes. Classic protection's setting needs an
 * administrator read the App does not have: a branch the host calls protected whose rulesets do not say yes is NOT KNOWN (undefined, read as "may"); only a branch that is not protected at all, with its rulesets read, is a no.
 */
export function dismissesStaleInBase(branch: unknown, rules: { status: number; body: unknown }): boolean | undefined {
  const rulesRead = rules.status === 200 && Array.isArray(rules.body);
  if (!rulesRead && !rulesetsNotOffered(rules)) return undefined;
  if (rulesRead && (rules.body as unknown[]).some((rule) => record(rule)?.["type"] === "pull_request" && record(record(rule)?.["parameters"])?.["dismiss_stale_reviews_on_push"] === true)) return true;
  const protectedBranch = record(branch)?.["protected"];
  return protectedBranch === false ? false : undefined;
}

/**
 * The checks a base branch requires, from its protection (`GET branches/{branch}`) and its rulesets (`GET rules/branches/{branch}`) taken together, as the pull request status read takes them. Undefined when either answer
 * cannot be read or does not fit (then which checks are required is not known, and the verdict covers every check); an empty list says the branch requires none.
 */
export function requiredOfBase(branch: unknown, rules: { status: number; body: unknown }): RequiredCheck[] | undefined {
  const found: RequiredCheck[] = [];
  try {
    mergeRequiredChecks(found, requiredChecksFromProtection(branch));
    if (rules.status === 200) mergeRequiredChecks(found, requiredChecksFromRules(rules.body));
    else if (!rulesetsNotOffered(rules)) return undefined;
  } catch {
    return undefined;
  }
  return found;
}
