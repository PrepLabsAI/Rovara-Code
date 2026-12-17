// E2E-C r2 (2026-12-17): four of 65 publications stopped at "Rovara couldn't open the pull request automatically" because GitHub refused the `git push` 142 to 390 ms after the push token was issued; a push with a
// fresh token worked every time. The publication's push is tried again, at most twice, with a FRESH credential each time, when Git's answer is one that a moment and a new token can change: a credential the host did not
// take, a repository it did not find (both GitHub's answers to a token it has not taken in yet), the host's own fault (5xx) or the connection. A refusal by the host's rules (a protected branch, a hook), a refused update
// (not a fast-forward) and a missing permission are never tried again: they are real answers. What Git said is kept as the cause of the error, so the worker log names it (`gitCause`, `gitExitCode`), never its text.
import { gitCauseOfText, type GitCause } from "./git-failure-cause.js";

/** The answers a fresh credential and a moment can change. */
export const TRANSIENT_PUSH_CAUSES: ReadonlySet<GitCause> = new Set<GitCause>(["auth-refused", "repository-not-found", "remote-server-error", "connection-failed"]);
/** The waits before the second and the third try. */
export const PUSH_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/** What Git printed for a failed push (its stderr, and the porcelain stdout that names a rejected ref), as one label; an error that is not a Git process failure is `other`. */
export function pushFailureCauseOf(error: unknown): GitCause {
  if (typeof error !== "object" || error === null) return "other";
  const { stderr, stdout, message } = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const printed = [stderr, stdout].filter((part): part is string => typeof part === "string" && part !== "").join("\n");
  const text = printed !== "" ? printed : typeof message === "string" ? message.replace(/^Command failed:[^\n]*\n?/u, "") : "";
  return gitCauseOfText(text);
}

export interface PushRetryEvent {
  /** The try that failed, from 1. */
  attempt: number;
  cause: GitCause;
  /** Whether another try follows. */
  retrying: boolean;
}

/**
 * Runs `push` with a credential from `credential`, and again with a fresh one after a transient failure, at most `delaysMs.length` more times. Any other failure, and the last transient one, is thrown as it came. A failure
 * to get the credential is never retried here (it carries the broker's own answer).
 */
export async function pushWithFreshCredentialRetry<C>(input: {
  credential: () => Promise<C>;
  push: (credential: C) => Promise<void>;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onFailure?: (event: PushRetryEvent) => void;
}): Promise<void> {
  const delays = input.delaysMs ?? PUSH_RETRY_DELAYS_MS;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }));
  for (let attempt = 1; ; attempt += 1) {
    const credential = await input.credential();
    try {
      await input.push(credential);
      return;
    } catch (error) {
      const cause = pushFailureCauseOf(error);
      const delay = delays[attempt - 1];
      const retrying = TRANSIENT_PUSH_CAUSES.has(cause) && delay !== undefined;
      try { input.onFailure?.({ attempt, cause, retrying }); } catch { /* a report never changes the push */ }
      if (!retrying) throw error;
      await sleep(delay);
    }
  }
}
