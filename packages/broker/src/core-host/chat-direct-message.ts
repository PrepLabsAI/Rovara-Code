// A direct message to Rovara in a chat (Slack's `message.im`): a message for a task, sent to a task the person owns, under the one rule every message to a task has (`messageStandingOf`: the person the task runs for, or a People
// owner, who still holds a role on the project) and through the one store and delivery path (`postTaskMessage`).
//
// A direct message must say which task it is about, and Rovara never guesses:
//   - a reply in the thread of a task's card that Rovara sent in this direct message: that task (the thread the task remembers is this one), the same input a reply in a channel thread is (`addChatThreadInput`);
//   - a message at the top of the direct message: the person's only running task, when they have exactly one. With none, or with several, nothing is saved and Rovara says so in fixed words (with up to five of the running tasks'
//     titles, made inert, when there are several) and asks which task;
//   - a reply in any other thread (a notice Rovara sent, an older message): the same words as several tasks. It names no task, so none is chosen.
// "Running" is a task that is open with its work running or ready to run (`workflow.state`). Only the person's own tasks are looked at (the newest `SCAN_MAX` of their index), and only an owner's message is saved.
// The words say nothing of the message. A person who is nobody the company knows never gets here: the front says its own words before anything reaches the core.
import { developerIdOf, taskSessionId } from "../core/sessions/create.js";
import { readTaskThread } from "../core/channel/threads.js";
import { tenantIsCompanys } from "../core/channel/company.js";
import { inertTicketTitle } from "../core/ticket-updates/text.js";
import { listTasks, readTask } from "../core/task-flow/reads.js";
import type { TaskCaller, TaskFlowDeps } from "../core/task-flow/deps.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { messageStandingOf, postTaskMessage, taskMessageIdOf } from "./app/task-message.js";
import { addChatThreadInput, isDirectMessage, type ChatThreadInputDeps, type ChatThreadInputResult } from "./chat-thread-input.js";
import type { DeployedCaller } from "./dev-routes.js";
import type { ActorRef, ConversationRef } from "@agentx/contracts";

/** The direct message as the chat heard it. `conversation.thread` is the thread it was typed in, else its own time; `inThread` says which. */
export interface ChatDirectMessage {
  conversation: ConversationRef;
  actor: ActorRef;
  /** The chat's own id of the message (its time, in Slack). */
  messageId: string;
  text: string;
  inThread: boolean;
}

/** What became of it: the result of the input to a task (the adapter says the notice's words), or fixed words to say back because no task was chosen. */
export type ChatDirectMessageResult =
  | { outcome: "task"; result: ChatThreadInputResult }
  | { outcome: "words"; words: string };

/** How many of the person's newest tasks are looked at. */
const SCAN_MAX = 50;
/** How many running tasks the words name. */
export const DIRECT_LIST_MAX = 5;
const READ_BATCH = 10;

export const DIRECT_MESSAGE_WORDS = {
  none: "I don't see a task running for you right now, so I have nowhere to put that. Start a task from a project channel, or open a task in Rovara.",
  which: "I can't tell which task you mean, so I haven't passed that on. Reply in the thread of the task's card, or open the task in Rovara.",
  notDirect: "That was not a direct message with me.",
} as const;

/** The words for a person whose running tasks are many: the count, up to five titles (made inert), and the way to say which. */
export function manyRunningWords(titles: readonly string[]): string {
  if (titles.length === 1) return [`I can't tell which task you mean, so I haven't passed that on. Reply in the thread of the task's card, or open the task in Rovara. The task you can message:`, `- ${inertTicketTitle(titles[0]!)}`].join("\n");
  const shown = titles.slice(0, DIRECT_LIST_MAX).map((title) => `- ${inertTicketTitle(title)}`);
  const more = titles.length > DIRECT_LIST_MAX ? [`and ${titles.length - DIRECT_LIST_MAX} more`] : [];
  return [`You have ${titles.length} tasks running, and I can't tell which one you mean, so I haven't passed that on. Reply in the thread of the task's card, or open the task in Rovara.`, ...shown, ...more].join("\n");
}

const isRunning = (task: TaskRecord): boolean => task.closedAt === undefined && task.closeOperationId === undefined && task.workflow !== undefined
  && task.workflow.stage !== "MERGED" && task.workflow.stage !== "CLOSED" && (task.workflow.state === "RUNNING" || task.workflow.state === "READY");

/** The person's own open tasks, newest first, read in small batches: every one whose index row is not closed. */
async function ownTasks(flow: TaskFlowDeps, caller: TaskCaller): Promise<TaskRecord[]> {
  const { tasks: index } = await listTasks(flow, caller, { limit: SCAN_MAX });
  const found: TaskRecord[] = [];
  const candidates = index.filter((row) => row.status !== "CLOSED");
  for (let at = 0; at < candidates.length; at += READ_BATCH) {
    const batch = await Promise.all(candidates.slice(at, at + READ_BATCH).map((row) => readTask(flow, row.taskId)));
    for (const task of batch) if (task !== undefined && task.companyId === flow.companyId && task.developerId === caller.principal.personId) found.push(task);
  }
  return found;
}

export async function addChatDirectMessage(deps: ChatThreadInputDeps, deployed: DeployedCaller, input: ChatDirectMessage): Promise<ChatDirectMessageResult> {
  const { companyId } = deployed.principal;
  const notAllowed: ChatDirectMessageResult = { outcome: "task", result: { outcome: "refused", notice: "not_allowed" } };
  if (!isDirectMessage(input.conversation)) return { outcome: "words", words: DIRECT_MESSAGE_WORDS.notDirect };
  // The conversation, its actor and the person's company are one workspace and one company.
  if (input.conversation.channel !== input.actor.channel || input.conversation.tenant !== input.actor.tenant) return notAllowed;
  if (!(await tenantIsCompanys(deps.chatThreads.companyOf, companyId, input.conversation.channel, input.conversation.tenant))) return notAllowed;
  let flow: TaskFlowDeps;
  try { flow = (await deps.runtimeFor(companyId)).flow.deps; } catch { return { outcome: "task", result: { outcome: "refused", notice: "not_saved" } }; }
  if (flow.companyId !== companyId) return notAllowed;
  const caller: TaskCaller = { principal: deployed.principal, ...(deployed.client === undefined ? {} : { client: deployed.client }) };
  const own = await ownTasks(flow, caller);
  if (input.inThread) return await inThread(deps, deployed, flow, caller, own, input);
  return await atTop(flow, deployed, caller, own.filter(isRunning), input);
}

/** A reply in the thread of a task's card Rovara sent in this direct message: the task that remembers this very thread, else words asking which task. */
async function inThread(deps: ChatThreadInputDeps, deployed: DeployedCaller, flow: TaskFlowDeps, caller: TaskCaller, own: readonly TaskRecord[], input: ChatDirectMessage): Promise<ChatDirectMessageResult> {
  const { companyId } = deployed.principal;
  for (const task of own) {
    const remembered = await readTaskThread(flow.store, companyId, typeof task.sessionId === "string" ? task.sessionId : taskSessionId(task.taskId));
    const here = remembered?.conversation;
    if (here !== undefined && here.channel === input.conversation.channel && here.tenant === input.conversation.tenant && here.space === input.conversation.space && here.thread === input.conversation.thread) {
      // Every message in a direct message with Rovara is meant for Rovara (it answers the card's questions, as a mention in a channel does).
      return { outcome: "task", result: await addChatThreadInput(deps, deployed, { taskId: task.taskId, conversation: input.conversation, actor: input.actor, messageId: input.messageId, text: input.text, mention: true, smallTalk: false }) };
    }
  }
  return { outcome: "words", words: await whichWords(flow, caller, own) };
}

/** The running tasks this person may message (the owner rule, read live), in the order given: only these are ever named in words. */
async function messageable(flow: TaskFlowDeps, caller: TaskCaller, running: readonly TaskRecord[]): Promise<TaskRecord[]> {
  const standings = await Promise.all(running.map((task) => messageStandingOf(flow, caller, task)));
  return running.filter((_, at) => standings[at]?.authority === "owner");
}

/**
 * A message at the top of the direct message: it goes to the person's one running task only when there is exactly one AND they may message it (a refusal in words, saving nothing, when they may not). With several, Rovara asks which
 * task and names (up to five of) the running tasks the person may message, never one they may not; with none that they may message, the refusal.
 */
async function atTop(flow: TaskFlowDeps, deployed: DeployedCaller, caller: TaskCaller, running: readonly TaskRecord[], input: ChatDirectMessage): Promise<ChatDirectMessageResult> {
  if (running.length === 0) return { outcome: "words", words: DIRECT_MESSAGE_WORDS.none };
  const allowed = await messageable(flow, caller, running);
  if (allowed.length === 0) return { outcome: "task", result: { outcome: "refused", notice: "not_allowed" } };
  if (running.length > 1) return { outcome: "words", words: manyRunningWords(allowed.map((task) => task.title)) };
  return { outcome: "task", result: await sendToTask(flow, deployed, caller, allowed[0]!, input) };
}

/** The words for a reply in a thread that is no task's card: the running tasks the person may message named when there are several, else the plain question. */
async function whichWords(flow: TaskFlowDeps, caller: TaskCaller, own: readonly TaskRecord[]): Promise<string> {
  const running = own.filter(isRunning);
  if (running.length <= 1) return DIRECT_MESSAGE_WORDS.which;
  const allowed = await messageable(flow, caller, running);
  return allowed.length > 0 ? manyRunningWords(allowed.map((task) => task.title)) : DIRECT_MESSAGE_WORDS.which;
}

/** A message at the top of the direct message, for the person's one running task: the same rule and path as every message to a task. */
async function sendToTask(flow: TaskFlowDeps, deployed: DeployedCaller, caller: TaskCaller, task: TaskRecord, input: ChatDirectMessage): Promise<ChatThreadInputResult> {
  const standing = await messageStandingOf(flow, caller, task);
  if (standing?.authority !== "owner") return { outcome: "refused", notice: "not_allowed" };
  const posted = await postTaskMessage(flow, {
    taskId: task.taskId, channel: "slack", key: `${input.conversation.space}:${input.messageId}`, messageId: taskMessageIdOf(flow.companyId, task.taskId, "slack", `${input.conversation.space}:${input.messageId}`),
    replyRef: `${input.conversation.tenant}:${input.conversation.space}:${input.messageId}`,
    person: { developerId: developerIdOf(deployed.principal), name: deployed.principal.displayName.trim().slice(0, 200) || "Rovara member" }, text: input.text, fence: standing.fence,
  });
  if (posted.outcome === "not_allowed") return { outcome: "refused", notice: "not_allowed" };
  if (posted.outcome === "refused") return posted.reason === "rate_limited" ? { outcome: "refused", notice: "rate_limited" } : { outcome: "refused", notice: "not_saved" };
  return posted.repeated ? { outcome: "duplicate" } : { outcome: "captured", notice: "note_saved" };
}
