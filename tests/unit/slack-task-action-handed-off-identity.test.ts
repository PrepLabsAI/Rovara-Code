// SLACK-ACTION-TIMEOUT-1208: the asynchronous half of a task action press checks the person again (linked in the workspace's company) before the press is taken. The event reaches this Lambda only by its own self-invoke, but the person's
// link can change between the ack and the hand-on, and the check is what puts the press inside its company's workspace. A press whose person is no longer linked, or whose check fails, is never taken.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as SlackPerson from "../../packages/broker/src/aws/slack-person.js";
import type * as SlackWorkspaceTokens from "../../packages/broker/src/aws/slack-workspace-tokens.js";

const identity = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const workspaceToken = vi.fn<(...args: unknown[]) => Promise<string>>();
vi.mock("../../packages/broker/src/aws/slack-person.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackPerson>()),
  slackCompanyIdentity: (...args: unknown[]) => identity(...args),
}));
vi.mock("../../packages/broker/src/aws/slack-workspace-tokens.js", async (importOriginal) => ({
  ...(await importOriginal<typeof SlackWorkspaceTokens>()),
  slackWorkspaceToken: (...args: unknown[]) => workspaceToken(...args),
}));

const { runHandedOffTaskAction } = await import("../../packages/broker/src/aws/slack-task-actions.js");
const { slackRequestWorkspace } = await import("../../packages/broker/src/aws/slack-person.js");
const { TASK_ACTION_UNCONFIRMED_WORDS } = await import("../../packages/broker/src/plugins/channel/slack/task-actions.js");
const { SlackWorkspaceRefused } = await import("../../packages/broker/src/aws/slack-workspace-binding.js");

const TEAM = "T0BSHLLUGBD";
const COMPANY = "org_testcompany0001";
const press = {
  actionId: "rovara_task:plan.approve", value: JSON.stringify({ t: "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6", r: 4 }), userId: "U0OWNER0001", userTeamId: TEAM, workspaceTeamId: TEAM, enterpriseId: "", userEnterpriseId: "",
  requestStartedAt: 0, thread: { teamId: TEAM, channelId: "C0123456789", threadTs: "1695500000.000777" }, messageTs: "1695500001.000002", messageText: "", responseUrl: "https://hooks.slack.com/x", triggerId: "T1", actionTs: "1695500002.000003",
};
const company = { workspaces: {} } as never;

describe("the asynchronous half of a handed-on press checks the person again before the press is taken", () => {
  const posted: string[] = [];
  beforeEach(() => {
    posted.length = 0;
    identity.mockReset(); workspaceToken.mockReset();
    workspaceToken.mockResolvedValue("xoxb-test");
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => { posted.push((JSON.parse(init.body) as { text: string }).text); return new Response("ok"); }));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("a linked person: the press is taken inside the company's workspace, with the press's own workspace and person checked", async () => {
    identity.mockResolvedValue({ answer: "linked", companyId: COMPANY, personId: "person-1", via: "slack" });
    const seen: unknown[] = [];
    await runHandedOffTaskAction({ press, company, log: () => undefined, handler: { handleHandedOff: async (action) => { seen.push({ action, store: slackRequestWorkspace.getStore() }); } } });
    expect(identity).toHaveBeenCalledWith(company, TEAM, press.userId, TEAM);
    expect(seen).toEqual([{ action: press, store: { teamId: TEAM, companyId: COMPANY, token: "xoxb-test" } }]);
  });

  it.each([["unlinked"], ["outsider"]])("a person who is %s now: the press is never taken", async (answer) => {
    identity.mockResolvedValue({ answer, companyId: COMPANY });
    const handleHandedOff = vi.fn(async () => undefined);
    await runHandedOffTaskAction({ press, company, log: () => undefined, handler: { handleHandedOff } });
    expect(handleHandedOff).not.toHaveBeenCalled();
  });

  it("APPROVE-SPEED-1208: the press is handed on before the person is looked up, so an account not linked yet is told how to link HERE (it was told at the first look before); an outsider is told nothing", async () => {
    identity.mockResolvedValue({ answer: "needs_confirm", companyId: COMPANY });
    const handleHandedOff = vi.fn(async () => undefined);
    await runHandedOffTaskAction({ press, company, log: () => undefined, handler: { handleHandedOff } });
    expect(handleHandedOff).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatch(/link/iu);
    posted.length = 0;
    identity.mockResolvedValue({ answer: "outsider", companyId: COMPANY });
    await runHandedOffTaskAction({ press, company, log: () => undefined, handler: { handleHandedOff } });
    expect(posted).toEqual([]);
  });

  it("a check that cannot be made: the press is never taken, and the presser is told Rovara is still confirming (never to press again)", async () => {
    identity.mockRejectedValue(new Error("throttled"));
    const handleHandedOff = vi.fn(async () => undefined);
    await runHandedOffTaskAction({ press, company, log: () => undefined, handler: { handleHandedOff } });
    expect(handleHandedOff).not.toHaveBeenCalled();
    expect(posted).toEqual([TASK_ACTION_UNCONFIRMED_WORDS]);
  });

  it("APPROVE-SPEED-1208 review: a workspace that is no company's (the first look refused it in silence) is never taken, and told nothing, not that Rovara is still confirming", async () => {
    identity.mockRejectedValue(new SlackWorkspaceRefused());
    const handleHandedOff = vi.fn(async () => undefined);
    await runHandedOffTaskAction({ press, company, log: () => undefined, handler: { handleHandedOff } });
    expect(handleHandedOff).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });

  it("with no Slack company wiring nothing is taken", async () => {
    const handleHandedOff = vi.fn(async () => undefined);
    await runHandedOffTaskAction({ press, company: {}, log: () => undefined, handler: { handleHandedOff } });
    expect(identity).not.toHaveBeenCalled();
    expect(handleHandedOff).not.toHaveBeenCalled();
  });
});
