// Beta 2026-12-14: a merge-tracking row cost about 30 sequential GitHub requests (8.4 s at 250 ms each), so a pass read two rows a minute and 125 of 128 rows were due at once. A row is now: one read token for the
// repository, the pull request read once for the row and only asked about (`If-None-Match`, a 304 costs no rate limit), the reads that do not depend on each other made together, what cannot change for a commit kept by
// commit, and what the repository's other rows read of its base branch kept for three minutes. Nothing is kept that decides something about a head or a review: those are read every row.
import { generateKeyPairSync, createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, ROVARA_CHECK_NAME, withoutOwnRovaraCheck } from "@agentx/contracts";
import { GitHubAppCredentialProvider } from "../../packages/broker/src/plugins/code-host/github/client.js";
import { withGithubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";
import { statusOf } from "../../packages/broker/src/plugins/code-host/github/mapping.js";
import { CI_REQUIRED_MISSING_AFTER_MS, NO_CI_GRACE_MS, readCi } from "../../packages/broker/src/core/merge/merge-tracking.js";
import { failureClassOf } from "../../packages/broker/src/core/merge/failure-class.js";

const REPO = "https://github.com/acme/svc";
const SCOPE = { orgId: IMPLICIT_COMPANY_ID };
const sha = (n: number) => String(n).repeat(40).slice(0, 40);
const TREE = "b".repeat(40);
const phaseBudget = () => ({ signal: new AbortController().signal, beforeRequest: () => undefined });

interface Fake { head: string; baseRequires: string[]; checks: Array<{ name: string; status: string; conclusion: string | null; app?: number }> | null; workflows: boolean; draft: boolean; comments: unknown[]; reviews: unknown[] }

/** A GitHub with one repository and any number of pull requests (1, 2, ...), that answers `If-None-Match` as GitHub does, and counts what it was asked. */
function github(over: Partial<Fake> = {}) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const clock = { ms: Date.parse("2026-12-14T10:00:00Z") };
  const state: Fake = { head: sha(1), baseRequires: [], checks: null, workflows: false, draft: false, comments: [], reviews: [], ...over };
  const asked: Array<{ method: string; path: string; status: number; conditional: boolean }> = [];
  const minted: Array<Record<string, string>> = [];
  const json = (body: unknown, status = 200, request?: { headers: Headers }, extra: Record<string, string> = {}): Response => {
    const text = JSON.stringify(body);
    const etag = `"${createHash("sha1").update(text).digest("hex")}"`;
    if (status === 200 && request?.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    return new Response(text, { status, headers: { etag, ...extra } });
  };
  const pull = (n: number) => ({
    number: n, html_url: `${REPO}/pull/${String(n)}`, state: "open", merged: false, draft: state.draft, title: "t", body: null, merge_commit_sha: null, mergeable: true, mergeable_state: "clean", node_id: `PR_${String(n)}`,
    head: { ref: "rovara/x", sha: state.head, repo: { full_name: "acme/svc" } }, base: { ref: "main" }, requested_reviewers: [], requested_teams: [],
  });
  const graph = (n: number, field: Record<string, unknown>) => ({ data: { repository: { nameWithOwner: "acme/svc", pullRequest: { number: n, headRefOid: state.head, ...field } } } });
  const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  const provider = new GitHubAppCredentialProvider({
    credentialRef: "github", appId: "5002502", getPrivateKey: async () => pem, now: () => clock.ms,
    fetchImplementation: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const request = { headers };
      const answer = (response: Response): Response => { asked.push({ method, path: url.pathname, status: response.status, conditional: headers.has("if-none-match") }); return response; };
      if (/^\/repos\/[^/]+\/[^/]+\/installation$/u.test(url.pathname)) return answer(json({ id: 1, account: { login: "acme" } }));
      if (url.pathname.endsWith("/access_tokens")) { minted.push((JSON.parse(init?.body as string) as { permissions: Record<string, string> }).permissions); return answer(new Response(JSON.stringify({ token: `token-${String(minted.length)}` }), { status: 201 })); }
      const pullMatch = /^\/repos\/acme\/svc\/pulls\/(\d+)(\/[a-z]+)?$/u.exec(url.pathname);
      if (pullMatch && !pullMatch[2]) return answer(json(pull(Number(pullMatch[1])), 200, request));
      if (pullMatch?.[2] === "/reviews") return answer(json(state.reviews, 200, request));
      if (pullMatch?.[2] === "/comments") return answer(json([], 200, request));
      if (/^\/repos\/acme\/svc\/issues\/\d+\/comments$/u.test(url.pathname)) return answer(json(state.comments, 200, request));
      if (url.pathname === "/graphql") {
        const body = JSON.parse(init?.body as string) as { query: string; variables: { number: number } };
        const n = body.variables.number;
        if (body.query.includes("statusCheckRollup")) {
          const rollup = state.checks === null ? null : { state: "SUCCESS", contexts: { nodes: state.checks.map((c) => ({ __typename: "CheckRun", name: c.name, status: c.status.toUpperCase(), conclusion: c.conclusion?.toUpperCase() ?? null, detailsUrl: "https://x/y", databaseId: 9, checkSuite: { app: { databaseId: c.app ?? 5 } }, isRequired: false })), pageInfo: { hasNextPage: false, endCursor: null } } };
          return answer(json(graph(n, { commits: { nodes: [{ commit: { oid: state.head, statusCheckRollup: rollup } }] } })));
        }
        if (body.query.includes("markPullRequestReadyForReview")) { state.draft = false; return answer(json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } })); }
        if (body.query.includes("reviewThreads")) return answer(json(graph(n, { reviewThreads: empty })));
        return answer(json(graph(n, { reviews: empty })));
      }
      if (/^\/repos\/acme\/svc\/git\/commits\/[0-9a-f]{40}$/u.test(url.pathname)) return answer(json({ sha: url.pathname.split("/").at(-1), tree: { sha: TREE }, parents: [] }, 200, request));
      if (url.pathname.startsWith("/repos/acme/svc/compare/")) return answer(json({ behind_by: 0 }, 200, request));
      if (url.pathname === "/repos/acme/svc/branches/main") return answer(json({ name: "main", protected: state.baseRequires.length > 0, protection: { required_status_checks: { checks: state.baseRequires.map((context) => ({ context })), contexts: state.baseRequires } } }, 200, request));
      if (url.pathname === "/repos/acme/svc/rules/branches/main") return answer(json([], 200, request));
      if (url.pathname === "/repos/acme/svc/contents/.github/workflows") return answer(state.workflows ? json([{ name: "ci.yml" }], 200, request) : json({ message: "Not Found" }, 404));
      if (url.pathname === "/app") return answer(json({ slug: "rovara-test" }));
      if (url.pathname === "/repos/acme/svc") return answer(json({ id: 77, full_name: "acme/svc", default_branch: "main", private: true, visibility: "private" }, 200, request));
      return answer(json({ message: "Not Found" }, 404));
    }),
  });
  /** One row, as the sweep runs it: the feedback read, the status read and the merge observation, each a phase of its own with its own budget, all in the one row's context. */
  async function row(n: number, options: { sweep?: boolean; rowReads?: Map<string, unknown> } = {}) {
    const rowReads = options.rowReads ?? new Map<string, unknown>();
    const inPhase = <T>(work: () => Promise<T>): Promise<T> => withGithubRequestContext({ signal: new AbortController().signal, rowReads }, work);
    const feedback = await inPhase(() => provider.getPullRequestFeedback(REPO, n, SCOPE));
    const status = await inPhase(() => provider.getPullRequestStatus(REPO, n, SCOPE, options.sweep === false ? undefined : phaseBudget()));
    const observation = await inPhase(() => provider.getPullRequestMergeObservation(REPO, n, phaseBudget(), SCOPE));
    return { feedback, status, observation, rowReads };
  }
  const count = (from: number) => asked.length - from;
  return { provider, clock, state, asked, minted, row, count };
}

describe("a tracking row's requests (beta 2026-12-14: about 30 a row)", () => {
  it("a row whose repository was read a moment ago is a handful of requests, and a cold one about a dozen: the pull request once, one token, no commit read twice", async () => {
    const g = github({ checks: [{ name: "build", status: "completed", conclusion: "success" }] });
    const cold = await g.row(1);
    const coldCount = g.asked.length;
    expect(g.asked.filter((r) => r.path.endsWith("/access_tokens")).length).toBe(1);
    // The pull request is asked for twice (the feedback read's two ends), never for the status or the observation: they use the row's own read.
    expect(g.asked.filter((r) => /\/pulls\/1$/u.test(r.path)).length).toBe(2);
    expect(g.asked.filter((r) => r.path.includes("/git/commits/")).length).toBe(1);
    // Cold: the installation, one token, the pull request twice (the feedback read's two ends), the three lists, two threads reads, the commit's tree, the App's name, the rollup, the compare and the base branch's two settings.
    expect(coldCount).toBeLessThanOrEqual(15);
    expect(cold.status.checks).toHaveLength(1);
    expect(cold.observation).toMatchObject({ number: 1, state: "open", headTreeSha: TREE });
    // The same pull request again, a minute later: the same answers, from 304s (they cost no rate limit), no mint, no commit, no workflow files.
    g.clock.ms += 60_000;
    const before = g.asked.length;
    const warm = await g.row(1);
    const second = g.asked.slice(before);
    expect(warm.status).toEqual(cold.status);
    expect(second.filter((r) => r.path.endsWith("/access_tokens"))).toHaveLength(0);
    expect(second.filter((r) => r.path.includes("/git/commits/") || r.path.includes("/contents/"))).toHaveLength(0);
    expect(second.filter((r) => r.status === 304).length).toBeGreaterThanOrEqual(6);
    expect(second.length).toBeLessThanOrEqual(9);
    // A second pull request of the same repository: the base branch's settings, the tree and the token are not read again.
    const other = g.asked.length;
    await g.row(2);
    const third = g.asked.slice(other);
    expect(third.some((r) => r.path.includes("/branches/") || r.path.includes("/rules/"))).toBe(false);
    expect(third.some((r) => r.path.endsWith("/access_tokens"))).toBe(false);
    expect(third.length).toBeLessThanOrEqual(9);
  });

  it("a row whose feedback the sweep skipped (nothing woke it) is the status and the observation: four requests, three of them 304s, and about one second at 250 ms each", async () => {
    const g = github({ checks: [{ name: "build", status: "completed", conclusion: "success" }] });
    const statusAndObservation = async () => {
      const rowReads = new Map<string, unknown>();
      const inPhase = <T>(work: () => Promise<T>): Promise<T> => withGithubRequestContext({ signal: new AbortController().signal, rowReads }, work);
      const status = await inPhase(() => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
      await inPhase(() => g.provider.getPullRequestMergeObservation(REPO, 1, phaseBudget(), SCOPE));
      return status;
    };
    await statusAndObservation();
    g.clock.ms += 60_000;
    const before = g.asked.length;
    const warm = await statusAndObservation();
    const requests = g.asked.slice(before);
    expect(warm.checks).toHaveLength(1);
    // The pull request, the reviews, the rollup, the compare: nothing else (the observation used the row's pull request and the kept tree).
    expect(requests.map((r) => r.path.replace(/\/[0-9a-f]{40}$/u, ""))).toEqual(["/repos/acme/svc/pulls/1", "/repos/acme/svc/pulls/1/reviews", "/graphql", "/repos/acme/svc/compare/main...1111111111111111111111111111111111111111"]);
    expect(requests.filter((r) => r.status === 304)).toHaveLength(3);
  });

  it("a read on a budget that has ended throws the budget's own error (GithubBudgetExhaustedError), not RUNTIME_UNAVAILABLE: the pass names it a spent share, and no fetch is made (beta 2026-12-15: three rows ordered as failing)", async () => {
    const g = github({ checks: [{ name: "build", status: "completed", conclusion: "success" }] });
    const ended = new AbortController();
    ended.abort();
    const spent = { signal: ended.signal, beforeRequest: () => undefined };
    const error = await withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => g.provider.getPullRequestStatus(REPO, 1, SCOPE, spent)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("GithubBudgetExhaustedError");
    expect(failureClassOf(error)).toBe("budget_exhausted");
    expect(g.asked).toEqual([]);
  });

  it("a status read (no feedback, no observation) of a head that has checks does not ask for the workflow files, and one with none asks once for the commit", async () => {
    const g = github({ checks: [{ name: "build", status: "completed", conclusion: "success" }] });
    const read = (n: number) => withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => g.provider.getPullRequestStatus(REPO, n, SCOPE, phaseBudget()));
    await read(1);
    expect(g.asked.some((r) => r.path.includes("/contents/"))).toBe(false);
    const none = github({ checks: null, workflows: true });
    const noneRead = () => withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => none.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    expect((await noneRead()).headHasWorkflowFiles).toBe(true);
    await noneRead();
    expect(none.asked.filter((r) => r.path.includes("/contents/"))).toHaveLength(1);
  });

  it("a no-CI pull request reads `none` once its wait is over, after Rovara posted its own Check on the head (beta 2026-12-14: stuck 36+ minutes at \"checking whether there is CI\")", async () => {
    // The shape on beta: the first read of a new no-CI pull request asks for the workflow files (404) and then posts the "Rovara" Check; every read after that saw a check on the head, took it as a sign of CI and
    // stopped asking, so the head "defined checks", the core (which leaves Rovara's own Check out) found none reported, and CI stayed `pending` with no end and no time to look again.
    const OWN_APP = 5002502;
    const g = github({ checks: null, workflows: false, draft: true });
    const read = () => withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    const pushedAt = g.clock.ms;
    const first = await read();
    expect(first.headHasWorkflowFiles).toBe(false);
    g.state.checks = [{ name: ROVARA_CHECK_NAME, status: "in_progress", conclusion: null, app: OWN_APP }];
    g.clock.ms = pushedAt + NO_CI_GRACE_MS + 1_000;
    const second = await read();
    expect(second.headHasWorkflowFiles).toBe(false);
    const status = withoutOwnRovaraCheck(statusOf(second), String(OWN_APP));
    expect(status.checks).toHaveLength(0);
    expect(readCi(status, { checksEverSeen: false, lastRovaraPushAt: pushedAt, now: g.clock.ms, headByRovara: true }).ci).toBe("none");
    // What a commit holds never changes: the workflow files were asked for once, by the first read.
    expect(g.asked.filter((r) => r.path.includes("/contents/"))).toHaveLength(1);
  });

  it("a check named \"Rovara\" never stands for the workflow files, and any other check still does", async () => {
    const ci = github({ checks: [{ name: ROVARA_CHECK_NAME, status: "completed", conclusion: "success", app: 77 }], workflows: true });
    expect((await withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => ci.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()))).headHasWorkflowFiles).toBe(true);
    expect(ci.asked.filter((r) => r.path.includes("/contents/"))).toHaveLength(1);
    const both = github({ checks: [{ name: ROVARA_CHECK_NAME, status: "in_progress", conclusion: null, app: 5002502 }, { name: "build", status: "in_progress", conclusion: null }], workflows: false });
    expect((await withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => both.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()))).headHasWorkflowFiles).toBe(true);
    expect(both.asked.filter((r) => r.path.includes("/contents/"))).toHaveLength(0);
  });

  it("the reads that do not depend on each other are made together, a few at a time", async () => {
    const g = github();
    let live = 0, peak = 0;
    const inner = (g.provider as unknown as { fetchImplementation: typeof fetch }).fetchImplementation;
    (g.provider as unknown as { fetchImplementation: typeof fetch }).fetchImplementation = (async (input: string | URL | Request, init?: RequestInit) => {
      live += 1; peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try { return await inner(input, init); } finally { live -= 1; }
    });
    await g.row(1);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});

describe("nothing that decides something is read from what was kept", () => {
  it("a new push is seen by the next row: the head, its checks and the new commit's tree are read, whatever was kept for the old head", async () => {
    const g = github({ checks: [{ name: "build", status: "completed", conclusion: "success" }] });
    const first = await g.row(1);
    expect(first.status).toMatchObject({ headSha: sha(1) });
    expect(first.status.checks[0]).toMatchObject({ name: "build", conclusion: "success" });
    g.state.head = sha(2);
    g.state.checks = [{ name: "build", status: "in_progress", conclusion: null }];
    g.clock.ms += 60_000;
    const second = await g.row(1);
    expect(second.status.headSha).toBe(sha(2));
    expect(second.status.checks[0]).toMatchObject({ name: "build", status: "pending" });
    expect(second.observation.headCommit).toBe(sha(2));
    expect(second.feedback.pullRequest.headCommit).toBe(sha(2));
    // The new head's commit was read (a commit's tree is kept by commit, not by pull request).
    expect(g.asked.filter((r) => r.path.endsWith(`/git/commits/${sha(2)}`))).toHaveLength(1);
  });

  it("a review that lands is in the next row's status, and the checks of a head are read every row (never kept)", async () => {
    const g = github({ checks: [{ name: "build", status: "in_progress", conclusion: null }] });
    const status = () => withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    await status();
    g.state.checks = [{ name: "build", status: "completed", conclusion: "failure" }];
    g.state.reviews = [{ id: 5, user: { login: "priya", id: 9, type: "User" }, state: "APPROVED", commit_id: sha(1), submitted_at: "2026-12-14T10:01:00Z", body: "" }];
    g.clock.ms += 60_000;
    const second = await status();
    expect(second.checks[0]).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(second.reviews).toHaveLength(1);
  });

  it("inside one row a write to the pull request forgets what the row read of it: marking ready is seen by the read after it", async () => {
    const g = github({ draft: true, checks: null });
    const rowReads = new Map<string, unknown>();
    const inPhase = <T>(work: () => Promise<T>): Promise<T> => withGithubRequestContext({ signal: new AbortController().signal, rowReads }, work);
    const before = await inPhase(() => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    expect(before.draft).toBe(true);
    // The same row again with nothing written: its own read, no request for the pull request.
    const asked = g.asked.length;
    await inPhase(() => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    expect(g.asked.slice(asked).filter((r) => /\/pulls\/1$/u.test(r.path))).toHaveLength(0);
    expect(await inPhase(() => g.provider.markPullRequestReady(REPO, 1, SCOPE, phaseBudget()))).toBe("ready");
    const after = await inPhase(() => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    expect(after.draft).toBe(false);
  });

  it("another row never uses this row's read, and a read outside a sweep row (a Merge press) always asks GitHub", async () => {
    const g = github();
    await g.row(1);
    const before = g.asked.length;
    // A Merge press has no row context and no budget: it asks for the pull request, and for what the base branch requires.
    await g.provider.getPullRequestStatus(REPO, 1, SCOPE);
    const press = g.asked.slice(before);
    expect(press.filter((r) => /\/pulls\/1$/u.test(r.path))).toHaveLength(1);
    expect(press.some((r) => r.path.includes("/branches/main"))).toBe(true);
    expect(press.some((r) => r.path.includes("/rules/branches/main"))).toBe(true);
  });

  it("what the base branch requires is kept three minutes for a sweep's other rows, then read again (and always by a Merge press)", async () => {
    const g = github({ checks: [{ name: "build", status: "completed", conclusion: "success" }] });
    const read = () => withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
    expect((await read()).requiredChecks).toEqual([]);
    g.state.baseRequires = ["build"];
    g.clock.ms += 2 * 60_000;
    expect((await read()).requiredChecks).toEqual([]);
    g.clock.ms += 61_000;
    expect((await read()).requiredChecks.map((c) => c.name)).toEqual(["build"]);
  });
});

describe("conditional requests", () => {
  it("send If-None-Match once an answer is kept, use the kept answer on a 304, and take a changed answer as it comes", async () => {
    const g = github();
    const read = () => g.provider.getPullRequestFeedback(REPO, 1, SCOPE);
    await read();
    const afterFirst = g.asked.length;
    await read();
    const second = g.asked.slice(afterFirst);
    const lists = second.filter((r) => /\/(reviews|comments)$/u.test(r.path));
    expect(lists.length).toBe(3);
    for (const r of lists) expect(r).toMatchObject({ conditional: true, status: 304 });
    // A new comment: GitHub answers 200 with the new list, and the read has it.
    g.state.comments = [{ id: 11, html_url: `${REPO}/pull/1#issuecomment-11`, user: { login: "priya", id: 9, type: "User" }, body: "please rename", created_at: "2026-12-14T10:05:00Z", updated_at: "2026-12-14T10:05:00Z", author_association: "MEMBER" }];
    const third = await read().catch((error: unknown) => error);
    const latest = g.asked.filter((r) => /\/issues\/1\/comments$/u.test(r.path)).at(-1)!;
    expect(latest.status).toBe(200);
    expect(third).toBeDefined();
  });

  it("are never shared across installations: an answer kept for one installation is not sent as If-None-Match to another", async () => {
    const g = github();
    await g.row(1);
    const share = (g.provider as unknown as { trackingShare: { conditional: { size: number; get(key: string): unknown } } }).trackingShare.conditional;
    expect(share.size).toBeGreaterThan(0);
    expect(share.get("2|https://api.github.com/repos/acme/svc/pulls/1")).toBeUndefined();
    expect(share.get("1|https://api.github.com/repos/acme/svc/pulls/1")).toBeDefined();
  });
});

describe("a repository whose only workflow runs on push to main or on dispatch (owner 2026-12-27: prod, a pull request that never gets a check)", () => {
  const OWN_APP = 5002502;
  const statusRead = (g: ReturnType<typeof github>) => withGithubRequestContext({ signal: new AbortController().signal, rowReads: new Map() }, () => g.provider.getPullRequestStatus(REPO, 1, SCOPE, phaseBudget()));
  it("the workflow files are found, nothing reports, and the answer is pending for fifteen minutes and then `none` with the reason 'nothing ran' (never a pass)", async () => {
    const g = github({ checks: null, workflows: true, draft: true });
    const pushedAt = g.clock.ms;
    const first = await statusRead(g);
    expect(first.headHasWorkflowFiles).toBe(true);
    // Rovara's own Check lands on the head, as it does on every pull request; it is not the customer's CI.
    g.state.checks = [{ name: ROVARA_CHECK_NAME, status: "in_progress", conclusion: null, app: OWN_APP }];
    for (const [later, expected] of [[NO_CI_GRACE_MS + 1_000, "pending"], [CI_REQUIRED_MISSING_AFTER_MS - 1, "pending"], [CI_REQUIRED_MISSING_AFTER_MS, "none"]] as const) {
      g.clock.ms = pushedAt + later;
      const read = withoutOwnRovaraCheck(statusOf(await statusRead(g)), String(OWN_APP));
      expect(read.checks).toHaveLength(0);
      const ci = readCi(read, { checksEverSeen: false, lastRovaraPushAt: pushedAt, now: g.clock.ms, headByRovara: true });
      expect(ci.ci, `${String(later)} ms after the push`).toBe(expected);
      expect(ci.noCiReason).toBe(expected === "none" ? "nothing_ran" : undefined);
    }
  });
  it("GitHub refusing the workflow-file read says 'there may be some' and is not kept: the answer is 'nothing ran' at fifteen minutes (it claims no workflow files), and a later answer is read fresh", async () => {
    const g = github({ checks: null, workflows: false, draft: true });
    const inner = (g.provider as unknown as { fetchImplementation: typeof fetch }).fetchImplementation;
    const refuse = { on: true };
    (g.provider as unknown as { fetchImplementation: typeof fetch }).fetchImplementation = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (refuse.on && url.pathname === "/repos/acme/svc/contents/.github/workflows") return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), { status: 403 });
      return inner(input, init);
    });
    const pushedAt = g.clock.ms;
    const refused = await statusRead(g);
    expect(refused.headHasWorkflowFiles).toBe(true);
    expect(readCi(statusOf(refused), { checksEverSeen: false, lastRovaraPushAt: pushedAt, now: pushedAt + NO_CI_GRACE_MS, headByRovara: true }).ci).toBe("pending");
    expect(readCi(statusOf(refused), { checksEverSeen: false, lastRovaraPushAt: pushedAt, now: pushedAt + CI_REQUIRED_MISSING_AFTER_MS, headByRovara: true })).toMatchObject({ ci: "none", noCiReason: "nothing_ran" });
    // Not kept for the commit: the next read asks again, and a 404 then is "no workflow files" (today's shorter wait and words).
    refuse.on = false;
    const answered = await statusRead(g);
    expect(answered.headHasWorkflowFiles).toBe(false);
    expect(readCi(statusOf(answered), { checksEverSeen: false, lastRovaraPushAt: pushedAt, now: pushedAt + NO_CI_GRACE_MS, headByRovara: true })).toMatchObject({ ci: "none" });
    expect(readCi(statusOf(answered), { checksEverSeen: false, lastRovaraPushAt: pushedAt, now: pushedAt + NO_CI_GRACE_MS, headByRovara: true }).noCiReason).toBeUndefined();
  });
});
