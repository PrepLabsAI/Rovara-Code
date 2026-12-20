// Lane L9-wire: the TaskFactsSource L6b's sessions read, over the task flow's records (L6a). The sessions module ships no adapter on purpose: the run status is
// derived from operation records only the task flow knows, so the wiring lane writes this thin function once.
import { redactBlockReason, type DeveloperTaskStatus, type TaskStatus } from "@agentx/contracts";
import { developerIdOf } from "../../core/sessions/create.js";
import { TASK_STAMP_ABSENT, type SessionInputGuard, type SessionTaskFacts, type TaskFactsSource, type TaskRunStatus } from "../../core/sessions/facts.js";
import { taskKey } from "../../core/task-flow/keys.js";
import { readTask, taskViewOf } from "../../core/task-flow/reads.js";
import { stateOf, standingFactsOf, type StandingFacts, type TaskState } from "../../core/task-view/index.js";
import { proofSummaryOfTask } from "../../core/build-step/requirement-proof.js";
import { attentionOf } from "./attention.js";
import { mergeStandingPk } from "../../core/merge/merge-standing.js";
import type { TaskFlowDeps } from "../../core/task-flow/deps.js";
import type { TaskRecord } from "../../core/task-flow/records.js";

const RUN_STATUS: Partial<Record<DeveloperTaskStatus, TaskRunStatus>> = {
  STARTING: "STARTING", RUNNING: "RUNNING", SUCCEEDED: "SUCCEEDED", FAILED: "FAILED", CANCELLED: "CANCELLED", INTERRUPTED: "INTERRUPTED",
};

/** The one line that says what step a workflow task is on, in the words the sessions show. */
export function stepOf(stage: string, state: string): string | undefined {
  if (state === "BLOCKED") return "Needs your attention";
  switch (stage) {
    case "UNDERSTAND": return "Reading the request";
    case "PLAN": return "Writing the plan";
    case "PLAN_CRITIQUE": return "Checking the plan";
    case "PLAN_REVIEW": return state === "WAITING" ? "Waiting for your approval" : "Plan review";
    default: return undefined;
  }
}

/** Where the rule's line stands over the attention reader's: a Stopped task, a decision the attention reader does not know of (a feedback card waiting), a blocked review (it says why a person is needed), and whenever attention has nothing to say. */
function ruleWins(rule: TaskState, facts: StandingFacts, attention: TaskStatus | undefined): boolean {
  return attention === undefined || rule.pill === "stopped" || facts.reviewBlock !== undefined || (rule.status.state === "needs_you" && attention.state !== "needs_you");
}

/**
 * F2-B: the status line the session shows is the ONE rule's (`stateOf`, person-free), the same one the served standing carries, and the fact a person stopped the task. The pull request's readiness is a fact of the rule too (`pullRequestReady`),
 * so where the attention reader says more (the words of a blocked step's ask, a held draft, a branch update) its words stay (`attention`); a Stopped task (a person's Stop, the budget, a prepare that failed) always reads as the rule says. A task with
 * no workflow keeps what the run's status says (the rule has no run status to read).
 */
async function ruleOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord, attention: TaskStatus | undefined): Promise<Pick<SessionTaskFacts, "display" | "stoppedByPerson">> {
  if (task.workflow === undefined) return attention === undefined ? {} : { display: attention };
  const facts = await standingFactsOf(deps, task);
  const rule = stateOf(facts);
  return { display: ruleWins(rule, facts, attention) ? rule.status : attention!, ...(facts.stoppedByPerson === true ? { stoppedByPerson: true } : {}) };
}

/**
 * The stamp of a task from its own record: what moves when the task flow moves the task (every stage and state change, a close, a stop, a place in the queue, the spend). It is a plain text of the fields (never a hash), so two reads
 * of an unchanged record are equal. What only other records say (a run's events, the cost ledger) is not in it: the sweep's age limit catches those.
 */
export function taskSourceStamp(task: TaskRecord): string {
  const workflow = task.workflow;
  return [task.updatedAt, workflow?.revision, workflow?.stage, workflow?.state, task.closedAt, task.closeOperationId, task.personStop?.at, task.placeWaiting?.at, task.placeParkedAt, task.spentUpdatedAt].map((part) => String(part ?? "")).join("|");
}

/** The most standing records one summary write is conditioned on (a transaction holds 100 items; a task has a few pull requests). */
export const SUMMARY_INPUT_GUARDS_MAX = 25;

/**
 * Review SW-2296: the task's stored merge standings (one record per pull request, `<task>#<repository>#<number>` in the company's standing partition), each with its version. Only for a task waiting at the merge stage, the one
 * place the summary says "Ready to merge". A standing written after this read moves its version (every write of a standing is compare-and-set on it, core/merge/summary-check.ts), so the summary write's condition fails. A record
 * that appears later needs no guard: a read without it never says Ready (`readTaskStandings`: a missing standing is never ready).
 */
async function standingGuardsOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<SessionInputGuard[] | undefined> {
  if (task.workflow?.stage !== "WAIT_FOR_MERGE") return undefined;
  const page = await deps.store.query({ pk: mergeStandingPk(deps.companyId), sk: { op: "beginsWith", prefix: `${task.taskId}#` }, limit: SUMMARY_INPUT_GUARDS_MAX });
  return page.items.map((item) => ({ key: { pk: String(item["pk"]), sk: String(item["sk"]) }, version: typeof item["version"] === "number" ? item["version"] : undefined }));
}

export function createTaskFactsSource(deps: Pick<TaskFlowDeps, "store" | "companyId"> & Partial<TaskFlowDeps>): TaskFactsSource {
  return {
    async read(companyId, taskId): Promise<SessionTaskFacts | undefined> {
      if (companyId !== deps.companyId) return undefined;
      const task = await readTask(deps, taskId);
      if (task === undefined || task.companyId !== companyId) return undefined;
      // Taken from the record read first: a change made while the rest is read moves the stamp past this one.
      const stamp = taskSourceStamp(task);
      // Review SW-2296: the stored merge standings the merge words read, with their versions, taken before them too: the summary is written only while each is still at this version (`inputGuards`).
      const inputGuards = await standingGuardsOf(deps, task);
      const view = await taskViewOf(deps as TaskFlowDeps, task);
      const workflow = task.workflow;
      const failed = view.failure;
      // Lane L12: Rovara's ask and where the pull request stands, in the words the page uses.
      const attention = await attentionOf({ ...deps, proofSummary: async (read) => proofSummaryOfTask(deps as TaskFlowDeps, read, read.workflow) }, task);
      return {
        companyId, taskId, project: task.project, ownerDeveloperId: developerIdOf({ provider: task.provider, personId: task.developerId }),
        ...(task.closedAt === undefined ? {} : { closedAt: task.closedAt }),
        ...(workflow === undefined ? {} : { workflow: { stage: workflow.stage, state: workflow.state, ...(workflow.outcome === undefined ? {} : { outcome: workflow.outcome }), ...(workflow.blockReason === undefined ? {} : { blockReason: redactBlockReason(workflow.blockReason, 500) }) } }),
        runStatus: RUN_STATUS[view.status] ?? "IDLE",
        ...(failed === undefined ? {} : { failureCategory: failed.category }),
        ...(failed?.stage === "setup" ? { failedPrepare: {} } : {}),
        ...(workflow === undefined ? {} : (() => { const step = attention.step ?? stepOf(workflow.stage, workflow.state); return step === undefined ? {} : { step }; })()),
        ...await ruleOf(deps, task, attention.display),
        pendingApprovals: 0,
        ...(task.closedAt === undefined ? {} : { endedAt: task.closedAt }),
        updatedAt: task.updatedAt,
        stamp,
        ...(inputGuards === undefined ? {} : { inputGuards }),
      };
    },
    async stamps(companyId, taskIds): Promise<(string | undefined)[]> {
      if (companyId !== deps.companyId) return taskIds.map(() => TASK_STAMP_ABSENT);
      // One read per hundred tasks (the store's own limit for a batch, whose keys must differ: a task two sessions name is read once).
      const unique = [...new Set(taskIds)];
      const byTask = new Map<string, string>();
      for (let at = 0; at < unique.length; at += 100) {
        const ids = unique.slice(at, at + 100);
        const rows = await deps.store.getMany(ids.map(taskKey));
        rows.forEach((row, index) => {
          const task = row as unknown as TaskRecord | undefined;
          byTask.set(ids[index]!, task === undefined || task.companyId !== companyId ? TASK_STAMP_ABSENT : taskSourceStamp(task));
        });
      }
      return taskIds.map((taskId) => byTask.get(taskId) ?? TASK_STAMP_ABSENT);
    },
  };
}
