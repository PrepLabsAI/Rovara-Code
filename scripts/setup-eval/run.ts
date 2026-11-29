// The setup scorecard runner: for each repository of tests/setup-eval/repos.json, one setup run and one setup check on a DEPLOYED beta, written down as a scorecard and compared with the previous one.
//   npx tsx scripts/setup-eval/run.ts --env <cli environment> --i-am-on-beta --fork-owner <account> --out <dir outside any git work tree> [--quick | --repos a,b] [--ceiling-usd N] [--previous <file>] [--skip-fork-check]
//   npx tsx scripts/setup-eval/run.ts --list --fork-owner <account>     (print what the operator must have on beta; calls nothing)
// OPERATOR-RUN ON BETA ONLY, never in CI, never on production: a run costs real AI dollars (a setup run's own budget limit is $4 by default). It is the person's own sign-in (`rovara login <beta url>`) that is used: the
// hosted setup routes (`/v1/app/projects/{p}/setup-agent`, `/setup-check`) answer a signed-in person, and a script token is refused on them. The token never leaves this process and is never printed.
//
// What it calls, per repository, in order:
//   GET  /setup-agent            the project must exist (404 = failed at the project stage); a run already going is joined (not doubled), and joining is ceiling-checked like a start
//   GET  /setup-agent/limits     the limits a run started now would use: its budget is the worst case counted against the ceiling ($20, the contract maximum, when it cannot be read or is not 1..2000 cents)
//   POST /setup-agent {requestId}   start the run (a start that is not a clear 4xx refusal counts its worst case);  GET /setup-agent until it ends (`ready` or `failed`), at most the run's wall clock plus a margin
//   POST /setup-check {requestId}   the project's setup check on a fresh workspace (no AI, no money);  GET /setup-check until it ends, at most 55 minutes
// A run proposes; the project's commands change only when a person confirms and an approver approves. So the check proves the project's CURRENT setup, not the run's proposal. The scorecard therefore says
// "Proposal whole" / "Partial proposal" / "Failed", never "Ready" (the word waits for a step that checks the proposal as a candidate on a fresh workspace):
//   Proposal whole = the run ended with a complete proposal whose citations held, and the project's current setup passed its check. The proposal itself was not applied or proven on a fresh workspace.
// The runner does not create projects or forks: the operator registers each project on beta (`--list` says which) from forks in the account where the beta code-host app is installed.
//
// A scorecard holds codes and numbers only (scorecard.ts): never a sentence a run, a check or a repository wrote. It is written OUTSIDE any git work tree, to a directory the operator names, after EACH repository
// (so a crash keeps the finished ones). The runner refuses unless the signed-in CLI environment is the one `--env` names and `--i-am-on-beta` is given.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { SETUP_AGENT_LIMITS_MAX } from "../../packages/contracts/src/setup-run.js";
import { developerAccessToken } from "../../packages/cli/src/developer/session.js";
import { SystemCredentialTokenStore } from "../../packages/cli/src/token-store.js";
import { QUICK_PASS_SIZE, SetupEvalReposFileSchema, expectedForkCommits, quickRepos, type SetupEvalRepo } from "./repos.js";
import {
  CEILING_USD, RESULT_LABELS, SCORECARD_MEANING, SetupEvalScorecardSchema, betaGuardProblem, classifyOutcome, diffScorecards, expectationMet, isOutsideRepo, mayStartNext, passKindOf, worstCaseUsdFrom,
  type SetupEvalEntry, type SetupEvalScorecard,
} from "./scorecard.js";

export interface ApiAnswer { status: number; body: unknown }
export interface SetupEvalApi {
  get(path: string): Promise<ApiAnswer>;
  post(path: string, body: unknown): Promise<ApiAnswer>;
}
export interface EvalClock { now(): number; sleep(ms: number): Promise<void> }
export interface EvalOptions {
  pollMs: number;
  newRequestId: () => string;
  /** Asked once, with the run's worst-case cost in dollars, before a run is started. False: the repository is listed as not run. */
  mayStart?: (worstCaseUsd: number) => boolean;
}

/** How long past its own wall-clock limit the runner waits for a run to be reported ended. */
const RUN_MARGIN_MS = 20 * 60_000;
/** A setup check fails at 50 minutes on the server (SETUP_CHECK_STUCK_MS); the runner waits a little longer to read that. */
const CHECK_WAIT_MS = 55 * 60_000;

type Rec = Record<string, unknown>;
const asRecord = (value: unknown): Rec | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const okStatus = (answer: ApiAnswer): boolean => answer.status === 200 || answer.status === 202;
const projectPath = (repo: SetupEvalRepo): string => `/v1/app/projects/${encodeURIComponent(repo.project)}`;

/** A 200 answer that is an object carrying a status word; anything else cannot be read. */
function viewOf(answer: ApiAnswer): Rec | undefined {
  const body = asRecord(answer.body);
  return answer.status === 200 && typeof body?.["status"] === "string" ? body : undefined;
}

/** The limits a run started now would use, from `GET /setup-agent/limits`: the worst case in dollars (the contract maximum when it cannot be read or is not trustworthy) and the wall clock in ms. */
async function limitsOf(api: SetupEvalApi, repo: SetupEvalRepo): Promise<{ worstCase: number; wallMs: number }> {
  const answer = await api.get(`${projectPath(repo)}/setup-agent/limits`);
  const effective = answer.status === 200 ? asRecord(asRecord(answer.body)?.["effective"]) : undefined;
  const wall = num(effective?.["wallClockMin"]);
  const wallMin = wall !== undefined && wall >= 1 && wall <= SETUP_AGENT_LIMITS_MAX.wallClockMin ? wall : SETUP_AGENT_LIMITS_MAX.wallClockMin;
  return { worstCase: worstCaseUsdFrom(effective?.["budgetCents"]), wallMs: wallMin * 60_000 };
}

const roundSeconds = (ms: number): number => Math.round(ms / 100) / 10;

async function pollUntil(clock: EvalClock, pollMs: number, deadline: number, read: () => Promise<ApiAnswer>, done: (view: Rec) => boolean): Promise<Rec | undefined> {
  let last: Rec | undefined;
  for (;;) {
    const view = viewOf(await read());
    if (view !== undefined) {
      last = view;
      if (done(view)) return view;
    }
    if (clock.now() >= deadline) return last;
    await clock.sleep(pollMs);
  }
}

interface RepoOutcome { entry: SetupEvalEntry; spentUsd: number }

/**
 * What the run cost in dollars when it says (its summary), and what to count against the ceiling: that, only for a run that has ENDED with a summary. A run still going (or one that cannot be read) is counted at its worst
 * case, because it keeps spending until the server stops it.
 */
function costOf(run: Rec | undefined, worstCase: number): { usd: number; counted: number } {
  const cents = num(asRecord(run?.["summary"])?.["spendCents"]);
  const usd = cents === undefined ? 0 : cents / 100;
  const ended = run !== undefined && (run["status"] === "ready" || run["status"] === "failed");
  return { usd, counted: ended && cents !== undefined ? usd : worstCase };
}

/** Starts the run unless one is going. The answer: started (or joined), refused clearly (4xx: nothing was written), or unclear (a timeout, a 5xx, anything else: a paid run may be going). */
async function startRun(api: SetupEvalApi, repo: SetupEvalRepo, view: Rec, options: EvalOptions): Promise<"started" | "refused" | "unclear"> {
  if (view["status"] === "running") return "started";
  const answer = await api.post(`${projectPath(repo)}/setup-agent`, { requestId: options.newRequestId() });
  if (okStatus(answer)) return "started";
  return answer.status >= 400 && answer.status < 500 ? "refused" : "unclear";
}

async function checkOf(api: SetupEvalApi, repo: SetupEvalRepo, clock: EvalClock, options: EvalOptions): Promise<{ check?: Rec; problem?: string }> {
  const started = await api.post(`${projectPath(repo)}/setup-check`, { requestId: options.newRequestId() });
  if (!okStatus(started)) return { problem: "check_refused" };
  const check = await pollUntil(clock, options.pollMs, clock.now() + CHECK_WAIT_MS, () => api.get(`${projectPath(repo)}/setup-check`), (view) => ["ready", "failed", "outdated"].includes(String(view["status"])));
  return check === undefined || !["ready", "failed", "outdated"].includes(String(check["status"])) ? { problem: "check_timeout" } : { check };
}

/** The run view reduced to what the classification reads: the status word, the end word, whether the end was partial (the summary carries it) and the run's own verification enums (`verified`, how many items `fails`). No sentence goes on. */
function runFacts(run: Rec): Rec {
  const summary = asRecord(run["summary"]);
  const verification = asRecord(run["verification"]);
  const verifyFails = verification === undefined ? 0 : Object.values(verification).filter((verdict) => verdict === "fails").length;
  return { status: run["status"], stop: run["stop"] ?? summary?.["stop"], partial: summary?.["partial"], verified: run["verified"], verifyFails };
}

/** The check view reduced to what the classification reads. */
function checkFacts(check: Rec): Rec {
  return { status: check["status"], failedStage: check["failedStage"] };
}

/** The runs whose end already settles the result: no check is worth running after them. */
const SETTLED_STOPS = ["stopped_by_person", "needs_code_change", "changed_repository_files", "infrastructure"];

/**
 * One repository, start to finish. Calls only the routes in the header, in that order, and writes codes and numbers: the entry never holds a word the server sent. A repository that cannot be reached or started is
 * a Failed entry at that stage, never an exception, so one bad repository does not stop a pass.
 */
export async function evaluateRepo(api: SetupEvalApi, repo: SetupEvalRepo, clock: EvalClock, options: EvalOptions): Promise<RepoOutcome> {
  const began = clock.now();
  const done = (facts: unknown, cost = { usd: 0, counted: 0 }): RepoOutcome => ({ entry: { repo: repo.name, ...classifyOutcome(facts), seconds: roundSeconds(clock.now() - began), usd: cost.usd }, spentUsd: cost.counted });
  const first = await api.get(`${projectPath(repo)}/setup-agent`);
  if (first.status === 404) return done({ problem: "project_missing" });
  const view = viewOf(first);
  if (view === undefined) return done({ problem: "unreadable" });
  const { worstCase, wallMs } = await limitsOf(api, repo);
  // The ceiling guard applies to a run already going as well: joining it is spending that is not the runner's to start, but it is still counted.
  if (options.mayStart?.(worstCase) === false) {
    return { entry: { repo: repo.name, result: "failed", reason: "not_run_ceiling", stage: "project", seconds: 0, usd: 0 }, spentUsd: 0 };
  }
  const started = await startRun(api, repo, view, options);
  if (started !== "started") return done({ problem: "start_refused" }, { usd: 0, counted: started === "unclear" ? worstCase : 0 });
  const run = await pollUntil(clock, options.pollMs, clock.now() + wallMs + RUN_MARGIN_MS, () => api.get(`${projectPath(repo)}/setup-agent`), (current) => current["status"] === "ready" || current["status"] === "failed");
  const cost = costOf(run, worstCase);
  if (run === undefined) return done({ problem: "unreadable" }, cost);
  const facts = runFacts(run);
  if (run["status"] !== "ready" || SETTLED_STOPS.includes(String(facts["stop"]))) return done({ run: facts }, cost);
  const { check, problem } = await checkOf(api, repo, clock, options);
  return done(problem === undefined ? { run: facts, check: checkFacts(check ?? {}) } : { run: facts, problem }, cost);
}

export interface PassResult { entries: SetupEvalEntry[]; spentUsd: number }
export interface PassOptions extends EvalOptions {
  ceilingUsd: number;
  /** Called after each repository with every entry so far, so the caller can write them down at once. */
  onEntry?: (entries: readonly SetupEvalEntry[], spentUsd: number) => void;
}

/** The repositories one at a time, in order. Before each, what is spent plus that run's worst case must fit the ceiling; one that does not is listed as not run (and so is every later one that does not fit). */
export async function runPass(api: SetupEvalApi, repos: readonly SetupEvalRepo[], clock: EvalClock, options: PassOptions): Promise<PassResult> {
  const entries: SetupEvalEntry[] = [];
  let spentUsd = 0;
  for (const repo of repos) {
    const outcome = await evaluateRepo(api, repo, clock, { ...options, mayStart: (worstCase) => mayStartNext({ spentUsd, worstCaseUsd: worstCase, ceilingUsd: options.ceilingUsd }) });
    spentUsd += outcome.spentUsd;
    entries.push(outcome.entry);
    options.onEntry?.(entries, spentUsd);
  }
  return { entries, spentUsd };
}

// ---- the live pieces: HTTP, the fork check, files. Everything below runs only from the command line.

/** The hosted API as the signed-in person. A network failure is status 0, an unreadable body is `undefined`: the callers treat both as "could not read". The token is fetched fresh per call (it refreshes) and never logged. */
export function httpApi(baseUrl: string, token: () => Promise<string>, fetchImplementation: typeof fetch = fetch): SetupEvalApi {
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<ApiAnswer> => {
    try {
      const response = await fetchImplementation(`${baseUrl.replace(/\/$/u, "")}${path}`, {
        method,
        headers: { authorization: `Bearer ${await token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      return { status: response.status, body: await response.json().catch(() => undefined) };
    } catch {
      return { status: 0, body: undefined };
    }
  };
  return { get: (path) => call("GET", path), post: (path, body) => call("POST", path, body) };
}

const REAL_CLOCK: EvalClock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

/** What the operator must have on beta before a pass: a project per entry, made of forks at these commits. Pure text. */
export function planLines(repos: readonly SetupEvalRepo[], forkOwner: string): string[] {
  return repos.flatMap((repo) => {
    const heads = expectedForkCommits(repo);
    return [
      `${repo.name}: register project "${repo.project}" on beta (${repo.expectedClass})`,
      ...repo.repositories.map((repository) => `    ${forkOwner}/${repository.fork}  (fork of ${repository.upstream}) default branch at ${heads?.find((head) => head.fork === repository.fork)?.commit ?? `${repository.commit} plus the patch below`}`),
      ...(repo.patch === undefined ? [] : [
        ...repo.patch.files.map((file) => `    patch: add ${file.path}: ${JSON.stringify(file.content)}`),
        ...(repo.patch.addDependencies === undefined ? [] : [`    patch: add to package.json dependencies: ${JSON.stringify(repo.patch.addDependencies)}`]),
        `    patch commit: ${repo.patch.patchedCommit ?? "not made yet (make it, then record its sha in repos.json)"}`,
      ]),
    ];
  });
}

const PATCH_NOT_RECORDED = (name: string): string => `${name}: the patch commit is not recorded in repos.json yet`;

/** Entries whose private-package patch commit is not recorded: such a fork would run as a plain repository and score as if it were the private-package test, so no switch lets it through. */
export function patchProblems(repos: readonly SetupEvalRepo[]): string[] {
  return repos.filter((repo) => expectedForkCommits(repo) === null).map((repo) => PATCH_NOT_RECORDED(repo.name));
}

/** Problems with the forks a pass would use: each fork's default branch must be exactly at the commit the file pins (a setup run reads the head). Reads the public git remote only. */
export function forkProblems(repos: readonly SetupEvalRepo[], forkOwner: string, headOf: (url: string) => string | undefined): string[] {
  return repos.flatMap((repo) => {
    const heads = expectedForkCommits(repo);
    if (heads === null) return [PATCH_NOT_RECORDED(repo.name)];
    return heads.flatMap(({ fork, commit }) => {
      const head = headOf(`https://github.com/${forkOwner}/${fork}.git`);
      return head === commit ? [] : [`${repo.name}: ${forkOwner}/${fork} is at ${head ?? "nothing readable"}, the file pins ${commit}`];
    });
  });
}

function gitHead(url: string): string | undefined {
  try {
    const out = execFileSync("git", ["ls-remote", url, "HEAD"], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 60_000 });
    return /^[0-9a-f]{40}/u.exec(out)?.[0];
  } catch {
    return undefined;
  }
}

/** The path with every symlink resolved, even when its last steps do not exist yet: the nearest existing ancestor is resolved and the missing names are put back. */
function realPathOf(path: string): { real: string; existing: string } {
  let existing = resolve(path);
  const missing: string[] = [];
  while (!existsSync(existing) && dirname(existing) !== existing) {
    missing.unshift(existing.slice(dirname(existing).length + 1));
    existing = dirname(existing);
  }
  const base = realpathSync(existing);
  return { real: join(base, ...missing), existing: base };
}

function insideGitWorkTree(dir: string): boolean {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim() === "true";
  } catch {
    return false;
  }
}

/** Whether `out` may hold scorecards: an absolute path whose REAL location (symlinks resolved) is outside the repository and outside every git work tree. Answers the real path to write to. */
export function checkOutDir(out: string, repoRoot: string): { ok: true; dir: string } | { ok: false; reason: string } {
  if (!isAbsolute(out)) return { ok: false, reason: "--out must be an absolute path" };
  const { real, existing } = realPathOf(out);
  if (!isOutsideRepo(real, realpathSync(repoRoot))) return { ok: false, reason: "--out is inside this repository (after resolving symlinks): a scorecard is never written there" };
  if (insideGitWorkTree(existing)) return { ok: false, reason: "--out is inside a git work tree: a scorecard must not be somewhere it could be committed" };
  return { ok: true, dir: real };
}

/**
 * The newest scorecard in `dir` that reads (or `explicit`). A file that is not JSON, or does not match the schema, is skipped with a warning: it never stops a pass. `warn` is told which file, never its content.
 */
export function latestScorecard(dir: string, explicit: string | undefined, warn: (message: string) => void): SetupEvalScorecard | undefined {
  const files = explicit === undefined ? readdirSync(dir).filter((name) => name.endsWith(".json")).sort().reverse().map((name) => join(dir, name)) : [explicit];
  for (const file of files) {
    let parsed: ReturnType<typeof SetupEvalScorecardSchema.safeParse>;
    try {
      parsed = SetupEvalScorecardSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      warn(`skipped ${file}: not readable JSON`);
      continue;
    }
    if (parsed.success) return parsed.data;
    warn(`skipped ${file}: not a scorecard this runner can read`);
  }
  return undefined;
}

/**
 * Creates the scorecard file now (never over an existing one, owner-only) and answers a writer that replaces its content after each repository: written beside it and renamed, so a crash leaves a whole file. The writer answers the path.
 */
export function cardWriter(dir: string, start: SetupEvalScorecard): (entries: readonly SetupEvalEntry[]) => string {
  const path = join(dir, `${start.date.replace(/[:.]/gu, "")}-${start.pass}.json`);
  const text = (card: SetupEvalScorecard): string => `${JSON.stringify(SetupEvalScorecardSchema.parse(card), null, 2)}\n`;
  closeSync(openSync(path, "wx", 0o600));
  writeFileSync(path, text(start), { mode: 0o600 });
  return (entries) => {
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, text({ ...start, entries: [...entries] }), { mode: 0o600 });
    renameSync(temporary, path);
    return path;
  };
}

interface Selection { repos: SetupEvalRepo[]; passKind: ReturnType<typeof passKindOf> }

function selectRepos(all: readonly SetupEvalRepo[], values: { quick?: boolean | undefined; repos?: string | undefined }): Selection {
  let chosen: SetupEvalRepo[] = [...all];
  if (values.quick === true) chosen = quickRepos(all);
  if (values.repos !== undefined) {
    const names = values.repos.split(",").map((name) => name.trim()).filter((name) => name !== "");
    const unknown = names.filter((name) => !all.some((repo) => repo.name === name));
    if (unknown.length > 0) throw new Error(`unknown repository name(s): ${unknown.join(", ")}`);
    chosen = all.filter((repo) => names.includes(repo.name));
  }
  return { repos: chosen, passKind: passKindOf(chosen.length, all.length, QUICK_PASS_SIZE) };
}

const entryLine = (entry: SetupEvalEntry): string => `${entry.repo.padEnd(24)} ${RESULT_LABELS[entry.result].padEnd(17)} ${entry.reason.padEnd(34)} ${entry.stage.padEnd(12)} ${String(entry.seconds).padStart(8)}s  $${entry.usd.toFixed(2)}`;

function summaryLines(card: SetupEvalScorecard, spentUsd: number, repos: readonly SetupEvalRepo[]): string[] {
  const expected = new Map(repos.map((repo) => [repo.name, repo.expectedClass]));
  return [
    ...card.entries.filter((entry) => !expectationMet(expected.get(entry.repo) ?? "needs_toolchain", entry.result)).map((entry) => `surprise: ${entry.repo} was expected to give a whole proposal and is ${RESULT_LABELS[entry.result]} (${entry.reason})`),
    `spent about $${spentUsd.toFixed(2)} of the $${card.ceilingUsd.toFixed(2)} ceiling`,
  ];
}

type CliValues = ReturnType<typeof parseCliValues>;

function parseCliValues(argv: string[]) {
  return parseArgs({
    args: argv,
    options: {
      env: { type: "string" }, "fork-owner": { type: "string" }, out: { type: "string" }, quick: { type: "boolean" }, repos: { type: "string" }, "ceiling-usd": { type: "string" },
      previous: { type: "string" }, "skip-fork-check": { type: "boolean" }, list: { type: "boolean" }, "i-am-on-beta": { type: "boolean" },
    },
  }).values;
}

/** The repository this script lives in (two directories up from scripts/setup-eval), as a real path. */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** What a live pass needs beyond the plan: where to write (its real path), which beta, and the ceiling. Each one is refused with its own sentence rather than guessed. */
function liveSettings(values: CliValues, passKind: Selection["passKind"]): { out: string; env: string; ceilingUsd: number } {
  const { out, env } = values;
  if (env === undefined) throw new Error("--env <the CLI environment name of beta> is required");
  if (out === undefined) throw new Error("--out <absolute directory outside every git work tree> is required");
  const checked = checkOutDir(out, REPO_ROOT);
  if (!checked.ok) throw new Error(checked.reason);
  const ceilingUsd = values["ceiling-usd"] === undefined ? CEILING_USD[passKind === "quick" ? "quick" : "full"] : Number(values["ceiling-usd"]);
  if (!Number.isFinite(ceilingUsd) || ceilingUsd <= 0) throw new Error("--ceiling-usd must be a positive number");
  return { out: checked.dir, env, ceilingUsd };
}

/** Problems that stop a pass before anything is spent: an unrecorded patch commit always (no switch lets it through), and forks that are not at their pins unless the operator skips that check. */
function preflightProblems(values: CliValues, repos: readonly SetupEvalRepo[], forkOwner: string): string[] {
  return values["skip-fork-check"] === true ? patchProblems(repos) : forkProblems(repos, forkOwner, gitHead);
}

async function livePass(values: CliValues, selection: Selection, forkOwner: string): Promise<number> {
  const { out, env, ceilingUsd } = liveSettings(values, selection.passKind);
  const problems = preflightProblems(values, selection.repos, forkOwner);
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  if (problems.length > 0) return 2;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const warn = (message: string): void => { process.stderr.write(`warning: ${message}\n`); };
  const previous = latestScorecard(out, values.previous, warn);
  const session = { home: homedir(), tokenStore: new SystemCredentialTokenStore(), fetch };
  const signedIn = await developerAccessToken(session, env);
  const refusal = betaGuardProblem({ confirmed: values["i-am-on-beta"] === true, requestedEnv: env, signedInEnv: signedIn.env });
  if (refusal !== undefined) throw new Error(refusal);
  const api = httpApi(signedIn.entry.url, async () => (await developerAccessToken(session, env)).accessToken);
  const start: SetupEvalScorecard = { version: 1, date: new Date().toISOString(), meaning: SCORECARD_MEANING, pass: selection.passKind, ceilingUsd, entries: [] };
  const write = cardWriter(out, start);
  process.stdout.write(`${SCORECARD_MEANING}\n`);
  const result = await runPass(api, selection.repos, REAL_CLOCK, {
    pollMs: 20_000, newRequestId: randomUUID, ceilingUsd,
    onEntry: (entries) => { write(entries); process.stdout.write(`${entryLine(entries.at(-1)!)}\n`); },
  });
  const card: SetupEvalScorecard = { ...start, entries: result.entries };
  const diff = diffScorecards(previous, card);
  for (const line of [...summaryLines(card, result.spentUsd, selection.repos), ...diff.lines]) process.stdout.write(`${line}\n`);
  return diff.ok ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const values = parseCliValues(argv);
  const file = SetupEvalReposFileSchema.parse(JSON.parse(readFileSync("tests/setup-eval/repos.json", "utf8")));
  const forkOwner = values["fork-owner"];
  if (forkOwner === undefined || !/^[A-Za-z0-9-]{1,39}$/u.test(forkOwner)) throw new Error("--fork-owner <account> is required (the account where the beta code-host app is installed)");
  const selection = selectRepos(file.repos, values);
  if (values.list !== true) return livePass(values, selection, forkOwner);
  for (const line of planLines(selection.repos, forkOwner)) process.stdout.write(`${line}\n`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`setup-eval: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
