// Only the authorized task-view read can attest that the displayed row belongs to a
// real worker check. Never expose command output or an internal check identifier.
import type { TaskView } from "@agentx/contracts";
import type { TaskRecord } from "../core/task-flow/records.js";

export function checkedCandidate(task: TaskRecord, view: TaskView) {
  const flow = task.workflow, candidate = flow?.candidate, run = flow?.verification;
  if (task.taskId !== view.id || task.developerId !== view.source.requestedBy.id || view.source.kind !== "web" || task.wikiBuild !== undefined ||
      task.environmentRun !== undefined || task.setupAgentLimits !== undefined || view.proof.earlierVersion === true ||
      candidate === undefined || candidate.repositories.length === 0 || run === undefined || run.reviewOnly === true ||
      run.candidateDigest !== candidate.digest || run.producer !== "agentx-worker-checks" || run.environmentId !== task.workspaceId) return undefined;
  // proofSummaryOfParts uses proofCheckResults in verification order before any scenario rows.
  const rows = run.results.flatMap((result, index) => {
    const shown = view.proof.checks[index];
    if (!shown?.name.trim() || !result.checkId.trim() || result.broken || result.neverStarted || result.programNotFound ||
        result.alreadyFailing || result.madeByRovara || result.reason || result.missingSecrets ||
        !((shown.result === "pass" && result.status === "PASS") || (shown.result === "fail" && result.status === "FAILED"))) return [];
    return [index];
  });
  return rows.length === 0 ? undefined : { candidate: candidate.digest, rows };
}
