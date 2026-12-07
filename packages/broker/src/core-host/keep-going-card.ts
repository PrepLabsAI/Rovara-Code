// The card "Keep going?" and the plan card's owner-or-admin line, on the deployed core (owner decisions 2026-12-03 and 2026-12-06). Kept apart from `deployed-decisions.ts`, which lists the cards and performs them.
import { createHash } from "node:crypto";
import { planNeedsAdmin, type OrgRole, type Principal } from "@agentx/contracts";
import { refusalOf } from "../core/decisions/performer.js";
import type { DecisionItem } from "../core/decisions/project.js";
import { taskOpenPath } from "../core/decisions/open-path.js";
import type { PerformInput, PerformOutcome } from "../core/decisions/routes.js";
import { closeTask } from "../core/task-flow/close.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { keepGoingRoomOf, waitsForKeepGoing, type KeepGoingRoom } from "../core/task-flow/keep-going.js";
import { allowKeepGoing } from "../core/task-flow/keep-going-more.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import type { KeepGoingFacts } from "../core/task-view/blocked-why.js";

/** The plan card's line for a plan whose up-to figure is above $25: only a company owner or admin approves it, and `viewerMay` says whether the person the card is drawn for is one. Nothing for a plan any approver may approve. */
export function needsAdminOf(estimateHighUsd: unknown, role: OrgRole): { needsAdmin?: { viewerMay: boolean } } {
  return planNeedsAdmin(typeof estimateHighUsd === "number" ? estimateHighUsd : undefined) ? { needsAdmin: { viewerMay: role === "owner" || role === "admin" } } : {};
}

/**
 * What a task paused at its limit can be told, read the same way for the card, the task read and the "Needs you" line: `{answerer}` when an amount can be added, `no_room` when the company's per-task maximum leaves none (D4: nobody goes
 * past it), `unknown` when the task's limit or the maximum could not be read just now (said so, never as "no room"). Undefined for a task that does not wait on the card.
 */
export async function keepGoingFactsOf(deps: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd" | "taskSpendUsd">, task: TaskRecord): Promise<KeepGoingFacts | undefined> {
  if (!waitsForKeepGoing(task)) return undefined;
  const room = await keepGoingRoomOf(deps, task).catch((): { kind: "unknown" } => ({ kind: "unknown" }));
  return room.kind === "room" ? { answerer: room.more.answerer } : room.kind === "no_room" ? "no_room" : "unknown";
}

/**
 * The card of a task that stopped at its limit: "Keep going? This task reached its limit. Add $X more?". Undefined when the task does not wait on it. When the company's per-task maximum leaves no room to add (D4: nobody goes past it),
 * the card is still drawn, with `noRoom` and only Close: "This task is at the company's limit for one task." When the task's limit or the maximum could not be read just now, it is drawn with `unreadable` (Close, and opening the task
 * checks again): never as "no room". `revealMoney` is asked only once the card exists: whether this viewer sees dollars.
 */
export async function keepGoingCardItem(deps: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd" | "taskSpendUsd">, task: TaskRecord, revealMoney: () => Promise<boolean>): Promise<DecisionItem | undefined> {
  if (!waitsForKeepGoing(task) || task.workflow === undefined) return undefined;
  const room = await keepGoingRoomOf(deps, task);
  const more = room.kind === "room" ? room.more : undefined;
  const contentVersion = `keep-going:${String(task.workflow.revision)}:${more === undefined ? room.kind : String(more.moreMicros)}`;
  return {
    revealMoney: await revealMoney(),
    subjectId: task.taskId, taskId: task.taskId, project: task.project, title: task.title, createdAt: task.workflow.updatedAt, contentVersion,
    binding: { revision: task.workflow.revision, artifactDigest: createHash("sha256").update(`${task.taskId}\n${contentVersion}`).digest("hex") }, openPath: taskOpenPath(task),
    kind: "approve_spend", amountUsd: (more?.moreMicros ?? 0) / 1_000_000, scopeLabel: "task limit",
    keepGoing: keepGoingFigures(room),
  };
}

/** The card's `keepGoing` member: the amount and the limit and maximum it is held to, or `noRoom` / `unreadable` with whatever figures are known (a card with no amount to add). */
function keepGoingFigures(room: KeepGoingRoom): NonNullable<Extract<DecisionItem, { kind: "approve_spend" }>["keepGoing"]> {
  const usdOf = (micros: number | undefined): number | undefined => (micros === undefined ? undefined : micros / 1_000_000);
  const limitUsd = usdOf(room.kind === "room" ? room.more.limitMicros : room.kind === "no_room" ? room.limitMicros : undefined);
  const maxUsd = usdOf(room.kind === "room" ? room.more.companyMaxMicros : room.kind === "no_room" ? room.companyMaxMicros : undefined);
  const known = { ...(limitUsd === undefined ? {} : { limitUsd }), ...(maxUsd === undefined ? {} : { companyMaxUsd: maxUsd }) };
  if (room.kind === "room") return { moreUsd: room.more.moreMicros / 1_000_000, answerer: room.more.answerer, ...known };
  return { moreUsd: 0, answerer: "task_owner", ...(room.kind === "unknown" ? { unreadable: true } : { noRoom: true }), ...known };
}

type Act<Caller> = (caller: Caller, input: PerformInput) => Promise<PerformOutcome>;

/**
 * What approving and closing that card do: Keep going adds the amount to the task's limit and runs the stopped step again; Close task ends the task. Only a person who may decide the task's plan (its live owner, a member with the
 * project grant: `ownTask`) acts on it, with any amount up to the company's per-task maximum; nobody else does, an admin included (D4: no admin path). A card drawn at another revision than the task is blocked at is stale.
 */
export function keepGoingCardActs<Caller extends { principal: Principal }>(input: {
  deps: TaskFlowDeps; companyId: string; ownTask: (principal: Principal, taskId: string | undefined) => Promise<TaskRecord | undefined>; personOf: (caller: Caller) => string | undefined;
}): { approve: Act<Caller>; reject: Act<Caller> } {
  const act = (outcome: "approve" | "reject"): Act<Caller> => async (caller, performed) => {
    const personId = input.personOf(caller), { item } = performed;
    if (personId === undefined || item.kind !== "approve_spend" || item.keepGoing === undefined) return { kind: "refused", reason: "unsupported" };
    // At the company's per-task maximum, or while the limit cannot be read, there is nothing to add (the card has no Keep going): only Close is acted on.
    if (outcome === "approve" && (item.keepGoing.noRoom === true || item.keepGoing.unreadable === true)) return { kind: "refused", reason: "unsupported" };
    const task = await input.ownTask(caller.principal, item.taskId);
    if (task === undefined) return { kind: "refused", reason: "forbidden" };
    if (!waitsForKeepGoing(task) || item.binding === undefined || task.workflow?.revision !== item.binding.revision) return { kind: "refused", reason: "stale" };
    try {
      if (outcome === "approve") await allowKeepGoing(input.deps, task.taskId, { personId, answeredAs: task.developerId === personId ? "task_owner" : "task_co_owner" });
      else await closeTask(input.deps, { principal: caller.principal, client: "app" }, task.taskId);
    } catch (error) {
      const reason = refusalOf(error);
      if (reason === undefined) throw error;
      return { kind: "refused", reason };
    }
    return { kind: "done" };
  };
  return { approve: act("approve"), reject: act("reject") };
}
