// What Git said when a command failed under a wrapper error, as a label from a fixed list: the worker log (worker-log.ts) and the reason a task page shows for a snapshot that could not be taken
// (verification/candidate.ts) both read it here. Nothing of Git's text, a path or a command line is ever copied out.

export const GIT_CAUSES = ["ignored-path", "beyond-symlink", "index-lock", "pathspec-no-match", "bad-object", "no-space", "permission-denied", "ignore-check-failed", "other"] as const;
export type GitCause = (typeof GIT_CAUSES)[number];
/** What Git said, as a label: each pattern is Git's own wording for one known failure. The text itself is never copied (it names repository paths); a failure none of them covers is `other`. */
const GIT_CAUSE_PATTERNS: ReadonlyArray<readonly [GitCause, RegExp]> = [
  ["ignored-path", /paths are ignored by one of your \.gitignore files/u],
  ["beyond-symlink", /is beyond a symbolic link/u],
  ["index-lock", /Unable to create '[^']*\.lock'|\.lock': File exists|Another git process seems to be running/u],
  ["pathspec-no-match", /did not match any files?/u],
  ["bad-object", /Not a valid object name|bad object|bad (?:tree|commit|blob) object|failed to unpack tree object|missing (?:blob|tree|commit)\b|unable to read (?:tree|sha1 file)/iu],
  ["no-space", /No space left on device/u],
  ["permission-denied", /Permission denied/u],
];
const IGNORE_CHECK_FAILED = /could not tell which hidden paths Git already ignores/u;

/** The `cause` chain under an error: a few levels, never a cycle. */
export function causeChain(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let current: unknown = error instanceof Error ? error.cause : undefined; current instanceof Error && chain.length < 5 && !chain.includes(current); current = current.cause) chain.push(current);
  return chain;
}

/**
 * Node's exec error for a failed `git` command: what Git itself printed (stderr), and its exit status when it is a plausible one. Only what Git printed is matched: the error's own message also carries the command line, and a
 * path in it (a folder or file named `index.lock`, say) must not read as Git's complaint. An error with no stderr falls back to its message without that first line.
 */
function gitFailureIn(chain: readonly Error[]): { text: string; exitCode?: number } | undefined {
  const failed = chain.find((entry) => typeof (entry as { cmd?: unknown }).cmd === "string" && (entry as unknown as { cmd: string }).cmd.startsWith("git "));
  if (failed === undefined) return undefined;
  const { code, stderr } = failed as unknown as { code?: unknown; stderr?: unknown };
  const exitCode = typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255 ? code : undefined;
  const text = typeof stderr === "string" && stderr !== "" ? stderr : failed.message.replace(/^Command failed:[^\n]*\n?/u, "");
  return { text, ...(exitCode === undefined ? {} : { exitCode }) };
}

/**
 * The worker wraps a failed Git command as the `cause` of a plain sentence ("candidate repository x is not a readable Git worktree"), so the line would say only `internal`. This reads the cause chain for a failed Git
 * command and returns a label from a fixed list and Git's exit status, nothing of its text.
 */
export function gitCauseOf(error: unknown): { cause: GitCause; exitCode?: number } | undefined {
  const chain = causeChain(error);
  const failure = gitFailureIn(chain);
  if (failure === undefined) return undefined;
  const marked = chain.some((entry) => IGNORE_CHECK_FAILED.test(entry.message));
  const cause = GIT_CAUSE_PATTERNS.find(([, pattern]) => pattern.test(failure.text))?.[0] ?? (marked ? "ignore-check-failed" : "other");
  return { cause, ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }) };
}

