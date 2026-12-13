// JOURNEY-CODE (J3): "Raise the limit and continue", the registry's move for a workflow task that stopped at its own spending limit. The question was only a decision card ("Keep going?", `core-host/keep-going-card.ts`) that the new task page
// never drew, so the stop read "Waiting for the task owner" with no button. This is the card's own call (`allowKeepGoing`: adds half the task's ceiling, at least $5, once per stop, and runs the stopped step again), pressed by the task's owner or
// a co-owner, with the amount on a confirm they must tick. Offered only while there is room under the company's per-task maximum (the card's `no_room` and `unreadable` are Close-only), and never on a task with no workflow (that task's move is
// `task.continue`). Nothing here widens who may add money: the owner rule is the registry's, the amount and the maximum are `keepGoingRoomOf`'s.
import { agentXError, type ActionBinding, type ConfirmLines, type InputField, type TaskActionRisk } from "@agentx/contracts";
import { allowKeepGoing } from "../../task-flow/keep-going-more.js";
import { keepGoingRoomOf, waitsForKeepGoing } from "../../task-flow/keep-going.js";
import type { TaskRecord } from "../../task-flow/records.js";
import type { ActionCaller, ActionEnv, Description, PressContext, Performed } from "../types.js";
import { textOf } from "./values.js";
import { taskIsOpen } from "./moves.js";

export const keepGoingRisk = (): TaskActionRisk => "money";

const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;

/** Offered while the task waits on the "Keep going?" stop and the company's maximum leaves room to add. A card for no one in particular (no deps) and a limit or maximum that cannot be read offer nothing. */
export async function keepGoingWhen(env: ActionEnv, task: TaskRecord): Promise<ActionBinding | undefined> {
  if (!taskIsOpen(task) || task.workflow === undefined || !waitsForKeepGoing(task) || env.deps === undefined) return undefined;
  const room = await keepGoingRoomOf(env.deps, task).catch(() => undefined);
  return room?.kind === "room" ? { revision: task.workflow.revision } : undefined;
}

export async function describeKeepGoing(env: ActionEnv, _caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const room = await keepGoingRoomOf(env.deps, task);
  if (room.kind !== "room") throw agentXError("TASK_ACTION_NOT_OFFERED", "there is no room under the company's limit for this task", { reason: "over_limit", writes: "none" });
  const { moreMicros, limitMicros } = room.more;
  const newLimit = limitMicros + moreMicros;
  const line = `Raise the limit by ${dollars(moreMicros)} to ${dollars(newLimit)}`;
  const field: InputField = { kind: "choice", id: "limit_ack", label: "New limit", required: true, checkbox: true, heading: "This task reached its limit:", lines: [`The limit is ${dollars(limitMicros)} now.`], options: [{ value: String(moreMicros), label: line }] };
  const confirm: ConfirmLines = {
    title: "Raise the limit and continue",
    lines: [`The task's limit goes from ${dollars(limitMicros)} to ${dollars(newLimit)}.`, "Rovara runs the stopped step again and carries on until the task finishes or reaches the new limit."],
    button: "Raise the limit and continue", danger: false,
  };
  return { spec: { fields: [field] }, confirm, bound: { more: moreMicros, limit: limitMicros } };
}

export async function performKeepGoing(ctx: PressContext): Promise<Performed> {
  const room = await keepGoingRoomOf(ctx.deps, ctx.task);
  if (room.kind !== "room" || !waitsForKeepGoing(ctx.task)) throw agentXError("TASK_ACTION_NOT_OFFERED", "this task is not waiting to be raised", { reason: "not_offered", writes: "none" });
  // The amount the person ticked is the one they were shown; a limit that moved since is stale, never a different amount.
  if (textOf(ctx.values, "limit_ack") !== String(room.more.moreMicros)) throw agentXError("TASK_ACTION_NEEDS_INPUT", "accept the new limit first", { reason: "needs_input", writes: "none" });
  const personId = ctx.caller.principal.personId;
  await allowKeepGoing(ctx.deps, ctx.task.taskId, { personId, answeredAs: ctx.task.developerId === personId ? "task_owner" : "task_co_owner" });
  return { status: "started" };
}
