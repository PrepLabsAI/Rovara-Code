// PROOF GAPS 1214, fix 5: a planned check that names the bare interpreter (`python -m pytest`, `python3 -m pytest`) ran on the image's system Python, which has neither a `python` nor the project's packages (R2 "python: not found", R4 "No module named pytest"),
// though the project's own virtual environment, made by Get ready or the setup, was in the folder. The environment's interpreter is the project's: a bare `python`, `python3` or `python3.N` runs `.venv/bin/python` of the folder the command
// runs in when there is one; with none, a bare `python` is the image's `python3` (the image has only that name). A command that names a path, or any other program, is left exactly as written.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectCommand } from "@agentx/contracts";

const BARE_PYTHON = /^python(?:3(?:\.\d+)?)?$/u;
export const PROJECT_PYTHON = ".venv/bin/python";

const isFile = (path: string): Promise<boolean> => stat(path).then((info) => info.isFile() || info.isSymbolicLink(), () => false);

/** The command with its interpreter chosen as above. `root` is the workspace root the command's `cwd` is relative to. */
export async function withProjectPython(command: ProjectCommand, root: string, exists: (path: string) => Promise<boolean> = isFile): Promise<ProjectCommand> {
  if (!BARE_PYTHON.test(command.executable)) return command;
  if (await exists(join(root, command.cwd, PROJECT_PYTHON))) return { ...command, executable: PROJECT_PYTHON };
  return command.executable === "python" ? { ...command, executable: "python3" } : command;
}
