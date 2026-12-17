// What Git said when a command failed under a wrapper error, as a label from a fixed list: the worker log (worker-log.ts) and the reason a task page shows for a snapshot that could not be taken
// (verification/candidate.ts) both read it here. Nothing of Git's text, a path or a command line is ever copied out.

export const GIT_CAUSES = ["ignored-path", "beyond-symlink", "index-lock", "pathspec-no-match", "bad-object", "no-space", "permission-denied", "ignore-check-failed", "other"] as const;
/**
 * What a remote said to a push or a fetch (E2E-C r2): a refusal by the host's rules, a refused update, no permission, a credential the host did not take, a repository it did not find, the host's own fault, or the connection.
 * Apart from GIT_CAUSES (the snapshot's causes, each with its own phrase on the task page): a remote's answer is never a reason a snapshot failed.
 */
export const REMOTE_GIT_CAUSES = ["remote-policy-refused", "push-rejected", "remote-permission-refused", "auth-refused", "repository-not-found", "remote-server-error", "connection-failed"] as const;
export type GitCause = (typeof GIT_CAUSES)[number] | (typeof REMOTE_GIT_CAUSES)[number];
/** What Git said, as a label: each pattern is Git's own wording for one known failure. The text itself is never copied (it names repository paths); a failure none of them covers is `other`. */
const GIT_CAUSE_PATTERNS: ReadonlyArray<readonly [GitCause, RegExp]> = [
  ["ignored-path", /paths are ignored by one of your \.gitignore files/u],
  ["beyond-symlink", /is beyond a symbolic link/u],
  ["index-lock", /Unable to create '[^']*\.lock'|\.lock': File exists|Another git process seems to be running/u],
  ["pathspec-no-match", /did not match any files?/u],
  ["bad-object", /Not a valid object name|bad object|bad (?:tree|commit|blob) object|failed to unpack tree object|missing (?:blob|tree|commit)\b|unable to read (?:tree|sha1 file)/iu],
  ["no-space", /No space left on device/u],
  ["permission-denied", /Permission denied/u],
  // The remote's answers, refusals first: a protected branch or a hook's "no" is never mistaken for a connection fault, and a 403 never for a credential GitHub did not know yet.
  ["remote-policy-refused", /\bGH0\d\d\b|protected branch|\[remote rejected\]|hook declined|refusing to allow/iu],
  ["push-rejected", /\[rejected\]|non-fast-forward|\(fetch first\)|Updates were rejected/u],
  ["remote-permission-refused", /Permission to \S+ denied|The requested URL returned error: 403/u],
  ["auth-refused", /Authentication failed|Invalid username or (?:password|token)|The requested URL returned error: 401|could not read (?:Username|Password)/iu],
  ["repository-not-found", /Repository not found|repository '[^']*' not found|The requested URL returned error: 404/u],
  ["remote-server-error", /The requested URL returned error: 5\d\d|Internal Server Error|Service Unavailable|Bad Gateway/u],
  ["connection-failed", /Connection reset|Connection timed out|Connection refused|Could not resolve host|Failed to connect|Operation timed out|RPC failed|early EOF|remote end hung up|Empty reply from server|SSL_ERROR|SSL_read|GnuTLS|TLS connection|unable to access/iu],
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
/** The label of what Git printed (`text`: its stderr, and for a push its porcelain stdout too), from the fixed list; nothing of the text is kept. */
export function gitCauseOfText(text: string): GitCause {
  return GIT_CAUSE_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";
}

export function gitCauseOf(error: unknown): { cause: GitCause; exitCode?: number } | undefined {
  const chain = causeChain(error);
  const failure = gitFailureIn(chain);
  if (failure === undefined) return undefined;
  const marked = chain.some((entry) => IGNORE_CHECK_FAILED.test(entry.message));
  const cause = GIT_CAUSE_PATTERNS.find(([, pattern]) => pattern.test(failure.text))?.[0] ?? (marked ? "ignore-check-failed" : "other");
  return { cause, ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }) };
}

