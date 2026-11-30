// A private repository on a free GitHub plan answers the rulesets read (`GET rules/branches/{branch}`) with 403 "Upgrade to GitHub Pro or make this repository public". That is "no rulesets", not
// "the checks cannot be read": a repository with no CI must read as having none. A refused checks read (the rollup) and any other refusal of the rules read stay "unavailable".
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID } from "@agentx/contracts";
import { GitHubAppCredentialProvider } from "../../packages/broker/src/plugins/code-host/github/client.js";
import { rulesetsNotOffered } from "../../packages/broker/src/github-pull-status.js";

const HEAD = "c".repeat(40);
const REPO = "https://github.com/acme/svc";
const UPGRADE = { message: "Upgrade to GitHub Pro or make this repository public to enable this feature.", documentation_url: "https://docs.github.com/rest", status: "403" };
const res = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });

const pull = {
  number: 1, html_url: `${REPO}/pull/1`, state: "open", merged: false, draft: false, title: "t", body: null, merge_commit_sha: null, mergeable: true, mergeable_state: "clean",
  head: { ref: "feature", sha: HEAD, repo: { full_name: "acme/svc" } }, base: { ref: "develop" }, requested_reviewers: [], requested_teams: [],
};
const rollup = { data: { repository: { nameWithOwner: "acme/svc", pullRequest: { number: 1, headRefOid: HEAD, commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] } } } } };

function status(overrides: { rules: () => Response; graphql?: () => Response }) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const routes: Record<string, () => Response> = {
    "/repos/acme/svc/pulls/1": res(200, pull), "/repos/acme/svc/pulls/1/reviews": res(200, []), "/graphql": overrides.graphql ?? res(200, rollup),
    "/repos/acme/svc/compare/develop...": res(200, { behind_by: 0 }), "/repos/acme/svc/contents/.github/workflows": res(404, { message: "Not Found" }),
    "/repos/acme/svc/branches/develop": res(200, { name: "develop", protected: false }), "/repos/acme/svc/rules/branches/develop": overrides.rules,
  };
  const client = new GitHubAppCredentialProvider({
    credentialRef: "github", appId: "5002502", getPrivateKey: async () => pem, now: () => Date.parse("2026-11-30T10:00:00Z"),
    fetchImplementation: (async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (/^\/repos\/[^/]+\/[^/]+\/installation$/u.test(url.pathname)) return new Response(JSON.stringify({ id: 1, account: { login: "acme" } }), { status: 200 });
      if (url.pathname.endsWith("/access_tokens")) return new Response(JSON.stringify({ token: "fake-token", expires_at: "2026-11-30T11:00:00Z" }), { status: 201 });
      const route = Object.entries(routes).find(([path]) => url.pathname === path || (path.endsWith("...") && url.pathname.startsWith(path)));
      return route === undefined ? new Response("{}", { status: 404 }) : route[1]();
    }),
  });
  return client.getPullRequestStatus(REPO, 1, { orgId: IMPLICIT_COMPANY_ID });
}

describe("the rulesets read on a plan that has none", () => {
  it("reads a 403 with the plan-upgrade message as no rulesets, with no checks", async () => {
    const result = await status({ rules: res(403, UPGRADE) });
    expect(result.checksUnavailable).toBeUndefined();
    expect(result.checks).toEqual([]);
    expect(result.requiredChecks).toEqual([]);
    expect(result.baseHasRequiredChecks).toBe(false);
  });
  it("reads the make-public wording and a 404 the same way", async () => {
    expect((await status({ rules: res(403, { message: "Make this repository public to enable this feature." }) })).checksUnavailable).toBeUndefined();
    expect((await status({ rules: res(404, { message: "Not Found" }) })).checksUnavailable).toBeUndefined();
  });
  it("keeps any other refusal of the rules read as unavailable", async () => {
    expect((await status({ rules: res(403, { message: "Resource not accessible by integration" }) })).checksUnavailable).toBe(true);
    expect((await status({ rules: res(403, {}) })).checksUnavailable).toBe(true);
    expect((await status({ rules: res(500, { message: "boom" }) })).checksUnavailable).toBe(true);
  });
  it("keeps a refused checks read unavailable, even when the rules read is the plan answer", async () => {
    const result = await status({ rules: res(403, UPGRADE), graphql: res(403, { message: "Resource not accessible by integration" }) });
    expect(result.checksUnavailable).toBe(true);
  });
  it("classifies the answers", () => {
    expect(rulesetsNotOffered({ status: 404, body: undefined })).toBe(true);
    expect(rulesetsNotOffered({ status: 403, body: UPGRADE })).toBe(true);
    expect(rulesetsNotOffered({ status: 403, body: undefined })).toBe(false);
    expect(rulesetsNotOffered({ status: 429, body: UPGRADE })).toBe(false);
  });
});
