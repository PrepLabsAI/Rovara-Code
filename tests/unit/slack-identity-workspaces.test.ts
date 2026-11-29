import { expect, it, vi } from "vitest";
import * as identity from "../../packages/broker/src/aws/developer-identity.js";
import { SlackWorkspaceRefused } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { identityHarness } from "../support/developer-fakes.js";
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

it("createCompanySlackDirectory looks up emails only through a company's single bound Slack workspace", async () => {
  const lookups: Array<{ workspace: unknown; email: string }> = [];
  const companyDirectory = identity.createCompanySlackDirectory({
    listWorkspaces: async (companyId) => {
      if (companyId === A.companyId) return [A];
      if (companyId === B.companyId) return [B, { companyId: B.companyId, teamId: "T0BBBBBB2" }];
      if (companyId === "org_cccccccccccccccccccc") throw new SlackWorkspaceRefused();
      return [];
    },
    directoryForWorkspace: async (workspace) => ({
      lookupByEmail: async (email) => {
        lookups.push({ workspace, email });
        return { userId: USER };
      },
    }),
  });
  expect(await companyDirectory(A.companyId).lookupByEmail("ada@acme.test")).toEqual({ userId: USER });
  expect(lookups).toEqual([{ workspace: A, email: "ada@acme.test" }]);
  expect(await companyDirectory(B.companyId).lookupByEmail("ada@beta.test")).toBe("none");
  expect(await companyDirectory("org_dddddddddddddddddddd").lookupByEmail("ada@none.test")).toBe("none");
  expect(await companyDirectory("org_cccccccccccccccccccc").lookupByEmail("ada@err.test")).toBe("unavailable");
});
