// What a Get ready (or other prepared-workspace) run reads of its preparation manifest, and the one shell wrapper that keeps two commands from sharing a sandbox. Moved out of the removed setup agent's run
// (SETUP-AGENT-REMOVAL) with no change: the Get ready run, the saved-environment build and the nightly run all use them.
import { resolve } from "node:path";
import { agentXError, type SetupProposal, type SetupRunSummary } from "@agentx/contracts";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { SetupAgentRepository } from "./sandbox-shell.js";

/** What the preparation manifest says about a repository (the broker's own record of the default branch's head). */
export interface SetupManifestRepository { name: string; path: string; resolvedCommit: string; checkedOut?: unknown }

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/**
 * Runs `base` one command at a time: a second `exec` waits for the first to end. The agent's shell and a person's command both run through the same serialized base, so two commands never share the
 * sandbox at once (the tracked-files check after each would otherwise see the other's half-done work).
 */
export function serialize(base: BashOperations, after?: () => Promise<void>): BashOperations {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    exec(command, cwd, options) {
      const run = tail.then(async () => {
        try { return await base.exec(command, cwd, options); } finally { await after?.().catch(() => undefined); }
      });
      tail = run.catch(() => undefined);
      return run;
    },
  };
}

/** The commits the broker recorded for the run's repositories (the payload's `commits`). */
export type SetupCommits = ReadonlyArray<{ repository: string; commit: string }> | undefined;

/**
 * P1: the manifest's commits are the ones the broker recorded when the preparation reported. No list, a repository missing from either side, a repeat or one commit that differs: the run does not start. The list
 * never adds or changes what is read; it only holds the manifest to what the broker was told.
 */
export function assertCommitsMatch(manifest: readonly SetupManifestRepository[], commits: SetupCommits): void {
  if (commits === undefined) throw agentXError("CONFIG_INVALID", "a setup run needs the commits the broker recorded");
  const recorded = new Map(commits.map((entry) => [entry.repository, entry.commit]));
  if (recorded.size !== commits.length || recorded.size !== manifest.length) throw agentXError("CONFIG_INVALID", "the workspace does not hold the repositories the broker recorded");
  for (const repository of manifest) {
    if (recorded.get(repository.name) !== repository.resolvedCommit) throw agentXError("CONFIG_INVALID", "the workspace holds a repository at another commit than the broker recorded");
  }
}

/** The repositories of the run, from the manifest only. A workspace with a pull request head checked out, or a commit that is not a full hash, is refused: the run reads the default branch's head and nothing else (ED-1). */
export function setupRepositoriesOf(rootPath: string, manifest: readonly SetupManifestRepository[]): SetupAgentRepository[] {
  if (manifest.length === 0) throw agentXError("CONFIG_INVALID", "a setup run needs a prepared repository");
  return manifest.map((repository) => {
    if (repository.checkedOut !== undefined) throw agentXError("CONFIG_INVALID", "a setup run reads the default branch only, never a pull request head");
    if (!COMMIT.test(repository.resolvedCommit)) throw agentXError("CONFIG_INVALID", "a setup run needs the commit the broker resolved");
    return { name: repository.name, path: repository.path, resolvedCommit: repository.resolvedCommit, directory: resolve(rootPath, repository.path) };
  });
}

export interface SetupRunResult {
  workflowMode: "SETUP_AGENT";
  setupProposal?: SetupProposal;
  setupRunSummary: SetupRunSummary;
}

