// tests/contract/admin-read-bindings.test.ts
// Spec 025 A11: channel bindings, with public channels' names and private channels by ID only.
import { describe, expect, it, vi } from "vitest";
import { channelLabels } from "../../packages/broker/src/aws/admin-reads.js";
import { createSlackWorkspaceBindings } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { createAdminReadBroker } from "../support/admin-read-broker.js";
import type { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { SLACK_CHANNEL, SLACK_TEAM, issuer } from "../support/slack-broker.js";
import { TEST_COMPANY, slackCompanyFake } from "../support/slack-company-fake.js";

const OTHER_TEAM = "T0OTHER0001";

/**
 * #1650: the bindings list is the caller's company's only: the admin is a member of TEST_COMPANY (the developer configuration's company reader), the company has the test
 * team as its Slack workspace (the workspace binding and its company view, as the install writes them), and each channel's binding is in the company's own partition
 * (`ORG#<company>#SLACK_BINDING#<team>`). The unscoped `SLACK_BINDING#<team>` rows and the environment's own Slack team no longer decide anything.
 */
async function createBoundBroker(options: Parameters<typeof createAdminReadBroker>[0] & { company?: string | undefined } = {}, channels = [SLACK_CHANNEL]) {
  const { company, ...rest } = { company: TEST_COMPANY, ...options };
  const { workspaces } = slackCompanyFake({ teams: [SLACK_TEAM] });
  const harness = await createAdminReadBroker({
    ...rest,
    developerExtra: { companies: { companyOf: async () => company }, ...rest.developerExtra },
    brokerExtra: { workspaces, ...rest.brokerExtra },
  });
  await createSlackWorkspaceBindings({ client: harness.db, tableName: "state" }).bind(TEST_COMPANY, SLACK_TEAM, "operator");
  for (const channel of channels) bindInCompany(harness.db, channel);
  return harness;
}
function bindInCompany(db: FakeDynamoDb, channelId: string): void {
  db.set({ pk: `ORG#${TEST_COMPANY}#SLACK_BINDING#${SLACK_TEAM}`, sk: `CHANNEL#${channelId}`, entityType: "SLACK_BINDING", channelId, teamId: SLACK_TEAM, projectName: "payments", updatedBy: "operator", updatedAt: "2026-11-28T12:00:00.000Z" });
}

describe("GET /v1/admin/slack/bindings (FR-038, FR-030)", () => {

  it("lists channels by ID with a notice when the name lookup is not set up or fails", async () => {
    const unset = await createBoundBroker({ channelInfo: null });
    expect((await unset.admin("GET", "/v1/admin/slack/bindings")).body).toMatchObject({
      bindings: [{ channelId: SLACK_CHANNEL, projectName: "payments" }], notices: ["channel_names_unavailable"],
    });
    const failing = await createBoundBroker({ channelInfo: async () => ({ ok: false, error: "slack_unavailable" }) });
    expect((await failing.admin("GET", "/v1/admin/slack/bindings")).body.notices).toEqual(["channel_names_unavailable"]);
  });

  // #1650: the environment's own Slack team (R24) no longer decides the list: team= may name one of the caller's company's workspaces, and is refused for any other.
  it("lists the caller's company's workspace, with or without its team=, whatever Slack team the environment records", async () => {
    for (const slackTeamId of [null, undefined] as const) {
      const { admin } = await createBoundBroker(slackTeamId === null ? { slackTeamId } : {});
      expect((await admin("GET", "/v1/admin/slack/bindings")).body.bindings).toEqual([expect.objectContaining({ channelId: SLACK_CHANNEL, projectName: "payments" })]);
      expect((await admin("GET", `/v1/admin/slack/bindings?team=${SLACK_TEAM}`)).body.bindings).toHaveLength(1);
    }
  });

  // The refusal of another team, or of a caller with no company, is pinned by what it withholds only: adminSlackScope throws SlackWorkspaceRefused, which reaches the route
  // as an unexpected error (400 CONFIG_INVALID "could not handle this request") rather than listBindings' own SLACK_UNAVAILABLE answer.
  it("refuses a malformed team, a team that is not the company's workspace, and a caller with no company, listing nothing", async () => {
    const { admin, db } = await createBoundBroker();
    // Another team's binding in the company's partition, and an unscoped row of the removed layout: neither is listed.
    db.set({ pk: `ORG#${TEST_COMPANY}#SLACK_BINDING#${OTHER_TEAM}`, sk: "CHANNEL#C0OTHER0001", entityType: "SLACK_BINDING", channelId: "C0OTHER0001", teamId: OTHER_TEAM, projectName: "payments", updatedAt: "2026-11-28T12:00:00.000Z" });
    db.set({ pk: `SLACK_BINDING#${SLACK_TEAM}`, sk: "CHANNEL#C0UNSCOPED01", entityType: "SLACK_BINDING", channelId: "C0UNSCOPED01", teamId: SLACK_TEAM, projectName: "payments", updatedAt: "2026-11-28T12:00:00.000Z" });
    expect((await admin("GET", "/v1/admin/slack/bindings?team=<script>")).body.error).toEqual({ code: "CONFIG_INVALID", message: "team must be a Slack team ID, such as T0123456789" });
    expect((await admin("GET", "/v1/admin/slack/bindings")).body.bindings).toEqual([expect.objectContaining({ channelId: SLACK_CHANNEL })]);
    const none = await createBoundBroker({ company: undefined });
    for (const refused of [await admin("GET", `/v1/admin/slack/bindings?team=${OTHER_TEAM}`), await none.admin("GET", "/v1/admin/slack/bindings")]) {
      // The same answer as no Slack company wiring, never the catch-all 400.
      expect(refused.status).toBe(503);
      expect(refused.body.error).toEqual({ code: "SLACK_UNAVAILABLE", message: "This Slack workspace is not available." });
      expect(refused.body).not.toHaveProperty("bindings");
      expect(JSON.stringify(refused.body)).not.toMatch(/C0123456789|C0OTHER0001|C0UNSCOPED01/u);
    }
  });

});

describe("private channel names for a member admin (A11, Q7 as answered)", () => {
  const userinfo: typeof globalThis.fetch = async (input) => ((typeof input === "string" ? input : input instanceof URL ? input.href : input.url).endsWith("/.well-known/openid-configuration")
    ? Response.json({ issuer, userinfo_endpoint: "https://identity.example.test/userinfo" })
    : Response.json({ sub: "admin-subject", email: "ada@example.com", email_verified: true }));
  const channelInfo = async (request: { channelIds: string[] }) => ({ ok: true as const, channels: request.channelIds.map((channelId) => (channelId === "C0PRIVATE01" ? { channelId, name: "secret-launch", isPrivate: true } : { channelId, name: "payments-dev", isPrivate: false })) });
  async function broker(options: { linked: boolean; member: boolean; membersFail?: boolean; membersThrow?: boolean; name?: string }) {
    const name = options.name;
    const harness = await createBoundBroker({
      channelInfo: name === undefined ? channelInfo : async (request) => ({ ok: true as const, channels: (await channelInfo(request)).channels.map((channel) => (channel.isPrivate ? { ...channel, name } : channel)) }),
      channelMembers: async (request) => (options.membersThrow ? Promise.reject(Object.assign(new Error("members down"), { name: "TimeoutError" })) : options.membersFail ? { ok: false, error: "slack_unavailable" } : { ok: true, memberOf: options.member && request.slackUserId === "U0ADA00001" ? request.channelIds.filter((id) => id === "C0PRIVATE01") : [] }),
      brokerExtra: { adminReads: { me: { issuer, fetch: userinfo, slackUserByEmail: async () => (options.linked ? { ok: true, userId: "U0ADA00001" } : { ok: true }) } } },
    }, [SLACK_CHANNEL, "C0PRIVATE01"]);
    return harness;
  }
  const privateRow = async (options: { linked: boolean; member: boolean; membersFail?: boolean; membersThrow?: boolean; name?: string }) =>
    ((await (await broker(options)).admin("GET", "/v1/admin/slack/bindings")).body.bindings as Array<Record<string, unknown>>).find((row) => row.channelId === "C0PRIVATE01");

  it("lists it by ID only when the admin is not a member, has no Slack link, or the check fails", async () => {
    for (const options of [{ linked: true, member: false }, { linked: false, member: true }, { linked: true, member: true, membersFail: true }, { linked: true, member: true, membersThrow: true }]) {
      const row = await privateRow(options);
      expect(row, JSON.stringify(options)).toMatchObject({ private: true });
      expect(row, JSON.stringify(options)).not.toHaveProperty("channelName");
    }
  });

});

it("scoped admin label and membership callbacks keep identical ids in their workspace", async () => {
  const { privateChannelsFor } = await import("../../packages/broker/src/aws/admin-reads.js");
  for (const [companyId, teamId] of [["org_aaaaaaaaaaaaaaaaaaaa", "T0AAAAAAA"], ["org_bbbbbbbbbbbbbbbbbbbb", "T0BBBBBBB"]] as const) {
    const workspace = { companyId, teamId };
    const channelInfo = vi.fn(async () => ({ ok: true as const, channels: [] }));
    const channelMembers = vi.fn(async () => ({ ok: true as const, memberOf: [] }));
    const deps = { channelInfo, channelMembers, log: vi.fn(), slackWorkspaces: { requireCompany: async () => companyId }, workspace };
    await channelLabels(deps as never, ["C0SHARED"]);
    await privateChannelsFor(deps as never, "U0SHARED", ["C0SHARED"]);
    expect(channelInfo).toHaveBeenCalledExactlyOnceWith({ kind: "channel-info", channelIds: ["C0SHARED"], workspace });
    expect(channelMembers).toHaveBeenCalledExactlyOnceWith({ kind: "channel-members", slackUserId: "U0SHARED", channelIds: ["C0SHARED"], workspace });
  }
});

it("admin directory callbacks refuse absent, malformed or foreign scope without transport", async () => {
  const { privateChannelsFor } = await import("../../packages/broker/src/aws/admin-reads.js");
  for (const workspace of [undefined, { companyId: "invalid-canary", teamId: "T0AAAAAAA" }, { companyId: "org_bbbbbbbbbbbbbbbbbbbb", teamId: "T0AAAAAAA" }]) {
    const channelInfo = vi.fn(), channelMembers = vi.fn();
    const deps = { channelInfo, channelMembers, log: vi.fn(), slackWorkspaces: { requireCompany: async () => "org_aaaaaaaaaaaaaaaaaaaa" }, workspace };
    expect(await channelLabels(deps as never, ["C0SHARED"])).toEqual({ labels: new Map(), available: false });
    expect(await privateChannelsFor(deps as never, "U0SHARED", ["C0SHARED"])).toEqual(new Set());
    expect(channelInfo).not.toHaveBeenCalled(); expect(channelMembers).not.toHaveBeenCalled();
  }
});
