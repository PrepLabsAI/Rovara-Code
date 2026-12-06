// A direct message to Rovara in a chat (Slack's `message.im`): a message for a task, under the one rule every message to a task has (`messageStandingOf`, "may message": the person the task runs for, or a People owner, who
// still holds a role on the project) and through the one store and delivery path (`postTaskMessage`).
//
// A direct message must say which task it is about, and Rovara never guesses. The tasks looked at are the person's own open tasks (the newest `SCAN_MAX` of their index) and the tasks they were added to as a co-owner
// (their involved rows, `involvedTaskIds`); of these, only the ones the person may message, read live, are ever routed to or named:
//   - a reply in the thread of a task's card that Rovara sent in this direct message: that task (the thread the task remembers is this one), when the person may message it, the same input a reply in a channel thread is
//     (`addChatThreadInput`);
//   - a message at the top of the direct message: the one running task the person may message, when there is exactly one. With none, or with several, nothing is saved and Rovara says so in fixed words (with up to five
//     of those tasks' titles, made inert, when there are several) and asks which task;
//   - a reply in any other thread (a notice Rovara sent, an older message), or in a card's thread of a task the person may not message: the same words as several tasks. It names no task, so none is chosen.
// A message that asks how a task is going ("What's the status of my docs/TESTING.md task?") is answered from the task its words name among the person's recent tasks, running or finished, in `chat-task-status.ts`.
// "Running" is a task that is open with its work running or ready to run (`workflow.state`). A commenter, a viewer or a channel member is never an owner, so their tasks are never named or chosen.
// The words say nothing of the message. A person who is nobody the company knows never gets here: the front says its own words before anything reaches the core.
import { developerIdOf, taskSessionId } from "../core/sessions/create.js";
import { readTaskThread } from "../core/channel/threads.js";
import { tenantIsCompanys } from "../core/channel/company.js";
import { inertTicketTitle } from "../core/ticket-updates/text.js";
import { listTasks, readTask } from "../core/task-flow/reads.js";
import { involvedTaskIds } from "../core/task-flow/involved.js";
import type { TaskCaller, TaskFlowDeps } from "../core/task-flow/deps.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { isStatusQuestion, statusAnswerOf } from "./chat-task-status.js";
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

const isOpen = (task: TaskRecord): boolean => task.closedAt === undefined && task.closeOperationId === undefined;

/** Reads tasks by id in small batches, keeping those of this company that `keep` admits. */
async function readTasks(flow: TaskFlowDeps, taskIds: readonly string[], keep: (task: TaskRecord) => boolean): Promise<TaskRecord[]> {
  const found: TaskRecord[] = [];
  for (let at = 0; at < taskIds.length; at += READ_BATCH) {
    const batch = await Promise.all(taskIds.slice(at, at + READ_BATCH).map((taskId) => readTask(flow, taskId)));
    for (const task of batch) if (task !== undefined && task.companyId === flow.companyId && keep(task)) found.push(task);
  }
  return found;
}

/**
 * The open tasks this person could be messaging, newest first: their own (every one whose index row is not closed), then the ones they were added to as a co-owner (their involved rows, read live). Nothing here says
 * they may message one: `messageable` asks the live rule of each.
 */
async function candidateTasks(flow: TaskFlowDeps, caller: TaskCaller): Promise<TaskRecord[]> {
  const me = caller.principal.personId;
  const { tasks: index } = await listTasks(flow, caller, { limit: SCAN_MAX });
  const own = await readTasks(flow, index.filter((row) => row.status !== "CLOSED").map((row) => row.taskId), (task) => task.developerId === me && isOpen(task));
  const seen = new Set(own.map((task) => task.taskId));
  const involvedIds = (await involvedTaskIds(flow, caller.principal)).filter((taskId) => !seen.has(taskId)).slice(0, SCAN_MAX);
  const involved = await readTasks(flow, involvedIds, (task) => task.developerId !== me && isOpen(task));
  return [...own, ...involved];
}

/** The person's recent tasks that they may read, newest first, finished ones too (the newest `SCAN_MAX` of their index, and the tasks they were added to). */
async function recentTasks(flow: TaskFlowDeps, caller: TaskCaller): Promise<TaskRecord[]> {
  const me = caller.principal.personId;
  const { tasks: index } = await listTasks(flow, caller, { limit: SCAN_MAX });
  const own = await readTasks(flow, index.map((row) => row.taskId), (task) => task.developerId === me);
  const seen = new Set(own.map((task) => task.taskId));
  const involved = await readTasks(flow, (await involvedTaskIds(flow, caller.principal)).filter((taskId) => !seen.has(taskId)).slice(0, SCAN_MAX), (task) => task.developerId !== me);
  const all = [...own, ...involved];
  const standings = await Promise.all(all.map((task) => messageStandingOf(flow, caller, task)));
  return all.filter((_, at) => standings[at] !== undefined);
}

/** The words that answer a status question, or undefined when its words name none of the person's recent tasks (or reading them fails: the message then goes on as it always did). */
async function statusAnswer(flow: TaskFlowDeps, caller: TaskCaller, text: string): Promise<string | undefined> {
  try { return statusAnswerOf(text, await recentTasks(flow, caller)); } catch { return undefined; }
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
  const candidates = await candidateTasks(flow, caller);
  if (input.inThread) return await inThread(deps, deployed, flow, caller, candidates, input);
  // G1205-248: "What's the status of my X task?" is a question about a task, answered from the task the words name among the person's recent ones, running or finished; it is never saved as a message. Words that name no task go on as before.
  const status = isStatusQuestion(input.text) ? await statusAnswer(flow, caller, input.text) : undefined;
  if (status !== undefined) return { outcome: "words", words: status };
  return await atTop(flow, deployed, caller, await messageable(flow, caller, candidates.filter(isRunning)), input);
}

/** Whether the task remembers this very thread of this direct message as its card's. */
async function remembersThread(flow: TaskFlowDeps, companyId: string, task: TaskRecord, conversation: ChatDirectMessage["conversation"]): Promise<boolean> {
  const here = (await readTaskThread(flow.store, companyId, typeof task.sessionId === "string" ? task.sessionId : taskSessionId(task.taskId)))?.conversation;
  return here !== undefined && here.channel === conversation.channel && here.tenant === conversation.tenant && here.space === conversation.space && here.thread === conversation.thread;
}

/** A reply in the thread of a task's card Rovara sent in this direct message: the task that remembers this very thread when the person may message it, else words asking which task. */
async function inThread(deps: ChatThreadInputDeps, deployed: DeployedCaller, flow: TaskFlowDeps, caller: TaskCaller, candidates: readonly TaskRecord[], input: ChatDirectMessage): Promise<ChatDirectMessageResult> {
  const { companyId } = deployed.principal;
  for (const task of candidates) {
    if (!(await remembersThread(flow, companyId, task, input.conversation))) continue;
    // The card's task, only when the person may message it; otherwise it is no task's card to them, and nothing names it.
    if ((await messageable(flow, caller, [task])).length === 0) break;
    // Every message in a direct message with Rovara is meant for Rovara (it answers the card's questions, as a mention in a channel does).
    return { outcome: "task", result: await addChatThreadInput(deps, deployed, { taskId: task.taskId, conversation: input.conversation, actor: input.actor, messageId: input.messageId, text: input.text, mention: true, smallTalk: false }) };
  }
  const running = await messageable(flow, caller, candidates.filter(isRunning));
  return { outcome: "words", words: running.length > 1 ? manyRunningWords(running.map((task) => task.title)) : DIRECT_MESSAGE_WORDS.which };
}

/** The tasks this person may message (the owner rule, read live), in the order given: only these are ever routed to or named in words. */
async function messageable(flow: TaskFlowDeps, caller: TaskCaller, tasks: readonly TaskRecord[]): Promise<TaskRecord[]> {
  const standings: (Awaited<ReturnType<typeof messageStandingOf>>)[] = [];
  for (let at = 0; at < tasks.length; at += READ_BATCH) standings.push(...await Promise.all(tasks.slice(at, at + READ_BATCH).map((task) => messageStandingOf(flow, caller, task))));
  return tasks.filter((_, at) => standings[at]?.authority === "owner");
}

/**
 * A message at the top of the direct message: it goes to the one running task the person may message, when there is exactly one. With several, Rovara asks which task and names (up to five of) them, never a task the
 * person may not message; with none, the fixed words that there is no task, which say nothing of a task the person may not message.
 */
async function atTop(flow: TaskFlowDeps, deployed: DeployedCaller, caller: TaskCaller, allowed: readonly TaskRecord[], input: ChatDirectMessage): Promise<ChatDirectMessageResult> {
  if (allowed.length === 0) return { outcome: "words", words: DIRECT_MESSAGE_WORDS.none };
  if (allowed.length > 1) return { outcome: "words", words: manyRunningWords(allowed.map((task) => task.title)) };
  return { outcome: "task", result: await sendToTask(flow, deployed, caller, allowed[0]!, input) };
}

/** A message at the top of the direct message, for the one running task the person may message: the same rule (asked again, with its fence) and path as every message to a task. */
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
