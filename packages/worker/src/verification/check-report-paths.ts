// A selected check's own report file (pytest `--junitxml`, vitest/jest `--outputFile`, a SARIF `-o`, a coverage xml/lcov named on the command line) is Rovara's output, not the task's code. It is written inside the repository, and a
// candidate snapshot takes every file that is not ignored, so each check run would change the candidate (a fresh timestamp), the code would "change while its checks ran", and the report would reach the pull request. These
// paths are therefore hidden from every candidate snapshot (`hideFromCandidate`, isolated-git.ts: the one existing mechanism, also used by eval-files.ts) before the agent starts and before a checks-only run reads the code.
//   - Only literal paths the approved checks themselves declare, and only a TRUE report file inside one of the task's repositories. Refused, never hidden: a path outside every repository (an absolute path elsewhere, a `..` that leaves it), Git or Rovara
//     state, a path the repository's HEAD or the task's base already holds (hiding it would drop the agent's edit to real code from what ships, while the checks ran on it), an existing path that is not a regular file (a folder, a link), and a path
//     under a link (every later snapshot would fail).
//   - The hiding lives in worker memory only, and review, publication and a restarted worker read the work tree without it. So once a stage has read its reports, `discardCheckReports` deletes the untracked ones (as the multi-repository check root already does).
import { lstat, realpath, rm } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ProjectCommand } from "@agentx/contracts";
import { hideFromCandidate, withIsolatedGit } from "../isolated-git.js";
import { coverageSpecsOf } from "./cobertura-lcov-coverage.js";
import { sarifPathOf } from "./sarif.js";
import { reportSpecOf } from "./test-proof.js";

// Go's own output options (gotestsum `--junitfile` and `--jsonfile`, `go test -coverprofile`): the proposed Go checks write `gotestsum-junit.xml` and `coverage.out` into the repository the same way pytest writes its report.
const GO_OUTPUT_OPTIONS = /^--?(?:junitfile|jsonfile|coverprofile)(?:=(.*))?$/u;

function goOutputPaths(args: readonly string[]): string[] {
  const paths: string[] = [];
  args.forEach((arg, index) => {
    const match = GO_OUTPUT_OPTIONS.exec(arg);
    const value = match === null ? undefined : match[1] ?? args[index + 1];
    if (value !== undefined && value !== "" && !value.startsWith("-") && value.length <= 1_024) paths.push(value);
  });
  return paths;
}

/** The report paths a command's own line names (as written: relative to the command's cwd, or absolute). The command is never altered. */
export function declaredReportPaths(command: ProjectCommand): string[] {
  const paths = [reportSpecOf(command)?.argument, sarifPathOf(command), ...coverageSpecsOf(command).map((spec) => spec.argument), ...goOutputPaths(command.args)];
  return [...new Set(paths.filter((path): path is string => path !== undefined && path !== "" && !path.includes("\0")))];
}

export interface CheckReportHiding {
  /** The paths now hidden, as `repositoryId/path`. */
  hidden: string[];
  /** The declared paths that were not hidden (see the top of the file), as written in the command. */
  refused: string[];
}

interface ReportRepository { repositoryId: string; directory: string; baseCommitSha?: string | undefined }
interface AcceptedReport { repository: ReportRepository; directory: string; relative: string; absolute: string; label: string }

/** A path in a commit's tree, a file or a folder. Git that cannot be read counts as "held": nothing is hidden or deleted on a guess. */
async function heldByCommits(directory: string, path: string, base: string | undefined): Promise<boolean> {
  try {
    return await withIsolatedGit(directory, "read", async (git) => {
      for (const commit of [await git.headCommit(), base]) {
        if (commit === undefined) continue;
        const found = await git.text(["rev-parse", "--verify", "--quiet", `${commit}:${path}`], { index: "none" }).then(() => true, () => false);
        if (found) return true;
      }
      return false;
    });
  } catch {
    return true;
  }
}

/** Every existing component above the file is a plain folder, and the file itself is absent or a regular file: nothing is a link, so no later snapshot or delete can be sent elsewhere. */
async function plainPath(directory: string, relativePath: string): Promise<boolean> {
  const parts = relativePath.split("/");
  let current = directory;
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : null));
    if (stat === null) return false;
    if (stat === undefined) return true;
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
  }
  return true;
}

/** The repository that holds `target` and the path inside it, or undefined when it is outside every repository, Git or Rovara state, or the repository itself. */
function locate(target: string, lexical: ReadonlyArray<{ repository: ReportRepository; directory: string }>): { owner: { repository: ReportRepository; directory: string }; relative: string } | undefined {
  const owner = lexical.find(({ directory }) => target.startsWith(`${directory}${sep}`));
  if (owner === undefined) return undefined;
  const inside = relative(owner.directory, target);
  if (inside === "" || isAbsolute(inside) || inside.split(sep).some((part) => part === ".." || part === ".git" || part.startsWith(".agentx"))) return undefined;
  return { owner, relative: inside.split(sep).join("/") };
}

/** A located path that is a true report file: plain folders and file, and held by neither HEAD nor the base. */
async function isTrueReport(found: { owner: { repository: ReportRepository; directory: string }; relative: string }): Promise<boolean> {
  return await plainPath(found.owner.directory, found.relative) && !(await heldByCommits(found.owner.directory, found.relative, found.owner.repository.baseCommitSha));
}

async function acceptedReports(commands: ReadonlyArray<ProjectCommand> | undefined, root: string, repositories: ReadonlyArray<ReportRepository>): Promise<{ accepted: AcceptedReport[]; refused: string[] }> {
  const result = { accepted: [] as AcceptedReport[], refused: [] as string[] };
  if (commands === undefined || commands.length === 0 || repositories.length === 0) return result;
  const lexical = repositories.map((repository) => ({ repository, directory: resolve(repository.directory) })).sort((left, right) => right.directory.length - left.directory.length);
  const seen = new Set<string>();
  for (const command of commands) {
    for (const declared of declaredReportPaths(command)) {
      const target = resolve(root, command.cwd, declared);
      const found = locate(target, lexical);
      if (found === undefined || !(await isTrueReport(found))) { result.refused.push(declared); continue; }
      const label = `${found.owner.repository.repositoryId}/${found.relative}`;
      if (seen.has(label)) continue;
      seen.add(label);
      result.accepted.push({ repository: found.owner.repository, directory: found.owner.directory, relative: found.relative, absolute: target, label });
    }
  }
  return result;
}

/**
 * Hides every true report file the commands declare, per repository. `root` is the workspace root the commands' `cwd` is relative to. Idempotent: running it again for the same commands changes nothing.
 */
export async function hideCheckReports(commands: ReadonlyArray<ProjectCommand> | undefined, root: string, repositories: ReadonlyArray<ReportRepository>): Promise<CheckReportHiding> {
  const { accepted, refused } = await acceptedReports(commands, root, repositories);
  const result: CheckReportHiding = { hidden: [], refused };
  for (const report of accepted) {
    const workTree = await realpath(report.directory).catch(() => undefined);
    if (workTree === undefined) { result.refused.push(report.relative); continue; }
    hideFromCandidate(workTree, report.relative);
    result.hidden.push(report.label);
  }
  return result;
}

/**
 * Deletes the report files the commands declare, once the stage has read them: only the ones `hideCheckReports` would accept now (untracked regular files under plain folders), so a file the agent committed meanwhile, a link or a
 * folder is never touched. Afterwards the work tree holds no report for a later stage, a restarted worker or a clean-status check to trip on. Returns the paths deleted.
 */
export async function discardCheckReports(commands: ReadonlyArray<ProjectCommand> | undefined, root: string, repositories: ReadonlyArray<ReportRepository>): Promise<string[]> {
  const { accepted } = await acceptedReports(commands, root, repositories);
  const deleted: string[] = [];
  for (const report of accepted) {
    if ((await lstat(report.absolute).catch(() => undefined)) === undefined) continue;
    await rm(report.absolute, { force: true }).then(() => deleted.push(report.label), () => undefined);
  }
  return deleted;
}
