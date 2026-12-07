// The card "Keep going?" and the plan card's owner-or-admin line, on the deployed core (owner decisions 2026-12-03 and 2026-12-06). Kept apart from `deployed-decisions.ts`, which lists the cards and performs them.
import { createHash } from "node:crypto";
import { planNeedsAdmin, type KeepGoingAnswerer, type KeepGoingAnswerRole, type OrgRole, type Principal } from "@agentx/contracts";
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
 * The standing under which a person may answer when the amount would take the company over its budget (D4: any amount inside it is the task's owner's), from their live company role and their live grant on the task's project (the capability table's `task.keep_going_beyond`): a company owner, a company
 * admin, or the project's administrator; undefined for anyone else. Whether they own the task does not matter here.
 */
export function beyondStandingOf(companyRole: unknown, projectRole: unknown, project: string): Exclude<KeepGoingAnswerRole, "task_owner"> | undefined {
  // No live company role (a failed read, a revoked membership) is no standing at all: the grant alone never counts here.
  if (!roleMay(companyRole, "task.keep_going_beyond", { name: project, role: projectRole })) return undefined;
  return companyRole === "owner" ? "org_owner" : companyRole === "admin" ? "org_admin" : "project_admin";
}

/** The standing a person answers under, for the rule the amount needs: the task's owner (whom the caller checked as one) for an ordinary amount; an admin's standing (`beyondStandingOf`) over the company's budget; else undefined. */
export function answeredAsOf(answerer: KeepGoingAnswerer, facts: { ownsTask: boolean; beyond: Exclude<KeepGoingAnswerRole, "task_owner"> | undefined }): KeepGoingAnswerRole | undefined {
  if (answerer === "company_admin") return facts.beyond;
  return facts.ownsTask ? "task_owner" : undefined;
}

/** Whether a person with this company role (and, optionally, this grant on the task's project) may give the answer: the task's owner for any amount inside the company's budget, an admin beyond it. */
export const mayAnswer = (role: unknown, answerer: KeepGoingAnswerer, projectRole?: unknown, project = ""): boolean => answerer === "task_owner" || beyondStandingOf(role, projectRole, project) !== undefined;

/**
 * The card of a task that stopped at its limit: "Keep going? This task reached its limit. Add $X more?". Undefined when the task does not wait on it, or its maximum leaves no room to add more. `revealMoney` is asked only once the card
 * exists: whether this viewer sees dollars. `needsAdmin` says when the amount would take the company over its budget (only an admin may then answer: a company owner or admin, or the project's administrator), and whether the viewer
 * is one (`projectRole`: the viewer's live grant on the task's project).
 */
export async function keepGoingCardItem(deps: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord, revealMoney: () => Promise<boolean>, viewerRole: OrgRole, projectRole?: unknown): Promise<DecisionItem | undefined> {
  if (!waitsForKeepGoing(task) || task.workflow === undefined) return undefined;
  const more = await keepGoingOf(deps, task);
  if (more === undefined) return undefined;
  const contentVersion = `keep-going:${String(task.workflow.revision)}:${String(more.moreMicros)}:${more.answerer}`;
  return {
    revealMoney: await revealMoney(),
    subjectId: task.taskId, taskId: task.taskId, project: task.project, title: task.title, createdAt: task.workflow.updatedAt, contentVersion,
    binding: { revision: task.workflow.revision, artifactDigest: createHash("sha256").update(`${task.taskId}\n${contentVersion}`).digest("hex") }, openPath: taskOpenPath(task),
    kind: "approve_spend", amountUsd: more.moreMicros / 1_000_000, scopeLabel: "task limit",
    keepGoing: {
      moreUsd: more.moreMicros / 1_000_000, limitUsd: more.limitMicros / 1_000_000, answerer: more.answerer, ...(more.companyMaxMicros === undefined ? {} : { companyMaxUsd: more.companyMaxMicros / 1_000_000 }),
      ...(more.answerer === "company_admin" ? { needsAdmin: { viewerMay: mayAnswer(viewerRole, more.answerer, projectRole, task.project) } } : {}),
    },
  };
}

type Act<Caller> = (caller: Caller, input: PerformInput) => Promise<PerformOutcome>;

/** A task an admin may answer over the company's budget without owning it: this company's, waiting on the card, and the admin's standing read live. */
export interface BeyondTask { task: TaskRecord; beyond: Exclude<KeepGoingAnswerRole, "task_owner"> }

/**
 * What approving and closing that card do: Keep going adds the amount to the task's limit and runs the stopped step again; Close task ends the task. A person who may decide the task's plan (its live owner, a member with the
 * project grant: `ownTask`) acts on it with any amount inside the company's budget; past it only an admin, read live (`roleOf`: the company role, `projectRoleOf`: the grant on the task's project), whether or not they own the task: the task's owner
 * who is not one is refused. An admin who does not own the task (`beyondTask`) may only Keep going over the company's budget, never answer an ordinary amount nor close the task. A card drawn at another revision than the task is blocked at
 * is stale. The standing the answer was given under is audited with it.
 */
export function keepGoingCardActs<Caller extends { principal: Principal }>(input: {
  deps: TaskFlowDeps; companyId: string; ownTask: (principal: Principal, taskId: string | undefined) => Promise<TaskRecord | undefined>; personOf: (caller: Caller) => string | undefined;
  roleOf: (personId: string) => Promise<OrgRole | undefined>; projectRoleOf: (personId: string, project: string) => Promise<unknown>;
  beyondTask: (principal: Principal, taskId: string | undefined) => Promise<BeyondTask | undefined>;
}): { approve: Act<Caller>; reject: Act<Caller> } {
  const act = (outcome: "approve" | "reject"): Act<Caller> => async (caller, performed) => {
    const personId = input.personOf(caller), { item } = performed;
    if (personId === undefined || item.kind !== "approve_spend" || item.keepGoing === undefined) return { kind: "refused", reason: "unsupported" };
    const owned = await input.ownTask(caller.principal, item.taskId);
    // Not the task's owner: only an admin's Keep going over the company's budget is theirs (their standing read live); anyone else, and an admin's Close, is refused as before.
    const admin = owned === undefined && outcome === "approve" ? await input.beyondTask(caller.principal, item.taskId) : undefined;
    const task = owned ?? admin?.task;
    if (task === undefined) return { kind: "refused", reason: "forbidden" };
    if (!waitsForKeepGoing(task) || item.binding === undefined || task.workflow?.revision !== item.binding.revision) return { kind: "refused", reason: "stale" };
    try {
      if (outcome === "approve") {
        // The admin standing is read live and only when the amount needs it: an ordinary answer by the task's owner reads nothing more.
        const beyondOf = async (): Promise<BeyondTask["beyond"] | undefined> => admin?.beyond
          ?? beyondStandingOf(await input.roleOf(personId).catch(() => undefined), await input.projectRoleOf(personId, task.project).catch(() => undefined), task.project);
        const needsAdmin = (await keepGoingOf(input.deps, task))?.answerer === "company_admin";
        const beyond = needsAdmin ? await beyondOf() : undefined;
        await allowKeepGoing(input.deps, task.taskId, { personId, answeredAs: (answerer) => answeredAsOf(answerer, { ownsTask: owned !== undefined, beyond: answerer === "company_admin" ? beyond : undefined }) });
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
