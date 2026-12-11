// What the hosted notice service needs so a task started from a chat thread reaches that chat (ONE-PLAN 1211: the thread's task STATUS is the one notifier's, `aws/hosted-notifier.ts`):
//
//   registry          the company's own registry, with its `channel` point served by the company-scoped chat seam (`ChatThreads`): an adapter made for company A reaches company A's workspaces only, with A's token.
//   companyOf         which company a chat tenant belongs to: a thread of another company's tenant (or nobody's) is never sent to.
//   link              the task's page (`<origin>/app/sessions/<id>`), a plain https address or nothing.
//   thread            none: the people-facing notices (`core/notify`) go to the places a person chose and never to the start thread, which the one notifier tells.
import type { AdapterRegistry, OrgId, WorkflowSnapshot } from "@agentx/contracts";
import { channelThreadHandler, messageSeenThreadNotice } from "../core/channel/thread-notices.js";
import type { CodeMilestoneHandler } from "../core/milestones/milestones.js";
import { PendingMilestoneDelivery } from "../core/milestones/pending-delivery.js";
import type { ChannelMemberRule } from "../core/channel/company.js";
import type { AttentionDeliveryDependencies } from "../core/notify/attention.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { TaskThread } from "../core/channel/threads.js";
import { projectPageUrl, sessionPageUrl } from "../core/decisions/open-path.js";
import { threadCanvasCloseout, type ThreadDocumentDeps } from "./thread-documents.js";
import { createCompanyArtifactReader } from "./company-artifact-reader.js";
import { workflowDocumentTextReader } from "../core/plan/document.js";
import { taskKey } from "../core/task-flow/keys.js";
import type { ChatThreads } from "./chat-threads.js";

export interface HostedThreadNotificationInputs {
  threads: ChatThreads;
  registry: AdapterRegistry;
  companyId: OrgId;
  /** The web app's origin (undefined: no link). */
  origin: () => string | undefined;
}

/**
 * The company's registry as the notices read it: the `channel` point is the company-scoped chat seam's (an adapter made for company A reaches company A's workspaces only, with A's token), every other point is the registry's.
 * One function for the thread notices (`hostedThreadNotification`) and the weekly lessons summary (B6), so both reach the chats the same way and neither can reach another company's.
 */
export function hostedChannelView(threads: Pick<ChatThreads, "adapterFor" | "channels">, registry: Pick<AdapterRegistry, "get" | "names">, companyId: OrgId): Pick<AdapterRegistry, "get" | "names"> {
  return {
    get: ((point: string, name: string) => (point === "channel" ? threads.adapterFor(companyId, name) : registry.get(point as never, name))) as never,
    names: ((point: string) => (point === "channel" ? [...threads.channels] : registry.names(point as never))),
  };
}

/**
 * How the people-facing notices (`core/notify`: a person's chosen chat, their email) reach this company's chats. The thread a task was started from is NOT one of their places any more (ONE-PLAN 1211): it is told by the one notifier
 * from the task's view (`aws/hosted-notifier.ts`), so `thread` answers nothing and a "needs you" is never sent to it twice.
 */
export function hostedThreadNotification(input: HostedThreadNotificationInputs): Pick<AttentionDeliveryDependencies, "registry" | "companyOf" | "link" | "thread"> {
  const { threads, registry, companyId } = input;
  return {
    registry: hostedChannelView(threads, registry, companyId),
    companyOf: threads.companyOf,
    link: (session) => (session.orgId === companyId ? sessionPageUrl(input.origin(), session.sessionId) : undefined),
    thread: async () => undefined,
  };
}

export interface HostedThreadHandlerInputs {
  threads: ChatThreads;
  registry: AdapterRegistry;
  companyId: OrgId;
  deps: TaskFlowDeps;
  now: () => number;
  origin: () => string | undefined;
  /** Whether the person who started the task is still this company's member. */
  isMember: ChannelMemberRule;
  log: (event: string, fields: Record<string, unknown>) => void;
}

/** What the plan's Slack Canvas and the thread's closeout are made with: the company's store and blobs, its artifact reader, and its chat's own Canvas maker. */
export function hostedThreadDocuments(input: Pick<HostedThreadHandlerInputs, "threads" | "registry" | "companyId" | "deps" | "now">): ThreadDocumentDeps {
  const { threads, registry, companyId, deps } = input;
  return { store: registry.require("storage"), blobs: registry.require("object-storage"), readArtifact: workflowDocumentTextReader(deps, createCompanyArtifactReader({ store: registry.require("storage"), blobs: registry.require("object-storage"), companyId })), companyId, now: input.now, ...(threads.documentFailure === undefined ? {} : { documentFailure: threads.documentFailure.bind(threads) }), ...(threads.createPlanCanvas === undefined ? {} : { createPlanCanvas: threads.createPlanCanvas.bind(threads) }) };
}

/**
 * What a hosted company's chat thread is told besides its task's status (the one notifier's, `aws/hosted-notifier.ts`): the setup pause with its link, and at the end of the task the cleanup of the Slack Canvases it made
 * (`core/channel/thread-notices.ts`), through this company's own chat adapter only. A cleanup still pending keeps the milestone due, so it is tried again.
 */
export function hostedThreadHandler(input: HostedThreadHandlerInputs): CodeMilestoneHandler {
  const { threads, registry, companyId } = input;
  const documents = hostedThreadDocuments(input);
  const commandFor = (thread: TaskThread) => {
    const adapter = threads.adapterFor(companyId, thread.conversation.channel);
    if (adapter === undefined) throw new Error("thread adapter is unavailable");
    return { adapter, channel: thread.conversation.channel, orgId: companyId, companyOf: threads.companyOf, now: input.now };
  };
  return channelThreadHandler({
    store: registry.require("storage"), registry: { get: ((point: string, name: string) => (point === "channel" ? threads.adapterFor(companyId, name) : undefined)) as never },
    now: input.now, companyOf: threads.companyOf, isMember: input.isMember,
    setupUrl: (project) => projectPageUrl(input.origin(), project),
    closeout: async (taskId, thread) => {
      const task = await documents.store.get(taskKey(taskId));
      const workflow = task?.["workflow"] as WorkflowSnapshot | undefined;
      if ((workflow?.canvasLineage?.length ?? 0) === 0) return;
      // A pending deletion must keep the milestone due.
      const cleanup = await threadCanvasCloseout(documents, commandFor(thread), thread.conversation.tenant, taskId);
      if (cleanup.status !== "COMPLETE") throw new PendingMilestoneDelivery("Canvas closeout remains pending");
    },
    log: input.log,
  });
}

/** What a hosted company's chat thread is told once Rovara has read a message sent there (`messageSeenThreadNotice`): the company's own chat adapter only, the same thread, member and paused-channel checks. */
export function hostedSeenNotice(input: Pick<HostedThreadHandlerInputs, "threads" | "registry" | "companyId" | "now" | "isMember" | "log">): ReturnType<typeof messageSeenThreadNotice> {
  const { threads, registry, companyId } = input;
  return messageSeenThreadNotice({
    store: registry.require("storage"), registry: { get: ((point: string, name: string) => (point === "channel" ? threads.adapterFor(companyId, name) : undefined)) as never },
    now: input.now, companyOf: threads.companyOf, isMember: input.isMember, log: input.log,
    ...(threads.react === undefined ? {} : { react: (orgId, message) => threads.react!(orgId, message) }),
  });
}
