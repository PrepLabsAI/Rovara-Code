// Beta 2026-12-09: the merge-tracking sweep looked up the repository's installation about four times and minted about seven installation tokens for each row it read (every phase of every row builds a bounded provider of its own),
// 250 to 400 ms each, about a fifth of the eight seconds a row has; 236 lookups and 403 mints an hour for sixteen pull requests. The bounded providers of one process now share the installation of an owner and the tokens
// minted for a repository and permission set, while every `installed()` still checks the org's binding afresh.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, agentXError } from "@agentx/contracts";
import { GitHubAppCredentialProvider, TOKEN_EXPIRY_MARGIN_MS, TOKEN_REUSE_MAX_MS, TRACKING_TOKEN_REUSE_MS, tokenUsableUntil } from "../../packages/broker/src/plugins/code-host/github/client.js";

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

function world(options: { bound?: () => Promise<void>; tokenAnswers?: number[]; expiresAt?: string | null } = {}) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const clock = { ms: Date.parse("2026-12-09T10:00:00Z") };
  const calls = { installation: 0, mint: 0, other: 0 };
  /** The permissions each mint asked for. */
  const minted: Array<Record<string, string>> = [];
  const answers = [...(options.tokenAnswers ?? [])];
  const provider = new GitHubAppCredentialProvider({
    credentialRef: "github", appId: "5002502", getPrivateKey: async () => pem, now: () => clock.ms,
    ...(options.bound === undefined ? {} : { requireInstallationBound: options.bound }),
    fetchImplementation: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (/^\/repos\/[^/]+\/[^/]+\/installation$/u.test(url.pathname)) { calls.installation += 1; return json(200, { id: 1, account: { login: "acme" } }); }
      if (url.pathname.endsWith("/access_tokens")) { calls.mint += 1; minted.push((JSON.parse(init?.body as string) as { permissions: Record<string, string> }).permissions); const status = answers.shift() ?? 201; return status === 201 ? json(201, { token: `token-${String(calls.mint)}`, ...(options.expiresAt === null ? {} : { expires_at: options.expiresAt ?? new Date(clock.ms + 3_600_000).toISOString() }) }) : json(status, { message: "x" }); }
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
  return { provider, clock, calls, minted, read };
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

  it("the reads a tracking row makes outside a phase budget (identity, feedback, changed files, commit parents, code owners, branch head, the pull request) mint one token per permission set for the provider's life, not one per call (beta 2026-12-09: three to four mints a row, every row, every minute)", async () => {
    const w = world();
    const scope = { orgId: IMPLICIT_COMPANY_ID };
    const p = w.provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const sha = "a".repeat(40);
    const reads = [
      () => p.getRepositoryIdentity!(REPO, scope),
      () => p.readCodeOwners!(REPO, "develop", scope),
      () => p.getCommitParents!(REPO, sha, scope),
      () => p.getBranchHead!(REPO, "develop", scope),
      () => p.getPullRequest!(REPO, 1, scope),
      () => p.getPullRequestChangedFiles!(REPO, 1, scope),
      () => p.getPullRequestFeedback!(REPO, 1, scope),
    ];
    for (let round = 0; round < 3; round += 1) for (const read of reads) await read().catch(() => undefined);
    // Three permission sets: contents; contents and pull requests; and the tracking row's one read token (contents, pull requests, issues, checks and statuses: the feedback read, which used to ask for its own set). Each is minted once for twenty-one reads.
    expect(w.calls.mint).toBe(3);
    expect(w.calls.installation).toBe(1);
    // Every token these reads reuse was minted for reads alone.
    expect(w.minted.map((permissions) => Object.values(permissions).every((level) => level === "read"))).toEqual([true, true, true]);
    // Batch GH: GitHub said each token lasts an hour, so all three are kept until five minutes before that (not five or ten minutes after their mint), then minted again, once each.
    w.clock.ms += 54 * 60_000;
    for (const read of reads) await read().catch(() => undefined);
    expect(w.calls.mint).toBe(3);
    w.clock.ms += 2 * 60_000;
    for (const read of reads) await read().catch(() => undefined);
    expect(w.calls.mint).toBe(6);
  });

  it("Batch GH: keeps a token until shortly before the expiry GitHub stated, and mints again after; the installation is kept", async () => {
    const w = world();
    await w.read();
    // Minted at 10:00, GitHub says it expires an hour on (11:00): used until 10:55.
    w.clock.ms += 60 * 60_000 - TOKEN_EXPIRY_MARGIN_MS - 1_000;
    await w.read();
    expect(w.calls.mint).toBe(1);
    w.clock.ms += 2_000;
    await w.read();
    expect(w.calls.mint).toBe(2);
    expect(w.calls.installation).toBe(1);
  });

  it("Batch GH: a token GitHub stated no expiry for is kept only the old reuse time; a stated expiry sooner than that is honoured", async () => {
    const none = world({ expiresAt: null });
    await none.read();
    none.clock.ms += TRACKING_TOKEN_REUSE_MS - 1_000;
    await none.read();
    expect(none.calls.mint).toBe(1);
    none.clock.ms += 2_000;
    await none.read();
    expect(none.calls.mint).toBe(2);
    const short = world({ expiresAt: "2026-12-09T10:08:00Z" });
    await short.read();
    short.clock.ms += 3 * 60_000 + 1_000;
    await short.read();
    expect(short.calls.mint).toBe(2);
  });

  it("Batch GH: how long a token is used (pure)", () => {
    const at = 1_000_000;
    expect(tokenUsableUntil(at, undefined, TRACKING_TOKEN_REUSE_MS)).toBe(at + TRACKING_TOKEN_REUSE_MS);
    expect(tokenUsableUntil(at, at + 60 * 60_000, TRACKING_TOKEN_REUSE_MS)).toBe(at + 60 * 60_000 - TOKEN_EXPIRY_MARGIN_MS);
    // Never longer than the cap, whatever expiry is stated.
    expect(tokenUsableUntil(at, at + 10 * 3_600_000, TRACKING_TOKEN_REUSE_MS)).toBe(at + TOKEN_REUSE_MAX_MS);
    expect(tokenUsableUntil(at, Number.NaN, TRACKING_TOKEN_REUSE_MS)).toBe(at + TRACKING_TOKEN_REUSE_MS);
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

/** Two companies, two GitHub accounts (`acme` on installation 1, `globex` on installation 2), one process: who may use which installation is the binding table alone. */
function twoCompanies() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const clock = { ms: Date.parse("2026-12-09T10:00:00Z") };
  const installationOf: Record<string, number> = { acme: 1, globex: 2 };
  const bindings = new Map<number, string>([[1, COMPANY_A], [2, COMPANY_B]]);
  const minted: string[] = [];
  /** Every read that is not a lookup or a mint: the repository it read and the token it carried. */
  const reads: Array<{ owner: string; authorization: string }> = [];
  const refuse = { next401: false };
  const provider = new GitHubAppCredentialProvider({
    credentialRef: "github", appId: "5002502", getPrivateKey: async () => pem, now: () => clock.ms,
    requireInstallationBound: async (orgId, installationId) => { if (bindings.get(installationId) !== orgId) throw agentXError("GITHUB_NOT_CONNECTED", "not connected"); },
    fetchImplementation: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const lookup = /^\/repos\/([^/]+)\/[^/]+\/installation$/u.exec(url.pathname);
      if (lookup) { const id = installationOf[lookup[1]!]!; return json(200, { id, account: { login: lookup[1] } }); }
      const mint = /^\/app\/installations\/(\d+)\/access_tokens$/u.exec(url.pathname);
      if (mint) { const token = `token-${mint[1]!}-${String(minted.length + 1)}`; minted.push(token); return json(201, { token, expires_at: "2026-12-09T11:00:00Z" }); }
      const owner = /^\/repos\/([^/]+)\//u.exec(url.pathname)?.[1] ?? "graphql";
      reads.push({ owner, authorization: new Headers(init?.headers).get("authorization") ?? "" });
      if (refuse.next401) { refuse.next401 = false; return json(401, { message: "Bad credentials" }); }
      const repo = `https://github.com/${owner}/svc`;
      if (url.pathname === `/repos/${owner}/svc/pulls/1`) return json(200, { ...pull, html_url: `${repo}/pull/1`, head: { ...pull.head, repo: { full_name: `${owner}/svc` } } });
      if (url.pathname === `/repos/${owner}/svc/pulls/1/reviews`) return json(200, []);
      if (url.pathname === "/graphql") return json(200, rollup);
      if (url.pathname.startsWith(`/repos/${owner}/svc/compare/`)) return json(200, { behind_by: 0 });
      if (url.pathname === `/repos/${owner}/svc/branches/develop`) return json(200, { name: "develop", protected: false });
      if (url.pathname === `/repos/${owner}/svc/rules/branches/develop`) return json(200, []);
      return json(404, { message: "Not Found" });
    }),
  });
  const read = (company: string, owner: string) => provider.getPullRequestStatus(`https://github.com/${owner}/svc`, 1, { orgId: company }, phase().budget);
  return { provider, clock, bindings, installationOf, minted, reads, refuse, read };
}
const COMPANY_A = "org_aaaaaaaaaaaaaaaaaaaa";
const COMPANY_B = "org_bbbbbbbbbbbbbbbbbbbb";

describe("the shared tokens never cross companies", () => {
  it("a company cannot get or use another company's kept token, and each installation's reads carry that installation's own token", async () => {
    const w = twoCompanies();
    await w.read(COMPANY_A, "acme");
    const mints = w.minted.length, reads = w.reads.length;
    // Company B asks for company A's repository while A's token is kept: refused by the binding, before any mint or read.
    await expect(w.read(COMPANY_B, "acme")).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
    expect(w.minted.length).toBe(mints);
    expect(w.reads.length).toBe(reads);
    // Company B's own repository gets a token of its own installation, never the one kept for installation 1.
    await w.read(COMPANY_B, "globex");
    expect(w.minted.some((token) => token.startsWith("token-2-"))).toBe(true);
    for (const read of w.reads) {
      if (read.owner === "acme") expect(read.authorization).toMatch(/^Bearer token-1-/u);
      if (read.owner === "globex") expect(read.authorization).toMatch(/^Bearer token-2-/u);
    }
  });

  it("an installation moved to another company within the reuse time stops the first company at once", async () => {
    const w = twoCompanies();
    await w.read(COMPANY_A, "acme");
    w.bindings.set(1, COMPANY_B);
    const reads = w.reads.length;
    await expect(w.read(COMPANY_A, "acme")).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
    expect(w.reads.length).toBe(reads);
    // The new owner passes its own check; the kept token is the installation's (it names no company), so it may be reused.
    await expect(w.read(COMPANY_B, "acme")).resolves.toMatchObject({ number: 1 });
  });

  it("a kept token GitHub answers 401 to (revoked: uninstalled or suspended) is forgotten, and the next read mints again", async () => {
    const w = twoCompanies();
    await w.read(COMPANY_A, "acme");
    const mints = w.minted.length;
    w.refuse.next401 = true;
    await expect(w.read(COMPANY_A, "acme")).rejects.toBeDefined();
    expect(w.minted.length).toBe(mints);
    await w.read(COMPANY_A, "acme");
    expect(w.minted.length).toBe(mints + 1);
  });

  it("a token is never reused past the reuse time, even when the clock goes back", async () => {
    const w = twoCompanies();
    await w.read(COMPANY_A, "acme");
    const mints = w.minted.length;
    w.clock.ms -= 60_000;
    await w.read(COMPANY_A, "acme");
    expect(w.minted.length).toBe(mints + 1);
  });
});

describe("the reused read tokens (reads outside a phase budget) never cross companies or installations", () => {
  const pr = (w: ReturnType<typeof twoCompanies>, company: string, owner: string) => w.provider.getPullRequest(`https://github.com/${owner}/svc`, 1, { orgId: company });

  it("a company is refused another company's repository before any mint or read while its token is kept, and each installation's reads carry its own token", async () => {
    const w = twoCompanies();
    await pr(w, COMPANY_A, "acme");
    const mints = w.minted.length, reads = w.reads.length;
    await expect(pr(w, COMPANY_B, "acme")).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
    expect(w.minted.length).toBe(mints);
    expect(w.reads.length).toBe(reads);
    await pr(w, COMPANY_B, "globex");
    await pr(w, COMPANY_A, "acme");
    expect(w.minted).toHaveLength(2);
    for (const read of w.reads) {
      if (read.owner === "acme") expect(read.authorization).toMatch(/^Bearer token-1-/u);
      if (read.owner === "globex") expect(read.authorization).toMatch(/^Bearer token-2-/u);
    }
  });

  it("checks the binding on every read: a binding removed while the token is kept refuses at once and reads nothing", async () => {
    const w = twoCompanies();
    await pr(w, COMPANY_A, "acme");
    const mints = w.minted.length, reads = w.reads.length;
    w.bindings.delete(1);
    await expect(pr(w, COMPANY_A, "acme")).rejects.toMatchObject({ code: "GITHUB_NOT_CONNECTED" });
    expect(w.minted.length).toBe(mints);
    expect(w.reads.length).toBe(reads);
  });

  it("an App installed again on the same account (a new installation id) never reads with the old installation's kept token", async () => {
    const w = twoCompanies();
    await pr(w, COMPANY_A, "acme");
    // The account's installation is now 3 and bound to the same company; installation 1 is gone.
    w.installationOf["acme"] = 3;
    w.bindings.delete(1);
    w.bindings.set(3, COMPANY_A);
    const reads = w.reads.length;
    await pr(w, COMPANY_A, "acme");
    expect(w.reads.slice(reads).map((read) => read.authorization)).toEqual([expect.stringMatching(/^Bearer token-3-/u)]);
  });

  it("a token kept for one repository is never used for another repository of the same installation", async () => {
    const w = twoCompanies();
    await pr(w, COMPANY_A, "acme");
    expect(w.minted).toHaveLength(1);
    const reads = w.reads.length;
    await w.provider.getPullRequest("https://github.com/acme/web", 1, { orgId: COMPANY_A }).catch(() => undefined);
    expect(w.minted).toHaveLength(2);
    expect(w.reads.slice(reads).map((read) => read.authorization)).toEqual([`Bearer ${w.minted[1]!}`]);
  });

  it("a kept read token GitHub answers 401 to is forgotten, and the next read mints again", async () => {
    const w = twoCompanies();
    await pr(w, COMPANY_A, "acme");
    const mints = w.minted.length;
    w.refuse.next401 = true;
    await expect(pr(w, COMPANY_A, "acme")).rejects.toBeDefined();
    expect(w.minted.length).toBe(mints);
    await pr(w, COMPANY_A, "acme");
    expect(w.minted.length).toBe(mints + 1);
    // A read answered 200 keeps the token.
    await pr(w, COMPANY_A, "acme");
    expect(w.minted.length).toBe(mints + 1);
  });

  it("a read token is never reused past the reuse time, even when the clock goes back", async () => {
    const w = twoCompanies();
    await pr(w, COMPANY_A, "acme");
    const mints = w.minted.length;
    w.clock.ms -= 60_000;
    await pr(w, COMPANY_A, "acme");
    expect(w.minted.length).toBe(mints + 1);
  });
});
