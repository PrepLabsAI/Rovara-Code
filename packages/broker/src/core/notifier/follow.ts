// ONE-PLAN 1210 (PLAN.md 5.6): who follows a task, for the one notifier. Each place a task was asked from keeps a small row when the work starts there, and `followersOf` turns those rows into the notifier's `Binding`s:
//   - a chat thread (Slack): the conversation the task was started from (`core/channel/threads.ts`), reached only when the thread's tenant is the task's company's, the person who started it is served, and the thread's link still serves
//     (the same three rules every thread message has always had: `reachThread`);
//   - a Linear agent session: the session the work was delegated in, remembered by intake when it starts or finds the task (`rememberLinearSession`);
//   - the web follower: none here. A person's web notices are the task page's own live read and the inbox rows (`core/notify`), so the notifier has no web place to write to until the inbox moves onto it.
// A task of another company, or one with no session, has no followers.
import { orgScoped, when, type ChannelAdapter, type DocumentKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import { taskKey } from "../task-flow/keys.js";
import { channelLinkState } from "../channel/bindings.js";
import { personIsServed, tenantIsCompanys, type ChannelCompanyOf, type ChannelMemberRule } from "../channel/company.js";
import { readTaskThread, type TaskThread } from "../channel/threads.js";
import type { Binding } from "./notifier.js";

type Log = (event: string, fields: Record<string, unknown>) => void;

/** The row that says which Linear agent session follows a Rovara session's task. One per Rovara session, written once. */
export const linearSessionKey = (orgId: OrgId, sessionId: string): DocumentKey => ({ pk: orgScoped(orgId, "NOTIFY_LINEAR_SESSION"), sk: sessionId });

/** Remembers that this Linear agent session follows this Rovara session's task. Written once (a repeat changes nothing), best effort: a task stands without it. */
export async function rememberLinearSession(store: Pick<DocumentStore, "put">, orgId: OrgId, input: { sessionId: string; linearSessionId: string }, now: () => number): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,200}$/u.test(input.linearSessionId)) return;
  await store.put({ item: { ...linearSessionKey(orgId, input.sessionId), entityType: "NOTIFY_LINEAR_SESSION", orgId, linearSessionId: input.linearSessionId, at: new Date(now()).toISOString() }, condition: when.absent() });
}

export interface FollowDeps {
  store: Pick<DocumentStore, "get">;
  orgId: OrgId;
  /** The adapter of a chat channel for this company, or undefined. */
  adapterFor(channel: string): Pick<ChannelAdapter, "deliver"> | undefined;
  companyOf?: ChannelCompanyOf | undefined;
  isMember?: ChannelMemberRule | undefined;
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
      // The person the gate belongs to is mentioned so the thread notifies them (Slack's `<@U...>`); another chat has no such form and is not mentioned.
      const mention = conversation.channel === "slack" && thread.actor !== undefined && /^[UW][A-Z0-9]{2,30}$/u.test(thread.actor.userId) ? `<@${thread.actor.userId}>` : undefined;
      found.push({ kind: "slack", ref: `${conversation.channel}/${conversation.tenant}/${conversation.space}/${conversation.thread}`, conversation, ctx: { ...ctx, ...(mention === undefined ? {} : { mention }) } });
    }
    const linear = await deps.store.get(linearSessionKey(deps.orgId, sessionId));
    if (linear !== undefined && linear["orgId"] === deps.orgId && typeof linear["linearSessionId"] === "string") found.push({ kind: "linear", ref: linear["linearSessionId"], sessionId: linear["linearSessionId"], ctx });
    return found;
  };
}
