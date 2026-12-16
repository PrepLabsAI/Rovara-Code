// Sign in with ChatGPT from Slack (#340): the mention, the private answer, the paste form, and the
// finish, through the real ingress and interactivity handlers.
// #1650: every Slack workspace is a company's, where ChatGPT is connected on the website (slack-action-classes.ts: the commands, the paste button and its form are "settings"),
// so in Slack each is answered privately with the web sign-in notice and the broker is never asked. The Slack connect flow these tests drove end to end (the private link,
// the paste form, the handed-off finish and its refusals) was the removed no-company mode's, and its tests were deleted with it.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CHATGPT_PASTE_ACTION, CHATGPT_PASTE_SUBMISSION, answerSlackChatGpt, chatGptSubmission, type HandedOffChatGptFinish } from "../../packages/broker/src/aws/slack-chatgpt.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import { createSlackIngressHandler } from "../../packages/broker/src/aws/slack-ingress.js";
import { chatGptActionHandler, createSlackInteractivityHandler } from "../../packages/broker/src/aws/slack-interactivity.js";
import { StrictSlackWeb } from "../support/strict-slack.js";
import { slackCompanyFake, TEST_COMPANY } from "../support/slack-company-fake.js";

const signingSecret = "8f742231b10e8888abcd99yyyzzz85a5";
const team = "T0BSHLLUGBD";
const channel = "C0123456789";
const bot = "U0BOT000001";
const maya = "U0123456789";
const nowSeconds = 1_758_657_600;
const threadTs = "1695500000.000001";

function signedEvent(payload: unknown) {
  const body = JSON.stringify(payload);
  const timestamp = String(nowSeconds);
  return {
    version: "2.0", rawPath: "/v1/slack/events", isBase64Encoded: false, body,
    headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}` },
    requestContext: { requestId: "request", http: { method: "POST" } },
  };
}

function signedInteraction(payload: unknown) {
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const timestamp = String(nowSeconds);
  return { rawPath: "/v1/slack/interactions", body: raw, headers: { "X-Slack-Request-Timestamp": timestamp, "X-Slack-Signature": `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${raw}`).digest("hex")}` } };
}

// B6: the ingress handles one Slack message (team, channel, ts) once, so each mention is a message of its own in the thread.
let mentionNumber = 0;
const mention = (text: string, options: { user?: string; eventId?: string } = {}) => ({
  type: "event_callback", team_id: team, event_id: options.eventId ?? `Ev${Math.random().toString(36).slice(2, 12)}`,
  authorizations: [{ team_id: team, user_id: bot, is_bot: true }],
  event: { type: "app_mention", user: options.user ?? maya, team, channel, ts: `1695600000.${String((mentionNumber += 1)).padStart(6, "0")}`, thread_ts: threadTs, text: `<@${bot}> ${text}` },
});


function rovara() {
  const slack = new StrictSlackWeb();
  const queued: unknown[] = [];
  // The workspace reaches Rovara through its company (tests/support/slack-company-fake.ts); the broker is never asked for a ChatGPT command.
  const company = slackCompanyFake({ teams: [team], token: () => "xoxb-test" });
  const chatgpt = vi.fn(async () => { throw new Error("the broker is never asked"); });
  const ingress = createSlackIngressHandler({
    ...company,
    secrets: async () => ({ signingSecret, botToken: "xoxb-test" }),
    getBinding: async (teamId, channelId) => ({ teamId, channelId, projectName: "payments", updatedAt: "2026-09-23T21:00:00.000Z", companyId: TEST_COMPANY }),
    claimEvent: async () => true,
    releaseEvent: async () => undefined,
    changePending: async () => 1,
    enqueue: async (message) => { queued.push(message); },
    postMessage: async (input) => { await slack.postMessage(input); },
    postEphemeral: async (input) => { slack.postEphemeral(input); },
    chatgpt,
    now: () => nowSeconds * 1000,
  });
  const handedOff: HandedOffChatGptFinish[] = [];
  const responses: Array<{ url: string; text: string }> = [];
  const interactivity = createSlackInteractivityHandler({
    ...company,
    secrets: async () => ({ signingSecret, botToken: "xoxb-test" }),
    handlers: [chatGptActionHandler({ openView: (triggerId, view) => slack.openView(triggerId, view), respondEphemeral: async (url, text) => { responses.push({ url, text }); } })],
    respondEphemeral: async (url, text) => { responses.push({ url, text }); },
    chatgptSubmission: (payload) => chatGptSubmission({ handOff: async (event) => { handedOff.push(event); } }, payload),
    now: () => nowSeconds * 1000,
  });
  const say = async (text: string, user = maya) => {
    const before = slack.ephemerals.length;
    expect((await ingress(signedEvent(mention(text, { user })))).statusCode).toBe(200);
    return slack.ephemerals.slice(before);
  };
  const press = async (user: string) => interactivity(signedInteraction({
    type: "block_actions", team: { id: team }, user: { id: user, team_id: team },
    // An ephemeral answer: Slack sends no message, and the container's timestamp is the answer's own.
    container: { type: "message", message_ts: "1695500002.000009", channel_id: channel, is_ephemeral: true },
    response_url: "https://hooks.slack.com/actions/T0BSHLLUGBD/1/abc", trigger_id: "1.2.3",
    actions: [{ action_id: CHATGPT_PASTE_ACTION, value: threadTs, block_id: "b" }],
  }));
  const submit = async (user: string, address: string) => {
    const response = await interactivity(signedInteraction({
      type: "view_submission", team: { id: team }, user: { id: user, team_id: team },
      view: { id: "V0FORM0001", callback_id: CHATGPT_PASTE_SUBMISSION, private_metadata: JSON.stringify({ channel, threadTs }),
        state: { values: { chatgpt_callback: { address: { type: "plain_text_input", value: address } } } } },
    }));
    return JSON.parse(response.body) as Record<string, unknown>;
  };
  return { slack, queued, chatgpt, say, press, submit, handedOff, responses };
}

describe("the ChatGPT commands in Slack (#340)", () => {

  it("answers each command privately with the web sign-in in a company's workspace (#1650), without asking the broker or queuing anything", async () => {
    const h = rovara();
    for (const command of ["connect chatgpt", "chatgpt status", "disconnect chatgpt"]) {
      expect(await h.say(command), command).toEqual([expect.objectContaining({ channel, user: maya, threadTs, text: SLACK_WEB_SIGNIN_NOTICE })]);
    }
    expect(h.chatgpt).not.toHaveBeenCalled();
    expect(h.queued).toEqual([]);
    expect(h.slack.posts).toEqual([]);
  });

  it("refuses the paste button and its form with the web sign-in (#1650): no form opens and nothing is handed off", async () => {
    const h = rovara();
    expect((await h.press(maya)).statusCode).toBe(200);
    expect(h.slack.views).toEqual([]);
    expect(h.responses).toEqual([{ url: "https://hooks.slack.com/actions/T0BSHLLUGBD/1/abc", text: SLACK_WEB_SIGNIN_NOTICE }]);
    expect(await h.submit(maya, "http://localhost:1455/auth/callback?code=the-code&state=s")).toEqual({ response_action: "errors", errors: { workflow_feedback: SLACK_WEB_SIGNIN_NOTICE } });
    expect(h.handedOff).toEqual([]);
  });

  it("leaves anything else to the agent", async () => {
    const h = rovara();
    expect(await h.say("connect chatgpt to the billing page")).toEqual([]);
    expect(h.queued).toHaveLength(1);
    expect(h.chatgpt).not.toHaveBeenCalled();
  });
});

describe("the broker's side of a Slack ChatGPT command (#340)", () => {
  it("connects only members of this Rovara's own Slack workspace", async () => {
    const connections = { start: async () => ({ authorizeUrl: "https://auth.openai.com/x", expiresAt: "z" }) } as never;
    await expect(answerSlackChatGpt({ chatgpt: connections, slackTeamId: team }, { source: "agentx.slack-ingress", action: "chatgpt-command", command: "connect", teamId: "T0OTHERORG1", userId: maya }))
      .rejects.toThrow("ChatGPT can be connected only from this Rovara's own Slack workspace");
    await expect(answerSlackChatGpt({ chatgpt: connections, slackTeamId: team }, { source: "agentx.slack-ingress", action: "chatgpt-command", command: "connect", teamId: team, userId: maya }))
      .resolves.toMatchObject({ authorizeUrl: "https://auth.openai.com/x" });
  });

});
