// RETIRED CARD (UX lane I, 1211). The hosted Slack plan card used to have a second look for some plans: Approve and Request changes buttons named `rovara_decide_*` (HW5b), edited to "Approved in Slack." with no word in the thread. A plan card
// is now ONE card, the task action registry's (`rovara_task:*`, `slack-task-actions.ts`): the same buttons for every plan, the confirm step where a move asks for one, and "Approved by <name>, building now." in the thread for every way of approving.
// A plan the chat cannot decide (a high risk plan, or one whose approvers take no decision made in chat) gets the same card with a link to the task page, never buttons of its own.
//
// What is left here is the answer to a card of the OLD kind that is still in a channel (or a box opened from one): it says, privately, that the card is out of date, and decides nothing and asks nothing of the broker. The interactivity
// Lambda has already verified Slack's signature and that the clicking account is a linked member of the workspace's company before this runs (`slack-interactivity.ts`, `slack-action-classes.ts`).
import { ACTION_PREFIX, CHANGES_CALLBACK, CHANGES_INPUT } from "../plugins/channel/slack/index.js";
import type { SlackActionHandler, SlackBlockAction } from "./slack-interactivity.js";

export const CORE_APPROVE_ACTION = `${ACTION_PREFIX}APPROVE`;
export const CORE_CHANGES_ACTION = `${ACTION_PREFIX}REQUEST_CHANGES`;

/** What a card of the retired kind answers to anyone who presses it. */
export const OUT_OF_DATE_WORDS = "This card is out of date; open the task.";

export interface CorePlanPressDeps {
  /** Says something to the presser only (Slack's response_url). */
  respondEphemeral(responseUrl: string, text: string): Promise<void>;
  log?: (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");

export function corePlanPressHandler(deps: CorePlanPressDeps): SlackActionHandler {
  const log = deps.log ?? (() => undefined);
  return {
    matches: (actionId) => actionId === CORE_APPROVE_ACTION || actionId === CORE_CHANGES_ACTION,
    async handle(action: SlackBlockAction): Promise<void> {
      log("core_plan_press.retired_card", {});
      try { await deps.respondEphemeral(action.responseUrl, OUT_OF_DATE_WORDS); } catch (error) { log("core_plan_press.respond_failed", { errorName: errorName(error) }); }
    },
  };
}

/**
 * The submission of a box opened from a card of the retired kind and still open when this was released: it sends nothing, and the box's one input says the card is out of date. Undefined for any other form.
 */
export function corePlanSubmission(deps: CorePlanPressDeps): (payload: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> {
  const log = deps.log ?? (() => undefined);
  const asRecord = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
  return async (payload) => {
    if (asRecord(payload.view).callback_id !== CHANGES_CALLBACK) return undefined;
    log("core_plan_press.retired_box", {});
    return { response_action: "errors", errors: { [CHANGES_INPUT]: OUT_OF_DATE_WORDS } };
  };
}

/**
 * The seams over the interactivity Lambda's own parts: only the private answer is left. Company mode only (the caller passes nothing otherwise). Kept here, and called on one line, so the interactivity file's line numbers (the company
 * inventory's reviewed sites) do not move.
 */
export function corePlanDepsFrom(input: {
  invokeBroker?(event: Record<string, unknown>, timeoutMs: number): Promise<{ statusCode?: number | undefined; body?: string | undefined }>;
  api?(method: "views.open" | "chat.update", body: unknown, timeoutMs?: number): Promise<void>;
  respondEphemeral(responseUrl: string, text: string): Promise<void>;
  log: (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;
}): CorePlanPressDeps {
  return { respondEphemeral: (responseUrl, text) => input.respondEphemeral(responseUrl, text), log: input.log };
}
