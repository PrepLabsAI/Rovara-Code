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
  /** For whoever reads a log or a test failure, never for a person: why the sweep gave up (pids, process names, states, users; no environment, no value). Bounded. */
  readonly diagnostic?: string;
  constructor(message: string = SECRET_LEAK_WORDS.file, diagnostic?: string) {
    super(message);
    this.name = "ProjectSecretLeakError";
    if (diagnostic !== undefined && diagnostic !== "") this.diagnostic = diagnostic.slice(0, 4_000);
  }
}

/** How long the sweep may take in the container (it signals, then waits for the processes to end). */
export const SWEEP_TIMEOUT_MS = 30_000;
export const SWEEP_LEFT_EXIT = 3;
/** The longest the script itself keeps ending and looking again (wall clock, whatever a busy machine does to each look). Under SWEEP_TIMEOUT_MS, so the script's own exit 3 is what reports a process it could not end. */
export const SWEEP_LOOK_SECONDS = 10;
/** Added to how long the command ran when the sweep is told its age: the exec that starts the command, the time before the sweep runs, and two clocks that are not read at the same moment. */
export const SWEEP_AGE_MARGIN_SECONDS = 30;

/**
 * `bash -c <this> bash <id> [proc root] [seconds]`. Every look reads `<proc root>/<pid>/environ` (default /proc) of every process except itself, and kills (SIGKILL) each one that is alive and holds `AGENTX_SECRET_LINE=<id>`.
 * The script ends 0 only after two looks in a row (0.1 s apart) found none alive and none unreadable. It kills in EVERY look, not once at the start: a process that was still starting when the first look ran (forked, or half way
 * through its exec, where its environment reads as empty for a moment) is not seen by that look, and a script that kills once and then only watches would wait for it to end by itself (and then fail the preparation).
 * Exit 0: none left (also when the container has no /proc: there is nothing to read). Exit 3: one is still alive, or one cannot be read, after SWEEP_LOOK_SECONDS (a third argument sets another bound, for tests).
 * The id is the only argument that names the marker; no secret value is ever read or written here.
 *
 * Cost of a look: ONE grep process reads every environ file in large blocks (`grep -lzxF`: the NUL-separated entries, whole-entry match; a fork or two per process, or the `read` builtin's one byte per read, made one
 * look take seconds on a busy host with a few hundred processes and environments of several KB). Plus one open() per process, with builtins, for the check below; only files that opened go to grep. If the image's grep has
 * no -z, a probe says so and every look reads each environ with the `read` builtin instead: slower, same answer. A grep that FAILS during a look (exit 2 or more: it was killed, or a process vanished while it read) is never
 * a clean look. If it only names /proc files it could not read (a process ended between the listing and the read), each of those whose process still exists is read again with the builtin reader; if it says
 * anything else, or nothing, the whole look is made again with the builtin reader. Before any kill the process is read once more (builtin) and killed only if it still holds the marker, so a pid that was reused between the look and the kill
 * is not hit.
 *
 * Which processes are read: those of the sweep's own user (the setup lines run as the container's remote user, and so does this sweep). A process of another user cannot hold the value unless a line made it (`sudo`, `su`,
 * a daemon started by the container's own init): the value is given to the line's own process only, and a process that changes user, like one that strips the marker from its environment, is outside what a sweep that
 * follows the marker can catch. Its /proc entry is owned by that user, so it is left alone. A process of OUR user whose environ cannot be opened (the open is refused: the process is not dumpable, or a security
 * module says no) is FAIL CLOSED: it counts as still holding the value, so the sweep ends 3 and the preparation stops. One exception, found on GitHub's ubuntu-26.04 runner (the user's own `systemd --user` and its pam
 * helper are not dumpable, and made every sweep end 3): when the caller gives the command's age (the fourth argument), an unreadable process that STARTED BEFORE THE COMMAND is not counted. Its environment was fixed when
 * it started, before this line's marker existed, so it cannot hold it; and the agent, the same user with the same rights, cannot read it either. A process that started during the command still counts.
 */
export const SWEEP_SCRIPT = String.raw`
id=$1
proc=\${2:-/proc}
limit=\${3:-${SWEEP_LOOK_SECONDS}}
me=$$
want="${SECRET_LINE_MARKER}=$id"
export LC_ALL=C
fast=0
if printf 'A=1\0%s\0' "$want" | grep -qzxF -- "$want" 2>/dev/null && ! printf 'A=1\0%sX\0' "$want" | grep -qzxF -- "$want" 2>/dev/null; then fast=1; fi
# Age: the caller says how long ago the line's command began (seconds, with a margin). A process that started before that cannot have been started by the command, and an environment is fixed when a process
# starts, so it cannot hold this line's marker. Used ONLY to decide that an unreadable process of ours is not one the command could have left (for example the user's own systemd manager, which is not dumpable).
# No age, no uptime or no readable start time: nothing is old, which is the fail-closed answer.
age=\${4:-}
cutoff=
if [ -n "$age" ]; then
  hz=$(getconf CLK_TCK 2>/dev/null)
  case "$hz" in ''|*[!0-9]*) hz=100;; esac
  up=
  { read -r up _ < "$proc/uptime"; } 2>/dev/null
  case "$up" in
    [0-9]*) cutoff=$(( (\${up%%.*} - age) * hz ));;
  esac
fi
# True if the process $1 started before the cutoff (field 22 of its stat, in clock ticks since boot, read after the command name, which may hold spaces and brackets).
old_process() {
  local line rest pid=$1
  [ -n "$cutoff" ] || return 1
  { IFS= read -r line < "$proc/$pid/stat"; } 2>/dev/null || return 1
  rest=\${line##*) }
  set -- $rest
  shift 19 2>/dev/null || return 1
  case "$1" in ''|*[!0-9]*) return 1;; esac
  [ "$1" -lt "$cutoff" ]
}
# Is the process $1 a holder RIGHT NOW (its environ read with the builtin)? Asked again just before a kill: the pid may have been reused since the look listed it.
holder_now() {
  local v
  { while IFS= read -r -d '' v || [ -n "$v" ]; do
    if [ "$v" = "$want" ]; then return 0; fi
  done < "$proc/$1/environ"; } 2>/dev/null
  return 1
}
# Kills $1 if it is alive and still a holder, and prints it.
strike() {
  if holder_now "$1" && kill -0 "$1" 2>/dev/null; then kill -KILL "$1" 2>/dev/null; echo "$1"; fi
}
# One look: prints a pid for each holder that was alive (and has been sent KILL), and U:<pid> for each process of ours whose environ cannot be opened.
look() {
  local d p f line out rc bad errs
  local -a ok=()
  for d in "$proc"/[0-9]*; do
    p=\${d##*/}
    [ "$p" = "$me" ] && continue
    if { : < "$d/environ"; } 2>/dev/null; then ok[\${#ok[@]}]="$d/environ"; elif [ -O "$d" ]; then old_process "$p" || echo "U:$p"; fi
  done
  if [ "$fast" = 1 ] && [ "\${#ok[@]}" -gt 0 ]; then
    out=$(grep -lzxF -- "$want" "\${ok[@]}" 2>&1); rc=$?
    if [ "$rc" -le 1 ]; then
      while IFS= read -r line; do
        case "$line" in */environ) p=\${line%/environ}; strike "\${p##*/}";; esac
      done < <(printf '%s\n' "$out")
      return 0
    fi
    # Exit 2 or more. A process that ended between the listing and the read is routine on a busy machine: grep says so for that one file and goes on. Each file grep named is asked again with the builtin
    # reader if its process still exists (one that is gone is gone; one of ours that cannot be opened is U). Anything grep said that is not about one /proc file, or no word at all (it was killed), is not a
    # clean look: the whole look is made again with the builtin reader.
    bad=0; errs=0
    while IFS= read -r line; do
      case "$line" in
        */environ) p=\${line%/environ}; strike "\${p##*/}";;
        "grep: "*)
          f=\${line#grep: }; f=\${f%: *}
          case "$f" in
            "$proc"/[0-9]*/environ)
              errs=$((errs + 1)); d=\${f%/environ}; p=\${d##*/}
              if [ -d "$d" ]; then
                if { : < "$f"; } 2>/dev/null; then strike "$p"; elif [ -O "$d" ]; then old_process "$p" || echo "U:$p"; fi
              fi;;
            *) bad=1;;
          esac;;
        "") ;;
        *) bad=1;;
      esac
    done < <(printf '%s\n' "$out")
    if [ "$bad" = 0 ] && [ "$errs" -gt 0 ]; then return 0; fi
  fi
  for line in "\${ok[@]}"; do
    p=\${line%/environ}
    strike "\${p##*/}"
  done
}
# Why the sweep gave up, for whoever reads the error (pids, names, states and users of processes; never an environment, never a value).
describe() {
  local p=$1 st
  st=$(grep -E '^(Name|State|PPid|Uid|NSpid):' "$proc/$p/status" 2>/dev/null | tr '\n\t' '  ')
  echo "pid=$p $st wchan=$(cat "$proc/$p/wchan" 2>/dev/null)"
}
giveup() {
  local reason p d t0 t1 ms
  if [ -n "$lastU" ]; then reason="own-user process whose environ cannot be opened"
  elif [ -n "$lastH" ]; then reason="holder still alive after KILL"
  else reason="no holder and none unreadable in the last look: the looks were too slow (or not enough clean looks fitted)"; fi
  echo "sweep gave up: $reason; looks=$looks seconds=$((SECONDS - start)) grep-look=$fast clean-in-a-row=$clean"
  for p in $lastH; do echo "holder: $(describe "$p")"; done
  for p in $lastU; do echo "unreadable: $(describe "$p")"; done
  echo "seen as holder in some look:\${seenH:- none}; seen unreadable in some look:\${seenU:- none}"
  if [ -z "$lastU" ] && [ -z "$lastH" ]; then
    for d in "$proc"/[0-9]*; do
      [ "$SECONDS" -gt $((end + 8)) ] && break
      p=\${d##*/}
      t0=$(date +%s%N 2>/dev/null)
      timeout 3 cat "$d/environ" > /dev/null 2>&1
      t1=$(date +%s%N 2>/dev/null)
      ms=$(( (t1 - t0) / 1000000 ))
      [ "$ms" -ge 200 ] 2>/dev/null && echo "slow read (\${ms} ms): $(describe "$p")"
    done
  fi
}
start=$SECONDS
end=$((SECONDS + limit))
clean=0
looks=0
lastU=""
lastH=""
seenU=""
seenH=""
while [ "$SECONDS" -lt "$end" ]; do
  left=0
  looks=$((looks + 1))
  lastU=""
  lastH=""
  for p in $(look); do
    left=1
    case "$p" in
      U:*) lastU="$lastU \${p#U:}"; case "$seenU" in *" \${p#U:} "*) ;; *) seenU="$seenU \${p#U:} ";; esac;;
      *) lastH="$lastH $p"; case "$seenH" in *" $p "*) ;; *) seenH="$seenH $p ";; esac;;
    esac
  done
  if [ "$left" = 0 ]; then
    clean=$((clean + 1))
    [ "$clean" -ge 2 ] && exit 0
  else
    clean=0
  fi
  sleep 0.1 2>/dev/null || sleep 1
done
giveup
exit ${SWEEP_LEFT_EXIT}
`.replaceAll("\\${", "${");

/**
 * Ends every process a marked command left behind, in the container it ran in. A sweep that cannot run, or that leaves a process alive, is a leak: the value may be in that process's environment, readable by the agent
 * that shares the container's user.
 */
export async function sweepSecretProcesses(exec: ContainerExec, id: string, procRoot?: string, commandAgeSeconds?: number): Promise<void> {
  let result: Awaited<ReturnType<ContainerExec>>;
  // The script's arguments are positional: id, proc root, look seconds, command age. An empty one is the default.
  const rest = commandAgeSeconds !== undefined ? [procRoot ?? "/proc", "", String(Math.max(0, Math.ceil(commandAgeSeconds)))] : procRoot !== undefined ? [procRoot] : [];
  try {
    result = await exec(["bash", "-c", SWEEP_SCRIPT, "bash", id, ...rest], { timeoutMs: SWEEP_TIMEOUT_MS });
  } catch (caught) {
    throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.process, `the sweep could not run: ${caught instanceof Error ? caught.name : "not an error"}`);
  }
  if (result.exitCode !== 0) throw new ProjectSecretLeakError(SECRET_LEAK_WORDS.process, `exit ${String(result.exitCode)}; ${result.stdout.trim()}`);
}

/**
 * The sweep, for a command that carried the marker (`id` is its value); a command with no marker has nothing to sweep. `commandAgeSeconds` is how long ago the command began (the caller adds a margin): a process of the
 * sweep's own user that cannot be read and that started before then is not one the command left (see SWEEP_SCRIPT).
 */
export const sweepMarkedProcesses = async (exec: ContainerExec, id: string | undefined, commandAgeSeconds?: number): Promise<void> => { if (id !== undefined) await sweepSecretProcesses(exec, id, undefined, commandAgeSeconds); };
