// What a task tells the chat thread it was started from, besides what needs a person (`core/notify`, which is unchanged): the PLAN CARD, and three MILESTONES. A milestone handler on the milestone hook (`core/milestones`), so each
// one is written once, in the transaction of the change that caused it, and told again after a failure by the hook's own retries.
//
//   plan ready      the plan waits for review. When the host has a decision gate, this is the plan's approval card (`cards.ts`): it shows the plan's risk, and for a low or medium risk plan it has Approve and Request changes buttons that go
//                   through the same decision gate as the web app (the owner's link, the risk rules, the stale-revision refusal and the repeat answer are the gate's and the sink's). A high risk plan, or one whose approvers do
//                   not take a decision made in this chat, has no button: the card links to the task page, where the signed-in owner decides (owner decision of 2026-11-12; DEC 254zzz73: no step-up). With no gate, a plain line with the link.
//   pull request    the pull request was marked ready for review: one line with its link.
//   done            the task merged or was closed: one line.
//   setup paused    (L4-U5) the task paused before Build because the project's setup stopped working: one message, in the page's own fixed words and where to go, once per re-check (so a task paused twice by the same break says it once). It is a
//                   "someone must act" notice, so it is not one of the milestone lines the host's `milestones` switch turns off. No buttons and no cost: what a fix costs is said where it is pressed, on the web.
//                   The pull request line also carries the setup's evidence line when the check could not be made or finished (a pass never posts here).
//
// Needs-you notices are not these: they are `deliverAttention`'s and stay as they are. There is no step-by-step narration: nothing else is told here.
//
// Every message goes to the task's own thread only (the row `recordTaskThread` wrote when the work started there), and only when that thread's tenant is the task's company's and the host serves the person who started it
// (owner decision 131: `companyOf` and `isMember`; a failing answer sends nothing). Each is sent once: a claim row per session and moment (per plan revision, per set of pull requests) is taken before the send, so a milestone
// told again sends nothing, and the event id is made from the claim, so an adapter drops a resend that raced. The host's `milestones` option turns the three lines off (default on); the plan card is the approval, not a milestone, and
// stays on while the host gives a gate. Nothing here is a reason for the work to fail: a handler that throws is told again, up to the hook's limit.
import { createHash, randomUUID } from "node:crypto";
import { applicationNoticeText } from "../e2e/application-notices.js";
import {
  ADMIN_NAMES_MAX, ADMIN_WAIT_WORDS, adminWaitNamesLine, EVAL_CI_LINE_PATTERN, INDEX_EXPIRY_ATTRIBUTE, PLAN_CARD_WORDS, SESSION_RETENTION_DAYS, change, orgScoped, planCardApproveLabel, planCardPlainText, when,
  type AgentSessionRecord, type ChannelAdapter, type ChannelEvent, type ConversationRef, type CodeMilestone, type CodeMilestoneKind, type DocumentKey, type DocumentStore, type OrgId, type PlanOneScreen, type RegistryView, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { CodeMilestoneHandler } from "../milestones/milestones.js";
import type { DecisionGate } from "../decisions/approval-gate.js";
import { CHAT_METHOD_PREFIX } from "../decisions/strong-methods.js";
import { WORKFLOW_DOCUMENT_KIND, currentDocumentType, waitingDocumentDigest } from "../decisions/workflow-subject.js";
import { taskKey } from "../task-flow/keys.js";
import { waitsOnAdminRule } from "../decisions/waiting-index.js";
import { statusOfTask } from "../task-view/status.js";
import type { AttentionKind } from "../notify/attention.js";
import { readPlanFeature } from "../report/plan-feature.js";
import { taskSessionId } from "../sessions/create.js";
import { inertTicketTitle } from "../ticket-updates/handler.js";
import { queueStoppedSharedWords } from "../ticket-updates/moments.js";
import { setupBrokenTaskWords, setupEvidenceOf, setupBrokenWarningMessage, setupTrustLineOf } from "../setup-agent/recheck-rows.js";
import { postApprovalCard } from "./cards.js";
import type { OfferCapabilities } from "../task-actions/offers.js";
import { registryPlanCard, sendRegistryNextMessage, takesTaskActions } from "./thread-task-actions.js";
import type { TaskRecord } from "../task-flow/records.js";
import { personIsServed, tenantIsCompanys, type ChannelCompanyOf, type ChannelMemberRule } from "./company.js";
import { readTaskThread, type TaskThread } from "./threads.js";
import { channelLinkState } from "./bindings.js";
import { sendChatEvent, sendChatEventAnswered, sendSlackEdit } from "../notifier/sender.js";
import { approveOnPageWords } from "../notifier/plan-note-words.js";

type Log = (event: string, fields: Record<string, unknown>) => void;

/** The handler's name on the milestone hook. */
export const CHANNEL_THREAD_HANDLER = "channel_thread";

type Moment = "plan_ready" | "pr_opened" | "done" | "setup_paused";
const MOMENT_OF: Partial<Record<CodeMilestoneKind, Moment>> = { plan_ready: "plan_ready", pr_ready: "pr_opened", merged: "done", closed: "done", setup_paused: "setup_paused" };

/** How long a claim on a notice holds, and how often a send in progress renews it: a send that takes longer than the lease (a slow chat tool) keeps its claim, so a second one cannot take over and post a second card. */
const CLAIM_LEASE_MS = 60_000;
const CLAIM_RENEW_MS = CLAIM_LEASE_MS / 3;
const PULL_REQUESTS_MAX = 3;

/** What a plan card says when the plan leaves parts of the request out. With the registry's buttons Approve opens a box that lists them and asks for the person's OK; with only the older buttons there is no Approve, the task page takes the acceptance. */
const LEAVES_OUT_WORDS = "This plan leaves out part of the request. Open the task in the Rovara web app to accept that and approve.";
const LEAVES_OUT_BOX_WORDS = "This plan leaves out part of the request. Approve shows what is left out and asks you to accept that.";

/**
 * The first words of the plan card message: the card's own plain text, or (a task with no card) the older line. UX lane I (owner 2026-12-11): a channel is read by everyone in it, so the dollar figures are left out here, as they
 * are on a ticket and in the pull request; the risk word stays, and the cost is on the task page and in the approver's own private form.
 */
const planCardHeadline = (card: PlanOneScreen | undefined, older: string): string => (card === undefined ? older : planCardPlainText(card, { cost: false }));
/** The document's own summary lines go under the older line only: the card already says them. */
const cardDetail = (card: PlanOneScreen | undefined, summary: readonly string[] | undefined): string | undefined => (card === undefined ? summary?.join("\n") : undefined);

/** Whether the plan waiting leaves parts of the request out; a plan that cannot be read counts as yes (no button for what nobody could check). */
const planLeavesOut = async (deps: Pick<ThreadNoticeDeps, "leavesOut">, taskId: string, workflow: WorkflowSnapshot): Promise<boolean> =>
  deps.leavesOut === undefined ? false : deps.leavesOut(taskId, workflow).catch(() => true);
const leavesOutWords = (leavesOut: boolean, box: boolean): string => (leavesOut ? ` ${box ? LEAVES_OUT_BOX_WORDS : LEAVES_OUT_WORDS}` : "");
/** Whether the approvers take a decision made in this chat on the plan: never a high risk plan. (A plan that leaves parts out is taken only by the registry's Approve, which asks for the person's OK; see the card below.) */
const chatTakesPlan = (input: { risk: string; methods: readonly string[]; channel: string }): boolean =>
  input.risk !== "high" && input.methods.includes(`${CHAT_METHOD_PREFIX}${input.channel}`);

/**
 * Which buttons the plan card gets. `chatTakes`: the card offers Approve (never for a high risk plan, and only where the approvers take a chat decision). A plan that leaves parts out is offered Approve only by the registry's buttons
 * (`box`: Approve opens a box that lists them and asks for the person's tick); the older buttons cannot ask for it, so for them such a plan stays a pointer to the task page.
 */
function planCardButtons(input: { risk: string; leavesOut: boolean; methods: readonly string[]; channel: string; capabilities: Parameters<typeof takesTaskActions>[0]; served: ThreadNoticeDeps["taskActions"] }): { chatTakes: boolean; box: boolean } {
  const methodsTake = chatTakesPlan(input);
  const box = methodsTake && input.leavesOut && takesTaskActions(input.capabilities, input.served);
  return { box, chatTakes: box || (methodsTake && !input.leavesOut) };
}

export interface ThreadNoticeDeps {
  /** Safe snapshot blocks, loaded only after live thread recipient checks. */
  e2e?: (taskId: string, taskPageUrl?: string) => Promise<unknown[] | undefined>;
  store: DocumentStore;
  /** The chat adapters (`registry.get("channel", name)`). */
  registry: Pick<RegistryView, "get">;
  now: () => number;
  /** Owner decision 131: which company a chat tenant belongs to. A thread in another company's tenant (or nobody's) is never sent to. Absent: one company, whose every tenant is. */
  companyOf?: ChannelCompanyOf | undefined;
  /** Owner decision 131: whether the host serves the person who started the task now. False or a failure sends nothing. Absent: every person is served. */
  isMember?: ChannelMemberRule | undefined;
  /** The three milestone lines, on or off (read at each use). Default on. */
  milestones?: boolean | (() => boolean) | undefined;
  /** The task's page, when the host has an https address for it (a hosted install). Absent: the words tell where to open it. HW5: it is given the task's recorded session id and project too (the page is the session's, or the project's when the task has no session), when the handler knows them. */
  taskUrl?: ((taskId: string, task?: { sessionId?: string; project?: string }) => string | undefined) | undefined;
  /** What tells a person where to open a task when the host has no address to link (fixed words, set by the install). */
  footer?: string | undefined;
  /** L4-U5: the project's setup page, when the host has an https address for it (a hosted install). Absent: the words tell the person to open it in Rovara. */
  setupUrl?: ((project: string) => string | undefined) | undefined;
  /** The decision gate, for the plan card: its risk, revision and digest come from the same load a decision is made on. Absent: no card, and a plain line says the plan is ready. */
  plan?: { gate: Pick<DecisionGate, "requirement"> } | undefined;
  /** Whether the plan waiting leaves parts of the request out (its "Not in this plan" list is not empty). Such a plan is accepted on the task page, so its card has no Approve button. A read that fails counts as yes. Absent: no plan leaves anything out. */
  leavesOut?: ((taskId: string, workflow: WorkflowSnapshot) => Promise<boolean>) | undefined;
  /** The plan card of the document the task waits on (`core/task-view/plan-card.ts`), read for a chat reader: no file names. Present: the chat card is exactly this card's plain text (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 3.5) and the old "The plan is ready. Risk: ..." wording is not used. Absent, or a task with no card: the older line. */
  planCard?: ((taskId: string, workflow: WorkflowSnapshot) => Promise<PlanOneScreen | undefined>) | undefined;
  /** Hosted document details, prepared inside the card's durable send claim. */
  document?: ((taskId: string, workflow: WorkflowSnapshot, thread: TaskThread) => Promise<{ url?: string; summary?: string[] }>) | undefined;
  closeout?: ((taskId: string, thread: TaskThread) => Promise<string | undefined>) | undefined;
  /**
   * UX lane I: the task's proof in one line (the proof level and how it was proven, from the proof record: contracts `proofLine`), for the pull request line. Present: the line says THIS and never the pull request heading's
   * "Rovara's checks passed" (the task page says Not proven beside it); a record that cannot be read leaves the proof out. Absent (a laptop): the milestone's own heading, as before.
   */
  proofOf?: ((orgId: OrgId, taskId: string) => Promise<string | undefined>) | undefined;
  /**
   * S1: what the host can serve of the task action registry. Where it is given AND the thread's adapter declares `taskActions` (the host wired the press), the plan card and the pull request line carry the registry's buttons (judged again
   * at each press, for whoever presses); otherwise the cards are exactly what they were.
   */
  taskActions?: OfferCapabilities | undefined;
  /** The company's live owners and admins (display names), for the plan card of a plan that waits on one (over the spending limit). A read that fails, or none given: the card says an admin is needed and names nobody. */
  companyAdmins?: (() => Promise<readonly { name: string }[]>) | undefined;
  log?: Log | undefined;
}

/** The two lines a plan card carries while the plan waits on a company admin, each after a line break: the words, and who the admins are (at most five, then "and N more"). No dollar figure. Empty for a plan that does not wait on one. */
async function adminWaitLines(deps: Pick<ThreadNoticeDeps, "companyAdmins">, task: object): Promise<string> {
  if (!waitsOnAdminRule(task)) return "";
  const names = await Promise.resolve(deps.companyAdmins?.()).then((admins) => (admins ?? []).map((admin) => oneSafeName(admin.name)).filter((name) => name !== "")).catch((): string[] => []);
  const line = adminWaitNamesLine(names.slice(0, ADMIN_NAMES_MAX), Math.max(0, names.length - ADMIN_NAMES_MAX));
  return `\n${line === "" ? ADMIN_WAIT_WORDS : `${ADMIN_WAIT_WORDS}\n${line}`}`;
}
const oneSafeName = (name: string): string => name.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 80);

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const eventIdOf = (orgId: OrgId, sessionId: string, key: string): string => `evt_${createHash("sha256").update(JSON.stringify(["thread-notice", orgId, sessionId, key]), "utf8").digest("base64url").slice(0, 32)}`;

/** A pull request's address when it is a plain https address (no sign-in data), else nothing. */
function plainHttpsLink(link: string): string | undefined {
  try {
    const url = new URL(link);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

const claimKey = (orgId: OrgId, sessionId: string, key: string): DocumentKey => ({ pk: orgScoped(orgId, `CHANNEL_NOTICE#${sessionId}`), sk: key });

async function claim(store: Pick<DocumentStore, "put" | "get">, orgId: OrgId, sessionId: string, key: string, nowMs: number): Promise<"claimed" | "done" | "busy"> {
  const written = await store.put({
    item: { ...claimKey(orgId, sessionId, key), entityType: "CHANNEL_NOTICE", state: "sending", leaseUntil: nowMs + CLAIM_LEASE_MS, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + SESSION_RETENTION_DAYS * 86_400 },
    condition: when.or(when.absent(), when.and(when.eq("state", "sending"), when.lt("leaseUntil", nowMs))),
  });
  if (written.applied) return "claimed";
  return (await store.get(claimKey(orgId, sessionId, key)))?.["state"] === "sending" ? "busy" : "done";
}

/** "plan for "x" is ready for review", "requirements for "x" are ready for review", "design for ...": the document the task waits on, by the Full task's review phase. */
function documentReadyWords(workflow: WorkflowSnapshot, title: string): string {
  const document = currentDocumentType(workflow);
  return `${document} for "${title}" ${document === "requirements" ? "are" : "is"} ready for review`;
}

const latestPlanCardKey = (orgId: OrgId, sessionId: string): DocumentKey => claimKey(orgId, sessionId, "plan_card_latest");
/** What a plan card that has been replaced says in place of its words (no buttons). */
export const PLAN_REPLACED_WORDS = "Replaced by a newer plan.";

/** Keeps where the newest plan card of this session is (its message), so a newer plan can edit it in place. Best effort: a card nobody remembers is simply not replaced. Answers the card it was given. */
async function rememberPlanCard<T extends { messageId?: string }>(deps: Pick<ThreadNoticeDeps, "store" | "now">, scope: { orgId: OrgId; sessionId: string }, card: { key: string; docType: string; revision: number }, posted: T): Promise<T> {
  if (posted.messageId === undefined) return posted;
  await deps.store.put({ item: { ...latestPlanCardKey(scope.orgId, scope.sessionId), entityType: "CHANNEL_NOTICE", state: "done", cardKey: card.key, messageId: posted.messageId, docType: card.docType, revision: card.revision, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(deps.now() / 1000) + SESSION_RETENTION_DAYS * 86_400 } }).catch(() => undefined);
  return posted;
}

/**
 * The line under the plan card's words. Where the chat decides the plan: details, or where to ask for changes. Where it cannot (a high risk plan, a sign-in only one) and the chat takes the registry's presses: "Approve on the Rovara page:
 * <link>" (UX lane I: one card, one set of words). Elsewhere: the host's footer, when there is no link.
 */
function planCardExtra(input: { chatTakes: boolean; asks: boolean; taskUrl: string | undefined; footer: string | undefined; registry: boolean }): string | undefined {
  const { chatTakes, asks, taskUrl, footer } = input;
  if (chatTakes) return asks ? (taskUrl === undefined ? undefined : `Details: ${taskUrl}`) : `To ask for changes, open the task page.${taskUrl !== undefined ? ` ${taskUrl}` : footer !== undefined ? `\n${footer}` : ""}`;
  if (input.registry) return `${approveOnPageWords(taskUrl)}${taskUrl === undefined && footer !== undefined ? `\n${footer}` : ""}`;
  return taskUrl === undefined ? footer : undefined;
}

/** The proof words for the pull request line: the proof record's own (level, then how), where the host reads it; the milestone's heading only where there is no reader (a laptop); nothing when the record cannot be read. */
async function proofWordsOf(deps: Pick<ThreadNoticeDeps, "proofOf">, orgId: OrgId, taskId: string, milestone: CodeMilestone): Promise<string | undefined> {
  return deps.proofOf === undefined ? milestone.verdict : deps.proofOf(orgId, taskId).catch(() => undefined);
}

/**
 * A revised plan (the same document, a newer revision) edits the older plan card in place, through the one sender (`sendSlackEdit`) with the message's own stored id: "Replaced by a newer plan.", no buttons. The next stage's card
 * (the design after the requirements, say) is another document and leaves the older one as it was. A card that cannot be edited is logged, never a reason to hold the new card back.
 */
async function supersedePlanCard(deps: Pick<ThreadNoticeDeps, "store" | "now"> & { log: Log }, adapter: Pick<ChannelAdapter, "command">, scope: { orgId: OrgId; sessionId: string; conversation: ConversationRef }, next: { key: string; docType: string; revision: number }): Promise<void> {
  if (adapter.command === undefined) return;
  const older = await deps.store.get(latestPlanCardKey(scope.orgId, scope.sessionId)).catch(() => undefined);
  if (older === undefined || older["cardKey"] === next.key || older["docType"] !== next.docType || typeof older["messageId"] !== "string" || typeof older["revision"] !== "number" || older["revision"] >= next.revision) return;
  const { conversation } = scope;
  const command = adapter.command.bind(adapter);
  const transport = {
    async update(input: { messageId: string; text: string }): Promise<void> {
      const answer = await command({
        version: 1, id: `cmd_${randomUUID().replaceAll("-", "")}`, channel: conversation.channel, createdAt: new Date(deps.now()).toISOString(), kind: "update_message", tenant: conversation.tenant, space: conversation.space,
        messageId: input.messageId, message: { text: input.text, parts: [{ type: "section", text: input.text }] },
      }) as { ok?: boolean } | undefined;
      if (answer?.ok === false) throw new Error("the card was not edited");
    },
  };
  try { await sendSlackEdit(transport, { messageId: older["messageId"], text: PLAN_REPLACED_WORDS }); } catch (error) { deps.log("channel_thread.plan_card_not_replaced", { errorName: error instanceof Error ? error.name : "unknown" }); }
}

/** The key a plan's card is claimed under: one per plan revision and content (the card handler and the reminder's check agree on it). */
const planCardKey = (revision: number, artifactDigest: string): string => `plan#${String(revision)}#${artifactDigest.slice(0, 16)}`;

/**
 * Whether the plan this task waits on now already got its approval card in the thread: the answer the needs-you reminder asks (`deliverAttention`'s `planCarded`), so the thread is not told twice. True only for a task whose plan
 * waits for review right now and whose card for exactly that revision and content was sent and can still be answered; a task waiting for anything else, or a plan revised since its card, is not carded.
 */
export function planCardPosted(deps: { store: Pick<DocumentStore, "get">; now: () => number }): (session: AgentSessionRecord) => Promise<boolean> {
  return async (session) => {
    if (session.subject.kind !== "task") return false;
    const task = await deps.store.get(taskKey(session.subject.taskId));
    const workflow = task?.["workflow"] as Partial<WorkflowSnapshot> | undefined;
    if (task === undefined || (task["orgId"] ?? task["companyId"]) !== session.orgId || task["closedAt"] !== undefined || workflow?.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING" || typeof workflow.revision !== "number") return false;
    const digest = waitingDocumentDigest(workflow as WorkflowSnapshot);
    if (digest === undefined) return false;
    const sessionId = typeof task["sessionId"] === "string" ? task["sessionId"] : session.sessionId;
    const claimed = await deps.store.get(claimKey(session.orgId, sessionId, planCardKey(workflow.revision, digest)));
    // A card nobody can answer any more (it stops being answerable after CARD_TTL_SECONDS) is no card: the reminder is then sent.
    return claimed?.["state"] === "done" && typeof claimed["cardUntil"] === "number" && claimed["cardUntil"] * 1000 > deps.now();
  };
}

/**
 * Whether the task's own record, read NOW, shows it moved past the state a queued notice tells (`deliverAttention`'s `taskMoved`): a "needs you" for a plan that was approved (or questions that were answered) while the notice waited, or a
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
    // The status model's own answer for the workflow as it is now (`statusOfTask`, the rule the summary was made by), so a notice is dropped only when the task no longer has the state the notice tells.
    const now = statusOfTask({ workflow: { stage: workflow.stage, state: workflow.state, ...(typeof workflow.outcome === "string" ? { outcome: workflow.outcome } : {}) } }, "running").state;
    return now !== (kind === "needs_you" ? "needs_you" : "ready_to_merge");
  };
}

/**
 * L4-U5 / DEC 254zzz447: whether the setup message (a task that was paused by an earlier break, or a setup warning) was already told in its thread, for the break that holds the task now: the answer the needs-you reminder asks (`deliverAttention`'s
 * `setupPausedTold`), so the thread is not told twice for one pause. True only for a task that is blocked on a broken re-check whose message was sent; anything else (or a read that fails) is "not told".
 */
export function setupPausedPosted(deps: { store: Pick<DocumentStore, "get"> }): (session: AgentSessionRecord) => Promise<boolean> {
  return async (session) => {
    if (session.subject.kind !== "task") return false;
    const task = await deps.store.get(taskKey(session.subject.taskId));
    const workflow = task?.["workflow"] as Partial<WorkflowSnapshot> | undefined;
    const project = task?.["project"];
    if (task === undefined || (task["orgId"] ?? task["companyId"]) !== session.orgId || task["closedAt"] !== undefined || workflow?.state !== "BLOCKED" || typeof project !== "string") return false;
    const evidence = await setupEvidenceOf({ store: deps.store, companyId: session.orgId }, project, session.subject.taskId);
    if (evidence?.state !== "broken" || evidence.recheckKey === undefined) return false;
    // Only a task still PAUSED by the old setup words (written before DEC 254zzz447, the match `auto-resume.ts` uses): the warning's own claim (a task that keeps running) says nothing about a later block for another reason.
    if (workflow.blockReason !== setupBrokenTaskWords(evidence.failedStep ?? "setup")) return false;
    const sessionId = typeof task["sessionId"] === "string" ? task["sessionId"] : session.sessionId;
    return (await deps.store.get(claimKey(session.orgId, sessionId, `setup_paused#${evidence.recheckKey}`)))?.["state"] === "done";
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
  /** The thread to tell, when it is this company's and its person is served; otherwise nothing is sent. */
  async function reach(orgId: OrgId, thread: TaskThread) {
    const { conversation } = thread;
    if (!(await tenantIsCompanys(deps.companyOf, orgId, conversation.channel, conversation.tenant))) { log("channel_thread.other_company", { channel: conversation.channel }); return undefined; }
    // A host with a member rule needs the account that started the work to ask it about; a row without one is not sent to.
    if (deps.isMember !== undefined && (thread.actor === undefined || !(await personIsServed(deps.isMember, orgId, thread.personId, thread.actor)))) { log("channel_thread.not_member", { channel: conversation.channel }); return undefined; }
    // A link paused because its channel became shared with another company, or removed, is told nothing (the same hold as the shared-task notifier's): the thread's work goes on, silently here. A failed read throws, and the notice is tried again.
    const link = await channelLinkState(deps.store, orgId, { channel: conversation.channel, tenant: conversation.tenant, space: conversation.space });
    if (link !== "serves") { log("channel_thread.link_held", { channel: conversation.channel, reason: link }); return undefined; }
    const adapter = deps.registry.get("channel", conversation.channel);
    return adapter === undefined ? undefined : adapter;
  }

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

// Cleanup and a request for a person still run when milestone lines are muted.
function handlesMoment(moment: Moment, cards: boolean, milestones: boolean): boolean {
  return moment === "setup_paused" || moment === "done" || (moment === "plan_ready" ? cards || milestones : milestones);
}

export function channelThreadHandler(deps: ThreadNoticeDeps): CodeMilestoneHandler {
  const log: Log = deps.log ?? (() => undefined);
  const milestonesOn = (): boolean => (typeof deps.milestones === "function" ? deps.milestones() : deps.milestones !== false);
  const open = (taskId: string, where?: { sessionId?: string; project?: string }): string => {
    const link = deps.taskUrl?.(taskId, where);
    return link !== undefined ? link : deps.footer ?? "";
  };
  const { reach, send } = threadSender({ ...deps, log });

  return {
    name: CHANNEL_THREAD_HANDLER,
    async on(milestone: CodeMilestone): Promise<void> {
      const moment = MOMENT_OF[milestone.kind];
      if (moment === undefined) return;
      const cards = deps.plan !== undefined;
      if (!handlesMoment(moment, cards, milestonesOn())) return;
      const { orgId, taskId } = milestone;
      const task = await deps.store.get(taskKey(taskId));
      const taskOrg = task?.["orgId"] ?? task?.["companyId"];
      if (task === undefined || taskOrg !== orgId) return;
      const sessionId = typeof task["sessionId"] === "string" ? task["sessionId"] : milestone.sessionId ?? taskSessionId(taskId);
      const thread = await readTaskThread(deps.store, orgId, sessionId);
      if (thread === undefined) return;
      const adapter = await reach(orgId, thread);
      if (adapter === undefined) return;
      // The task's own page: its recorded session (a task without one has none), else its project's.
      const taskWhere = { ...(typeof task["sessionId"] === "string" ? { sessionId: task["sessionId"] } : {}), ...(typeof task["project"] === "string" ? { project: task["project"] } : {}) };
      const title = inertTicketTitle(typeof task["title"] === "string" ? task["title"] : "");
      const { conversation } = thread;
      const base = (key: string) => ({ version: 1 as const, id: eventIdOf(orgId, sessionId, key), channel: conversation.channel, conversation, createdAt: new Date(deps.now()).toISOString() });
      const tell = (event: ChannelEvent): Promise<void> => sendChatEvent(adapter, event);
      const where = open(taskId, taskWhere);

      if (moment === "setup_paused") {
        // The words come from the project's own re-check rows (never from the milestone's text), and only while the task's re-check says the setup is broken. Once per session and break (the claim key).
        const project = typeof task["project"] === "string" ? task["project"] : undefined;
        if (project === undefined || task["closedAt"] !== undefined) return;
        const evidence = await setupEvidenceOf({ store: deps.store, companyId: orgId }, project, taskId);
        if (evidence?.state !== "broken" || evidence.recheckKey === undefined) return;
        const key = `setup_paused#${evidence.recheckKey}`;
        await send(orgId, sessionId, key, () => tell({ ...base(key), type: "progress", data: { text: setupBrokenWarningMessage(evidence.failedStep ?? "setup", deps.setupUrl?.(project)) } }));
        return;
      }

      if (moment === "plan_ready") {
        const workflow = task["workflow"] as Partial<WorkflowSnapshot> | undefined;
        if (task["closedAt"] !== undefined || workflow?.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return;
        // A Full task is asked about its requirements, then its design, then its plan: the card names the one being decided (a Quick task's is always the plan).
        const ready = documentReadyWords(workflow as WorkflowSnapshot, title);
        if (deps.plan === undefined) {
          const key = `plan_ready#${String(workflow.revision)}`;
          await send(orgId, sessionId, key, () => tell({ ...base(key), type: "progress", data: { text: `The ${ready}.${where === "" ? "" : ` ${where}`}` } }));
          return;
        }
        // The plan as a decision is made on it: its revision, digest and risk come from the gate's own load of the subject. A plan that no longer waits has no card.
        const found = await deps.plan.gate.requirement(orgId, WORKFLOW_DOCUMENT_KIND, taskId);
        if (found === undefined) return;
        const risk = found.risk === "low" || found.risk === "medium" ? found.risk : "high";
        const key = planCardKey(found.revision, found.artifactDigest);
        // Buttons only where the approvers take a decision made in this chat (and never for a high risk plan); otherwise the card is a pointer to the task page.
        const leavesOut = await planLeavesOut(deps, taskId, workflow as WorkflowSnapshot);
        const { chatTakes, box } = planCardButtons({ risk, leavesOut, methods: found.requirement.methods, channel: conversation.channel, capabilities: adapter.capabilities, served: deps.taskActions });
        const taskUrl = deps.taskUrl?.(taskId, taskWhere);
        // Lead 4 PCF: the task's feature as one line (no cost, no controls here: "Change" is on the task page). A read that fails leaves the line out and never holds the card back.
        const feature = await readPlanFeature({ store: deps.store, companyId: orgId, now: deps.now }, { taskId, project: typeof task["project"] === "string" ? task["project"] : "" }, { mayFile: false, manager: false, admin: false });
        // The card's own words (one shape for the web, chat, tickets and the pull request); only a task whose card cannot be built keeps the plain line.
        const card = await Promise.resolve(deps.planCard?.(taskId, workflow as WorkflowSnapshot)).catch(() => undefined);
        const headline = planCardHeadline(card, `The ${ready}. Risk: ${risk}.`);
        // A plan above the company's spending limit for one task waits on a company admin: the card says so, names the admins and (where the host serves it) offers "Remind the admins". No dollar figure (a thread is read by more than the task's people).
        const adminWait = await adminWaitLines(deps, task);
        const words = `${headline}${adminWait}${leavesOutWords(leavesOut, box)}${feature === undefined ? "" : `\n${feature.feature === null ? feature.line : feature.line.replace(feature.feature.name, inertTicketTitle(feature.feature.name))}`}`;
        // Request changes asks "What should change?" in a form the chat opens (an adapter that declares `forms`); a chat with none sends the person to the task page for it instead, and the card offers Approve alone.
        const asks = adapter.capabilities.forms === true;
        const extra = planCardExtra({ chatTakes, asks, taskUrl, footer: deps.footer, registry: takesTaskActions(adapter.capabilities, deps.taskActions) });
        const docType = currentDocumentType(workflow as WorkflowSnapshot);
        await send(orgId, sessionId, key, async () => {
          // A revised plan: the card of the older one is edited in place first, so it is not pressable; then the new card is posted.
          await supersedePlanCard({ store: deps.store, now: deps.now, log }, adapter, { orgId, sessionId, conversation }, { key, docType, revision: found.revision });
          const document = await deps.document?.(taskId, workflow as WorkflowSnapshot, thread);
          const detail = [cardDetail(card, document?.summary), document?.url].filter(Boolean).join("\n");
          const cardWords = `${extra === undefined ? words : `${words}\n${extra}`}${detail === "" ? "" : `\n${detail}`}`;
          // S1: where the adapter takes the registry's presses, the plan card is the registry's: Approve, Request changes (and Reject where the approvers take it from the chat), judged again at each press.
          const registryCard = await registryPlanCard({
            capabilities: adapter.capabilities, served: deps.taskActions, chatTakes, requirement: found.requirement, chatMethod: `${CHAT_METHOD_PREFIX}${conversation.channel}`,
            task: task as unknown as TaskRecord, taskUrl, text: cardWords, leavesOut, nowMs: deps.now(), deliver: (data) => sendChatEventAnswered(adapter, { ...base(key), type: "message", data }),
          });
          if (registryCard !== undefined) return rememberPlanCard(deps, { orgId, sessionId }, { key, docType, revision: found.revision }, registryCard);
          const posted = await postApprovalCard({ store: deps.store, orgId, now: deps.now, companyOf: deps.companyOf }, {
            channel: conversation.channel, adapter, conversation, kind: "plan_approval", subject: { type: WORKFLOW_DOCUMENT_KIND, id: taskId }, revision: found.revision, artifactDigest: found.artifactDigest, risk, signInOnly: !chatTakes,
            text: cardWords,
            ...(taskUrl === undefined ? {} : { taskUrl }),
            actions: chatTakes ? [{ decision: "APPROVE", label: planCardApproveLabel(card?.kind ?? currentDocumentType(workflow as WorkflowSnapshot)) }, ...(asks ? [{ decision: "REQUEST_CHANGES" as const, label: PLAN_CARD_WORDS.askForChanges }] : [])] : [],
          });
          return { cardUntil: posted.expiresAt };
        });
        return;
      }

      if (moment === "pr_opened") {
        const requests = (milestone.pullRequests ?? []).slice(0, PULL_REQUESTS_MAX);
        const key = `pr_opened#${sha(requests.map((request) => `${request.repository}#${String(request.number)}`).join(",")).slice(0, 24)}`;
        const links = requests.flatMap((request) => plainHttpsLink(request.url) ?? []);
        // L4-U5: when the setup could not be re-checked (or the check did not finish), the one evidence line goes with the pull request, in the page's own words. A pass never does.
        const project = typeof task["project"] === "string" ? task["project"] : undefined;
        const trust = project === undefined ? undefined : await setupTrustLineOf({ store: deps.store, companyId: orgId }, project, taskId);
        // L4-EVCI: the customer's own eval result, when it had landed by the time the pull request was marked ready: the same one line as in the description (fixed words, numbers and a plain https address; a line that is
        // not exactly Rovara's own words is not sent). The typed pull request card has no place for either line, so a ready line that carries one is the plain progress text (which keeps the verdict heading).
        const evalLine = milestone.evalLine !== undefined && EVAL_CI_LINE_PATTERN.test(milestone.evalLine) ? milestone.evalLine : undefined;
        // The proof, from the proof record in the one set of words, in place of the pull request heading (which can say "checks passed" where the task page says Not proven).
        const proof = await proofWordsOf(deps, orgId, taskId, milestone);
        const e2e = applicationNoticeText(await deps.e2e?.(taskId, deps.taskUrl?.(taskId, taskWhere)).catch(() => undefined));
        await send(orgId, sessionId, key, () => tell(links.length === 1 && trust === undefined && evalLine === undefined && e2e === ""
          ? { ...base(key), type: "pr", data: { url: links[0]!, title, action: "opened", ...(proof === undefined ? {} : { verdict: proof }) } }
          : { ...base(key), type: "progress", data: { text: `A pull request is ready for review for "${title}".${proof === undefined ? "" : ` ${proof.replace(/\.$/u, "")}.`}${links.map((link) => `\n${link}`).join("")}${evalLine === undefined ? "" : `\n${evalLine}`}${trust === undefined ? "" : `\n${trust}`}${e2e === "" ? "" : `\n${e2e}`}`.slice(0, adapter.capabilities.maxTextLength) } }));
        // S1: where the adapter takes the registry's presses, what the task offers once its pull request is ready (merge, close, ...) follows as buttons, judged again at each press.
        const next = `${key}#actions`;
        await sendRegistryNextMessage({ capabilities: adapter.capabilities, served: deps.taskActions, task: task as unknown as TaskRecord, taskUrl: deps.taskUrl?.(taskId, taskWhere), statusDeps: { store: deps.store, companyId: orgId },
          send: (deliver) => send(orgId, sessionId, next, deliver), deliver: (data) => tell({ ...base(next), type: "message", data }) });
        return;
      }

      // done: merged or closed, one line. A task is done once.
      const merged = milestone.kind === "merged";
      const tellDone = async (closeout: string | undefined): Promise<void> => {
        if (milestonesOn()) await send(orgId, sessionId, "done", () => tell({ ...base("done"), type: "done", data: { text: closeout ?? (merged ? `"${title}" is merged.` : `"${title}" was closed without a merge.`), outcome: merged ? "succeeded" : "cancelled" } }));
      };
      await Promise.resolve().then(() => deps.closeout?.(taskId, thread)).then(tellDone, async (error: unknown) => {
        // The final post has its own durable claim. Preserve the cleanup failure
        // even if posting also fails, so pending deletion always stays due.
        await tellDone(undefined).catch(() => undefined);
        throw error;
      });
    },
  };
}

/** What a thread is told when its task left the queue: it started, or it was stopped at the re-check (fixed words; the reason is Code's own, cleaned of markup and kept short, and never carries an amount: everyone in the thread reads it). */
export const QUEUE_STARTED_THREAD_WORDS = "Your queued task has started.";
export const queueStoppedThreadWords = (reason: string | undefined): string => queueStoppedSharedWords(reason);

/**
 * The notice for a task that waited in its person's queue and then started, or was stopped instead of started (`TaskFlowDeps.queueNotice`). It goes to the task's own thread only, through the same checks as every other thread
 * message (`threadSender`: the thread is this company's, its person is served, the channel link is not paused or removed), once per task and moment (the claim). A task with no thread is told nothing; "queued" is not told here (the
 * start's own reply says it). A failure throws: the flow logs it and the task is unchanged.
 */
export function queueThreadNotice(deps: Pick<ThreadNoticeDeps, "store" | "registry" | "now" | "companyOf" | "isMember" | "log" | "taskUrl">): (event: { kind: "queued" | "started" | "stopped"; task: { taskId: string; companyId: string; title: string; project: string; sessionId?: string | undefined }; reason?: string | undefined }) => Promise<void> {
  const { reach, send } = threadSender(deps);
  return async (event) => {
    if (event.kind === "queued") return;
    const orgId = event.task.companyId, taskId = event.task.taskId;
    const sessionId = event.task.sessionId ?? taskSessionId(taskId);
    const thread = await readTaskThread(deps.store, orgId, sessionId);
    if (thread === undefined) return;
    const adapter = await reach(orgId, thread);
    if (adapter === undefined) return;
    const link = deps.taskUrl?.(taskId, { sessionId, project: event.task.project });
    const words = event.kind === "started" ? QUEUE_STARTED_THREAD_WORDS : queueStoppedThreadWords(event.reason);
    const text = `${words} "${inertTicketTitle(event.task.title)}"${link === undefined ? "" : `\n${link}`}`;
    const key = `queue_${event.kind}`;
    await send(orgId, sessionId, key, () => sendChatEvent(adapter, { version: 1, id: eventIdOf(orgId, sessionId, key), channel: thread.conversation.channel, conversation: thread.conversation, createdAt: new Date(deps.now()).toISOString(), type: "progress", data: { text } }));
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
