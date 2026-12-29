// Why a task is Blocked ("Needs a person"), in plain words, for the task read's `blocked` member (G1205-215, G1205-220): the failed check's name and the last lines of its output (secrets removed), a missing project secret as its own
// reason, and the next action. Pure: the route reads the evidence pack and the output tail and hands them in. Nothing here is stored, and the stored block reason is unchanged (other readers compare it).
import {
  BLOCKED_FINDINGS_MAX, KEEP_GOING_UNREADABLE, plainFindingText, outsidePlanNote, WORKFLOW_BLOCK_REASONS, blockingFindings, findingIsRisk, isPlanUnreadableBlockReason, planUnreadableWords, reviewAcceptorsSentence, openSecondReviewFindings, readStop, redactBlockReason, typedStopOf, stopOf, stopForReader, redactText, reviewCleared, rovaraWords,
  spentOfLimitWords, storedPlanUnreadableCategory, withoutRestatedFindings, workflowCheckResultBroken, workflowSelectedChecks, workflowStopOf, legacyWorkflowStopOf, type EvidencePack, type KeepGoingAnswererNow, type TypedStop, type WorkflowSnapshot,
} from "@agentx/contracts";
import { autoFixAskReasonSentence, type AutoFixAsk } from "../../developer/autofix-messages.js";
import { workflowDocumentName } from "../../developer/workflow-messages.js";
import { pausedAtLimit } from "../task-flow/keep-going.js";
import { blockedOnSpend } from "./state.js";

/** The most output lines, and characters, a failed check's tail carries. */
export const BLOCKED_OUTPUT_LINES = 12;
export const BLOCKED_OUTPUT_CHARS = 1_500;

/** One blocking review finding as a client shows it: a short title, and where in the code when the reviewer said so. */
export interface BlockedFinding { title: string; role: "code" | "security"; risk?: true; file?: string; line?: number }

/**
 * What kind of stop this is: the ONE answer to "why did this task stop" that every surface (web, Slack, Linear, email) words itself from. `check_disputed` is reserved for the plan check's doubted checks (its own lane builds it); a client
 * that meets a kind it does not know shows `reason`, `next` and the actions all the same.
 */
export const BLOCKED_KINDS = ["plan_format", "checks_failed", "check_disputed", "review_block", "paused_at_limit", "step_failed", "setup", "needs_reapproval"] as const;
export type BlockedKind = (typeof BLOCKED_KINDS)[number];

/** The most characters of a stop's reason (the wire's own limit). */
const REASON_MAX = 400;
/** A sentence cut to the wire's limit, on a word where it can. */
const cut = (text: string, max = REASON_MAX): string => (text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`);

/** A reason with the unplanned-files note of the flow ("Changed 2 files the plan did not name: ...") after it, both cut so the whole stays inside the wire's limit; the reason alone when the change touched no file the plan did not name. */
function withOutsidePlan(text: string, workflow: Pick<WorkflowSnapshot, "flow">): string {
  const note = outsidePlanNote(workflow.flow);
  return note === "" ? cut(text) : `${cut(text, REASON_MAX - 161)} ${cut(note, 160)}`;
}

export interface BlockedWhy {
  /** What kind of stop it is. Every stop has one. */
  kind: BlockedKind;
  /** One plain sentence that says why. Never empty. */
  reason: string;
  /** What the person can do, in words. Never empty. */
  next: string;
  /** The moves that work, as ids (`step.retry`, `keep_going`, ...). Never empty. */
  actions: string[];
  /** The id in `actions` to show as the main button, when one move is the usual one. */
  primary?: string;
  /** The failed checks, each with the last lines of its output (secrets removed). */
  detail?: Array<{ label: string; output?: string }>;
  failedCheck?: { name: string; output?: string };
  missingSecrets?: string[];
  /** A task paused at its limit: who answers "Keep going", and the decision card that carries the question (the card has the figures; this record has none, so a member never reads a dollar amount here). */
  keepGoing?: { answerer: KeepGoingAnswererNow; cardId: string };
  /** A review block: the blocking findings (at most `BLOCKED_FINDINGS_MAX`, a restatement of an earlier round's finding counted once), and how many more there are. */
  findings?: BlockedFinding[];
  /** A review block: who can accept the findings (a sentence), so the card says it. */
  acceptBy?: string;
  moreFindings?: number;
  /** The typed stop (code, cause, who can fix it, action) of a block that was an unplanned failure, carried unchanged from where it was written (the workflow's `blockStop`). Absent for a planned gate (a limit pause, findings to accept) and for a block older than the typed stop. */
  stop?: TypedStop;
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

const RETRY_OR_CHANGE = { next: "Retry this step, or change the plan.", actions: ["step.retry", "plan.change"], primary: "step.retry" } as const;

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
        title: oneLine(plainFindingText(finding.text), 160), role, ...(findingIsRisk(finding, role === "security" ? "SECURITY" : "CRITIC") ? { risk: true as const } : {}),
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
  return { kind: "review_block", reason: withOutsidePlan(sentence, workflow), next: REVIEW_BLOCK_NEXT, actions: [...REVIEW_BLOCK_ACTIONS], acceptBy: reviewAcceptorsSentence(roles.has("security")), findings: listed, ...(more > 0 ? { moreFindings: more } : {}) };
}

/** The first failed (or broken) check result of the code the task holds now, with its plain name. */
function failedCheckOf(workflow: Pick<WorkflowSnapshot, "verification" | "candidate" | "checkPolicy">): { checkId: string; name: string; broken: boolean; missingSecrets: readonly string[] } | undefined {
  const verification = workflow.verification;
  if (verification === undefined || workflow.candidate === undefined || verification.candidateDigest !== workflow.candidate.digest) return undefined;
  const labels = new Map(workflowSelectedChecks(workflow.checkPolicy).map((check) => [check.id, check.label]));
  const result = verification.results.find((entry) => entry.status === "FAILED") ?? verification.results.find((entry) => entry.status === "UNKNOWN");
  if (result === undefined) return undefined;
  return { checkId: result.checkId, name: redactText(labels.get(result.checkId) ?? "A check").replace(/\s+/gu, " ").trim().slice(0, 120), broken: workflowCheckResultBroken(result), missingSecrets: result.missingSecrets ?? [] };
}

/** The pack's output tail reference for a recorded result (the worker numbers its checks `readiness:<index>` in the order of the recorded results). */
export function outputRefOf(workflow: WorkflowSnapshot, pack: EvidencePack | undefined, checkId: string): { sha256: string } | undefined {
  const index = workflow.verification?.results.findIndex((entry) => entry.checkId === checkId) ?? -1;
  const entry = pack?.checks.find((check) => check.checkId === `readiness:${String(index)}` || check.checkId === checkId);
  return entry?.outputTailRef === undefined ? undefined : { sha256: entry.outputTailRef.sha256 };
}

/** The name of the check that failed on the code the task holds now (not one that could not run, and not one that names a missing project secret: those have their own words), or undefined. */
export function failedCheckNameOf(workflow: Pick<WorkflowSnapshot, "verification" | "candidate" | "checkPolicy">): string | undefined {
  const failed = failedCheckOf(workflow);
  return failed === undefined || failed.broken || failed.missingSecrets.length > 0 || workflow.verification?.results.find((entry) => entry.checkId === failed.checkId)?.status !== "FAILED" ? undefined : failed.name;
}

type Failed = NonNullable<ReturnType<typeof failedCheckOf>>;

/** The failed check as `blocked` carries it: its name, and the output tail when there is one. */
const failedCheckMember = (failed: Failed, output: string | undefined): { failedCheck: { name: string; output?: string }; detail: Array<{ label: string; output?: string }> } => {
  const shown = output === undefined || output === "" ? {} : { output };
  return { failedCheck: { name: failed.name, ...shown }, detail: [{ label: failed.name, ...shown }] };
};

/** The secrets a blocked task is missing: the failed check's own typed names first, then the ones the check output or the setup output says. */
function secretNamesOf(failed: Failed | undefined, output: string | undefined, setupTail: string | undefined): string[] {
  const fromSetup = setupTail === undefined ? undefined : outputTailLines(setupTail);
  return [...new Set([...(failed?.missingSecrets ?? []), ...missingSecretsIn(output, fromSetup)])].slice(0, 8);
}

/** The reason for a task blocked on a missing project secret: its names only, never a value. */
function missingSecretWhy(missing: readonly string[], failed: Failed | undefined, output: string | undefined): BlockedWhy {
  // Typed where the names were read (the check result's own `missingSecrets`, or the output's "project secret" sentence): who can fix it, and the action that does.
  const stop = stopOf("SECRET_MISSING", { secret: missing.join(", "), ...(failed === undefined ? {} : { check: failed.name }) });
  return { kind: "setup", reason: cut(`Missing project secret${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`), next: "Add it as a project secret, then retry this step.", actions: ["secret.add", "step.retry"], primary: "secret.add", missingSecrets: [...missing], stop,
    ...(failed === undefined ? {} : failedCheckMember(failed, output)) };
}

/** The stored reason (redacted), else a plain sentence: never blank. */
function storedReasonOf(workflow: WorkflowSnapshot): string {
  const stored = workflow.blockReason === undefined ? undefined : redactBlockReason(rovaraWords(workflow.blockReason), 300);
  return stored === undefined || stored === "" ? "This step stopped and needs a person." : stored;
}

/** The block reasons whose words say a message of the owner's asks for a change outside the approved plan: the plan has to be approved again before work goes on. */
const REAPPROVAL_REASONS: readonly string[] = [WORKFLOW_BLOCK_REASONS.liveSteerReapproval, WORKFLOW_BLOCK_REASONS.liveSteerReapprovalCoding, WORKFLOW_BLOCK_REASONS.liveSteerReapprovalRevise];

/** The reason when no check result explains the block: the stored reason, as a step that failed, a change that needs the plan approved again, or a setup that did not finish. */
function storedReasonWhy(workflow: WorkflowSnapshot): BlockedWhy {
  const reason = cut(storedReasonOf(workflow));
  const kind: BlockedKind = REAPPROVAL_REASONS.includes(workflow.blockReason ?? "") ? "needs_reapproval" : SETUP_REASONS.includes(workflow.blockReason ?? "") ? "setup" : "step_failed";
  return { kind, reason, ...RETRY_OR_CHANGE, actions: [...RETRY_OR_CHANGE.actions] };
}

/** The block reasons that say the project's setup, not the change, stopped the step. */
const SETUP_REASONS: readonly string[] = [WORKFLOW_BLOCK_REASONS.setupChangedFiles, WORKFLOW_BLOCK_REASONS.leftoverProcesses];

/** The checks never commit: where they found unsaved files the way on is coding again, whatever an earlier round's results say. */
function unsavedFilesWhy(workflow: WorkflowSnapshot): BlockedWhy | undefined {
  if (workflow.stage !== "VERIFY" || workflow.blockReason !== WORKFLOW_BLOCK_REASONS.filesNotSaved) return undefined;
  return { kind: "step_failed", reason: cut(storedReasonOf(workflow)), next: "Retry coding, or close the task.", actions: ["work.send-back", "task.close"], primary: "work.send-back" };
}

/** What a task whose plan could not be read says: the one fixed sentence (shared with Slack), and the two moves that work. */
function planFormatWhy(workflow: WorkflowSnapshot, unreadable: PlanUnreadableFacts | undefined): BlockedWhy {
  const mine = unreadable !== undefined && unreadable.workflowRevision === workflow.revision ? unreadable : undefined;
  const reason = planUnreadableWords({ name: workflowDocumentName(workflow), category: mine === undefined ? "other" : storedPlanUnreadableCategory(mine), autoRetried: mine?.autoRetried });
  return { kind: "plan_format", reason: cut(reason), next: "Retry planning (it gets the problems found), or close the task.", actions: ["step.retry", "task.close"], primary: "step.retry" };
}

/** A task paused at its limit is not failed: it waits for a person to say "Keep going". The words say what was spent when the stop knows it; the action is the one move that works, or only a close when nothing more may be added. */
function pausedAtLimitWhy(workflow: WorkflowSnapshot, taskId: string | undefined, keepGoing: KeepGoingFacts | undefined, showMoney: boolean): BlockedWhy {
  const stop = workflowStopOf(workflow) ?? legacyWorkflowStopOf(workflow) ?? readStop(workflow.stop);
  const figure = stop === undefined || !showMoney ? undefined : spentOfLimitWords(stop.spentMicros, stop.limitMicros);
  const reason = `Paused at its limit${figure === undefined ? "" : ` (${figure})`}. The task has not failed: nothing was lost.`;
  // The limit or the company's maximum could not be read: neither "at the company's limit" nor "Keep going", only a second look (Check again) or a close.
  if (keepGoing === "unknown") return { kind: "paused_at_limit", reason, next: KEEP_GOING_UNREADABLE, actions: ["check_again", "task.close"], primary: "check_again" };
  if (keepGoing === "no_room") return { kind: "paused_at_limit", reason, next: "This task is at the company's limit for one task. Close it, or start a new task.", actions: ["task.close"], primary: "task.close" };
  return {
    kind: "paused_at_limit", reason, next: "Choose Keep going to add more and continue, or close the task.", actions: ["keep_going"], primary: "keep_going",
    ...(taskId === undefined ? {} : { keepGoing: { answerer: keepGoing?.answerer ?? "task_owner", cardId: `approve_spend:${taskId}` } }),
  };
}

/** What the store and the task record add to the workflow, for the words of a stop. */
export interface PlanUnreadableFacts { workflowRevision: number; category?: string | undefined; errors?: readonly string[] | undefined; autoRetried?: boolean | undefined }
/** Whether a paused task can be answered: "no_room" when the company's maximum leaves nothing to add; "unknown" when its limit or the maximum could not be read just now; else who answers. */
export type KeepGoingFacts = "no_room" | "unknown" | { answerer: KeepGoingAnswererNow };

/**
 * The stop record of a blocked task, or undefined when the task is not blocked (or waits for money other than its own limit, which has its own words). `tail` is the failed check's output as the store holds it; `setupTail` the end of
 * the task's own setup output; `planUnreadable` the task's record of why its plan could not be read; `autofixAsk` Rovara's record of why it asked a person instead of fixing; `keepGoing` whether and by whom a paused task can be answered; `showMoney` whether the reader may see money (the dollar figures of a pause are left out for everyone else).
 */
function blockedWhyBase(input: { workflow: WorkflowSnapshot | undefined; taskId?: string | undefined; tail?: string | undefined; setupTail?: string | undefined; planUnreadable?: PlanUnreadableFacts | undefined; autofixAsk?: AutoFixAsk | undefined; keepGoing?: KeepGoingFacts | undefined; showMoney?: boolean | undefined }): BlockedWhy | undefined {
  const { workflow } = input;
  if (workflow === undefined || workflow.state !== "BLOCKED") return undefined;
  // A task held at its own limit is paused, never failed: it is answered by "Keep going", and says so.
  if (pausedAtLimit(workflow)) return pausedAtLimitWhy(workflow, input.taskId, input.keepGoing, input.showMoney === true);
  if (blockedOnSpend(workflow)) return undefined;
  const held = reviewBlockWhy(workflow) ?? unsavedFilesWhy(workflow);
  if (held !== undefined) return held;
  if (workflow.stage === "PLAN" && isPlanUnreadableBlockReason(workflow.blockReason)) return planFormatWhy(workflow, input.planUnreadable);
  const failed = failedCheckOf(workflow);
  const output = input.tail === undefined ? undefined : outputTailLines(input.tail);
  const missing = secretNamesOf(failed, output, input.setupTail);
  if (missing.length > 0) return missingSecretWhy(missing, failed, output);
  if (failed === undefined) return storedReasonWhy(workflow);
  const ask = input.autofixAsk !== undefined && input.autofixAsk.workflowRevision === workflow.revision ? input.autofixAsk : undefined;
  const why = failed.broken ? `The check "${failed.name}" could not run.` : `The check "${failed.name}" failed.`;
  // Why Rovara asked a person instead of fixing it by itself (its record, for this blocked revision), in the card's own words.
  const asked = ask === undefined ? "" : ` ${autoFixAskReasonSentence(ask.reason, ask.capUsd, true, ask.codes)}`;
  return { kind: "checks_failed", reason: withOutsidePlan(`${why}${asked}`, workflow), ...RETRY_OR_CHANGE, actions: [...RETRY_OR_CHANGE.actions], ...failedCheckMember(failed, output) };
}

/**
 * The typed stop of a blocked workflow, from what the workflow itself holds (no output tail): the stop written where the block happened, else a missing project secret named by the failed check's own typed result. The task view reads
 * this, so the page and the `blocked` record say the same stop; undefined when nothing typed it (the view then types the block from where it happened).
 */
export function typedBlockStopOf(workflow: Pick<WorkflowSnapshot, "state" | "blockReason" | "blockStop" | "verification" | "candidate" | "checkPolicy">): TypedStop | undefined {
  const stored = typedStopOf(workflow);
  if (stored !== undefined) return stored;
  const failed = workflow.state === "BLOCKED" ? failedCheckOf(workflow) : undefined;
  return failed === undefined || failed.missingSecrets.length === 0 ? undefined : stopOf("SECRET_MISSING", { secret: failed.missingSecrets.slice(0, 8).join(", "), check: failed.name });
}

/** The stop record of a blocked task, with its typed stop (read from the workflow, unchanged) when the block was an unplanned failure. `mayPress` says per action id whether this reader may press it (left out: every action is offered). */
export function blockedWhyOf(input: Parameters<typeof blockedWhyBase>[0] & { mayPress?: ((actionId: string) => boolean) | undefined }): BlockedWhy | undefined {
  const why = blockedWhyBase(input);
  const stop = why === undefined || why.kind === "paused_at_limit" || why.stop !== undefined || input.workflow === undefined ? undefined : typedStopOf(input.workflow);
  if (why === undefined || (stop === undefined && why.stop === undefined)) return why;
  const { mayPress } = input;
  const shown = (value: TypedStop): TypedStop => (mayPress === undefined ? value : stopForReader(value, mayPress));
  if (stop === undefined) return { ...why, stop: shown(why.stop!) };
  // A block that only says "this step stopped" is told with the stop's own cause, so the page, the card and the stop say one thing; a block with its own words (failed checks, a missing secret, the plan format) keeps them, and so does a last-resort PLATFORM_ERROR, whose generic cause would say less.
  return { ...why, ...(why.kind === "step_failed" && stop.code !== "PLATFORM_ERROR" ? { reason: cut(stop.cause) } : {}), stop: shown(stop) };
}
