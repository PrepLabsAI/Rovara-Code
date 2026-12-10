// What a reviewer is given beside the diff (owner decision 2026-12-03): the task's own request and a size-capped summary of what the checks showed, and, in a follow-up round, the blocking findings of the round before.
// Both are text a reviewer reads as untrusted data; this file only shapes them and bounds their size. Generic: nothing here knows a language, a repository or a customer.
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { redactText, workflowSelectedChecks, WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS, WORKFLOW_REVIEW_REQUEST_MAX_CHARS, type EvidencePack, type ReviewBrowserEvidence, type SecurityReviewTier, type WorkflowReviewContext, type WorkflowSnapshot } from "@agentx/contracts";

/** How many failing test names and new test names one check's line lists. */
const NAMES_LISTED = 8;

const cut = (text: string, max: number): string => Array.from(text).slice(0, max).join("");

/** The request as a reviewer reads it: redacted, whitespace-trimmed and cut to its cap; undefined when the task has none. */
export function reviewRequestOf(requestText: string | undefined): string | undefined {
  const text = requestText === undefined ? "" : cut(redactText(requestText).trim(), WORKFLOW_REVIEW_REQUEST_MAX_CHARS);
  return text.length === 0 ? undefined : text;
}

/** One check's line of the summary: its outcome, its tests in counts, the failing and the new test names (a few), its coverage of the changed lines. */
function checkLine(check: EvidencePack["checks"][number]): string {
  const parts = [`${check.label}: ${check.after}`, ...(check.exitCode === undefined || check.exitCode === null ? [] : [`exit ${String(check.exitCode)}`]), check.class];
  const tests = check.tests;
  if (tests !== undefined) {
    parts.push(`tests ${String(tests.passed)} passed, ${String(tests.failed)} failed, ${String(tests.errored)} errored, ${String(tests.skipped)} skipped`);
    const failing = tests.names.filter((name) => name.status === "failed" || name.status === "errored").slice(0, NAMES_LISTED).map((name) => name.name);
    if (failing.length > 0) parts.push(`failing: ${failing.join(", ")}`);
    if (tests.newTests.length > 0) parts.push(`new tests (${String(tests.newTests.length)}): ${tests.newTests.slice(0, NAMES_LISTED).join(", ")}`);
  }
  if (check.coverage !== undefined) parts.push(`coverage of changed lines ${String(check.coverage.linesCovered)}/${String(check.coverage.linesChanged)}`);
  if (check.findings !== undefined && check.findings.newCount > 0) parts.push(`${String(check.findings.tool)}: ${String(check.findings.newCount)} new finding${check.findings.newCount === 1 ? "" : "s"}`);
  return parts.join("; ");
}

/**
 * The summary of what the checks ran on exactly this code showed: from the kept evidence pack when there is one (outcomes, test counts, failing and new test names, coverage), else the checks' names with the outcome the
 * workflow recorded. Redacted and cut to WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS; undefined when there is nothing to say (a review-only task with no pack).
 */
export function reviewCheckOutputOf(workflow: Pick<WorkflowSnapshot, "verification" | "checkPolicy">, pack: EvidencePack | undefined, labelOf: (checkId: string) => string): string | undefined {
  const verification = workflow.verification;
  if (verification === undefined || verification.reviewOnly === true) return undefined;
  const lines = pack !== undefined && pack.checks.length > 0
    ? pack.checks.map(checkLine)
    : verification.results.map((result) => `${labelOf(result.checkId)}: ${result.status === "PASS" ? "passed" : result.status.toLowerCase()}`);
  if (lines.length === 0) return undefined;
  return cut(redactText(lines.join("\n")), WORKFLOW_REVIEW_CHECK_OUTPUT_MAX_CHARS);
}

/** The whole context, or undefined when it holds nothing (so no field is sent). */
export function reviewContextOf(input: { request?: string | undefined; checkOutput?: string | undefined; earlier?: WorkflowSnapshot["earlierReview"] | undefined; securityTier?: SecurityReviewTier | undefined; browserEvidence?: ReviewBrowserEvidence | undefined }): WorkflowReviewContext | undefined {
  const context: WorkflowReviewContext = {
    ...(input.request === undefined ? {} : { request: input.request }),
    ...(input.checkOutput === undefined ? {} : { checkOutput: input.checkOutput }),
    ...(input.earlier === undefined ? {} : { earlier: input.earlier.findings }),
    ...(input.securityTier === undefined ? {} : { securityTier: input.securityTier }),
    ...(input.browserEvidence === undefined ? {} : { browserEvidence: input.browserEvidence }),
  };
  return Object.keys(context).length === 0 ? undefined : context;
}

/**
 * The size of the review operation's dispatch (its prompt and its payload, as JSON) above which the browser evidence's pictures are left out of the context when the operation is accepted. The operation row holds the dispatch
 * inline in one DynamoDB item (400 KB) and an item over the limit is never stored, so the review would retry for ever: the plan, the approved feedback, the note, the checks and the pictures at their own maxima together
 * pass it. The pages (words and counts) stay.
 */
export const REVIEW_DISPATCH_PICTURES_MAX_BYTES = 300_000;

/** The context without the browser evidence's pictures (its pages stay); the same context when it has none. */
export function reviewContextWithoutPictures(context: WorkflowReviewContext): WorkflowReviewContext {
  const evidence = context.browserEvidence;
  if (evidence?.images === undefined) return context;
  const { images: _images, ...pages } = evidence;
  void _images;
  return { ...context, browserEvidence: pages };
}

/** The payload member that carries the context: nothing when there is none. */
export function reviewContextField(context: WorkflowReviewContext | undefined): { workflowReviewContext?: WorkflowReviewContext } {
  return context === undefined ? {} : { workflowReviewContext: context };
}

/**
 * The context of one review start: the request, what the checks showed on exactly this code (summarised, size-capped) and, in a follow-up round, the blocking findings of the round before, so the reviewer judges the change
 * against what was asked and what ran and checks those findings one by one instead of reviewing from scratch. The pack read is best effort: without it the summary falls back to the checks' recorded outcomes.
 */
export async function reviewContextFor(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, securityTier?: SecurityReviewTier): Promise<WorkflowReviewContext | undefined> {
  const pack = await Promise.resolve().then(() => deps.reviewEvidence?.(task, candidateDigest)).catch(() => undefined);
  // TE-H1 stage 3: the browser evidence of exactly this code, read deliberately (the pack summary above leaves the `visual` check out). Best effort, like the pack.
  const browserEvidence = await Promise.resolve().then(() => deps.reviewBrowserEvidence?.(task, candidateDigest)).catch(() => undefined);
  const labels = new Map(workflowSelectedChecks(workflow.checkPolicy).map((check) => [check.id, check.label]));
  return reviewContextOf({ request: reviewRequestOf(task.requestText), checkOutput: reviewCheckOutputOf(workflow, pack, (id) => labels.get(id) ?? id), earlier: workflow.earlierReview, securityTier, browserEvidence });
}
