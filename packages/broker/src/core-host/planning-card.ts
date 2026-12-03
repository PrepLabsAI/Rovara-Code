// The card "Planning needs more than expected" and the plan card's owner-or-admin line, on the deployed core (owner decision 2026-12-03). Kept apart from `deployed-decisions.ts`, which lists the cards and performs them.
import { createHash } from "node:crypto";
import { planNeedsAdmin, type OrgRole, type Principal } from "@agentx/contracts";
import { refusalOf } from "../core/decisions/performer.js";
import type { DecisionItem } from "../core/decisions/project.js";
import { taskOpenPath } from "../core/decisions/open-path.js";
import type { PerformInput, PerformOutcome } from "../core/decisions/routes.js";
import { closeTask } from "../core/task-flow/close.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { planningMoreMicros, waitsForPlanningMore } from "../core/task-flow/planning-allowance.js";
import { allowMorePlanning } from "../core/task-flow/planning-more.js";
import type { TaskRecord } from "../core/task-flow/records.js";

/** The plan card's line for a plan whose up-to figure is above $25: only a company owner or admin approves it, and `viewerMay` says whether the person the card is drawn for is one. Nothing for a plan any approver may approve. */
export function needsAdminOf(estimateHighUsd: unknown, role: OrgRole): { needsAdmin?: { viewerMay: boolean } } {
  return planNeedsAdmin(typeof estimateHighUsd === "number" ? estimateHighUsd : undefined) ? { needsAdmin: { viewerMay: role === "owner" || role === "admin" } } : {};
}

/**
 * The card of a task whose planning stopped at its limit: "Planning needs more than expected: allow up to $X more?". Undefined when the task does not wait on it, or its maximum leaves no room to allow more. `revealMoney` is asked only
 * once the card exists: whether this viewer sees dollars.
 */
export async function planningCardItem(deps: Pick<TaskFlowDeps, "taskMaximumUsd">, task: TaskRecord, revealMoney: () => Promise<boolean>): Promise<DecisionItem | undefined> {
  if (!waitsForPlanningMore(task) || task.workflow === undefined) return undefined;
  const more = await planningMoreMicros(deps, task);
  if (more === undefined) return undefined;
  const contentVersion = `planning-more:${String(task.workflow.revision)}:${String(more)}`;
  return {
    revealMoney: await revealMoney(),
    subjectId: task.taskId, taskId: task.taskId, project: task.project, title: task.title, createdAt: task.workflow.updatedAt, contentVersion,
    binding: { revision: task.workflow.revision, artifactDigest: createHash("sha256").update(`${task.taskId}\n${contentVersion}`).digest("hex") }, openPath: taskOpenPath(task),
    kind: "approve_spend", amountUsd: more / 1_000_000, scopeLabel: "planning", planning: { moreUsd: more / 1_000_000 },
  };
}

type Act<Caller> = (caller: Caller, input: PerformInput) => Promise<PerformOutcome>;

/**
 * What approving and closing that card do: Allow more adds one planning allowance to the task's limit and runs the stopped step again; Close task ends the task. Only a person who may decide the task's plan (its live owner, a member with
 * the project grant) acts on it, read again here; a card drawn at another revision than the task is blocked at is stale.
 */
export function planningCardActs<Caller extends { principal: Principal }>(input: {
  deps: TaskFlowDeps; companyId: string; ownTask: (principal: Principal, taskId: string | undefined) => Promise<TaskRecord | undefined>; personOf: (caller: Caller) => string | undefined;
}): { approve: Act<Caller>; reject: Act<Caller> } {
  const act = (outcome: "approve" | "reject"): Act<Caller> => async (caller, performed) => {
    const personId = input.personOf(caller), { item } = performed;
    if (personId === undefined || item.kind !== "approve_spend" || item.planning === undefined) return { kind: "refused", reason: "unsupported" };
    const task = await input.ownTask(caller.principal, item.taskId);
    if (task === undefined) return { kind: "refused", reason: "forbidden" };
    if (!waitsForPlanningMore(task) || item.binding === undefined || task.workflow?.revision !== item.binding.revision) return { kind: "refused", reason: "stale" };
    try {
      if (outcome === "approve") await allowMorePlanning(input.deps, task.taskId, { personId });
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
