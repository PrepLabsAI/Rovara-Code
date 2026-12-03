import { refreshSessionSummary } from "../sessions/summary.js";
import { developerIdOf } from "../sessions/create.js";
import { costPartition, costUsdOf, taskCostFromTotal } from "../cost/ledger.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The session's cost as the tile shows it: the same figure the other writer (the session summary job) reads, the priced floor plus the unpriced calls counted at the unknown-call hold. */
export async function closedSessionCostUsd(store: Pick<TaskFlowDeps["store"], "get">, companyId: string, taskId: string): Promise<number> {
  return costUsdOf(taskCostFromTotal(taskId, await store.get({ pk: costPartition(companyId, taskId), sk: "TOTAL" }))) ?? 0;
}

/** Closed facts only: no workflow/follower hooks run during recovery. The ordinary projector can catch up cost later. */
export async function projectClosedSession(deps: TaskFlowDeps, task: TaskRecord): Promise<void> {
  if (task.sessionId === undefined || task.closedAt === undefined) return;
  await refreshSessionSummary({
    store: deps.store,
    facts: { async read(companyId, taskId) {
      if (companyId !== deps.companyId || taskId !== task.taskId) return undefined;
      return { companyId, taskId, project: task.project, ownerDeveloperId: developerIdOf({ provider: task.provider, personId: task.developerId }), closedAt: task.closedAt, endedAt: task.closedAt, ...(task.workflow === undefined ? {} : { workflow: task.workflow }), runStatus: "IDLE", updatedAt: task.updatedAt };
    } },
    cost: { costUsd: (companyId, taskId) => closedSessionCostUsd(deps.store, companyId, taskId) },
    ...(deps.now === undefined ? {} : { now: deps.now }),
  }, deps.companyId, task.sessionId);
}
