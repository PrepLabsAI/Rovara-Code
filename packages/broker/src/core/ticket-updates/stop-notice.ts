// Fix lane C (1211): what a ticket is told when the task it started from stops, and when it goes on again. The stop is read from the task's own workflow (the same block the Slack thread's stop notice reads) and worded by the
// ONE words module (`core/notifier`: the typed stop's table row through `renderLinearStop`, the limit's fixed words, the status word), so Slack, the web and Linear say the same thing about one stop.
//
// A ticket is a shared place: a stop is worded from its code alone, plus the few parameters that are plain words (a state, a step, a role, a count). The ones that can name a secret, a check, a host, a service or a model
// are dropped (the table then says "a project secret", "A check"), and a spending limit is told by its fixed words, never a figure. The only address is the task's own page.
import { stopReasonWords, legacyWorkflowStopOf, stopOf, stopOfWorkflow, workflowStopOf, type StopParams, type TypedStop, type WorkflowSnapshot } from "@agentx/contracts";
import { renderLinearStop } from "../notifier/ack.js";
import { NEEDS_YOU_SENTENCE } from "../notifier/words.js";
import { plainHttpsLink } from "./text.js";

/** The stop parameters that are plain words, safe for a shared ticket. */
const PLAIN_PARAMS = ["state", "reason", "step", "role", "calls"] as const;

export type Blocked = Pick<WorkflowSnapshot, "state" | "blockReason" | "blockStop" | "stop">;

export type TicketStop =
  | { kind: "typed"; stop: TypedStop }
  | { kind: "limit"; words: string }
  | { kind: "needs_you" };

/** The stop of a blocked workflow as a ticket may hear it, or undefined when the workflow is not blocked (or not any more). */
export function ticketStopOf(workflow: Blocked | undefined): TicketStop | undefined {
  if (workflow === undefined || workflow.state !== "BLOCKED") return undefined;
  // B3: the one stop of the block (`stopOfWorkflow`): the typed stop written there, or the typed stop its stop reason renders as (a company limit, the emergency stop, a moved price), so the ticket says what the task page and Slack say.
  const typed = stopOfWorkflow(workflow);
  if (typed !== undefined) {
    const params: StopParams = Object.fromEntries(PLAIN_PARAMS.flatMap((name) => (typed.params[name] === undefined ? [] : [[name, typed.params[name]] as const])));
    return { kind: "typed", stop: stopOf(typed.code, params, typed.incidentRef === undefined ? {} : { incidentRef: typed.incidentRef }) };
  }
  // The task's own limit (the "Keep going?" decision) is no typed stop: its fixed words.
  const limit = workflowStopOf(workflow) ?? legacyWorkflowStopOf(workflow);
  if (limit !== undefined) return { kind: "limit", words: stopReasonWords(limit.limit) };
  return { kind: "needs_you" };
}

const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();

/**
 * The ticket's words for a stop: the typed stop's sentence with its action and the task's page (for a person Rovara does not know yet, the cause alone: the page is no use to them); a limit's fixed words; or the one
 * "needs you" sentence; each followed by the task's page when there is one.
 */
export function ticketStopText(found: TicketStop, taskUrl: string | undefined): string {
  const page = taskUrl === undefined ? undefined : plainHttpsLink(taskUrl);
  if (found.kind === "typed") {
    const notLinked = found.stop.code === "ACCOUNT_NOT_LINKED";
    const activity = renderLinearStop(found.stop, { linkUrl: notLinked ? undefined : page });
    return oneLine(activity.type === "error" ? activity.body : found.stop.cause);
  }
  const words = found.kind === "limit" ? found.words : NEEDS_YOU_SENTENCE;
  return page === undefined ? oneLine(words) : `${oneLine(words)}\nOpen the task: ${page}`;
}

/** What identifies the stop a ticket was told of, so the same stop committed again is not told twice and a different one is: the typed code, the limit, or the generic block. Undefined when the workflow is not blocked. */
export function ticketStopIdOf(workflow: Blocked | undefined): string | undefined {
  const found = ticketStopOf(workflow);
  return found === undefined ? undefined : found.kind === "typed" ? `typed:${found.stop.code}` : found.kind;
}
