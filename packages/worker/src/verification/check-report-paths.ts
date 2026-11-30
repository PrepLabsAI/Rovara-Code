// A selected check's own report file (pytest `--junitxml`, vitest/jest `--outputFile`, a SARIF `-o`, a coverage xml/lcov named on the command line) is Rovara's output, not the task's code. It is written inside the repository, and a
// candidate snapshot takes every file that is not ignored, so each check run would change the candidate (a fresh timestamp), the code would "change while its checks ran", and the report would reach the pull request. These
// paths are therefore hidden from every candidate snapshot (`hideFromCandidate`, isolated-git.ts: the one existing mechanism, also used by eval-files.ts) before the agent starts and before a checks-only run reads the code.
//   - Only literal paths the approved checks themselves declare, and only inside one of the task's repositories: a path outside every repository (an absolute path elsewhere, a `..` that leaves it), or naming Git or Rovara's own state, is refused and never hidden.
//   - A report path the repository already tracks keeps the entry its commit has (hideFromCandidate's rule), so the identity stays stable and nothing the repository holds is dropped.
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ProjectCommand } from "@agentx/contracts";
import { hideFromCandidate } from "../isolated-git.js";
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
  /** The declared paths that were not hidden (outside every repository, or Git or Rovara state), as written in the command. */
  refused: string[];
}

/**
 * Hides every report file the commands declare, per repository. `root` is the workspace root the commands' `cwd` is relative to. Idempotent: running it again for the same commands changes nothing.
 */
export async function hideCheckReports(
  commands: ReadonlyArray<ProjectCommand> | undefined,
  root: string,
  repositories: ReadonlyArray<{ repositoryId: string; directory: string }>,
): Promise<CheckReportHiding> {
  const result: CheckReportHiding = { hidden: [], refused: [] };
  if (commands === undefined || commands.length === 0 || repositories.length === 0) return result;
  const lexical = repositories.map((repository) => ({ repository, directory: resolve(repository.directory) })).sort((left, right) => right.directory.length - left.directory.length);
  for (const command of commands) {
    for (const declared of declaredReportPaths(command)) {
      const target = resolve(root, command.cwd, declared);
      const owner = lexical.find(({ directory }) => target.startsWith(`${directory}${sep}`));
      const inside = owner === undefined ? undefined : relative(owner.directory, target);
      // Git's own folder, Rovara's working folders and a path that does not stay inside the repository are never hidden.
      if (owner === undefined || inside === undefined || inside === "" || isAbsolute(inside) || inside.split(sep).some((part) => part === ".." || part === ".git" || part.startsWith(".agentx"))) {
        result.refused.push(declared);
        continue;
      }
      const workTree = await realpath(owner.directory).catch(() => undefined);
      if (workTree === undefined) { result.refused.push(declared); continue; }
      hideFromCandidate(workTree, inside.split(sep).join("/"));
      result.hidden.push(`${owner.repository.repositoryId}/${inside.split(sep).join("/")}`);
    }
  }
  return result;
}
