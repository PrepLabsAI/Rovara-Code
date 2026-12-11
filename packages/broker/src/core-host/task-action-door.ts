// ONE-PLAN 1210 (Code API 1.46): `POST /v1/dev/tasks/{taskId}/actions/{actionId}` `{ requestId, version?, confirmed?, confirmDigest?, values? }`, the task view's ONE action door: what a button of the view sends back. Cloud posts each press here and turns "route not found" into 501, so
// without this route Approve, Merge, Retry, Keep going and Close cannot work from the task page.
//
// This file is the route's wire: the body, the answers and their words. Who may act, the stale-view fence and the one call into the move are the registry's and the host's (`task-action-routes.ts` `taskDoor`, `core/task-actions`); nothing is
// decided here, and nothing is widened: a caller who may not act gets the refusal the move's old route gives (the same code, reason and `writes`).
//   - 200 `{ view }`: the move was made (or is the same press made before: a double press acts once); the view is the task as it now stands for this reader. `{}` when it cannot be read again, and for the plan's three decisions (`PAGE_READS_ITS_VIEW`),
//     whose page reads the view itself right after: building the whole view again (the standing, the money, the card) was most of what Approve cost after the decision was made.
//   - 200 `{ confirm, confirmDigest }`: the move waits for the person's yes (nothing was done); press again with `confirmed: true` and that `confirmDigest`: the yes is to THAT confirm.
//   - 409 TASK_ACTION_STALE with `confirm` and `confirmDigest`: the confirm the person said yes to is not the one Code shows now (a merge's heads moved); nothing was done, the new confirm is here.
//   - 409 TASK_ACTION_STALE with `version`: the task is no longer at the `version` the person saw (nothing was done).
//   - TASK_ACTION_NEEDS_INPUT, reason `needs_input`: a plan decision (`plan.approve`, `plan.request-changes`, `plan.reject`) or `task.merge` was pressed with no `version`; the yes must name the view it is to (nothing was done).
//   - 404 NOT_FOUND, reason `unknown_action`: Code has no such action (words that are not the missing route's, which Cloud reads as "not served").
//   - 400 CONFIG_INVALID, reason `link_action`: the id names a link (an `href`), which is opened and never posted.
//   - every other refusal: the registry's own code, reason and `writes`.
import { TaskActionPressRequestSchema } from "@preplabsai/rovara-code-api";
import { AgentXError, TASK_ACTION_IDS, TaskViewActionIdSchema, agentXError, errorBody, notAllowedWords, routeNotServed, type TaskActionRefusalReason, type TaskView, type TaskViewAction } from "@agentx/contracts";
import { parseBody } from "../core/task-flow/owner-round.js";
import type { BrokerResponse } from "../handler.js";
import type { CompanyMembership, DeployedCaller } from "./dev-routes.js";
import type { TaskDoorAnswer, TaskDoorPress } from "./task-action-routes.js";

/** The door's path (a POST only): the task, and the id of the action the view offered. */
export const TASK_ACTION_DOOR_PATH = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/actions\/([a-z][a-z0-9_.-]{0,63})$/u;

/** One press of the door by one person (`task-action-routes.ts` `taskDoor`, mounted per company). */
export type TaskActionDoor = (membership: CompanyMembership, caller: DeployedCaller, press: TaskDoorPress) => Promise<TaskDoorAnswer>;

/** The words of a stale view and of an id Code does not know (a client picks its own by `code` and `reason`, never by these). */
export const DOOR_WORDS = {
  stale: "This task has moved on. Refresh to see where it stands.",
  confirmChanged: "What you were asked to confirm has changed. Read it again.",
  unknownAction: "Rovara doesn't know that action.",
  linkAction: "That is a link. Open it instead of pressing it.",
  notServed: "That is not on the core engine on this install yet.",
} as const;

/** What each refusal of the registry says, in fixed words. */
const REFUSAL_WORDS: Readonly<Record<TaskActionRefusalReason, string>> = {
  not_linked: "Your chat account is not linked to Rovara.",
  not_found: "There is no such task of yours.",
  // `not_yours` says the move's own words (`notAllowedWords`), the table every surface reads; this is only the fallback.
  not_yours: notAllowedWords(),
  not_offered: "That isn't available on this task now.",
  stale: DOOR_WORDS.stale,
  busy: "Rovara is busy with this task. Try again in a moment.",
  over_limit: "This task has no room left under its limit.",
  needs_web: "That is done on the Rovara website.",
  needs_input: "Rovara needs more from you before it can do that.",
  closed: "This task is closed.",
  unavailable: "Rovara couldn't do that just now. Check the task before trying again.",
};

/** A view that cannot be read is no link; a person with no standing on the task hears that there is no such task. */
const rethrowNotFound = (error: unknown): never[] => {
  if (error instanceof AgentXError && error.code === "TASK_NOT_FOUND") throw error;
  return [];
};
const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const KNOWN: ReadonlySet<string> = new Set(TASK_ACTION_IDS);
/** The moves whose answer carries no view: the plan's three decisions. The page that pressed them reads the view itself next (it polls it), and the answer's `view` is optional in the route's contract. */
const PAGE_READS_ITS_VIEW: ReadonlySet<string> = new Set(["plan.approve", "plan.request-changes", "plan.reject"]);

export interface TaskActionDoorInput {
  /** The request's JSON body (judged here by the route's own schema: strict). */
  body: unknown;
  taskId: string;
  actionId: string;
  door: TaskActionDoor;
  membership: CompanyMembership;
  caller: DeployedCaller;
  /** The actions the reader's view carries now (asked only for an id the registry does not know, to tell a link from an unknown id). */
  viewActions(): Promise<TaskViewAction[]>;
  /** The view as it is now for this reader (asked only after a move was made). */
  view(): Promise<TaskView>;
}

export async function taskActionDoorAnswer(input: TaskActionDoorInput): Promise<BrokerResponse> {
  const body = parseBody(TaskActionPressRequestSchema, input.body);
  // The id: an action the registry knows is pressed; any other is a link of the view (never posted) or unknown.
  if (!TaskViewActionIdSchema.safeParse(input.actionId).success || !KNOWN.has(input.actionId)) {
    const link = (await input.viewActions().catch(rethrowNotFound)).some((action) => action.id === input.actionId && action.href !== undefined);
    throw link ? agentXError("CONFIG_INVALID", DOOR_WORDS.linkAction, { reason: "link_action", writes: "none" }) : agentXError("NOT_FOUND", DOOR_WORDS.unknownAction, { reason: "unknown_action", writes: "none" });
  }
  const answer = await input.door(input.membership, input.caller, { taskId: input.taskId, actionId: input.actionId, requestId: body.requestId, version: body.version, confirmed: body.confirmed, confirmDigest: body.confirmDigest, values: body.values });
  switch (answer.kind) {
    case "not_served": throw routeNotServed(DOOR_WORDS.notServed);
    case "moved": return json(409, { error: { ...errorBody(agentXError("TASK_ACTION_STALE", DOOR_WORDS.stale, { reason: "stale", writes: "none" })).error, version: answer.version } });
    case "confirm": return json(200, { confirm: answer.words, confirmDigest: answer.digest, confirmLines: answer.lines });
    case "confirm_changed": return json(409, { error: errorBody(agentXError("TASK_ACTION_STALE", DOOR_WORDS.confirmChanged, { reason: "stale", writes: "none" })).error, confirm: answer.words, confirmDigest: answer.digest, confirmLines: answer.lines });
    case "result": {
      const { result } = answer;
      if (result.status === "refused") throw agentXError(result.code, result.said ?? (result.reason === "not_yours" ? notAllowedWords(input.actionId) : REFUSAL_WORDS[result.reason]), { reason: result.reason, writes: result.writes });
      // Made (or the same press made before). The view is read again; a view that cannot be read leaves the press as an empty answer: the page reads the view itself.
      if (PAGE_READS_ITS_VIEW.has(input.actionId)) return json(200, {});
      return json(200, await input.view().then((view) => ({ view }), () => ({})));
    }
  }
}
