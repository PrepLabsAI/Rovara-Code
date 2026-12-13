// Which Slack interactivity requests the Slack Lambda's entry (slack-ack-handler.ts) may acknowledge before loading the whole ingress (COLDSTART-1208, the follow-up of #2005 for buttons): a press of a task button that opens
// no form, and a press of a Quick, Full or Just answer choice button (`agentx_workflow_path_*`), which records the choice in DynamoDB and so used to keep Slack waiting. Kept free of imports from ./lambda.js (values), @agentx/contracts and any module that reaches them, as slack-signing.ts is: tests/contract/slack-ack-handler.test.ts measures the entry's module graph.
// The ids below are the registry's button ids written out by hand (contracts' TASK_ACTION_IDS, `rovara_task:<id>`), because the entry cannot import them; tests/contract/slack-ack-presses.test.ts pins the list to the contracts
// (`taskActionOfButtonId` with `pressedOf().dialog === false`), so a new action fails CI until it is added here or left out on purpose. The three choice button ids are pinned the same way to the contracts' `WORKFLOW_PATH_*_ACTION`
// constants (and to every `agentx_workflow_path_` id the contracts export).
import type { HttpApiV2Event } from "./lambda.js";

/** The `rovara_task:` button ids of the registry, each of which opens no form unless the press says it does (its value carries `n`, see `isNoFormPress`). */
export const NO_FORM_TASK_BUTTON_IDS: ReadonlySet<string> = new Set([
  "plan.approve", "plan.approve-anyway", "hold.release", "plan.request-changes", "plan.reject", "step.retry", "work.send-back", "findings.resolve",
  "feedback.fix", "feedback.dismiss", "feedback.answer", "feedback.retry-review", "pull-request.keep",
  "task.close", "task.stop", "task.merge", "task.continue", "task.review", "task.retry-reviews", "pull-request.open", "task.answer",
  "people.view", "people.add", "people.set-role", "people.take-ownership", "task.remind-admins", "design.first", "task.keep-going",
  "prompt_check.edit", "prompt_check.delete", "prompt_check.add",
].map((id) => `rovara_task:${id}`));

/**
 * The Quick, Full and Just answer buttons of a waiting request's card (contracts' WORKFLOW_PATH_QUICK_ACTION, WORKFLOW_PATH_FULL_ACTION, WORKFLOW_PATH_ANSWER_ACTION), written out by hand. None opens a form; the press
 * records the requester's choice (one conditional write in the choice store: only one choice wins per task, a second press is told it was already chosen) and the copy of the entry does that, then replaces the card.
 */
export const WORKFLOW_CHOICE_BUTTON_IDS: ReadonlySet<string> = new Set(["agentx_workflow_path_quick", "agentx_workflow_path_full", "agentx_workflow_path_answer"]);

/**
 * True for a form-encoded interactivity body that is one `block_actions` press of a button on the lists whose value does not ask for a form (a task button's value carries no `n`; a choice button's value is an object naming its
 * choice, `{"choiceId": ...}`, which the copy reads strictly). Anything else (a form's submission, a slash command, `/rovara`, several actions, a button
 * with `n` in its value or one this release does not know, a body that cannot be read) is false and goes to the whole ingress. The whole ingress checks the press again (`earlyPressOf`, slack-task-actions.ts), so a press this lets
 * through that the strict reading refuses is still taken by the full path, only later.
 */
export function isNoFormPress(rawBody: string): boolean {
  try {
    const payload: unknown = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "");
    if (typeof payload !== "object" || payload === null || (payload as { type?: unknown }).type !== "block_actions") return false;
    const actions = (payload as { actions?: unknown }).actions;
    if (!Array.isArray(actions) || actions.length !== 1) return false;
    const action = actions[0] as { action_id?: unknown; value?: unknown } | null;
    if (typeof action !== "object" || action === null || typeof action.action_id !== "string" || typeof action.value !== "string") return false;
    const choice = WORKFLOW_CHOICE_BUTTON_IDS.has(action.action_id);
    if (!choice && !NO_FORM_TASK_BUTTON_IDS.has(action.action_id)) return false;
    const value: unknown = JSON.parse(action.value);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    return choice ? typeof (value as { choiceId?: unknown }).choiceId === "string" : !("n" in value);
  } catch { return false; }
}

/**
 * A signed task button press the entry acknowledged and handed to an asynchronous invoke of the same Lambda. The request is carried as API Gateway sent it, so its signature is checked again; `ackedAt` is when the entry took it
 * (epoch ms), the time the copy checks the signature against and the press's `requestStartedAt` (`validSignatureAtAck`, slack-signing.ts). `takenAt` is added by the copy's own entry when it starts, so the copy's deadline counts
 * from its own start and not from the ack (the asynchronous wait does not use up the Lambda's ten seconds).
 */
export interface HandedOffSlackPress { source: "agentx.slack-ack"; kind: "interaction"; event: HttpApiV2Event; ackedAt: number; takenAt?: number }

export function isHandedOffSlackPress(event: unknown): event is HandedOffSlackPress {
  const value = event as (Partial<HandedOffSlackPress> & { requestContext?: unknown }) | null;
  return typeof value === "object" && value !== null && value.source === "agentx.slack-ack" && value.kind === "interaction" && value.requestContext === undefined
    && typeof value.event === "object" && value.event !== null && typeof value.ackedAt === "number" && Number.isFinite(value.ackedAt);
}

/**
 * A signed Slack event the entry acknowledged and handed to an asynchronous invoke of the same Lambda. The request is carried as API Gateway sent it, so its signature is checked again, against `ackedAt` (epoch ms, when the
 * entry took it and checked the signature, `validSignatureAtAck` in slack-signing.ts) and not against now: a copy that ran after Slack's five minutes is not lost, and Slack will not send the event again once the entry answered 200.
 */
export interface HandedOffSlackEvent { source: "agentx.slack-ack"; kind: "event"; event: HttpApiV2Event; ackedAt: number }

/** Recognised only without a `requestContext`, which API Gateway always adds, and only with an ack time: a request from outside is never taken for a hand-off, so its own fields never choose the time its signature is checked at. */
export function isHandedOffSlackEvent(event: unknown): event is HandedOffSlackEvent {
  const value = event as (Partial<HandedOffSlackEvent> & { requestContext?: unknown }) | null;
  return typeof value === "object" && value !== null && value.source === "agentx.slack-ack" && value.kind === "event" && value.requestContext === undefined
    && typeof value.event === "object" && value.event !== null && typeof value.ackedAt === "number" && Number.isFinite(value.ackedAt);
}
