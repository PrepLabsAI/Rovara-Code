// The card "Keep going?" and the plan card's owner-or-admin line, on the deployed core (owner decisions 2026-12-03 and 2026-12-06). Kept apart from `deployed-decisions.ts`, which lists the cards and performs them.
import { createHash } from "node:crypto";
import { planNeedsAdmin, type KeepGoingAnswerer, type OrgRole, type Principal } from "@agentx/contracts";
import { roleMay } from "../developer/role-may.js";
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
 * The card of a task that stopped at its limit: "Keep going? This task reached its limit. Add $X more?". Undefined when the task does not wait on it, or its maximum leaves no room to add more. `revealMoney` is asked only once the card
 * exists: whether this viewer sees dollars. `needsAdmin` says when the amount would take the task past twice its limit (only a company owner or admin may then answer), and whether the viewer is one.
 */
export async function keepGoingCardItem(deps: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord, revealMoney: () => Promise<boolean>, viewerRole: OrgRole): Promise<DecisionItem | undefined> {
  if (!waitsForKeepGoing(task) || task.workflow === undefined) return undefined;
  const more = await keepGoingOf(deps, task);
  if (more === undefined) return undefined;
  const contentVersion = `keep-going:${String(task.workflow.revision)}:${String(more.moreMicros)}:${more.answerer}`;
  return {
    revealMoney: await revealMoney(),
    subjectId: task.taskId, taskId: task.taskId, project: task.project, title: task.title, createdAt: task.workflow.updatedAt, contentVersion,
    binding: { revision: task.workflow.revision, artifactDigest: createHash("sha256").update(`${task.taskId}\n${contentVersion}`).digest("hex") }, openPath: taskOpenPath(task),
    kind: "approve_spend", amountUsd: more.moreMicros / 1_000_000, scopeLabel: "task limit",
    keepGoing: { moreUsd: more.moreMicros / 1_000_000, ...(more.answerer === "company_admin" ? { needsAdmin: { viewerMay: mayAnswer(viewerRole, more.answerer) } } : {}) },
  };
}

/** Whether a person with this company role may give the answer: the task's owner (the card's caller is checked as one already) for an ordinary amount, a company owner or admin for one past twice the limit. */
export const mayAnswer = (role: unknown, answerer: KeepGoingAnswerer): boolean => answerer === "task_owner" || roleMay(role, "task.keep_going_beyond");

type Act<Caller> = (caller: Caller, input: PerformInput) => Promise<PerformOutcome>;

/**
 * What approving and closing that card do: Keep going adds the amount to the task's limit and runs the stopped step again; Close task ends the task. Only a person who may decide the task's plan (its live owner, a member with the
 * project grant) acts on it, read again here, and past twice the task's limit only a company owner or admin (`roleOf` reads the live company role); a card drawn at another revision than the task is blocked at is stale.
 */
export function keepGoingCardActs<Caller extends { principal: Principal }>(input: {
  deps: TaskFlowDeps; companyId: string; ownTask: (principal: Principal, taskId: string | undefined) => Promise<TaskRecord | undefined>; personOf: (caller: Caller) => string | undefined;
  roleOf: (personId: string) => Promise<OrgRole | undefined>;
}): { approve: Act<Caller>; reject: Act<Caller> } {
  const act = (outcome: "approve" | "reject"): Act<Caller> => async (caller, performed) => {
    const personId = input.personOf(caller), { item } = performed;
    if (personId === undefined || item.kind !== "approve_spend" || item.keepGoing === undefined) return { kind: "refused", reason: "unsupported" };
    const task = await input.ownTask(caller.principal, item.taskId);
    if (task === undefined) return { kind: "refused", reason: "forbidden" };
    if (!waitsForKeepGoing(task) || item.binding === undefined || task.workflow?.revision !== item.binding.revision) return { kind: "refused", reason: "stale" };
    try {
      if (outcome === "approve") {
        // The company role is read live and only when the amount needs it: an ordinary answer by the task's owner reads nothing more.
        const role = await input.roleOf(personId).catch(() => undefined);
        await allowKeepGoing(input.deps, task.taskId, { personId, mayAnswer: (answerer) => mayAnswer(role, answerer) });
      } else await closeTask(input.deps, { principal: caller.principal, client: "app" }, task.taskId);
    } catch (error) {
      const reason = refusalOf(error);
      if (reason === undefined) throw error;
      return { kind: "refused", reason };
    }
    return { kind: "done" };
  };
  return { approve: act("approve"), reject: act("reject") };
}
