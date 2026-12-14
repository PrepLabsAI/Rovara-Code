// L4-HW5b (owner decision 2026-11-18): the hosted Slack plan card matches the laptop's. A low or medium risk plan's card has Approve and Request changes in Slack; a high risk plan keeps "Open the task". Everything below runs the REAL
// pieces over the memory store: the hosted approvers with their `chat-slack` method, the company's decision gate (`hostedDecisionService`), the hosted Slack seam over a fake web API, the person resolver over real link rows, the interactivity handlers (`corePlanPressHandler`, `corePlanSubmission`). Mutants are listed in the PR body with the test that kills each.
import { linkSpace } from "../support/channel-link-seed.js";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  SLACK_CHANNEL, WORKFLOW_STOP_ACTION, taskActionButtonId, taskActionOfButtonId, canonicalPlanJson, createWorkflowSnapshot, orgChannelLinkKey, orgProjectCatalogKey, projectRevisionKey, submitWorkflowArtifact,
  type ActorRef, type AdapterRegistry, type ConversationRef, type JsonValue, type OrgId, type OrgRole, type Principal, type ProjectDefinition, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createCoreHostApp } from "../../packages/broker/src/core-host/index.js";
import { coreAdapter } from "../../packages/broker/src/core-host/registry.js";
import { HOSTED_IDENTITY_PROVIDER, createHostedIdentity } from "../../packages/broker/src/core-host/hosted-modules.js";
import { createHostedApprovers, approvalProofKeyOf } from "../../packages/broker/src/core-host/hosted-approvers.js";
import { hostedChatApproval, hostedDecisionService, type DeployedPeople } from "../../packages/broker/src/core-host/deployed-decisions.js";
import { createTaskActionRoutes, relinkedBefore } from "../../packages/broker/src/core-host/task-action-routes.js";
import { withTicketChannels } from "../../packages/broker/src/core-host/ticket-threads.js";
import { pressFromTicketComment } from "../../packages/broker/src/core/sources/ticket-press.js";
import { chatPressToken } from "../../packages/broker/src/core-host/hosted-chat-approval.js";
import { hostedTaskAccess } from "../../packages/broker/src/aws/core-engine-root.js";
import { hostedSlackThreads } from "../../packages/broker/src/aws/slack-thread-channel.js";
import { createSlackPersonResolver } from "../../packages/broker/src/aws/slack-person.js";
import { CORE_APPROVE_ACTION, CORE_CHANGES_ACTION, OUT_OF_DATE_WORDS, corePlanPressHandler, corePlanSubmission, type CorePlanPressDeps } from "../../packages/broker/src/aws/slack-core-plan-press.js";
import { SLACK_ACTION_CLASSES, slackActionClass } from "../../packages/broker/src/aws/slack-action-classes.js";
import { createSlackInteractivityHandler, createSlackPressDispatcher, type SlackBlockAction } from "../../packages/broker/src/aws/slack-interactivity.js";
import { issueChannelLinkCode, redeemChannelLinkCode } from "../../packages/broker/src/core/channel/links.js";
import { recordTaskThread } from "../../packages/broker/src/core/channel/threads.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/index.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { CHANGES_CALLBACK, CHANGES_INPUT } from "../../packages/broker/src/plugins/channel/slack/index.js";
import { TASK_ACTION_FORM } from "../../packages/broker/src/plugins/channel/slack/task-actions.js";
import { channelActionOfPress, channelActionOfSubmission } from "../../packages/broker/src/aws/slack-press-routing.js";
import { FAKE_COMPANY, createFakeWorld } from "../support/core-host-fakes.js";
import { planDocument } from "../support/plan-documents.js";

const ORG = FAKE_COMPANY as OrgId;
const OTHER = "org_corehost00000000000b" as OrgId;
const TEAM_A = "T0AAAAAAAAA";
const TEAM_B = "T0BBBBBBBBB";
const CHANNEL = "C0123456789";
const TS = "1700000000.000100";
const CARD_TS = "1700000001.000200";
const OWNER = "U0OWNER0001";
const PEER = "U0PEER00001";
const STRANGER = "U0STRANGER1";
const LEFT = "U0LEFT000001";
const OTHERCO = "U0OTHERCO01";
const ORIGIN = "https://app.example";
const tokenOf = (label: string): string => ["xoxb", "1111111111", label].join("-");
const TOKEN_A = tokenOf("aaaaaaaaaa");
const TOKEN_B = tokenOf("bbbbbbbbbb");
const RESPONSE_URL = "https://hooks.slack.com/actions/T0AAAAAAAAA/1/x";
const PROJECT: ProjectDefinition = {
  name: "payments", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
};
const CONVERSATION: ConversationRef = { channel: SLACK_CHANNEL, tenant: TEAM_A, space: CHANNEL, thread: TS };
const ACTOR = (userId: string, tenant: string = TEAM_A): ActorRef => ({ channel: SLACK_CHANNEL, tenant, userId });
const principalOf = (personId: string, companyId: string = ORG): Principal => ({ companyId, personId, displayName: personId, roles: ["member"], provider: HOSTED_IDENTITY_PROVIDER });
const PROOF_KEY = approvalProofKeyOf("k".repeat(32));
const proved = { proposed: [{ id: "unit", label: "Unit tests", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], proves: { unit: ["1", "2"] } };

type Kind = "low" | "medium" | "high";
/** What the plan is, so its risk is the core's own grade: a structured plan with a plain file and every claim proved is low; a Markdown plan is unread (medium); one that names an infrastructure file is high. */
function planFor(kind: Kind): { text: string; format: "markdown" | "structured" } {
  if (kind === "medium") return { text: "# Plan\n\nChange src/health.ts to answer 200.\n", format: "markdown" };
  if (kind === "high") return { text: "# Plan\n\nChange infra/iam/policy.json.\n", format: "markdown" };
  const claims = [{ id: "1", text: "Retry in src/retry/backoff.ts." }, { id: "2", text: "A retry is never charged twice." }];
  return { text: canonicalPlanJson(planDocument({ title: "Retry failed calls", claims, decisions: [], checks: proved, why: [{ text: "Retries are missing.", author: "Priya" }], risks: ["A slow gateway."] })), format: "structured" };
}

/** Slack's web API as a fake: who the bot is (the workspace the token belongs to), every post and every update, with the token that made it. */
function fakeSlack() {
  const posts: Array<{ token: string; channel: string; thread_ts?: string; text: string; blocks?: Array<Record<string, unknown>> }> = [];
  const updates: Array<{ token: string; channel: string; ts: string; text: string; blocks: Array<Record<string, unknown>> }> = [];
  const views: Array<{ token: string; trigger_id: string; view: Record<string, unknown> }> = [];
  const tokenTeams: Record<string, string> = { [TOKEN_A]: TEAM_A, [TOKEN_B]: TEAM_B };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).replace("https://slack.com/api/", "");
    const token = String((init?.headers as Record<string, string>)["authorization"]).replace("Bearer ", "");
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    if (method === "auth.test") return new Response(JSON.stringify({ ok: true, team_id: tokenTeams[token] ?? "T0UNKNOWN00", user_id: "U0BOT000000" }), { status: 200 });
    if (method === "canvases.create") return Response.json({ ok: true, canvas_id: "F0123456789" });
    if (method === "canvases.access.set" || method === "canvases.delete") return Response.json({ ok: true });
    if (method.startsWith("files.info")) return Response.json({ ok: true, file: { permalink: "https://example.slack.com/docs/F0123456789" } });
    if (method === "chat.postMessage") {
      posts.push({ token, channel: String(body["channel"]), ...(typeof body["thread_ts"] === "string" ? { thread_ts: body["thread_ts"] } : {}), text: String(body["text"]), ...(Array.isArray(body["blocks"]) ? { blocks: body["blocks"] as Array<Record<string, unknown>> } : {}) });
      return new Response(JSON.stringify({ ok: true, ts: CARD_TS }), { status: 200 });
    }
    if (method === "chat.update") { updates.push({ token, channel: String(body["channel"]), ts: String(body["ts"]), text: String(body["text"]), blocks: body["blocks"] as Array<Record<string, unknown>> }); return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
    if (method === "views.open") { views.push({ token, trigger_id: String(body["trigger_id"]), view: body["view"] as Record<string, unknown> }); return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
    return new Response(JSON.stringify({ ok: false, error: "unsupported" }), { status: 200 });
  }) as unknown as typeof fetch;
  return { posts, updates, views, fetchImpl };
}
const buttonsOf = (post: { blocks?: Array<Record<string, unknown>> } | undefined): Array<Record<string, unknown>> =>
  (post?.blocks ?? []).flatMap((block) => (block["type"] === "actions" ? (block["elements"] as Array<Record<string, unknown>>) : []));

/**
 * The company's world, wired as the broker wires it: ORG has dev-a (the task's own person; Slack OWNER is linked to them), dev-b (a member who owns nothing here; PEER is linked to them), and dev-gone (their membership ended; LEFT is
 * linked to them); company OTHER has dev-x (OTHERCO, in TEAM_B). STRANGER is linked to nobody. The task waits on a plan of the given kind, and its card has been posted to its thread.
 */
async function world(options: { kind?: Kind; post?: boolean; withChat?: boolean; tickets?: Parameters<typeof hostedChatApproval>[3]; taskOwner?: NonNullable<Parameters<typeof createHostedApprovers>[0]["taskOwner"]> } = {}) {
  const kind = options.kind ?? "medium";
  const fake = createFakeWorld({ without: ["approvers", "identity"] });
  const memberships = new Map<string, { companyId: OrgId; role: OrgRole }>([["dev-a", { companyId: ORG, role: "member" }], ["dev-b", { companyId: ORG, role: "member" }], ["dev-gone", { companyId: ORG, role: "member" }], ["dev-x", { companyId: OTHER, role: "owner" }]]);
  const grants = new Map<string, "developer" | "administrator">([["dev-a", "developer"], ["dev-b", "developer"], ["dev-x", "administrator"]]);
  const people: DeployedPeople = { membershipOf: async (personId) => memberships.get(personId), projectGrantRole: async (personId) => grants.get(personId) };
  const identity = createHostedIdentity({ membershipOf: people.membershipOf, displayNameOf: async (personId) => personId });
  const slack = fakeSlack();
  const teams: Record<string, { company: OrgId; token: string }> = { [TEAM_A]: { company: ORG, token: TOKEN_A }, [TEAM_B]: { company: OTHER, token: TOKEN_B } };
  const companies = { companyOf: async (personId: string) => memberships.get(personId)?.companyId };
  const bindings = { requireCompany: async (team: string): Promise<string> => { const found = teams[team]; if (found === undefined) throw new Error("no such workspace"); return found.company; } };
  const threads = hostedSlackThreads({
    workspaces: { requireCompany: bindings.requireCompany, tokenForCompany: async (company: string, team: string) => (teams[team]?.company === company ? teams[team]?.token : undefined) },
    fetch: slack.fetchImpl,
    person: createSlackPersonResolver({ workspaces: bindings, store: fake.store, companies, now: () => fake.clock.now }),
  });
  const approvers = (): ReturnType<typeof createHostedApprovers> => createHostedApprovers({
    store: fake.store, identity, key: PROOF_KEY, now: () => new Date(fake.clock.now),
    ...(options.withChat === false ? {} : { chat: hostedChatApproval(threads, people, PROOF_KEY, options.tickets) }),
    ...(options.taskOwner === undefined ? {} : { taskOwner: options.taskOwner }),
  });
  fake.modules.push(coreAdapter({ point: "identity", name: HOSTED_IDENTITY_PROVIDER, owner: "fake", create: () => identity }));
  fake.modules.push(coreAdapter({ point: "approvers", name: "deployed", owner: "fake", create: () => approvers() }));
  for (const companyId of [ORG, OTHER]) {
    await fake.store.put({ item: { ...projectRevisionKey(companyId, PROJECT.name, PROJECT.revision), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(PROJECT)) as JsonValue } });
    await fake.store.put({ item: { ...orgProjectCatalogKey(companyId, PROJECT.name), entityType: "PROJECT_CATALOG", latestRevision: PROJECT.revision } });
  }
  const app = createCoreHostApp({
    modules: fake.modules, context: () => fake.context(), nowMs: () => fake.clock.now,
    runtime: (_registry, companyId) => ({
      callbackSigningKey: Buffer.alloc(32, 7), access: hostedTaskAccess({ companyId, membershipOf: people.membershipOf, projectGrant: async () => true }),
      repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(fake.clock.now), log: () => undefined,
      services: () => ({ "merge-tracking": { pass: async () => ({}) }, "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) } }),
      ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const },
    }),
  });
  // The approval cards that exist (written, and not removed because their send failed): by request id.
  const cards = new Set<string>();
  const put = fake.store.put.bind(fake.store);
  fake.store.put = async (input) => { const written = await put(input); const item = input.item as Record<string, unknown>; if (written.applied && item["entityType"] === "CHANNEL_CARD" && typeof item["requestId"] === "string") cards.add(item["requestId"]); return written; };
  const registry: AdapterRegistry = await app.registry();
  const storage = registry.require("storage");
  const runtime = await app.runtimeFor(ORG);
  const deps = runtime.flow.deps;
  // A structured plan's work breakdown is read back from the company's stored documents when it is approved (the deployed root gives the flow its artifact reader; this fake runtime has none).
  Object.assign(deps, { artifacts: registry.require("object-storage") });
  const { task } = await runtime.flow.start({ principal: principalOf("dev-a"), client: "test", origin: "app" }, { requestId: randomUUID(), project: "payments", instructions: "Add a /health endpoint", workflow: true, workflowPath: "QUICK" });
  const stored = (await fake.store.get(taskKey(task.taskId)))!;
  const ownerKey = stored["ownerKey"] as string;
  const objectKey = `private/${ownerKey}/${stored["workspaceId"] as string}/plan-v1.${planFor(kind).format === "structured" ? "json" : "md"}`;
  const plan = planFor(kind);
  await registry.require("object-storage").put(objectKey, new TextEncoder().encode(plan.text), { contentType: "text/markdown", metadata: {}, retention: "evidence-std" });
  const initial = createWorkflowSnapshot({ taskId: task.taskId, ownerId: ownerKey, now: "2026-11-15T09:59:00.000Z", definitionVersion: "1.1.0" });
  const workflow = submitWorkflowArtifact(initial, {
    expectedRevision: initial.revision, now: "2026-11-15T10:00:00.000Z",
    artifact: { id: "plan-v1", type: "plan", version: 1, sha256: createHash("sha256").update(plan.text).digest("hex"), producer: "agentx-planner", objectKey, createdAt: "2026-11-15T10:00:00.000Z", format: plan.format },
  });
  const sessionId = taskSessionId(task.taskId);
  await fake.store.put({ item: { ...stored, sessionId, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue } });
  await recordTaskThread({ store: storage, orgId: ORG, now: () => fake.clock.now }, { sessionId, conversation: CONVERSATION, personId: "dev-a", actor: ACTOR(OWNER) });
  await linkSpace(storage, ORG, { channel: CONVERSATION.channel, tenant: CONVERSATION.tenant, space: CONVERSATION.space });
  // The links the chat people made (real rows, company-scoped), as `redeemChannelLinkCode` writes them.
  const link = async (org: OrgId, actor: ActorRef, personId: string): Promise<void> => {
    const linkDeps = { store: fake.store, orgId: org, now: () => fake.clock.now };
    const { code } = await issueChannelLinkCode(linkDeps, actor);
    await redeemChannelLinkCode(linkDeps, personId, code);
  };
  await link(ORG, ACTOR(OWNER), "dev-a");
  await link(ORG, ACTOR(PEER), "dev-b");
  await link(ORG, ACTOR(LEFT), "dev-gone");
  await link(OTHER, ACTOR(OTHERCO, TEAM_B), "dev-x");
  memberships.delete("dev-gone");
  const milestone = { kind: "plan_ready", orgId: ORG, taskId: task.taskId, at: new Date(fake.clock.now).toISOString(), text: "x" } as never;
  const gateOf = (companyId: OrgId = ORG) => hostedDecisionService({ deps: runtime.flow.deps, registry, companyId, now: () => new Date(fake.clock.now) }).gate;
  const post = slack.posts[0];
  const button = (id: string): Record<string, unknown> | undefined => buttonsOf(post).find((entryButton) => entryButton["action_id"] === id);
  const calls: string[] = [];
  const ephemerals: string[] = [];
  const pressDeps: CorePlanPressDeps = {
    respondEphemeral: async (_url, text) => { ephemerals.push(text); },
    log: () => undefined,
  };
  const action = (userId: string, id: string, extra: Partial<SlackBlockAction> = {}): SlackBlockAction => ({
    actionId: id, value: String((button(id)?.["value"] as string | undefined) ?? ""), userId, userTeamId: TEAM_A, workspaceTeamId: TEAM_A, enterpriseId: "", userEnterpriseId: "", requestStartedAt: Date.now(),
    thread: { teamId: TEAM_A, channelId: CHANNEL, threadTs: TS }, messageTs: CARD_TS, messageText: post?.text ?? "", responseUrl: RESPONSE_URL, triggerId: `trig-${randomUUID().slice(0, 8)}`, actionTs: "1700000002.000300", ...extra,
  });
  const stepWorkflow = async (): Promise<WorkflowSnapshot> => (await fake.store.get(taskKey(task.taskId)))!["workflow"] as unknown as WorkflowSnapshot;
  const cardId = async (): Promise<string | undefined> => [...cards][0];
  /** Every row of the store, whole: what "nothing was written" is compared against. */
  const snapshot = async (): Promise<string> => {
    const rows: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await (fake.store as MemoryDocumentStore).scanPage({ limit: 500, ...(cursor === undefined ? {} : { cursor }) });
      rows.push(...page.items);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return JSON.stringify(rows.map((row) => JSON.stringify(row)).sort());
  };
  return { fake, cards, bindings, companies, teams, app, registry, storage, runtime, deps, memberships, grants, people, task, sessionId, slack, threads, milestone, approvers, post, button, pressDeps, action, calls, ephemerals, stepWorkflow, cardId, gateOf, snapshot, link };
}
type World = Awaited<ReturnType<typeof world>>;

const decisionsOf = async (w: World): Promise<string[]> => (await w.stepWorkflow()).decisions.map((entry) => entry.decision);
const approvedAudit = (w: World) => w.fake.audit.filter((event) => String(event.action).startsWith("decision."));

describe("the plan card on a hosted Slack thread (HW5b)", () => {

  it.each(["low", "medium"] as const)("%s risk: a press of the retired Approve button decides nothing and says the card is out of date (UX lane I: the registry's card is the one that decides)", async (kind) => {
    const w = await world({ kind });
    const before = await w.stepWorkflow();
    const rowsBefore = await w.snapshot();
    const dispatch = createSlackPressDispatcher({ handlers: [corePlanPressHandler(w.pressDeps)], respondEphemeral: async () => undefined });
    await dispatch(w.action(OWNER, CORE_APPROVE_ACTION));
    expect(w.ephemerals).toEqual([OUT_OF_DATE_WORDS]);
    expect(OUT_OF_DATE_WORDS).toBe("This card is out of date; open the task.");
    expect(await decisionsOf(w)).toEqual([]);
    expect(await w.stepWorkflow()).toEqual(before);
    expect(w.slack.updates).toEqual([]);
    expect(approvedAudit(w)).toEqual([]);
    expect(await w.snapshot()).toBe(rowsBefore);
  });

  it("the retired Request changes button opens no box and decides nothing; a box already open from an older card is answered 'out of date' on submit and decides nothing", async () => {
    const w = await world({ kind: "medium" });
    await corePlanPressHandler(w.pressDeps).handle(w.action(OWNER, CORE_CHANGES_ACTION));
    expect(w.ephemerals).toEqual([OUT_OF_DATE_WORDS]);
    expect(w.slack.views).toEqual([]);
    const submission = { type: "view_submission", user: { id: OWNER, team_id: TEAM_A }, team: { id: TEAM_A }, view: { id: "V0BOX00001", callback_id: CHANGES_CALLBACK, private_metadata: "{}", state: { values: { [CHANGES_INPUT]: { text: { value: "Use a queue" } } } } } };
    expect(await corePlanSubmission(w.pressDeps)(submission)).toEqual({ response_action: "errors", errors: { [CHANGES_INPUT]: OUT_OF_DATE_WORDS } });
    expect(await corePlanSubmission(w.pressDeps)({ ...submission, view: { ...submission.view, callback_id: "other_form" } })).toBeUndefined();
    expect(await decisionsOf(w)).toEqual([]);
    expect(w.slack.updates).toEqual([]);
  });

  it("every person's press of the retired button is answered 'out of date' and writes nothing: the task's person, a colleague, an unlinked account, a person who left, a person of another company", async () => {
    const w = await world({ kind: "medium" });
    const before = await w.stepWorkflow();
    const stored = await w.snapshot();
    const dispatch = createSlackPressDispatcher({ handlers: [corePlanPressHandler(w.pressDeps)], respondEphemeral: async () => undefined });
    let expectedNotices = 0;
    for (const who of [OWNER, PEER, STRANGER, LEFT]) {
      await dispatch(w.action(who, CORE_APPROVE_ACTION));
      expectedNotices += 1;
      expect(w.ephemerals, who).toHaveLength(expectedNotices);
      expect(w.ephemerals.at(-1), who).toBe(OUT_OF_DATE_WORDS);
    }
    await corePlanPressHandler(w.pressDeps).handle(w.action(OTHERCO, CORE_APPROVE_ACTION, { userTeamId: TEAM_B, workspaceTeamId: TEAM_B, thread: { teamId: TEAM_B, channelId: CHANNEL, threadTs: TS } }));
    expect(w.ephemerals.at(-1)).toBe(OUT_OF_DATE_WORDS);
    expect(await w.stepWorkflow()).toEqual(before);
    expect(await decisionsOf(w)).toEqual([]);
    expect(w.slack.updates).toEqual([]);
    expect(approvedAudit(w)).toEqual([]);
    expect(await w.snapshot()).toBe(stored);
  });

  it("a repeated press of the retired button says the same thing each time and writes nothing", async () => {
    const w = await world({ kind: "medium" });
    const stored = await w.snapshot();
    const press = w.action(OWNER, CORE_APPROVE_ACTION, { triggerId: "trig-one" });
    await corePlanPressHandler(w.pressDeps).handle(press);
    await corePlanPressHandler(w.pressDeps).handle(press);
    expect(w.ephemerals).toEqual([OUT_OF_DATE_WORDS, OUT_OF_DATE_WORDS]);
    expect(await w.snapshot()).toBe(stored);
  });

  it("the interactivity gate lets exactly Approve, Request changes and the box through (the member class); Reject, Skip and anything else are not in it", () => {
    expect(slackActionClass("rovara_decide_APPROVE")).toBe("member");
    expect(slackActionClass("rovara_decide_REQUEST_CHANGES")).toBe("member");
    expect(slackActionClass("rovara_changes")).toBe("member");
    expect(slackActionClass("rovara_decide_REJECT")).toBeUndefined();
    expect(slackActionClass("rovara_decide_SKIP")).toBeUndefined();
    expect(Object.keys(SLACK_ACTION_CLASSES).filter((id) => id.startsWith("rovara_decide") || id === "rovara_changes").sort()).toEqual(["rovara_changes", "rovara_decide_APPROVE", "rovara_decide_REQUEST_CHANGES"]);
    const handler = corePlanPressHandler({ respondEphemeral: async () => undefined });
    expect(handler.matches("rovara_decide_REJECT")).toBe(false);
    expect(handler.matches("rovara_decide_SKIP")).toBe(false);
    expect(handler.matches(CORE_APPROVE_ACTION)).toBe(true);
  });
});

describe("a signed Slack request through the company interactivity gate", () => {
  // Built at run time: a public repository refuses key-shaped strings in source.
  const SIGNING = ["hw5b", "signing", "material"].join("-");
  const NOW = Date.parse("2026-11-15T12:00:00.000Z");
  function signed(payload: unknown, skew = 0) {
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const timestamp = String(NOW / 1000 + skew);
    return { body, headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${createHmac("sha256", SIGNING).update(`v0:${timestamp}:${body}`).digest("hex")}` }, requestContext: { http: { method: "POST" } }, isBase64Encoded: false } as never;
  }
  // S1 review (Opus): production runs SlackViaChannel=enabled, where the interactivity handler first offers each press to `routePress` and each form to `routeSubmission` (the channel API). The registry's buttons, an older
  // card's Stop and the registry's form must NOT be taken by that path (the channel-presses Lambda has no registry handler): they fall through to the dispatcher / `coreSubmission` that hold the registry. The route gates below
  // are the real ones (`channelActionOfPress`, `channelActionOfSubmission`), as `createAwsSlackInteractivityHandler` wires them under `viaChannel`.
  it("with the via-channel routes wired (production), a registry press, an older Stop and the registry form reach the registry, and a routed workflow press still goes to the channel API", async () => {
    const w = await world({ kind: "medium" });
    const workspaces = { store: w.fake.store, getProject: async () => ({ companyId: ORG }), linkUrl: (code: string) => `https://example.test/link/${code}`, requireCompany: w.bindings.requireCompany, tokenForEvent: async (team: string) => ({ companyId: w.teams[team]!.company, token: w.teams[team]!.token }) };
    const routed: string[] = [];
    const registry: string[] = [];
    const submitted: string[] = [];
    const handler = createSlackInteractivityHandler({
      workspaces, companies: w.companies, now: () => NOW, secrets: async () => ({ signingSecret: SIGNING, botToken: tokenOf("legacy000000") }),
      handlers: [], respondEphemeral: async () => undefined,
      routePress: async (action) => { if (channelActionOfPress(action) === undefined) return false; routed.push(action.actionId); return true; },
      routeSubmission: async (payload) => { if (channelActionOfSubmission(payload, NOW) === undefined) return undefined; routed.push("submission"); return { response_action: "clear" }; },
      taskActions: {
        claims: async (action) => taskActionOfButtonId(action.actionId) !== undefined || action.actionId === WORKFLOW_STOP_ACTION,
        handle: async (action) => { registry.push(action.actionId); },
      },
      coreSubmission: async (payload) => { const view = payload.view as { callback_id?: unknown }; if (view.callback_id !== TASK_ACTION_FORM) return undefined; submitted.push(String(view.callback_id)); return { response_action: "clear" }; },
    });
    const press = (actionId: string, value: string) => ({
      type: "block_actions", team: { id: TEAM_A }, user: { id: OWNER, team_id: TEAM_A }, channel: { id: CHANNEL }, trigger_id: "1000.abcdef",
      container: { channel_id: CHANNEL, message_ts: CARD_TS, thread_ts: TS }, message: { ts: CARD_TS, thread_ts: TS, text: "card" },
      actions: [{ action_id: actionId, value, action_ts: "1700000002.000300" }], response_url: RESPONSE_URL,
    });
    const taskId = w.task.taskId;
    expect((await handler(signed(press(taskActionButtonId("task.stop"), JSON.stringify({ t: taskId, r: 0 }))))).statusCode).toBe(200);
    expect((await handler(signed(press(WORKFLOW_STOP_ACTION, JSON.stringify({ taskId }))))).statusCode).toBe(200);
    expect((await handler(signed(press(taskActionButtonId("task.close"), JSON.stringify({ t: taskId, r: 1, n: 1 }))))).statusCode).toBe(200);
    expect(registry).toEqual([taskActionButtonId("task.stop"), WORKFLOW_STOP_ACTION, taskActionButtonId("task.close")]);
    expect(routed).toEqual([]);
    // The registry form's submission is not a channel API form: it reaches `coreSubmission`.
    const form = { type: "view_submission", team: { id: TEAM_A }, user: { id: OWNER, team_id: TEAM_A }, view: { id: "V0FORM00001", callback_id: TASK_ACTION_FORM, private_metadata: "{}", state: { values: {} } } };
    expect(JSON.parse((await handler(signed(form))).body)).toEqual({ response_action: "clear" });
    expect(submitted).toEqual([TASK_ACTION_FORM]);
    expect(routed).toEqual([]);
    // Control: a press the channel API does take (a workflow send-back) is routed there, not to the registry.
    expect((await handler(signed(press("agentx_workflow_send_back", JSON.stringify({ taskId }))))).statusCode).toBe(200);
    expect(routed).toEqual(["agentx_workflow_send_back"]);
    expect(registry).toHaveLength(3);
  });
});

describe("the approvers' chat method on its own", () => {
  const requestOf = (w: World, over: Record<string, unknown> = {}) => ({
    companyId: ORG, requestId: "req-1.x", kind: "plan", subject: { type: "task", id: w.task.taskId }, revision: 1, artifactDigest: "a".repeat(64), risk: "medium" as const, outcome: "approve" as const, projectName: "payments", settlesClaims: true as const, ...over,
  });
  /** The broker's own proof for this request and account (what the task action route makes), or a given token. */
  const proofOf = (request: { companyId: string; requestId: string; revision: number; artifactDigest: string; outcome?: string }, account: { provider: string; tenant: string; accountId: string } | undefined, token?: string) => ({
    proofId: randomUUID(), method: "chat-slack", requestId: request.requestId, revision: request.revision, artifactDigest: request.artifactDigest,
    token: token ?? (account === undefined ? "x" : chatPressToken(PROOF_KEY, { companyId: request.companyId, requestId: request.requestId.split(".")[0]!, revision: request.revision, artifactDigest: request.artifactDigest, outcome: request.outcome ?? "approve", tenant: account.tenant, userId: account.accountId })),
    ...(account === undefined ? {} : { claimedAccount: account }),
  });
  const owner = { provider: SLACK_CHANNEL, tenant: TEAM_A, accountId: OWNER };

  it("accepts the task's own person at low and medium risk, an approval or a request for changes; refuses everything else with its own reason", async () => {
    const w = await world({ kind: "medium", post: false });
    const approvers = w.approvers();
    for (const risk of ["low", "medium"] as const) for (const outcome of ["approve", "request_changes"] as const) {
      const request = requestOf(w, { risk, outcome });
      expect(await approvers.verify(request as never, proofOf(request as never, owner) as never), `${risk} ${outcome}`).toMatchObject({ approved: true, method: "chat-slack", approver: { personId: "dev-a", companyId: ORG } });
    }
    const refusal = async (over: Record<string, unknown>, account: typeof owner | null = owner) => {
      const request = requestOf(w, over);
      const verdict = await approvers.verify(request, proofOf(request, account ?? undefined));
      return verdict.approved ? "approved" : verdict.reason;
    };
    // Only a task document's decision (S1: plan, requirements and design), only from the decision gate, only with the broker's own proof.
    expect(await refusal({ kind: "merge" })).toBe("no_rule_for_this_request");
    expect(await refusal({ kind: "scope_question" })).toBe("no_rule_for_this_request");
    expect(await refusal({ kind: "requirements" })).toBe("approved");
    expect(await refusal({ kind: "design" })).toBe("approved");
    expect(await refusal({ settlesClaims: undefined })).toBe("needs_settling_caller");
    const real = requestOf(w);
    expect(await approvers.verify(real as never, proofOf(real as never, owner, "t".repeat(64)) as never)).toEqual({ approved: false, reason: "not_a_valid_proof" });
    expect(await approvers.verify(real as never, proofOf(real as never, owner, "") as never)).toEqual({ approved: false, reason: "not_a_valid_proof" });
    // A proof made for another answer, another card or another account is not this press's.
    const forOther = proofOf({ ...real, outcome: "request_changes" }, owner);
    expect(await approvers.verify(real as never, { ...proofOf(real as never, owner), token: forOther.token })).toEqual({ approved: false, reason: "not_a_valid_proof" });
    expect(await approvers.verify(real as never, { ...proofOf(real as never, { ...owner, accountId: PEER }), claimedAccount: owner })).toEqual({ approved: false, reason: "not_a_valid_proof" });
    expect(await refusal({ risk: "high" })).toBe("chat_not_enough_for_this_risk");
    expect(await refusal({ risk: undefined })).toBe("chat_not_enough_for_this_risk");
    // S1 (owner DEC 254zzz477): a rejection is taken in the chat at low and medium risk, never above; any other answer is no answer.
    expect(await refusal({ outcome: "reject" })).toBe("approved");
    expect(await refusal({ outcome: "reject", risk: "high" })).toBe("chat_not_enough_for_this_risk");
    expect(await refusal({ outcome: "skip" })).toBe("chat_cannot_reject");
    expect(await refusal({ subject: { type: "setup_proposal", id: "payments" } })).toBe("no_rule_for_this_request");
    expect(await refusal({ subject: { type: "task", id: "not-a-task" } })).toBe("no_rule_for_this_request");
    expect(await refusal({ companyId: OTHER })).toBe("wrong_company");
    expect(await refusal({}, null)).toBe("account_mismatch");
    expect(await refusal({}, { ...owner, provider: "teams" })).toBe("account_mismatch");
    expect(await refusal({}, { ...owner, tenant: TEAM_B })).toBe("wrong_company");
    expect(await refusal({}, { ...owner, accountId: STRANGER })).toBe("not_a_member");
    expect(await refusal({}, { ...owner, accountId: LEFT })).toBe("not_a_member");
    expect(await refusal({}, { ...owner, accountId: PEER })).toBe("not_the_task_owner");
    expect(await refusal({ projectName: "other-project" })).toBe("not_the_task_owner");
    expect(await refusal({ expiresAt: new Date(w.fake.clock.now - 1000).toISOString() })).toBe("expired");
    // The step-up method is unchanged: it still needs a settling caller and a signed proof.
    const request = requestOf(w);
    expect(await approvers.verify(request as never, { ...proofOf(request, owner), method: "rovara-step-up" })).toMatchObject({ approved: false });
    expect(await approvers.verify(request as never, { ...proofOf(request, owner), method: "chat-teams" })).toEqual({ approved: false, reason: "unknown_method" });
    // A request bound to another revision, digest or id than the proof's is refused.
    expect(await approvers.verify(request as never, { ...proofOf(request as never, owner), revision: 2 })).toEqual({ approved: false, reason: "other_revision" });
    expect(await approvers.verify(request as never, { ...proofOf(request as never, owner), artifactDigest: "c".repeat(64) })).toEqual({ approved: false, reason: "other_content" });
    expect(await approvers.verify(request as never, { ...proofOf(request as never, owner), requestId: "req-2.x" })).toEqual({ approved: false, reason: "other_request" });
  });
});

describe("the wiring (guards on the source, beside the behaviour above)", () => {
  const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

  it("the hosted root builds the chat approval from its chat seam and passes it to the approvers", () => {
    const root = read("packages/broker/src/aws/core-engine-root.ts");
    expect(root).toContain("const chatApproval = hostedChatApproval(inputs.chatThreads, { membershipOf, projectGrantRole }, ");
    expect(root).toContain("...(chatApproval === undefined ? {} : { chat: chatApproval })");
    const broker = read("packages/broker/src/aws/broker.ts");
    expect(broker).toContain("createSlackPersonResolver({ workspaces: slackCompany.workspaces");
    const interactivity = read("packages/broker/src/aws/slack-interactivity.ts");
    expect(interactivity).toContain("corePlanPressHandler(corePlan)");
    expect(interactivity).toContain("company.workspaces === undefined || brokerFunctionName === undefined ? undefined");
  });
});


// S1: the same plan, decided through the TASK ACTION REGISTRY (`core-host/task-action-routes.ts`): the real hosted approvers with their `chat-slack` method, the company's decision gate, the Slack seam and the person resolver over real link
// rows. Plan decisions use the one `owner` rule; requirements and design are taken like a plan; a rejection needs a reason; a high risk plan is decided on the web in this cut; and a refused press writes nothing.
describe("the plan decided through the task action registry", () => {
  const factsOf = (kind: Kind) => async () => [{
    kind: "approve_plan" as const, path: "quick" as const, files: ["src/health.ts"], claims: 0, untestedClaims: 0, subjectId: "plan-1", taskId: "", project: "payments", title: "Add a health endpoint", createdAt: "2026-11-15T10:00:00.000Z",
    openPath: "/app/tasks/x", contentVersion: "v1", ...(kind === "high" ? {} : {}),
  }];
  async function registryWorld(kind: Kind = "medium", peopleOver?: Record<string, unknown>, taskOwner?: NonNullable<Parameters<typeof createHostedApprovers>[0]["taskOwner"]>, tickets?: Parameters<typeof hostedChatApproval>[3]) {
    const w = await world({ kind, post: false, ...(taskOwner === undefined ? {} : { taskOwner }), ...(tickets === undefined ? {} : { tickets }) });
    const stored = (await w.fake.store.get(taskKey(w.task.taskId)))!;
    const workflow = stored["workflow"] as unknown as WorkflowSnapshot;
    const digest = workflow.artifacts.at(-1)!.sha256;
    const binding = { revision: workflow.revision, digest };
    const wiring = {
      origin: () => ORIGIN, taskActions: { roundCap: async () => undefined },
      ...(peopleOver === undefined ? {} : { taskRules: { people: peopleOver } }),
      decisions: { sources: {
        list: async () => (await factsOf(kind)()).map((item) => ({ ...item, taskId: w.task.taskId, binding: { revision: workflow.revision, artifactDigest: digest } })),
        locks: async () => ({}),
      } },
    };
    const routes = createTaskActionRoutes({
      companyOf: async (caller) => w.memberships.get(caller.principal.personId), now: () => w.fake.clock.now,
      mount: async () => ({ runtime: w.runtime, wiring: wiring as never }),
      // The gate is built from the runtime the registry hands it (its audit stamped with the surface), as the deployed root builds it.
      chat: { threads: tickets === undefined ? w.threads : withTicketChannels(w.threads, tickets)!, proofKey: PROOF_KEY, gateFor: (runtime, companyId) => hostedDecisionService({ deps: runtime.flow.deps, registry: w.registry, companyId: companyId, now: () => new Date(w.fake.clock.now) }).gate },
    });
    const caller = (personId: string) => ({ principal: principalOf(personId) });
    const as = (userId: string, personId: string) => ({ conversation: CONVERSATION, actor: ACTOR(userId), personId });
    let n = 0;
    const press = (who: { personId: string; conversation: ConversationRef; actor: ActorRef }, actionId: string, extra: Record<string, unknown> = {}) =>
      routes.taskAction(caller(who.personId), { mode: "perform", actionId, taskId: w.task.taskId, binding, requestKey: `k${String(++n)}`, conversation: who.conversation, actor: who.actor, ...extra } as never);
    return { w, routes, press, as, binding, caller, workflowOf: w.stepWorkflow };
  }

  it("approves a medium risk plan as the task's owner, recorded as the chat's method, and the same press again is the same decision", async () => {
    const { w, press, as, workflowOf } = await registryWorld("medium");
    const answer = await press(as(OWNER, "dev-a"), "plan.approve");
    expect(answer).toMatchObject({ mode: "perform", result: { status: "started" } });
    expect((await workflowOf()).decisions.map((entry) => entry.decision)).toEqual(["APPROVE"]);
    expect(w.fake.audit.some((event) => String(event.action).startsWith("decision.") && JSON.stringify(event.details ?? {}).includes("chat-slack"))).toBe(true);
    // The decision's audit names the surface too, as every other move of the registry does (what an audit read filtering on `via` finds).
    expect(w.fake.audit.filter((event) => String(event.action).startsWith("decision.")).every((event) => event.details?.["via"] === "slack")).toBe(true);
    const again = await press(as(OWNER, "dev-a"), "plan.approve");
    expect(["replayed", "refused"]).toContain((again as { result: { status: string } }).result.status);
    expect((await workflowOf()).decisions).toHaveLength(1);
  });

  // The offers a press from a chat or a ticket comment reads (`taskActions(caller, task, place)`): a plan's moves exist only on the chat's plan host. Typed `approve` in a Linear comment was answered "That is not available now: the
  // task has moved on." for a plan that was waiting (beta 2026-12-14): the list was the web's own, built with no plan host, so it held no Approve to press.
  it("the offers for a chat or ticket press hold the plan's own moves; the bare list does not, and an unlinked account is offered nothing", async () => {
    const { w, routes, caller } = await registryWorld("medium");
    const ids = async (place?: { conversation: ConversationRef; actor: ActorRef }) => (await routes.taskActions(caller("dev-a"), w.task.taskId, place))?.map((offer) => offer.id) ?? [];
    expect(await ids()).not.toContain("plan.approve");
    const asked = await ids({ conversation: CONVERSATION, actor: ACTOR(OWNER) });
    expect(asked).toEqual(expect.arrayContaining(["plan.approve", "plan.request-changes", "plan.reject"]));
    expect(await routes.taskActions(caller("dev-a"), w.task.taskId, { conversation: CONVERSATION, actor: ACTOR(STRANGER) })).toBeUndefined();
    expect(await routes.taskActions(caller("dev-a"), w.task.taskId, { conversation: { ...CONVERSATION, tenant: TEAM_B }, actor: ACTOR(OWNER, TEAM_B) })).toBeUndefined();
  });

  const LINEAR = { companyOf: async (tenant: string) => (tenant === "acme" ? ORG : undefined), personOf: async (_company: OrgId, userId: string) => (userId === "lin_owner" ? { personId: "dev-a" } : userId === "lin_peer" ? { personId: "dev-b" } : undefined) };
  async function ticketWorld() {
    const registry = await registryWorld("medium", undefined, undefined, { linear: LINEAR });
    const place = (accountId: string) => ({ conversation: { channel: "linear", tenant: "acme", space: "UAT", thread: "UAT-14" }, actor: { channel: "linear", tenant: "acme", userId: accountId } });
    const door = (personId: string) => ({
      taskActions: (_c: unknown, taskId: string, where?: unknown) => registry.routes.taskActions(registry.caller(personId), taskId, where as never),
      taskAction: (_c: unknown, press: unknown) => registry.routes.taskAction(registry.caller(personId), press as never),
    });
    const comment = (text: string, accountId: string, personId: string, commentId: string) => pressFromTicketComment(door(personId) as never, {
      connector: "linear", tenant: "acme", accountId, taskId: registry.w.task.taskId, ticket: { key: "UAT-14", container: "UAT" }, commentId, text,
      caller: { developerId: personId, sessionId: "ticket-linear", name: personId }, taskUrl: "https://app.example/app/sessions/ses_x",
    });
    return { ...registry, comment };
  }

  it("a typed `approve` in a ticket comment approves the waiting plan, as the chat's method for that ticket channel, and the same comment again is the same decision", async () => {
    const { w, comment, workflowOf } = await ticketWorld();
    const said = await comment("approve", "lin_owner", "dev-a", "c1");
    expect(said, JSON.stringify(said)).toMatchObject({ outcome: "started" });
    expect((await workflowOf()).decisions.map((entry) => entry.decision)).toEqual(["APPROVE"]);
    expect(w.fake.audit.some((event) => String(event.action).startsWith("decision.") && JSON.stringify(event.details ?? {}).includes("chat-linear"))).toBe(true);
    expect(await comment("approve", "lin_owner", "dev-a", "c1")).toMatchObject({ outcome: expect.stringMatching(/started|replayed|refused/u) });
    expect((await workflowOf()).decisions).toHaveLength(1);
  });

  it("a typed `approve` by a colleague who owns nothing here, or `changes:` with its words, is told plainly and decides only what the owner rule allows", async () => {
    const { comment, workflowOf } = await ticketWorld();
    expect(await comment("approve", "lin_peer", "dev-b", "c2")).toMatchObject({ outcome: "refused" });
    expect((await workflowOf()).decisions).toEqual([]);
    expect(await comment("changes: use the shared client", "lin_owner", "dev-a", "c3")).toMatchObject({ outcome: expect.stringMatching(/done|started/u) });
    expect((await workflowOf()).decisions.map((entry) => entry.decision)).toEqual(["REQUEST_CHANGES"]);
  });

  it("the task's CURRENT owner decides from the chat, not only its starter: a person the owner rule names an owner now (a successor, a co-owner) approves, recorded as them (TASK-TAKEOVER PR A)", async () => {
    // The approvers point's own re-check names the same owner (production wires it to the company's owner rule: `hostedTaskOwner`).
    const { w, press, as, workflowOf } = await registryWorld("medium", undefined, async ({ principal }) => principal.personId === "dev-b");
    const deps = w.runtime.flow.deps;
    const key = (taskId: string) => taskOwnerKey("dev-b", taskId);
    // The company's owner rule now names dev-b an owner of the task (the starter's own entry is out of it), with the People revision fence of any owner move.
    const real = deps.access;
    deps.access = { ...real, canAct: async (principal, task) => principal.personId === "dev-b" || (principal.personId !== "dev-a" && await real.canAct(principal, task)),
      ownerActing: async (principal, task) => (principal.personId === "dev-b" ? { actorId: key(task.taskId), authority: { actorId: key(task.taskId), ownerIds: [key(task.taskId)] }, items: [] } : undefined) };
    expect(await press(as(OWNER, "dev-a"), "plan.approve")).toMatchObject({ result: { status: "refused", writes: "none" } });
    const approved = await press(as(PEER, "dev-b"), "plan.approve");
    expect(approved, JSON.stringify(approved)).toMatchObject({ result: { status: "started" } });
    const decisions = (await workflowOf()).decisions;
    expect(decisions.map((entry) => [entry.decision, entry.actorId])).toEqual([["APPROVE", key(w.task.taskId)]]);
  });

  it("an owner who was removed from the project is REFUSED in the chat: by the owner rule itself, and by the approvers' own re-check when the rule is stale; nothing is decided (TASK-TAKEOVER PR A)", async () => {
    const removed = new Set<string>();
    const { w, press, as, workflowOf } = await registryWorld("medium", undefined, async ({ principal }) => !removed.has(principal.personId));
    const deps = w.runtime.flow.deps;
    const real = deps.access;
    const key = (taskId: string) => taskOwnerKey("dev-b", taskId);
    const acting = (taskId: string) => ({ actorId: key(taskId), authority: { actorId: key(taskId), ownerIds: [key(taskId)] }, items: [] });
    let ruleKnows = true;
    deps.access = { ...real, canAct: async (principal, task) => (principal.personId === "dev-b" ? ruleKnows : principal.personId !== "dev-a" && await real.canAct(principal, task)),
      ownerActing: async (principal, task) => (principal.personId === "dev-b" && ruleKnows ? acting(task.taskId) : undefined) };
    const before = await w.snapshot();
    // Removed from the project, and the rule has caught up: not found, nothing written.
    removed.add("dev-b"); ruleKnows = false;
    expect(await press(as(PEER, "dev-b"), "plan.approve")).toMatchObject({ result: { status: "refused", writes: "none" } });
    // Removed, and the owner rule still names them (stale): the approvers' own re-check refuses.
    ruleKnows = true;
    expect(await press(as(PEER, "dev-b"), "plan.approve")).toMatchObject({ result: { status: "refused", writes: "none" } });
    expect(await w.snapshot()).toBe(before);
    expect((await workflowOf()).decisions).toEqual([]);
  });

  it("asks a reason for a request for changes and for a rejection, and takes both with it", async () => {
    const changes = await registryWorld("low");
    expect(await changes.press(changes.as(OWNER, "dev-a"), "plan.request-changes")).toMatchObject({ result: { status: "refused", reason: "needs_input", writes: "none" } });
    expect(await changes.press(changes.as(OWNER, "dev-a"), "plan.request-changes", { values: { reason: "Use the shared client." } })).toMatchObject({ result: { status: "done" } });
    expect((await changes.workflowOf()).decisions.map((entry) => entry.decision)).toEqual(["REQUEST_CHANGES"]);
    const rejected = await registryWorld("medium");
    expect(await rejected.press(rejected.as(OWNER, "dev-a"), "plan.reject", { values: { reason: "Not what we want." } })).toMatchObject({ result: { status: "done" } });
    expect((await rejected.workflowOf()).decisions.map((entry) => entry.decision)).toEqual(["REJECT"]);
  });

  it("refuses a colleague who owns nothing here, another company's person and an unlinked account; nothing is written", async () => {
    const { w, press, as, workflowOf } = await registryWorld("medium");
    const before = await w.snapshot();
    expect(await press(as(PEER, "dev-b"), "plan.approve")).toMatchObject({ result: { status: "refused", writes: "none" } });
    expect(await press({ ...as(OTHERCO, "dev-x"), conversation: { ...CONVERSATION, tenant: TEAM_B }, actor: ACTOR(OTHERCO, TEAM_B) }, "plan.approve")).toMatchObject({ result: { status: "refused", reason: "not_found" } });
    expect(await press(as(STRANGER, "dev-a"), "plan.approve")).toMatchObject({ result: { status: "refused", reason: "not_linked", code: "SLACK_ACCOUNT_NOT_LINKED" } });
    expect(await w.snapshot()).toBe(before);
    expect((await workflowOf()).decisions).toEqual([]);
  });

  it("does not offer a high risk plan in this cut, and refuses a card named for an older document", async () => {
    const high = await registryWorld("high");
    const before = await high.w.snapshot();
    expect(await high.press(high.as(OWNER, "dev-a"), "plan.approve")).toMatchObject({ result: { status: "refused", reason: "not_offered", writes: "none" } });
    expect(await high.w.snapshot()).toBe(before);
    const stale = await registryWorld("medium");
    expect(await stale.press(stale.as(OWNER, "dev-a"), "plan.approve", { binding: { revision: stale.binding.revision, digest: "f".repeat(64) } })).toMatchObject({ result: { status: "refused", reason: "stale", writes: "none" } });
  });

  it("refuses once the account is unlinked: the link's own fence is in the decision's transaction", async () => {
    const { w, press, as, workflowOf } = await registryWorld("medium");
    // The press resolved the account, then the link was removed before the write: the same press now reads not linked, and nothing was decided.
    const key = orgChannelLinkKey(ORG, ACTOR(OWNER));
    await w.fake.store.delete({ key });
    expect(await press(as(OWNER, "dev-a"), "plan.approve")).toMatchObject({ result: { status: "refused", reason: "not_linked" } });
    expect((await workflowOf()).decisions).toEqual([]);
  });

  it("refuses taking over a task when the account is unlinked while the request runs, and writes nothing", async () => {
    const taken = vi.fn(async () => undefined);
    let calls = 0;
    const hooks: { unlink?: () => Promise<void> } = {};
    const people = {
      view: async () => { calls += 1; if (calls === 5) await hooks.unlink!(); return { revision: 3, orphaned: true, people: [], canManage: false, canTakeOwnership: true }; },
      takeOwnership: taken,
    };
    const { w, routes, caller } = await registryWorld("medium", people);
    hooks.unlink = async () => { await w.fake.store.delete({ key: orgChannelLinkKey(ORG, ACTOR(OWNER)) }); };
    const common = { actionId: "people.take-ownership", taskId: w.task.taskId, binding: { revision: 3 }, conversation: CONVERSATION, actor: ACTOR(OWNER) };
    const described = await routes.taskAction(caller("dev-a"), { mode: "describe", ...common } as never);
    const digest = (described as { description: { confirmDigest?: string } }).description.confirmDigest;
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    const answer = await routes.taskAction(caller("dev-a"), { mode: "perform", ...common, confirmDigest: digest, requestKey: "k-take" } as never);
    expect(answer).toMatchObject({ result: { status: "refused", reason: "not_linked", code: "SLACK_ACCOUNT_NOT_LINKED", writes: "none" } });
    expect(taken).not.toHaveBeenCalled();
  });
});

// S1 (arch ruling: ONE `owner` rule for a plan decision, the web's): the chat press used a narrower check (the task's own person alone), so a People co-owner could decide on the web and not in Slack. With the live owner rule given, the chat
// press uses it: a co-owner counts, a reader does not, and a person the rule refuses is refused whoever the task runs for.
describe("a chat press is judged by the web's owner rule (S1)", () => {
  it("accepts a People co-owner of the task, refuses a reader, and asks the live rule every time", async () => {
    const w = await world({ kind: "medium", post: false });
    const asked: string[] = [];
    const approvers = (owner: (personId: string) => boolean) => createHostedApprovers({
      store: w.fake.store, identity: w.registry.require("identity"), key: PROOF_KEY, now: () => new Date(w.fake.clock.now), chat: hostedChatApproval(w.threads, w.people, PROOF_KEY),
      taskOwner: async ({ principal }) => { asked.push(principal.personId); return owner(principal.personId); },
    });
    const request = { companyId: ORG, requestId: "req-1.x", kind: "plan", subject: { type: "task", id: w.task.taskId }, revision: 1, artifactDigest: "a".repeat(64), risk: "medium" as const, outcome: "approve" as const, projectName: "payments", settlesClaims: true as const };
    const proofFor = (userId: string) => ({
      proofId: randomUUID(), method: "chat-slack", requestId: request.requestId, revision: request.revision, artifactDigest: request.artifactDigest,
      token: chatPressToken(PROOF_KEY, { companyId: ORG, requestId: "req-1", revision: 1, artifactDigest: request.artifactDigest, outcome: "approve", tenant: TEAM_A, userId }),
      claimedAccount: { provider: SLACK_CHANNEL, tenant: TEAM_A, accountId: userId },
    });
    // dev-b is a co-owner of this task though the task runs for dev-a: the web lets them decide, and so does Slack now.
    expect(await approvers((personId) => personId === "dev-b").verify(request as never, proofFor(PEER) as never)).toMatchObject({ approved: true, approver: { personId: "dev-b" } });
    // The task's own person is refused when the live rule says no (an ownership change the narrower check never saw).
    expect(await approvers((personId) => personId === "dev-b").verify(request as never, proofFor(OWNER) as never)).toEqual({ approved: false, reason: "not_the_task_owner" });
    expect(await approvers(() => false).verify(request as never, proofFor(PEER) as never)).toEqual({ approved: false, reason: "not_the_task_owner" });
    expect(asked).toEqual(["dev-b", "dev-a", "dev-b"]);
  });
});

// S1 follow-up (U1): the writes that cannot join the core store's transaction (the merge on GitHub, the People write) read the chat link again just before they are made. An unlink that lands in the middle of the request refuses them.
describe("a move made outside the core store's transaction re-reads the chat link first", () => {
  it("guards the merge and the take-over wrappers: the host is not asked once the link is gone, and is asked while it holds", async () => {
    let linked = true;
    const guard = relinkedBefore(async () => linked);
    const press = vi.fn(async () => undefined);
    const take = vi.fn(async () => undefined);
    const merge = guard.merge({ standing: async () => ({ may: true }), readiness: async () => ({ ready: true }), press })!;
    const people = guard.people({ view: async () => undefined, canTakeOwnership: async () => undefined, takeOwnership: take })!;
    await merge.press({} as never, {} as never, {} as never);
    await people.takeOwnership({} as never, {} as never, {} as never);
    expect([press.mock.calls.length, take.mock.calls.length]).toEqual([1, 1]);
    linked = false;
    await expect(merge.press({} as never, {} as never, {} as never)).rejects.toMatchObject({ code: "SLACK_ACCOUNT_NOT_LINKED", detail: { writes: "none" } });
    await expect(people.takeOwnership({} as never, {} as never, {} as never)).rejects.toMatchObject({ code: "SLACK_ACCOUNT_NOT_LINKED" });
    expect([press.mock.calls.length, take.mock.calls.length]).toEqual([1, 1]);
    expect(guard.merge(undefined)).toBeUndefined();
    expect(guard.people(undefined)).toBeUndefined();
  });
});

// CONNECTORS J5 (owner decision 2026-12-13: approve from Linear and Jira like Slack): a ticket source's press carries its own method (`chat-jira`) and is judged by EXACTLY the chat's rules: the source's tenant is the company's, the account's link
// names a live member who owns the task, a task's document at low or medium risk. Without the ticket seams the approval named only `chat-slack`, so every plan decision from a ticket comment was refused as `method_not_allowed`.
describe("a press from a ticket comment is judged by the chat's own rules (J5)", () => {
  const SITE = "acme.atlassian.net";
  const tickets = { jira: { companyOf: async (tenant: string) => (tenant === SITE ? ORG : undefined), personOf: async (_c: OrgId, userId: string) => ({ "712020:ada": { personId: "dev-a" }, "712020:bea": { personId: "dev-b" }, "712020:gone": { personId: "dev-gone" } } as Record<string, { personId: string }>)[userId] } };
  it("names the ticket method beside the chat's, approves the linked task owner, and refuses every other account, tenant, method mix and risk", async () => {
    const w = await world({ kind: "medium", post: false });
    const approvers = (withTickets: boolean) => createHostedApprovers({ store: w.fake.store, identity: w.registry.require("identity"), key: PROOF_KEY, now: () => new Date(w.fake.clock.now), chat: hostedChatApproval(w.threads, w.people, PROOF_KEY, withTickets ? tickets : undefined) });
    const request = { companyId: ORG, requestId: "req-1.x", kind: "plan", subject: { type: "task", id: w.task.taskId }, revision: 1, artifactDigest: "a".repeat(64), risk: "medium" as const, outcome: "approve" as const, projectName: "payments", settlesClaims: true as const };
    const proofFor = (method: string, provider: string, tenant: string, userId: string) => ({
      proofId: randomUUID(), method, requestId: request.requestId, revision: request.revision, artifactDigest: request.artifactDigest,
      token: chatPressToken(PROOF_KEY, { companyId: ORG, requestId: "req-1", revision: 1, artifactDigest: request.artifactDigest, outcome: "approve", tenant, userId }),
      claimedAccount: { provider, tenant, accountId: userId },
    });
    const ada = proofFor("chat-jira", "jira", SITE, "712020:ada");
    expect((await approvers(true).requirement(request as never)).methods).toEqual(expect.arrayContaining(["chat-slack", "chat-jira"]));
    expect(await approvers(true).verify(request as never, ada as never)).toMatchObject({ approved: true, approver: { personId: "dev-a" }, method: "chat-jira" });
    // Without the ticket seams the Jira press is not a method this install knows.
    expect((await approvers(false).requirement(request as never)).methods).not.toContain("chat-jira");
    expect(await approvers(false).verify(request as never, ada as never)).toMatchObject({ approved: false });
    const refusalOf = async (proof: ReturnType<typeof proofFor>, over: object = {}) => ((await approvers(true).verify({ ...request, ...over }, proof)) as { reason?: string }).reason;
    expect(await refusalOf(proofFor("chat-jira", "jira", SITE, "712020:bea"))).toBe("not_the_task_owner");
    expect(await refusalOf(proofFor("chat-jira", "jira", SITE, "712020:gone"))).toBe("not_a_member");
    expect(await refusalOf(proofFor("chat-jira", "jira", SITE, "712020:nobody"))).toBe("not_a_member");
    expect(await refusalOf(proofFor("chat-jira", "jira", "evil.atlassian.net", "712020:ada"))).toBe("wrong_company");
    // A Jira method with a Slack account, or a Slack method with a Jira account, is not a press of either.
    expect(await refusalOf(proofFor("chat-jira", SLACK_CHANNEL, TEAM_A, OWNER))).toBe("account_mismatch");
    expect(await refusalOf(proofFor("chat-slack", "jira", SITE, "712020:ada"))).toBe("account_mismatch");
    // The step-up rule is the chat's: high risk is the page's, and a setup candidate is never a chat's.
    expect((await approvers(true).requirement({ ...request, risk: "high" } as never)).methods).not.toContain("chat-jira");
    expect(await refusalOf(ada, { risk: "high" })).toBe("chat_not_enough_for_this_risk");
    expect(await refusalOf(ada, { subject: { type: "project", id: "payments" } })).toBe("no_rule_for_this_request");
    // Slack's own press is unchanged beside it.
    expect(await approvers(true).verify(request as never, proofFor("chat-slack", SLACK_CHANNEL, TEAM_A, OWNER) as never)).toMatchObject({ approved: true, approver: { personId: "dev-a" } });
  });
});
