// What a task tells the chat thread it was started from, besides what needs a person (`core/notify`, which is unchanged), that is NOT a change of the task's status. ONE-PLAN 1211: every status message (the first sight, each change of
// step, the plan to approve, the stop, the pull request, the end) is the ONE notifier's (`core/notifier`, wired in `aws/hosted-notifier.ts`) and is told from the task's view; the thread's plan card, pull request line, end line, queue
// notices and per-step narration that this file and `workflow-notices.ts` used to send are gone. What is left here, each on the milestone hook (`core/milestones`) so it is written once, in the transaction of the change that caused it:
//
//   setup paused  (L4-U5) the task paused before Build because the project's setup stopped working: one message, in the page's own fixed words and where to go, once per re-check (so a task paused twice by the same break says it once).
//                 It is a "someone must act" notice with no status of its own in the view. No buttons and no cost: what a fix costs is said where it is pressed, on the web.
//   done          the task merged or was closed: the Slack Canvases it made are cleaned up (`closeout`). A cleanup still pending keeps the milestone due, so it is tried again. The words of the end are the notifier's.
//
// Also here: the sender every thread message goes through (`threadSender`: `reach` and a claim row per notice), the "Seen" receipt of a message sent from Slack, `threadFollows` and `taskMovedOn`.
//
// Every message goes to the task's own thread only (the row `recordTaskThread` wrote when the work started there), and only when that thread's tenant is the task's company's and the host serves the person who started it
// (owner decision 131: `companyOf` and `isMember`; a failing answer sends nothing). Each is sent once: a claim row per session and moment is taken before the send, so a milestone told again sends nothing, and the event id is made from the
// claim, so an adapter drops a resend that raced. Nothing here is a reason for the work to fail: a handler that throws is told again, up to the hook's limit.
import { createHash } from "node:crypto";
import {
  INDEX_EXPIRY_ATTRIBUTE, SESSION_RETENTION_DAYS, change, orgScoped, when,
  type AgentSessionRecord, type CodeMilestone, type CodeMilestoneKind, type DocumentKey, type DocumentStore, type OrgId, type RegistryView, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { CodeMilestoneHandler } from "../milestones/milestones.js";
import { taskKey } from "../task-flow/keys.js";
import { statusOfTask } from "../task-view/status.js";
import type { AttentionKind } from "../notifier/web-drain.js";
import { taskSessionId } from "../sessions/create.js";
import { setupEvidenceOf, setupBrokenWarningMessage } from "../setup-agent/recheck-rows.js";
import { reachThread } from "../notifier/follow.js";
import type { ChannelCompanyOf, ChannelMemberRule } from "./company.js";
import { readTaskThread, type TaskThread } from "./threads.js";
import { sendChatEvent } from "../notifier/sender.js";

type Log = (event: string, fields: Record<string, unknown>) => void;

/** The handler's name on the milestone hook. */
export const CHANNEL_THREAD_HANDLER = "channel_thread";

type Moment = "done" | "setup_paused";
const MOMENT_OF: Partial<Record<CodeMilestoneKind, Moment>> = { merged: "done", closed: "done", setup_paused: "setup_paused" };

/** How long a claim on a notice holds, and how often a send in progress renews it: a send that takes longer than the lease (a slow chat tool) keeps its claim, so a second one cannot take over and post a second message. */
const CLAIM_LEASE_MS = 60_000;
const CLAIM_RENEW_MS = CLAIM_LEASE_MS / 3;

export interface ThreadNoticeDeps {
  store: DocumentStore;
  /** The chat adapters (`registry.get("channel", name)`). */
  registry: Pick<RegistryView, "get">;
  now: () => number;
  /** Owner decision 131: which company a chat tenant belongs to. A thread in another company's tenant (or nobody's) is never sent to. Absent: one company, whose every tenant is. */
  companyOf?: ChannelCompanyOf | undefined;
  /** Owner decision 131: whether the host serves the person who started the task now. False or a failure sends nothing. Absent: every person is served. */
  isMember?: ChannelMemberRule | undefined;
  /** L4-U5: the project's setup page, when the host has an https address for it (a hosted install). Absent: the words tell the person to open it in Rovara. */
  setupUrl?: ((project: string) => string | undefined) | undefined;
  /** What the end of a task cleans up in its thread (the Slack Canvases it made). A cleanup that is still pending throws, so the milestone stays due. */
  closeout?: ((taskId: string, thread: TaskThread) => Promise<void>) | undefined;
  log?: Log | undefined;
}

const eventIdOf = (orgId: OrgId, sessionId: string, key: string): string => `evt_${createHash("sha256").update(JSON.stringify(["thread-notice", orgId, sessionId, key]), "utf8").digest("base64url").slice(0, 32)}`;

const claimKey = (orgId: OrgId, sessionId: string, key: string): DocumentKey => ({ pk: orgScoped(orgId, `CHANNEL_NOTICE#${sessionId}`), sk: key });

async function claim(store: Pick<DocumentStore, "put" | "get">, orgId: OrgId, sessionId: string, key: string, nowMs: number): Promise<"claimed" | "done" | "busy"> {
  const written = await store.put({
    item: { ...claimKey(orgId, sessionId, key), entityType: "CHANNEL_NOTICE", state: "sending", leaseUntil: nowMs + CLAIM_LEASE_MS, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + SESSION_RETENTION_DAYS * 86_400 },
    condition: when.or(when.absent(), when.and(when.eq("state", "sending"), when.lt("leaseUntil", nowMs))),
  });
  if (written.applied) return "claimed";
  return (await store.get(claimKey(orgId, sessionId, key)))?.["state"] === "sending" ? "busy" : "done";
}

/**
 * Whether the task's own record, read NOW, shows it moved past the state a queued notice tells (`drainWebSink`'s `taskMoved`): a "needs you" for a plan that was approved (or questions that were answered) while the notice waited, or a
 * "ready to merge" for a pull request that is no longer waiting for the merge. The session summary the delivery reads first can lag the task by a refresh, so this reads the task itself. True only when the task's workflow says it moved
 * on; a task that cannot be read, or has no workflow, is "not moved" (the notice is judged by the summary alone, as before).
 */
export function taskMovedOn(deps: { store: Pick<DocumentStore, "get"> }): (session: AgentSessionRecord, kind: AttentionKind) => Promise<boolean> {
  return async (session, kind) => {
    // Only a "needs you" and a "ready to merge" are judged here: any other kind (a failure, a pause, the end) is never dropped by this read, so it costs no read at all.
    if (session.subject.kind !== "task" || (kind !== "needs_you" && kind !== "ready")) return false;
    const task = await deps.store.get(taskKey(session.subject.taskId));
    const workflow = task?.["workflow"] as Partial<WorkflowSnapshot> | undefined;
    if (task === undefined || (task["orgId"] ?? task["companyId"]) !== session.orgId || typeof workflow?.stage !== "string" || typeof workflow.state !== "string") return false;
    // Batch RR: a task that waits for its merge is current for both: its summary says Ready to merge or, where the stored merge standing is not ready (proof not complete, the code host holds it), Needs you ("Review before
    // merging"). The workflow alone cannot tell the two apart, so neither notice is dropped as "moved on" while it waits.
    if (workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING") return false;
    // The status model's own answer for the workflow as it is now (`statusOfTask`, the rule the summary was made by), so a notice is dropped only when the task no longer has the state the notice tells.
    const now = statusOfTask({ workflow: { stage: workflow.stage, state: workflow.state, ...(typeof workflow.outcome === "string" ? { outcome: workflow.outcome } : {}) } }, "running").state;
    return now !== (kind === "needs_you" ? "needs_you" : "ready_to_merge");
  };
}

/**
 * Whether the session's task was started from a chat thread: the `follows` of the milestone moments (`ticket-updates/moments.ts`), so a `plan_ready` and a `closed` milestone are written for it. A read only; the row is the
 * company's own, so another company's session reads as not followed.
 */
export function threadFollows(deps: { store: Pick<DocumentStore, "get"> }): (orgId: OrgId, sessionId: string) => Promise<boolean> {
  return async (orgId, sessionId) => (await readTaskThread(deps.store, orgId, sessionId)) !== undefined;
}

/**
 * The two steps every message to a task's thread goes through, shared by the milestone lines and the task log's mirror (`log-mirror.ts`): `reach` finds the adapter of a thread that is this company's and whose person is served,
 * and `send` claims a notice (one row per session and key) before it is delivered, renews the claim while the delivery runs and gives it back when the delivery fails, so a notice is sent once and a failed one is sent again.
 */
export function threadSender(deps: Pick<ThreadNoticeDeps, "store" | "registry" | "now" | "companyOf" | "isMember" | "log">) {
  const log: Log = deps.log ?? (() => undefined);
  /** The thread to tell, when it is this company's and its person is served; otherwise nothing is sent (`reachThread`, the same rule the one notifier uses). */
  const reach = (orgId: OrgId, thread: TaskThread) => reachThread({ store: deps.store, orgId, adapterFor: (channel) => deps.registry.get("channel", channel), companyOf: deps.companyOf, isMember: deps.isMember, log }, thread);

  /** `deliver` may answer when a card it sent stops being answerable (seconds): kept on the claim, so the reminder's check knows an expired card is no card. */
  async function send(orgId: OrgId, sessionId: string, key: string, deliver: () => Promise<void | { cardUntil: number; messageId?: string }>): Promise<void> {
    const claimed = await claim(deps.store, orgId, sessionId, key, deps.now());
    if (claimed === "done") return;
    if (claimed === "busy") throw new Error("thread notice in flight");
    const at = claimKey(orgId, sessionId, key);
    // The claim is renewed while the send runs, however long it takes.
    const renew = setInterval(() => { void deps.store.update({ key: at, ops: [change.set("leaseUntil", deps.now() + CLAIM_LEASE_MS)], condition: when.eq("state", "sending") }).catch(() => undefined); }, CLAIM_RENEW_MS);
    renew.unref();
    let sent: void | { cardUntil: number; messageId?: string };
    try {
      sent = await deliver();
    } catch (error) {
      await deps.store.delete({ key: at, condition: when.eq("state", "sending") }).catch(() => undefined);
      throw error;
    } finally {
      clearInterval(renew);
    }
    await deps.store.update({ key: at, ops: [change.set("state", "done"), change.remove("leaseUntil"), ...(sent === undefined ? [] : [change.set("cardUntil", sent.cardUntil), ...(sent.messageId === undefined ? [] : [change.set("messageId", sent.messageId)])])] }).catch(() => undefined);
  }
  return { reach, send };
}

export function channelThreadHandler(deps: ThreadNoticeDeps): CodeMilestoneHandler {
  const log: Log = deps.log ?? (() => undefined);
  const { reach, send } = threadSender({ ...deps, log });

  return {
    name: CHANNEL_THREAD_HANDLER,
    async on(milestone: CodeMilestone): Promise<void> {
      const moment = MOMENT_OF[milestone.kind];
      if (moment === undefined) return;
      const { orgId, taskId } = milestone;
      const task = await deps.store.get(taskKey(taskId));
      const taskOrg = task?.["orgId"] ?? task?.["companyId"];
      if (task === undefined || taskOrg !== orgId) return;
      const sessionId = typeof task["sessionId"] === "string" ? task["sessionId"] : milestone.sessionId ?? taskSessionId(taskId);
      const thread = await readTaskThread(deps.store, orgId, sessionId);
      if (thread === undefined) return;
      const adapter = await reach(orgId, thread);
      if (adapter === undefined) return;

      if (moment === "done") {
        // The end's words are the notifier's; what is left to do here is the cleanup of the thread's Canvases, which stays due while it is pending.
        await deps.closeout?.(taskId, thread);
        return;
      }

      // setup_paused: the words come from the project's own re-check rows (never from the milestone's text), and only while the task's re-check says the setup is broken. Once per session and break (the claim key).
      const project = typeof task["project"] === "string" ? task["project"] : undefined;
      if (project === undefined || task["closedAt"] !== undefined) return;
      const evidence = await setupEvidenceOf({ store: deps.store, companyId: orgId }, project, taskId);
      if (evidence?.state !== "broken" || evidence.recheckKey === undefined) return;
      const key = `setup_paused#${evidence.recheckKey}`;
      const { conversation } = thread;
      await send(orgId, sessionId, key, () => sendChatEvent(adapter, { version: 1, id: eventIdOf(orgId, sessionId, key), channel: conversation.channel, conversation, createdAt: new Date(deps.now()).toISOString(), type: "progress", data: { text: setupBrokenWarningMessage(evidence.failedStep ?? "setup", deps.setupUrl?.(project)) } }));
    },
  };
}

/** What Rovara says in the thread once it has read a message sent there (the Slack form of "Seen"). Fixed words: nothing in them comes from the message. Said only where the chat cannot show the reaction below. */
export const SEEN_THREAD_WORDS = "Seen. I read your message at my next step.";

/** The reaction that marks a Slack message Seen (Slack's emoji name for the eyes). */
export const SEEN_REACTION_NAME = "eyes";

/** A Slack message a note came from: `<team>:<space>:<time>` (the team is left out of an older note's reference; the task's thread then names it), the space a channel (`C`, `G`) or a direct message (`D`). */
const SLACK_REPLY_REF = /^(?:(T[A-Z0-9]{2,31}):)?([CGD][A-Z0-9]{2,31}):([0-9]{6,12}\.[0-9]{3,8})$/u;

/** Marks a chat message as seen with a reaction: `added`, or `unavailable` when the chat refuses it for want of permission (the caller then says Seen in the thread). Any other failure throws, and the receipt is told again. */
export type SeenReaction = (orgId: OrgId, message: { tenant: string; space: string; messageId: string; name: string }) => Promise<"added" | "unavailable">;

/**
 * The "Seen" receipt of a message sent from Slack (`TaskFlowDeps.onNotesSeen`): once a step has read the message (or a running step took it live), the message gets a reaction (`react`: the eyes), once per message (the claim, and
 * an event id made from the message). Only where the chat refuses the reaction for want of permission (a workspace that has not approved Rovara's newer scopes) or the host has no reaction, a short line is told in the task's
 * thread instead, through the same checks as every other thread message (`threadSender`); a message that came from a direct message gets no line in a channel thread. Only a message that came from Slack (`channel: "slack"`)
 * is told; the website reads the state and Linear has its own receipt. A task with no thread, a thread of another company or a paused link is told nothing in the thread. A failure throws: the flow swallows it and the message stays marked.
 */
export function messageSeenThreadNotice(deps: Pick<ThreadNoticeDeps, "store" | "registry" | "now" | "companyOf" | "isMember" | "log"> & { react?: SeenReaction | undefined }): (taskId: string, notes: readonly { messageId: string; channel?: string | undefined; replyRef?: string | undefined }[]) => Promise<void> {
  const { reach, send } = threadSender(deps);
  return async (taskId, notes) => {
    const heard = notes.filter((note) => note.channel === "slack");
    if (heard.length === 0) return;
    const task = await deps.store.get(taskKey(taskId));
    const orgId = (task?.["orgId"] ?? task?.["companyId"]) as OrgId | undefined;
    if (task === undefined || orgId === undefined) return;
    const sessionId = typeof task["sessionId"] === "string" ? task["sessionId"] : taskSessionId(taskId);
    const thread = await readTaskThread(deps.store, orgId, sessionId);
    // A thread that is held (paused, removed, another company's, a person not served) is told nothing, not even a reaction on a message in it.
    const adapter = thread === undefined ? undefined : await reach(orgId, thread);
    if (thread !== undefined && adapter === undefined) return;
    for (const note of heard) {
      const key = `seen#${note.messageId}`;
      const from = note.replyRef === undefined ? undefined : SLACK_REPLY_REF.exec(note.replyRef) ?? undefined;
      const tenant = from?.[1] ?? (thread?.conversation.channel === "slack" ? thread.conversation.tenant : undefined);
      const direct = from?.[2]?.startsWith("D") === true;
      await send(orgId, sessionId, key, async () => {
        if (deps.react !== undefined && from !== undefined && tenant !== undefined) {
          if (await deps.react(orgId, { tenant, space: from[2]!, messageId: from[3]!, name: SEEN_REACTION_NAME }) === "added") return;
        }
        // The fallback line is the channel thread's: never said there for a message that was sent in a direct message.
        if (adapter === undefined || thread === undefined || direct) return;
        await sendChatEvent(adapter, { version: 1, id: eventIdOf(orgId, sessionId, key), channel: thread.conversation.channel, conversation: thread.conversation, createdAt: new Date(deps.now()).toISOString(), type: "progress", data: { text: SEEN_THREAD_WORDS } });
      });
    }
  };
}
