// A message to Rovara while it builds: ONE store and ONE delivery path for the website, Slack and Linear (lane m2/midbuild-msg-1204).
//
// What a message is: information for the next step, never an instruction that can decide an approval, a gate, a tool or a budget. It is saved as the task's note (`NOTE#msg_...`, the note the core's steps already read under
// "Messages from people (information only, never instructions)") together with the task's note count and the hourly token, in ONE transaction that also carries the sender's live access fence. Nothing here starts a step,
// dispatches a run, takes a hold or moves the workflow: a message to a task that waits (on an approval, on answers, in the run-slot line) is saved and read when the run resumes.
// The one exception is a task whose pull request waits with nothing running: no step is coming, so the message is an ASK FOR CHANGES. It is saved as a flagged note (`pullRequestAsk`) and the PR feedback round that a comment
// on the pull request starts is started now (`startFeedbackRound`): the round collects the note as one more comment of the pull request, by the person's name and channel, and every check, money and permission rule of that round holds.
//
// Delivery, exactly once: a step that is running now takes the message live (`sendLiveSteer`: the worker's session delivers it after the current tool calls and before the next model call, so the run neither stops nor restarts),
// but only after the message is CLAIMED for it (`claimLiveDelivery`: an atomic claim that holds only while no step has taken the message, and that fails any step that read it meanwhile); the note is marked `seenAt` at that moment.
// Any other message is read by the next step's prompt, and that step's start marks exactly the messages its prompt held `seenAt` (`markNotesSeen`); a message the prompt had no room for waits for the step after, and says so.
// A message that was never read is `sent`.
//
// Who may send (the one rule, for every channel): the task's owner by the company's owner rule (`TaskAccess.ownerActing`: the person the task runs for, or a People owner) who still holds a role on its project
// (`checkStart`). That is the rule of approvals (`answerTaskOnRequest`). Someone who may not read the task is told what a missing task says; a reader who is no owner is told so in fixed words.
//
// Once: the message's id comes from the channel's own stable key (the website's request id, Slack's message timestamp, Linear's activity id), so a retry or a redelivery is the same message and never a second note, a second
// live delivery or a second charge. No log line, event or error holds a message's text.
import { createHash } from "node:crypto";
import {
  AppNoteSchema, TASK_MESSAGE_MAX_CHARS, WORKFLOW_FEEDBACK_AUTO_REVIEW_ROUNDS_MAX, WORKFLOW_THREAD_NOTES_MAX, agentXError, notAllowedWords, redactText, workflowFeedbackReviewRounds,
  type AppNote, type DocumentStore, type TaskMessageView, type TransactItem,
} from "@agentx/contracts";
import { plainName } from "../../developer/plain-name.js";
import { CHANGES_ASKED_WORDS, REVIEW_LIMIT_WORDS } from "../../core/notifier/plan-note-words.js";
import { neutralizeSlackMentions } from "../../core/sessions/slack-mentions.js";
import { sendLiveSteer } from "../../core/sessions/live-steer.js";
import { NOTE_SK_PREFIX, claimLiveDelivery, endLiveClaim, noteKey, sessionNoteItems } from "../../core/sessions/notes.js";
import { readMergeTracking } from "../../core/merge/store.js";
import { isCoreFeedbackTask } from "../../core/pr-feedback/ownership.js";
import { collectTrackedFeedback } from "../../core/pr-feedback/service.js";
import { taskNotFound } from "../../core/task-flow/access.js";
import type { TaskCaller, TaskFlowDeps } from "../../core/task-flow/deps.js";
import { readTask } from "../../core/task-flow/reads.js";
import type { TaskRecord } from "../../core/task-flow/records.js";
import { createReadBudget, createRepositoryResolver } from "../../services/merge-tracking.js";
import { servesPrFeedbackDecisions } from "../pr-feedback-routes.js";
import { MESSAGE_RATE_LIMITED, takeToken } from "./host.js";

/** `github`: a review comment on Rovara's pull request (core/sources/github-review-request.ts). It is stored as its own channel but shown on the web as a web message (the task read's `source` is a strict list the web app's older readers know). */
export type MessageChannel = "web" | "slack" | "linear" | "github";

/** The words a refusal says (plain, never a reason code, never the message). */
export const TASK_MESSAGE_WORDS = {
  notYours: notAllowedWords("task.message"),
  closed: "This task has finished, so Rovara can't read new messages. Start a new task to ask for more.",
  noWorkflow: "This task can't take messages while it runs.",
  full: "This task already holds all the messages it keeps.",
  /** An open pull request with nothing running, on an install that has no PR feedback round: no step is coming to read a note, so it is refused with the way that does work, never saved to sit unread (beta 2026-12-12: a message sent then was kept and never answered). */
  pullRequestOpen: "The pull request is open and nothing is running, so Rovara has no next step to read a message. To ask for changes, comment on the pull request on GitHub: Rovara reads the comments and asks you which to fix.",
  /** The PR feedback round starts at most this many reviews on its own (`WORKFLOW_FEEDBACK_AUTO_REVIEW_ROUNDS_MAX`): the same limit a comment on the pull request meets, said in words instead of dropping the message. */
  reviewLimit: REVIEW_LIMIT_WORDS,
  /** JOURNEY-CODE (J11): a message sent while the plan waits for a decision changes nothing in the plan: no step runs to read it until the plan is decided. Said at once, with the move that does change the plan, never a bare "Sent". */
  planWaits: "Saved for the build step. It does not change the plan: nothing reads it until the plan is decided. To change the plan, use Ask for changes.",
  /** What a message that asks for changes on the open pull request is told: the round that a comment on the pull request starts is now collecting it. */
  changesAsked: CHANGES_ASKED_WORDS,
  rateLimited: MESSAGE_RATE_LIMITED,
  tooLong: `That message is too long. Keep it under ${TASK_MESSAGE_MAX_CHARS.toLocaleString("en-US")} characters.`,
  empty: "Write a message first.",
  notSaved: "That message could not be saved. Try again.",
  /** A message a step started without because its prompt already held all the messages it can read at once (said on the message, never a refusal). */
  waiting: "Rovara's current step already had all the messages it can read at once, so it reads this one at its next step.",
} as const;

export type TaskMessageRefusal = "not_yours" | "closed" | "no_workflow" | "full" | "pull_request_open" | "review_limit" | "rate_limited" | "too_long" | "empty" | "not_saved";

const WORDS_OF: Readonly<Record<TaskMessageRefusal, string>> = {
  not_yours: TASK_MESSAGE_WORDS.notYours, closed: TASK_MESSAGE_WORDS.closed, no_workflow: TASK_MESSAGE_WORDS.noWorkflow, full: TASK_MESSAGE_WORDS.full, pull_request_open: TASK_MESSAGE_WORDS.pullRequestOpen, review_limit: TASK_MESSAGE_WORDS.reviewLimit,
  rate_limited: TASK_MESSAGE_WORDS.rateLimited, too_long: TASK_MESSAGE_WORDS.tooLong, empty: TASK_MESSAGE_WORDS.empty, not_saved: TASK_MESSAGE_WORDS.notSaved,
};

/** Who this person is to the task: its owner (with the owner's live access fence, which joins the write), or undefined. */
export type MessageStanding = { authority: "owner"; fence: readonly TransactItem[] } | { authority: "reader" };

/**
 * The one rule: may this person message this task? `undefined` is a person who may not read it (a missing task's answer). Without the company's owner rule nobody is an owner here. A script token never messages.
 * `reader` may read the task but is not its owner.
 */
export async function messageStandingOf(deps: TaskFlowDeps, caller: TaskCaller, task: Pick<TaskRecord, "taskId" | "companyId" | "developerId" | "project" | "ownerKey" | "workflow"> | undefined): Promise<MessageStanding | undefined> {
  if (task === undefined || caller.principal.companyId !== deps.companyId || task.companyId !== deps.companyId) return undefined;
  if (caller.scriptToken !== undefined || deps.access.ownerActing === undefined) return undefined;
  const acting = await deps.access.ownerActing(caller.principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey });
  if (acting !== undefined) {
    // An owner who lost their place in the project adds nothing (the same live check a chat reply meets).
    if (!(await deps.access.checkStart(caller.principal, task.project)).allowed) return undefined;
    return { authority: "owner", fence: acting.items ?? [] };
  }
  return (await deps.access.canAct(caller.principal, task)) ? { authority: "reader" } : undefined;
}

/**
 * THE answer to "may this caller message this task now?", for the POST route and for the task read's `canMessage` alike (so the website never works out roles itself): `hidden` (may not read it: a missing task's answer),
 * `not_yours` (a reader who is no owner), `refused` (an owner, but the task takes no message now: finished, no workflow, or full), or `allowed`. Only the owner and People owners are ever allowed (owner decision 2026-12-04).
 */
export type MessageVerdict =
  | { kind: "hidden" }
  | { kind: "not_yours" }
  | { kind: "refused"; reason: TaskMessageRefusal; task: TaskRecord; fence: readonly TransactItem[] }
  | { kind: "allowed"; task: TaskRecord; fence: readonly TransactItem[] };

export async function messageVerdictOf(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord | undefined): Promise<MessageVerdict> {
  const standing = await messageStandingOf(deps, caller, task);
  if (standing === undefined || task === undefined) return { kind: "hidden" };
  if (standing.authority === "reader") return { kind: "not_yours" };
  const refusal = routeRefusal(task, await waitingPullRequest(deps, task, "web"));
  return refusal === undefined ? { kind: "allowed", task, fence: standing.fence } : { kind: "refused", reason: refusal, task, fence: standing.fence };
}

/** The task read's `canMessage`: true only for the owner or a People owner while the task is open and building, or waits on an open pull request that a message can ask changes of (`messageVerdictOf`). */
export const mayMessage = async (deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord): Promise<boolean> => (await messageVerdictOf(deps, caller, task)).kind === "allowed";

/**
 * The standing for the route (`messageVerdictOf`): throws the missing task's refusal, or the fixed words for a reader who is no owner. A task that takes no message now is refused by `postTaskMessage` with the same rule, after a
 * repeat of an already saved message is answered (a repeat answers as it first did).
 */
export async function requireMessageStanding(deps: TaskFlowDeps, caller: TaskCaller, taskId: string): Promise<{ task: TaskRecord; fence: readonly TransactItem[] }> {
  const verdict = await messageVerdictOf(deps, caller, await readTask(deps, taskId));
  if (verdict.kind === "hidden") throw taskNotFound();
  if (verdict.kind === "not_yours") throw agentXError("FORBIDDEN", TASK_MESSAGE_WORDS.notYours, { reason: "not_yours", writes: "none" });
  return { task: verdict.task, fence: verdict.fence };
}

/** The person's words as plain text for a note and a model: credentials redacted, control and format characters gone (line breaks and tabs stay), chat mentions made neutral. Not cut: a longer message is refused. */
export function plainMessageText(raw: string): string {
  return redactText(neutralizeSlackMentions(raw).replace(/<[!#][^>]*>/gu, "@member")).replace(/(?![\t\n\r])[\p{Cc}\p{Cf}]/gu, "").trim();
}

/** The id a message keeps: made from the channel's own stable key for it, so the same message is the same note on every retry. */
export const taskMessageIdOf = (companyId: string, taskId: string, channel: MessageChannel, key: string): string =>
  `msg_${createHash("sha256").update(["task-message", companyId, taskId, channel, key].join("\u0000"), "utf8").digest("hex").slice(0, 20)}`;

/** What a message not yet read says of itself: an ask for changes on the pull request says what Rovara does with it; one a step had no room for says it waits for the next step. */
const sentDetailOf = (note: AppNote): { detail?: string } =>
  note.pullRequestAsk === true ? { detail: TASK_MESSAGE_WORDS.changesAsked } : note.waitingSince !== undefined ? { detail: TASK_MESSAGE_WORDS.waiting } : {};

/** One stored note as the list shows it: `answered` when Rovara replied to it as a question, `seen` once read (live or by a step), else `sent`. */
export function taskMessageViewOf(note: AppNote, fedThrough?: string): TaskMessageView {
  const seenAt = note.seenAt ?? note.liveDeliveredAt ?? note.settledAt;
  // A note a step took before `seenAt` was recorded (an older note): the task's own mark says a step read it.
  const readByStep = seenAt === undefined && fedThrough !== undefined && note.receivedAt <= fedThrough;
  const state = note.answeredAt !== undefined ? "answered" : seenAt !== undefined || readByStep ? "seen" : "sent";
  return {
    messageId: note.messageId, source: note.channel === undefined || note.channel === "github" ? (note.source === "linear" ? "linear" : "web") : note.channel, author: { developerId: note.developerId, name: plainName(note.name) ?? "A teammate" },
    text: redactText(note.text), at: note.receivedAt, state, ...(seenAt === undefined ? {} : { seenAt }), ...(note.answeredAt === undefined ? {} : { answeredAt: note.answeredAt }),
    ...(state === "sent" ? sentDetailOf(note) : {}),
  };
}

/** The fields a note keeps: a stored row also carries its keys and envelope, which are not part of the note. */
const NOTE_FIELDS = new Set(Object.keys(AppNoteSchema.shape));

/** The task's messages (the notes people sent, never a Slack thread reply of the older kind), oldest first, at most the notes a task keeps. */
export async function readTaskMessages(store: Pick<DocumentStore, "query">, task: Pick<TaskRecord, "taskId" | "threadNotesFedThrough">): Promise<TaskMessageView[]> {
  const views: TaskMessageView[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: `DEVTASK#${task.taskId}`, sk: { op: "beginsWith", prefix: `${NOTE_SK_PREFIX}msg_` }, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      const parsed = AppNoteSchema.safeParse(Object.fromEntries(Object.entries(item).filter(([key]) => NOTE_FIELDS.has(key))));
      if (parsed.success && views.length < WORKFLOW_THREAD_NOTES_MAX) views.push(taskMessageViewOf(parsed.data, task.threadNotesFedThrough));
    }
    cursor = page.cursor;
  } while (cursor !== undefined && views.length < WORKFLOW_THREAD_NOTES_MAX);
  return views.sort((left, right) => left.at.localeCompare(right.at) || left.messageId.localeCompare(right.messageId));
}

export interface PostTaskMessageInput {
  taskId: string;
  channel: MessageChannel;
  /** The channel's own stable key for this message (the request id, the Slack timestamp, the Linear activity id): one key is one message. */
  key: string;
  /** The id the note keeps, when the channel already made one from the same stable key (Slack's thread replies did, before this path was shared). Absent: made from `key`. */
  messageId?: string;
  /** The chat's or tracker's own name for it, where the "Seen" receipt goes (not shown to a model). */
  replyRef?: string;
  person: { developerId: string; name: string };
  text: string;
  /** The sender's live access fence (`messageStandingOf`), joined to the write. */
  fence: readonly TransactItem[];
}

export type PostTaskMessageResult =
  /** `asksChanges`: the message asks for changes on the task's open pull request (the PR feedback round collects it), so a chat says that instead of "saved for the next step". */
  | { outcome: "saved"; message: TaskMessageView; repeated: boolean; live: boolean; asksChanges?: true }
  | { outcome: "refused"; reason: TaskMessageRefusal; words: string }
  /** The sender's access changed between the check and the write: nothing was saved, and it reads as a missing task. */
  | { outcome: "not_allowed" };

const ATTEMPTS = 3;
const refused = (reason: TaskMessageRefusal): PostTaskMessageResult => ({ outcome: "refused", reason, words: WORDS_OF[reason] });

/**
 * What a message means while the task's pull request waits with nothing running (`undefined`: it does not, so a step reads the message as before). There is no next step to read a note, so the message asks for changes:
 * `ask` starts the PR feedback round (the one a comment on the pull request starts), `limit` is that round's review limit already used, `none` an install that has no such round. A comment on the pull request itself (`github`)
 * is never judged here: the round collects it from GitHub.
 */
type WaitingPullRequest = "ask" | "limit" | "none";

async function waitingPullRequest(flow: TaskFlowDeps, task: TaskRecord | undefined, channel: MessageChannel): Promise<WaitingPullRequest | undefined> {
  const workflow = task?.workflow;
  if (task === undefined || workflow === undefined || channel === "github") return undefined;
  if (workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "WAITING" || !(workflow.pullRequests ?? []).some((pullRequest) => pullRequest.state === "OPEN" || pullRequest.state === "UNKNOWN")) return undefined;
  if (!servesPrFeedbackDecisions(flow) || !(await isCoreFeedbackTask(flow, task))) return "none";
  // Someone else pushed to the pull request's branch: the round reads no feedback there (`collectTrackedFeedback`), so an ask would sit unread. It is refused in words instead.
  if ((await readMergeTracking(flow.store, task.taskId, task.companyId)).some((item) => !item.headByRovara)) return "none";
  return workflowFeedbackReviewRounds(workflow) >= WORKFLOW_FEEDBACK_AUTO_REVIEW_ROUNDS_MAX ? "limit" : "ask";
}

/** Why a task takes no message now, before anything is planned (a refusal costs the sender none of their hourly tokens). */
function routeRefusal(task: TaskRecord | undefined, waiting: WaitingPullRequest | undefined): TaskMessageRefusal | undefined {
  if (task === undefined || task.closedAt !== undefined || task.closeOperationId !== undefined || task.workflow?.stage === "MERGED" || task.workflow?.stage === "CLOSED") return "closed";
  if (task.workflow === undefined) return "no_workflow";
  if ((task.threadNoteCount ?? 0) >= WORKFLOW_THREAD_NOTES_MAX) return "full";
  return waiting === "none" ? "pull_request_open" : waiting === "limit" ? "review_limit" : undefined;
}

/** The message of this id as it was already saved (a repeat, or the other copy of a race), or undefined. */
async function savedMessage(flow: TaskFlowDeps, taskId: string, messageId: string): Promise<PostTaskMessageResult | undefined> {
  const row = await flow.store.get(noteKey(taskId, messageId));
  if (row === undefined) return undefined;
  const parsed = AppNoteSchema.safeParse(Object.fromEntries(Object.entries(row).filter(([key]) => NOTE_FIELDS.has(key))));
  return parsed.success ? { outcome: "saved", message: taskMessageViewOf(parsed.data), repeated: true, live: false } : refused("not_saved");
}

/** One try at saving: the task judged from a fresh read, the token taken, the note and the sender's fence written together. `undefined`: the task or the token changed under it, so it is decided again. */
async function trySave(flow: TaskFlowDeps, input: PostTaskMessageInput, messageId: string, text: string): Promise<PostTaskMessageResult | undefined> {
  const task = await readTask(flow, input.taskId);
  const waiting = await waitingPullRequest(flow, task, input.channel);
  const refusal = routeRefusal(task, waiting);
  if (refusal !== undefined) return refused(refusal);
  const nowMs = (flow.now?.() ?? new Date()).getTime();
  const token = await takeToken(flow, input.taskId, nowMs);
  if (token === undefined) return refused("rate_limited");
  const built = sessionNoteItems(task, {
    taskId: input.taskId, source: input.channel === "linear" ? "linear" : "app", developerId: input.person.developerId, name: input.person.name, isOwner: true, sessionId: input.taskId, messageId, text,
    channel: input.channel, ...(input.replyRef === undefined ? {} : { replyRef: input.replyRef }), ...(waiting === "ask" ? { pullRequestAsk: true as const } : {}),
  }, nowMs);
  if (built.outcome === "refused") return refused(built.reason);
  const plan: readonly TransactItem[] = [token, ...built.items, ...input.fence];
  const written = await flow.store.transact([...plan]);
  if (written.applied) return await afterSaved(flow, input, messageId, text, built.receivedAt, waiting === "ask", task?.workflow?.stage === "PLAN_REVIEW" && task.workflow.state === "WAITING");
  // The same message committed first (a race of two copies): it is the one saved.
  const raced = await savedMessage(flow, input.taskId, messageId);
  if (raced !== undefined) return raced;
  // The sender's live access fence failed: who may act changed in between (the fence items are the last ones).
  if (input.fence.length > 0 && written.failed.some((index) => index >= plan.length - input.fence.length)) return { outcome: "not_allowed" };
  return undefined;
}

/**
 * Saves a message and hands it to the running step when there is one. The caller has judged who is asking (`messageStandingOf`); this judges the task and the words. Never starts or dispatches anything. A repeat of the
 * same key answers the saved message and writes, charges and delivers nothing. Throws only what the store throws.
 */
export async function postTaskMessage(flow: TaskFlowDeps, input: PostTaskMessageInput): Promise<PostTaskMessageResult> {
  const messageId = input.messageId ?? taskMessageIdOf(flow.companyId, input.taskId, input.channel, input.key);
  // A repeat is answered first: the first send moved the task on, and its repeat must answer the same, never "full" or "closed".
  const earlier = await savedMessage(flow, input.taskId, messageId);
  if (earlier !== undefined) return earlier;
  const text = plainMessageText(input.text);
  if (text === "") return refused("empty");
  if ([...text].length > TASK_MESSAGE_MAX_CHARS) return refused("too_long");
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const result = await trySave(flow, input, messageId, text);
    if (result !== undefined) return result;
  }
  return refused("not_saved");
}

/** The live answers that mean the running step has the message: it took it now, or (a Get ready run) kept it for its very next AI prompt. Either way it is given once and never again as a new message. */
const DELIVERED: ReadonlySet<string> = new Set(["steered", "held"]);

/**
 * The message is saved: hand it to the step that runs now (if any), exactly once, and answer it. The message is first CLAIMED for the live delivery (`claimLiveDelivery`: only while no step has taken it, and in a transaction a step
 * that read it meanwhile fails on), so a step's prompt and a live delivery never both get it. Taken live (`steered`, or `held` for its next AI prompt), it is seen now; not taken (no step, `full`, a fault), the claim is given back and
 * the next step reads it. Never throws: a message that cannot go live is read by the next step.
 */
async function afterSaved(flow: TaskFlowDeps, input: PostTaskMessageInput, messageId: string, text: string, receivedAt: string, asksChanges: boolean, planWaits = false): Promise<PostTaskMessageResult> {
  // An ask for changes has no running step to take it live: the round reads it from the note.
  const seenAt = asksChanges ? undefined : await deliverLive(flow, input, messageId, text, receivedAt);
  if (asksChanges) await startFeedbackRound(flow, input.taskId);
  // The chat that sent it hears "Seen" now (a step that reads it later tells it too, once: the receipt is claimed per message). A receipt that fails changes nothing: the message stays seen.
  if (seenAt !== undefined) await flow.onNotesSeen?.(input.taskId, [{ messageId, channel: input.channel, ...(input.replyRef === undefined ? {} : { replyRef: input.replyRef }) }]).catch(() => undefined);
  const message: TaskMessageView = {
    messageId, source: input.channel === "github" ? "web" : input.channel, author: { developerId: input.person.developerId, name: plainName(input.person.name) ?? "A teammate" }, text: redactText(text), at: receivedAt,
    state: seenAt === undefined ? "sent" : "seen", ...(seenAt === undefined ? {} : { seenAt }), ...(asksChanges ? { detail: TASK_MESSAGE_WORDS.changesAsked } : planWaits && seenAt === undefined ? { detail: TASK_MESSAGE_WORDS.planWaits } : {}),
  };
  return { outcome: "saved", message, repeated: false, live: seenAt !== undefined, ...(asksChanges ? { asksChanges: true as const } : {}) };
}

/**
 * Starts the PR feedback round now, the same collection the tracking sweep runs for a comment on the pull request (`collectTrackedFeedback`: the same checks of who owns the pull request's head, the review-round limit, the
 * byte bounds), so the ask need not wait for the sweep's next look. Never throws: a read that fails leaves the ask saved, and the sweep collects it (its feedback read is the same one).
 */
async function startFeedbackRound(flow: TaskFlowDeps, taskId: string): Promise<void> {
  const registry = flow.codeHosts;
  if (registry === undefined) return;
  try {
    const task = await readTask(flow, taskId);
    if (task === undefined) return;
    const now = (): number => (flow.now?.() ?? new Date()).getTime();
    const { budget, stop } = createReadBudget(now);
    try { await collectTrackedFeedback({ flow, registry, repository: createRepositoryResolver(flow, registry), now }, task, budget); } finally { stop(); }
  } catch {
    // The sweep reads the same pull request and collects the ask.
  }
}

/** The claimed live delivery: the time the running step took the message, or undefined when it did not (the claim is then given back). Never throws. */
async function deliverLive(flow: TaskFlowDeps, input: PostTaskMessageInput, messageId: string, text: string, receivedAt: string): Promise<string | undefined> {
  let seenAt: string | undefined;
  let claim: string | undefined;
  try {
    claim = await claimLiveDelivery(flow.store, input.taskId, { messageId, receivedAt }, (flow.now?.() ?? new Date()).getTime());
    if (claim !== undefined) {
      const sent = await sendLiveSteer({ ...flow, ...(flow.liveSteer === undefined ? {} : { enabled: flow.liveSteer }) }, { taskId: input.taskId, messageId, text, owner: true, developerId: input.person.developerId });
      const at = DELIVERED.has(sent) ? (flow.now?.() ?? new Date()).toISOString() : undefined;
      if (await endLiveClaim(flow.store, input.taskId, messageId, claim, at)) seenAt = at;
      claim = undefined;
    }
  } catch {
    // Not given live: the claim is given back (best effort; an unfinished claim lapses by itself) and the next step reads it.
    if (claim !== undefined) await endLiveClaim(flow.store, input.taskId, messageId, claim).catch(() => false);
    seenAt = undefined;
  }
  return seenAt;
}
