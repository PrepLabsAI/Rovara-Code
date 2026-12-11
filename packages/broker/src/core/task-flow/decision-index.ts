// The "waiting on you" index, kept at the source (see `core/decisions/waiting-index.ts` for what the rows are and why). EVERY writer of a task's workflow state and of its close calls `decisionIndexItems` and puts what it
// answers in the SAME transaction as that change, so a task cannot start waiting on a person without the person's row, and cannot stop waiting with the row left behind. The writers are: the stage machine (`acceptStep`,
// `commitWorkflow`: every step start, result, block and answer), the decision gate (an approval, a send-back, a rejection), the design review's choice, merge tracking's passes, the PR feedback collection, the work item
// progress writer, and the closes (`closeParts`, `finalizeAcceptedClose`). The People change that makes someone an owner gives them their row in its own transaction (developer/task-people.ts); a demotion leaves a row the live owner rule refuses and the listing removes.
// `tests/contract/decision-index-sites.test.ts` fails when a file that writes a workflow does not call this.
//
// Who gets a row: the task's own person, and every person the task's People list names an owner (read from the stored list, as `taskOwnerDevelopers` does: it can only name more owners than a live proof would). The
// live owner rule still decides what each of them sees. A People change racing the transition is fenced by the list's revision on the puts (the same check `TaskAccess.ownerActing` adds to a decision); a deletion needs no fence.
//
// Never a reason for a step to fail: a list that cannot be read falls back to the task's own person (and says so in the log, without a name), an id no row can be keyed by is left out, and a transition with no room
// for more rows leaves the rest to the reconcile (`decisions.index_miss`).
import { when, type DocumentKey, type TransactItem, type WorkflowSnapshot } from "@agentx/contracts";
import { WAITING_OWNERS_MAX, adminWaitingDelete, adminWaitingPut, nominatesDecision, waitingRowDelete, waitingRowPut, type WaitingKind } from "../decisions/waiting-index.js";
import { planNeedsAdmin } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { readTask } from "./reads.js";
import { iso, log } from "./support.js";

/** `DEVTASK#<task>` / `PEOPLE`: the task's People list as the broker stores it (`peopleKey` of developer/task-people.ts; `tests/contract/decision-index-sites.test.ts` holds the two equal). */
export const peopleListKey = (taskId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: "PEOPLE" });

type Deps = Pick<TaskFlowDeps, "companyId" | "store" | "now" | "log">;
type TaskLike = { taskId: string; developerId: string };
type WorkflowFacts = Pick<WorkflowSnapshot, "stage" | "state" | "revision">;

/** The people whose lists a task's decision belongs on, and the fence that holds them (the People list's revision) for the puts. */
export async function decisionOwnersOf(deps: Deps, task: TaskLike): Promise<{ owners: string[]; fence?: TransactItem; /** The People revision the fence holds ("absent": no list). */ seen?: number | "absent" }> {
  let row: Awaited<ReturnType<Deps["store"]["get"]>>;
  try {
    row = await deps.store.get(peopleListKey(task.taskId));
  } catch {
    log(deps, { event: "decisions.index_owners_unread", taskId: task.taskId });
    return { owners: [task.developerId] };
  }
  // No list: the task's own person is its only owner (a laptop's task, or a task People was never opened on).
  if (row === undefined) return { owners: [task.developerId], fence: { kind: "check", key: peopleListKey(task.taskId), condition: when.absent() }, seen: "absent" };
  const list = Array.isArray(row["people"]) ? row["people"] as unknown[] : [];
  const owners: string[] = [];
  for (const entry of list) {
    const person = entry as { developerId?: unknown; role?: unknown } | null;
    if (person !== null && typeof person === "object" && person.role === "owner" && typeof person.developerId === "string" && !owners.includes(person.developerId)) owners.push(person.developerId);
  }
  const revision = row["revision"];
  return { owners: owners.slice(0, WAITING_OWNERS_MAX), ...(typeof revision === "number" ? { fence: { kind: "check" as const, key: peopleListKey(task.taskId), condition: when.eq("revision", revision) }, seen: revision } : {}) };
}

/**
 * The index steps for one change of a task, for the transaction of that change. `before` is the workflow the writer read (absent: none); `after` what it writes (absent, or `closing`: the task ends here). A change that
 * neither starts nor ends a wait makes none (and reads nothing); a close always removes. Starting or staying in a wait puts each owner's row at the new revision (a re-plan replaces the row it supersedes); ending one removes them.
 */
export async function decisionIndexItems(deps: Deps, input: DecisionIndexInput): Promise<TransactItem[]> {
  return (await decisionIndexSteps(deps, input)).items;
}

/**
 * One change of a task, for its index steps. `highUsd`: the plan's up-to figure as it stands AFTER this change (a plan commit writes the estimate in the same transaction, so the writer says it; absent: the task's stored estimate, if it
 * has one in hand; unknown: the admins' pool row is left as it is, never removed on a guess). A close or an ended wait always removes the pool row.
 */
export interface DecisionIndexInput { task: TaskLike & { runEstimate?: { highUsd?: unknown } | undefined }; before?: WorkflowFacts | undefined; after?: WorkflowFacts | undefined; closing?: boolean; highUsd?: number | undefined }

/** The index steps, and the People revision their fence holds when they carry one (`peopleFenceMoved` tells a commit that failed on that fence alone from one whose task moved on). */
export interface DecisionIndexSteps { items: TransactItem[]; fenced?: { taskId: string; seen: number | "absent" } }

/**
 * The admins' pool step (a plan above the spending limit waits on every live company admin): put while the plan waits at the rule, removed in every other case (an ended wait, a new plan version under the limit, a close). A wait whose
 * figure nobody knows here leaves the pool as it is.
 */
function adminPoolStep(deps: Deps, input: DecisionIndexInput, will: WaitingKind | undefined, when: { at: string; nowMs: number }): TransactItem[] {
  const key = { companyId: deps.companyId, taskId: input.task.taskId };
  const high = input.highUsd ?? (typeof input.task.runEstimate?.highUsd === "number" ? input.task.runEstimate.highUsd : undefined);
  try {
    if (will === undefined) return [adminWaitingDelete(key)];
    if (will !== "document" || high === undefined) return [];
    return [planNeedsAdmin(high) ? adminWaitingPut({ ...key, revision: input.after!.revision, ...when }) : adminWaitingDelete(key)];
  } catch {
    log(deps, { event: "decisions.index_row_refused", taskId: input.task.taskId });
    return [];
  }
}

/** As `decisionIndexItems`, with what the fence holds. */
export async function decisionIndexSteps(deps: Deps, input: DecisionIndexInput): Promise<DecisionIndexSteps> {
  const was = nominatesDecision({ workflow: input.before });
  const will: WaitingKind | undefined = input.closing === true ? undefined : nominatesDecision({ workflow: input.after });
  // A close removes the rows whatever the workflow it read says: the task may have started waiting between that read and the close, and a closed task waits on no one.
  if (was === undefined && will === undefined && input.closing !== true) return { items: [] };
  if (will !== undefined && was !== undefined && input.before !== undefined && input.after !== undefined && input.before.revision === input.after.revision && was === will) return { items: [] };
  const { owners, fence, seen } = await decisionOwnersOf(deps, input.task);
  const items: TransactItem[] = [];
  const at = iso(deps);
  const nowMs = Date.parse(at);
  for (const personId of owners) {
    try {
      if (will === undefined) items.push(waitingRowDelete({ companyId: deps.companyId, personId, taskId: input.task.taskId }));
      else items.push(waitingRowPut({ companyId: deps.companyId, personId, taskId: input.task.taskId, revision: input.after!.revision, kind: will, at, nowMs }));
    } catch {
      // A person id no row can be keyed by: the listing never nominates them either. The reconcile's count says if a card was left out.
      log(deps, { event: "decisions.index_row_refused", taskId: input.task.taskId });
    }
  }
  items.push(...adminPoolStep(deps, input, will, { at, nowMs }));
  if (will !== undefined && fence !== undefined && items.length > 0) {
    items.push(fence);
    return { items, ...(seen === undefined ? {} : { fenced: { taskId: input.task.taskId, seen } }) };
  }
  return { items };
}

/**
 * Whether the People list moved since `steps` read it (a person added, removed or demoted between the read and the commit), so that a commit refused with these steps may have failed on their fence alone. The caller then
 * reads the owners again and commits once more, after checking its task has not moved on (that is never retried). False when the steps carry no fence or the list cannot be read.
 */
export async function peopleFenceMoved(deps: Pick<Deps, "store">, steps: DecisionIndexSteps): Promise<boolean> {
  if (steps.fenced === undefined) return false;
  try {
    const row = await deps.store.get(peopleListKey(steps.fenced.taskId));
    const now = row === undefined ? "absent" : typeof row["revision"] === "number" ? row["revision"] : undefined;
    return now !== undefined && now !== steps.fenced.seen;
  } catch {
    return false;
  }
}

const keyText = (item: TransactItem): string => { const key = item.kind === "put" ? item.item : item.key; return `${key.pk}\u0000${key.sk}`; };

/** The index steps that no write of `own` already makes (a close in the same commit removes the rows itself): two steps on one key refuse a whole transaction. Checks are merged elsewhere (`combinedChecks`). */
export function notWrittenBy(own: readonly TransactItem[], steps: readonly TransactItem[]): TransactItem[] {
  const taken = new Set(own.filter((item) => item.kind !== "check").map(keyText));
  return steps.filter((item) => !taken.has(keyText(item)));
}

/** The index steps of a task's close: every owner's row goes with the close's own transaction. Nothing when the task was not waiting on anyone. */
export async function decisionIndexCloseItems(deps: Deps, task: TaskLike & { workflow?: WorkflowFacts | undefined }): Promise<TransactItem[]> {
  return decisionIndexItems(deps, { task, before: task.workflow, closing: true });
}

/** The same, for a writer that holds the task's id and the two workflows but not its record (merge tracking's passes): the record is read only when the change starts or ends a wait. A task that cannot be read has no rows to keep. */
export async function decisionIndexItemsOfTask(deps: Deps, input: { taskId: string; before?: WorkflowFacts | undefined; after?: WorkflowFacts | undefined }): Promise<TransactItem[]> {
  if (nominatesDecision({ workflow: input.before }) === undefined && nominatesDecision({ workflow: input.after }) === undefined) return [];
  const task = await readTask(deps, input.taskId);
  return task === undefined ? [] : await decisionIndexItems(deps, { task, before: input.before, after: input.after });
}

/** The index steps of a step's own workflow transition (a step with no workflow change makes none). */
export async function decisionIndexItemsOfStep(deps: Deps, task: TaskLike, workflow: { current: WorkflowFacts; next: WorkflowFacts } | undefined): Promise<TransactItem[]> {
  return (await decisionIndexStepsOfStep(deps, task, workflow)).items;
}

/** As `decisionIndexItemsOfStep`, with what the fence holds. */
export async function decisionIndexStepsOfStep(deps: Deps, task: TaskLike, workflow: { current: WorkflowFacts; next: WorkflowFacts } | undefined): Promise<DecisionIndexSteps> {
  return workflow === undefined ? { items: [] } : await decisionIndexSteps(deps, { task, before: workflow.current, after: workflow.next });
}

/** The same for a writer that holds the task's stored record as a bare object (the decision gate's, the design review's): a record with no person has no rows to keep. */
export async function decisionIndexItemsOfRecord(deps: Deps, record: { developerId?: unknown }, taskId: string, before: WorkflowFacts | undefined, after: WorkflowFacts | undefined): Promise<TransactItem[]> {
  return typeof record.developerId === "string" ? await decisionIndexItems(deps, { task: { taskId, developerId: record.developerId }, before, after }) : [];
}
