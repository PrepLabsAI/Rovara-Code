// The REAL hosted merge world the Slack, web-door, ticket and direct-API merge tests share (moved out of slack-task-merge-real-host.test.ts, which keeps its two tests): a person presses `rovara_task:task.merge` through the task action registry
// (`createTaskActionRoutes`: the real `mergeHostFor`, the real standing and confirm digest), and the registry reaches the SAME merge rule the web press does: `hostedMergeDependencies` with the DEFAULT code settings (self-approval off), the hosted merge
// people, the real GitHub link rows, the hosted identity, the merge core's gates, the lock and the audit. Fakes are only at the edges: the code host (the fake GitHub in the merge world) and the chat seam.
import { randomUUID } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { vi } from "vitest";
import { DEFAULT_CODE_SETTINGS, change, type ActionDescription, type ActionResult, type ActionValues, type ActorRef, type AuditEvent, type AuditSink, type ConversationRef, type Principal } from "@agentx/contracts";
import type { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { hostedMergeDependencies } from "../../packages/broker/src/aws/hosted-merge-deps.js";
import { createHostedIdentity } from "../../packages/broker/src/core-host/hosted-modules.js";
import { routeHostedMerge } from "../../packages/broker/src/core-host/hosted-merge-routes.js";
import { createTaskActionRoutes } from "../../packages/broker/src/core-host/task-action-routes.js";
import { githubLinkReaderOver, linkGithubAccount } from "../../packages/broker/src/core/people/github-links.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { taskOwnerKey } from "../../packages/broker/src/developer/task-records.js";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";

export const CREATOR = "a".repeat(64), APPROVER = "b".repeat(64);
export const CREATOR_GITHUB = "424242";
export const TEAM = "T0TEAM0001";
export type Who = "creator" | "approver";
export const PERSON: Record<Who, string> = { creator: CREATOR, approver: APPROVER };
export const SLACK_USER: Record<Who, string> = { creator: "U0CREATOR1", approver: "U0APPROVER" };
/** The chat surfaces the seam knows: a Slack workspace and a Linear workspace are the company's (the ticket press is the same door with its own channel). */
const CHAT_CHANNELS: ReadonlySet<string> = new Set(["slack", "linear"]);
export const LINEAR_USER = { creator: "lin_creator_1" } as const;
export const at = "2026-11-24T10:00:00.000Z";
export const CONVERSATION: ConversationRef = { channel: "slack", tenant: TEAM, space: "C0CHANNEL1", thread: "1700000000.000100" };
export const actorOf = (who: Who): ActorRef => ({ channel: "slack", tenant: TEAM, userId: SLACK_USER[who] });
export const person = (personId: string): Principal => ({ companyId: ORG, personId, displayName: personId, provider: "rovara", roles: [] });

/**
 * The hosted world: the task's creator (a member, the task's owner for the registry's rule), its stored owner id (the creator's per-task key, as production keeps it), a task People list with the creator as the one owner, the members and their GitHub links.
 * The pull request has ONE approval, from the fake host's reviewer `priya`, whose GitHub account is linked to the person `approvedBy` names.
 */
export async function world(approvedBy: "approver" | "creator", repositories: readonly string[] = ["app"]) {
  const w = await host({ repositories });
  const model = w.world.prs[0]!.model;
  const priya = model.accounts.get("priya")!.hostUserId;
  const members = [CREATOR, APPROVER];
  await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set(["developerId"], CREATOR), change.set(["workflow", "ownerId"], taskOwnerKey(CREATOR, TASK_ID))] });
  // Rovara's own record of the pull request and its workspace (the merge reads the base branch from it).
  const home = { ownerKey: "owner-1", workspaceId: "ws-1" };
  await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set(["ownerKey"], home.ownerKey)] });
  const workspace = workspaceKey(ORG, home.workspaceId);
  await w.h.store.put({ item: { ...workspace, entityType: "WORKSPACE", id: home.workspaceId, companyId: ORG, ownerKey: home.ownerKey } });
  for (const pr of w.world.prs) await w.h.store.put({ item: {
    ...pullRequestRecordKey(workspace, pr.repositoryId, pr.number), entityType: "PULL_REQUEST", workspaceId: home.workspaceId,
    repository: pr.repositoryId, repositoryUrl: `https://github.com/acme/${pr.repositoryId}`, number: pr.number, url: pr.model.crUrl(String(pr.number)),
    state: "open", headBranch: "rovara/test", baseBranch: "main", expectedHeadCommit: pr.head, title: "Change", body: "",
    createdByOperationId: "11111111-1111-4111-8111-111111111111", updatedAt: new Date(w.clock.ms).toISOString(),
  } });
  // A person has ONE linked account: the reviewer's (priya's) belongs to whoever approved; the creator has an account of their own otherwise.
  const link = (personId: string, githubUserId: string) => linkGithubAccount(w.h.store, { companyId: ORG, githubUserId, login: `login${githubUserId}`, personId, linkedAt: at });
  await link(CREATOR, approvedBy === "creator" ? priya : CREATOR_GITHUB);
  if (approvedBy === "approver") await link(APPROVER, priya);
  const identity = createHostedIdentity({ membershipOf: async (id) => (members.includes(id) ? { companyId: ORG, role: "member" } : undefined), displayNameOf: async (id) => (members.includes(id) ? id : undefined), githubLinks: githubLinkReaderOver(w.h.store) });
  w.registry.register("identity", "hosted", identity);
  w.registry.register("approvers", "local", w.world.deps.approvers);
  // The task People list as the state table holds it (the creator is the one owner), behind a client that answers only reads.
  const peopleItem = { pk: `DEVTASK#${TASK_ID}`, sk: "PEOPLE", schemaVersion: 1, revision: 1, orphaned: false, people: [{ developerId: CREATOR, name: "Creator", role: "owner", method: "oidc" }] };
  const taskPeople = { tableName: "state", documentClient: { send: vi.fn(async (command: unknown) => {
    if (!(command instanceof GetCommand)) throw new Error("only reads");
    const key = command.input.Key as { pk: string; sk: string };
    return { Item: key.pk === peopleItem.pk && key.sk === peopleItem.sk ? peopleItem : undefined };
  }) } };
  // The runtime the registry works on: the harness flow, with the owner rule a hosted install gives (the person a task runs for), and an honest CI mode.
  const deps = { ...w.h.deps, access: { ...w.h.deps.access, ownerActing: async (principal: Principal, task: { developerId: string; ownerKey: string }) => (principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined) } };
  const runtime = { companyId: ORG, flow: { ...w.h.flow, deps }, ciReporting: { honest: true, ciMode: async () => "their_ci_fix" as const } } as never;
  // Order of events: the press is audited BEFORE GitHub is asked to merge.
  const order: string[] = [];
  const realMerge = model.merge.bind(model);
  const merges = vi.spyOn(model, "merge").mockImplementation((...args: Parameters<typeof model.merge>) => { order.push("github.merge"); return realMerge(...args); });
  const audit = deps.audit;
  const record = audit.record.bind(audit);
  (audit as { record: AuditSink["record"] }).record = async (event: AuditEvent) => { order.push(`audit:${event.action}`); await record(event); };
  await w.world.seedTracking();
  const merge = { projectGrantRole: async () => undefined, afterMerge: async () => undefined,
    merge: (sink: AuditSink) => hostedMergeDependencies({ runtime, registry: w.registry, settings: undefined, defaults: DEFAULT_CODE_SETTINGS, now: () => w.clock.ms, policyHook: false, audit: sink, taskPeople }) };
  const wiring = { origin: () => "https://api.example", taskActions: { roundCap: async () => undefined }, merge } as never;
  // The chat seam as the hosted install has it: a Slack workspace is the company's, a Slack account is the person it was linked to.
  const personOfUser = new Map<string, string>([[SLACK_USER.creator, CREATOR], [SLACK_USER.approver, APPROVER], [LINEAR_USER.creator, CREATOR]]);
  const threads = {
    companyOf: async ({ channel, tenant }: { channel: string; tenant: string }) => (CHAT_CHANNELS.has(channel) && tenant === TEAM ? ORG : undefined),
    adapterFor: (_companyId: string, channel: string) => (CHAT_CHANNELS.has(channel) ? ({ capabilities: { threads: true, buttons: 10, edits: false, maxTextLength: 3_000, proactive: true, taskActions: true }, projects: [], stepUp: [], deliver: async () => undefined } as never) : undefined),
    personOf: async (_companyId: string, actor: ActorRef) => { const found = personOfUser.get(actor.userId); return found === undefined ? undefined : { personId: found, via: "signin" as const }; },
  };
  const routes = createTaskActionRoutes({
    companyOf: async (caller) => (members.includes(caller.principal.personId) ? { companyId: ORG, role: "member" as const } : undefined),
    mount: async () => ({ runtime, wiring }), now: () => w.clock.ms,
    chat: { threads, proofKey: Buffer.alloc(32, 3), gateFor: () => { throw new Error("this world decides no plan"); } },
  });
  const caller = (personId: string) => ({ principal: person(personId) });
  /** What the card offered the person (the merge button's binding), as the Slack card carries it. */
  const offer = async (who: Who) => (await routes.taskActions(caller(PERSON[who]), TASK_ID))?.find((entry) => entry.id === "task.merge");
  /** A press of the merge button by a Slack person: describe (the confirm), then perform with its digest and a request key per click. */
  const describe = async (who: Who): Promise<ActionDescription> => {
    const binding = (await offer(who))!.binding;
    const answer = await routes.taskAction(caller(PERSON[who]), { mode: "describe", actionId: "task.merge", taskId: TASK_ID, binding, conversation: CONVERSATION, actor: actorOf(who) });
    if (answer.mode !== "describe") throw new Error("expected a description");
    return answer.description;
  };
  const perform = async (who: Who, confirmDigest?: string, requestKey: string = randomUUID(), shown?: unknown, values?: ActionValues): Promise<ActionResult> => {
    // `shown`: the binding the card carried when it was posted (a chat's retry of a click sends the card it was clicked on, not a fresh one).
    const binding = shown ?? (await offer(who))!.binding;
    const answer = await routes.taskAction(caller(PERSON[who]), { mode: "perform", actionId: "task.merge", taskId: TASK_ID, binding, confirmDigest, requestKey, ...(values === undefined ? {} : { values }), conversation: CONVERSATION, actor: actorOf(who) });
    if (answer.mode !== "perform") throw new Error("expected a result");
    return answer.result;
  };
  /** The hosted merge route as the web page calls it (GET: whether it would merge now and why not; POST: the press with the heads and risk shown, and the tick and reason), over the same dependencies. */
  const mergeRoute = async (method: "GET" | "POST", who: Who, body?: unknown) => {
    const path = `/v1/app/tasks/${TASK_ID}/merge`;
    const result = await routeHostedMerge({ path, request: { method, path, headers: {}, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, companyId: ORG, principal: person(PERSON[who]), role: "member", flow: deps, audit: deps.audit, now: () => w.clock.ms, webApp: true,
      wiring: { projectGrantRole: async () => undefined, afterMerge: async () => undefined, merge: (sink) => merge.merge(sink) } });
    return { status: result.statusCode, body: JSON.parse(result.body) as Record<string, unknown> };
  };
  const webView = async (who: Who) => (await mergeRoute("GET", who)).body as { mayMerge?: boolean; ready?: boolean; message?: string };
  /** Every row of the store, whole: what "nothing was written" is compared against. */
  const snapshot = async (): Promise<string> => {
    const rows: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await (w.h.store as MemoryDocumentStore).scanPage({ limit: 500, ...(cursor === undefined ? {} : { cursor }) });
      rows.push(...page.items);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return JSON.stringify(rows.map((row) => JSON.stringify(row)).sort());
  };
  return { ...w, merges, order, offer, describe, perform, webView, mergeRoute, snapshot, routes, runtime, wiring, caller, merge };
}
