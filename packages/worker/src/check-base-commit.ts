// A check names the task's base commit with `$ROVARA_BASE_SHA` (contracts/src/check-base-sha.ts). This is where the worker fills it in: every command a check round runs gets the base commit of the repository it runs in,
// as the variable in its arguments and in its environment, on the run against the unchanged code (the "before" run of a check, the plan's expectOnBase) and on the run against the finished change alike.
// The round's runners are wrapped once, around everything else, so the commands reach the other wrappers (multi-repository checks, fakes, services) with the base already filled in.
import { relative } from "node:path";
import { withCheckBaseSha } from "@agentx/contracts";
import type { CheckRunners } from "./verification/checks.js";

/** A repository's folder in the workspace (`.` when the repository is the workspace) and the commit its task started from. */
export interface RepositoryBase { path: string; commit: string }

/** The bases of the prepared repositories: those with a known base commit, by folder. */
export function repositoryBasesOf(root: string, repositories: ReadonlyArray<{ directory: string; baseCommitSha?: string | undefined }>): RepositoryBase[] {
  return repositories.flatMap((repository) => (repository.baseCommitSha === undefined ? [] : [{ path: relative(root, repository.directory) || ".", commit: repository.baseCommitSha }]));
}

/**
 * The base commit of the repository a command runs in: the deepest repository folder that holds its working folder. A workspace of one repository gives its base to a command run from the workspace folder itself;
 * with several, a command outside every repository gets none (the variable stays as it was written, and the check fails on it rather than on a guess).
 */
export function baseCommitFor(bases: readonly RepositoryBase[], cwd: string): string | undefined {
  const folder = cwd.replace(/^\.\//u, "").replace(/\/+$/u, "") || ".";
  const holding = bases.filter((base) => base.path === "." || folder === base.path || folder.startsWith(`${base.path}/`)).sort((a, b) => b.path.length - a.path.length);
  return holding[0]?.commit ?? (bases.length === 1 ? bases[0]!.commit : undefined);
}

/**
 * The runners with every project command given its repository's base commit. With no known base the runners are returned as they are. A view, not a copy: the multi-repository supplier assigns members of its runners after it
 * hands them out (`reportRoot`), so every member but the two this changes is read live from the runners underneath.
 */
export function withCheckBaseCommit(runners: CheckRunners, bases: readonly RepositoryBase[]): CheckRunners {
  if (bases.length === 0) return runners;
  const runProjectCommand: CheckRunners["runProjectCommand"] = (command, signal, session) => runners.runProjectCommand(withCheckBaseSha(command, baseCommitFor(bases, command.cwd)), signal, session);
  // The inner scope's own runners must get the same view; passing scopeRound on alone would bypass it.
  const scopeRound: NonNullable<CheckRunners["scopeRound"]> = (plan, signal, run, remainingMs) => runners.scopeRound!(plan, signal, (scoped) => run(withCheckBaseCommit(scoped, bases)), remainingMs);
  return new Proxy(runners, {
    get(target, property) {
      if (property === "runProjectCommand") return runProjectCommand;
      if (property === "scopeRound") return target.scopeRound === undefined ? undefined : scopeRound;
      return Reflect.get(target, property, target) as unknown;
    },
  });
}
