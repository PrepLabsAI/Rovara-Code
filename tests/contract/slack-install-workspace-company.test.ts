// #1649, #1650: an install whose own Slack workspace `rovara init` set up (its bot token only in the install's Slack app secret, agentx/<env>/slack) and that init or upgrade
// then bound to the install's company (the team's binding only: no Add to Slack record, no company token). Built from the records such an install has, with a channel bound by
// `rovara channel add` (#1661). Through the real wiring factory, workspace bindings, token store, person resolver and Slack ingress handler, over in-process doubles.
// Before #1649's last fix every mention there was dropped as "channel_not_bound": the company path found no company token for the install's workspace, and the install token
// was read only for the old built-in company.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { slackCompanyDependenciesFromEnvironment } from "../../packages/broker/src/aws/slack-company-wiring.js";
import { createSlackIngressHandler } from "../../packages/broker/src/aws/slack-ingress.js";
import { slackBindingCompany, slackCompanyToken } from "../../packages/broker/src/aws/slack-person.js";
import { namedCompanySlackBinding } from "../../packages/broker/src/aws/slack-company-layout.js";
import { slackCallerToken } from "../../packages/broker/src/aws/slack-workspace-tokens.js";
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa", OTHER_COMPANY = "org_bbbbbbbbbbbbbbbbbbbb";
const INSTALL_TEAM = "T0INSTALL01", OTHER_TEAM = "T0OTHER0001", UNBOUND_TEAM = "T0NOBODY001";
const CHANNEL = "C0DDIA00001", USER = "U0OWNER0001", THREAD = "1700000000.000100";
const TABLE = "agentx-btntest-state", NOW = Date.parse("2026-11-28T19:07:48.000Z"), SIGNING = "install-signing-secret";
const INSTALL_TOKEN = slackTokens("install").bot, COMPANY_TOKEN = slackTokens("company").bot;
const ENV = { STATE_TABLE_NAME: TABLE, AGENTX_ENV: "btntest", SLACK_TEAM_ID: INSTALL_TEAM };

function install(options: { companySecretForInstall?: boolean } = {}) {
  const db = new FakeDynamoDb();
  // What init or upgrade wrote (install-company-connections.ts): the team's binding, no Add to Slack record.
  const binding = (team: string, company: string) => db.set({ pk: `SLACK_TEAM#${team}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: team, companyId: company,
    boundAt: "2026-11-27T20:00:00.000Z", boundBy: "operator.install_move" });
  binding(INSTALL_TEAM, COMPANY);
  binding(OTHER_TEAM, OTHER_COMPANY);
  // `rovara project add` (#1657): the project in the company's own partition.
  db.set({ pk: `ORG#${COMPANY}#PROJECT#ddia`, sk: "REV#000000000001", entityType: "PROJECT", companyId: COMPANY, definition: { name: "ddia", revision: 1 } });
  // `rovara channel add` (#1661): the company's own binding row, exactly as bindJoinedChannel writes it (no companyId attribute).
  const channelRow = (company: string, team: string) => db.set({ pk: `ORG#${company}#SLACK_BINDING#${team}`, sk: `CHANNEL#${CHANNEL}`, entityType: "SLACK_BINDING",
    teamId: team, channelId: CHANNEL, projectName: "ddia", updatedAt: "2026-11-28T19:00:00.000Z", updatedBy: "a".repeat(64) });
  channelRow(COMPANY, INSTALL_TEAM);
  channelRow(OTHER_COMPANY, OTHER_TEAM);
  // Secrets Manager: the install's Slack app secret (init's), and a company token only where asked.
  const secrets: Record<string, string> = { [`agentx/btntest/slack`]: JSON.stringify({ signingSecret: SIGNING, botToken: INSTALL_TOKEN }) };
  if (options.companySecretForInstall === true) secrets[`agentx/btntest/slack-workspaces/${COMPANY}/${INSTALL_TEAM}`] = JSON.stringify({ botToken: COMPANY_TOKEN });
  const secretReads: string[] = [];
  const secretsClient = { async send(command: never) {
    const id = String((command as { input: { SecretId?: unknown } }).input.SecretId);
    secretReads.push(id);
    if (secrets[id] === undefined) throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
    return { SecretString: secrets[id] };
  } };
  const wiring = slackCompanyDependenciesFromEnvironment(ENV, { documentClient: db as never, dynamo: db as never, secrets: secretsClient })!;
  const workspaces = { ...wiring.workspaces, store: new MemoryDocumentStore() };
  // The Slack user signed in with Slack and is an owner of the install's company (the native sign-in membership).
  const companies = { companyOf: async (person: string) => (person === developerIdForSlackUser(USER) ? COMPANY : undefined) };
  return { db, workspaces, companies, secretReads };
}

function mentionHandler(world: ReturnType<typeof install>) {
  const logs: Array<Record<string, unknown>> = [];
  const queued: Array<{ teamId: string; channelId: string }> = [];
  const posted: string[] = [];
  const deps = { workspaces: world.workspaces, companies: world.companies };
  const handler = createSlackIngressHandler({
    ...deps,
    secrets: async () => ({ signingSecret: SIGNING, botToken: INSTALL_TOKEN }),
    now: () => NOW,
    log: (event, fields) => logs.push({ event, ...fields }),
    // The Slack Lambda's own binding read (slack-ingress.ts awsSlackRouterDependencies): the team's company's partition only.
    getBinding: async (teamId, channelId) => namedCompanySlackBinding(world.db as never, TABLE, await slackBindingCompany(deps, teamId), teamId, channelId),
    claimEvent: async () => true, releaseEvent: async () => undefined, changePending: async () => 1,
    enqueue: async (message) => { queued.push({ teamId: message.thread.teamId, channelId: message.thread.channelId }); },
    postMessage: async () => { posted.push(await slackCompanyToken(deps)); },
  });
  const mention = async (team: string) => {
    const body = JSON.stringify({ type: "event_callback", team_id: team, event_id: `Ev${team}`, authorizations: [{ user_id: "U0ROVARA001" }],
      event: { type: "app_mention", channel: CHANNEL, user: USER, ts: THREAD, text: "<@U0ROVARA001> summarise chapter 5" } });
    const timestamp = String(NOW / 1000);
    return handler({ body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SIGNING).update(`v0:${timestamp}:${body}`).digest("hex")}` } });
  };
  return { mention, logs, queued, posted };
}

describe("the install's own Slack workspace, bound to the install's company with no company token (#1649)", () => {
  it("a mention in a channel bound with `rovara channel add` is handed on, with the install's token", async () => {
    const world = install();
    const ingress = mentionHandler(world);
    const answer = await ingress.mention(INSTALL_TEAM);
    expect(answer.statusCode).toBe(200);
    expect(ingress.logs.filter((line) => line.event === "event.ignored")).toEqual([]);
    expect(ingress.queued).toEqual([{ teamId: INSTALL_TEAM, channelId: CHANNEL }]);
    // The company's token first, then the install's Slack app secret: no company secret exists, so the install's token is used.
    expect(world.secretReads).toEqual([`agentx/btntest/slack-workspaces/${COMPANY}/${INSTALL_TEAM}`, "agentx/btntest/slack"]);
  });

  it("every other Slack sender (broker, notifier, reconciler, sign-in directory) gets the install's token for that workspace, through its company", async () => {
    const world = install();
    expect(await world.workspaces.tokenForCompany(COMPANY, INSTALL_TEAM)).toBe(INSTALL_TOKEN);
    expect(await slackCallerToken(world.workspaces, { companyId: COMPANY, teamId: INSTALL_TEAM })).toBe(INSTALL_TOKEN);
    // Never for another company naming the install's workspace.
    expect(await world.workspaces.tokenForCompany(OTHER_COMPANY, INSTALL_TEAM)).toBeUndefined();
  });

  it("a company token stored for the install's workspace (Add to Slack) is used instead of the install's", async () => {
    const world = install({ companySecretForInstall: true });
    expect(await world.workspaces.tokenForCompany(COMPANY, INSTALL_TEAM)).toBe(COMPANY_TOKEN);
    expect(world.secretReads).toEqual([`agentx/btntest/slack-workspaces/${COMPANY}/${INSTALL_TEAM}`]);
  });

  it("another workspace never gets the install's token: with no company token its mention is refused, and the reason says so", async () => {
    const world = install();
    const ingress = mentionHandler(world);
    await ingress.mention(OTHER_TEAM);
    expect(ingress.queued).toEqual([]);
    expect(ingress.logs).toContainEqual(expect.objectContaining({ event: "event.ignored", reason: "workspace_token_missing" }));
    expect(world.secretReads).toEqual([`agentx/btntest/slack-workspaces/${OTHER_COMPANY}/${OTHER_TEAM}`]);
  });

  it("a workspace bound to no company is refused as not connected (#1650: there is no other layout to fall back to)", async () => {
    const world = install();
    const ingress = mentionHandler(world);
    await ingress.mention(UNBOUND_TEAM);
    expect(ingress.queued).toEqual([]);
    expect(ingress.logs).toContainEqual(expect.objectContaining({ event: "event.ignored", reason: "workspace_not_connected" }));
  });

  it("an old no-company binding row (SLACK_BINDING#<team>) binds nothing", async () => {
    const world = install();
    world.db.items.clear();
    world.db.set({ pk: `SLACK_TEAM#${INSTALL_TEAM}`, sk: "BINDING", entityType: "SLACK_WORKSPACE_BINDING", teamId: INSTALL_TEAM, companyId: COMPANY, boundAt: "2026-11-27T20:00:00.000Z", boundBy: "operator.install_move" });
    world.db.set({ pk: `ORG#${COMPANY}#PROJECT#ddia`, sk: "REV#000000000001", entityType: "PROJECT", companyId: COMPANY });
    world.db.set({ pk: `SLACK_BINDING#${INSTALL_TEAM}`, sk: `CHANNEL#${CHANNEL}`, entityType: "SLACK_BINDING", teamId: INSTALL_TEAM, channelId: CHANNEL, projectName: "ddia", updatedAt: "2026-11-01T00:00:00.000Z" });
    const ingress = mentionHandler(world);
    await ingress.mention(INSTALL_TEAM);
    expect(ingress.queued).toEqual([]);
  });
});
