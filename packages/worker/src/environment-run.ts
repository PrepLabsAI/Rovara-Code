// The Get ready session, worker side (SESSION-1): for each repository of the run, in order, read its own files and CI (the free scan), run the install lines the scan found, run each check once, use the AI only for
// what fails, prove the final install lines on a clean copy, and report ONE row per repository to the broker (`repo_result`). The to-dos, the order and the money are this module's, never the model's.
//
// What each part guarantees (each is a test):
//   - a repository whose scan is clean and whose lines pass costs $0 and opens no model session; a run with no AI set up still finishes every such repository;
//   - the AI starts only when an install line exits non-zero or a check exits 126 or 127 (not found); any other failing check is a recorded result, not a setup problem; a check over 600 s is recorded `slow`;
//   - an install line that changes a tracked file is undone (`git checkout`), that repository ends `limits: needs_code_change`, the others carry on;
//   - NO credential reaches any getting-ready container (the setup sandbox has no secret; the clone-only preparation applied no registry credential): a repository that needs one ends `needs_you` with an ask;
//   - `verified` is true only when the final install lines, run in a NEW sandbox on a NEW copy cloned at the pinned commit (the agent's sandbox removed first, a "fresh" one that shares its id or workspace refused), all exit 0;
//   - the AI spends at most the run's total and at most a per-repository cap (a cap, not a floor); a repository the run budget cannot reach ends `needs_you: run_budget_used`;
//   - sources are the BROKER's word (it re-reads the scan); this module reports lines as text only.
import { mkdir, mkdtemp, lstat, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { SETUP_AGENT_LIMITS_MAX, agentXError, type SetupAgentLimits } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { boundedReader, scanGuarded } from "@agentx/environment";
import { trackedPathsOf } from "./setup-citations.js";
import type { ModelPrice } from "./setup-agent-price.js";
import type { SetupAgentRepository, TrackedFilesVerdict, setupAgentSessionParts } from "./setup-agent.js";
import { assertCommitsMatch, setupRepositoriesOf, type SetupCommits, type SetupManifestRepository } from "./setup-agent-run.js";
import type { createEnvironmentTools, NotedAsk } from "./environment-tools.js";
import { createRunContext, type RunContext } from "./environment-run-context.js";
import { runRepo } from "./environment-run-repo.js";
import type { PiSessionHandle } from "./pi-session.js";
import type { RunNetwork } from "./setup-network.js";
import type { TaskSandbox } from "./task-sandbox.js";
import type { PiCacheRetention } from "./usage.js";

const exec = promisify(execFile);

/** How many repositories run at once. One for now: they share one serialized shell and one 20 GiB volume. */
export const REPO_PARALLEL = 1;

export interface EnvironmentRunPorts {
  startNetwork(): Promise<RunNetwork>;
  /** A setup sandbox on the run's network, mounting `rootPath`, named `id`. */
  createSandbox(network: RunNetwork, spec: { rootPath: string; id: string }): TaskSandbox;
  /** Opens the one model session of the run with the shell, file tools and typed tools; undefined: the AI is not set up (a repository that needs it ends `needs_you`). */
  openSession?: ((parts: ReturnType<typeof setupAgentSessionParts> & { extraTools: ReturnType<typeof createEnvironmentTools>["tools"] }) => Promise<PiSessionHandle>) | undefined;
  callback(body: unknown): Promise<unknown>;
  progress(message: string): Promise<void>;
  reportUsage?(payload: Record<string, unknown>): Promise<void>;
  register(control: { abort(): Promise<void>; steer(text: string): Promise<boolean>; streaming(): boolean }): () => void;
  /** The free scan of one repository's clone (`scanRepository` over its tracked files). */
  scanRepo(directory: string, repo: string, commit: string): Promise<ScanRepo>;
  /** A new clone of `repo` at `commit`, made from the run's own clone into `destination` (a folder that did not exist). Returns the new repository's directory. */
  copyRepo(source: string, commit: string, destination: string, repo: string): Promise<string>;
  /** Puts a repository's tracked files back to the commit (after an install line changed one). */
  restore(directory: string): Promise<void>;
  checkFiles?: (repositories: ReadonlyArray<SetupAgentRepository>) => Promise<TrackedFilesVerdict>;
  /** A folder for the clean copy, made beside (never inside) the run's workspace. */
  makeCopyRoot?: () => Promise<string>;
  removeCopyRoot?: (path: string) => Promise<void>;
  now?: () => number;
  /** How often the run says it is alive and sends its journal. Default 5 s. */
  tickMs?: number;
  modelStallMs?: number;
  abortConfirmMs?: number;
  stallTickMs?: number;
}

export interface EnvironmentRunInput {
  rootPath: string;
  operationId: string;
  limits: SetupAgentLimits;
  /** Undefined: the AI is not set up (no price): the run finishes the repositories that need no AI. */
  price: ModelPrice | undefined;
  repositories: readonly SetupManifestRepository[];
  commits: SetupCommits;
  environmentRun: { reason: "first" | "again"; repos: ReadonlyArray<{ repo: string; startedFrom: "record" | "scan" | "none" }> };
  cacheRetention?: PiCacheRetention | undefined;
  ports: EnvironmentRunPorts;
}

export interface EnvironmentRunResult { workflowMode: "SETUP_AGENT"; environmentRunSummary: { stop: "done" | "budget_used" | "time_used" | "infrastructure" | "changed_repository_files"; cannot?: string } }

/** One repository's row as the worker reports it (the broker adds the sources and reads it again strictly). */
export interface SessionRow {
  outcome: "ok" | "limits" | "needs_you" | "failed"; reason?: string | undefined;
  install: Array<{ text: string }>;
  checks: Array<{ id: string; label: string; text: string; kind?: string | undefined; result?: { status: "passed" | "failed" | "slow"; seconds: number } }>;
  asks: NotedAsk[]; verified: boolean; aiCents: number; notes: string[]; startedFrom: "scan" | "none";
  noAutomatedTests?: { looked: string[] };
}

export async function runEnvironmentSession(input: EnvironmentRunInput): Promise<EnvironmentRunResult> {
  assertCommitsMatch(input.repositories, input.commits);
  const repositories = setupRepositoriesOf(input.rootPath, input.repositories);
  const planned = input.environmentRun.repos.map((entry) => repositories.find((repository) => repository.name === entry.repo)).filter((repository): repository is SetupAgentRepository => repository !== undefined);
  if (planned.length === 0) throw agentXError("CONFIG_INVALID", "a Get ready run needs a prepared repository");
  const ctx = await createRunContext(input);
  const heartbeat = startHeartbeat(ctx);
  try {
    await input.ports.progress("Getting ready started.");
    const reported = await runPlanned(ctx, planned);
    if (!ctx.state.cancelled) await reportUnreached(ctx, planned.filter((repository) => !reported.has(repository.name)));
  } finally {
    await teardown(ctx, heartbeat);
  }
  return { workflowMode: "SETUP_AGENT", environmentRunSummary: { stop: endWord(ctx) } };
}

/** Every repository in order, one row each, sent as it finishes (so a stopped run keeps the finished ones). */
async function runPlanned(ctx: RunContext, planned: readonly SetupAgentRepository[]): Promise<Set<string>> {
  const reported = new Set<string>();
  for (let index = 0; index < planned.length; index += REPO_PARALLEL) {
    const repository = planned[index]!;
    if (ctx.over()) break;
    await ctx.input.ports.progress(`Looking at ${repository.name}.`).catch(() => undefined);
    ctx.hostsOfRepo.length = 0;
    const row = await runRepo(ctx, repository);
    await talk(ctx);
    // A row that cannot be sent is lost; the run reads that repository as not finished.
    await ctx.input.ports.callback({ kind: "repo_result", repo: repository.name, commit: repository.resolvedCommit!, ...row }).then(() => reported.add(repository.name), () => undefined);
  }
  return reported;
}

/** A repository the run could not reach (its time or AI budget used) is told to the person, one row each. */
async function reportUnreached(ctx: RunContext, unreached: readonly SetupAgentRepository[]): Promise<void> {
  if (unreached.length === 0 || !ctx.over()) return;
  for (const repository of unreached) {
    await ctx.input.ports.callback({
      kind: "repo_result", repo: repository.name, commit: repository.resolvedCommit!, startedFrom: "none", outcome: "needs_you", reason: "run_budget_used", install: [], checks: [], verified: false, asks: [], aiCents: 0,
      notes: ["The run used up its AI budget or its time before it reached this repository. Run Get ready again to continue."],
    }).catch(() => undefined);
  }
}

/** How the run ends: a stop or stall is `infrastructure`; running out of time or AI budget still finished what it could, so it is `done`. */
function endWord(ctx: RunContext): EnvironmentRunResult["environmentRunSummary"]["stop"] {
  const word = ctx.governor.ended();
  if (ctx.state.cancelled || word === "infrastructure") return "infrastructure";
  return word === "changed_repository_files" ? word : "done";
}

// ---- the run's talk with the broker: the journal, the websites it could not reach, and "I am still here"

function startHeartbeat(ctx: RunContext): ReturnType<typeof setInterval> {
  const timer = setInterval(() => { void talk(ctx); }, ctx.input.ports.tickMs ?? 5_000);
  timer.unref?.();
  ctx.unregister = ctx.input.ports.register({
    abort: async () => { ctx.state.cancelled = true; ctx.governor.stop("infrastructure"); await ctx.state.session?.abort().catch(() => undefined); },
    steer: async () => false, streaming: () => ctx.state.session?.isStreaming?.() === true,
  });
  return timer;
}

const talking = new WeakSet<RunContext>();
async function talk(ctx: RunContext): Promise<void> {
  if (talking.has(ctx)) return;
  talking.add(ctx);
  try {
    await sendJournal(ctx);
    await ctx.input.ports.callback({ kind: "alive" });
  } catch { /* kept for the next beat */ } finally { talking.delete(ctx); }
}

async function sendJournal(ctx: RunContext): Promise<void> {
  const seen = ctx.seenHosts;
  while (ctx.pending.length > 0) {
    const batch = ctx.pending.slice(0, 20);
    await ctx.input.ports.callback({ kind: "journal", entries: batch });
    ctx.pending.splice(0, batch.length);
    for (const host of batch.flatMap((entry) => entry.blockedHosts.map((name) => ({ name, n: entry.n })))) {
      if (seen.has(host.name)) continue;
      seen.add(host.name); ctx.hostsOfRepo.push(host.name);
      if (ctx.governor.requestHost(host.name) === "new") await ctx.input.ports.callback({ kind: "host", host: host.name, journalN: host.n }).catch(() => undefined);
    }
  }
}

async function teardown(ctx: RunContext, heartbeat: ReturnType<typeof setInterval>): Promise<void> {
  clearInterval(heartbeat);
  ctx.governor.dispose();
  ctx.watchdog.dispose();
  ctx.state.unsubscribe?.();
  ctx.unregister?.();
  await talk(ctx);
  await ctx.usage.finish(ctx.state.session, { cancelled: ctx.state.cancelled, failed: false }).catch(() => undefined);
  ctx.state.session?.dispose();
  await ctx.state.sandbox?.dispose().catch(() => undefined);
  await ctx.network.stop().catch(() => undefined);
}

/** Makes a folder beside the workspace for the clean copy. Exported for the production ports. */
export async function defaultCopyRoot(rootPath: string): Promise<string> {
  const parent = dirname(resolve(rootPath));
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent === "/" ? tmpdir() : parent, ".verify-"));
}

/** The production way to clone the pinned commit into the clean copy: `git clone` from the run's own clone (no network), then the exact commit. */
export async function cloneAtCommit(source: string, commit: string, destination: string, repo: string): Promise<string> {
  const directory = join(destination, repo);
  const env = { PATH: process.env["PATH"] ?? "", HOME: destination, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  await exec("git", ["clone", "--quiet", "--no-hardlinks", "--no-checkout", source, directory], { env, timeout: 300_000 });
  await exec("git", ["-C", directory, "checkout", "--quiet", "--detach", commit], { env, timeout: 300_000 });
  return directory;
}

export async function restoreTracked(directory: string): Promise<void> {
  await exec("git", ["-C", directory, "checkout", "--quiet", "--", "."], { env: { PATH: process.env["PATH"] ?? "", GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000 });
}

export const ENVIRONMENT_RUN_LIMITS = (budgetCents: number): SetupAgentLimits => ({ commands: SETUP_AGENT_LIMITS_MAX.commands, sameStepTries: 3, wallClockMin: 45, budgetCents, hostAsks: 5 });


/** The production scan of a clone: its tracked files (git, at the pinned commit) through the bounded reader and the guarded thread. A file that is a link or too big is never read. */
export async function scanClone(directory: string, repo: string, commit: string): Promise<ScanRepo> {
  const tracked = (await trackedPathsOf([{ name: repo, directory, resolvedCommit: commit }])).get(repo) ?? new Set<string>();
  const bounded = boundedReader([...tracked], async (path) => {
    const full = join(directory, path);
    const info = await lstat(full).catch(() => undefined);
    return info?.isFile() === true && info.size <= 256 * 1024 ? readFile(full, "utf8").catch(() => undefined) : undefined;
  });
  return scanGuarded(bounded.reader, { repo, commit });
}
