// CONNECTORS J5 (owner decision 2026-12-13, reversing D4): a plan or a decision can be made FROM a ticket's comment (Linear and Jira), like the Slack experience: approve, reject, ask for changes, answer a question, merge, stop. It is a PRESS
// of the SAME action door the web and Slack use (`CoreTaskEntry.taskActions` and `taskAction`), so every rule is Code's, in one place: who the person is (their linked ticket account, read live), that the tenant is the company's, what they may
// do now, the revision and digest they were shown, the step-up rules (a setup-change or sign-up plan is approved on its card only; a merge goes through the merge core), and the recorded decision. There is no second approval path here.
//
// This file does only what a surface does: it reads one comment as a request, asks the door what is offered NOW, describes the move (the form and the confirm Code builds), fills the form's one text field from the comment, presses with the
// binding the door offered, and says what the door answered in the door's own words. Nothing in the comment decides anything: a comment that is not exactly a command is an ordinary message (the caller's message path).
//
// The grammar is one word at the start of the comment, then optional text:
//   approve [confirm]      plan.approve (a plan), task.merge (a merge waiting): whichever the task offers now
//   reject [reason]        plan.reject            changes: <text>  or  request changes: <text>    plan.request-changes
//   merge [confirm]        task.merge             stop    task.stop         answer: <text>   task.answer
// A move whose confirm says "this cannot be taken back" is made only when the comment says `confirm` after the word: the confirm lines are posted first and the digest the door gave is the one pressed.
import { ACTION_WORDS, type ActionOffer, type ActionResult, type ActionDescription, type ActionValues, type InputField, type TaskActionId, type TaskActionRefusalReason, type TaskActionWrites } from "@agentx/contracts";
import { taskActionRefusalWords } from "../../plugins/channel/slack/task-actions.js";

export type TicketCommand = { id: TaskActionId; note?: string; confirm: boolean };

const WORDS: ReadonlyArray<{ re: RegExp; id: TaskActionId; text?: "optional" | "required" }> = [
  { re: /^approve\b/iu, id: "plan.approve" },
  { re: /^reject\b/iu, id: "plan.reject", text: "optional" },
  { re: /^(?:request )?changes\s*:/iu, id: "plan.request-changes", text: "required" },
  { re: /^merge\b/iu, id: "task.merge" },
  { re: /^stop\b/iu, id: "task.stop" },
  { re: /^answer\s*:/iu, id: "task.answer", text: "required" },
];

/** The command a comment is, or undefined for an ordinary message. Only the comment's first line is read; the rest is the note. */
export function parseTicketCommand(text: string): TicketCommand | undefined {
  const clean = text.replace(/\r\n/gu, "\n").trim();
  for (const entry of WORDS) {
    const match = entry.re.exec(clean);
    if (match === null) continue;
    const rest = clean.slice(match[0].length).replace(/^[\s:,.-]+/u, "").trim();
    const confirm = /(^|\s)confirm[.!]?\s*$/iu.test(rest) || (entry.text === undefined && /^confirm[.!]?$/iu.test(rest));
    const note = confirm ? rest.replace(/(^|\s)confirm[.!]?\s*$/iu, "").trim() : rest;
    if (entry.text === undefined && note !== "") return undefined;
    if (entry.text === "required" && note === "") return { id: entry.id, confirm };
    return { id: entry.id, ...(note === "" ? {} : { note }), confirm };
  }
  return undefined;
}

/** What the door is (the same two methods Slack's press calls). */
export interface TicketPressDoor {
  /** `place`: where the comment was written (the ticket as a chat thread), so the offers are the ones this press will make (a plan's Approve is one only for a chat's plan host). */
  taskActions(caller: PressCaller, taskId: string, place?: { conversation: PressInput["conversation"]; actor: PressInput["actor"] }): Promise<ActionOffer[] | undefined>;
  taskAction(caller: PressCaller, input: PressInput): Promise<{ mode: "describe"; description: ActionDescription } | { mode: "perform"; result: ActionResult }>;
}
export interface PressCaller { developerId: string; sessionId: string; name: string }
export interface PressInput {
  mode: "describe" | "perform"; actionId: string; taskId: string; binding: unknown; values?: ActionValues | undefined; confirmDigest?: string | undefined; requestKey?: string;
  conversation: { channel: string; tenant: string; space: string; thread: string }; actor: { channel: string; tenant: string; userId: string };
}

export interface TicketPressInput {
  /** The source ("linear", "jira") and its tenant (the workspace or site). */
  connector: string; tenant: string;
  /** The ticket account that wrote the comment (the tool's own id; never an email or a name). */
  accountId: string;
  taskId: string;
  /** The ticket (its key and the project key as the tool names them), for the place the door binds the press to. */
  ticket: { key: string; container: string };
  /** The tool's own id of the comment: one comment is one press, whatever copy of the delivery arrives. */
  commentId: string;
  text: string;
  /** The person this account is in this company, read live, or undefined (nobody linked, or a link the member has not confirmed: then `unconfirmed`). A DECISION is pressed only for a caller whose link the member made or confirmed. */
  caller: PressCaller | undefined;
  /** The account is linked to a member, but by an admin and not yet confirmed by that member: no decision is pressed (intake and attribution still work), and the refusal says so. */
  unconfirmed?: boolean | undefined;
  /** The task's own page, for a move that is made there. */
  taskUrl?: string | undefined;
}

export type TicketPressOutcome =
  | { outcome: "not_a_command" }
  | { outcome: "done" | "started" | "replayed"; said: string }
  | { outcome: "needs_confirm"; said: string }
  | { outcome: "needs_text"; said: string }
  | { outcome: "refused"; said: string; reason: TaskActionRefusalReason | "not_linked" | "not_confirmed" };

/** What a host answers for a comment: the press, or that the ticket has no task (the comment is then nobody's command). */
export type TicketCommentAnswer = TicketPressOutcome | { outcome: "no_task" };

const NEEDS_TEXT = (id: TaskActionId): string => `Say what you want after the word, for example: ${id === "task.answer" ? "answer: your answer" : "changes: what to change"}.`;
/** The lines of a confirm and what to write to go ahead: fixed words and the door's own lines (inert text made by Code), never the comment's. */
const confirmWords = (lines: readonly string[], word: string): string => `${lines.join(" ")} To go ahead, reply "${word} confirm".`.trim();

const NOT_LINKED_WORDS = "Your account in this tool is not linked to a Rovara member, so Rovara did not act on this. An admin can link it in Rovara.";
/** An admin matched this account to a member, but the member has not confirmed it: it may start and attribute work, never decide it. Fixed words. */
export const NOT_CONFIRMED_WORDS = "An admin linked your account in this tool to you, but you have not confirmed it in Rovara, so Rovara did not act on this. Confirm the link in Rovara, then comment again.";

/** A refusal as an outcome, in the door's words (or the tool's own for an account that is not linked). */
function refusedOutcome(reason: TaskActionRefusalReason | "not_linked" | "not_confirmed", writes: TaskActionWrites = "none", actionId?: TaskActionId, said?: string): TicketPressOutcome {
  return { outcome: "refused", reason, said: said ?? (reason === "not_linked" ? NOT_LINKED_WORDS : reason === "not_confirmed" ? NOT_CONFIRMED_WORDS : taskActionRefusalWords(reason, writes, actionId)) };
}

/** The form's values from the comment: the one text field takes its note; a choice takes its initial value; anything that cannot be answered from a comment is done on the task page (Slack's chat press has the same limit). */
function formValuesOf(fields: readonly InputField[], command: TicketCommand, actionId: TaskActionId, taskUrl: string | undefined): ActionValues | TicketPressOutcome {
  const values: ActionValues = {};
  const onPage = (): TicketPressOutcome => refusedOutcome("needs_web", "none", actionId, taskUrl === undefined ? undefined : `${taskActionRefusalWords("needs_web", "none", actionId)} ${taskUrl}`);
  for (const field of fields) {
    if (field.kind === "text" && command.note !== undefined) values[field.id] = command.note.slice(0, field.max);
    else if (field.kind === "text") { if (field.required) return { outcome: "needs_text", said: NEEDS_TEXT(actionId) }; }
    else if (field.kind === "choice" && field.initial !== undefined) values[field.id] = field.initial;
    else if (field.kind !== "choice" || field.required) return onPage();
  }
  return values;
}
const isOutcome = (value: ActionValues | TicketPressOutcome): value is TicketPressOutcome => typeof (value as { outcome?: unknown }).outcome === "string";

/** The offer a command means now: "approve" is the plan's approval, or a merge that waits for one: whichever the task offers, in that order. */
function offerFor(command: TicketCommand, offers: readonly ActionOffer[]): ActionOffer | undefined {
  const candidates: TaskActionId[] = command.id === "plan.approve" ? ["plan.approve", "task.merge"] : [command.id];
  return candidates.map((id) => offers.find((entry) => entry.id === id)).find((entry) => entry !== undefined);
}

/** What the door answered to a press, as an outcome. */
function outcomeOf(result: ActionResult, actionId: TaskActionId): TicketPressOutcome {
  if (result.status === "refused") return refusedOutcome(result.reason, result.writes, actionId, result.said);
  if (result.status === "replayed") return { outcome: "replayed", said: "That was already done." };
  return { outcome: result.status, said: result.said ?? ACTION_WORDS[actionId].done ?? ACTION_WORDS[actionId].label };
}

/** A press from a ticket comment. Never throws on a refusal: every expected answer is an outcome with its words. A fault in the door is the caller's (it retries the delivery). */
export async function pressFromTicketComment(door: TicketPressDoor, input: TicketPressInput): Promise<TicketPressOutcome> {
  const command = parseTicketCommand(input.text);
  if (command === undefined) return { outcome: "not_a_command" };
  if (input.caller === undefined) return refusedOutcome(input.unconfirmed === true ? "not_confirmed" : "not_linked");
  const place = { conversation: { channel: input.connector, tenant: input.tenant, space: input.ticket.container, thread: input.ticket.key }, actor: { channel: input.connector, tenant: input.tenant, userId: input.accountId } };
  const offers = await door.taskActions(input.caller, input.taskId, place);
  if (offers === undefined) return refusedOutcome("not_found");
  const offer = offerFor(command, offers);
  if (offer === undefined) return refusedOutcome("not_offered", "none", command.id);
  const actionId = offer.id;
  const described = await door.taskAction(input.caller, { mode: "describe", actionId, taskId: input.taskId, binding: offer.binding, ...place });
  if (described.mode !== "describe") return refusedOutcome("unavailable");
  const description = described.description;
  if (description.status === "refused") return refusedOutcome(description.reason, "none", actionId, description.said);
  const values = formValuesOf(description.spec.fields, command, actionId, input.taskUrl);
  if (isOutcome(values)) return values;
  // A move that must be confirmed is made only on a comment that confirms it, with the digest the door gave.
  if (description.confirm !== undefined && !command.confirm) return { outcome: "needs_confirm", said: confirmWords([description.confirm.title, ...description.confirm.lines], commandWord(actionId)) };
  const answered = await door.taskAction(input.caller, {
    mode: "perform", actionId, taskId: input.taskId, binding: description.binding, ...(Object.keys(values).length === 0 ? {} : { values }),
    ...(description.confirmDigest === undefined ? {} : { confirmDigest: description.confirmDigest }), requestKey: `ticket:${input.connector}:${input.tenant}:${input.commentId}:${actionId}`, ...place,
  });
  return answered.mode === "perform" ? outcomeOf(answered.result, actionId) : refusedOutcome("unavailable");
}

function commandWord(id: TaskActionId): string {
  return id === "plan.approve" ? "approve" : id === "plan.reject" ? "reject" : id === "task.merge" ? "merge" : id === "task.stop" ? "stop" : id === "task.answer" ? "answer" : "changes";
}
