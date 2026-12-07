// Identity-linking design, build PR C1 (IDENTITY-LINKING-DESIGN-1207, sections 5.2 and 11): every entry point that asks "who is this account?" asks the one resolver
// (core/people/connected-identity.ts), and NOTHING a person sees changes. One table per entry point: for each of five cases (a linked member, an account nobody linked, an
// account of another workspace, a removed member, a read that fails) the entry point's observable outcome is written down here. These tables were recorded by running this very file
// against the tree BEFORE the resolver existed (the merge base of this PR), so a row that differs after C1 is a change of behaviour, not an updated expectation.
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ActorRef, OrgId, Principal } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { bindChannelSpace, createChannelSink, issueChannelLinkCode, redeemChannelLinkCode, type ChannelWork } from "../../packages/broker/src/core/channel/index.js";
import { createSlackAdapterFront, createSlackIngressHandler, createAwsSlackHandler } from "../../packages/broker/src/aws/slack-ingress.js";
import { createSlackInteractivityHandler } from "../../packages/broker/src/aws/slack-interactivity.js";
import { slackCompanyActionSurface } from "../../packages/broker/src/aws/slack-channel-presses.js";
import { slackAnswerDeps } from "../../packages/broker/src/aws/slack-answers.js";
import { createSlackPersonResolver, slackCompanyPerson } from "../../packages/broker/src/aws/slack-person.js";
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import { linkAccount } from "../../packages/broker/src/core/people/account-links.js";
import { linkGithubAccount, githubLinkReaderOver } from "../../packages/broker/src/core/people/github-links.js";
import { createHostedIdentity } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createIdentityMergePeople } from "../../packages/broker/src/core/merge/people.js";
import { linearAccountResolver, linearCommentAuthorResolver, linearLinkResolver } from "../../packages/broker/src/aws/linear-account-links.js";
import { createHostedIntake, intakeFenceKeyOf, type HostedIntakeCompany } from "../../packages/broker/src/aws/hosted-intake.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId, B = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const TEAM = "T0AAAAAAA", OTHER = "T0BBBBBBB", USER = "U0SHARED00", CHANNEL = "C0SHARED00", DM = "D0DIRECT00", TS = "1700000000.000001";
const NOW = Date.parse("2026-11-15T12:00:00.000Z"), SECRET = "identity-table-signature";
const PERSON = "web-person";
const native = developerIdForSlackUser(USER);
const WORKFLOW_PRESS = "agentx_admin_change_confirm";

type Scenario = "linked" | "unlinked" | "outsider" | "removed_member" | "read_failure";
const SCENARIOS: Scenario[] = ["linked", "unlinked", "outsider", "removed_member", "read_failure"];
const throttled = () => Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
/** One-use link codes differ on every run; the words around them are the observation. */
const plain = (text: unknown): unknown => (typeof text === "string" ? text.replace(/review\/link\/[A-Za-z0-9_-]+/gu, "review/link/<code>") : text);

// ---- the Slack world: one company's workspace, its members, its link rows

async function slackWorld(scenario: Scenario) {
  const store = new MemoryDocumentStore();
  const members = new Map<string, string>();
  if (scenario === "linked" || scenario === "outsider") members.set(native, A);
  if (scenario === "removed_member") {
    // A link the person made while a member; the membership is gone now.
    const deps = { store, orgId: A, now: () => NOW };
    const { code } = await issueChannelLinkCode(deps, { channel: "slack", tenant: TEAM, userId: USER });
    await redeemChannelLinkCode(deps, PERSON, code);
  }
  const companies = { companyOf: async (id: string) => { if (scenario === "read_failure") throw throttled(); return members.get(id); } };
  const workspaces = { store, getProject: async () => ({ companyId: A }), linkUrl: (code: string) => `https://example.test/review/link/${code}`,
    requireCompany: async (team: string): Promise<string> => { if (![TEAM, OTHER].includes(team)) throw Error("private-directory-cause"); return team === TEAM ? A : B; },
    tokenForEvent: async (team: string) => ({ companyId: team === TEAM ? A : B, token: slackTokens(team).bot }) };
  return { store, members, workspaces, companies };
}
type SlackWorld = Awaited<ReturnType<typeof slackWorld>>;
const eventTeam = (scenario: Scenario) => (scenario === "outsider" ? { user_team: OTHER } : {});

function signed(payload: unknown, form = false) {
  const body = form ? new URLSearchParams({ payload: JSON.stringify(payload) }).toString() : JSON.stringify(payload);
  const timestamp = String(NOW / 1000);
  return { body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SECRET).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } } };
}
const answerOf = async (run: () => Promise<{ statusCode: number; body?: string }>): Promise<unknown> => {
  try { const answer = await run(); return { status: answer.statusCode, body: plain(answer.body) }; } catch (error) { return { threw: (error as Error).message }; }
};

// ---- Slack entry points

async function olderFront(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario);
  const claim = vi.fn(async () => true), queue = vi.fn(async () => undefined), pending = vi.fn(async () => 1), notice = vi.fn<(input: { user: string; text: string }) => Promise<void>>(async () => undefined), post = vi.fn(async () => undefined);
  const handler = createSlackIngressHandler({ ...w, secrets: async () => ({ signingSecret: SECRET, botToken: slackTokens("legacy").bot }), now: () => NOW,
    getBinding: async (teamId: string, channelId: string) => ({ teamId, channelId, projectName: "payments", updatedAt: new Date(NOW).toISOString(), companyId: A }),
    claimEvent: claim, releaseEvent: vi.fn(), changePending: pending, enqueue: queue, postMessage: post, postEphemeral: notice,
    stopTask: vi.fn(), chatgpt: vi.fn(async () => ({ ok: true as const, value: {} })), threadContinuation: async () => ({ assistant: true }) } as unknown as Parameters<typeof createSlackIngressHandler>[0]);
  const result = await answerOf(() => handler(signed({ type: "event_callback", event_id: "EvTABLE0001", team_id: TEAM, event: { type: "app_mention", channel: CHANNEL, user: USER, ts: TS, thread_ts: TS, text: "hello", ...eventTeam(scenario) } })));
  return { result, queued: queue.mock.calls.length, claimed: claim.mock.calls.length, notices: notice.mock.calls.map((call) => plain(call[0].text)) };
}

async function adapterFront(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario);
  const handOff = vi.fn(async () => undefined), notice = vi.fn(async (_input: { user: string; text: string }) => undefined);
  const handler = createSlackAdapterFront({ ...w, secrets: async () => ({ signingSecret: SECRET }), now: () => NOW,
    getBinding: async () => ({ teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: new Date(NOW).toISOString(), companyId: A }),
    isRovaraThread: async () => true, handOff, postEphemeral: notice } as unknown as Parameters<typeof createSlackAdapterFront>[0]);
  const result = await answerOf(() => handler(signed({ type: "event_callback", event_id: "EvTABLE0002", team_id: TEAM, event: { type: "app_mention", channel: CHANNEL, user: USER, ts: TS, text: "hello", ...eventTeam(scenario) } })));
  return { result, handedOff: handOff.mock.calls.length, notices: notice.mock.calls.map((call) => plain(call[0].text)) };
}

async function directFront(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario);
  const handOff = vi.fn(async () => ({ outcome: "captured" as const, notice: "note_saved" as const })), posted: string[] = [];
  const handler = createSlackAdapterFront({ ...w, secrets: async () => ({ signingSecret: SECRET }), now: () => NOW, isRovaraThread: async () => false, handOff: async () => undefined,
    direct: { handOff, post: async (input: { text: string }) => { posted.push(String(plain(input.text))); } }, log: () => undefined } as unknown as Parameters<typeof createSlackAdapterFront>[0]);
  const result = await answerOf(() => handler(signed({ type: "event_callback", event_id: "EvTABLE0003", team_id: TEAM, api_app_id: "A0ROVARA", authorizations: [{ user_id: "U0ROVARABOT", is_bot: true }],
    event: { type: "message", channel_type: "im", channel: DM, user: USER, ts: TS, text: "also log the request id", ...eventTeam(scenario) } })));
  return { result, handedOff: handOff.mock.calls.length, posted };
}

async function pressOnInteractivity(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario);
  const press = vi.fn(), notice = vi.fn();
  const handler = createSlackInteractivityHandler({ ...w, now: () => NOW, secrets: async () => ({ signingSecret: SECRET, botToken: slackTokens("legacy").bot }), handlers: [], adminChange: { press }, respondEphemeral: notice } as unknown as Parameters<typeof createSlackInteractivityHandler>[0]);
  const result = await answerOf(() => handler(signed({ type: "block_actions", team: { id: TEAM }, user: { id: USER, team_id: scenario === "outsider" ? OTHER : TEAM }, channel: { id: "D0DIRECT00" },
    actions: [{ action_id: WORKFLOW_PRESS, value: "11111111-1111-4111-8111-111111111111" }], response_url: "https://hooks.slack.com/actions/example" }, true)));
  return { result, pressed: press.mock.calls.length, notices: notice.mock.calls.map((call) => plain(call[1])) };
}

async function formOnInteractivity(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario), submit = vi.fn();
  const handler = createSlackInteractivityHandler({ ...w, now: () => NOW, secrets: async () => ({ signingSecret: SECRET, botToken: slackTokens("legacy").bot }), handlers: [], routeSubmission: submit } as unknown as Parameters<typeof createSlackInteractivityHandler>[0]);
  const result = await answerOf(() => handler(signed({ type: "view_submission", team: { id: TEAM }, user: { id: USER, team_id: scenario === "outsider" ? OTHER : TEAM }, view: { callback_id: "agentx_task_people_submission", blocks: [{ type: "input", block_id: "" }] } }, true)));
  return { result: plain(JSON.stringify(result)), submitted: submit.mock.calls.length };
}

const channelAction = (tenant = TEAM) => ({ version: 1 as const, channel: "slack", eventId: "action-table-1", actor: { channel: "slack", tenant, userId: USER },
  conversation: { channel: "slack", tenant: TEAM, space: CHANNEL, thread: TS }, actionId: "agentx_details", value: "details", receivedAt: new Date(NOW).toISOString() });

async function channelPress(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario), next = vi.fn(async () => ({ statusCode: 200, body: "handled" }));
  const run = slackCompanyActionSurface(w as never, next);
  // An account of another workspace than the conversation's is the actor's tenant naming a team that is not the conversation's.
  const answer = await run(channelAction(scenario === "outsider" ? OTHER : TEAM), { projectName: "payments" });
  return { status: answer?.statusCode, body: plain(answer?.body), dispatched: next.mock.calls.length };
}

async function handedOffPress(scenario: Scenario): Promise<unknown> {
  const { slackCompanyFake } = await import("../support/slack-company-fake.js");
  const company = slackCompanyFake({ teams: [TEAM], members: scenario === "linked" || scenario === "outsider" ? [USER] : [], token: () => "xoxb-test" });
  if (scenario === "removed_member") {
    const deps = { store: company.store, orgId: company.companyOf(TEAM) as OrgId, now: () => NOW };
    const { code } = await issueChannelLinkCode(deps, { channel: "slack", tenant: TEAM, userId: USER });
    await redeemChannelLinkCode(deps, PERSON, code);
  }
  if (scenario === "read_failure") company.companies.companyOf = async () => { throw throttled(); };
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: { body?: unknown }) => { posts.push(String(plain(typeof init?.body === "string" ? init.body : ""))); return new Response(JSON.stringify({ ok: true }), { status: 200 }); }));
  try {
    const handler = createAwsSlackHandler(company) as (event: unknown) => Promise<{ statusCode: number; body?: string }>;
    const message = { version: 1, channel: "slack", eventId: "Ev0HANDOFF01", actionId: "agentx_details", value: "{}", receivedAt: "2026-12-07T10:00:00.000Z",
      conversation: { channel: "slack", tenant: TEAM, space: CHANNEL, thread: TS }, actor: { channel: "slack", tenant: scenario === "outsider" ? OTHER : TEAM, userId: USER } };
    return { result: await answerOf(() => handler({ source: "agentx.slack-adapter", kind: "forward", message })), forwarded: forwarded.length, told: posts.length };
  } finally { vi.unstubAllGlobals(); forwarded.length = 0; }
}
const forwarded: unknown[] = [];
vi.mock("../../packages/broker/src/aws/slack-adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/broker/src/aws/slack-adapter.js")>()),
  slackChannelForwarderFromEnvironment: () => async (message: unknown) => { forwarded.push(message); return undefined; },
}));

async function answersRoute(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario);
  const person = slackAnswerDeps({ company: { workspaces: w.workspaces as never, companies: w.companies }, core: undefined }).person;
  return { person: await person(scenario === "outsider" ? OTHER : TEAM, USER) ?? null };
}

async function injectedResolver(scenario: Scenario): Promise<unknown> {
  const w = await slackWorld(scenario);
  const resolve = createSlackPersonResolver({ workspaces: w.workspaces as never, store: w.store, companies: w.companies, now: () => NOW });
  const thrown = createSlackPersonResolver({ workspaces: w.workspaces as never, store: w.store, companies: w.companies, now: () => NOW, readErrors: "throw" });
  const input = { teamId: TEAM, userId: USER, ...(scenario === "outsider" ? { userTeamId: OTHER } : {}) };
  const settle = async (read: () => Promise<unknown>) => { try { return await read(); } catch (error) { return { threw: (error as Error).message }; } };
  return { quiet: await settle(() => resolve(input)), retrying: await settle(() => thrown(input)), wrapper: await settle(() => slackCompanyPerson({ workspaces: w.workspaces as never, companies: w.companies, now: () => NOW }, TEAM, USER, input.userTeamId)) };
}

// ---- the generic channel adapter's own sink

async function genericSink(scenario: Scenario): Promise<unknown> {
  const store = new MemoryDocumentStore(), adapter = new FakeChannelAdapter();
  Object.assign(adapter, { projects: ["web-a"], capabilities: FAKE_CHANNEL_CAPABILITIES });
  const ran: string[] = [], logs: string[] = [];
  const work: ChannelWork = { async message(item) { ran.push(item.personId); }, async decide() { return { status: "decided" }; } };
  const sink = createChannelSink({ channel: "examplechat", adapter, store, orgId: A, now: () => NOW, work, linkWords: (code) => `Link with ${code.length} characters.`,
    isMember: async () => scenario !== "removed_member", log: (entry) => logs.push(String(entry["event"]) + (entry["reason"] === undefined ? "" : `:${String(entry["reason"])}`)) });
  const space = { channel: "examplechat", tenant: "teamA", space: "room1" };
  await bindChannelSpace({ store, orgId: A, now: () => NOW }, space, "web-a");
  const actor: ActorRef = { channel: "examplechat", tenant: scenario === "outsider" ? "teamB" : "teamA", userId: "user1" };
  if (scenario === "linked" || scenario === "removed_member") {
    const deps = { store, orgId: A, now: () => NOW };
    const { code } = await issueChannelLinkCode(deps, actor);
    await redeemChannelLinkCode(deps, "a".repeat(64), code);
  }
  if (scenario === "read_failure") { const original = store.get.bind(store); store.get = async (key) => { if (key.pk.includes("CHANNEL_LINK#") && !key.pk.includes("CODE")) throw throttled(); return original(key); }; }
  let thrown: string | undefined;
  try { await sink.message({ version: 2, channel: "examplechat", eventId: "ev-table-1", conversation: { channel: "examplechat", tenant: "teamA", space: "room1", thread: "main" }, actor, text: "add a retry", receivedAt: "2026-11-12T10:00:00.000Z" }); }
  catch (error) { thrown = (error as Error).message; }
  const said = adapter.delivered.filter((event) => event.type === "progress" || event.type === "message").map((event) => plain(String((event.data as { text?: string }).text)));
  return { ran, said, logs, thrown };
}

// ---- Linear

const LINEAR_WORKSPACE = "11111111-1111-4111-8111-1111111111aa", OTHER_WORKSPACE = "22222222-2222-4222-8222-2222222222bb";
const LINK_TIME = "2026-11-15T10:00:00.000Z";
const principalOfPerson = (personId: string, companyId: OrgId): Principal => ({ companyId, personId, displayName: "Dana", roles: ["member"], provider: "hosted" });

async function linearWorld(scenario: Scenario) {
  const store = new MemoryDocumentStore();
  if (scenario !== "unlinked") await linkAccount(store, { companyId: A, provider: "linear", tenant: LINEAR_WORKSPACE, accountId: "lin-user", personId: PERSON, display: "Dana", linkedAt: LINK_TIME });
  const failing = scenario === "read_failure";
  const readable = { get: async (key: Parameters<MemoryDocumentStore["get"]>[0]) => { if (failing) throw throttled(); return store.get(key); } };
  const connections = { connection: async () => ({ status: "connected" as const, organizationId: LINEAR_WORKSPACE }) };
  const principalOf = async (companyId: OrgId, personId: string) => (scenario === "removed_member" || personId !== PERSON ? undefined : principalOfPerson(personId, companyId));
  return { store, readable, connections, principalOf, account: { provider: "linear", tenant: scenario === "outsider" ? OTHER_WORKSPACE : LINEAR_WORKSPACE, accountId: "lin-user" } };
}
const settleOf = async (read: () => Promise<unknown>) => { try { return (await read()) ?? null; } catch (error) { return { threw: (error as Error).message }; } };

async function linearIntake(scenario: Scenario): Promise<unknown> {
  const w = await linearWorld(scenario);
  const company = { store: w.readable, access: { checkStart: async () => ({ allowed: true }) }, flow: { start: async () => { throw new Error("not started here"); }, deps: {} }, identity: { getPrincipal: w.principalOf }, audit: { record: async () => undefined } } as unknown as HostedIntakeCompany;
  const intake = createHostedIntake({ companyFor: async () => company, connections: w.connections, fenceKey: intakeFenceKeyOf("table-signing-key-0000000000"), now: () => NOW, log: () => undefined });
  const asked = async (actAt?: string) => settleOf(async () => {
    const ports = await intake.intakeFor(A, actAt === undefined ? {} : { actAt });
    return typeof (await ports?.memberOfAccount(A, w.account)) === "string" ? "member" : null;
  });
  return { now: await asked(), actBeforeLink: await asked("2026-11-15T09:00:00.000Z"), actAfterLink: await asked("2026-11-15T11:00:00.000Z") };
}

async function linearFollowUp(scenario: Scenario): Promise<unknown> {
  const w = await linearWorld(scenario);
  const person = linearAccountResolver({ store: w.readable, connections: w.connections, principalOf: w.principalOf });
  return settleOf(async () => ((await person(A, w.account)) === undefined ? "not_linked" : "linked"));
}

async function linearCommentAuthor(scenario: Scenario): Promise<unknown> {
  const w = await linearWorld(scenario);
  const person = linearCommentAuthorResolver({ store: w.readable, connections: w.connections, principalOf: w.principalOf });
  return settleOf(async () => ((await person(A, { ...w.account, tenant: "" })) === undefined ? "nobody" : "linked"));
}

async function linearLinkTime(scenario: Scenario): Promise<unknown> {
  const w = await linearWorld(scenario);
  return settleOf(async () => (await linearLinkResolver({ store: w.readable, connections: w.connections, principalOf: w.principalOf })(A, w.account))?.linkedAt ?? null);
}

// ---- GitHub

async function githubWorld(scenario: Scenario) {
  const store = new MemoryDocumentStore();
  if (scenario !== "unlinked") await linkGithubAccount(store, { companyId: A, githubUserId: "7", login: "dana", personId: PERSON, linkedAt: LINK_TIME });
  const readable = { get: async (key: Parameters<MemoryDocumentStore["get"]>[0]) => { if (scenario === "read_failure") throw throttled(); return store.get(key); } };
  const identity = createHostedIdentity({
    membershipOf: async (personId) => (scenario === "removed_member" || personId !== PERSON ? undefined : { companyId: A, role: "member" }),
    displayNameOf: async (personId) => personId, githubLinks: githubLinkReaderOver(readable),
  });
  // An account linked in the OTHER company is nobody to this one.
  return { identity, asking: scenario === "outsider" ? B : A };
}

async function githubMerge(scenario: Scenario): Promise<unknown> {
  const w = await githubWorld(scenario);
  const account = { provider: "github", tenant: "", accountId: "7" };
  const people = createIdentityMergePeople(w.identity, { hostProvider: "github" });
  return {
    resolved: await settleOf(async () => ((await w.identity.resolveExternalAccount(w.asking, account)) === undefined ? "nobody" : "member")),
    approvers: await settleOf(async () => [...(await people.linkedAmong(w.asking, ["7"]))]),
    nonWriters: await settleOf(async () => [...(await people.nonWritersAmong(w.asking, ["7"]))]),
    accountOf: await settleOf(async () => people.hostAccountOf(w.asking, PERSON)),
  };
}

// ---- the tables

type Table = Record<Scenario, unknown>;
/** Recorded from the tree before the one resolver existed (the merge base of this PR), by running these same drivers against it. A person id is a hash of the Slack user id. */
const TABLES: Record<string, Table> = {
  olderFront: {
    "linked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "queued": 1,
      "claimed": 1,
      "notices": []
    },
    "unlinked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "queued": 0,
      "claimed": 0,
      "notices": [
        "To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "outsider": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "queued": 0,
      "claimed": 0,
      "notices": []
    },
    "removed_member": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "queued": 0,
      "claimed": 0,
      "notices": [
        "To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "read_failure": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "queued": 0,
      "claimed": 0,
      "notices": []
    }
  },
  adapterFront: {
    "linked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 1,
      "notices": []
    },
    "unlinked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "notices": [
        "To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "outsider": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "notices": []
    },
    "removed_member": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "notices": [
        "To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "read_failure": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "notices": []
    }
  },
  directFront: {
    "linked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 1,
      "posted": [
        "Saved for the next step."
      ]
    },
    "unlinked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "posted": [
        "I don't know yet which Rovara person you are, so I haven't passed that on. To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "outsider": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "posted": []
    },
    "removed_member": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "posted": [
        "I don't know yet which Rovara person you are, so I haven't passed that on. To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "read_failure": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "handedOff": 0,
      "posted": [
        "Sorry, I couldn't handle that message. Please try again in a minute."
      ]
    }
  },
  pressOnInteractivity: {
    "linked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "pressed": 0,
      "notices": [
        "That needs a web sign-in. Open it in Rovara."
      ]
    },
    "unlinked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "pressed": 0,
      "notices": [
        "To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "outsider": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "pressed": 0,
      "notices": []
    },
    "removed_member": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "pressed": 0,
      "notices": [
        "To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)"
      ]
    },
    "read_failure": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "pressed": 0,
      "notices": []
    }
  },
  formOnInteractivity: {
    "linked": {
      "result": "{\"status\":200,\"body\":\"{\\\"response_action\\\":\\\"errors\\\",\\\"errors\\\":{\\\"form\\\":\\\"That needs a web sign-in. Open it in Rovara.\\\"}}\"}",
      "submitted": 0
    },
    "unlinked": {
      "result": "{\"status\":200,\"body\":\"{\\\"response_action\\\":\\\"errors\\\",\\\"errors\\\":{\\\"form\\\":\\\"To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)\\\"}}\"}",
      "submitted": 0
    },
    "outsider": {
      "result": "{\"status\":200,\"body\":\"{\\\"ok\\\":true}\"}",
      "submitted": 0
    },
    "removed_member": {
      "result": "{\"status\":200,\"body\":\"{\\\"response_action\\\":\\\"errors\\\",\\\"errors\\\":{\\\"form\\\":\\\"To use Rovara from Slack, link your Slack account to your Rovara account: <https://example.test/review/link/<code>|Link my account> (expires in 10 minutes)\\\"}}\"}",
      "submitted": 0
    },
    "read_failure": {
      "result": "{\"status\":200,\"body\":\"{\\\"ok\\\":true}\"}",
      "submitted": 0
    }
  },
  channelPress: {
    "linked": {
      "status": 200,
      "body": "handled",
      "dispatched": 1
    },
    "unlinked": {
      "status": 200,
      "body": "{\"error\":\"To use Rovara from Slack, link your Slack account to your Rovara account: open Account in Rovara, or send me a message here for a link.\"}",
      "dispatched": 0
    },
    "outsider": {
      "status": 200,
      "body": "{\"error\":\"This Slack workspace is not available.\"}",
      "dispatched": 0
    },
    "removed_member": {
      "status": 200,
      "body": "{\"error\":\"To use Rovara from Slack, link your Slack account to your Rovara account: open Account in Rovara, or send me a message here for a link.\"}",
      "dispatched": 0
    },
    "read_failure": {
      "status": 503,
      "body": "{\"error\":\"try_again\"}",
      "dispatched": 0
    }
  },
  handedOffPress: {
    "linked": {
      "result": {
        "status": 200,
        "body": "{\"ok\":true}"
      },
      "forwarded": 1,
      "told": 0
    },
    "unlinked": {
      "result": {
        "status": 200,
        "body": "{\"error\":\"To use Rovara from Slack, link your Slack account to your Rovara account: open Account in Rovara, or send me a message here for a link.\"}"
      },
      "forwarded": 0,
      "told": 1
    },
    "outsider": {
      "result": {
        "status": 200,
        "body": "{\"error\":\"That needs a web sign-in. Open it in Rovara.\"}"
      },
      "forwarded": 0,
      "told": 1
    },
    "removed_member": {
      "result": {
        "status": 200,
        "body": "{\"error\":\"To use Rovara from Slack, link your Slack account to your Rovara account: open Account in Rovara, or send me a message here for a link.\"}"
      },
      "forwarded": 0,
      "told": 1
    },
    "read_failure": {
      "result": {
        "threw": "Rate exceeded"
      },
      "forwarded": 0,
      "told": 0
    }
  },
  answersRoute: {
    "linked": {
      "person": {
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa",
        "personId": "d33a81c5a4f0d07e8596b5777011b604f7c003886d791adbaafa780092ee2435"
      }
    },
    "unlinked": {
      "person": null
    },
    "outsider": {
      "person": null
    },
    "removed_member": {
      "person": null
    },
    "read_failure": {
      "person": null
    }
  },
  injectedResolver: {
    "linked": {
      "quiet": {
        "kind": "linked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa",
        "personId": "d33a81c5a4f0d07e8596b5777011b604f7c003886d791adbaafa780092ee2435",
        "via": "signin"
      },
      "retrying": {
        "kind": "linked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa",
        "personId": "d33a81c5a4f0d07e8596b5777011b604f7c003886d791adbaafa780092ee2435",
        "via": "signin"
      },
      "wrapper": {
        "kind": "linked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa",
        "personId": "d33a81c5a4f0d07e8596b5777011b604f7c003886d791adbaafa780092ee2435",
        "via": "signin"
      }
    },
    "unlinked": {
      "quiet": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "retrying": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "wrapper": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      }
    },
    "outsider": {
      "quiet": {
        "kind": "outsider",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "retrying": {
        "kind": "outsider",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "wrapper": {
        "kind": "outsider",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      }
    },
    "removed_member": {
      "quiet": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "retrying": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "wrapper": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      }
    },
    "read_failure": {
      "quiet": {
        "kind": "unlinked",
        "companyId": "org_aaaaaaaaaaaaaaaaaaaa"
      },
      "retrying": {
        "threw": "Rate exceeded"
      },
      "wrapper": {
        "threw": "Rate exceeded"
      }
    }
  },
  genericSink: {
    "linked": {
      "ran": [
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      ],
      "said": [],
      "logs": []
    },
    "unlinked": {
      "ran": [],
      "said": [
        "I don't know who you are in Rovara yet. Link with 32 characters."
      ],
      "logs": [
        "channel.link_required"
      ]
    },
    "outsider": {
      "ran": [],
      "said": [
        "Only company members can start work here."
      ],
      "logs": [
        "channel.refused:actor_tenant_mismatch"
      ]
    },
    "removed_member": {
      "ran": [],
      "said": [],
      "logs": [
        "channel.refused:not_member"
      ]
    },
    "read_failure": {
      "ran": [],
      "said": [],
      "logs": [
        "channel.failed"
      ],
      "thrown": "Rate exceeded"
    }
  },
  linearIntake: {
    "linked": {
      "now": "member",
      "actBeforeLink": null,
      "actAfterLink": "member"
    },
    "unlinked": {
      "now": null,
      "actBeforeLink": null,
      "actAfterLink": null
    },
    "outsider": {
      "now": null,
      "actBeforeLink": null,
      "actAfterLink": null
    },
    "removed_member": {
      "now": null,
      "actBeforeLink": null,
      "actAfterLink": null
    },
    "read_failure": {
      "now": {
        "threw": "Rate exceeded"
      },
      "actBeforeLink": {
        "threw": "Rate exceeded"
      },
      "actAfterLink": {
        "threw": "Rate exceeded"
      }
    }
  },
  linearFollowUp: {
    "linked": "linked",
    "unlinked": "not_linked",
    "outsider": "not_linked",
    "removed_member": "not_linked",
    "read_failure": {
      "threw": "Rate exceeded"
    }
  },
  linearCommentAuthor: {
    "linked": "linked",
    "unlinked": "nobody",
    "outsider": "linked",
    "removed_member": "nobody",
    "read_failure": {
      "threw": "Rate exceeded"
    }
  },
  linearLinkTime: {
    "linked": "2026-11-15T10:00:00.000Z",
    "unlinked": null,
    "outsider": null,
    "removed_member": null,
    "read_failure": {
      "threw": "Rate exceeded"
    }
  },
  githubMerge: {
    "linked": {
      "resolved": "member",
      "approvers": [
        "7"
      ],
      "nonWriters": [],
      "accountOf": "7"
    },
    "unlinked": {
      "resolved": "nobody",
      "approvers": [],
      "nonWriters": [],
      "accountOf": null
    },
    "outsider": {
      "resolved": "nobody",
      "approvers": [],
      "nonWriters": [],
      "accountOf": null
    },
    "removed_member": {
      "resolved": "nobody",
      "approvers": [],
      "nonWriters": [],
      "accountOf": null
    },
    "read_failure": {
      "resolved": {
        "threw": "Rate exceeded"
      },
      "approvers": {
        "threw": "Rate exceeded"
      },
      "nonWriters": {
        "threw": "Rate exceeded"
      },
      "accountOf": {
        "threw": "Rate exceeded"
      }
    }
  },
};
const ENTRY_POINTS: Array<{ name: string; observe: (scenario: Scenario) => Promise<unknown>; expected: Table }> = [];
const entry = (name: string, observe: (scenario: Scenario) => Promise<unknown>, expected: Table) => ENTRY_POINTS.push({ name, observe, expected });

entry("Slack channel mention, older front (slack-ingress.ts)", olderFront, TABLES.olderFront);
entry("Slack channel mention, adapter front (slack-ingress.ts adapterCompanyRefusal)", adapterFront, TABLES.adapterFront);
entry("Slack direct message (slack-direct-front.ts)", directFront, TABLES.directFront);
entry("Slack button (slack-interactivity.ts)", pressOnInteractivity, TABLES.pressOnInteractivity);
entry("Slack form submission (slack-interactivity.ts)", formOnInteractivity, TABLES.formOnInteractivity);
entry("Slack press via the channel API (slack-channel-presses.ts)", channelPress, TABLES.channelPress);
entry("Slack handed-off press (slack-ingress.ts createAwsSlackHandler)", handedOffPress, TABLES.handedOffPress);
entry("Slack answers (slack-answers.ts)", answersRoute, TABLES.answersRoute);
entry("Slack /rovara and thread channel (injected createSlackPersonResolver, slackCompanyPerson)", injectedResolver, TABLES.injectedResolver);
entry("generic channel adapter (core/channel/sink.ts)", genericSink, TABLES.genericSink);
entry("Linear intake (hosted-intake.ts intakeFor, with and without an act time)", linearIntake, TABLES.linearIntake);
entry("Linear follow-up (hosted-intake.ts deliverPrompt's person)", linearFollowUp, TABLES.linearFollowUp);
entry("Linear ticket comment author (core-engine-root.ts lessons source)", linearCommentAuthor, TABLES.linearCommentAuthor);
entry("Linear link time (linearLinkResolver)", linearLinkTime, TABLES.linearLinkTime);
entry("GitHub merge people (hosted-modules.ts identity point)", githubMerge, TABLES.githubMerge);

describe("every entry point answers as it did before the one resolver", () => {
  for (const point of ENTRY_POINTS) {
    describe(point.name, () => {
      it.each(SCENARIOS)("%s", async (scenario) => { expect(await point.observe(scenario)).toEqual(point.expected[scenario]); });
    });
  }
});

describe("the observation drivers themselves", () => {
  it("cover every entry point of the design's section 3.2 that has a driver, with all five cases", () => {
    expect(SCENARIOS).toHaveLength(5);
    expect(ENTRY_POINTS.length).toBeGreaterThanOrEqual(10);
  });
});
