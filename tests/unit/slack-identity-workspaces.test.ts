import { describe, expect, it, vi } from "vitest";
import * as identity from "../../packages/broker/src/aws/developer-identity.js";
import { createSlackWorkspaceBindings, listSlackWorkspaceScopes, SlackWorkspaceRefused } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { BOT_TOKEN, identityHarness, TEAM } from "../support/developer-fakes.js";
import { person, sharedSignInWorld, X } from "../support/company-shared-signin-world.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
const A = { companyId: "org_aaaaaaaaaaaaaaaaaaaa", teamId: "T0AAAAAAA" };
const B = { companyId: "org_bbbbbbbbbbbbbbbbbbbb", teamId: "T0BBBBBBB" };
const USER = "U0SHARED", CHANNEL = "C0SHARED";
function world() {
  const calls: string[] = [];
  const workspaces = { requireCompany: async (team: string) => team === A.teamId ? A.companyId : team === B.teamId ? B.companyId : "invalid",
    tokenForCompany: vi.fn(async (company: string) => slackTokens(company === A.companyId ? "a" : "b").bot) };
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const companyA = new Headers(init?.headers).get("authorization") === `Bearer ${slackTokens("a").bot}`;
    const team = companyA ? A.teamId : B.teamId; calls.push(team);
    const path = new URL((typeof url === "string" ? url : url instanceof URL ? url.href : url.url)).pathname;
    return new Response(JSON.stringify(path.endsWith("auth.test") ? { ok: true, team_id: team }
      : path.endsWith("users.info") ? { ok: true, user: { id: USER, team_id: team, deleted: false, is_bot: false, is_stranger: false, profile: { display_name: companyA ? "alpha" : "beta" } } }
      : { ok: true, members: companyA ? [USER] : [], response_metadata: { next_cursor: "" } }));
  };
  return { workspaces, fetch, calls };
}
it("identity invokes use a workspace directory and recheck cached bindings", async () => {
  const h = identityHarness({}); const w = world();
  expect(typeof identity.createWorkspaceSlackDirectory).toBe("function");
  h.deps.directoryForWorkspace = identity.createWorkspaceSlackDirectory({ ...w, now: Date.now });
  const request = { kind: "channel-members", slackUserId: USER, channelIds: [CHANNEL] };
  expect(await Promise.all([h.handler({ ...request, workspace: A } as never), h.handler({ ...request, workspace: B } as never)])).toEqual([{ ok: true, memberOf: [CHANNEL] }, { ok: true, memberOf: [] }]);
  expect(await h.handler({ ...request, workspace: { ...A, teamId: B.teamId } } as never)).toEqual({ ok: false, error: "slack_unavailable" });
  expect(await h.handler(request as never)).toEqual({ ok: false, error: "slack_unavailable" });
  w.workspaces.requireCompany = async () => B.companyId;
  expect(await h.handler({ ...request, workspace: A } as never)).toEqual({ ok: false, error: "slack_unavailable" });
  expect(w.calls).toHaveLength(2); expect(h.fetch.calls).toHaveLength(0);
});
it("directory cache has one total bound across all companies and teams", async () => {
  const factory = identity.createWorkspaceSlackDirectory({
    workspaces: { requireCompany: async () => A.companyId, tokenForCompany: async () => slackTokens("a").bot }, fetch: vi.fn(), now: Date.now });
  const first = await factory(A);
  for (let index = 0; index < 50; index++) await factory({ companyId: A.companyId, teamId: `T${index.toString().padStart(8, "0")}` });
  expect(await factory(A)).not.toBe(first);
});

it("company identity mode refuses internal directory calls when workspace dependencies are missing", async () => {
  const h = identityHarness({});
  h.deps.company = {} as NonNullable<typeof h.deps.company>;
  for (const workspace of [undefined, A]) {
    expect(await h.handler({ kind: "channel-members", slackUserId: USER, channelIds: [CHANNEL], ...(workspace === undefined ? {} : { workspace }) } as never))
      .toEqual({ ok: false, error: "slack_unavailable" });
  }
  expect(h.fetch.calls).toHaveLength(0);
});

it("slackTeamCompanyFromWorkspaces returns the bound company and turns SlackWorkspaceRefused into undefined", async () => {
  const resolve = identity.slackTeamCompanyFromWorkspaces({
    requireCompany: async (teamId) => {
      if (teamId === A.teamId) return A.companyId;
      throw new SlackWorkspaceRefused();
    },
  });
  expect(await resolve(A.teamId)).toBe(A.companyId);
  expect(await resolve("T0UNBOUND")).toBeUndefined();
});

it("createCompanySlackDirectory tries the company's workspaces in order: the first found wins, else unavailable if any could not answer, else none (#1680)", async () => {
  const answers: Record<string, { userId: string } | "none" | "unavailable" | Error> = {};
  const asked: string[] = [];
  const lists: Record<string, () => Promise<Array<typeof A>>> = {
    [A.companyId]: async () => ["T0AAAAAA1", "T0AAAAAA2", "T0AAAAAA3"].map((teamId) => ({ companyId: A.companyId, teamId })),
    [B.companyId]: async () => [],
    "org_cccccccccccccccccccc": async () => { throw new SlackWorkspaceRefused(); },
  };
  const companyDirectory = identity.createCompanySlackDirectory({
    listWorkspaces: (companyId) => lists[companyId]!(),
    directoryForWorkspace: async (workspace) => {
      const { teamId } = workspace as typeof A;
      const answer = answers[teamId]!;
      if (answer instanceof Error) throw answer;
      return { lookupByEmail: async () => { asked.push(teamId); return answer; } };
    },
  });
  const lookup = (companyId: string) => companyDirectory(companyId).lookupByEmail("ada@acme.test");
  Object.assign(answers, { T0AAAAAA1: "unavailable", T0AAAAAA2: { userId: "U0FOUND01" }, T0AAAAAA3: { userId: "U0LATER01" } });
  expect(await lookup(A.companyId)).toEqual({ userId: "U0FOUND01" });
  expect(asked).toEqual(["T0AAAAAA1", "T0AAAAAA2"]);
  // A workspace whose directory is refused (its binding moved) could not answer.
  Object.assign(answers, { T0AAAAAA2: new SlackWorkspaceRefused(), T0AAAAAA3: "none" });
  expect(await lookup(A.companyId)).toBe("unavailable");
  Object.assign(answers, { T0AAAAAA1: "none", T0AAAAAA2: "none" });
  expect(await lookup(A.companyId)).toBe("none");
  // No workspace: none, and no workspace is asked. A list that cannot be read: unavailable.
  asked.length = 0;
  expect(await lookup(B.companyId)).toBe("none");
  expect(await lookup("org_cccccccccccccccccccc")).toBe("unavailable");
  expect(asked).toEqual([]);
});

// #1680: a sign-in into a named company looks the person's verified email up in that company's own Slack workspaces (as production wires it: developer-identity.ts).
describe("sign-in email lookup in the company's Slack workspaces (#1680)", () => {
  const OWNER_SLACK = { userId: "U0OWNER01", name: "Owner", email: "owner@example.test" };
  async function signInWorld(teams: string[], token: (teamId: string) => string = () => BOT_TOKEN) {
    const w = sharedSignInWorld({ slackUsers: [OWNER_SLACK] });
    await w.setup();
    const bindings = createSlackWorkspaceBindings({ client: w.db, tableName: "state", now: w.now });
    for (const team of teams) await bindings.bind(X, team, "operator");
    const directoryForWorkspace = identity.createWorkspaceSlackDirectory({ workspaces: { requireCompany: (team) => bindings.requireCompany(team), tokenForCompany: async (_company, team) => token(team) }, fetch: w.fetch, now: w.now });
    w.deps.companyDirectory = identity.createCompanySlackDirectory({ directoryForWorkspace, listWorkspaces: (companyId) => listSlackWorkspaceScopes({ client: w.db, tableName: "state", now: w.now }, companyId) });
    const lookups = () => w.fetch.calls.filter((call) => call.endsWith("/api/users.lookupByEmail")).length;
    const signIn = async () => {
      const before = lookups();
      const signed = await w.signIn("owner", { company: X });
      return { signed, lookups: lookups() - before, record: w.db.get(`DEVELOPER#${person("owner")}`, "META") };
    };
    return { signIn };
  }

  it("an OIDC sign-in into a company with one bound workspace links the Slack user found by email", async () => {
    const { signIn } = await signInWorld([TEAM]);
    const { signed, lookups, record } = await signIn();
    expect(signed.refused).toBeUndefined();
    expect(lookups).toBe(1);
    expect(record).toMatchObject({ slackUserId: OWNER_SLACK.userId });
  });

  it("with two workspaces, the second finds them when the first does not", async () => {
    // The first workspace (sort order) answers, but the person is not in it.
    const { signIn } = await signInWorld(["T0AAAAAA1", TEAM]);
    const { signed, lookups, record } = await signIn();
    expect(signed.refused).toBeUndefined();
    expect(lookups).toBe(2);
    expect(record).toMatchObject({ slackUserId: OWNER_SLACK.userId });
  });

  it("a workspace that cannot answer leaves no link and the sign-in still succeeds", async () => {
    // Slack refuses the workspace's token (invalid_auth): "unavailable".
    const { signIn } = await signInWorld([TEAM], () => "xoxb-1111-2222-revokedtoken");
    const { signed, lookups, record } = await signIn();
    expect(signed.refused).toBeUndefined();
    expect(lookups).toBe(1);
    expect(record).not.toHaveProperty("slackUserId");
  });

  it("a company with no Slack workspace does no lookup", async () => {
    const { signIn } = await signInWorld([]);
    const { signed, lookups, record } = await signIn();
    expect(signed.refused).toBeUndefined();
    expect(lookups).toBe(0);
    expect(record).not.toHaveProperty("slackUserId");
  });
});
