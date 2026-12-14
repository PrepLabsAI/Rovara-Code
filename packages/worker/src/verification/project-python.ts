// PROOF GAPS 1214, fix 5: a planned check that names the bare interpreter (`python -m pytest`, `python3 -m pytest`) ran on the image's system Python, which has neither a `python` nor the project's packages (R2 "python: not found", R4 "No module named pytest"),
// though the project's own virtual environment, made by Get ready or the setup, was in the folder. The environment's interpreter is the project's: a bare `python`, `python3` or `python3.N` runs `.venv/bin/python` of the folder the command
// runs in when there is one; with none, a bare `python` is the image's `python3` (the image has only that name). A command that names a path, or any other program, is left exactly as written.
// WHOSE ENVIRONMENT: in a clean proof round the `.venv` is the one Rovara built from the dependency store (`trusted`), so it is preferred. In the agent's own workspace `.venv/bin/python` is a file the agent can write (a script in its place would run as
// the interpreter of every check), so there it is used only when it is a symbolic link that leaves the workspace (a virtual environment's interpreter points at the image's Python); anything else is `python3`.
import { lstat, readlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { ProjectCommand } from "@agentx/contracts";

const BARE_PYTHON = /^python(?:3(?:\.\d+)?)?$/u;
export const PROJECT_PYTHON = ".venv/bin/python";

/** The path is there: a file, or a link (whose target may exist only in the sandbox, not on this machine). */
const isFile = (path: string): Promise<boolean> => lstat(path).then((info) => info.isFile() || info.isSymbolicLink(), () => false);

const MAX_LINK_HOPS = 8;

/** Whether `path` is a symbolic link whose chain leaves `root` (never read through: each hop is a `readlink`, so a target that is not on this machine still answers). A regular file, or a chain that stays inside `root`, is the workspace's own. */
export async function linksOutside(path: string, root: string): Promise<boolean> {
  const inside = (candidate: string): boolean => candidate === root || candidate.startsWith(`${root}${sep}`);
  let current = path;
  for (let hop = 0; hop < MAX_LINK_HOPS; hop += 1) {
    const info = await lstat(current).catch(() => undefined);
    if (info === undefined) {
      // A link to a program that is not on this machine: the link itself was read, and its last target was outside.
      return hop > 0 && !inside(current);
    }
    if (!info.isSymbolicLink()) return !inside(current);
    current = resolve(dirname(current), await readlink(current));
    if (!inside(current)) return true;
  }
  return false;
}

/**
 * The command with its interpreter chosen as above. `root` is the workspace root the command's `cwd` is relative to. `trusted`: the environment was made by Rovara (a clean proof round), not by the agent.
 * `exists` is a test seam for the file test (default: the real one, which also applies the rule above).
 */
export async function withProjectPython(command: ProjectCommand, root: string, exists?: (path: string) => Promise<boolean>, options: { trusted?: boolean } = {}): Promise<ProjectCommand> {
  if (!BARE_PYTHON.test(command.executable)) return command;
  const interpreter = join(root, command.cwd, PROJECT_PYTHON);
  const usable = exists !== undefined ? await exists(interpreter) : options.trusted === true ? await isFile(interpreter) : await linksOutside(interpreter, root);
  if (usable) return { ...command, executable: PROJECT_PYTHON };
  return command.executable === "python" ? { ...command, executable: "python3" } : command;
}
