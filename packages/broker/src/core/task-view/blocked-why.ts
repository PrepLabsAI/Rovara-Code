// Why a task is Blocked ("Needs a person"), in plain words, for the task read's `blocked` member (G1205-215, G1205-220): the failed check's name and the last lines of its output (secrets removed), a missing project secret as its own
// reason, and the next action. Pure: the route reads the evidence pack and the output tail and hands them in. Nothing here is stored, and the stored block reason is unchanged (other readers compare it).
import { BLOCKED_FINDINGS_MAX, blockingFindings, findingIsRisk, reviewAcceptorsSentence, openSecondReviewFindings, redactBlockReason, redactText, reviewCleared, rovaraWords, withoutRestatedFindings, workflowCheckResultBroken, workflowSelectedChecks, type EvidencePack, type WorkflowSnapshot } from "@agentx/contracts";
import { blockedOnSpend } from "./state.js";

/** The most output lines, and characters, a failed check's tail carries. */
export const BLOCKED_OUTPUT_LINES = 12;
export const BLOCKED_OUTPUT_CHARS = 1_500;

/** One blocking review finding as a client shows it: a short title, and where in the code when the reviewer said so. */
export interface BlockedFinding { title: string; role: "code" | "security"; risk?: true; file?: string; line?: number }

export interface BlockedWhy {
  reason: string;
  next: string;
  actions: string[];
  failedCheck?: { name: string; output?: string };
  missingSecrets?: string[];
  /** A review block: the blocking findings (at most `BLOCKED_FINDINGS_MAX`, a restatement of an earlier round's finding counted once), and how many more there are. */
  findings?: BlockedFinding[];
  /** A review block: who can accept the findings (a sentence), so the card says it. */
  acceptBy?: string;
  moreFindings?: number;
}

/** The last lines of an output, redacted, without control characters (a tab stays a space), cut to the limits. */
export function outputTailLines(text: string): string {
  const lines = redactText(text).replace(/\r/gu, "").split("\n").map((line) => line.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trimEnd()).filter((line) => line.trim() !== "");
  const last = lines.slice(-BLOCKED_OUTPUT_LINES).join("\n");
  return last.length <= BLOCKED_OUTPUT_CHARS ? last : `…${last.slice(last.length - BLOCKED_OUTPUT_CHARS + 1)}`;
}

/** The project secrets an output says are missing: only an output that talks of a project secret names any, and only a plain variable name. */
export function missingSecretsIn(...texts: ReadonlyArray<string | undefined>): string[] {
  const names = new Set<string>();
  for (const text of texts) {
    if (text === undefined || !/project secret/iu.test(text)) continue;
    for (const match of text.matchAll(/\b([A-Z][A-Z0-9_]{2,63})\b(?:\s+is|\s+are)?\s+(?:missing|not set|not defined)/gu)) names.add(match[1]!);
    for (const match of text.matchAll(/\bmissing\s+(?:the\s+)?(?:project\s+)?(?:secret\s+)?([A-Z][A-Z0-9_]{2,63})\b/gu)) names.add(match[1]!);
  }
  return [...names].slice(0, 8);
}

const RETRY_OR_CHANGE = { next: "Retry this step, or change the plan.", actions: ["step.retry", "plan.change"] } as const;

/** What a review block offers, in the words a person reads: the action ids are the owner's three real moves (accept the findings, send the change back with a note, close the task). */
const REVIEW_BLOCK_NEXT = "Accept these findings, send the change back with a note, or close the task." as const;
export const REVIEW_BLOCK_ACTIONS = ["findings.accept", "task.send_back", "task.close"] as const;

const oneLine = (text: string, max: number): string => redactText(text).replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, max);

/** The blocking findings of the reviews that hold the code the task has now, each once: the code review's, the security review's and an open second review's (a code review's). */
function reviewBlockFindings(workflow: WorkflowSnapshot): BlockedFinding[] {
  const digest = workflow.candidate?.digest;
  if (workflow.stage !== "REVIEW" || digest === undefined) return [];
  const read = (role: "code" | "security", findings: ReadonlyArray<{ text: string; severity?: string | undefined; file?: string | undefined; line?: number | undefined }>): BlockedFinding[] =>
    withoutRestatedFindings(findings).map((finding) => {
      const file = finding.file === undefined ? undefined : oneLine(finding.file, 200);
      return {
        title: oneLine(finding.text, 160), role, ...(findingIsRisk(finding, role === "security" ? "SECURITY" : "CRITIC") ? { risk: true as const } : {}),
        ...(file === undefined || file === "" ? {} : { file, ...(finding.line === undefined ? {} : { line: finding.line }) }),
      };
    }).filter((finding) => finding.title !== "");
  const reports = (workflow.reviews ?? []).filter((report) => report.candidateDigest === digest && !reviewCleared(report, workflow.acceptedFindings));
  const code = reports.filter((report) => report.role === "CRITIC").flatMap((report) => blockingFindings(report, workflow.acceptedFindings));
  const second = openSecondReviewFindings(workflow);
  const security = reports.filter((report) => report.role === "SECURITY").flatMap((report) => blockingFindings(report, workflow.acceptedFindings));
  // The risks are named first: a person reads the ones that need an answer before the notes.
  const all = [...read("code", [...code, ...second]), ...read("security", security)];
  return [...all.filter((finding) => finding.risk === true), ...all.filter((finding) => finding.risk !== true)];
}

/** One finding as a sentence part: its title, and its place in the code in brackets. */
const findingPart = (finding: BlockedFinding): string => `${finding.title.replace(/[.\s]+$/u, "")}${finding.file === undefined ? "" : ` (${finding.file}${finding.line === undefined ? "" : `:${String(finding.line)}`})`}`;

/**
 * The reason of a task held back by a review: which review, how many problems, the first of them with their files, and the three things that work (accept the findings, send back with a note, close the task). Undefined when the
 * reviews hold nothing that blocks (a review that failed to run, say): the stored reason stands for it then.
 */
function reviewBlockWhy(workflow: WorkflowSnapshot): BlockedWhy | undefined {
  const all = reviewBlockFindings(workflow);
  if (all.length === 0) return undefined;
  const listed = all.slice(0, BLOCKED_FINDINGS_MAX);
  const roles = new Set(all.map((finding) => finding.role));
  const who = roles.size === 2 ? "The code and security reviews" : roles.has("security") ? "The security review" : "The code review";
  const more = all.length - listed.length;
  const sentence = `${who} found ${all.length === 1 ? "1 problem that blocks" : `${String(all.length)} problems that block`} this change: ${listed.map(findingPart).join("; ")}${more > 0 ? `; and ${String(more)} more` : ""}.`;
  return { reason: sentence.length <= 400 ? sentence : `${sentence.slice(0, 397).trimEnd()}...`, next: REVIEW_BLOCK_NEXT, actions: [...REVIEW_BLOCK_ACTIONS], acceptBy: reviewAcceptorsSentence(roles.has("security")), findings: listed, ...(more > 0 ? { moreFindings: more } : {}) };
}

/** The first failed (or broken) check result of the code the task holds now, with its plain name. */
function failedCheckOf(workflow: WorkflowSnapshot): { checkId: string; name: string; broken: boolean } | undefined {
  const verification = workflow.verification;
  if (verification === undefined || workflow.candidate === undefined || verification.candidateDigest !== workflow.candidate.digest) return undefined;
  const labels = new Map(workflowSelectedChecks(workflow.checkPolicy).map((check) => [check.id, check.label]));
  const result = verification.results.find((entry) => entry.status === "FAILED") ?? verification.results.find((entry) => entry.status === "UNKNOWN");
  if (result === undefined) return undefined;
  return { checkId: result.checkId, name: redactText(labels.get(result.checkId) ?? "A check").replace(/\s+/gu, " ").trim().slice(0, 120), broken: workflowCheckResultBroken(result) };
}

/** The pack's output tail reference for a recorded result (the worker numbers its checks `readiness:<index>` in the order of the recorded results). */
export function outputRefOf(workflow: WorkflowSnapshot, pack: EvidencePack | undefined, checkId: string): { sha256: string } | undefined {
  const index = workflow.verification?.results.findIndex((entry) => entry.checkId === checkId) ?? -1;
  const entry = pack?.checks.find((check) => check.checkId === `readiness:${String(index)}` || check.checkId === checkId);
  return entry?.outputTailRef === undefined ? undefined : { sha256: entry.outputTailRef.sha256 };
}

type Failed = NonNullable<ReturnType<typeof failedCheckOf>>;

/** The failed check as `blocked` carries it: its name, and the output tail when there is one. */
const failedCheckMember = (failed: Failed, output: string | undefined): { failedCheck: { name: string; output?: string } } =>
  ({ failedCheck: { name: failed.name, ...(output === undefined || output === "" ? {} : { output }) } });

/** The reason for a task blocked on a missing project secret: its names only, never a value. */
function missingSecretWhy(missing: readonly string[], failed: Failed | undefined, output: string | undefined): BlockedWhy {
  return { reason: `Missing project secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`, next: "Add it as a project secret, then retry this step.", actions: ["secret.add", "step.retry"], missingSecrets: [...missing],
    ...(failed === undefined ? {} : failedCheckMember(failed, output)) };
}

/** The reason when no check result explains the block: the stored reason (redacted), else a plain sentence. */
function storedReasonWhy(workflow: WorkflowSnapshot): BlockedWhy {
  const stored = workflow.blockReason === undefined ? undefined : redactBlockReason(rovaraWords(workflow.blockReason), 300);
  return { reason: stored === undefined || stored === "" ? "This step stopped and needs a person." : stored, ...RETRY_OR_CHANGE, actions: [...RETRY_OR_CHANGE.actions] };
}

/**
 * The words for a blocked task, or undefined when the task is not blocked (or waits for money, which has its own words). `tail` is the failed check's output as the store holds it; `setupTail` the end of the task's own setup output.
 */
export function blockedWhyOf(input: { workflow: WorkflowSnapshot | undefined; tail?: string | undefined; setupTail?: string | undefined }): BlockedWhy | undefined {
  const { workflow } = input;
  if (workflow === undefined || workflow.state !== "BLOCKED" || blockedOnSpend(workflow)) return undefined;
  const review = reviewBlockWhy(workflow);
  if (review !== undefined) return review;
  const failed = failedCheckOf(workflow);
  const output = input.tail === undefined ? undefined : outputTailLines(input.tail);
  const missing = missingSecretsIn(output, input.setupTail === undefined ? undefined : outputTailLines(input.setupTail));
  if (missing.length > 0) return missingSecretWhy(missing, failed, output);
  if (failed === undefined) return storedReasonWhy(workflow);
  return { reason: failed.broken ? `The check "${failed.name}" could not run.` : `The check "${failed.name}" failed.`, ...RETRY_OR_CHANGE, actions: [...RETRY_OR_CHANGE.actions], ...failedCheckMember(failed, output) };
}
