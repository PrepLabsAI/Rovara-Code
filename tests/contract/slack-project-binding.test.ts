// #1649: `rovara channel add` binds a channel it already joined, as the person signed in with `rovara login`, in their company:
// PUT /v1/dev/company/slack/projects/{project}/bindings/{team}/{channel}. Through the real developer dispatcher and the real binding rows. The workspace is bound to the
// company the way an upgraded install's is (the team's binding only: no Add to Slack record, no company token), and the bind asks Slack for the channel's sharing state as the web link does (a fake of conversations.info here).
import { eventsOf } from "../support/staged-events.js";
import { describe, expect, it } from "vitest";
import { companyRouteHarness, TIME } from "../support/company-route-harness.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { CHANNEL_LINK_NOT_ALLOWED, CHANNEL_SHARED_ADMIN_ONLY, CHANNEL_SHARED_CONFIRM, CHANNEL_TAKEN, CHANNEL_TEAM_NOT_COMPANY, CHANNEL_UNAVAILABLE, CHANNEL_NO_TOKEN } from "../../packages/broker/src/aws/slack-channel-link.js";
import { COMPANY_A_ID as A, COMPANY_B_ID as B } from "../../packages/testing/src/isolation/two-company.js";
import { SlackNoToken } from "../../packages/broker/src/aws/slack-install-identity.js";
import { developerTaskRouteDependencies } from "../../packages/broker/src/aws/developer-routes.js";
import { prepareCoreShare, SHARE_PAUSED } from "../../packages/broker/src/aws/slack-task-sharing.js";
import { DEFAULT_DEVELOPER_TASK_POLICY } from "@agentx/contracts";
import { companyWorkspaceKey } from "../../packages/broker/src/aws/slack-workspace-binding.js";

const ACME = "T0ACME"; const BETA = "T0BETA";
const projectDefinition = (name: string) => ({
  name, revision: 1, orchestratorInstructions: "x",
  setup: [{ executable: "npm", args: ["ci"], cwd: "repo/r", timeoutSeconds: 900 }], readiness: [{ executable: "npm", args: ["test"], cwd: "repo/r", timeoutSeconds: 900 }],
  repositories: [{ name: "r", url: "https://github.com/acme/r", defaultBranch: "main", path: "repo/r", credentialRef: "github-agentx-sdlc" }],
});
type Answer = Record<string, unknown> & { error: { code: string; message: string } };

function world() {
  const h = companyRouteHarness();
  // Slack's answer for every channel: shared when listed, unreadable when `slack.fail`, no token when `slack.noToken`.
  const slack = { shared: new Set<string>(), fail: false, noToken: false, asked: [] as string[] };
  h.deps.developer.slackChannels = { log: () => undefined, slack: {
    channels: async () => ({ channels: [] }),
    channel: async (company, team, channelId) => {
      slack.asked.push(`${company} ${team} ${channelId}`);
      if (slack.noToken) throw new SlackNoToken();
      if (slack.fail) throw new Error("slack down");
      return { id: channelId, name: "pay", isPrivate: false, isMember: true, isArchived: false, isShared: slack.shared.has(channelId) };
    },
    join: async () => true,
  } };
  h.deps.workspaces = { requireCompany: async (team) => { if (team === ACME) return A; if (team === BETA) return B; throw new Error("no company"); } };
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  h.deps.developer.verifyAccessToken = async (authorization) => JSON.parse(Buffer.from((authorization ?? "").split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
  const logs: Array<Record<string, unknown>> = [];
  const log = console.log;
  console.log = (line: unknown) => { try { logs.push(JSON.parse(String(line)) as Record<string, unknown>); } catch { logs.push({ line: String(line) }); } };
  // Each workspace is bound to its company by the team's binding alone, as the install's own workspace is after an upgrade.
  h.db.set({ pk: `SLACK_TEAM#${ACME}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: ACME, companyId: A, boundAt: TIME, boundBy: "operator.install_move" });
  h.db.set({ pk: `SLACK_TEAM#${BETA}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: BETA, companyId: B, boundAt: TIME, boundBy: "b".repeat(64) });
  const project = (name: string, company: string) => {
    h.db.set({ pk: `ORG#${company}#PROJECT#${name}`, sk: "REV#000000000001", entityType: "PROJECT", definition: projectDefinition(name), companyId: company });
    h.db.set({ pk: `ORG#${company}#PROJECT_CATALOG`, sk: `PROJECT#${name}`, entityType: "PROJECT_CATALOG", name, latestRevision: 1, companyId: company });
  };
  project("web", A); project("api", A); project("beta-app", B);
  // A project saved before #1657, in the old no-company layout only.
  h.db.set({ pk: "PROJECT#legacy", sk: "REV#000000000001", entityType: "PROJECT", definition: projectDefinition("legacy") });
  let sid = 0;
  const tokens = new Map<string, string>();
  const person = (name: string, company: string, role: "owner" | "admin" | "member") => {
    const personId = name.repeat(64).slice(0, 64);
    const session = `session-${++sid}`;
    h.db.set({ ...membershipKey(personId), entityType: "COMPANY_MEMBERSHIP", personId, companyId: company, role, joinedAt: TIME });
    h.db.set({ pk: `SESSION#${session}`, sk: "META", sessionId: session, developerId: personId, amr: "slack", startedAt: TIME, endsAt: Date.parse(TIME) / 1000 + 86_400 });
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", developerId: personId, provider: "slack", displayName: name, revoked: false });
    // The Rovara CLI's own token (`rovara login`): no sign-in client.
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    tokens.set(personId, `Bearer ${part({ alg: "none" })}.${part({ ...h.claims, sub: personId, sid: session })}.sig`);
    return { personId };
  };
  const ownerA = person("a", A, "owner");
  const memberA = person("c", A, "member");
  const webAdminA = person("e", A, "member");
  h.db.set({ pk: `ORG#${A}#MEMBER#${webAdminA.personId}`, sk: "PROJECT#web", projectName: "web", role: "administrator" });
  const ownerB = person("f", B, "owner");
  const bind = async (who: { personId: string }, project: string, team: string, channel: string, method = "PUT", body?: unknown) => {
    const answer = await h.read(`/v1/dev/company/slack/projects/${project}/bindings/${team}/${channel}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { authorization: tokens.get(who.personId)! } });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Answer };
  };
  const bindingRows = () => h.db.find((item) => String(item.pk).includes("SLACK_BINDING#"));
  const audits = (company: string) => eventsOf(h.db).filter((event) => event.company === company && event.action.startsWith("slack.channel_"));
  return { ...h, slack, logs, ownerA, memberA, webAdminA, ownerB, bind, bindingRows, audits, restore: () => { console.log = log; } };
}

describe("rovara channel add's bind, as the signed-in person (#1649)", () => {
  it("binds a company project's channel in the company's own records, with no Add to Slack record, after asking Slack about that channel", async () => {
    const w = world();
    try {
      const answer = await w.bind(w.ownerA, "web", ACME, "C0PAY00001");
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ status: "linked", workspace: { teamId: ACME }, channel: { id: "C0PAY00001" }, projectName: "web", alreadyLinked: false });
      // The company's own row; the old layout's row is never written.
      expect(w.bindingRows()).toEqual([expect.objectContaining({ pk: `ORG#${A}#SLACK_BINDING#${ACME}`, sk: "CHANNEL#C0PAY00001", projectName: "web", teamId: ACME, channelId: "C0PAY00001", updatedBy: w.ownerA.personId })]);
      expect(w.audits(A)).toEqual([expect.objectContaining({ action: "slack.channel_linked", scope: { project: "web" }, actor: { type: "person", id: w.ownerA.personId }, changes: expect.arrayContaining([{ key: "channel_id", after: "C0PAY00001" }, { key: "via", after: "cli" }]) as unknown })]);
      expect(w.logs).toContainEqual(expect.objectContaining({ companyId: A, event: "slack.channel_linked", channelId: "C0PAY00001", via: "cli" }));
      // Again: already this project's, nothing new written.
      expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).body).toMatchObject({ status: "linked", alreadyLinked: true });
      expect(w.audits(A)).toHaveLength(1);
      // Slack was asked, through the company's own workspace, for the channel being linked (not for the repeat, which writes nothing).
      expect(w.slack.asked).toEqual([`${A} ${ACME} C0PAY00001`]);
    } finally { w.restore(); }
  });

  it("the project's admin may bind; a member with no admin grant may not", async () => {
    const w = world();
    try {
      const refused = await w.bind(w.memberA, "web", ACME, "C0PAY00001");
      expect([refused.status, refused.body.error]).toEqual([403, { code: "FORBIDDEN", message: CHANNEL_LINK_NOT_ALLOWED }]);
      expect(w.bindingRows()).toEqual([]);
      expect((await w.bind(w.webAdminA, "web", ACME, "C0PAY00001")).status).toBe(200);
      // That grant is for web only.
      expect((await w.bind(w.webAdminA, "api", ACME, "C0API00001")).status).toBe(403);
    } finally { w.restore(); }
  });

  it("two companies: another company's project and an old-layout project answer as a missing one; another company's workspace is refused", async () => {
    const w = world();
    try {
      const missing = await w.bind(w.ownerB, "nope", BETA, "C0BETA0001");
      const foreign = await w.bind(w.ownerB, "web", BETA, "C0BETA0001");
      expect([foreign.status, foreign.body.error]).toEqual([404, missing.body.error]);
      expect((await w.bind(w.ownerA, "legacy", ACME, "C0PAY00001")).body.error).toEqual(missing.body.error);
      const team = await w.bind(w.ownerA, "web", BETA, "C0BETA0001");
      expect(team.body.error).toEqual({ code: "SLACK_NOT_CONNECTED", message: CHANNEL_TEAM_NOT_COMPANY });
      const unbound = await w.bind(w.ownerA, "web", "T0NOBODY", "C0PAY00001");
      expect(unbound.body.error).toEqual({ code: "SLACK_NOT_CONNECTED", message: CHANNEL_TEAM_NOT_COMPANY });
      expect(w.bindingRows()).toEqual([]);
      // B binds its own project in its own workspace.
      expect((await w.bind(w.ownerB, "beta-app", BETA, "C0BETA0001")).status).toBe(200);
      expect(w.bindingRows()).toEqual([expect.objectContaining({ pk: `ORG#${B}#SLACK_BINDING#${BETA}`, projectName: "beta-app" })]);
    } finally { w.restore(); }
  });

  it("first wins: a channel bound to another project is refused, never overwritten", async () => {
    const w = world();
    try {
      expect((await w.bind(w.ownerA, "api", ACME, "C0PAY00001")).status).toBe(200);
      const taken = await w.bind(w.ownerA, "web", ACME, "C0PAY00001");
      expect(taken.body.error).toEqual({ code: "SLACK_CHANNEL_TAKEN", message: CHANNEL_TAKEN });
      expect(w.bindingRows()).toEqual([expect.objectContaining({ sk: "CHANNEL#C0PAY00001", projectName: "api" })]);
    } finally { w.restore(); }
  });

  it("refuses a malformed team or channel, and any method but PUT", async () => {
    const w = world();
    try {
      expect((await w.bind(w.ownerA, "web", "not-a-team", "C0PAY00001")).body.error.code).toBe("CONFIG_INVALID");
      expect((await w.bind(w.ownerA, "web", ACME, "general")).body.error.code).toBe("CONFIG_INVALID");
      expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001", "DELETE")).status).toBe(404);
      expect(w.bindingRows()).toEqual([]);
    } finally { w.restore(); }
  });

  // The shared-channel review: every bind path asks Slack and applies the same confirm as the web link.
  describe("the bind is checked with Slack as the web link is", () => {
    const SHARED = "C0SHARED01";
    const pausedRow = (w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) => w.db.set({ pk: `ORG#${A}#SLACK_BINDING#${ACME}`, sk: `CHANNEL#${SHARED}`, entityType: "CHANNEL_BINDING", channel: "slack", tenant: ACME, space: SHARED, teamId: ACME, channelId: SHARED, projectName: "web", updatedAt: TIME, updatedBy: w.ownerA.personId, pausedAt: TIME, pausedReason: "became_shared", ...extra });
    const row = (w: ReturnType<typeof world>) => w.db.get(`ORG#${A}#SLACK_BINDING#${ACME}`, `CHANNEL#${SHARED}`);

    it("a shared channel is bound only with an owner or admin's confirm, which the row and the audit record", async () => {
      const w = world();
      try {
        w.slack.shared.add(SHARED);
        const asked = await w.bind(w.ownerA, "web", ACME, SHARED);
        expect([asked.status, asked.body.error]).toEqual([409, { code: "SLACK_CHANNEL_SHARED_CONFIRM", message: CHANNEL_SHARED_CONFIRM }]);
        expect(w.bindingRows()).toEqual([]);
        const confirmed = await w.bind(w.ownerA, "web", ACME, SHARED, "PUT", { confirmShared: true });
        expect(confirmed.body).toMatchObject({ status: "linked", alreadyLinked: false, shared: true });
        expect(row(w)).toMatchObject({ shared: true, confirmedBy: w.ownerA.personId, projectName: "web" });
        expect(row(w)).not.toHaveProperty("pausedAt");
        expect(w.audits(A)).toEqual([expect.objectContaining({ action: "slack.channel_linked", changes: expect.arrayContaining([{ key: "shared", after: true }]) as unknown[] })]);
      } finally { w.restore(); }
    });

    it("a project admin who is no company owner or admin cannot bind a shared channel, even with the confirm", async () => {
      const w = world();
      try {
        w.slack.shared.add(SHARED);
        for (const body of [undefined, { confirmShared: true }]) {
          const answer = await w.bind(w.webAdminA, "web", ACME, SHARED, "PUT", body);
          expect([answer.status, answer.body.error]).toEqual([403, { code: "FORBIDDEN", message: CHANNEL_SHARED_ADMIN_ONLY }]);
        }
        expect(w.bindingRows()).toEqual([]);
        // The same admin still binds an unshared channel.
        expect((await w.bind(w.webAdminA, "web", ACME, "C0PAY00001")).status).toBe(200);
      } finally { w.restore(); }
    });

    it("fails closed: no Slack wiring, no token or an unreadable answer binds nothing", async () => {
      const w = world();
      try {
        w.slack.fail = true;
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).body.error).toEqual({ code: "RUNTIME_UNAVAILABLE", message: CHANNEL_UNAVAILABLE });
        w.slack.fail = false; w.slack.noToken = true;
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).body.error).toEqual({ code: "SLACK_NOT_CONNECTED", message: CHANNEL_NO_TOKEN });
        w.slack.noToken = false;
        delete w.deps.developer.slackChannels;
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).body.error).toEqual({ code: "RUNTIME_UNAVAILABLE", message: CHANNEL_UNAVAILABLE });
        expect(w.bindingRows()).toEqual([]);
      } finally { w.restore(); }
    });

    it("the reviewer's scenario: unlinking a paused link and binding the still-shared channel again is refused, not a way round the pause", async () => {
      const w = world();
      try {
        w.slack.shared.add(SHARED);
        pausedRow(w);
        // Unlink it (as the project's administrator does), then bind through the CLI route.
        w.db.delete(`ORG#${A}#SLACK_BINDING#${ACME}`, `CHANNEL#${SHARED}`);
        expect(w.bindingRows()).toEqual([]);
        const answer = await w.bind(w.ownerA, "web", ACME, SHARED);
        expect(answer.body.error.code).toBe("SLACK_CHANNEL_SHARED_CONFIRM");
        expect(w.bindingRows()).toEqual([]);
      } finally { w.restore(); }
    });

    it("re-binding a paused link: still shared and unconfirmed it stays paused; confirmed or no longer shared it is linked again", async () => {
      const w = world();
      try {
        w.slack.shared.add(SHARED);
        pausedRow(w);
        expect((await w.bind(w.ownerA, "web", ACME, SHARED)).body.error.code).toBe("SLACK_CHANNEL_SHARED_CONFIRM");
        expect((await w.bind(w.webAdminA, "web", ACME, SHARED, "PUT", { confirmShared: true })).status).toBe(403);
        expect(row(w)).toHaveProperty("pausedAt");
        const confirmed = await w.bind(w.ownerA, "web", ACME, SHARED, "PUT", { confirmShared: true });
        expect(confirmed.body).toMatchObject({ status: "linked", alreadyLinked: true, shared: true });
        expect(row(w)).toMatchObject({ shared: true, confirmedBy: w.ownerA.personId });
        expect(row(w)).not.toHaveProperty("pausedAt");
        // A paused link whose channel is not shared any more.
        pausedRow(w);
        w.slack.shared.delete(SHARED);
        expect((await w.bind(w.ownerA, "web", ACME, SHARED)).body).toMatchObject({ status: "linked", alreadyLinked: true });
        expect(row(w)).not.toHaveProperty("pausedAt");
        expect(row(w)).not.toHaveProperty("shared");
      } finally { w.restore(); }
    });

    it("an unlinked or confirmed link that is already this project's is not asked about again, and a body that is not {confirmShared} is refused", async () => {
      const w = world();
      try {
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).status).toBe(200);
        w.slack.fail = true;
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00001")).body).toMatchObject({ alreadyLinked: true });
        w.slack.fail = false;
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00002", "PUT", { confirmShared: "yes" })).body.error.code).toBe("CONFIG_INVALID");
        expect((await w.bind(w.ownerA, "web", ACME, "C0PAY00002", "PUT", { other: 1 })).body.error.code).toBe("CONFIG_INVALID");
      } finally { w.restore(); }
    });
  });

  // The shared-channel review, finding 2: a paused link is never a sharing target, and a share that finds only a paused link says so.
  describe("task sharing never targets a paused link", () => {
    const CH = "C0PAY00001";
    const PAUSED_REFUSAL: Record<string, unknown> = { code: "CHANNEL_REQUIRED", message: expect.stringContaining(SHARE_PAUSED) as unknown };
    const requiredShare = { ...DEFAULT_DEVELOPER_TASK_POLICY, share: "required" as const };
    const pause = (w: ReturnType<typeof world>) => w.db.set({ ...w.db.get(`ORG#${A}#SLACK_BINDING#${ACME}`, `CHANNEL#${CH}`)!, pausedAt: TIME, pausedReason: "became_shared" });
    // The company's workspace is listed (the view the project's workspace is found through).
    const connect = (w: ReturnType<typeof world>) => w.db.set({ ...companyWorkspaceKey(A, ACME), entityType: "COMPANY_SLACK_WORKSPACE_VIEW", companyId: A, teamId: ACME, boundAt: TIME, boundBy: "operator.install_move" });
    const caller = (w: ReturnType<typeof world>) => ({ developerId: w.ownerA.personId, name: "a", amr: "slack", sessionId: "s" }) as Parameters<typeof developerTaskRouteDependencies>[1];

    it("an active link is the target; paused, it is no target and the project has none", async () => {
      const w = world();
      try {
        connect(w);
        await w.bind(w.ownerA, "web", ACME, CH);
        const deps = developerTaskRouteDependencies(w.deps, caller(w));
        expect(await deps.projectChannelIds("web")).toEqual([CH]);
        expect(await deps.pausedChannelIds?.("web")).toEqual([]);
        pause(w);
        expect(await deps.projectChannelIds("web")).toEqual([]);
        expect(await deps.pausedChannelIds?.("web")).toEqual([CH]);
        // The link is still counted where the project's linked channels are listed (it is paused, not unlinked).
        expect(w.bindingRows()).toHaveLength(1);
      } finally { w.restore(); }
    });

    it("a share (asked for, or required by the project) whose only channel is paused is refused with the reason, never posted", async () => {
      const w = world();
      try {
        connect(w);
        await w.bind(w.ownerA, "web", ACME, CH);
        pause(w);
        const deps = developerTaskRouteDependencies(w.deps, caller(w));
        await expect(prepareCoreShare(deps, caller(w), "web", DEFAULT_DEVELOPER_TASK_POLICY, { shareToChannel: true })).rejects.toMatchObject(PAUSED_REFUSAL);
        await expect(prepareCoreShare(deps, caller(w), "web", DEFAULT_DEVELOPER_TASK_POLICY, { shareToChannel: true, channel: CH })).rejects.toMatchObject(PAUSED_REFUSAL);
        await expect(prepareCoreShare(deps, caller(w), "web", requiredShare, { shareToChannel: false })).rejects.toMatchObject(PAUSED_REFUSAL);
        // A task that asks for no share, under a policy that does not require one, is unaffected.
        expect(await prepareCoreShare(deps, caller(w), "web", DEFAULT_DEVELOPER_TASK_POLICY, { shareToChannel: false })).toBeUndefined();
      } finally { w.restore(); }
    });

    it("naming the paused channel is refused with the reason even when the project has another, active channel", async () => {
      const w = world();
      try {
        connect(w);
        await w.bind(w.ownerA, "web", ACME, CH);
        await w.bind(w.ownerA, "web", ACME, "C0PAY00002");
        pause(w);
        const deps = developerTaskRouteDependencies(w.deps, caller(w));
        expect(await deps.projectChannelIds("web")).toEqual(["C0PAY00002"]);
        await expect(prepareCoreShare(deps, caller(w), "web", DEFAULT_DEVELOPER_TASK_POLICY, { shareToChannel: true, channel: CH })).rejects.toMatchObject(PAUSED_REFUSAL);
      } finally { w.restore(); }
    });

    it("another project's active link is untouched by a paused link of this one", async () => {
      const w = world();
      try {
        connect(w);
        await w.bind(w.ownerA, "web", ACME, CH);
        await w.bind(w.ownerA, "api", ACME, "C0API00001");
        pause(w);
        const deps = developerTaskRouteDependencies(w.deps, caller(w));
        expect(await deps.projectChannelIds("api")).toEqual(["C0API00001"]);
        expect(await deps.pausedChannelIds?.("api")).toEqual([]);
      } finally { w.restore(); }
    });
  });
});
