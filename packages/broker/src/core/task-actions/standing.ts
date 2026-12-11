// S1: who a person is to a task, read live for one press (4.3). The registry encodes the rules Code applies today; it does not unify them:
//   owner           the one `owner` rule: the person the task runs for or a People co-owner (`loadTaskAsOwner`, the web's rule). Retry, send back, findings, feedback, keep, close, the plan decisions.
//   owner-or-admin  the owner, or a live company owner or admin (`stopStandingOf`). Stop only.
//   readers         anyone who may read the task, and a live company admin (the People view; the People function itself decides what is shown).
//   plan-decider    the plan decisions (approve, ask for changes, reject): the asker, a maintainer of the task's project, or a live company owner or admin. ONE function (`planDeciderOf`) for every surface; read live, never from this standing.
// A person who may not read the task gets no standing at all: the surface says "not found", never "not yours", so a task's existence is not told to someone who cannot see it.
import { AgentXError } from "@agentx/contracts";
import { can, standingOf as capabilityStandingOf } from "@preplabsai/rovara-code-api";
import { roleMay } from "../../developer/role-may.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { loadTaskAsOwnerTogether } from "../task-flow/owner-round.js";
import { planDecisionInSight, planDeciderOf } from "../task-flow/plan-decider.js";
import { decideTaskRead } from "../task-flow/read-rule.js";
import type { TaskRecord } from "../task-flow/records.js";
import type { ActionCaller, Standing, WhoRule } from "./types.js";

/** A live company owner or admin: the company part of the stop row (the matrix test pins it equal to the People view row, the other row a company admin's standing reaches). */
const isCompanyAdmin = (role: unknown): boolean => roleMay(role, "task.stop");

/** The person's standing now, or undefined when they may not read the task (or it is not of the company this runtime serves, or they hold a script token). */
export async function standingOf(deps: TaskFlowDeps, caller: ActionCaller, task: TaskRecord): Promise<Standing | undefined> {
  if (caller.principal.companyId !== deps.companyId || task.companyId !== deps.companyId || caller.scriptToken !== undefined) return undefined;
  const admin = isCompanyAdmin(caller.companyRole);
  try {
    const owned = await loadTaskAsOwnerTogether(deps, caller, task.taskId);
    return { kind: "owner", acting: owned.acting, admin };
  } catch (error) {
    if (!(error instanceof AgentXError)) throw error;
  }
  if (admin) return { kind: "admin" };
  // A maintainer of the task's project (a live administrator grant on it): the plan decisions are theirs, so the plan's moves are asked of them, and they stand as a reader for the rest (never an owner, never an admin: Stop and the owner's moves stay as they were).
  // Only while the plan waits for a decision, or for a task they decided (`planDecisionInSight`): not every task of the project.
  if (planDecisionInSight(task, caller.principal.personId) !== undefined && await deps.access.projectAdministers?.(caller.principal, task.project).then((yes) => yes === true, () => false) === true) return { kind: "reader" };
  // A reader: the one read rule's "readable" read (a failure of it is "no standing", as every failure of this lookup always was).
  const reads = await decideTaskRead(deps, { caller: { principal: caller.principal }, task, read: "readable" }).then(() => true, () => false);
  return reads ? { kind: "reader" } : undefined;
}

/** Whether this person may decide this task's plan now: the one function `planDeciderOf`, asked as the person pressing (their live company role rides on the caller). A throw is no. */
export async function mayDecidePlan(deps: TaskFlowDeps, caller: ActionCaller, task: TaskRecord): Promise<boolean> {
  return await planDeciderOf(deps, { principal: caller.principal, companyRole: caller.companyRole, ...(caller.scriptToken === undefined ? {} : { scriptToken: caller.scriptToken }) }, task).then((found) => found !== undefined, () => false);
}

/** The capability-table row each named rule is. `merge`, `take-over` and `held` are the host's own check, run by their entries. */
const RULE_ROW = { owner: "task.act", "owner-or-admin": "task.stop", readers: "task.people_view" } as const;

/** What the table is asked about this standing: the owner rule is the task relation `owner`, a reader is `reader`, and a company admin is an admin (an owner who is also a company admin is both). */
function tableStanding(standing: Standing) {
  const admin = standing.kind === "admin" || (standing.kind === "owner" && standing.admin);
  return capabilityStandingOf({ companyRole: admin ? "admin" : "member", taskRelation: standing.kind === "admin" ? undefined : standing.kind, scriptToken: null });
}

/** Whether the standing satisfies the rule. A live company admin who is not the owner reads the People view too: the People function itself then decides what they may see (the same one the web calls). */
export function satisfies(rule: WhoRule, standing: Standing | undefined): boolean {
  if (standing === undefined) return false;
  switch (rule) {
    case "merge": case "take-over": return true;
    // Decided live by `mayDecidePlan` (a read of its own), never from the standing the other rules read.
    case "plan-decider": return false;
    case "held": return false;
    default: return can(tableStanding(standing), RULE_ROW[rule]).allowed;
  }
}
