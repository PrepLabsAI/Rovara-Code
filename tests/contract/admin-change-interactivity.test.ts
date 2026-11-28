// tests/contract/admin-change-interactivity.test.ts
// Spec 025 E14: a Confirm or Cancel press in a direct message is handed to the broker, and the
// presser hears at once that it was received; every other button keeps today's handling.
// #1650: every Slack workspace is a company's, where an admin change is the website's (slack-action-classes.ts marks both buttons "admin"): a press is refused with the web
// sign-in notice before it is handed over. The hand-over itself was the removed no-company mode's; only the event the broker accepts is still pinned here.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { isAdminChangePressEvent } from "../../packages/contracts/src/index.js";
import {
  ADMIN_CHANGE_CANCEL_RECEIVED_TEXT,
  ADMIN_CHANGE_RECEIVED_TEXT,
  adminChangePressEvent,
  createSlackInteractivityHandler,
  type SlackActionHandler,
} from "../../packages/broker/src/aws/slack-interactivity.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const SIGNING = "s".repeat(32);
const CHANGE = "55555555-5555-4555-8555-555555555555";
const BOT_TOKEN = "xoxb-planted-token-9f8e7d";
const TEAM = "T0BSHLLUGBD";
// #1650: the workspace reaches Rovara through its company (tests/support/slack-company-fake.ts).
const company = () => slackCompanyFake({ teams: [TEAM], token: () => BOT_TOKEN });
function event(actionId: string, value = CHANGE, now = Date.now(), channel = "D0ADMINDM1") {
  const payload = { type: "block_actions", user: { id: "U0ADA00001", team_id: TEAM }, team: { id: TEAM }, container: { type: "message", channel_id: channel, message_ts: "1696237200.000100" },
    message: { ts: "1696237200.000100", text: "AgentX needs your confirmation" }, response_url: "https://hooks.slack.com/actions/T/1/abc", actions: [{ action_id: actionId, value }] };
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const timestamp = String(Math.floor(now / 1000));
  const signature = `v0=${createHmac("sha256", SIGNING).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return { version: "2.0", rawPath: "/v1/slack/interactions", body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": signature }, requestContext: { http: { method: "POST" } } };
}

describe("an admin change press (E14)", () => {

  it("refuses a Confirm or Cancel press in a company's workspace with the web sign-in notice, and never hands it over (#1650)", async () => {
    for (const [actionId, value] of [["agentx_admin_change_confirm", CHANGE], ["agentx_admin_change_cancel", CHANGE], ["agentx_admin_change_confirm", "not-a-change"]] as const) {
      const press = vi.fn(async () => undefined);
      const respondEphemeral = vi.fn(async () => undefined);
      const handler = createSlackInteractivityHandler({ ...company(), secrets: async () => ({ signingSecret: SIGNING, botToken: "xoxb-1" }), handlers: [], respondEphemeral, adminChange: { press } });
      expect((await handler(event(actionId, value) as never)).statusCode, actionId).toBe(200);
      expect(press, actionId).not.toHaveBeenCalled();
      expect(respondEphemeral, actionId).toHaveBeenCalledWith("https://hooks.slack.com/actions/T/1/abc", SLACK_WEB_SIGNIN_NOTICE);
    }
  });

  it("refuses an unsigned press as every interaction is refused", async () => {
    const press = vi.fn();
    const handler = createSlackInteractivityHandler({ ...company(), secrets: async () => ({ signingSecret: "other".repeat(8), botToken: "xoxb-1" }), handlers: [], adminChange: { press } });
    expect((await handler(event("agentx_admin_change_confirm") as never)).statusCode).toBe(401);
    expect(press).not.toHaveBeenCalled();
  });

  it("ignores every press with no Slack company wiring (#1650: there is no workspace outside a company), and says nothing", async () => {
    const press = vi.fn();
    const respondEphemeral = vi.fn(async () => undefined);
    const log = vi.fn();
    const handler = createSlackInteractivityHandler({ secrets: async () => ({ signingSecret: SIGNING, botToken: "xoxb-1" }), handlers: [], respondEphemeral, log, adminChange: { press } });
    expect((await handler(event("agentx_admin_change_confirm") as never)).statusCode).toBe(200);
    expect(log.mock.calls).toEqual([["interaction.ignored", { reason: "workspace_not_connected" }]]);
    expect(press).not.toHaveBeenCalled();
    expect(respondEphemeral).not.toHaveBeenCalled();
  });

  it("FR-042: any other button in a direct message keeps today's parsing, and no handler runs", async () => {
    const press = vi.fn();
    const handle = vi.fn(async () => undefined);
    const other: SlackActionHandler = { matches: () => true, handle };
    const respondEphemeral = vi.fn(async () => undefined);
    const log = vi.fn();
    const handler = createSlackInteractivityHandler({ ...company(), secrets: async () => ({ signingSecret: SIGNING, botToken: "xoxb-1" }), handlers: [other], respondEphemeral, log, adminChange: { press } });
    await handler(event("agentx_confirm_approve", "44444444-4444-5444-8444-444444444444"));
    expect(log.mock.calls).toEqual([["interaction.ignored", { reason: "malformed_action" }]]);
    expect(press).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
    expect(respondEphemeral).not.toHaveBeenCalled();
  });

  it("never logs or echoes the Slack token, signature or payload, and its answers carry no em dash", async () => {
    const lines: string[] = [];
    const answers: string[] = [];
    const log = (name: string, fields: Record<string, unknown>) => { lines.push(JSON.stringify({ name, fields })); };
    const respondEphemeral = async (_url: string, text: string) => { answers.push(text); };
    const request = event("agentx_admin_change_confirm");
    const ok = createSlackInteractivityHandler({ ...company(), secrets: async () => ({ signingSecret: SIGNING, botToken: BOT_TOKEN }), handlers: [], respondEphemeral, log, adminChange: { press: async () => undefined, traceOf: async () => "trace-7" } });
    await ok(request);
    const failing = createSlackInteractivityHandler({ ...company(), secrets: async () => ({ signingSecret: SIGNING, botToken: BOT_TOKEN }), handlers: [], respondEphemeral, log, adminChange: { press: async () => { throw new Error(`boom ${BOT_TOKEN}`); } } });
    await failing(event("agentx_admin_change_cancel"));
    const everything = [...lines, ...answers].join("\n");
    for (const planted of [BOT_TOKEN, SIGNING, request.headers["x-slack-signature"], "hooks.slack.com", "AgentX needs your confirmation", "boom"]) expect(everything).not.toContain(planted);
    expect(answers).toEqual([SLACK_WEB_SIGNIN_NOTICE, SLACK_WEB_SIGNIN_NOTICE]);
    for (const text of [...answers, ADMIN_CHANGE_RECEIVED_TEXT, ADMIN_CHANGE_CANCEL_RECEIVED_TEXT]) expect(text).not.toContain("—");
  });

  it("builds the broker's press event exactly as the broker accepts it (strict schema)", () => {
    const withTeam = adminChangePressEvent({ changeId: CHANGE, click: "confirm", slackUserId: "U0ADA00001", teamId: TEAM });
    expect(withTeam).toEqual({ source: "agentx.slack-ingress", action: "admin-change-press", changeId: CHANGE, click: "confirm", slackUserId: "U0ADA00001", teamId: TEAM });
    expect(isAdminChangePressEvent(withTeam)).toBe(true);
    const withoutTeam = adminChangePressEvent({ changeId: CHANGE, click: "cancel", slackUserId: "U0ADA00001" });
    expect(withoutTeam).not.toHaveProperty("teamId");
    expect(isAdminChangePressEvent(JSON.parse(JSON.stringify(withoutTeam)))).toBe(true);
  });
});
