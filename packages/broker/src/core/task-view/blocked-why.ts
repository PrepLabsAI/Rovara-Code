// Why a task is Blocked ("Needs a person"), in plain words, for the task read's `blocked` member (G1205-215, G1205-220): the failed check's name and the last lines of its output (secrets removed), a missing project secret as its own
// reason, and the next action. Pure: the route reads the evidence pack and the output tail and hands them in. Nothing here is stored, and the stored block reason is unchanged (other readers compare it).
import { redactBlockReason, redactText, rovaraWords, workflowCheckResultBroken, workflowSelectedChecks, type EvidencePack, type WorkflowSnapshot } from "@agentx/contracts";
import { blockedOnSpend } from "./state.js";

/** The most output lines, and characters, a failed check's tail carries. */
export const BLOCKED_OUTPUT_LINES = 12;
export const BLOCKED_OUTPUT_CHARS = 1_500;

export interface BlockedWhy {
  reason: string;
  next: string;
  actions: string[];
  failedCheck?: { name: string; output?: string };
  missingSecrets?: string[];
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
  const failed = failedCheckOf(workflow);
  const output = input.tail === undefined ? undefined : outputTailLines(input.tail);
  const missing = missingSecretsIn(output, input.setupTail === undefined ? undefined : outputTailLines(input.setupTail));
  if (missing.length > 0) return missingSecretWhy(missing, failed, output);
  if (failed === undefined) return storedReasonWhy(workflow);
  return { reason: failed.broken ? `The check "${failed.name}" could not run.` : `The check "${failed.name}" failed.`, ...RETRY_OR_CHANGE, actions: [...RETRY_OR_CHANGE.actions], ...failedCheckMember(failed, output) };
}
