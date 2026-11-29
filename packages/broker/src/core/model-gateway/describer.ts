import { UPKEEP_ORIGIN, ModelRouteSchema, WorkOriginSchema, OperationSchema, SecondReviewerSchema, PAYER_UNRESOLVED, agentXError } from "@agentx/contracts";
import { resolveTaskPayer } from "./cx-a/task-payer.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskTokenDescriber } from "./token.js";
import { readTaskTokenRecords, type TaskTokenRecords } from "./records.js";

/** Describes only the current core's ordinary task invocations. No request fields or session payer defaults are read. */
export function createTaskTokenDescriber(deps: TaskFlowDeps, reviewers?: Pick<TaskTokenDescriber, "describeReviewer" | "reviewerMinted">): TaskTokenDescriber {
  return {
    ...reviewers,
    async describe(scope, checked) {
      const { operation, workspace, task } = checked ?? await readTaskTokenRecords(deps, scope);
      // Design review slots and multi-model reviewers need their own complete description; never silently grant just one model.
      const second = operation.dispatch?.payload?.["workflowSecondReviewer"];
      if (operation.kind !== "task" || operation.designReview !== undefined || (second !== undefined && (reviewers === undefined || operation.workflowMode !== "REVIEW" || !SecondReviewerSchema.safeParse(second).success))) return undefined;
      const model = ModelRouteSchema.safeParse(operation.modelChoice === undefined ? await deps.modelAccess?.route() : operation.modelChoice.route);
      if (!model.success || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/u.test(model.data.alias)) return undefined;
      if (operation.workflowMode !== undefined && !OperationSchema.shape.workflowMode.safeParse(operation.workflowMode).success) return undefined;
      const step = operation.programStepId ?? operation.workflowMode?.toLowerCase() ?? "task";
      if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(step)) return undefined;
      const resolved = await taskPayerOf({ operation, workspace, task });
      if (resolved === undefined) return undefined;
      const { person, origin, payer } = resolved;
      return { companyId: operation.companyId, project: workspace.projectName, ...(person === undefined ? {} : { person }), payer, taskId: task.taskId, step, ...(origin === undefined ? {} : { origin }), models: [model.data.alias], ...(model.data.identity === undefined ? {} : { identity: model.data.identity }) };
    },
  };
}

/** One payer resolution and upkeep gate for main AI and both hosted reviewer kinds. Provider/key selection stays with the gateway. */
export async function taskPayerOf({ operation, workspace, task }: TaskTokenRecords) {
  const person = typeof operation.requester?.personId === "string" && /^[a-f0-9]{64}$/u.test(operation.requester.personId) ? operation.requester.personId : undefined;
  const origin = WorkOriginSchema.optional().safeParse(task.origin);
  if (!origin.success || origin.data === "linear") throw agentXError("CALLBACK_FORBIDDEN", PAYER_UNRESOLVED);
  // Lead 4 N1: the origin `nightly` marks nightly UPKEEP AI for the gateway's upkeep cap, so a task that is not a nightly wiki refresh (the model-free nightly test run, any other task somehow marked nightly, and a setup run
  // started as a project's system owner: the automatic repair draft is deleted, nothing spends AI without a person) gets no model access.
  if (origin.data === UPKEEP_ORIGIN && task.purpose !== "wiki_build") return undefined;
  const payer = resolveTaskPayer({ operation, workspace, task }, person, origin.data);
  return { person, origin: origin.data, payer };
}
