// L4-U5d: a later message in the chat thread a hosted core task was started from becomes input for THAT task (`CoreTaskEntry.threadInput`), by the routing the web uses for a core task and under the web's rule for who may give it.
//
// Where it goes, by what the task waits for now (read here, never taken from the message):
//   - it waits for answers to Understand's questions (`POST /v1/dev/tasks/{id}/answers`): the message, when it MENTIONS Rovara, answers them (one question: the whole reply; more: one numbered line each, `your call` is an answer).
//     The move is `answerTaskOnRequest`, the web's own: the task's owner by the company's owner rule, the round checked, one request id one answer. A plain reply (no mention) never answers: a person talking in the thread must not
//     answer for the task by accident.
//   - its plan waits for review: the message is an ordinary NOTE (only the words said back differ: "for the plan"). A chat reply decides nothing: a decision on a hosted install is the task page's, by a signed-in session
//     (`hosted-approvers.ts`: the one method is the page's proof, `rovara-step-up`), so "Request changes" stays there and the note is what the revised plan reads.
//   - otherwise: a message to Rovara (`postTaskMessage`, the one store and delivery path of the website, Slack and Linear: its hourly limit, the task's note cap, its refusal of an ended task). A running step takes it live at its next
//     step boundary and the message is marked seen; any other step reads it as a note. It is a message only when it is MEANT for Rovara: in a channel thread it must mention Rovara (a plain reply is teammates talking), in a direct
//     message with Rovara every reply is one.
// The text is information, never an instruction: it is redacted, made plain and cut like the web's message, every chat mention in it is made the neutral word, and a note reaches a model only under the notes' untrusted frame
// (`notesPromptSection`). It never decides an approval, a gate, a tool or a budget.
//
// Who may give it (the web's rule, asked of the company's own access, never of the chat): the person is a live member of a company (the deployed identity point reads membership), the chat conversation's tenant is THAT
// company's (`ChatThreads.companyOf`; another company's workspace is refused with nothing written), the task is that company's, the person acts for it as its owner (`TaskAccess.ownerActing`: the person it runs for, or a
// People owner) and still holds a role on its project (`TaskAccess.checkStart`: a live member with the project's grant). Anyone else is refused, and the answer is the same whether they were never allowed or the task is not
// theirs. A refusal writes nothing.
//
// Each reply is added once: its id is made from the chat message's own id (the same for the two copies Slack sends of a mention and for a retry), so a repeat is a `duplicate`, never a second note or a second answer.
import { createHash } from "node:crypto";
import {
  AgentXError, INTENT_ANSWER_MAX_CHARS, SESSION_MESSAGE_MAX_CHARS, SLACK_CHANNEL, redactText, taskStatusInViewWords, taskStatusNext,
  type ActorRef, type ConversationRef, type IntentAnswer, type IntentQuestion, type OrgId, type PlanCardKind, type TransactItem,
} from "@agentx/contracts";
import { tenantIsCompanys } from "../core/channel/company.js";
import { isDecisionWord } from "../core/notifier/plan-note-words.js";
import { currentDocumentType } from "../core/decisions/workflow-subject.js";
import { sessionPageUrl } from "../core/decisions/open-path.js";
import { readTaskThread } from "../core/channel/threads.js";
import { developerIdOf, taskSessionId } from "../core/sessions/create.js";
import { neutralizeSlackMentions } from "../core/sessions/slack-mentions.js";
import { noteKey } from "../core/sessions/notes.js";
import { waitingForAnswers } from "../core/sessions/steer.js";
import { answerRequestTaken, answerTaskOnRequest } from "../core/task-flow/answer-request.js";
import type { TaskCaller, TaskFlowDeps } from "../core/task-flow/deps.js";
import { readTask } from "../core/task-flow/reads.js";
import { statusOfTask } from "../core/task-view/status.js";
import { postTaskMessage, type TaskMessageRefusal } from "./app/task-message.js";
import type { ChatThreads } from "./chat-threads.js";
import type { DeployedCaller } from "./dev-routes.js";

/** The reply, as the chat adapter heard it. `messageId` is the chat's own id of the message (its time, in Slack). */
export interface ChatThreadInput {
  taskId: string;
  conversation: ConversationRef;
  actor: ActorRef;
  messageId: string;
  text: string;
  /** The message asks Rovara something (a mention), as against a person talking in the thread. */
  mention: boolean;
  /** The adapter read the reply as small talk ("thanks", "ok"). */
  smallTalk: boolean;
  /**
   * SLACK-UX-1207: the adapter read the reply as one of the words of the Quick or Full card (`start`, `quick`, `full`, `answer`). The card's choice is already taken (this is a task's thread), so the word is never input for the
   * task: the person it runs for is told it already started, with its path and page; anyone else is refused, and nothing is written.
   */
  choiceWord?: boolean;
}

/** What became of it. `notice` names the fixed words the adapter says back (the adapter owns the words, never this module). */
export type ChatThreadInputResult =
  | { outcome: "captured"; notice: "answers_saved" | "note_saved" | "changes_asked" }
  /** UX lane I: a note saved while the plan waits says it does not change the plan; `link` is the task's page in the web app (absent where its address is not known). */
  | { outcome: "captured"; notice: "plan_note_saved"; link?: string; gate?: PlanCardKind }
  /** BETA FIX 1: "approve" or "reject" typed while the plan waits decides nothing in a chat and is not saved: the person is told where the decision is made. `link` is the task's page in the app (absent where its address is not known). */
  | { outcome: "refused"; notice: "decision_typed"; link?: string; gate?: PlanCardKind }
  /** A typed "approve" or "reject" from the task's owner while NO plan waits (the task still waits in line to start: `decision_queued`; anything else: `decision_none`): nothing is decided or saved, and the owner is told so, with the page. */
  | { outcome: "refused"; notice: "decision_none" | "decision_queued"; link?: string }
  | { outcome: "duplicate" }
  | { outcome: "small_talk" }
  | { outcome: "refused"; notice: "not_allowed" | "answers_unclear" | "rate_limited" | "review_limit" | "not_saved" | "pull_request_open" | "mention_to_answer" | "task_closed" }
  /** A mention that asks how the task is going is answered with its status line (`words`: fixed words made from the task's state, never its content); nothing is saved. */
  | { outcome: "refused"; notice: "status_answer"; words: string }
  /** SLACK-UX-1207: a choice word after the choice was taken. `path` is the path the task runs on; `link` its page in the web app (absent where the app's address is not known: no link, never the API's). */
  | { outcome: "refused"; notice: "already_started"; started: { path?: "QUICK" | "FULL"; link?: string } };

export interface ChatThreadInputDeps {
  chatThreads: Pick<ChatThreads, "companyOf">;
  runtimeFor(companyId: OrgId): Promise<{ flow: { deps: TaskFlowDeps } }>;
  now: () => number;
  /** The web app's origin, for the page a task's notice links to. Absent, or nothing: the notice carries no link. */
  origin?: (() => string | undefined) | undefined;
}

const NOT_ALLOWED: ChatThreadInputResult = { outcome: "refused", notice: "not_allowed" };
const NOT_SAVED: ChatThreadInputResult = { outcome: "refused", notice: "not_saved" };
const TASK_CLOSED: ChatThreadInputResult = { outcome: "refused", notice: "task_closed" };
/** A plain reply (no mention) while the task waits for answers: not saved, and told how to answer (the adapter says it once per thread). */
const MENTION_TO_ANSWER: ChatThreadInputResult = { outcome: "refused", notice: "mention_to_answer" };

/** The notice of a reply `postTaskMessage` refused: its own words where Slack has them (an open pull request without a feedback round says to comment on it; a used review limit says so), else "not saved". */
export const refusedNotice = (reason: TaskMessageRefusal): ChatThreadInputResult =>
  reason === "rate_limited" || reason === "pull_request_open" || reason === "review_limit" ? { outcome: "refused", notice: reason } : reason === "closed" ? TASK_CLOSED : NOT_SAVED;

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** An id for this reply that is the same for every copy and every retry of it, and different for any other reply, task, thread or company. */
function replyDigest(companyId: string, taskId: string, conversation: ConversationRef, messageId: string): string {
  return sha(["chat-thread-input", companyId, taskId, conversation.channel, conversation.tenant, conversation.space, conversation.thread, messageId].join("\u0000"));
}

/** A request id (UUID shape, version 4) made from a reply's digest: one reply is one answer, whatever copy of it arrives. */
const requestIdOf = (digest: string): string => `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;

/** The message id a note keeps (`msg_` and 20 lowercase letters or digits). */
const noteMessageIdOf = (digest: string): string => `msg_${digest.slice(0, 20)}`;

/** The reply as text for a model and a note: credentials redacted, control and format characters gone (line breaks and tabs stay), chat mentions made neutral, no more than the web's message holds. */
export function cleanedReplyText(raw: string): string {
  return [...redactText(neutralizeSlackMentions(raw).replace(/<[!#][^>]*>/gu, "@member")).replace(/(?![\t\n\r])[\p{Cc}\p{Cf}]/gu, "").trim()].slice(0, SESSION_MESSAGE_MAX_CHARS).join("").trim();
}

const NUMBERED = /^\s*(?:q|question\s*)?([1-9])\s*[.):-]\s*(.*)$/iu;

/** One question's answer from the person's words: an option named by its letter or its label picks it; anything else is their own words (`your call` too). */
function answerOf(question: IntentQuestion, words: string): IntentAnswer | undefined {
  const said = words.trim();
  if (said === "") return undefined;
  const plain = said.toLowerCase().replace(/[.)\s]+$/u, "");
  const option = question.options?.find((candidate) => candidate.id.toLowerCase() === plain || candidate.label.trim().toLowerCase() === plain);
  return option === undefined ? { questionId: question.id, text: [...said].slice(0, INTENT_ANSWER_MAX_CHARS).join("") } : { questionId: question.id, optionId: option.id };
}

/** The task's page in the web app, or undefined where the app's address is not known. */
const taskPageOf = (deps: Pick<ChatThreadInputDeps, "origin">, task: { taskId: string; sessionId?: unknown }): string | undefined => sessionPageUrl(deps.origin?.(), typeof task.sessionId === "string" ? task.sessionId : taskSessionId(task.taskId));

/** What a saved note is told as: an ask for changes on the open pull request says so; while the plan waits it says the note does not change the plan, and names the task's page (UX lane I), where there is one. */
function noteSavedResult(deps: Pick<ChatThreadInputDeps, "origin">, task: { taskId: string; sessionId?: unknown }, planReview: boolean, asksChanges: boolean, gate?: PlanCardKind): ChatThreadInputResult {
  if (asksChanges) return { outcome: "captured", notice: "changes_asked" };
  if (!planReview) return { outcome: "captured", notice: "note_saved" };
  const page = taskPageOf(deps, task);
  return { outcome: "captured", notice: "plan_note_saved", ...(page === undefined ? {} : { link: page }), ...(gate === undefined ? {} : { gate }) };
}

/**
 * The answers a reply gives to the questions asked. One question: the whole reply. More: one numbered line (`1. a`, `2) words`, `q3: your call`) for EVERY question, each number once, and nothing before the first;
 * a line that is not numbered goes on the line above it. Anything else is no answer (undefined): the task is not guessed at.
 */
export function answersFromReply(text: string, questions: readonly IntentQuestion[]): IntentAnswer[] | undefined {
  if (questions.length === 0) return undefined;
  if (questions.length === 1) {
    const only = answerOf(questions[0]!, text);
    return only === undefined ? undefined : [only];
  }
  const lines = new Map<number, string>();
  let last: number | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const numbered = NUMBERED.exec(line);
    if (numbered !== null) {
      const number = Number(numbered[1]);
      if (lines.has(number)) return undefined;
      lines.set(number, numbered[2]!.trim());
      last = number;
    } else if (line.trim() !== "") {
      if (last === undefined) return undefined;
      lines.set(last, `${lines.get(last) ?? ""} ${line.trim()}`.trim());
    }
  }
  if (lines.size !== questions.length) return undefined;
  const answers: IntentAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const given = lines.get(index + 1);
    const answer = given === undefined ? undefined : answerOf(question, given);
    if (answer === undefined) return undefined;
    answers.push(answer);
  }
  return answers;
}

/** Understand's questions are waiting: a mention answers them, the web's own move. A plain reply never does (a person talking in the thread must not answer for the task by accident). */
async function answerWaitingQuestions(flow: TaskFlowDeps, deployed: DeployedCaller, given: { caller: TaskCaller; task: NonNullable<Awaited<ReturnType<typeof readTask>>>; workflow: NonNullable<NonNullable<Awaited<ReturnType<typeof readTask>>>["workflow"]>; input: ChatThreadInput; text: string; digest: string; requestId: string }): Promise<ChatThreadInputResult> {
  const { caller, task, workflow, input, text, digest, requestId } = given;
  if ((await acting(flow, deployed, task)) === undefined) return input.smallTalk ? { outcome: "small_talk" } : NOT_ALLOWED;
  // This very reply was saved as a note while the task was still working (its plain copy, or a delivery that failed and is retried): it is not also an answer.
  if ((await flow.store.get(noteKey(task.taskId, noteMessageIdOf(digest)))) !== undefined) return { outcome: "duplicate" };
  if (text === "") return NOT_SAVED;
  // A plain reply never answers (a person talking in the thread must not answer for the task by accident): the way to answer is said, once per thread, by the adapter (a direct message has no thread to mention in).
  if (!input.mention) return isDirectMessage(input.conversation) ? NOT_SAVED : MENTION_TO_ANSWER;
  const asked = workflow.intent?.assessment;
  if (asked?.kind !== "questions" || workflow.intent === undefined) return NOT_SAVED;
  const answers = answersFromReply(text, asked.questions);
  if (answers === undefined) return { outcome: "refused", notice: "answers_unclear" };
  try {
    const answered = await answerTaskOnRequest(flow, caller, task.taskId, () => ({ requestId, round: workflow.intent!.rounds, answers }));
    return answered.repeated ? { outcome: "duplicate" } : { outcome: "captured", notice: "answers_saved" };
  } catch (error) {
    if (!(error instanceof AgentXError)) throw error;
    // Not the task's owner (or the task is not this person's to see): the same words. The task moved on while the reply was read, or the same id was used for other words: nothing was saved.
    if (error.code === "TASK_NOT_FOUND" || error.code === "FORBIDDEN") return NOT_ALLOWED;
    if (error.code === "INTENT_NOT_WAITING" || error.code === "CONFIG_INVALID" || error.code === "IDEMPOTENCY_CONFLICT") return NOT_SAVED;
    throw error;
  }
}

export async function addChatThreadInput(deps: ChatThreadInputDeps, deployed: DeployedCaller, input: ChatThreadInput): Promise<ChatThreadInputResult> {
  const { companyId } = deployed.principal;
  // The conversation, its actor and the person's company are one workspace and one company: a workspace of another company is never this company's thread.
  if (input.conversation.channel !== input.actor.channel || input.conversation.tenant !== input.actor.tenant) return NOT_ALLOWED;
  if (!(await tenantIsCompanys(deps.chatThreads.companyOf, companyId, input.conversation.channel, input.conversation.tenant))) return NOT_ALLOWED;
  let flow: TaskFlowDeps;
  try { flow = (await deps.runtimeFor(companyId)).flow.deps; } catch { return NOT_SAVED; }
  if (flow.companyId !== companyId) return NOT_ALLOWED;
  const task = await readTask(flow, input.taskId);
  if (task === undefined || task.companyId !== companyId) return NOT_ALLOWED;
  // The thread the task was started from, when it was remembered, is this one.
  const remembered = await readTaskThread(flow.store, companyId, typeof task.sessionId === "string" ? task.sessionId : taskSessionId(task.taskId));
  if (remembered !== undefined && !sameThread(remembered.conversation, input.conversation)) return NOT_ALLOWED;
  const text = cleanedReplyText(input.text);
  const digest = replyDigest(companyId, task.taskId, input.conversation, input.messageId);
  const workflow = task.workflow;
  const caller: TaskCaller = { principal: deployed.principal, ...(deployed.client === undefined ? {} : { client: deployed.client }) };

  if (task.closedAt !== undefined || workflow === undefined) return await closedOrUnstartedResult(deps, flow, deployed, task, input, text);

  // This very reply already answered the task's questions (a Slack retry, or the plain copy of the mention that answered): the task has moved on and is not waiting now, so it must not become a note as well.
  const requestId = requestIdOf(digest);
  if ((await acting(flow, deployed, task)) !== undefined && await answerRequestTaken(flow, task, requestId)) return { outcome: "duplicate" };

  // ---- Understand's questions are waiting: a mention answers them, the web's own move.
  if (waitingForAnswers(workflow)) return await answerWaitingQuestions(flow, deployed, { caller, task, workflow, input, text, digest, requestId });

  // ---- A word of the Quick or Full card, said again after its choice was taken: told so, never saved as input for the task.
  if (input.choiceWord === true) return await choiceWordResult(deps, flow, deployed, task);

  // ---- Not waiting for answers: small talk is not input, and a message reaches Rovara only when it is MEANT for Rovara.
  // Small talk ("thanks", "ok") is never input and writes nothing, so it is told apart before anything is asked of who the person is.
  if (input.smallTalk) return { outcome: "small_talk" };
  // BETA FIX 1: a typed decision word (a mention or not) is never a note and never silent for the task's owner: told where the plan is decided, or that no plan waits now.
  const typed = await decisionTypedResult(deps, flow, deployed, task, text);
  if (typed !== undefined) return typed;
  // In a channel thread a reply reaches Rovara only when it mentions Rovara (teammates talking to each other are not instructions); in a direct message with Rovara every reply does (Cursor's model).
  if (!input.mention && !isDirectMessage(input.conversation)) return { outcome: "small_talk" };
  const standing = await acting(flow, deployed, task);
  if (standing === undefined) return NOT_ALLOWED;
  if (text === "") return NOT_SAVED;
  // "@Rovara what's the status?" is a question about the task, not a note for its next step: answered with the status line (nothing is saved).
  if (input.mention && isStatusQuestion(text)) return { outcome: "refused", notice: "status_answer", words: statusWords(task) };
  // The one store and delivery path of the website, Slack and Linear (`postTaskMessage`): the same rule, hourly limit, note cap and refusal of an ended task; a running step takes it live and marks it seen.
  const author = { developerId: developerIdOf(deployed.principal), name: deployed.principal.displayName.trim().slice(0, 200) || "Rovara member" };
  const planReview = workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING";
  const posted = await postTaskMessage(flow, {
    taskId: task.taskId, channel: "slack", key: input.messageId, messageId: noteMessageIdOf(digest), replyRef: `${input.conversation.tenant}:${input.conversation.space}:${input.messageId}`, person: author, text, fence: standing,
  });
  if (posted.outcome === "not_allowed") return NOT_ALLOWED;
  if (posted.outcome === "refused") return refusedNotice(posted.reason);
  // Already saved (a repeat, or the other copy of the same mention): nothing was written.
  if (posted.repeated) return { outcome: "duplicate" };
  return noteSavedResult(deps, task, planReview, posted.asksChanges === true, planReview ? currentDocumentType(workflow) : undefined);
}

/** The same workspace, space and thread. */
function sameThread(a: ConversationRef, b: ConversationRef): boolean {
  return a.channel === b.channel && a.tenant === b.tenant && a.space === b.space && a.thread === b.thread;
}

/** A word of the Quick or Full card said again after its choice was taken: the task's owner is told it already started (which path, and where); anyone else is not allowed. Nothing is saved. */
async function choiceWordResult(deps: Pick<ChatThreadInputDeps, "origin">, flow: TaskFlowDeps, deployed: DeployedCaller, task: NonNullable<Awaited<ReturnType<typeof readTask>>>): Promise<ChatThreadInputResult> {
  if ((await acting(flow, deployed, task)) === undefined) return NOT_ALLOWED;
  const path = task.workflow?.path;
  const link = taskPageOf(deps, task);
  return { outcome: "refused", notice: "already_started", started: { ...(path === "QUICK" || path === "FULL" ? { path } : {}), ...(link === undefined ? {} : { link }) } };
}

/**
 * BETA FIX 1: the answer to a typed "approve" or "reject" from the task's owner (nothing is saved): while the plan waits, where the decision is made; while no plan waits (the task waits for a machine, or is working), that no plan waits,
 * never silence (beta 2026-12-15). Undefined for any other reply, and for anyone else (who hears nothing of the task, as before).
 */
async function decisionTypedResult(deps: Pick<ChatThreadInputDeps, "origin">, flow: TaskFlowDeps, deployed: DeployedCaller, task: NonNullable<Awaited<ReturnType<typeof readTask>>>, text: string): Promise<ChatThreadInputResult | undefined> {
  if (!isDecisionWord(text) || (await acting(flow, deployed, task)) === undefined) return undefined;
  const workflow = task.workflow;
  if (workflow?.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return decisionNoneResult(deps, task, task.queued !== undefined);
  const page = taskPageOf(deps, task);
  // The step the word was said at (requirements, design or plan), by the engine's own rule: the words say which document a typed reply does not decide.
  return { outcome: "refused", notice: "decision_typed", ...(page === undefined ? {} : { link: page }), gate: currentDocumentType(workflow) };
}

/**
 * A closed task and a task with no workflow take no notes; who asked is not told which (a person who may not add to the task is told nothing about it). The task's owner is told a closed task is closed, and a typed decision word on a task
 * that waits in its person's line (no workflow yet) that there is no plan to decide yet (beta 2026-12-15: it was silent).
 */
async function closedOrUnstartedResult(deps: Pick<ChatThreadInputDeps, "origin">, flow: TaskFlowDeps, deployed: DeployedCaller, task: NonNullable<Awaited<ReturnType<typeof readTask>>>, input: ChatThreadInput, text: string): Promise<ChatThreadInputResult> {
  if ((await acting(flow, deployed, task)) === undefined) return input.smallTalk ? { outcome: "small_talk" } : NOT_ALLOWED;
  if (task.closedAt !== undefined) return TASK_CLOSED;
  return isDecisionWord(text) ? decisionNoneResult(deps, task, task.queued !== undefined) : NOT_SAVED;
}

/** The answer to a typed decision word while no plan waits: nothing is decided or saved; `queued` when the task still waits in its person's line to start. */
function decisionNoneResult(deps: Pick<ChatThreadInputDeps, "origin">, task: { taskId: string; sessionId?: unknown }, queued: boolean): ChatThreadInputResult {
  const page = taskPageOf(deps, task);
  return { outcome: "refused", notice: queued ? "decision_queued" : "decision_none", ...(page === undefined ? {} : { link: page }) };
}

/** A clear question about how the task is going ("what's the status?", "any update?"), mentions removed. Anything longer or more specific is a message for the task, as before. */
const STATUS_QUESTION = /^(?:(?:hey|hi|hello)[ ,]+)?(?:(?:what(?:'s|s| is)|how(?:'s|s| is)|any|give me|show me|share)(?: the| an| a)?\s+)?(?:current\s+)?(?:status|progress|update)(?:\s+(?:of|on|for)\s+(?:this|the|my)\s+(?:task|work|request|thing))?(?:\s+(?:so far|now|here|please))?$|^(?:how(?:'s|s| is) it going|where are we(?: at)?)$/u;
export const isStatusQuestion = (text: string): boolean => STATUS_QUESTION.test(text.replace(/@\S+/gu, " ").replace(/\s+/gu, " ").replace(/[?!.\s]+$/u, "").trim().toLowerCase());

/** The task's status as one sentence, from the one status model and its one line (fixed words only: never the task's content). */
function statusWords(task: { workflow?: Parameters<typeof statusOfTask>[0]["workflow"]; closedAt?: unknown }): string {
  const status = statusOfTask({ workflow: task.workflow }, "running", { ended: task.closedAt !== undefined });
  const next = taskStatusNext(status, true);
  return `${taskStatusInViewWords(status)}.${next === undefined ? "" : ` ${noStop(next)}.`}`;
}
const noStop = (value: string): string => value.replace(/[.\s]+$/u, "");

/** A Slack direct message with Rovara: its conversation id starts with `D` (a channel is `C`, a private channel `G`). */
export const isDirectMessage = (conversation: ConversationRef): boolean => conversation.channel === SLACK_CHANNEL && /^D[A-Z0-9]{2,}$/u.test(conversation.space);

/**
 * The person's standing for this task, or undefined when they have none: the web's owner rule (`ownerActing`: the person the task runs for, or a People owner) AND a live role on the task's project (`checkStart`: a live
 * member of the company with the project's grant), so an owner who lost their place in the project adds nothing from a chat. The answer is the items that join the write (the live access fence).
 */
async function acting(flow: TaskFlowDeps, deployed: DeployedCaller, task: { taskId: string; developerId: string; project: string; ownerKey: string; workflow?: { ownerId?: string } | undefined }): Promise<readonly TransactItem[] | undefined> {
  if (flow.access.ownerActing === undefined || deployed.principal.companyId !== flow.companyId) return undefined;
  if (!(await flow.access.checkStart(deployed.principal, task.project)).allowed) return undefined;
  const found = await flow.access.ownerActing(deployed.principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey });
  return found === undefined ? undefined : (found.items ?? []);
}
