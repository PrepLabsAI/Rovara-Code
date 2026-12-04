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

export type AutoMutationReason = Exclude<keyof typeof MUTATION_WORDS, "off" | "lowRisk" | "noBudget">;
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
    let changes: CandidateChange[];
    try { changes = await candidateChanges({ directory: repository.directory, baseCommitSha: repository.startCommit, treeSha: repository.candidateTreeSha }, { exactLines: true }); } catch { continue; }
    for (const change of changes) {
      if (files.length >= 200) return files;
      if (change.status !== "ADDED" && change.status !== "MODIFIED" || change.hunks.length === 0 || mutationPathRefused(change.path)) continue;
      const text = await pinnedText(repository, change.path, 1024 * 1024);
      if (text === undefined) continue;
      const all = text.split("\n");
      const added = change.hunks.flatMap(([first, last]) => linesOf(all, first, last));
      const test = isMutationTestPath(change.path);
      files.push({
        path: change.path,
        addedCodeLines: isMutationCodePath(change.path) && !test ? added.filter(isMutationCodeLine).length : 0,
        addedAssertions: test ? added.filter(isMutationAssertionLine).length : 0,
        ...(test ? {} : { addedText: added.join("\n").slice(0, MUTATION_ADDED_TEXT_MAX) }),
      });
    }
  }
  return files;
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
  let tracked: string[];
  try {
    tracked = (await withIsolatedGit(repository.directory, "read", (git) => git.text(["ls-tree", "-r", "--name-only", "-z", repository.candidateTreeSha], { index: "none", maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }))).split("\0").filter(Boolean);
  } catch { return undefined; }
  const tests = tracked.filter((path) => isMutationTestPath(path) && PATH_WORD.test(path) && !path.startsWith("-"));
  const sources = changedPaths.filter((path) => !isMutationTestPath(path));
  const related = new Set(changedPaths.filter((path) => isMutationTestPath(path) && tests.includes(path)));
  const names = new Set(sources.map(baseNameOf).filter((name) => name.length >= 3));
  if (names.size === 0 && related.size === 0) return undefined;
  let read = 0;
  for (const test of tests) {
    if (related.has(test)) continue;
    const lower = test.toLowerCase();
    if ([...names].some((name) => lower.includes(name.toLowerCase()))) { related.add(test); continue; }
    if (read >= 400) continue;
    read += 1;
    checkpoint();
    let text: string;
    try { text = await readMutationSource(repository.directory, test, 256 * 1024, checkpoint); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!IMPORT_LINE.test(line)) continue;
      if ([...names].some((name) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![A-Za-z0-9_])`, "u").test(line))) { related.add(test); break; }
    }
  }
  return related.size === 0 ? undefined : [...related].sort();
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

/** Plants the mistakes and runs the tests; see the header. */
export async function runAutoMutation(input: AutoMutationInput): Promise<AutoMutationResult> {
  const clock = input.clock ?? (() => performance.now());
  const start = clock();
  const totalMs = Math.min(input.totalMs ?? MUTATION_AUTO_TOTAL_MS, MUTATION_AUTO_TOTAL_MS);
  const runMs = Math.min(input.runMs ?? MUTATION_AUTO_RUN_MS, MUTATION_AUTO_RUN_MS);
  const limits = mutationLimits({ maxMutants: MUTATION_AUTO_MAX_MUTANTS });
  const abort = new AbortController();
  const stop = () => abort.abort();
  input.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, totalMs);
  // Half a minute at the end is kept for reading the candidate again.
  const reserve = Math.min(totalMs / 4, 30_000);
  const checkpoint = (budget = totalMs - reserve) => { if (abort.signal.aborted || clock() - start >= budget) throw new OutOfTime(); };
  const remaining = (): number => Math.max(0, Math.min(runMs, totalMs - reserve - (clock() - start)));
  const before: CandidateSnapshot[] = [];
  let runDir: string | undefined;
  let unconfirmed = false;
  let reason: AutoMutationReason | undefined;
  let caught = 0;
  let counted = 0;
  const survivors: AutoMutationSurvivor[] = [];
  try {
    checkpoint();
    if (input.repositories.length === 0 || input.repositories.length > 8 || input.commands.length !== input.repositories.length || input.scratchRoot === "") return notRun("noSafePlace");
    for (const repository of input.repositories) before.push(await snapshotCandidate(repository.directory, checkpoint));
    const scratch = await realpath(input.scratchRoot);
    for (const repository of input.repositories) {
      const rel = relative(await realpath(repository.directory), scratch);
      if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) return notRun("noSafePlace");
    }

    // The files the planner may change: changed, not tests, in a language it can refuse a broken change for.
    const files: Array<{ path: string; text: string }> = [];
    const ranges: MutationLines[] = [];
    const owners = new Map<string, { index: number; path: string; changedPaths: string[] }>();
    let skippedLanguage = 0;
    let sawCode = false;
    for (let index = 0; index < input.repositories.length; index += 1) {
      const repository = input.repositories[index]!;
      checkpoint();
      const changes = await candidateChanges({ directory: repository.directory, baseCommitSha: repository.startCommit, treeSha: repository.candidateTreeSha }, { exactLines: true });
      const changedPaths = changes.filter((change) => change.status !== "DELETED").map((change) => change.path);
      for (const change of changes) {
        if (change.status !== "ADDED" && change.status !== "MODIFIED" || change.hunks.length === 0 || mutationPathRefused(change.path) || isMutationTestPath(change.path)) continue;
        sawCode = true;
        if (mutationLanguageOf(change.path) === undefined) { skippedLanguage += 1; continue; }
        if (files.length >= limits.maxFiles) continue;
        const text = await readMutationSource(repository.directory, change.path, limits.maxFileBytes, checkpoint);
        const pinned = await pinnedText(repository, change.path, limits.maxFileBytes);
        if (pinned !== text) throw new Error("candidate source changed");
        const path = `${index}/${files.length}${extname(change.path)}`;
        files.push({ path, text });
        ranges.push({ path, hunks: change.hunks });
        owners.set(path, { index, path: change.path, changedPaths });
      }
    }
    if (files.length === 0) reason = sawCode && skippedLanguage > 0 ? "unsupported" : "noMutants";
    else {
      const plan = planMutants(files, ranges, input.seed, { maxMutants: MUTATION_AUTO_MAX_MUTANTS }, { extended: true });
      if (plan.mutants.length === 0) reason = skippedLanguage > 0 && plan.filesScanned === 0 ? "unsupported" : "noMutants";
      else {
        // The tests that belong to each repository's changed files; the command is the project's own, narrowed only where the runner is known.
        const commandsOf: Array<readonly ProjectCommand[]> = [];
        for (let index = 0; index < input.repositories.length; index += 1) {
          const own = input.commands[index] ?? [];
          const changed = [...owners.values()].filter((owner) => owner.index === index);
          const related = changed.length === 0 ? undefined : await relatedTestFiles(input.repositories[index]!, changed[0]!.changedPaths, checkpoint);
          commandsOf.push(own.map((command) => (related === undefined ? undefined : scopedTestCommand(command, related)) ?? command));
        }
        if (plan.mutants.some((mutant) => (commandsOf[owners.get(mutant.path)!.index] ?? []).length === 0)) reason = "noTestCommand";
        else {
          runDir = await realpath(await mkdtemp(join(scratch, "rvmc-mutation-")));
          const trial = async (index: number, mutant: SpotMutant | undefined): Promise<"survived" | "caught" | "invalid" | "timeout"> => {
            checkpoint();
            const copy = await createMutationCopy(input.repositories[index]!.directory, runDir!, checkpoint);
            let settled = true;
            try {
              const runners = input.runners(copy.directory, index);
              if (mutant !== undefined) {
                const owner = owners.get(mutant.path)!;
                const original = files.find((file) => file.path === mutant.path)!.text;
                const language = mutationLanguageOf(owner.path)!;
                await writeScratchMutant(copy, { ...mutant, path: owner.path }, original);
                const ok = await parses(runners, language, owner.path, original.slice(0, mutant.start) + mutant.replacement + original.slice(mutant.end), extname(owner.path).slice(1), abort.signal).catch((error: unknown) => { settled = false; throw error; });
                if (ok === "timeout") { settled = false; return "timeout"; }
                if (!ok) return "invalid";
              }
              for (const command of commandsOf[index] ?? []) {
                const outcome = await runOnce(runners, command, remaining(), abort.signal).catch((error: unknown) => { settled = false; throw error; });
                if (outcome === "timeout") { settled = false; return "timeout"; }
                if (outcome === "nonzero") return mutant === undefined ? "invalid" : "caught";
                checkpoint();
              }
              return "survived";
            } catch (error) {
              if (isUnconfirmed(error)) unconfirmed = true;
              throw error;
            } finally { if (settled) await discardMutationCopy(copy); }
          };
          // The tests must pass on an untouched copy first: otherwise a failing test says nothing about the planted mistake.
          const repositoriesUsed = [...new Set(plan.mutants.map((mutant) => owners.get(mutant.path)!.index))];
          for (const index of repositoriesUsed) {
            const control = await trial(index, undefined);
            if (control === "timeout") { reason = "timedOut"; break; }
            if (control !== "survived") { reason = "baselineFailed"; break; }
          }
          if (reason === undefined) {
            for (const mutant of plan.mutants) {
              const owner = owners.get(mutant.path)!;
              const outcome = await trial(owner.index, mutant);
              if (outcome === "timeout") { reason = "timedOut"; break; }
              if (outcome === "invalid") continue;
              counted += 1;
              if (outcome === "caught") caught += 1;
              else {
                const original = files.find((file) => file.path === mutant.path)!.text.slice(mutant.start, mutant.end);
                survivors.push({ path: owner.path, line: mutant.line, operator: mutant.operator, original, replacement: mutant.replacement });
              }
            }
            // The same tests on an untouched copy once more: a test that failed by chance would have read as a catch.
            if (reason === undefined && caught > 0) {
              for (const index of repositoriesUsed) {
                // Out of time here only skips this last control: the results above stand.
                const control = await trial(index, undefined).catch((error: unknown) => { if (error instanceof OutOfTime) return "survived" as const; throw error; });
                if (control === "timeout") break;
                if (control !== "survived") { reason = "unstable"; break; }
              }
            }
          }
        }
      }
    }
  } catch (error) {
    if (isUnconfirmed(error)) throw error;
    reason = error instanceof OutOfTime ? "timedOut" : error instanceof MutationCopyTooLarge ? "tooLarge" : "unreadable";
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", stop);
    if (runDir !== undefined) await rmdir(runDir).catch(() => undefined);
  }
  if (reason === undefined && counted === 0 && before.length > 0) reason = "noResults";
  // Nothing was written to the candidate, but it is read again to prove it: a changed candidate makes every result untrusted.
  let trusted = before.length === input.repositories.length && before.length > 0 && !unconfirmed;
  if (before.length > 0) {
    try {
      for (let index = 0; index < before.length; index += 1) {
        const after = await snapshotCandidate(input.repositories[index]!.directory);
        if (after.digest !== before[index]!.digest || after.status !== before[index]!.status) trusted = false;
      }
    } catch { trusted = false; }
  }
  // Out of time after some planted mistakes gave results: those results stand (the caller says how many ran).
  if (reason === "timedOut" && counted > 0 && trusted) reason = undefined;
  if (!trusted && reason === undefined) reason = "unreadable";
  if (!trusted || reason !== undefined) return { ran: false, ...(reason === undefined ? {} : { reason }), caught: 0, counted: 0, survivors: [], trustedAfter: trusted };
  return { ran: true, caught, counted, survivors, trustedAfter: true };
}
