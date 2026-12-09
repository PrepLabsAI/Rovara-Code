// Beta 2026-12-09: the merge-tracking sweep looked up the repository's installation about four times and minted about seven installation tokens for each row it read (every phase of every row builds a bounded provider of its own),
// 250 to 400 ms each, about a fifth of the eight seconds a row has; 236 lookups and 403 mints an hour for sixteen pull requests. The bounded providers of one process now share the installation of an owner and the tokens
// minted for a repository and permission set, while every `installed()` still checks the org's binding afresh.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, agentXError } from "@agentx/contracts";
import { GitHubAppCredentialProvider, TRACKING_TOKEN_REUSE_MS } from "../../packages/broker/src/plugins/code-host/github/client.js";

const HEAD = "c".repeat(40);
const REPO = "https://github.com/acme/svc";
const pull = {
  number: 1, html_url: `${REPO}/pull/1`, state: "open", merged: false, draft: false, title: "t", body: null, merge_commit_sha: null, mergeable: true, mergeable_state: "clean",
  head: { ref: "feature", sha: HEAD, repo: { full_name: "acme/svc" } }, base: { ref: "develop" }, requested_reviewers: [], requested_teams: [],
};
const rollup = { data: { repository: { nameWithOwner: "acme/svc", pullRequest: { number: 1, headRefOid: HEAD, commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] } } } } };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
/** One phase's allowance: its own signal and request count, as the sweep gives each phase. */
const phase = () => ({ budget: { signal: new AbortController().signal, beforeRequest: () => undefined } });

function world(options: { bound?: () => Promise<void>; tokenAnswers?: number[] } = {}) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const clock = { ms: Date.parse("2026-12-09T10:00:00Z") };
  const calls = { installation: 0, mint: 0, other: 0 };
  const answers = [...(options.tokenAnswers ?? [])];
  const provider = new GitHubAppCredentialProvider({
    credentialRef: "github", appId: "5002502", getPrivateKey: async () => pem, now: () => clock.ms,
    ...(options.bound === undefined ? {} : { requireInstallationBound: options.bound }),
    fetchImplementation: (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (/^\/repos\/[^/]+\/[^/]+\/installation$/u.test(url.pathname)) { calls.installation += 1; return json(200, { id: 1, account: { login: "acme" } }); }
      if (url.pathname.endsWith("/access_tokens")) { calls.mint += 1; const status = answers.shift() ?? 201; return status === 201 ? json(201, { token: `token-${String(calls.mint)}`, expires_at: "2026-12-09T11:00:00Z" }) : json(status, { message: "x" }); }
      calls.other += 1;
      if (url.pathname === "/repos/acme/svc/pulls/1") return json(200, pull);
      if (url.pathname === "/repos/acme/svc/pulls/1/reviews") return json(200, []);
      if (url.pathname === "/graphql") return json(200, rollup);
      if (url.pathname.startsWith("/repos/acme/svc/compare/")) return json(200, { behind_by: 0 });
      if (url.pathname === "/repos/acme/svc/branches/develop") return json(200, { name: "develop", protected: false });
      if (url.pathname === "/repos/acme/svc/rules/branches/develop") return json(200, []);
      return json(404, { message: "Not Found" });
    }),
  });
  const read = () => provider.getPullRequestStatus(REPO, 1, { orgId: IMPLICIT_COMPANY_ID }, phase().budget);
  return { provider, clock, calls, read };
}

describe("tracking reads share the installation and its tokens across phases, rows and sweeps", () => {
  it("looks the installation up once and mints one token for three phases that each have a budget of their own", async () => {
    const w = world();
    await w.read(); await w.read(); await w.read();
    expect(w.calls.installation).toBe(1);
    // The status read asks for one permission set, whatever the number of phases or rows.
    expect(w.calls.mint).toBe(1);
    expect(w.calls.other).toBeGreaterThan(3);
  });

  it("mints again once the token is older than the reuse time, and keeps the installation", async () => {
    const w = world();
    await w.read();
    w.clock.ms += TRACKING_TOKEN_REUSE_MS - 1_000;
    await w.read();
    expect(w.calls.mint).toBe(1);
    w.clock.ms += 2_000;
    await w.read();
    expect(w.calls.mint).toBe(2);
    expect(w.calls.installation).toBe(1);
  });

  it("checks the org's binding on every read, so a binding removed after the token was kept refuses at once and reads nothing", async () => {
    let bound = true;
    const w = world({ bound: async () => { if (!bound) throw agentXError("GITHUB_NOT_CONNECTED", "not connected"); } });
    await w.read();
    const mints = w.calls.mint, others = w.calls.other;
    bound = false;
    await expect(w.read()).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
    expect(w.calls.mint).toBe(mints);
    expect(w.calls.other).toBe(others);
  });

  it("does not keep a refused mint, and an installation that GitHub no longer knows is looked up again and minted for (no waiting on itself)", async () => {
    const w = world({ tokenAnswers: [404, 201] });
    await expect(w.read()).resolves.toMatchObject({ number: 1 });
    expect(w.calls.installation).toBe(2);
    expect(w.calls.mint).toBe(2);
    // A refused mint is not kept: the status read falls back to the basic permissions (one more mint), and the next read asks for its own set again and reuses the basic one.
    const refused = world({ tokenAnswers: [500] });
    await expect(refused.read()).resolves.toMatchObject({ number: 1, checksUnavailable: true });
    expect(refused.calls.mint).toBe(2);
    const again = await refused.read();
    expect(again.checksUnavailable).toBeUndefined();
    expect(refused.calls.mint).toBe(3);
  });
});
