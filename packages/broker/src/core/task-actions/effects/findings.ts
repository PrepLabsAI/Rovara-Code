// S1: answering the blocking review findings (Fix or Accept each, a note to Accept) as a registry effect. The move is the engine's own (`resolveReviewFindings`). Risk is computed from the input: any Accept lets the pull request
// open past a finding, so it is `high` and carries a confirm that lists each accepted finding with its reason; all Fix is `money` (a paid round of coding).
// A SECURITY finding is accepted only from the Rovara web app's own page (K1): the door's surface (`via: "page"`, bound by the door, never by the press) AND the web app's verified client (`caller.webApp`, set by the host's sign-in for the door only).
// Slack and Linear are refused `needs_web` in fixed words ("A security finding is accepted on the Rovara task page." and the link to the task) before anything is written, while Fix on the same finding works. The form carries a required tick for a security accept (K5), so Code enforces it, not the page; the engine
// then makes its own check again (`requirePageForSecurityAccept`) with the real surface. Who may accept is the entry's `owner` rule (the task's owner or a People co-owner), judged before this runs.
// ONE DOOR (owner decision 12-13): the page route `POST /v1/app/tasks/{id}/review-findings` (still called by Cloud's older accept) is held to the same rules as the door: `requireFindingsRules`, and `securityAck` is its tick.
import { SECURITY_ACCEPT_WORDS, WORKFLOW_RESOLVE_FINDINGS_MAX, agentXError, openReviewFindings, workflowResolveFindingsOffered, type ActionBinding, type ActionValues, type ConfirmLines, type InputField, type TaskActionRisk, type WorkflowSnapshot } from "@agentx/contracts";
import { createTaskActions } from "../../task-flow/task-actions.js";
import type { TaskRecord } from "../../task-flow/records.js";
import type { ActionEnv, ActionCaller, Description, PressContext, Performed } from "../types.js";
import { inert, staleRefusal, textOf } from "./values.js";
import { spendIsNotBlocking, taskIsOpen } from "./moves.js";

export const findingsWhen = (task: TaskRecord): ActionBinding | undefined => {
  const workflow = task.workflow;
  if (!taskIsOpen(task) || workflow === undefined || task.purpose !== undefined || !spendIsNotBlocking(workflow) || !workflowResolveFindingsOffered(workflow)) return undefined;
  const open = openReviewFindings(workflow).length;
  return open >= 1 && open <= WORKFLOW_RESOLVE_FINDINGS_MAX && workflow.candidate !== undefined ? { revision: workflow.revision, digest: workflow.candidate.digest } : undefined;
};

/** One answer per open finding, from the form: the choice, and its note. A finding left unanswered is a missing input. */
export interface Answer { findingId: string; action: "FIX" | "ACCEPT"; note: string }
export function answersOf(workflow: WorkflowSnapshot, values: ActionValues): Answer[] {
  return openReviewFindings(workflow).map((finding) => {
    const choice = textOf(values, finding.findingId);
    return { findingId: finding.findingId, action: choice === "ACCEPT" ? "ACCEPT" : "FIX", note: textOf(values, `${finding.findingId}#note`) };
  });
}

const SECURITY_ACK_ID = "security_ack";

/** The refusal for a security accept anywhere but the web page: fixed words, said as they are (a chat shows `said`). */
const securityOnPageRefusal = (taskUrl: string | undefined): Error => agentXError("TASK_ACTION_NEEDS_WEB", SECURITY_ACCEPT_WORDS.onlyOnPage, {
  reason: "needs_web", writes: "none", said: taskUrl === undefined ? SECURITY_ACCEPT_WORDS.onlyOnPage : `${SECURITY_ACCEPT_WORDS.onlyOnPage} ${SECURITY_ACCEPT_WORDS.openTask}: ${taskUrl}`,
});

/** The accepted answers that are a security finding's. */
const securityAcceptsOf = (workflow: WorkflowSnapshot, answers: readonly Answer[]): Answer[] => {
  const security = new Set(openReviewFindings(workflow).filter((finding) => finding.role === "SECURITY").map((finding) => finding.findingId));
  return answers.filter((answer) => answer.action === "ACCEPT" && security.has(answer.findingId));
};
const securityAccepts = (workflow: WorkflowSnapshot, values: ActionValues): Answer[] => securityAcceptsOf(workflow, answersOf(workflow, values));

const accepts = (workflow: WorkflowSnapshot, values: ActionValues): Answer[] => answersOf(workflow, values).filter((answer) => answer.action === "ACCEPT");

/**
 * The rules of answering findings that hold at every door, in one place (the action door's `findings.resolve` and the web page's own route `POST /v1/app/tasks/{id}/review-findings` both call it, so there is one implementation):
 * a security accept is the web app's alone (the page surface AND the web app's verified client), every accept carries its own reason, and a security accept carries the required tick (K5). Nothing is written on a refusal.
 * Who may accept, the revision and digest the person saw, and the override rows are the engine's (`resolveReviewFindings`), the same for both.
 */
export function requireFindingsRules(workflow: WorkflowSnapshot, answers: readonly Answer[], caller: { via: string | undefined; webApp: boolean; taskUrl?: string | undefined }, tick: string | undefined): void {
  const securityAccepted = securityAcceptsOf(workflow, answers).length > 0;
  // A chat, a tool's token or any other client reads the fixed words, with nothing written.
  if (securityAccepted && (caller.via !== "page" || !caller.webApp)) throw securityOnPageRefusal(caller.taskUrl);
  if (answers.some((answer) => answer.action === "ACCEPT" && answer.note.trim() === "")) throw staleRefusal("give a reason for each finding you accept");
  if (securityAccepted && tick !== SECURITY_ACCEPT_WORDS.tickValue) throw agentXError("TASK_ACTION_NEEDS_INPUT", SECURITY_ACCEPT_WORDS.needsTick, { reason: "needs_input", writes: "none" });
}

/** The member of the web page's own route's body that carries the security tick (the door's form carries it as `security_ack`). */
export const PAGE_ROUTE_TICK_FIELD = "securityAck";

export function findingsRisk(task: TaskRecord, values: ActionValues): TaskActionRisk {
  return task.workflow !== undefined && accepts(task.workflow, values).length > 0 ? "high" : "money";
}

export async function describeFindings(_env: ActionEnv, _caller: ActionCaller, task: TaskRecord, _binding: ActionBinding, values: ActionValues): Promise<Description> {
  const workflow = task.workflow!;
  const open = openReviewFindings(workflow);
  const spec = { fields: [{
    kind: "per-item" as const, id: "findings", label: "Each blocking finding", noteMax: 1_000, noteRequiredFor: "ACCEPT",
    choices: [{ value: "FIX", label: "Fix it", selected: true }, { value: "ACCEPT", label: "Accept it (needs a reason)" }],
    items: open.map((finding) => ({ id: finding.findingId, text: inert(`${finding.role === "SECURITY" ? "Security: " : ""}${finding.text}${finding.file === undefined ? "" : ` (${finding.file}${finding.line === undefined ? "" : `:${String(finding.line)}`})`}`, 560), role: finding.role })),
  }] };
  const accepted = accepts(workflow, values);
  if (accepted.length === 0) return { spec };
  const byId = new Map(open.map((finding) => [finding.findingId, finding]));
  const acceptedLine = (answer: Answer): string => `- ${inert(byId.get(answer.findingId)?.text ?? "", 160)} (reason: ${inert(answer.note, 200)})`;
  const security = securityAccepts(workflow, values);
  const lines = [
    "These findings will no longer block the pull request:",
    ...accepted.map(acceptedLine),
    "The pull request can open with them. The reasons go in its description.",
    ...(security.length === 0 ? [] : [SECURITY_ACCEPT_WORDS.recorded]),
  ].slice(0, 20);
  const confirm: ConfirmLines = { title: "Accept these findings", lines, button: "Accept and continue", danger: true };
  // K5: accepting a security finding adds the tick, required, in the form itself: Code asks for it and checks it at the press.
  const tick: InputField[] = security.length === 0 ? [] : [{ kind: "choice", id: SECURITY_ACK_ID, label: SECURITY_ACCEPT_WORDS.tickLabel, required: true, checkbox: true, heading: SECURITY_ACCEPT_WORDS.tickHeading, lines: security.slice(0, 5).map(acceptedLine).map((line) => line.slice(0, 300)), options: [{ value: SECURITY_ACCEPT_WORDS.tickValue, label: SECURITY_ACCEPT_WORDS.tickLabel }] }];
  return { spec: { fields: [...spec.fields, ...tick] }, confirm, bound: accepted.map((answer) => [answer.findingId, answer.note]) };
}

/** The surface the engine is told, from the entry point's own binding: the web door is `page`; any chat is `slack` (the engine only names the ways it keeps). */
const methodOf = (via: string | undefined): "page" | "slack" => (via === "page" ? "page" : "slack");

export async function performFindings(ctx: PressContext): Promise<Performed> {
  const workflow = ctx.task.workflow!;
  const answers = answersOf(workflow, ctx.values);
  requireFindingsRules(workflow, answers, { via: ctx.via, webApp: ctx.caller.webApp === true, taskUrl: ctx.env.taskUrl?.(ctx.task.taskId, ctx.task) }, textOf(ctx.values, SECURITY_ACK_ID));
  const digest = ctx.binding.digest;
  if (digest === undefined) throw staleRefusal("these findings are out of date");
  await createTaskActions(ctx.deps, ctx.env.options).resolveFindings(ctx.caller, ctx.task.taskId, {
    requestId: ctx.requestId, expectedRevision: ctx.binding.revision, candidateDigest: digest,
    resolutions: answers.map((answer) => ({ findingId: answer.findingId, action: answer.action, note: answer.note })),
  }, methodOf(ctx.via));
  return { status: "started" };
}
