// PROOF GAPS 1214 (central): the project's test runners' own structured reports in a CODING run. The build step compares the change's tests with the original code (`newTestsComparison`), and that comparison runs on the agent's own
// sandbox, not in the clean proof round (`proof-round.ts`, which only a verification retry makes). So the flags the round adds (P2) were never applied to the run the pull request is judged on: every check had "no report from both
// runs" and no per-test reading. Here the same asking (`runWithReport`, `runner-reports.ts`: the flag only where it provably reaches the runner, never when the command names its own report, a refused flag run again without it) is done
// on the sandbox's runners, in a folder of Rovara's own in the workspace root for the length of one command.
//   TRUST   a weaker one than the clean round's, said plainly: the code under test runs in the same container and could write the file. A report is read strictly (size, format, links) and counts only when it agrees with the exit code;
//           and a report only decides what a test's own result already says (`fails-without-change.ts`): it never turns a passing check into a failing one or the reverse, and the reviewer still has to pass the test.
//   SIDES   only the candidate's runs are recorded as head rows (the latest round of each check: a second round replaces the first). The runs on the original code go through `originalCode` below, which marks the phase, so they keep their
//           reports by position (`lastReport`) for the comparison and never mix into the head rows.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { COMMAND_RUNS_MAX, type CommandRun, type CommandRunReport } from "@agentx/contracts";
import type { CheckRunners } from "./checks.js";
import type { OriginalCode } from "./original-code.js";
import { runWithReport } from "./runner-reports.js";

/** The folder one command's report lands in, a child of the workspace root (never of a repository, so it is never part of a candidate), removed when the command ends. */
export const WORKSPACE_REPORTS_PREFIX = ".agentx-proof-reports-";

export interface WorkspaceReports {
  /** The runners, asking each test runner for its report. A view of `base`: every member but the four below is read live from it. */
  runners: CheckRunners;
  /** The candidate's reports, one row per check of its latest round. */
  reports(): CommandRun[];
  /** A new round of checks on the candidate begins (the agent finished a turn and the candidate is committed again): the earlier round's rows belong to code that may no longer be the candidate and are dropped, whether or not the same checks run again. */
  newRound(): void;
  /** An original-code provider whose runs are marked, so their commands are never taken for the candidate's. */
  originalCode<Repositories>(provider: (repositories: Repositories) => OriginalCode): (repositories: Repositories) => OriginalCode;
}

export interface WorkspaceReportsOptions {
  /** The workspace root the commands' `cwd` is relative to (and where the report folder is made). */
  rootPath: string;
  /** Test seam: the folder maker. Default: a `mkdtemp` child of `rootPath`, made writable for the sandbox's user. */
  makeFolder?: (rootPath: string) => Promise<string>;
}

async function makeFolder(rootPath: string): Promise<string> {
  const folder = await mkdtemp(join(rootPath, WORKSPACE_REPORTS_PREFIX));
  // The sandbox's user is not necessarily the worker's: the folder is Rovara's own and lives for one command.
  try {
    await chmod(folder, 0o777);
    // Git ignores it (a `git status` check of the project, or a candidate read while a command runs or after a crash, never sees it).
    await writeFile(join(folder, ".gitignore"), "*\n");
  } catch (error) {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return folder;
}

export function withWorkspaceReports(base: CheckRunners, options: WorkspaceReportsOptions): WorkspaceReports {
  let currentCheck: string | undefined;
  let lastReport: CommandRunReport | undefined;
  let originalDepth = 0;
  let rows: CommandRun[] = [];
  const seen = new Set<string>();
  const make = options.makeFolder ?? makeFolder;

  const runProjectCommand: CheckRunners["runProjectCommand"] = async (command, signal, session) => {
    lastReport = undefined;
    const checkId = currentCheck;
    currentCheck = undefined;
    let folder: string | undefined;
    try { folder = await make(options.rootPath); } catch { folder = undefined; }
    // No folder to ask in: the command runs exactly as it would have, and there is no report.
    if (folder === undefined) return base.runProjectCommand(command, signal, session);
    try {
      const reported = await runWithReport({ command, folders: { rootPath: options.rootPath, reportsRoot: folder }, run: (made) => base.runProjectCommand(made, signal, session) });
      lastReport = reported.report;
      if (reported.report !== undefined && checkId !== undefined && originalDepth === 0 && rows.length < COMMAND_RUNS_MAX && !rows.some((row) => row.checkId === checkId)) {
        rows.push({ checkId, side: "head", exitCode: reported.result.exitCode, report: reported.report });
      }
      return reported.result;
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const overrides: Record<string, unknown> = {
    runProjectCommand,
    lastReport: () => lastReport,
    beginCheck(checkId: string) {
      // The same check begun again is a new round of the checks on the candidate (the extra turn, a retry): its reports replace the earlier round's, which belong to code that may no longer be the candidate.
      if (originalDepth === 0) {
        if (seen.has(checkId)) { seen.clear(); rows = []; }
        seen.add(checkId);
      }
      currentCheck = checkId;
      base.beginCheck?.(checkId);
    },
  };
  const runners = new Proxy(base, {
    get(target, property) {
      return typeof property === "string" && Object.hasOwn(overrides, property) ? overrides[property] : Reflect.get(target, property, target) as unknown;
    },
  });
  return {
    runners,
    reports: () => [...rows],
    newRound() { rows = []; seen.clear(); },
    originalCode: (provider) => (repositories) => {
      const inner = provider(repositories);
      return { run: async (work) => { originalDepth += 1; try { return await inner.run(work); } finally { originalDepth -= 1; } } };
    },
  };
}

/** An original-code provider marked by `reports` when there are any, else the provider as it is. */
export function markedOriginalCode<Repositories>(reports: WorkspaceReports | undefined, provider: (repositories: Repositories) => OriginalCode): (repositories: Repositories) => OriginalCode {
  return reports === undefined ? provider : reports.originalCode(provider);
}

/** Whether a coding run's project checks run where the runners can be asked for reports: the agent's sandbox with one check root (not a dev container, the local shell, a sealed round with test services, a multi-repository round or injected runners). */
export function workspaceReportsFor(base: CheckRunners, rootPath: string, facts: Omit<Parameters<typeof asksForReportsHere>[0], "scopeRound">): WorkspaceReports | undefined {
  // One check root only: a multi-repository round hands its own scoped runners to each round, which this view would not see.
  return asksForReportsHere({ ...facts, scopeRound: base.scopeRound === undefined ? undefined : true }) ? withWorkspaceReports(base, { rootPath }) : undefined;
}

function asksForReportsHere(facts: { mode: string | undefined; newTestsAsked: boolean | undefined; sandbox: unknown; devcontainer: unknown; testServices: unknown; localShell: boolean; injected: unknown; scopeRound: unknown }): boolean {
  return facts.mode === "IMPLEMENT" && facts.newTestsAsked === true && facts.sandbox !== undefined && facts.devcontainer === undefined && facts.testServices === undefined && !facts.localShell && facts.injected === undefined && facts.scopeRound === undefined;
}

/** The runners the checks use: the report-asking view when there is one, else `base`. */
export const runnersWith = (reports: WorkspaceReports | undefined, base: CheckRunners): CheckRunners => (reports === undefined ? base : reports.runners);

/** The comparison's reader of the candidate's reports, when there are any to read. */
export const headReportsOf = (reports: WorkspaceReports | undefined): { headReports?: () => CommandRun[] } => (reports === undefined ? {} : { headReports: () => reports.reports() });
