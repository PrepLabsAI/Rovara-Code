// ONE-PLAN 1210, N3: Get ready STARTS the app. After a repository's install and checks pass on the clean copy, the run starts the start command the repository's own files name (`detectAppStart`, read before any command ran), waits
// for the ready path to answer, and reports ONE fact in the row (`app`): the start, the port, the ready path and the 2xx status. Only that makes the project profile's Run-the-app capability verified; a start that did not
// answer says nothing (the capability stays missing, with its fix), and nothing here ever fails the repository's row.
//
// What it guarantees (each is a test):
//   - the command is the detector's, never the model's or the worker's invention, and is run only when it is made of plain words (no `;`, `&`, `|`, quote, backtick, redirect, substitution or newline): nothing else reaches the shell;
//   - it runs on the CLEAN copy in the fresh sandbox (no secret in it), after the install lines and checks, and the sandbox is disposed by the caller whatever happens (that also ends the app);
//   - a seed step the repository DECLARES (`agentx.e2e.recipe.seed`, read by `declaredSeedOf`) runs first, in the same script and the same sandbox, with its own time limit; a seed that fails ends the run before the app starts, and the row says why (`appFailure`);
//   - it needs a real answer: the ready path returns 2xx on the port within the time limit, and the app is still running when it does (a program that exited, or a port something else holds, is no proof);
//   - a time limit of its own (`APP_START_SECONDS`), never more than the run's own clock leaves.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { boundedReader, detectAppStart, seedFailureOf, seedPrelude, type AppStartCandidate } from "@agentx/environment";
import { trackedPathsOf } from "./environment-citations.js";

/** The longest the app may take to answer, in seconds, and the longest the whole probe command may run. */
export const APP_START_SECONDS = 90;
export const APP_PROBE_TIMEOUT_SECONDS = APP_START_SECONDS + 30;
/** What the probe prints on its last line, and what that line is read from. */
export const APP_STATUS_MARK = "ROVARA_APP_STATUS=";

/** What a run saw: the start that answered, on which port and ready path, with which 2xx status. */
export type AppStartFact = { start: string; port: number; health: string; status: number };

/** A command or path made only of plain words: letters, digits and `_ . / : = @ % + , - $` and spaces (a `$` names a variable such as `$PORT`; there is no way to substitute a command without `(`, a backtick or `{`). */
const PLAIN_WORDS = /^[A-Za-z0-9_./:=@%+,$ -]{1,500}$/u;
const PLAIN_PATH = /^\/[A-Za-z0-9_./~-]{0,200}$/u;

/** The reader of a clone's tracked files at the pinned commit (a file that is a link or too big is never read); shared by the scan and the app-start detector. */
export function trackedReader(directory: string, repo: string, commit: string) {
  return trackedPathsOf([{ name: repo, directory, resolvedCommit: commit }]).then((all) => boundedReader([...(all.get(repo) ?? new Set<string>())], async (path) => {
    const full = join(directory, path);
    const info = await lstat(full).catch(() => undefined);
    return info?.isFile() === true && info.size <= 256 * 1024 ? readFile(full, "utf8").catch(() => undefined) : undefined;
  }));
}

/** The repository's own start for its top folder, read from the clone BEFORE any command ran: the most trusted runnable candidate, or undefined (a library, a compose-only repository, nothing found). */
export async function appStartOfClone(directory: string, repo: string, commit: string): Promise<AppStartCandidate | undefined> {
  const bounded = await trackedReader(directory, repo, commit);
  return (await detectAppStart(bounded.reader)).find((candidate) => candidate.runnable);
}

/** The probe as one shell command, or undefined when the candidate is not made of plain words. The app is started in the background with PORT and HOST set (a port variable the repository declares is already in the candidate's own start line, `declaredListenOf`), polled once a second, and stopped; the last line says the status. */
export function appProbeCommand(candidate: Pick<AppStartCandidate, "start" | "port" | "health"> & { seed?: AppStartCandidate["seed"] }): string | undefined {
  if (!PLAIN_WORDS.test(candidate.start) || !PLAIN_PATH.test(candidate.health) || !Number.isInteger(candidate.port) || candidate.port < 1_024 || candidate.port > 65_535) return undefined;
  const url = `http://127.0.0.1:${String(candidate.port)}${candidate.health}`;
  return [
    // The seed step the repository declares runs first, in the same script (so "Show commands" shows it and the app inherits the variables it exports); a seed that fails ends the script before the app starts.
    ...(candidate.seed === undefined ? [] : [seedPrelude(candidate.seed)]),
    `PORT=${String(candidate.port)} HOST=0.0.0.0 ${candidate.start} >/dev/null 2>&1 &`,
    "app=$!", "status=000", "i=0",
    `while [ $i -lt ${String(APP_START_SECONDS)} ]; do`,
    // A program that already exited is not an app that is up, whatever answers on the port.
    "  kill -0 $app 2>/dev/null || break",
    `  status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 ${url} 2>/dev/null || true)`,
    '  case "$status" in 2??) break;; esac',
    "  i=$((i+1)); sleep 1", "done",
    // The last look: the app must still be running when it answered.
    'kill -0 $app 2>/dev/null || status=000',
    "kill $app 2>/dev/null",
    `echo "${APP_STATUS_MARK}$status"`,
  ].join("\n");
}

/** How long the whole probe may run: the app's wait and the margin, and the declared seed's own limit when there is one. */
export const appProbeSeconds = (candidate: Pick<AppStartCandidate, "seed">): number => APP_PROBE_TIMEOUT_SECONDS + (candidate.seed?.timeoutSeconds ?? 0);

/** The status the probe printed, when it is a 2xx answer. */
export function appStatusOf(output: string): number | undefined {
  const found = new RegExp(`${APP_STATUS_MARK}(\\d{3})\\s*$`, "u").exec(output.trimEnd());
  const status = found?.[1] === undefined ? undefined : Number(found[1]);
  return status !== undefined && status >= 200 && status <= 299 ? status : undefined;
}

/**
 * Starts the candidate with `exec` (the clean copy's shell, in the repository's own folder) and says what answered. Best effort: any failure, a refusal or a start that never answered is undefined, and the caller carries on.
 */
export async function proveAppStart(input: {
  candidate: AppStartCandidate | undefined;
  exec: (command: string, seconds: number, onData: (data: Buffer) => void) => Promise<number | null>;
  /** Told, once, why the app was not started when the repository's declared seed step failed (a plain sentence, never the app's output). */
  seedFailed?: (why: string) => void;
}): Promise<AppStartFact | undefined> {
  const { candidate } = input;
  if (candidate === undefined || !candidate.runnable) return undefined;
  const command = appProbeCommand(candidate);
  if (command === undefined) return undefined;
  let output = "";
  const exit = await input.exec(command, appProbeSeconds(candidate), (data) => { output = (output + data.toString("utf8")).slice(-4_096); }).catch(() => null);
  const failure = candidate.seed === undefined ? undefined : seedFailureOf(output, candidate.seed);
  if (failure !== undefined) input.seedFailed?.(failure);
  const status = exit === 0 ? appStatusOf(output) : undefined;
  return status === undefined ? undefined : { start: candidate.start, port: candidate.port, health: candidate.health, status };
}
