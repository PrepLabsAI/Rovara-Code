// ONE-PLAN 1210 (PLAN.md 5.6): who follows a task, for the one notifier. Each place a task was asked from keeps a small row when the work starts there, and `followersOf` turns those rows into the notifier's `Binding`s:
//   - a chat thread (Slack): the conversation the task was started from (`core/channel/threads.ts`), reached only when the thread's tenant is the task's company's, the person who started it is served, and the thread's link still serves
//     (the same three rules every thread message has always had: `reachThread`);
//   - a Linear agent session: the session the work was delegated in, remembered by intake when it starts or finds the task (`rememberLinearSession`);
//   - the web followers: each person `people` names now (`web-people.ts`: the owner and co-owners, the followers and commenters, the admins of a plan that waits on one), told in their inbox, their chat and their email by the web sink.
// A task of another company, or one with no session, has no followers.
import { orgScoped, when, type ChannelAdapter, type DocumentKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import { taskKey } from "../task-flow/keys.js";
import { channelLinkState } from "../channel/bindings.js";
import { listChannelLinks } from "../channel/links.js";
import { personIsServed, tenantIsCompanys, type ChannelCompanyOf, type ChannelMemberRule } from "../channel/company.js";
import { readTaskThread, type TaskThread } from "../channel/threads.js";
import type { Binding } from "./notifier.js";
import type { RenderContext } from "./render.js";
import type { WebPerson } from "./web-people.js";
import { ticketBindingOf } from "./follow-ticket.js";
import type { TicketUpdatesDependencies } from "../ticket-updates/origin.js";

type Log = (event: string, fields: Record<string, unknown>) => void;

/** The row that says which Linear agent session follows a Rovara session's task. One per Rovara session, written once. */
export const linearSessionKey = (orgId: OrgId, sessionId: string): DocumentKey => ({ pk: orgScoped(orgId, "NOTIFY_LINEAR_SESSION"), sk: sessionId });

/** Remembers that this Linear agent session follows this Rovara session's task. Written once (a repeat changes nothing), best effort: a task stands without it. */
export async function rememberLinearSession(store: Pick<DocumentStore, "put">, orgId: OrgId, input: { sessionId: string; linearSessionId: string }, now: () => number): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,200}$/u.test(input.linearSessionId)) return;
  await store.put({ item: { ...linearSessionKey(orgId, input.sessionId), entityType: "NOTIFY_LINEAR_SESSION", orgId, linearSessionId: input.linearSessionId, at: new Date(now()).toISOString() }, condition: when.absent() });
}

export interface FollowDeps {
  store: Pick<DocumentStore, "get" | "query">;
  orgId: OrgId;
  /** The adapter of a chat channel for this company, or undefined. */
  adapterFor(channel: string): Pick<ChannelAdapter, "deliver"> | undefined;
  companyOf?: ChannelCompanyOf | undefined;
  isMember?: ChannelMemberRule | undefined;
  /** The ticket write-back (the Linear sink's comment mode): the ticket a task started from follows it too, where the company has a tracker connection. Absent: no ticket is written to. */
  tickets?: TicketUpdatesDependencies | undefined;
  /** The people who follow the task on the web now (`webPeople` in the host): a person who is no longer one is not here, so they are told nothing. */
  people?: ((task: { taskId: string; sessionId: string; record: Record<string, unknown> }) => Promise<WebPerson[]>) | undefined;
  /** The task's page on the web, when the install has one (an https address). */
  pageOf?: ((task: { taskId: string; sessionId?: string | undefined; project?: string | undefined }) => string | undefined) | undefined;
  log?: Log | undefined;
}

/** The chat adapter for a thread, when the thread is this company's, its person is served now and its link still serves; otherwise nothing is sent there. A failed read throws, so the notice is owed again. */
export async function reachThread(deps: Pick<FollowDeps, "store" | "orgId" | "adapterFor" | "companyOf" | "isMember" | "log">, thread: TaskThread): Promise<Pick<ChannelAdapter, "deliver"> | undefined> {
  const { conversation } = thread;
  const log: Log = deps.log ?? (() => undefined);
  if (!(await tenantIsCompanys(deps.companyOf, deps.orgId, conversation.channel, conversation.tenant))) { log("channel_thread.other_company", { channel: conversation.channel }); return undefined; }
  if (deps.isMember !== undefined && (thread.actor === undefined || !(await personIsServed(deps.isMember, deps.orgId, thread.personId, thread.actor)))) { log("channel_thread.not_member", { channel: conversation.channel }); return undefined; }
  const link = await channelLinkState(deps.store, deps.orgId, { channel: conversation.channel, tenant: conversation.tenant, space: conversation.space });
  if (link !== "serves") { log("channel_thread.link_held", { channel: conversation.channel, reason: link }); return undefined; }
  return deps.adapterFor(conversation.channel);
}

const SLACK_USER = /^[UW][A-Z0-9]{2,30}$/u;
const OWNERS_MENTIONED_MAX = 3;

/** The people the task's own list names as owners now (`DEVTASK#<task>/PEOPLE`, the list "take ownership" changes), or undefined when the task has no readable list. */
async function currentOwners(store: Pick<DocumentStore, "get">, taskId: string): Promise<string[] | undefined> {
  const list = await store.get({ ...taskKey(taskId), sk: "PEOPLE" });
  const entries: unknown = list?.["people"];
  if (!Array.isArray(entries)) return undefined;
  return entries.flatMap((entry: unknown) => {
    const { developerId, role } = (entry ?? {}) as { developerId?: unknown; role?: unknown };
    return role === "owner" && typeof developerId === "string" ? [developerId] : [];
  });
}

/**
 * The chat mention of the person a gate belongs to NOW: the task's current owners (the People list, so a person who took the task over is the one told, not the person who started the thread), each as their account in this workspace. A task with
 * no People list is its starter's. Another chat has no such form and is not mentioned. A failed read says nobody (a mention is a nicety; the message and its buttons are the notice).
 */
async function mentionOf(deps: Pick<FollowDeps, "store" | "orgId">, taskId: string, thread: TaskThread): Promise<string | undefined> {
  const { conversation } = thread;
  if (conversation.channel !== "slack") return undefined;
  const starter = thread.actor !== undefined && SLACK_USER.test(thread.actor.userId) ? `<@${thread.actor.userId}>` : undefined;
  try {
    const owners = await currentOwners(deps.store, taskId);
    if (owners === undefined) return starter;
    const mentions: string[] = [];
    for (const owner of owners.slice(0, OWNERS_MENTIONED_MAX)) {
      const links = await listChannelLinks({ store: deps.store as DocumentStore, orgId: deps.orgId, now: Date.now }, owner);
      const mine = links.find((link) => link.actor.channel === conversation.channel && link.actor.tenant === conversation.tenant && SLACK_USER.test(link.actor.userId));
      if (mine !== undefined) mentions.push(`<@${mine.actor.userId}>`);
    }
    return mentions.length === 0 ? undefined : mentions.join(" ");
  } catch {
    return starter;
  }
}

/** The ticket the task started from, as a place that follows it, where the install writes to tickets. */
async function ticketOf(deps: FollowDeps, input: { taskId: string; task: Record<string, unknown>; sessionId: string; quiet: boolean; ctx: RenderContext }): Promise<Binding | undefined> {
  if (deps.tickets === undefined || typeof input.task["project"] !== "string") return undefined;
  return ticketBindingOf(deps.tickets, { orgId: deps.orgId, taskId: input.taskId, project: input.task["project"], sessionId: input.sessionId, quiet: input.quiet, ctx: input.ctx });
}

/** The places that follow this task now, as the notifier's bindings. */
export function followersOf(deps: FollowDeps): (taskId: string) => Promise<Binding[]> {
  return async (taskId) => {
    const task = await deps.store.get(taskKey(taskId));
    if (task === undefined || (task["orgId"] ?? task["companyId"]) !== deps.orgId || typeof task["sessionId"] !== "string") return [];
    const sessionId = task["sessionId"];
    const page = deps.pageOf?.({ taskId, sessionId, ...(typeof task["project"] === "string" ? { project: task["project"] } : {}) });
    const ctx = page === undefined ? {} : { taskUrl: page };
    const found: Binding[] = [];
    const thread = await readTaskThread(deps.store, deps.orgId, sessionId);
    if (thread !== undefined && await reachThread(deps, thread) !== undefined) {
      const { conversation } = thread;
      // The person the gate belongs to is mentioned so the thread notifies them (Slack's `<@U...>`): the task's current owner, not the person who started the thread.
      const mention = await mentionOf(deps, taskId, thread);
      found.push({ kind: "slack", ref: `${conversation.channel}/${conversation.tenant}/${conversation.space}/${conversation.thread}`, conversation, ctx: { ...ctx, ...(mention === undefined ? {} : { mention }) } });
    }
    const linear = await deps.store.get(linearSessionKey(deps.orgId, sessionId));
    const session = linear !== undefined && linear["orgId"] === deps.orgId && typeof linear["linearSessionId"] === "string" ? linear["linearSessionId"] : undefined;
    if (session !== undefined) found.push({ kind: "linear", ref: session, sessionId: session, ctx });
    const web = await deps.people?.({ taskId, sessionId, record: task }).catch((error: unknown) => { deps.log?.("notifier.people_failed", { task: taskId, error: error instanceof Error ? error.name : "unknown" }); return [] as WebPerson[]; });
    for (const person of web ?? []) found.push({ kind: "web", ref: person.id, personId: person.id, sessionId, role: person.role, ctx });
    const ticket = await ticketOf(deps, { taskId, task, sessionId, quiet: session !== undefined, ctx });
    if (ticket !== undefined) found.push(ticket);
    return found;
  };
}
