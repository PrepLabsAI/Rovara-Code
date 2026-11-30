// SECRETS round 2 (M2): what keeps a project secret from outliving the setup line that was given it.
//
// Three leaks the redaction of output cannot cover, each closed here or in project-secrets.ts:
//   - A FILE: the line writes the value into the workspace (`echo "//host/:_authToken=$NPM_TOKEN" > .npmrc`), where the agent's file tools read it into model context and the pull request. project-secrets.ts looks for
//     the value (every spelling the scrubber knows) after EVERY command once the values are fetched, with the registry guard's own scan, and stops the preparation and taints the workspace.
//   - A PROCESS: a daemon the line started keeps the value in its environment and a same-user agent reads `/proc/<pid>/environ`. Every command run after the values were fetched carries `AGENTX_SECRET_LINE=<id>`
//     (a made-up id, never a value); when it ends, the container runner (devcontainer.ts `runContainerCommand`) runs `SWEEP_SCRIPT` in the same container: every process whose environment carries that id is killed, and
//     the sweep ends only when none is left (a process it cannot end stops the preparation). The id, not the value, is what is searched for, so no value is ever an argument.
//   - THE SHELL STATE FILE: a line that exports the value leaves it in the session's state file in the container's /tmp. The group's end removes the file and proves it is gone (shell-session.ts `closeShellSession`);
//     prepare.ts stops the preparation when a group that held a secret could not remove it.
import { RegistryTokenLeakError } from "./registry-guard.js";
import type { ContainerExec } from "./devcontainer.js";

/** The environment variable that marks a process as started by a command that ran while project secrets were held. A name, never a value; the id is made up per preparation. */
export const SECRET_LINE_MARKER = "AGENTX_SECRET_LINE";

export const SECRET_LEAK_WORDS = {
  file: "A setup step left a project secret where the agent can read it, so the preparation was stopped and the workspace will be set up again from a fresh clone",
  unfinished: "Rovara could not finish checking that no project secret was left in the workspace, so the preparation was stopped and the workspace will be set up again from a fresh clone",
  history: "A setup step changed a repository's history or objects (a commit, branch, tag, stash or object), where a project secret could ride into a pull request, so the preparation was stopped and the workspace will be set up again from a fresh clone",
  process: "A setup step left a process running that holds a project secret, and Rovara could not stop it, so the preparation was stopped and the workspace will be set up again from a fresh clone",
  state: "Rovara could not remove the setup shell's saved state, which can hold a project secret, so the preparation was stopped and the workspace will be set up again from a fresh clone",
} as const;

/** A project secret was left where the agent can read it. A kind of registry leak: the preparation stops and the workspace is tainted (prepare.ts), with these words. */
export class ProjectSecretLeakError extends RegistryTokenLeakError {
  constructor(message: string = SECRET_LEAK_WORDS.file) {
    super(message);
    this.name = "ProjectSecretLeakError";
  }
}

/** How long the sweep may take in the container (it signals, then waits for the processes to end). */
export const SWEEP_TIMEOUT_MS = 30_000;
export const SWEEP_LEFT_EXIT = 3;

/**
 * `bash -c <this> bash <id> [proc root]`. Kills every process whose environment holds `AGENTX_SECRET_LINE=<id>` (read from `<proc root>/<pid>/environ`, default /proc), except itself, then waits (up to 3 s) until none is
 * left alive. Exit 0: none left (also when the container has no readable /proc: there is nothing to read). Exit 3: one is still alive. The id is the only argument; no secret value is ever read or written here.
 */
export const SWEEP_SCRIPT = String.raw`
id=$1
proc=\${2:-/proc}
me=$$
holders() {
  local d p
  for d in "$proc"/[0-9]*; do
    [ -r "$d/environ" ] || continue
    p=\${d##*/}
    [ "$p" = "$me" ] && continue
    if tr '\0' '\n' < "$d/environ" 2>/dev/null | grep -qxF -- "${SECRET_LINE_MARKER}=$id"; then printf '%s\n' "$p"; fi
  done
}
for p in $(holders); do kill -KILL "$p" 2>/dev/null; done
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
  left=0
  for p in $(holders); do if kill -0 "$p" 2>/dev/null; then left=1; fi; done
  [ "$left" = 0 ] && exit 0
  sleep 0.1 2>/dev/null || sleep 1
done
exit ${SWEEP_LEFT_EXIT}
`.replaceAll("\\${", "${");

/**
 * Ends every process a marked command left behind, in the container it ran in. A sweep that cannot run, or that leaves a process alive, is a leak: the value may be in that process's environment, readable by the agent
 * that shares the container's user.
 */
export async function sweepSecretProcesses(exec: ContainerExec, id: string, procRoot?: string): Promise<void> {
  let result: Awaited<ReturnType<ContainerExec>>;
  try {
    result = await exec(["bash", "-c", SWEEP_SCRIPT, "bash", id, ...(procRoot === undefined ? [] : [procRoot])], { timeoutMs: SWEEP_TIMEOUT_MS });
  } catch {
    throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.process);
  }
  if (result.exitCode !== 0) throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.process);
}

/** The sweep, for a command that carried the marker (`id` is its value); a command with no marker has nothing to sweep. */
export const sweepMarkedProcesses = async (exec: ContainerExec, id: string | undefined): Promise<void> => { if (id !== undefined) await sweepSecretProcesses(exec, id); };
