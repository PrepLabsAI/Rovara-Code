// The Get ready session, worker side (SESSION-1): for each repository of the run, in order, read its own files and CI (the free scan), run the install lines the scan found, run each check once, use the AI only for
// what fails, prove the final install lines on a clean copy, and report ONE row per repository to the broker (`repo_result`). The to-dos, the order and the money are this module's, never the model's.
//
// What each part guarantees (each is a test):
//   - a repository whose scan is clean and whose lines pass costs $0 and opens no model session; a run with no AI set up still finishes every such repository;
//   - the AI starts only when an install line exits non-zero or a check exits 126 or 127 (not found); any other failing check is a recorded result, not a setup problem; a check over 600 s is recorded `slow`;
//   - an install line that changes a tracked file is undone (`git checkout`), that repository ends `limits: needs_code_change`, the others carry on;
//   - NO credential reaches any getting-ready container (the setup sandbox has no secret). The company's package token is used only by the clone-only preparation's own install step (private-install.ts, the same one a task's
//     preparation runs: an isolated container, the token on a short-lived tmpfs file, removed after), which leaves the private packages in the workspace's cache; the install lines then run offline from it. A repository that
//     needs a token the company has not stored ends `needs_you` with an ask, and the AI is not used for it;
//   - `verified` is true only when the final install lines, run in a NEW sandbox on a NEW copy cloned at the pinned commit (the agent's sandbox removed first, a "fresh" one that shares its id or workspace refused), all exit 0;
//   - the AI spends at most the run's total and at most a per-repository cap (a cap, not a floor); a repository the run budget cannot reach ends `needs_you: run_budget_used`;
//   - sources are the BROKER's word (it re-reads the scan); this module reports lines as text only.
import { relative } from "node:path";
import { SETUP_AGENT_LIMITS_MAX, agentXError, type PrivateInstallSkip, type SetupAgentLimits, type SetupTestSummary, type TaskDependencyPlan, type TestServicesUsageRecord } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { scanGuarded, type AppStartCandidate } from "@agentx/environment";
import { trackedReader, type AppStartFact } from "./environment-run-app.js";
import type { ModelPrice } from "./model-price.js";
import type { SetupAgentRepository, TrackedFilesVerdict, setupAgentSessionParts } from "./sandbox-shell.js";
import { assertCommitsMatch, setupRepositoriesOf, type SetupCommits, type SetupManifestRepository } from "./environment-manifest.js";
import type { createEnvironmentTools, NotedAsk } from "./environment-tools.js";
import { createRunContext, type RunContext } from "./environment-run-context.js";
import { runRepo } from "./environment-run-repo.js";
import { packageKeysBeforeInstall } from "./package-key-files.js";
import { toolchainLookIn, toolchainUsedIn } from "./runtime-select.js";
import { wrapperRefusalsIn } from "./proof-tools.js";
import type { PromptLocationItem } from "./environment-run-locations.js";
import type { SetupJournalEntry } from "@agentx/contracts";
import type { PiSessionHandle } from "./pi-session.js";
import type { EnvironmentTestServicesPort } from "./environment-run-services.js";
import type { RunNetwork } from "./setup-network.js";
import type { TaskSandbox } from "./task-sandbox.js";
import type { PiCacheRetention } from "./usage.js";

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
  register(control: { abort(): Promise<void>; steer(text: string): Promise<boolean | "held" | "full">; streaming(): boolean }): () => void;
  /** The knowledge, rules and tool-server places the repositories' own files name (plain code, no AI). Absent: none are looked for. */
  locations?: (repositories: ReadonlyArray<{ name: string; path: string }>) => Promise<ReadonlyArray<PromptLocationItem>>;
  /** The free scan of one repository's clone (`scanRepository` over its tracked files). */
  scanRepo(directory: string, repo: string, commit: string): Promise<ScanRepo>;
  /** N3: the repository's own start for its top folder (`appStartOfClone`), read before any command ran. Absent: the app is not started and the row carries no `app`. */
  appStart?: ((directory: string, repo: string, commit: string) => Promise<AppStartCandidate | undefined>) | undefined;
  /** GET READY LOCAL AWS: starts a repository's test services for its test check (environment-run-services.ts). Absent (a worker that cannot): every check runs as it always did, whatever the run's plan says. */
  testServices?: EnvironmentTestServicesPort | undefined;
  /** The trusted copies of each repository's `.git`, taken before the first command ran (the sandbox can write the repositories' own `.git`, so the clean copy is never made from them). `dispose` removes them. */
  trustedCopy: { make(directory: string, name: string): Promise<string>; /** The preparation's package cache, copied before the first command ran; undefined when there is none. */ cache?(root: string): Promise<string | undefined>; dispose(): Promise<void> };
  /** A new clone of `repo` at `commit`, made from the TRUSTED git directory into `destination` (a folder that did not exist). Returns the new repository's directory. */
  copyRepo(trustedGitDir: string, commit: string, destination: string, repo: string): Promise<string>;
  /** Puts a repository's tracked files back to the commit (after an install line changed one). */
  restore(directory: string): Promise<void>;
  checkFiles?: (repositories: ReadonlyArray<SetupAgentRepository>) => Promise<TrackedFilesVerdict>;
  /** A folder for the clean copy, one the worker and Docker see at the same path and the agent's sandbox does not mount (`defaultCopyRoot`). */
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
  /** The image this machine runs on (the worker image it was launched with). Told to the broker at the start so each row says which image proved it; absent: not told. */
  image?: string | undefined;
  environmentRun: { reason: "first" | "again"; repos: ReadonlyArray<{ repo: string; startedFrom: "record" | "draft" | "scan" | "none" }>; note?: { text: string; sender: string } | undefined; /** GET READY LOCAL AWS: per repository, the pinned services its test check runs against (only for a worker that lists the feature). */ testServices?: ReadonlyArray<{ repo: string; dependencies: readonly TaskDependencyPlan[] }> | undefined };
  /** What the clone-only preparation's private install step recorded for each repository (the manifest's `privateInstall`): a repository naming GitHub Packages with no entry there was offered no package token. */
  privateInstall?: ReadonlyArray<{ repo: string; outcome?: string | undefined }> | undefined;
  /** The registry-token check stopped the preparation and it was set up again with no private package install (the manifest's `registryCheck`): a repository that names a private registry is read and edited, never installed or tested, and its row says why. */
  registryCheck?: PrivateInstallSkip | undefined;
  cacheRetention?: PiCacheRetention | undefined;
  ports: EnvironmentRunPorts;
}

export interface EnvironmentRunResult { workflowMode: "SETUP_AGENT"; environmentRunSummary: { stop: "done" | "budget_used" | "time_used" | "infrastructure" | "changed_repository_files"; cannot?: string; /** Messages kept for the AI that no repository needed (only when there were any). */ heldUnused?: number } }

/** One repository's row as the worker reports it (the broker adds the sources and reads it again strictly). */
export interface SessionRow {
  outcome: "ok" | "limits" | "needs_you" | "failed"; reason?: string | undefined;
  install: Array<{ text: string }>;
  checks: Array<{ id: string; label: string; text: string; kind?: string | undefined; result?: { status: "passed" | "failed" | "slow"; seconds: number }; /** M6a: the tests this check ran, from its own report (a claim; the broker checks it before a baseline is stored). */ tests?: SetupTestSummary }>;
  asks: NotedAsk[]; verified: boolean; aiCents: number; notes: string[]; startedFrom: "record" | "draft" | "scan" | "none";
  noAutomatedTests?: { looked: string[] };
  /** N3: the start the run saw answer 2xx on the clean copy (only on a verified row). */
  app?: AppStartFact;
  /** Why the app was not started when the repository's declared seed step failed (only on a verified row). */
  appFailure?: string;
  /** PR-5: the tool versions the run's commands used for the repository's top folder, by tool (`{ node: "24" }`); only tools the repository's files name. */
  toolchain?: Record<string, string>;
  /** GET READY LOCAL AWS: what the repository's test services did (only a repository whose test check ran against them, or whose start failed). */
  testServicesUsage?: TestServicesUsageRecord;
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
    // Best effort: an older broker does not know the kind and refuses it, and the run goes on (its rows then carry no image, so a Continue runs them again).
    if (input.image !== undefined) await input.ports.callback({ kind: "image", image: input.image }).catch(() => undefined);
    await readBeforeAnyCommand(ctx, planned);
    const reported = await runPlanned(ctx, planned);
    if (!ctx.state.cancelled) await reportUnreached(ctx, planned.filter((repository) => !reported.has(repository.name)));
  } finally {
    await teardown(ctx, heartbeat);
  }
  const heldUnused = ctx.notes.unused();
  return { workflowMode: "SETUP_AGENT", environmentRunSummary: { stop: endWord(ctx), ...(heldUnused === 0 ? {} : { heldUnused }) } };
}

/**
 * Before the FIRST command of the run: the free scan of every repository, which private registries it names and whether it needs a package token (no install is tried for one that does), a trusted copy of each one's `.git`, and a trusted copy of the preparation's package cache. After a command
 * ran, any repository's files and `.git` and the cache may have been changed by customer code (the sandbox mounts the whole workspace), so nothing is read from them again: the scans are these, and the clean copy is
 * made from the trusted copies.
 */
async function readBeforeAnyCommand(ctx: RunContext, planned: readonly SetupAgentRepository[]): Promise<void> {
  ctx.cacheSnapshot.path = await ctx.input.ports.trustedCopy.cache?.(ctx.input.rootPath).catch(() => undefined);
  for (const repository of planned) {
    ctx.packageKeys.set(repository.name, await packageKeysBeforeInstall({ repositoryRoot: repository.directory, repo: repository.name, recorded: ctx.input.privateInstall?.find((entry) => entry.repo === repository.name) }));
    ctx.scans.set(repository.name, await ctx.input.ports.scanRepo(repository.directory, repository.name, repository.resolvedCommit!));
    // N3: read with the same trust as the scan (before any command, so no customer code has touched the files); best effort, never a reason to fail the repository.
    ctx.appStarts.set(repository.name, await ctx.input.ports.appStart?.(repository.directory, repository.name, repository.resolvedCommit!).catch(() => undefined));
    // PR-5: the versions its commands will run with, read the way the commands read them (runtime-select.ts), before any command touched the files; best effort.
    ctx.toolchains.set(repository.name, await toolchainUsedIn(repository.directory).catch(() => ({})));
    // The same decision a proof check makes for it (the image's and the tool store's tools only): a repository whose checks could never run offline is not "ready" (best effort; a read that fails says nothing).
    // Gradle and Maven wrappers too (beta trial 4): the distribution a wrapper names is provided here as a check would have it (installed into the tool store), so one that cannot be had is "works with limits" now, not a stopped task later.
    const look = await toolchainLookIn(repository.directory).catch(() => undefined);
    ctx.toolchainRefusals.set(repository.name, [...new Set([...(look?.refusals ?? []), ...await wrapperRefusalsIn(repository.directory).catch(() => [])])]);
    if (look !== undefined) ctx.toolchainRefusers.set(repository.name, look.refuse);
    await ctx.input.ports.trustedCopy.make(repository.directory, repository.name).then((path) => { ctx.trusted.set(repository.name, path); }, () => undefined);
  }
  await reportLocations(ctx, planned);
}

/** What the repositories' files name for every task's prompt, sent once and best effort, before any command ran. The run only FINDS them: nothing here writes them anywhere. */
async function reportLocations(ctx: RunContext, planned: readonly SetupAgentRepository[]): Promise<void> {
  const items = await ctx.input.ports.locations?.(planned.map((repository) => ({ name: repository.name, path: relative(ctx.input.rootPath, repository.directory) }))).catch(() => undefined);
  if (items !== undefined && items.length > 0) await ctx.input.ports.callback({ kind: "locations", items }).catch(() => undefined);
}

/** Every repository in order, one row each, sent as it finishes (so a stopped run keeps the finished ones). */
async function runPlanned(ctx: RunContext, plannedInOrder: readonly SetupAgentRepository[]): Promise<Set<string>> {
  const reported = new Set<string>();
  // A repository that waits for a package token costs no command, so its row goes first: a long check in another repository can never leave it "not started".
  const waits = (repository: SetupAgentRepository): boolean => ctx.packageKeys.get(repository.name)?.untested !== undefined;
  const planned = [...plannedInOrder.filter(waits), ...plannedInOrder.filter((repository) => !waits(repository))];
  for (let index = 0; index < planned.length; index += REPO_PARALLEL) {
    const repository = planned[index]!;
    if (ctx.over()) break;
    await ctx.input.ports.progress(`Looking at ${repository.name}.`).catch(() => undefined);
    ctx.hostsOfRepo.length = 0;
    ctx.state.repo = repository.name;
    const row = await runRepo(ctx, repository);
    // A repository that was running when a person pressed Stop is not finished: no row (it reads as not started).
    if (ctx.state.cancelled) break;
    await talk(ctx);
    // A row that cannot be sent is lost; the run reads that repository as not finished.
    await sendRow(ctx, repository, row).then(() => reported.add(repository.name), () => undefined);
  }
  return reported;
}

/** What a repository says when the broker refused its row (a row is never dropped quietly: the person sees the repository did not finish, and presses Continue). Fixed words, no repository text. */
export const ROW_REFUSED_NOTE = "Rovara could not record this repository's result. Press Continue to run it again.";

/** One row to the broker. A broker one release older reads an ask strictly and refuses the package-token members (`scopes`, `detail`): the row is then sent again without them. A row the broker still refuses is replaced by a fixed fallback row, so the repository reads "needs you" and not "not started". */
async function sendRow(ctx: RunContext, repository: SetupAgentRepository, row: SessionRow): Promise<unknown> {
  const send = (body: Record<string, unknown>) => ctx.input.ports.callback({ kind: "repo_result", repo: repository.name, commit: repository.resolvedCommit!, ...body });
  const fallback = () => send({ startedFrom: row.startedFrom, outcome: "needs_you", reason: "needs_choice", install: [], checks: [], verified: false, asks: [], aiCents: row.aiCents, notes: [ROW_REFUSED_NOTE] });
  // A broker one release older reads the row strictly and refuses what a later release added. The row is sent again with each newer member left out, one more at a time and cumulatively, each step only when the row carries that member:
  // PR-5 the versions used (`toolchain`; the profile then shows the versions as written), N3 the app start (`app`; the profile keeps Run-the-app missing, as it was), M6a the `tests` of a check (no baseline is stored then, and nothing else changes), then the package-token members of an ask. Then the refused-row note.
  const steps: Array<(body: SessionRow) => SessionRow> = [];
  // GET READY LOCAL AWS: the usage record is the newest member; a broker one release older refuses it, and the row is sent again without it.
  if (row.testServicesUsage !== undefined) steps.unshift(({ testServicesUsage: _usage, ...rest }) => { void _usage; return rest; });
  if (row.toolchain !== undefined) steps.push(({ toolchain: _toolchain, ...rest }) => { void _toolchain; return rest; });
  if (row.app !== undefined) steps.push(({ app: _app, ...rest }) => { void _app; return rest; });
  if (row.checks.some((check) => check.tests !== undefined)) steps.push((body) => ({ ...body, checks: body.checks.map(({ tests, ...rest }) => { void tests; return rest; }) }));
  if (row.asks.some((ask) => ask.detail !== undefined || ask.scopes !== undefined)) steps.push((body) => ({ ...body, asks: body.asks.map(({ scopes, detail, ...rest }) => { void scopes; void detail; return rest; }) }));
  let attempt: Promise<unknown> = send({ ...row });
  let narrower = row;
  for (const step of steps) {
    narrower = step(narrower);
    const body = narrower;
    attempt = attempt.catch(() => send({ ...body }));
  }
  return attempt.catch(fallback);
}

/** A repository the run could not reach (its time or AI budget used) is told to the person, one row each. */
async function reportUnreached(ctx: RunContext, unreached: readonly SetupAgentRepository[]): Promise<void> {
  if (unreached.length === 0 || !ctx.over()) return;
  for (const repository of unreached) {
    await ctx.input.ports.callback({
      kind: "repo_result", repo: repository.name, commit: repository.resolvedCommit!, startedFrom: "none", outcome: "needs_you", reason: "run_budget_used", install: [], checks: [], verified: false, asks: [], aiCents: 0,
      notes: ["The run used up its AI budget or its time before it reached this repository. Press Continue."],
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
    abort: async () => { ctx.state.cancelled = true; ctx.governor.stop("infrastructure"); await ctx.state.servicesAbort?.().catch(() => undefined); await ctx.state.session?.abort().catch(() => undefined); },
    steer: (text) => giveToRun(ctx, text), streaming: () => !ctx.state.cancelled,
  });
  return timer;
}

/**
 * A person's message to the run (already framed: who sent it and what it can and cannot do). While the AI works on a repository it goes to that session, which delivers it before its next model call. Any other time
 * (the free steps, between repositories, no AI needed so far) it is HELD, whole, for the next AI prompt, so a message never starts the AI on a repository that passes by itself; `full` when the run already holds all it keeps.
 */
async function giveToRun(ctx: RunContext, framed: string): Promise<boolean | "held" | "full"> {
  const session = ctx.state.session;
  if (session?.isStreaming?.() === true && session.steer !== undefined) { await session.steer(framed); return true; }
  return ctx.notes.hold(framed);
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
    await sendBatch(ctx, batch);
    ctx.pending.splice(0, batch.length);
    for (const host of batch.flatMap((entry) => entry.blockedHosts.map((name) => ({ name, n: entry.n })))) {
      if (seen.has(host.name)) continue;
      seen.add(host.name); ctx.hostsOfRepo.push(host.name);
      if (ctx.governor.requestHost(host.name) === "new") await ctx.input.ports.callback({ kind: "host", host: host.name, journalN: host.n }).catch(() => undefined);
    }
  }
}

const withoutRepo = (entries: readonly SetupJournalEntry[]): SetupJournalEntry[] => entries.map((entry) => { const { repo, ...rest } = entry; void repo; return rest; });

/**
 * One batch of the journal. Each command says which repository it ran in (`repo`). A broker one release older reads an entry strictly and refuses one that carries it, and says how many it refused: then the entries it refused
 * are sent again without `repo`, and the rest of this run's commands leave it out, so the Terminal still has every command (only ungrouped).
 */
async function sendBatch(ctx: RunContext, batch: readonly SetupJournalEntry[]): Promise<void> {
  const call = async (entries: readonly SetupJournalEntry[]) => (await ctx.input.ports.callback({ kind: "journal", entries })) as { refused?: unknown } | undefined;
  const first = await call(ctx.state.plainJournal === true ? withoutRepo(batch) : batch);
  if (ctx.state.plainJournal === true || typeof first?.refused !== "number" || first.refused <= 0 || !batch.some((entry) => entry.repo !== undefined)) return;
  ctx.state.plainJournal = true;
  await call(withoutRepo(batch));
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
  await ctx.input.ports.trustedCopy.dispose().catch(() => undefined);
  await ctx.network.stop().catch(() => undefined);
}

export const ENVIRONMENT_RUN_LIMITS = (budgetCents: number): SetupAgentLimits => ({ commands: SETUP_AGENT_LIMITS_MAX.commands, sameStepTries: 3, wallClockMin: 45, budgetCents, hostAsks: 5 });


/** The production scan of a clone: its tracked files (git, at the pinned commit) through the bounded reader and the guarded thread. A file that is a link or too big is never read. */
export async function scanClone(directory: string, repo: string, commit: string): Promise<ScanRepo> {
  const bounded = await trackedReader(directory, repo, commit);
  return scanGuarded(bounded.reader, { repo, commit });
}
