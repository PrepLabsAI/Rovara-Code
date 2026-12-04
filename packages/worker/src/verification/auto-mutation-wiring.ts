// "Test the tests", the worker's side of a coding run: turns what run-task knows (the workspace, the repositories, the project's test commands, the runners) into the hook the verification extension calls
// (auto-mutation-hook.ts). It is plumbing only: the decision is contracts `decideMutationCheck`, the planting and running is auto-mutation.ts.
//
// Where the copies live. Each planted mistake runs on its own copy of the repository, which must be outside every repository and where the task's runners can reach it: a folder of the workspace root
// (`.agentx-mutation`) for a task sandbox or a dev container, whose runners are bound to the root; for the explicit local shell, a folder under the temporary directory when the repository IS the workspace root.
// A repository that is the workspace root under a sandbox has no such place: the run says so ("Not run: no safe place to run the planted mistakes") and nothing else changes.
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createCandidateManifest, isTestCommandHead, type CandidateRepository, type MutationCheckPayload, type MutationCheckReport, type ProjectCommand } from "@agentx/contracts";
import type { CandidateRepositoryInput } from "./candidate.js";
import { readCandidateRepositories } from "./candidate.js";
import type { CheckRunners } from "./checks.js";
import { createAutoMutationHook, type AutoMutationHook } from "./auto-mutation-hook.js";
import { readMutationFacts, runAutoMutation, type AutoMutationRepository } from "./auto-mutation.js";

/** The folder of the workspace root that holds the copies. */
export const MUTATION_COPY_FOLDER = ".agentx-mutation";

/** A runner that runs a command in a copy that lives under the root the base runner is bound to: the command's `cwd` (relative to the copy) gets the copy's own path in front. */
export function runnersInCopy(base: CheckRunners, prefix: string): CheckRunners {
  return {
    ...base,
    runProjectCommand: (command, signal, session) => base.runProjectCommand({ ...command, cwd: command.cwd === "." || command.cwd === "" ? prefix : `${prefix}/${command.cwd}` }, signal, session),
  };
}

/** The project's test commands that belong to one repository, with `cwd` made relative to it. A command outside it (the workspace root of a multi-repository task) belongs to none. */
export function testCommandsOf(readiness: readonly ProjectCommand[], repositoryPath: string): ProjectCommand[] {
  const base = repositoryPath === "." || repositoryPath === "" ? "" : repositoryPath.replace(/\/+$/u, "");
  const found: ProjectCommand[] = [];
  for (const command of readiness) {
    if (!isTestCommandHead([command.executable, ...command.args])) continue;
    if (base === "") { found.push(command); continue; }
    if (command.cwd === base) found.push({ ...command, cwd: "." });
    else if (command.cwd.startsWith(`${base}/`)) found.push({ ...command, cwd: command.cwd.slice(base.length + 1) });
  }
  return found;
}

export interface AutoMutationWiring {
  payload: MutationCheckPayload;
  canonicalRoot: string;
  /** The candidate's repositories as the run reads them (`candidateInputs`), with each one's path under the root, in the same order. */
  inputs(): CandidateRepositoryInput[];
  repositoryPaths: readonly string[];
  readiness: readonly ProjectCommand[] | undefined;
  /** Runners bound to the workspace root (the sandbox's, the dev container's, or the local shell's). */
  baseRunners: CheckRunners;
  /** Runners bound to a directory of their own, for the local shell only (the repository is the workspace root). */
  localRunnersAt?: ((directory: string) => CheckRunners) | undefined;
  signal: AbortSignal;
  onDiagnostic?: ((message: string) => void) | undefined;
}

export interface AutoMutationRun {
  hook: AutoMutationHook;
  /** The report for the candidate the run's checks finished on (undefined when the last run was about other code). */
  reportFor(candidate: readonly CandidateRepository[] | undefined): MutationCheckReport | undefined;
}

export function createAutoMutation(wiring: AutoMutationWiring): AutoMutationRun {
  // The candidate as it stands: the extension has just committed it, so each repository's tree is the one the checks ran on.
  const repositories = async (): Promise<Array<AutoMutationRepository & { path: string }>> => {
    const inputs = wiring.inputs();
    const candidate = await readCandidateRepositories(inputs);
    const result: Array<AutoMutationRepository & { path: string }> = [];
    inputs.forEach((input, index) => {
      const tree = candidate.find((entry) => entry.repositoryId === input.repositoryId)?.treeSha;
      if (input.baseCommitSha !== undefined && tree !== undefined) result.push({ directory: input.directory, startCommit: input.baseCommitSha, candidateTreeSha: tree, path: wiring.repositoryPaths[index] ?? "." });
    });
    return result;
  };
  const hook = createAutoMutationHook({
    payload: wiring.payload,
    readFacts: async () => readMutationFacts(await repositories()),
    run: async (timeLeftMs) => {
      const repos = await repositories();
      const root = await realpath(resolve(wiring.canonicalRoot));
      const local = wiring.localRunnersAt !== undefined;
      // A repository that is the workspace root keeps its copies under the temporary directory (local shell only); every other place is a folder of the root.
      const insideRoot = (await Promise.all(repos.map(async (repo) => (await realpath(repo.directory)) === root))).some(Boolean);
      const base = insideRoot && local ? await mkdtemp(join(tmpdir(), "rvmc-")) : join(root, MUTATION_COPY_FOLDER);
      await mkdir(base, { recursive: true, mode: 0o700 });
      let clean = true;
      try {
        return await runAutoMutation({
          repositories: repos,
          commands: repos.map((repo) => testCommandsOf(wiring.readiness ?? [], repo.path)),
          runners: (copyDirectory) => {
            const rel = relative(root, copyDirectory);
            if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return runnersInCopy(wiring.baseRunners, rel);
            if (wiring.localRunnersAt !== undefined) return wiring.localRunnersAt(copyDirectory);
            throw new Error("no runner for this copy");
          },
          scratchRoot: base,
          seed: repos.map((repo) => repo.candidateTreeSha).join(":"),
          signal: wiring.signal,
          totalMs: timeLeftMs,
        });
      } catch (error) {
        // A stop that could not be confirmed: the copy may still be written, so it is left for the quarantine, not removed here.
        clean = false;
        throw error;
      } finally {
        if (clean) await rm(base, { recursive: true, force: true }).catch(() => undefined);
      }
    },
    ...(wiring.onDiagnostic === undefined ? {} : { onDiagnostic: wiring.onDiagnostic }),
  });
  return {
    hook,
    reportFor: (candidate) => candidate === undefined ? undefined : hook.report(JSON.stringify(candidate), createCandidateManifest([...candidate]).digest),
  };
}

export interface AutoMutationParts {
  /** Spread into the verification extension's options: the hook, or nothing. */
  extension: { mutation?: AutoMutationHook };
  /** Spread into a coding run's result: the report for the candidate the final checks ran on, or nothing. */
  resultFor: (candidate: readonly CandidateRepository[] | undefined) => { mutationCheck?: MutationCheckReport };
}

/**
 * The hook and the result part of a coding run, or nothing of either: only a coding run whose broker sent the payload (the project's setting is Auto or Always and the run has checks) plants mistakes. One call from the
 * run, so the run's own code gains no branch.
 */
export function autoMutationParts(input: {
  mode: string | undefined; payload: MutationCheckPayload | undefined; localShell: boolean; customRunners: boolean; runnersAt: (directory: string) => CheckRunners;
  wiring: Omit<AutoMutationWiring, "payload" | "localRunnersAt">;
}): AutoMutationParts {
  if (input.mode !== "IMPLEMENT" || input.payload === undefined) return { extension: {}, resultFor: () => ({}) };
  // Under the explicit local shell a repository that is the workspace root keeps its copies elsewhere, with runners of their own (a test's own fake runners cannot do that).
  const localRunnersAt = input.localShell && !input.customRunners ? input.runnersAt : undefined;
  const run = createAutoMutation({ ...input.wiring, payload: input.payload, localRunnersAt });
  return { extension: { mutation: run.hook }, resultFor: (candidate) => { const report = run.reportFor(candidate); return report === undefined ? {} : { mutationCheck: report }; } };
}
