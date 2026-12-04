// "Test the tests" on its own (owner design 2026-12-03): plants at most 8 small mistakes in the lines a change touched, runs the tests that belong to those files (else the project's test command) on a fresh copy for each,
// and says which mistakes no test noticed. It is exit-code only: a planted mistake is caught when a test command exits non-zero, and survives when every command exits zero. No test report, stdout or stderr is read, so it
// works for any stack whose files the operators can change at text level (comparison, boolean, arithmetic, boundary constants, return values; Python, TypeScript/JavaScript and Go).
//
// It reuses the planner (contracts `planMutants`, with `extended`) and the copy helpers of the older, report-based engine (mutation-restore.ts): the candidate is never written, each planted mistake gets its own fresh hard-link-free
// copy, and the candidate is read again at the end to prove nothing changed. A runner is made for each copy by the caller (`runners`): it must run commands in THAT copy only, never in the candidate.
//
// Never throws for an ordinary refusal: every way of not running ends as a fixed word (`MUTATION_WORDS`) so the pull request can say why. A runner that could not confirm a stop is the one exception: it is rethrown unchanged, as
// the caller must treat the workspace as unsafe.
import { mkdtemp, realpath, rmdir } from "node:fs/promises";
import { transform, type Loader } from "esbuild";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import {
  MUTATION_AUTO_MAX_MUTANTS, MUTATION_AUTO_RUN_MS, MUTATION_AUTO_TOTAL_MS, MUTATION_ADDED_TEXT_MAX, isMutationAssertionLine, isMutationCodeLine, isMutationCodePath, isMutationTestPath,
  mutationLanguageOf, mutationLimits, mutationPathRefused, planMutants, type MutationChangeFile, type MutationFileLanguage, type MutationLines, type ProjectCommand, type SpotMutant, type MUTATION_WORDS,
} from "@agentx/contracts";
import { withIsolatedGit } from "../isolated-git.js";
import type { CheckRunners } from "./checks.js";
import { candidateChanges, type CandidateChange } from "./diff.js";
import { MutationCopyTooLarge, createMutationCopy, discardMutationCopy, readMutationSource, snapshotCandidate, writeScratchMutant, type CandidateSnapshot } from "./mutation-restore.js";

/** A repository of the candidate: where it is, and the commit and tree the diff is read between. */
export interface AutoMutationRepository { directory: string; startCommit: string; candidateTreeSha: string }

export interface AutoMutationInput {
  repositories: readonly AutoMutationRepository[];
  /** The approved test commands, per repository (same order): `cwd` is relative to the repository (the copy), never the workspace. */
  commands: ReadonlyArray<readonly ProjectCommand[]>;
  /** A runner bound to ONE copy (never the candidate): a command's `cwd` is relative to that copy. */
  runners(copyDirectory: string, repositoryIndex: number): CheckRunners;
  /** A task-owned folder outside every repository (the caller owns reclaiming it after a timeout). */
  scratchRoot: string;
  seed: string;
  signal?: AbortSignal;
  clock?: () => number;
  /** The whole run's cap and one test run's cap (milliseconds). Held to the module's own caps. */
  totalMs?: number;
  runMs?: number;
}

export type AutoMutationReason = Exclude<keyof typeof MUTATION_WORDS, "off" | "lowRisk" | "noBudget" | "workerOld">;
export interface AutoMutationSurvivor { path: string; line: number; operator: SpotMutant["operator"]; original: string; replacement: string }
export interface AutoMutationResult {
  /** At least one planted mistake gave a usable result and the candidate was proven unchanged. */
  ran: boolean;
  reason?: AutoMutationReason;
  caught: number;
  counted: number;
  survivors: AutoMutationSurvivor[];
  /** The candidate was read again and was exactly as it started, and no stop went unconfirmed. */
  trustedAfter: boolean;
}

class OutOfTime extends Error {}
const isUnconfirmed = (error: unknown): boolean => error instanceof Error && (error.name === "RunnerKillUnconfirmedError" || error.constructor.name === "RunnerKillUnconfirmedError");
const notRun = (reason: AutoMutationReason): AutoMutationResult => ({ ran: false, reason, caught: 0, counted: 0, survivors: [], trustedAfter: true });

// ---- the changed lines, as the decision and the planner read them

/** The text of lines `first..last` (1-based, inclusive) of `text`. */
const linesOf = (lines: readonly string[], first: number, last: number): string[] => lines.slice(Math.max(0, first - 1), Math.max(0, last));

/** The candidate's own file bytes at the pinned tree, decoded as UTF-8 text, or undefined (missing, too large, not text). */
async function pinnedText(repository: AutoMutationRepository, path: string, cap: number): Promise<string | undefined> {
  try {
    const bytes = await withIsolatedGit(repository.directory, "read", (git) => git.bytes(["cat-file", "blob", `${repository.candidateTreeSha}:${path}`], { index: "none", maxBuffer: cap, timeout: 10_000 }));
    if (bytes.byteLength > cap) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch { return undefined; }
}

/**
 * What the decision needs from the diff, read from the candidate's own pinned files (never the agent's account): per changed file, the added code lines, the added assertion lines (test files) and the added text for the risky-area
 * read. Bounded: at most 200 files, 1 MiB each. A repository whose diff cannot be read contributes nothing (the decision then rests on the other facts).
 */
export async function readMutationFacts(repositories: readonly AutoMutationRepository[]): Promise<MutationChangeFile[]> {
  const files: MutationChangeFile[] = [];
  for (const repository of repositories) {
    for (const change of await changesOf(repository)) {
      if (files.length >= 200) return files;
      const fact = await factOf(repository, change);
      if (fact !== undefined) files.push(fact);
    }
  }
  return files;
}

/** The changes of one repository's candidate, or none when its diff cannot be read. */
async function changesOf(repository: AutoMutationRepository): Promise<CandidateChange[]> {
  try { return await candidateChanges({ directory: repository.directory, baseCommitSha: repository.startCommit, treeSha: repository.candidateTreeSha }, { exactLines: true }); } catch { return []; }
}

/** One changed file's facts (undefined for a deleted file, a file with no changed lines, a refused path or a file that does not read as text). */
async function factOf(repository: AutoMutationRepository, change: CandidateChange): Promise<MutationChangeFile | undefined> {
  if (change.status !== "ADDED" && change.status !== "MODIFIED" || change.hunks.length === 0 || mutationPathRefused(change.path)) return undefined;
  const text = await pinnedText(repository, change.path, 1024 * 1024);
  if (text === undefined) return undefined;
  const all = text.split("\n");
  const added = change.hunks.flatMap(([first, last]) => linesOf(all, first, last));
  const test = isMutationTestPath(change.path);
  return {
    path: change.path,
    addedCodeLines: isMutationCodePath(change.path) && !test ? added.filter(isMutationCodeLine).length : 0,
    addedAssertions: test ? added.filter(isMutationAssertionLine).length : 0,
    ...(test ? {} : { addedText: added.join("\n").slice(0, MUTATION_ADDED_TEXT_MAX) }),
  };
}

// ---- which tests belong to the changed files

const PATH_WORD = /^[A-Za-z0-9_@.+/-]+$/u;
const baseNameOf = (path: string): string => (path.split("/").at(-1) ?? path).replace(/\.[^.]+$/u, "");
/** The module name a test file would use for `file`: its base name, without a test suffix ("foo.test" never matches itself). */
const IMPORT_LINE = /\b(?:import|from|require|use|include)\b/u;

/**
 * The tracked test files that belong to the changed source files: a test whose own name carries the source's name (`foo.test.ts`, `test_foo.py`, `foo_test.go`), or whose imports mention it. The changed test files themselves
 * are always in. Undefined when none is found, which means "run the whole command", never "run nothing". Bounded: 400 test files read, 256 KiB each.
 */
export async function relatedTestFiles(repository: AutoMutationRepository, changedPaths: readonly string[], checkpoint: () => void): Promise<string[] | undefined> {
  const tracked = await trackedFiles(repository);
  if (tracked === undefined) return undefined;
  const tests = tracked.filter((path) => isMutationTestPath(path) && PATH_WORD.test(path) && !path.startsWith("-"));
  const sources = changedPaths.filter((path) => !isMutationTestPath(path));
  const related = new Set(changedPaths.filter((path) => isMutationTestPath(path) && tests.includes(path)));
  const names = [...new Set(sources.map(baseNameOf).filter((name) => name.length >= 3))];
  if (names.length === 0 && related.size === 0) return undefined;
  const patterns = names.map((name) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![A-Za-z0-9_])`, "u"));
  let read = 0;
  for (const test of tests) {
    if (related.has(test)) continue;
    const lower = test.toLowerCase();
    if (names.some((name) => lower.includes(name.toLowerCase()))) { related.add(test); continue; }
    if (read >= 400) continue;
    read += 1;
    if (await importsAny(repository, test, patterns, checkpoint)) related.add(test);
  }
  return related.size === 0 ? undefined : [...related].sort();
}

/** Every tracked path of the candidate's tree, or undefined when the tree cannot be listed. */
async function trackedFiles(repository: AutoMutationRepository): Promise<string[] | undefined> {
  try {
    return (await withIsolatedGit(repository.directory, "read", (git) => git.text(["ls-tree", "-r", "--name-only", "-z", repository.candidateTreeSha], { index: "none", maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }))).split("\0").filter(Boolean);
  } catch { return undefined; }
}

/** Whether an import line of a test file mentions one of the changed modules. A file that cannot be read mentions none. */
async function importsAny(repository: AutoMutationRepository, test: string, patterns: readonly RegExp[], checkpoint: () => void): Promise<boolean> {
  checkpoint();
  let text: string;
  try { text = await readMutationSource(repository.directory, test, 256 * 1024, checkpoint); } catch { return false; }
  return text.split("\n").some((line) => IMPORT_LINE.test(line) && patterns.some((pattern) => pattern.test(line)));
}

type RunnerKind = "vitest" | "jest" | "pytest" | "go";
function runnerKindOf(command: ProjectCommand): RunnerKind | undefined {
  const words = [command.executable, ...command.args];
  const at = (index: number) => words[index];
  for (let head = 0; head < Math.min(3, words.length); head += 1) {
    if (at(head) === "vitest") return "vitest";
    if (at(head) === "jest") return "jest";
    if (at(head) === "pytest") return "pytest";
    if ((at(head) === "python" || at(head) === "python3") && at(head + 1) === "-m" && at(head + 2) === "pytest") return "pytest";
    if (at(head) === "go" && at(head + 1) === "test") return "go";
  }
  return undefined;
}

/**
 * The command narrowed to the related test files, for a runner whose arguments are known (vitest, jest, pytest, go test): the files are added as plain arguments (no shell). A package-manager script (`npm test`) or any other
 * runner is not rewritten: undefined, and the whole command runs. Files must live under the command's own working directory.
 */
export function scopedTestCommand(command: ProjectCommand, tests: readonly string[]): ProjectCommand | undefined {
  const kind = runnerKindOf(command);
  if (kind === undefined || tests.length === 0 || command.args.some((arg) => arg === "--")) return undefined;
  const base = command.cwd === "." || command.cwd === "" ? "" : `${command.cwd.replace(/\/+$/u, "")}/`;
  const inside = tests.filter((path) => base === "" || path.startsWith(base)).map((path) => path.slice(base.length));
  if (inside.length === 0 || inside.length > 200 || !inside.every((path) => PATH_WORD.test(path) && !path.startsWith("-"))) return undefined;
  if (kind === "go") {
    const dirs = [...new Set(inside.map((path) => { const dir = path.split("/").slice(0, -1).join("/"); return dir === "" ? "." : `./${dir}`; }))];
    const kept = command.args.filter((arg) => arg !== "./..." && !/^\.\/[A-Za-z0-9_@.+/-]+(?:\/\.\.\.)?$/u.test(arg));
    return { ...command, args: [...kept, ...dirs] };
  }
  return { ...command, args: [...command.args, ...inside] };
}

// ---- running one command on one copy

async function runOnce(runners: CheckRunners, command: ProjectCommand, ms: number, parent: AbortSignal): Promise<"zero" | "nonzero" | "timeout"> {
  const abort = new AbortController();
  let expired = false;
  const stop = () => { expired = true; abort.abort(); };
  const timer = setTimeout(stop, ms);
  parent.addEventListener("abort", stop, { once: true });
  try {
    if (parent.aborted) stop();
    const returned = abort.signal.aborted ? undefined : await runners.runProjectCommand({ ...command, timeoutSeconds: Math.max(1, Math.ceil(ms / 1_000)) }, abort.signal);
    if (expired || parent.aborted || returned === undefined || returned.timedOut) return "timeout";
    return returned.exitCode === 0 ? "zero" : "nonzero";
  } catch (error) {
    // The runner-owner error carries the quarantine state: it reaches the caller unchanged.
    if (isUnconfirmed(error)) throw error;
    if (expired || parent.aborted) return "timeout";
    return "nonzero";
  } finally { clearTimeout(timer); parent.removeEventListener("abort", stop); }
}

/** Why a planted mistake is refused before any test runs: it does not parse, so a failing test would say nothing about the tests. */
async function parses(runners: CheckRunners, language: MutationFileLanguage, path: string, mutated: string, loaderOf: string, signal: AbortSignal): Promise<boolean | "timeout"> {
  if (language === "javascript") {
    const loader: Loader = loaderOf === "tsx" ? "tsx" : loaderOf === "jsx" ? "jsx" : loaderOf.endsWith("ts") ? "ts" : "js";
    try { await transform(mutated, { loader, logLevel: "silent" }); return true; } catch { return false; }
  }
  const command: ProjectCommand = language === "python"
    ? { cwd: ".", executable: "python3", args: ["-I", "-S", "-m", "py_compile", path], timeoutSeconds: 30 }
    : { cwd: ".", executable: "gofmt", args: ["-e", path], timeoutSeconds: 30 };
  const outcome = await runOnce(runners, command, 30_000, signal);
  return outcome === "timeout" ? "timeout" : outcome === "zero";
}


// ---- the run

/** A refusal before anything is planted: the run says its fixed word and reads nothing again. */
class Refused extends Error { constructor(readonly reason: AutoMutationReason) { super(reason); } }

type TrialOutcome = "survived" | "caught" | "invalid" | "timeout";
type Copy = Awaited<ReturnType<typeof createMutationCopy>>;
type Plantable = Array<{ path: string; text: string }>;
interface Owner { index: number; path: string; changedPaths: string[] }

/** The clock, the caps and the stop of one run. */
interface Run {
  input: AutoMutationInput;
  clock: () => number;
  start: number;
  totalMs: number;
  runMs: number;
  limits: ReturnType<typeof mutationLimits>;
  abort: AbortController;
  /** Half a minute at the end is kept for reading the candidate again. */
  reserve: number;
  before: CandidateSnapshot[];
  runDir?: string;
  unconfirmed: boolean;
  checkpoint: (budget?: number) => void;
  remaining: () => number;
}

/** What a run has found so far. */
interface Findings { reason?: AutoMutationReason; refused?: AutoMutationReason; caught: number; counted: number; survivors: AutoMutationSurvivor[] }

/** The changed files the planner may change: not tests, in a language it can refuse a broken change for. */
interface Sources { files: Plantable; ranges: MutationLines[]; owners: Map<string, Owner>; skippedLanguage: number; sawCode: boolean }

/** What a planted-mistake trial needs: the run, the sources, and the test commands of each repository. */
interface Trials { run: Run; sources: Sources; commandsOf: Array<readonly ProjectCommand[]> }

function openRun(input: AutoMutationInput): Run {
  const clock = input.clock ?? (() => performance.now());
  const start = clock();
  const totalMs = Math.min(input.totalMs ?? MUTATION_AUTO_TOTAL_MS, MUTATION_AUTO_TOTAL_MS);
  const abort = new AbortController();
  const reserve = Math.min(totalMs / 4, 30_000);
  const runMs = Math.min(input.runMs ?? MUTATION_AUTO_RUN_MS, MUTATION_AUTO_RUN_MS);
  return {
    input, clock, start, totalMs, runMs, abort, reserve, before: [], unconfirmed: false, limits: mutationLimits({ maxMutants: MUTATION_AUTO_MAX_MUTANTS }),
    checkpoint: (budget = totalMs - reserve) => { if (abort.signal.aborted || clock() - start >= budget) throw new OutOfTime(); },
    remaining: () => Math.max(0, Math.min(runMs, totalMs - reserve - (clock() - start))),
  };
}

/** The caller's stop and the total cap both stop the run; the returned function undoes the listener and the timer. */
function armStop(run: Run): () => void {
  const stop = () => run.abort.abort();
  run.input.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, run.totalMs);
  return () => { clearTimeout(timer); run.input.signal?.removeEventListener("abort", stop); };
}

/** Plants the mistakes and runs the tests; see the header. */
export async function runAutoMutation(input: AutoMutationInput): Promise<AutoMutationResult> {
  const run = openRun(input);
  const disarm = armStop(run);
  const found: Findings = { caught: 0, counted: 0, survivors: [] };
  try { await execute(run, found); } catch (error) {
    if (isUnconfirmed(error)) throw error;
    if (error instanceof Refused) found.refused = error.reason;
    else found.reason = error instanceof OutOfTime ? "timedOut" : error instanceof MutationCopyTooLarge ? "tooLarge" : "unreadable";
  } finally {
    disarm();
    if (run.runDir !== undefined) await rmdir(run.runDir).catch(() => undefined);
  }
  return found.refused === undefined ? conclude(run, found) : notRun(found.refused);
}

/** The refusals that need nothing read: a shape that cannot be run safely. */
function checkShape(input: AutoMutationInput): void {
  if (input.repositories.length === 0 || input.repositories.length > 8 || input.commands.length !== input.repositories.length || input.scratchRoot === "") throw new Refused("noSafePlace");
}

/** The scratch folder must lie outside every repository. */
async function checkScratch(run: Run): Promise<string> {
  const scratch = await realpath(run.input.scratchRoot);
  for (const repository of run.input.repositories) {
    const rel = relative(await realpath(repository.directory), scratch);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) throw new Refused("noSafePlace");
  }
  return scratch;
}

async function execute(run: Run, found: Findings): Promise<void> {
  run.checkpoint();
  checkShape(run.input);
  for (const repository of run.input.repositories) run.before.push(await snapshotCandidate(repository.directory, run.checkpoint));
  const scratch = await checkScratch(run);
  const sources = await collectSources(run);
  if (sources.files.length === 0) { found.reason = sources.sawCode && sources.skippedLanguage > 0 ? "unsupported" : "noMutants"; return; }
  const plan = planMutants(sources.files, sources.ranges, run.input.seed, { maxMutants: MUTATION_AUTO_MAX_MUTANTS }, { extended: true });
  if (plan.mutants.length === 0) { found.reason = sources.skippedLanguage > 0 && plan.filesScanned === 0 ? "unsupported" : "noMutants"; return; }
  const trials: Trials = { run, sources, commandsOf: await scopeCommands(run, sources.owners) };
  if (plan.mutants.some((mutant) => (trials.commandsOf[sources.owners.get(mutant.path)!.index] ?? []).length === 0)) { found.reason = "noTestCommand"; return; }
  run.runDir = await realpath(await mkdtemp(join(scratch, "rvmc-mutation-")));
  await runPlan(trials, found, plan.mutants);
}

// ---- the files and the commands

async function collectSources(run: Run): Promise<Sources> {
  const sources: Sources = { files: [], ranges: [], owners: new Map(), skippedLanguage: 0, sawCode: false };
  for (let index = 0; index < run.input.repositories.length; index += 1) {
    run.checkpoint();
    const repository = run.input.repositories[index]!;
    const changes = await candidateChanges({ directory: repository.directory, baseCommitSha: repository.startCommit, treeSha: repository.candidateTreeSha }, { exactLines: true });
    const changedPaths = changes.filter((change) => change.status !== "DELETED").map((change) => change.path);
    for (const change of changes) await collectChange(run, sources, index, change, changedPaths);
  }
  return sources;
}

/** One changed file into the plan: only a changed, non-test file, in a language the planner knows, read exactly as the candidate pins it. */
async function collectChange(run: Run, sources: Sources, index: number, change: CandidateChange, changedPaths: string[]): Promise<void> {
  if (change.status !== "ADDED" && change.status !== "MODIFIED" || change.hunks.length === 0 || mutationPathRefused(change.path) || isMutationTestPath(change.path)) return;
  sources.sawCode = true;
  if (mutationLanguageOf(change.path) === undefined) { sources.skippedLanguage += 1; return; }
  if (sources.files.length >= run.limits.maxFiles) return;
  const repository = run.input.repositories[index]!;
  const text = await readMutationSource(repository.directory, change.path, run.limits.maxFileBytes, run.checkpoint);
  if (await pinnedText(repository, change.path, run.limits.maxFileBytes) !== text) throw new Error("candidate source changed");
  const path = `${index}/${sources.files.length}${extname(change.path)}`;
  sources.files.push({ path, text });
  sources.ranges.push({ path, hunks: change.hunks });
  sources.owners.set(path, { index, path: change.path, changedPaths });
}

/** The tests that belong to each repository's changed files; the command is the project's own, narrowed only where the runner is known. */
async function scopeCommands(run: Run, owners: ReadonlyMap<string, Owner>): Promise<Array<readonly ProjectCommand[]>> {
  const commandsOf: Array<readonly ProjectCommand[]> = [];
  for (let index = 0; index < run.input.repositories.length; index += 1) {
    const own = run.input.commands[index] ?? [];
    const changed = [...owners.values()].filter((owner) => owner.index === index);
    const related = changed.length === 0 ? undefined : await relatedTestFiles(run.input.repositories[index]!, changed[0]!.changedPaths, run.checkpoint);
    commandsOf.push(own.map((command) => (related === undefined ? undefined : scopedTestCommand(command, related)) ?? command));
  }
  return commandsOf;
}

// ---- the trials

/** One trial: a fresh copy of the repository, the mistake planted in it (none for a control), and the tests run on it. */
async function trial(trials: Trials, index: number, mutant: SpotMutant | undefined): Promise<TrialOutcome> {
  const { run } = trials;
  run.checkpoint();
  const copy = await createMutationCopy(run.input.repositories[index]!.directory, run.runDir!, run.checkpoint);
  const state = { settled: true };
  try {
    const runners = run.input.runners(copy.directory, index);
    const refused = mutant === undefined ? undefined : await plantMutant(trials, copy, runners, mutant, state);
    return refused ?? await runCommands(trials, runners, index, mutant !== undefined, state);
  } catch (error) {
    if (isUnconfirmed(error)) run.unconfirmed = true;
    throw error;
  } finally { if (state.settled) await discardMutationCopy(copy); }
}

/** Writes the mistake into the copy and refuses it when it does not parse. A copy whose runner did not settle is left for the caller's cleanup. */
async function plantMutant(trials: Trials, copy: Copy, runners: CheckRunners, mutant: SpotMutant, state: { settled: boolean }): Promise<"invalid" | "timeout" | undefined> {
  const owner = trials.sources.owners.get(mutant.path)!;
  const original = trials.sources.files.find((file) => file.path === mutant.path)!.text;
  await writeScratchMutant(copy, { ...mutant, path: owner.path }, original);
  const mutated = original.slice(0, mutant.start) + mutant.replacement + original.slice(mutant.end);
  const ok = await parses(runners, mutationLanguageOf(owner.path)!, owner.path, mutated, extname(owner.path).slice(1), trials.run.abort.signal).catch((error: unknown) => { state.settled = false; throw error; });
  if (ok === "timeout") { state.settled = false; return "timeout"; }
  return ok ? undefined : "invalid";
}

/** The repository's test commands on the copy: the first non-zero exit is a catch (a failure of the control is "invalid"); all zero is a survivor. */
async function runCommands(trials: Trials, runners: CheckRunners, index: number, planted: boolean, state: { settled: boolean }): Promise<TrialOutcome> {
  const { run } = trials;
  for (const command of trials.commandsOf[index] ?? []) {
    const outcome = await runOnce(runners, command, run.remaining(), run.abort.signal).catch((error: unknown) => { state.settled = false; throw error; });
    if (outcome === "timeout") { state.settled = false; return "timeout"; }
    if (outcome === "nonzero") return planted ? "caught" : "invalid";
    run.checkpoint();
  }
  return "survived";
}

/** The tests must pass on an untouched copy first (a failing test says nothing about a planted mistake), then each mistake runs, then the control again once. */
async function runPlan(trials: Trials, found: Findings, mutants: readonly SpotMutant[]): Promise<void> {
  const used = [...new Set(mutants.map((mutant) => trials.sources.owners.get(mutant.path)!.index))];
  for (const index of used) {
    const control = await trial(trials, index, undefined);
    if (control === "timeout") { found.reason = "timedOut"; return; }
    if (control !== "survived") { found.reason = "baselineFailed"; return; }
  }
  await plantAll(trials, found, mutants);
  if (found.reason === undefined && found.caught > 0) await controlAgain(trials, found, used);
}

async function plantAll(trials: Trials, found: Findings, mutants: readonly SpotMutant[]): Promise<void> {
  for (const mutant of mutants) {
    const owner = trials.sources.owners.get(mutant.path)!;
    const outcome = await trial(trials, owner.index, mutant);
    if (outcome === "timeout") { found.reason = "timedOut"; return; }
    if (outcome === "invalid") continue;
    found.counted += 1;
    if (outcome === "caught") found.caught += 1;
    else found.survivors.push({ path: owner.path, line: mutant.line, operator: mutant.operator, original: trials.sources.files.find((file) => file.path === mutant.path)!.text.slice(mutant.start, mutant.end), replacement: mutant.replacement });
  }
}

/** The same tests on an untouched copy once more: a test that failed by chance would have read as a catch. Out of time here only skips this last control: the results stand. */
async function controlAgain(trials: Trials, found: Findings, used: readonly number[]): Promise<void> {
  for (const index of used) {
    const control = await trial(trials, index, undefined).catch((error: unknown) => { if (error instanceof OutOfTime) return "survived" as const; throw error; });
    if (control === "timeout") return;
    if (control !== "survived") { found.reason = "unstable"; return; }
  }
}

// ---- the end

/** Whether the candidate is exactly as the run started: nothing was written to it, but it is read again to prove it. */
async function candidateUnchanged(run: Run): Promise<boolean> {
  const { before } = run;
  let trusted = before.length === run.input.repositories.length && before.length > 0 && !run.unconfirmed;
  try {
    for (let index = 0; index < before.length; index += 1) {
      const after = await snapshotCandidate(run.input.repositories[index]!.directory);
      if (after.digest !== before[index]!.digest || after.status !== before[index]!.status) trusted = false;
    }
  } catch { trusted = false; }
  return trusted;
}

async function conclude(run: Run, found: Findings): Promise<AutoMutationResult> {
  let reason = found.reason;
  if (reason === undefined && found.counted === 0 && run.before.length > 0) reason = "noResults";
  const trusted = run.before.length > 0 && await candidateUnchanged(run);
  // Out of time after some planted mistakes gave results: those results stand (the caller says how many ran).
  if (reason === "timedOut" && found.counted > 0 && trusted) reason = undefined;
  if (!trusted && reason === undefined) reason = "unreadable";
  if (!trusted || reason !== undefined) return { ran: false, ...(reason === undefined ? {} : { reason }), caught: 0, counted: 0, survivors: [], trustedAfter: trusted };
  return { ran: true, caught: found.caught, counted: found.counted, survivors: found.survivors, trustedAfter: true };
}
