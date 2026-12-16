// ONE-PLAN 1210 (PLAN.md 5.6, FABLE-E2E-REVIEW 3.12): the one notifier, wired for one hosted company. `createNotifier` decides and words what each place that follows a task is owed (`core/notifier`); this file gives it the real ports:
//   viewOf    the task's view as its OWNER reads it (the person-facing reader: the owner's own standing, their offers, never another reader's), from the same `taskStanding` the task page and the `view` route use, with no money (a channel is
//             read by everyone in it, so the task page holds the figures)
//   bindings  the chat thread and the Linear agent session the work was started from (`core/notifier/follow.ts`)
//   seen      what each place was last told, in the State table's task partition (`core/notifier/seen-store.ts`), so a redeploy repeats nothing
//   sinks     the company's chat adapter, its Linear agent-activity client and the web sink (a person's inbox row, chat and email: `core/notifier/web-sink.ts`)
//   people    the people who follow the task on the web (the owner and co-owners, the followers, the admins of a plan that waits on one) and the notes kept on the task for them (the reminder to the admins, an admin's stop)
// It is on for every company: there is no switch and no per-environment setting.
import { OVERRIDE_WORDS, approvedAnywayLine, mergeAskOf, holdReleasedLine, isLoginBypassHold, type AgentSessionRecord, type DocumentStore, type OrgId, type RealtimePublisher } from "@agentx/contracts";
import { createNotifier, documentSeenStore, followersOf, chatSink, linearActivitySink, linearCommentSink, ticketFactsReader, webPeopleOf, webSink, type PeopleOf, type NotifyResult, type WebNote } from "../core/notifier/index.js";
import type { CompanyAdmin } from "../core/task-actions/types.js";
import type { TicketUpdatesDependencies } from "../core/ticket-updates/origin.js";
import type { ChannelMemberRule } from "../core/channel/company.js";
import { proofSummaryOfTask } from "../core/build-step/requirement-proof.js";
import { readTask } from "../core/task-flow/reads.js";
import { mergeAskForPerson, mergeNoticeHeld, notReadyAsk, readTaskStandings } from "../core/merge/merge-standing.js";
import { overridesOf } from "../core/task-flow/overrides.js";
import { planApproveBlocked } from "../core/task-actions/effects/plan.js";
import { assembleTaskView, mergeHostHoldOf, type TaskStanding } from "../core/task-view/index.js";
import type { QuestionLine } from "../core/notifier/render.js";
import { projectPageUrl, sessionPageUrl } from "../core/decisions/open-path.js";
import { taskKey } from "../core/task-flow/keys.js";
import { waitingForAnswers } from "../core/sessions/steer.js";
import { threadDocumentLink, type ThreadDocumentDeps } from "../core-host/thread-documents.js";
import type { PlanCardView, TaskView, WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import type { LinearAgentActivityPort } from "../plugins/tracker/linear/api.js";
import type { ChatThreads } from "../core-host/chat-threads.js";
import { agentActivityIdOf } from "./linear-app-intake.js";

export interface HostedNotifierInputs {
  companyId: OrgId;
  /** The company's own store (the same one the thread notices and the ticket updates use). */
  store: DocumentStore;
  /** Reads the task record (the flow's own deps). */
  flow: Pick<TaskFlowDeps, "store"> & Partial<TaskFlowDeps>;
  /** The company's chats, when it has any. */
  threads?: Pick<ChatThreads, "adapterFor" | "companyOf"> | undefined;
  isMember?: ChannelMemberRule | undefined;
  /**
   * The ticket write-back (the Linear sink's comment mode), where the company has a tracker connection: which tracker a ticket is written with, whether the task is shared (a task only its owner can see is not written above `status_only`
   * to a tracker that cannot make an internal comment), the plan summary the task log keeps, and the setup page's address. Absent: no ticket is written to.
   */
  tickets?: Pick<TicketUpdatesDependencies, "trackerFor" | "taskShared" | "planSummaryOf" | "setupUrl"> | undefined;
  /** What the plan's Slack Canvas is made with (the company's artifact reader, its Canvas maker). Absent: a plan message has no document line. */
  documents?: ThreadDocumentDeps | undefined;
  /** The web followers' seams (a person's inbox, chat and email): the task's co-owners and commenters, the company's live admins (for a plan at the spending rule), `canNotify`, the realtime hint and the owner's sign-in index. */
  web?: { peopleOf?: PeopleOf | undefined; admins?: (() => Promise<readonly CompanyAdmin[]>) | undefined; /** The ids of the people who hold the project's administrator grant now: told when a plan of the project waits (they may decide it). */ approvers?: ((project: string) => Promise<readonly string[]>) | undefined; canNotify: () => boolean; realtime?: (() => Pick<RealtimePublisher, "publish"> | undefined) | undefined; remember?: ((session: AgentSessionRecord) => Promise<void>) | undefined } | undefined;
  /** The web app's address, for the task's page link. */
  origin: () => string | undefined;
  /** The company's Linear agent-activity client, when it has a Linear connection. */
  linearActivity?: LinearAgentActivityPort | undefined;
  /** Where the task stands for its owner now (the core's own `taskStanding`). Undefined: the deployment does not serve the owner's moves; the notifier then says nothing. */
  ownerStanding(caller: { developerId: string; name: string }, taskId: string): Promise<OwnerStanding | undefined>;
  now: () => number;
  log: (event: string, fields: Record<string, unknown>) => void;
}

/** Where a task stands for its owner, with the plan card while the plan waits (the card tells a chat message whether Approve is a button). */
export type OwnerStanding = TaskStanding & { card?: PlanCardView | undefined };

/** The questions Rovara asked while the task waits for the answers, as a chat message says them (text, lettered options, the one it recommends). Nothing when the task is not waiting for answers. */
function questionsOf(view: TaskView, workflow: WorkflowSnapshot): { questions?: QuestionLine[] } {
  const asked = workflow.intent?.assessment;
  if (view.wait?.code !== "QUESTION" || !waitingForAnswers(workflow) || asked?.kind !== "questions") return {};
  return { questions: asked.questions.map((question) => ({ text: question.text, options: question.options, recommended: question.recommended })) };
}

/** What a chat message is given besides the view: the questions asked and the plan's document link; nothing when there is neither. */
function chatContextOf(asked: { questions?: QuestionLine[] }, documentUrl: string | undefined): { questions?: QuestionLine[]; documentUrl?: string } | undefined {
  const context = { ...asked, ...(documentUrl === undefined ? {} : { documentUrl }) };
  return Object.keys(context).length === 0 ? undefined : context;
}

/** The one notifier for one company. `notify` never throws and says nothing for a task it cannot read. */
export function hostedNotifier(inputs: HostedNotifierInputs): { notify(taskId: string): Promise<NotifyResult> } {
  const { companyId, store, flow, threads } = inputs;
  const pageOf = (task: { sessionId?: string | undefined; project?: string | undefined }): string | undefined => (task.sessionId === undefined ? projectPageUrl(inputs.origin(), task.project) : sessionPageUrl(inputs.origin(), task.sessionId));
  /** The merge ask of a task that waits to be merged, read from its stored merge standing; the proof's own words without Ready while none is stored for every open pull request. */
  const storedMergeAskOf = async (record: Parameters<typeof mergeHostHoldOf>[2], proof: Parameters<typeof mergeAskOf>[0]): Promise<ReturnType<typeof mergeAskOf> | undefined> => {
    try {
      const host = await mergeHostHoldOf(store, companyId, record);
      return mergeAskForPerson(await readTaskStandings(store, companyId, record.taskId), mergeAskOf(proof, host ?? {}), host?.pullRequestUrl);
    } catch {
      // A read that fails is never Ready: the proof's words, without the one-press Merge.
      return notReadyAsk(mergeAskOf(proof));
    }
  };
  const ticketDeps: TicketUpdatesDependencies = {
    store, now: inputs.now, scope: { orgId: companyId }, log: inputs.log, pageOf, taskUrl: undefined,
    trackerFor: inputs.tickets?.trackerFor ?? (() => undefined), ...(inputs.tickets?.taskShared === undefined ? {} : { taskShared: inputs.tickets.taskShared }),
    ...(inputs.tickets?.planSummaryOf === undefined ? {} : { planSummaryOf: inputs.tickets.planSummaryOf }), ...(inputs.tickets?.setupUrl === undefined ? {} : { setupUrl: inputs.tickets.setupUrl }),
  };
  const ticketFactsOf = ticketFactsReader({ store, companyId, now: inputs.now, ...(inputs.tickets?.planSummaryOf === undefined ? {} : { planSummaryOf: inputs.tickets.planSummaryOf }), ...(inputs.tickets?.setupUrl === undefined ? {} : { setupUrl: inputs.tickets.setupUrl }) });
  return createNotifier({
    async viewOf(taskId) {
      const record = await readTask(flow, taskId);
      if (record === undefined || record.companyId !== companyId) return undefined;
      const served = await inputs.ownerStanding({ developerId: record.developerId, name: record.developerName }, taskId);
      if (served === undefined) return undefined;
      // The proof record of the task's current code, read the way the task page reads it (`proofSummaryOfTask`, only for a task with a candidate), so Slack and Linear say the one proof the page says.
      const proof = record.workflow?.candidate === undefined ? undefined : await proofSummaryOfTask(flow as TaskFlowDeps, record, record.workflow).catch(() => undefined);
      // Batch A L1: what the merge asks is READ from the stored merge standing (the one the card and the "Rovara" Check show), never worked out here. Before the sweep stored one, the proof's own words, never Ready.
      const mergeAsk = served.view.wait?.code === "READY_TO_MERGE" ? await storedMergeAskOf(record, proof) : undefined;
      return assembleTaskView(record, served.view, { prChecks: served.prChecks, ...(proof === undefined ? {} : { proof }), ...(mergeAsk === undefined ? {} : { mergeAsk }), ...(served.card === undefined ? {} : { card: served.card }) });
    },
    // Batch A L1: a notice about a pull request that waits to be merged is said from the stored merge standing only once GitHub was confirmed to show it (no timer: beta 2026-12-15 Slack said "Ready" before the Check, and a
    // 10-minute hold let a neutral Check written after readiness through). Owed until then; the sweep tells the notifier when the standing or its Check changes.
    holdReady: (taskId, view) => mergeNoticeHeld(store, companyId, taskId, view, { nowMs: inputs.now(), log: inputs.log }),
    // The two moves a chat cannot take because they need a reason typed on the page: "Approve anyway" while the plan check's problems lock Approve, and "Release the hold" on a login-bypass hold. The thread is told where they are.
    async pageWords(taskId, view) {
      const record = await readTask(flow, taskId);
      if (record === undefined || record.companyId !== companyId || record.closedAt !== undefined) return undefined;
      if (view.wait?.code === "PLAN_APPROVAL" && planApproveBlocked(record)) return OVERRIDE_WORDS.onPage;
      const workflow = record.workflow;
      return workflow?.stage === "VERIFY" && workflow.state === "BLOCKED" && isLoginBypassHold(workflow.blockReason) ? OVERRIDE_WORDS.holdOnPage : undefined;
    },
    // The overrides recorded for the task ("Approved anyway by <name>: <reason>", "Hold released by <name>: <reason>"): the thread says each once, as its own message.
    async overrides(taskId) {
      return (await overridesOf(store, taskId)).filter((row) => row.kind === "plan_check" || row.kind === "login_bypass").map((row) => ({ id: `${row.kind}-${row.requestId}`, line: row.kind === "plan_check" ? approvedAnywayLine(row.name, row.reason) : holdReleasedLine(row.name, row.reason) }));
    },
    // The notes kept on the task for a person: the asker's reminder to the admins (`task.remind-admins`) and an admin's stop of the owner's task, each told once.
    async notes(taskId) {
      const record = await readTask(flow, taskId);
      const safe = (id: string): string => id.replace(/[^A-Za-z0-9._:-]/gu, "_");
      const notes: WebNote[] = [];
      if (record?.adminRemindedRequestId !== undefined && record.adminRemindedBy !== undefined) notes.push({ id: `remind-${safe(record.adminRemindedRequestId)}`, role: "admin", kind: "plan_admin_reminder", by: record.adminRemindedBy, at: record.adminRemindedAt });
      if (record?.personStop?.byAdmin !== undefined) notes.push({ id: `stop-${safe(record.personStop.at)}`, role: "owner", kind: "stopped_by_admin", by: record.personStop.byAdmin, at: record.personStop.at });
      return notes;
    },
    bindings: followersOf({
      people: webPeopleOf({ store, orgId: companyId, peopleOf: inputs.web?.peopleOf, admins: inputs.web?.admins, approvers: inputs.web?.approvers }),
      ...(inputs.tickets === undefined ? {} : { tickets: ticketDeps }),
      store, orgId: companyId, ...(threads === undefined ? { adapterFor: () => undefined } : { adapterFor: (channel: string) => threads.adapterFor(companyId, channel), companyOf: threads.companyOf }),
      isMember: inputs.isMember, pageOf, log: inputs.log,
    }),
    // What a message needs that only this host reads: the plan's document link for a chat (the Canvas made for it, once, or its page, as the retired thread notice said it under the plan), and a ticket's facts.
    async enrich(view, binding) {
      if (binding.kind === "ticket") {
        const ticket = await ticketFactsOf(view, binding);
        return ticket === undefined ? undefined : { ticket };
      }
      if (binding.kind !== "slack") return undefined;
      const task = await store.get(taskKey(view.id));
      const workflow = task?.["workflow"] as WorkflowSnapshot | undefined;
      if (task === undefined || task["companyId"] !== companyId || workflow === undefined) return undefined;
      // The questions Rovara asked, said in the thread while the task waits for the answers (the numbered-answer reply is unusable when the thread never shows them). Read from the task's record, never from the view.
      const asked = questionsOf(view, workflow);
      const sessionId = typeof task["sessionId"] === "string" ? task["sessionId"] : undefined;
      const found = inputs.documents === undefined ? undefined : await threadDocumentLink(inputs.documents, { taskId: view.id, title: typeof task["title"] === "string" ? task["title"] : "Plan" }, workflow, binding.conversation.space, binding.conversation.tenant, sessionId === undefined ? undefined : sessionPageUrl(inputs.origin(), sessionId));
      return chatContextOf(asked, found?.url);
    },
    seen: documentSeenStore(store, inputs.now),
    sinks: {
      ...(threads === undefined ? {} : { slack: chatSink((channel) => threads.adapterFor(companyId, channel), inputs.now) }),
      ...(inputs.linearActivity === undefined ? {} : { linear: linearActivitySink(inputs.linearActivity, (sessionId, eventId) => agentActivityIdOf(sessionId, "notifier", eventId)) }),
      ...(inputs.tickets === undefined ? {} : { ticket: linearCommentSink(ticketDeps) }),
      ...(inputs.web === undefined ? {} : { web: webSink({ store, orgId: companyId, now: inputs.now, canNotify: inputs.web.canNotify, realtime: inputs.web.realtime, remember: inputs.web.remember, log: (entry) => inputs.log("notifier.web_notice", entry) }) }),
    },
    now: inputs.now,
    log: inputs.log,
  });
}
