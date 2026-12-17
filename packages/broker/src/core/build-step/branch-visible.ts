// E2E-C r2 (2026-12-17, X2's second failure): the worker's push landed, then the pull request callback answered 503 about 1.8 s later with no log line. GitHub can answer a branch lookup with 404 for a moment after the
// push that made the branch. So the callback's read of the pushed branch is read again while it FAILS with the code host's "not available" answer (RUNTIME_UNAVAILABLE: a branch not yet visible, the host's own fault), for about
// 5 s in all. A read that SUCCEEDED is judged as it stands, never read again (a branch moved between reads cannot be waited for), and any other refusal (scope, a bad name, a disconnected host) is thrown at once.
import { AgentXError, type CodeHost, type HostScope, type RepositoryRef } from "@agentx/contracts";

/** The waits between reads of a pushed branch that is not visible yet: about 5 s in all. */
export const BRANCH_VISIBLE_DELAYS_MS: readonly number[] = [250, 500, 1_000, 1_250, 2_000];

/** Whether a failed branch read is one a moment can change: the host's RUNTIME_UNAVAILABLE (GitHub's 404 for a branch it does not show yet, its 5xx, a read that timed out). */
export const branchReadMayChange = (error: unknown): boolean => error instanceof AgentXError && error.code === "RUNTIME_UNAVAILABLE";

export interface BranchReadRetry { attempt: number; error: string }

/** The pushed branch's head, read again (`delaysMs`) while the read fails with an answer a moment can change. The last failure is thrown as it came. */
export async function pushedBranchHead(host: Pick<CodeHost, "branchHead">, repository: RepositoryRef, branch: string, scope: HostScope, options: {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (retry: BranchReadRetry) => void;
} = {}): Promise<string> {
  const delays = options.delaysMs ?? BRANCH_VISIBLE_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await host.branchHead(repository, branch, scope);
    } catch (error) {
      const delay = delays[attempt - 1];
      if (!branchReadMayChange(error) || delay === undefined) throw error;
      options.onRetry?.({ attempt, error: error instanceof Error ? error.name : "unknown" });
      await sleep(delay);
    }
  }
}
