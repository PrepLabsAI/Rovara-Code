// The wait for GitHub to accept a repository token it has just issued, shared by both GitHub App clients (github-app.ts, the broker's own minting of clone and push tokens, and
// plugins/code-host/github/client.ts). Staging v0.4.9: `git clone` with a token GitHub had just issued sometimes got "Repository not found"; E2E-C r2 (2026-12-17): four of 65 `git push`
// calls failed 142 to 390 ms after the push token was issued, and a push with a fresh token worked every time. So the new token is checked against the request git makes first
// (`info/refs`) before it is handed over, and the wait goes on while GitHub answers that it does not know the token yet.
import type { RepositoryAccess } from "./repository-access.js";

export interface GitHubTokenReadinessOptions {
  /** Waits between probes; one more probe than there are delays is made at most. Default 150, 300, 600, 1200, 2400 ms (about 4.7 s in all). */
  delaysMs?: readonly number[];
  /** Reports each probe (never the token), for the broker log. */
  onProbe?: (event: GitHubTokenProbeEvent) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface GitHubTokenProbeEvent {
  repository: string;
  access: RepositoryAccess;
  attempt: number;
  /** HTTP status of the probe; absent when the probe itself failed. */
  status?: number;
  /**
   * `ready`: GitHub accepted the token; `not_found`: 404, the answer a clone turns into "Repository not found"; `unauthorized`: 401 to a push probe, the answer a push turns into "Authentication failed"
   * (waited on for a push only); `other`: any other status; `error`: the probe failed.
   */
  outcome: "ready" | "not_found" | "unauthorized" | "other" | "error";
  /** Milliseconds from the token being issued to this probe's answer. */
  sinceIssuedMs: number;
}

export const DEFAULT_TOKEN_READINESS_DELAYS_MS: readonly number[] = [150, 300, 600, 1_200, 2_400];
const PROBE_TIMEOUT_MS = 3_000;

/** What a probe's status says. A push probe's 401 is GitHub not knowing the new token yet, as a 404 is: waited on. Any other answer ends the wait. */
export function probeOutcomeOf(status: number, access: RepositoryAccess): GitHubTokenProbeEvent["outcome"] {
  if (status === 404) return "not_found";
  if (status === 401 && access === "push") return "unauthorized";
  return status >= 200 && status < 300 ? "ready" : "other";
}

/**
 * Asks GitHub's git endpoint for the repository's refs with the new token, as `git clone` (upload-pack) or `git push` (receive-pack) does, until GitHub stops answering that it does not know it (bounded by `delaysMs`).
 * It never refuses: a token that stays unaccepted is handed over all the same, so the worker reports GitHub's own error, and a failed probe changes nothing.
 */
export async function waitUntilGitAccepts(input: {
  readiness: GitHubTokenReadinessOptions | undefined;
  fetchImplementation: typeof fetch;
  now: () => number;
  repository: { owner: string; name: string };
  token: string;
  access: RepositoryAccess;
}): Promise<void> {
  const { readiness, repository, access } = input;
  if (readiness === undefined) return;
  const delays = readiness.delaysMs ?? DEFAULT_TOKEN_READINESS_DELAYS_MS;
  const sleep = readiness.sleep ?? ((ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }));
  const service = access === "push" ? "git-receive-pack" : "git-upload-pack";
  const url = `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}.git/info/refs?service=${service}`;
  const headers = { authorization: `Basic ${Buffer.from(`x-access-token:${input.token}`).toString("base64")}`, "user-agent": "git/2.45.0", accept: "*/*" };
  const issuedAt = input.now();
  for (let attempt = 0; ; attempt += 1) {
    const event = { repository: `${repository.owner}/${repository.name}`, access, attempt };
    let status: number;
    try {
      const response = await input.fetchImplementation(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "error" });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      readiness.onProbe?.({ ...event, outcome: "error", sinceIssuedMs: input.now() - issuedAt });
      return;
    }
    const outcome = probeOutcomeOf(status, access);
    readiness.onProbe?.({ ...event, status, outcome, sinceIssuedMs: input.now() - issuedAt });
    const delay = delays[attempt];
    if ((outcome !== "not_found" && outcome !== "unauthorized") || delay === undefined) return;
    await sleep(delay);
  }
}
