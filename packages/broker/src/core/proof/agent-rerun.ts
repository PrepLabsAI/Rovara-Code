// Never quietly unverified: the small readings every surface shares of a task that had no selected check but whose builder's own tests Rovara reran (the verification's `agentRerun`). Kept here, apart from the long
// functions that print a task, so each of them stays as simple as it was.
import { agentRerunOutcome, agentRerunSentence, workflowIsReviewOnly, type WorkflowSnapshot } from "@agentx/contracts";

/** A task with no selected check whose verification is for the code it has. */
const reviewOnlyOf = (workflow: WorkflowSnapshot): boolean => workflow.verification?.reviewOnly === true && workflowIsReviewOnly(workflow.checkPolicy);

/** Review only AND nothing reran: the one case a task is "Not verified". */
export const nothingRanOf = (workflow: WorkflowSnapshot): boolean => reviewOnlyOf(workflow) && agentRerunOutcome(workflow.verification) === "none";

/** The one sentence that says what the rerun showed, as an optional field of the verdict input: `{}` when there was none. */
export function rerunFieldOf(workflow: WorkflowSnapshot): { rerun?: string } {
  const rerun = reviewOnlyOf(workflow) ? agentRerunSentence(workflow.verification) : undefined;
  return rerun === undefined ? {} : { rerun };
}

/** The rows of the checks for a task with no selected check: one per command Rovara reran, judged by its exit code like any check. `label` makes a command printable. */
export function rerunCheckRows(workflow: WorkflowSnapshot, label: (command: string) => string) {
  return (workflow.verification?.agentRerun ?? []).map((entry) => {
    const text = label(entry.command);
    const base = { label: text, command: text };
    if (entry.status === "PASS") return { ...base, status: "passed" as const };
    return entry.status === "FAILED" ? { ...base, status: "failed" as const, reason: "check_failed" as const } : { ...base, status: "not_run" as const, reason: "check_not_run" as const };
  });
}

/** The words a Slack card says for a task with no selected check: nothing ran, or what the rerun showed. */
export function reviewOnlyMessages(workflow: WorkflowSnapshot): { allPassed: string; reviewed: string } {
  const rerun = agentRerunSentence(workflow.verification);
  if (rerun === undefined) return { allPassed: "Not verified: no tests ran.", reviewed: "Reviews passed (not verified: no tests ran)." };
  return { allPassed: rerun, reviewed: `Reviews passed. ${rerun}` };
}

/** Whether the round ran no check Rovara can stand behind: nothing selected ran, and a rerun of the builder's tests did not all pass. */
export function ranNoChecks(verification: { reviewOnly?: boolean | undefined; results: readonly unknown[]; agentRerun?: ReadonlyArray<{ command: string; status: string }> | undefined }): boolean {
  return (verification.reviewOnly === true || verification.results.length === 0) && agentRerunOutcome(verification) !== "verified";
}

/** The proof page's rows for a review-only task: "No tests ran" when nothing reran, else one row per command Rovara reran. `words` makes a text printable. */
export function rerunProofRows(workflow: WorkflowSnapshot, words: (text: string, max?: number) => string, none: { claim: string; check: string; detail: string }) {
  const verification = workflow.verification;
  if (verification?.reviewOnly !== true) return [];
  const rerun = verification.agentRerun ?? [];
  if (rerun.length === 0) return [{ claim: none.claim, check: none.check, status: "not_run" as const, detail: none.detail }];
  return rerun.map((entry) => ({ claim: words(entry.command, 200), check: "rerun by Rovara", status: entry.status === "PASS" ? "passed" as const : entry.status === "FAILED" ? "failed" as const : "not_run" as const }));
}

/** Whether a report is of a task nothing verified: review only, with no check passed or failed. */
export const reportRanNothing = (report: { reviewOnly: boolean; passed: readonly unknown[]; failed: readonly unknown[] }): boolean => report.reviewOnly && report.passed.length === 0 && report.failed.length === 0;
