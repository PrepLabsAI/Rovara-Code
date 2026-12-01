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
/** The longest the script itself keeps ending and looking again (wall clock, whatever a busy machine does to each look). Under SWEEP_TIMEOUT_MS, so the script's own exit 3 is what reports a process it could not end. */
export const SWEEP_LOOK_SECONDS = 10;

/**
 * `bash -c <this> bash <id> [proc root]`. Every look reads `<proc root>/<pid>/environ` (default /proc) of every process except itself, and kills (SIGKILL) each one that is alive and holds `AGENTX_SECRET_LINE=<id>`.
 * The script ends 0 only after two looks in a row (0.1 s apart) found none alive. It kills in EVERY look, not once at the start: a process that was still starting when the first look ran (forked, or half way through
 * its exec, where its environment reads as empty for a moment) is not seen by that look, and a script that kills once and then only watches would wait for it to end by itself (and then fail the preparation).
 * Exit 0: none left (also when the container has no readable /proc: there is nothing to read). Exit 3: one is still alive after SWEEP_LOOK_SECONDS. The id is the only argument; no secret value is ever read or written here.
 * A look forks nothing (the environment is read with the `read` builtin, as CONTAINER_KILL_SCRIPT does in devcontainer.ts): a fork or two per process made one look take seconds on a busy host with a few hundred processes.
 */
export const SWEEP_SCRIPT = String.raw`
id=$1
proc=\${2:-/proc}
me=$$
want="${SECRET_LINE_MARKER}=$id"
holders() {
  local d p v
  for d in "$proc"/[0-9]*; do
    [ -r "$d/environ" ] || continue
    p=\${d##*/}
    [ "$p" = "$me" ] && continue
    { while IFS= read -r -d '' v || [ -n "$v" ]; do
      if [ "$v" = "$want" ]; then printf '%s\n' "$p"; break; fi
    done < "$d/environ"; } 2>/dev/null
  done
}
end=$((SECONDS + ${SWEEP_LOOK_SECONDS}))
clean=0
while [ "$SECONDS" -lt "$end" ]; do
  left=0
  for p in $(holders); do
    if kill -0 "$p" 2>/dev/null; then left=1; kill -KILL "$p" 2>/dev/null; fi
  done
  if [ "$left" = 0 ]; then
    clean=$((clean + 1))
    [ "$clean" -ge 2 ] && exit 0
  else
    clean=0
  fi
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
