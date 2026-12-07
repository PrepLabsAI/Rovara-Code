// The card "Keep going?" and the plan card's owner-or-admin line, on the deployed core (owner decisions 2026-12-03 and 2026-12-06). Kept apart from `deployed-decisions.ts`, which lists the cards and performs them.
import { createHash } from "node:crypto";
import { planNeedsAdmin, type OrgRole, type Principal } from "@agentx/contracts";
import { refusalOf } from "../core/decisions/performer.js";
import type { DecisionItem } from "../core/decisions/project.js";
import { taskOpenPath } from "../core/decisions/open-path.js";
import type { PerformInput, PerformOutcome } from "../core/decisions/routes.js";
import { closeTask } from "../core/task-flow/close.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { keepGoingOf, waitsForKeepGoing } from "../core/task-flow/keep-going.js";
import { allowKeepGoing } from "../core/task-flow/keep-going-more.js";
import type { TaskRecord } from "../core/task-flow/records.js";

/** The plan card's line for a plan whose up-to figure is above $25: only a company owner or admin approves it, and `viewerMay` says whether the person the card is drawn for is one. Nothing for a plan any approver may approve. */
export function needsAdminOf(estimateHighUsd: unknown, role: OrgRole): { needsAdmin?: { viewerMay: boolean } } {
  return planNeedsAdmin(typeof estimateHighUsd === "number" ? estimateHighUsd : undefined) ? { needsAdmin: { viewerMay: role === "owner" || role === "admin" } } : {};
}

/**
 * The card of a task that stopped at its limit: "Keep going? This task reached its limit. Add $X more?". Undefined when the task does not wait on it. When the company's per-task maximum leaves no room to add (D4: nobody goes
 * past it), the card is still drawn, with `noRoom` and only Close: "This task is at the company's limit for one task." `revealMoney` is asked only once the card exists: whether this viewer sees dollars.
 */
export async function keepGoingCardItem(deps: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord, revealMoney: () => Promise<boolean>): Promise<DecisionItem | undefined> {
  if (!waitsForKeepGoing(task) || task.workflow === undefined) return undefined;
  const more = await keepGoingOf(deps, task);
  const contentVersion = `keep-going:${String(task.workflow.revision)}:${String(more?.moreMicros ?? 0)}`;
  const limitMicros = more?.limitMicros ?? task.taskLimitMicros;
  const maximumUsd = await deps.taskMaximumUsd?.(task).catch(() => undefined);
  return {
    revealMoney: await revealMoney(),
    subjectId: task.taskId, taskId: task.taskId, project: task.project, title: task.title, createdAt: task.workflow.updatedAt, contentVersion,
    binding: { revision: task.workflow.revision, artifactDigest: createHash("sha256").update(`${task.taskId}\n${contentVersion}`).digest("hex") }, openPath: taskOpenPath(task),
    kind: "approve_spend", amountUsd: (more?.moreMicros ?? 0) / 1_000_000, scopeLabel: "task limit",
    keepGoing: more === undefined
      ? { moreUsd: 0, noRoom: true, answerer: "task_owner", ...(limitMicros === undefined ? {} : { limitUsd: limitMicros / 1_000_000 }), ...(maximumUsd === undefined || !Number.isFinite(maximumUsd) ? {} : { companyMaxUsd: maximumUsd }) }
      : { moreUsd: more.moreMicros / 1_000_000, limitUsd: more.limitMicros / 1_000_000, answerer: more.answerer, ...(more.companyMaxMicros === undefined ? {} : { companyMaxUsd: more.companyMaxMicros / 1_000_000 }) },
  };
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
    // At the company's per-task maximum there is nothing to add (the card has no Keep going): only Close is acted on.
    if (outcome === "approve" && item.keepGoing.noRoom === true) return { kind: "refused", reason: "unsupported" };
    const task = await input.ownTask(caller.principal, item.taskId);
    if (task === undefined) return { kind: "refused", reason: "forbidden" };
    if (!waitsForKeepGoing(task) || item.binding === undefined || task.workflow?.revision !== item.binding.revision) return { kind: "refused", reason: "stale" };
    try {
      if (outcome === "approve") await allowKeepGoing(input.deps, task.taskId, { personId });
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
