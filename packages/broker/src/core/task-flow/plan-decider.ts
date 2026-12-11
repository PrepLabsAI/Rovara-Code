// Who may decide a task's plan (owner decision 2026-12-11): approve it, ask for changes on it, or reject it. The person who asked (the task's owner, or a People co-owner), a maintainer of the task's project, or an owner or admin of the
// company. Everyone else is refused. A high risk plan still needs its confirm and the strong proof: that is the plan's own ladder, not this rule.
//
// THIS is the one function behind every surface that takes a plan decision. The task action registry's three plan entries (`who: "plan-decider"`: the web door, the Slack buttons and every chat that presses the registry), the approval gate's two
// checks (the approvers point's proof check, `hosted-approvers.ts`, and the workflow subject's own, `workflow-subject.ts`), the web's decision call and its replay (`deployed-decisions.ts`) all ask it. No surface keeps a copy of the rule.
// The pieces it reads are the ones every other rule reads, live and fail-closed: the owner rule (`TaskAccess.ownerActing`), the project's administrator grant (`TaskAccess.projectAdministers`, the engine's `maintainer`), and the company role the
// caller passes (read live from the person's membership of THIS company, never from a token). The row of the capability table (`task.plan.decide`) says which of the three is enough.
import { can, standingOf as capabilityStandingOf } from "@preplabsai/rovara-code-api";
import { isLoginBypassHold, type Principal, type TransactItem, type WorkflowOwnerAuthority } from "@agentx/contracts";
import { taskOwnerKey } from "../../developer/task-records.js";
import { isListReadBudget } from "../ordered-reads.js";
import type { PlanDeciderBasis } from "./plan-decider-basis.js";
import type { TaskFlowDeps } from "./deps.js";
import { defaultOwnerActing } from "./owner-round.js";

/** Why the person may decide: they asked for the task (its owner, or a co-owner), they maintain its project, or they are an owner or admin of the company. Recorded in the audit line of the decision. */
export type { PlanDeciderBasis };

/** The person pressing and the company role their membership gives them NOW (undefined: none read). A script token never decides. */
export interface PlanDeciderCaller { principal: Principal; companyRole?: unknown; scriptToken?: unknown }
/** What the rule needs to know of the task. */
export interface PlanDeciderTask { taskId: string; companyId?: string | undefined; developerId: string; project: string; ownerKey: string; workflow?: { ownerId?: string | undefined } | undefined }

/**
 * Who the engine records as deciding: ALWAYS the person who pressed (their own key on this task), never the task's asker. The asker (or a co-owner) is recorded as the task's owner, with the live People fence;
 * a maintainer or an admin is recorded as the project's administrator, with no owner authority.
 */
export interface PlanDecider {
  basis: PlanDeciderBasis;
  actor: { actorId: string; role: "TASK_OWNER" | "PROJECT_ADMIN" };
  authority?: WorkflowOwnerAuthority | undefined;
  /** Steps for the decision's own transaction (the owner's live access fence). */
  items?: readonly TransactItem[] | undefined;
}

/** The person's own owner key on this task. */
const keyOf = (principal: Principal, taskId: string): string => taskOwnerKey(principal.personId, taskId);

/**
 * The task's owner NOW, as the engine records them: the company's live owner rule, and an actor that is the person's own key (a co-owner, with the authority naming the owners) or the task's own owner key (the person it runs for). A rule
 * that names another actor is not believed. A throw (People or the live proof unreadable) is no owner, except the read budget running out, which says nothing about ownership and goes up (the listing fails and is asked again).
 */
export async function ownerActingProved(access: Pick<TaskFlowDeps["access"], "ownerActing">, principal: Principal, task: Pick<PlanDeciderTask, "taskId" | "developerId" | "project" | "ownerKey">): Promise<NonNullable<Awaited<ReturnType<NonNullable<TaskFlowDeps["access"]["ownerActing"]>>>> | undefined> {
  if (access.ownerActing === undefined || typeof principal.personId !== "string") return undefined;
  try {
    const acting = await access.ownerActing(principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.ownerKey });
    if (acting === undefined) return undefined;
    const own = keyOf(principal, task.taskId);
    return acting.authority === undefined ? (acting.actorId === task.ownerKey && own === task.ownerKey ? acting : undefined) : (acting.actorId === own ? acting : undefined);
  } catch (error) {
    if (isListReadBudget(error)) throw error;
    return undefined;
  }
}

/** A key, another company's person or task, or a person with no id decides nothing here. */
const inThisCompany = (deps: Pick<TaskFlowDeps, "companyId">, caller: PlanDeciderCaller, task: PlanDeciderTask): boolean =>
  caller.scriptToken === undefined && caller.principal.companyId === deps.companyId && (task.companyId === undefined || task.companyId === deps.companyId) && typeof caller.principal.personId === "string";

/** The owner rule's answer for this person: where the host gives none (Code's laptop) the install's owner or the person the task runs for, as every owner move reads it; else the live rule, proved. */
async function ownerOf(deps: Pick<TaskFlowDeps, "access">, principal: Principal, task: PlanDeciderTask) {
  const identity = { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey };
  return deps.access.ownerActing === undefined ? defaultOwnerActing(principal, identity) : await ownerActingProved(deps.access, principal, identity);
}

/**
 * Whether this caller may decide this task's plan now, and as whom the engine records them; undefined when they may not. The owner is read first (the asker is recorded as the task's owner, as always); otherwise a maintainer of the
 * project (a live member of the company who holds the project's administrator grant) or a live company owner or admin, recorded as the project's administrator under their OWN key. A removed member, or a member whose project grant was
 * removed, holds nothing: the owner rule and the project's administrator read are live and re-prove the membership and the grant, and a company role the caller could not read is none. Another company's person is never one.
 */
export async function planDeciderOf(deps: Pick<TaskFlowDeps, "access" | "companyId">, caller: PlanDeciderCaller, task: PlanDeciderTask): Promise<PlanDecider | undefined> {
  const { principal } = caller;
  if (!inThisCompany(deps, caller, task)) return undefined;
  const owner = await ownerOf(deps, principal, task);
  // A company owner or admin is enough by their role alone; otherwise the project's maintainer, read now (a read that fails is "not a maintainer", never more authority).
  const admin = can(capabilityStandingOf({ companyRole: caller.companyRole, scriptToken: null }), "task.plan.decide").allowed;
  const maintains = owner === undefined && !admin && await deps.access.projectAdministers?.(principal, task.project).catch(() => false) === true;
  // One table row says whether any of the three is enough. A maintainer or an owner with no company role to hand is read as a member (the live reads above proved the membership and the grant).
  const standing = capabilityStandingOf({
    companyRole: caller.companyRole ?? (maintains || owner !== undefined ? "member" : undefined),
    ...(maintains ? { project: { name: task.project, role: "administrator" } } : {}), ...(owner === undefined ? {} : { taskRelation: "owner" }), scriptToken: null,
  });
  if (!can(standing, "task.plan.decide", { project: task.project }).allowed) return undefined;
  if (owner !== undefined) return { basis: "task-owner", actor: { actorId: owner.actorId, role: "TASK_OWNER" }, ...(owner.authority === undefined ? {} : { authority: owner.authority }), ...(owner.items === undefined ? {} : { items: owner.items }) };
  return { basis: admin ? "company-admin" : "project-maintainer", actor: { actorId: keyOf(principal, task.taskId), role: "PROJECT_ADMIN" } };
}

/**
 * Whether this task's plan decision is something this person may be SHOWN the task for (the task page's read, and a maintainer's standing): the plan, requirements or design waits for a decision now (an open task at its review, waiting), or this
 * person is the one the record names as having decided it (they decided as the project administrator, under their own key), so the page does not vanish the moment they press. Any other task, in any other state, is not shown by this way: it is
 * only a function of the stored task and the person, never a grant (the caller still asks `planDeciderOf` live).
 */
export function planDecisionInSight(task: { taskId: string; closedAt?: unknown; workflow?: { stage: string; state: string; blockReason?: string | undefined; decisions: ReadonlyArray<{ actorId: string; actorRole: string }> } | undefined }, personId: string): "waiting" | "held" | "decided" | undefined {
  const workflow = task.workflow;
  if (workflow === undefined) return undefined;
  if (task.closedAt === undefined && workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING") return "waiting";
  // Owner decision 2026-12-11: a build the login-bypass gate holds for a person is theirs to release, by the same rule: it is shown to them while it is held.
  if (task.closedAt === undefined && workflow.stage === "VERIFY" && workflow.state === "BLOCKED" && isLoginBypassHold(workflow.blockReason)) return "held";
  const own = taskOwnerKey(personId, task.taskId);
  return workflow.decisions.some((entry) => entry.actorRole === "PROJECT_ADMIN" && entry.actorId === own) ? "decided" : undefined;
}
