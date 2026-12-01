// Task actions (owner decision 198): the owner's moves on a task already running that Code did not have, as one service over the task flow's deps. The laptop's routes (`local/app/routes.ts`) and Cloud's call the
// same functions, so a task of the shared engine can offer them. Each answers the task's view. Refusals precede writes; a confirmed send-back/findings move whose view fails answers COMMITTED_REFRESH_NEEDED.
import { errorMessageOf, redactText } from "@agentx/contracts";
import { reviewTaskOnRequest } from "./manual-review.js";
import { continueTask } from "./continue.js";
import type { TaskCaller, TaskFlowDeps } from "./deps.js";
import type { FindingAcceptMethod } from "./finding-accept.js";
import type { TaskActionsOptions } from "./owner-round.js";
import type { TaskView } from "./reads.js";
import { resolveReviewFindings } from "./review-findings.js";
import { sendBackToCoding } from "./send-back.js";
import { log } from "./support.js";

/**
 * A refused owner move leaves one line in the log: which move, the task, and the refusal's own code, status, stable reason and words (the words are fixed sentences of the rules, never the person's note: a body that is refused
 * names its field, never its value). Before this a refusal left nothing, so a 403 on the page could not be explained from the logs (beta 2026-11-30). The refusal itself is rethrown unchanged.
 */
async function logRefusal<T>(deps: TaskFlowDeps, action: string, taskId: string, move: () => Promise<T>): Promise<T> {
  try {
    return await move();
  } catch (error) {
    const refusal = error as { code?: unknown; statusCode?: unknown; detail?: { reason?: unknown; writes?: unknown }; message?: unknown };
    if (typeof refusal?.code === "string" && typeof refusal.statusCode === "number" && typeof refusal.message === "string") {
      try { log(deps, { event: `task_actions.${action}_refused`, taskId, code: refusal.code, status: refusal.statusCode, ...(typeof refusal.detail?.reason === "string" ? { reason: refusal.detail.reason } : {}), ...(typeof refusal.detail?.writes === "string" ? { writes: refusal.detail.writes } : {}), words: redactText(errorMessageOf({ code: refusal.code, message: refusal.message })).slice(0, 200) }); } catch { /* a log never changes the refusal */ }
    }
    throw error;
  }
}

export function createTaskActions(deps: TaskFlowDeps, options: TaskActionsOptions = {}) {
  return {
    review: (caller: TaskCaller, taskId: string, request: unknown): Promise<TaskView> => logRefusal(deps, "review", taskId, () => reviewTaskOnRequest(deps, options, caller, taskId, request)),
    /** More instructions for a task that ended its run: a new round on the same task and workspace (`POST /v1/dev/tasks/{id}/continue`). */
    continue: (caller: TaskCaller, taskId: string, request: unknown): Promise<TaskView> => logRefusal(deps, "continue", taskId, () => continueTask(deps, options, caller, taskId, request)),
    /** Send the change back to coding with the owner's instructions (`POST /v1/dev/tasks/{id}/workflow/send-back`). */
    sendBack: (caller: TaskCaller, taskId: string, request: unknown): Promise<TaskView> => logRefusal(deps, "send_back", taskId, () => sendBackToCoding(deps, options, caller, taskId, request)),
    /** Accept (with a reason) or fix each blocking review finding; only the fixes go back to coding (`POST /v1/dev/tasks/{id}/workflow/review-findings`). `via` is how it reached Rovara, recorded with the person for each accept (default `api-token`). */
    resolveFindings: (caller: TaskCaller, taskId: string, request: unknown, via?: FindingAcceptMethod): Promise<TaskView> => logRefusal(deps, "review_findings", taskId, () => resolveReviewFindings(deps, options, caller, taskId, request, via)),
  };
}

export type TaskActions = ReturnType<typeof createTaskActions>;
