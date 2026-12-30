// S1: deciding the document a task waits on (a plan, the requirements or a design) as registry effects: approve, request changes, reject. The decision goes through the SAME approval gate as the web's, with the chat's method
// (`chat-slack`): the live person, the task's owner by the `owner` rule, the project grant, the risk ladder and the stale-revision refusal are the gate's. This file only turns the registry's press into the gate's request, with what
// the person saw (revision and document digest). Cut 1 offers low and medium risk only: a high risk document is decided on the web until the second cut.
import { OVERRIDE_REASON_MAX, OVERRIDE_REASON_MIN, OVERRIDE_REFUSALS, OVERRIDE_WORDS, PLAN_NEEDS_ADMIN_WORDS, agentXError, doubtedCheckSentence, overrideReasonOf, planNeedsAdmin, type ActionBinding, type ActionValues, type ConfirmLines, type InputField, type PlanCheckOverride, type TaskActionRisk } from "@agentx/contracts";
import { listDigestOf } from "../../task-flow/overrides.js";
import { PLAN_BLOCKED_WORDS, currentDocumentType, planBlockingProblems, waitingDocumentDigest } from "../../decisions/workflow-subject.js";
import type { TaskRecord } from "../../task-flow/records.js";
import type { ActionEnv, ActionCaller, Description, PlanFacts, PressContext, Performed } from "../types.js";
import { doubtWords } from "../../plan/doubt-points.js";
import { inert, listOf, textOf } from "./values.js";
import { taskIsOpen } from "./moves.js";
import { APPROVAL_REASON_MAX, BLOCKER_REASON_MAX, typedApprovalReason } from "../../design-review/approval.js";

/** What a plan decision refused for, as the registry's reasons: the gate's own words are never shown. */
const REFUSAL_REASON: Record<string, "stale" | "not_yours" | "not_offered"> = {
  stale: "stale", not_found: "stale", not_waiting: "stale", expired: "stale", invalid_outcome: "not_offered", unsupported: "not_offered", invalid: "not_offered",
  // The chat's method is not offered for this document or this risk (a high risk plan is decided on the web): the move is not on offer.
  method_not_allowed: "not_offered",
  // Paid work cannot start while the task's spend is unreadable: not on offer now (the registry has no reason of its own for it; the decision card and the plan page say why).
  spend_unreadable: "not_offered",
  // A plan above $25 is approved only by a company owner or admin: this person may not (the page and the card say why).
  needs_admin: "not_yours",
};
export function refusalOf(reason: string): Error {
  const mapped = REFUSAL_REASON[reason] ?? "not_yours";
  const code = mapped === "stale" ? "TASK_ACTION_STALE" : mapped === "not_offered" ? "TASK_ACTION_NOT_OFFERED" : "FORBIDDEN";
  // A plan above $25 refused for its approver's role says so (the fixed "not allowed" sentence would tell the asker they may approve it).
  return agentXError(code, "the decision was not taken", { reason: mapped, writes: "none", ...(reason === "needs_admin" ? { said: PLAN_NEEDS_ADMIN_WORDS } : {}) });
}

const documentWaiting = (task: TaskRecord) => {
  const workflow = task.workflow;
  if (!taskIsOpen(task) || workflow === undefined || workflow.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return undefined;
  const digest = waitingDocumentDigest(workflow);
  return digest === undefined ? undefined : { workflow, digest };
};

/**
 * The plan entries are offered while the document waits. With a person (a press, a describe) the card's facts are asked as that person: a high risk document is not offered in this cut, and a person who may not decide it is
 * offered nothing. Without one (the card the thread is given) the state alone decides, and the card's own writer leaves a high risk document without buttons.
 */
export { PLAN_BLOCKED_WORDS };
/** Whether the task's plan has blocking problems from its plan check: Approve is not offered, and the door refuses it. */
export const planApproveBlocked = (task: TaskRecord): boolean => planBlockingProblems(task.workflow).length > 0;
/** Whether a plan above $25 (the task's own stored estimate) is being approved by a person who is not a company owner or admin: Approve is not offered, and the door refuses it in `PLAN_NEEDS_ADMIN_WORDS`. */
export function planApproveNeedsAdmin(task: TaskRecord, caller: ActionCaller | undefined): boolean {
  if (caller === undefined || !planNeedsAdmin((task as { runEstimate?: { highUsd?: number } }).runEstimate?.highUsd)) return false;
  const roles = caller.principal?.roles ?? [];
  const role = caller.companyRole ?? (roles.includes("owner") ? "owner" : roles.includes("admin") ? "admin" : undefined);
  return role !== "owner" && role !== "admin";
}
/** Approve is offered like the other plan moves, except while the plan check's blocking problems stand or a plan above $25 waits on a person who is not a company owner or admin. */
export async function planApproveWhen(env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): Promise<ActionBinding | undefined> {
  return planApproveBlocked(task) || planApproveNeedsAdmin(task, caller) ? undefined : planWhen(env, task, caller);
}

/**
 * `factsOptional` (JOURNEY-CODE, J7): Ask for changes and Reject need nothing of the plan's card facts (no limit to accept, no part left out), so a plan whose facts cannot be read right now is still decided by them: the person is never left with a
 * waiting plan and no button. Approve (and Approve anyway) keep needing the facts, so what they ask the person to accept is always shown.
 */
export async function planWhen(env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined, factsOptional = false): Promise<ActionBinding | undefined> {
  const waiting = documentWaiting(task);
  if (waiting === undefined || env.plan === undefined) return undefined;
  if (caller !== undefined) {
    const facts = await env.plan.facts(caller, task).catch(() => undefined);
    if ((facts === undefined && !factsOptional) || (facts?.risk === "high" && env.plan.decidesHighRisk !== true)) return undefined;
  }
  return { revision: waiting.workflow.revision, digest: waiting.digest };
}

/**
 * Owner decision 2026-12-11: "Approve anyway", the one way past the plan check's lock. Offered ONLY while the lock stands, to the people who may approve (`plan-decider`), and only where the surface can take a typed reason
 * (`takesReasons`: the web; Slack is given a link to the page). Its binding is Approve's own (the plan version the person saw); what else they saw (the list of problems) rides in the confirm's `bound`, so a press of a list that changed is stale.
 */
export async function planApproveAnywayWhen(env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): Promise<ActionBinding | undefined> {
  // A plan above $25 needs an owner or admin to approve, however it is approved: a reader who is neither is not offered "Approve anyway" for a gate that would refuse it (`planApproveNeedsAdmin`, the same test as Approve's).
  return env.takesReasons === true && planApproveBlocked(task) && !planApproveNeedsAdmin(task, caller) ? planWhen(env, task, caller) : undefined;
}

/** A limit-raising approval: the run limit approving sets is above the one the task has. */
/** Whether the plan leaves parts of the request out, which only a person who accepted that may approve. */
export const leavesOut = (facts: PlanFacts | undefined): boolean => (facts?.notInPlan?.length ?? 0) > 0;
export const raisesLimit = (facts: PlanFacts | undefined): boolean => facts?.runLimit !== undefined && facts.runLimit.proposedUsd > (facts.runLimit.currentUsd ?? 0);

export const planApproveRisk = (_task: TaskRecord, _values: ActionValues, facts?: PlanFacts): TaskActionRisk => (facts?.risk === "high" ? "high" : raisesLimit(facts) ? "money" : "routine");
/** Going past a safety check is always `high` (a confirm that shows what is being gone past, then the typed reason). */
export const planApproveAnywayRisk = (): TaskActionRisk => "high";

const highDecidedBy = (host: { decidesHighRisk?: true | undefined } | undefined, facts: PlanFacts | undefined): boolean => facts?.risk === "high" && host?.decidesHighRisk === true;
/** A high risk document the host decides: approving it needs a line on why (the page asks for one) and a yes to a confirm that shows the risk. */
const highRiskDecided = (env: ActionEnv, facts: PlanFacts | undefined): boolean => highDecidedBy(env.plan, facts);

/** The words of the line on why and of the run limit's acceptance. */
export const REASON_WORDS = { blocker: "A line on why (this design has an open blocker)", high: "A line on why you approve this high risk plan", highDesign: "A line on why you approve this high risk design" } as const;
const limitWords = (proposed: number): string => `Accept a run limit of ${dollars(proposed)}`;

/**
 * One input the approve door requires of a plan before it approves: `reason` (a design with an open blocker, or a high risk plan the host decides), `left_out_ack` (the plan leaves a request out) and `limit_ack` (approving raises the run limit).
 * THE one place that says which of them a plan needs: the form the door describes, the checks `performApprove` makes and the plan card's `approval.fields` all read this list, so none can ask for more or less than another.
 */
export interface ApprovalInput {
  id: "reason" | "left_out_ack" | "limit_ack" | "checks" | "trust_checks" | "override_reason" | "problems_seen"; kind: "text" | "tick" | "pick_many"; label: string; required: boolean;
  /** For a tick: the exact value the door expects when it is ticked (`yes`, or the proposed run limit as a plain number string), so no client parses it out of the label. */
  value?: string;
  /** For a `pick_many` (`checks`, `trust_checks`): the options to tick and the most that may be ticked; the value sent is the list of the ticked option values. Never required. */
  options?: Array<{ value: string; label: string; selected: boolean }>;
  max?: number;
  /** For a `text`: the most characters the door takes (the gate's own limit for this input), so a form stops at it and never refuses a typed line for its length. */
  maxChars?: number;
}
/** The value of a ticked "left out" box. */
export const LEFT_OUT_VALUE = "yes";
export function approvalInputsOf(host: { decidesHighRisk?: true | undefined } | undefined, facts: PlanFacts | undefined, task?: TaskRecord): ApprovalInput[] {
  // The inputs the approval REQUIRES come first (a client that draws only the first few fields must never lose one it needs); the optional checks and the doubted checks the door also accepts (never required) follow.
  const inputs: ApprovalInput[] = [];
  if (facts !== undefined) {
    // OP-FIX-PROOFWORDS 1227: each reason input carries the limit of the gate that reads it: an open blocker's line goes on the Proof line (one line of at most `BLOCKER_REASON_MAX`), a high risk reason stays on the approval's record (`APPROVAL_REASON_MAX`).
    if (facts.reasonRequired === true) inputs.push({ id: "reason", kind: "text", label: REASON_WORDS.blocker, required: true, maxChars: BLOCKER_REASON_MAX });
    else if (highDecidedBy(host, facts)) inputs.push({ id: "reason", kind: "text", label: facts.design === true ? REASON_WORDS.highDesign : REASON_WORDS.high, required: true, maxChars: APPROVAL_REASON_MAX });
    if (leavesOut(facts)) inputs.push({ id: "left_out_ack", kind: "tick", label: LEFT_OUT_TICK, required: true, value: LEFT_OUT_VALUE });
    if (raisesLimit(facts)) inputs.push({ id: "limit_ack", kind: "tick", label: limitWords(facts.runLimit!.proposedUsd), required: true, value: String(facts.runLimit!.proposedUsd) });
  }
  if (task !== undefined) inputs.push(...[optionalChecks(task), doubtedChecks(task)].filter((input): input is ApprovalInput => input !== undefined));
  return inputs;
}
const needs = (inputs: readonly ApprovalInput[], id: ApprovalInput["id"]): boolean => inputs.some((input) => input.id === id);

/** The optional checks of the plan, as one input of the approval (the door's `checks` list). */
function optionalChecks(task: TaskRecord): ApprovalInput | undefined {
  const policy = task.workflow?.checkPolicy;
  if (policy === undefined || policy.optional.length === 0 || currentDocumentType(task.workflow!) !== "plan") return undefined;
  return { id: "checks", kind: "pick_many", label: "Optional checks to run", required: false, max: Math.min(100, policy.optional.length),
    options: policy.optional.map((check) => ({ value: check.id, label: inert(check.label, 100) || inert(check.id, 100) || "A check", selected: policy.selectedOptionalIds.includes(check.id) })) };
}
/** A `pick_many` input as the registry's form field (the Slack box and any surface that draws the registry's form). */
const pickManyField = (input: ApprovalInput): InputField => ({ kind: "pick-many", id: input.id, label: input.label, min: 0, max: input.max ?? input.options?.length ?? 0, options: input.options ?? [] });

/** D3: the checks the plan check doubted, as a tick list. A ticked check counts as proof; an unticked one still runs, and is shown as doubted. Absent when the plan check doubted none. */
export const TRUST_CHECKS_FIELD = "trust_checks";
/** The most characters of one doubted check's line: its fixed words always read in full, and the points share what is left (a tick answers every one of them, so none may be missing). */
const DOUBT_WORDS_MAX = 400;
function doubtedChecks(task: TaskRecord): ApprovalInput | undefined {
  const policy = task.workflow?.checkPolicy;
  const doubted = policy?.doubted ?? [];
  if (policy === undefined || doubted.length === 0 || currentDocumentType(task.workflow!) !== "plan") return undefined;
  return { id: TRUST_CHECKS_FIELD, kind: "pick_many", label: "Checks the plan check doubted: trust any of these so they count as proof", required: false, max: doubted.length,
    options: doubted.map((entry) => ({ value: entry.checkId, label: inert(doubtedCheckSentence({ label: entry.label, text: doubtWords(entry, task.workflow!, DOUBT_WORDS_MAX - doubtedCheckSentence({ label: entry.label, text: "" }, false).length) }, false, DOUBT_WORDS_MAX), DOUBT_WORDS_MAX) || "A check the plan check doubted", selected: false })) };
}

/** The words of the question a plan that leaves parts out puts to the person (the Slack box and any surface that draws the registry's form). */
export const LEFT_OUT_TITLE = "Approve this plan?";
export const LEFT_OUT_HEADING = "This plan leaves out:";
export const LEFT_OUT_TICK = "I accept that these parts are left out";

const dollars = (usd: number): string => `$${usd.toFixed(2)}`;

/** The form of an approval: the checks, the line on why (a design with an open blocker, or a high risk plan the host decides) and the question a plan that leaves parts out puts. The inputs are `approvalInputsOf`'s. */
function approveFields(env: ActionEnv, task: TaskRecord, facts: PlanFacts | undefined): InputField[] {
  const fields: InputField[] = [];
  const inputs = approvalInputsOf(env.plan, facts, task);
  for (const input of inputs) if (input.kind === "pick_many") fields.push(pickManyField(input));
  const reason = inputs.find((input) => input.id === "reason");
  if (reason !== undefined) fields.push({ kind: "text", id: "reason", label: reason.label, required: true, max: reason.maxChars ?? APPROVAL_REASON_MAX });
  // A plan that leaves parts out is a question put to the person: what it leaves out (each ask and why, as the plan wrote it), then one required tick box. The same list and tick the web card shows.
  const shown = (facts?.notInPlan ?? []).slice(0, 5).map((line) => inert(line, 280)).filter((line) => line !== "");
  const leftOut = inputs.find((input) => input.id === "left_out_ack");
  if (leftOut !== undefined) fields.push({ kind: "choice", id: "left_out_ack", label: "Left out of this plan", required: true, checkbox: true, heading: LEFT_OUT_HEADING, ...(shown.length === 0 ? {} : { lines: shown }), options: [{ value: leftOut.value ?? LEFT_OUT_VALUE, label: leftOut.label }] });
  return fields;
}

export async function describeApprove(env: ActionEnv, caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const facts = await env.plan!.facts(caller, task);
  const fields = approveFields(env, task, facts);
  const leftOut = leavesOut(facts) ? { title: LEFT_OUT_TITLE } : {};
  const high = highRiskDecided(env, facts);
  if (facts === undefined || (!raisesLimit(facts) && !high)) return { spec: { fields }, ...leftOut };
  const proposed = raisesLimit(facts) ? facts.runLimit!.proposedUsd : undefined;
  if (proposed !== undefined) fields.push({ kind: "choice", id: "limit_ack", label: "Run limit", required: true, options: [{ value: String(proposed), label: approvalInputsOf(env.plan, facts).find((input) => input.id === "limit_ack")!.label }] });
  return { spec: { fields }, ...approvalConfirm(facts, proposed, high), ...leftOut };
}

/** The confirm of an approval that raises the run limit and/or decides a high risk plan, and what it binds (the limit shown, and the risk of a high one). */
function approvalConfirm(facts: PlanFacts, proposed: number | undefined, high: boolean): { confirm: ConfirmLines; bound: unknown } {
  const lines = [
    `Risk: ${facts.risk}.`, ...facts.riskReasons.slice(0, 5).map((reason) => `- ${inert(reason, 120)}`),
    ...(proposed === undefined ? [] : [`Run limit now: ${facts.runLimit!.currentUsd === undefined ? "none" : dollars(facts.runLimit!.currentUsd)}. Approving sets it to ${dollars(proposed)}.`]),
    ...(facts.filesTouched === undefined ? [] : [`Files this ${facts.design === true ? "design" : "plan"} touches: ${String(facts.filesTouched)}.`]),
    ...(facts.next === undefined ? [] : [`Approving starts: ${inert(facts.next, 160)}`]),
  ];
  const confirm: ConfirmLines = { title: high ? (facts.design === true ? "Approve a high risk design" : "Approve a high risk plan") : "Approve and raise the run limit", lines, button: "Approve", danger: high };
  return { confirm, bound: high ? { risk: facts.risk, ...(proposed === undefined ? {} : { limit: proposed }) } : { limit: proposed } };
}

/** A plan that leaves parts of the request out is approved only after the person accepted that; what goes to the decision when it did. */
function requireLeftOutAcceptance(inputs: readonly ApprovalInput[], values: ActionValues): { acknowledgedNotInPlan?: true } {
  if (!needs(inputs, "left_out_ack")) return {};
  if (textOf(values, "left_out_ack") !== LEFT_OUT_VALUE) throw agentXError("TASK_ACTION_NEEDS_INPUT", "accept that the parts left out of this plan are left out first", { reason: "needs_input", writes: "none" });
  return { acknowledgedNotInPlan: true };
}

/** The doubted checks a person ticked as trusted; anything the plan check did not doubt is refused. */
function trustedChecksOf(ctx: PressContext): string[] {
  const doubted = new Set((ctx.task.workflow?.checkPolicy?.doubted ?? []).map((entry) => entry.checkId));
  const trusted = ctx.values[TRUST_CHECKS_FIELD] === undefined ? [] : listOf(ctx.values, TRUST_CHECKS_FIELD);
  if (trusted.some((id) => !doubted.has(id))) throw agentXError("TASK_ACTION_NEEDS_INPUT", "trust only a check the plan check doubted", { reason: "needs_input", writes: "none" });
  return trusted;
}

/**
 * The line on why, which a design with an open blocker and a high risk plan or design the host decides cannot be approved without. The web's own fixed words (`WEB_APPROVAL_REASON`) are no line on why (the design gate ignores them too),
 * so they cannot stand in for it. Where none is asked, whatever was typed is passed on and the approval gate judges it by its one rule (`designApprovalReason`).
 */
function approvalReason(inputs: readonly ApprovalInput[], values: ActionValues): string {
  const typed = textOf(values, "reason");
  const reason = needs(inputs, "reason") ? (typedApprovalReason(typed) ?? "") : typed;
  if (needs(inputs, "reason") && reason === "") throw agentXError("TASK_ACTION_NEEDS_INPUT", "a line on why is needed", { reason: "needs_input", writes: "none" });
  return reason;
}

export async function performApprove(ctx: PressContext): Promise<Performed> {
  // The plan check's blocking problems lock Approve: nothing is decided, so no `plan_approved` is written.
  if (planApproveBlocked(ctx.task)) throw agentXError("TASK_ACTION_NOT_OFFERED", PLAN_BLOCKED_WORDS, { reason: "not_offered", writes: "none" });
  return approveThrough(ctx, undefined);
}

/** The inputs "Approve anyway" adds: the typed reason, and the tick that says how many problems the person saw (the list is the confirm's lines). */
function overrideFields(problems: readonly string[]): InputField[] {
  const shown = problems.slice(0, 5).map((line) => inert(line, 280)).filter((line) => line !== "");
  return [
    { kind: "text", id: "override_reason", label: OVERRIDE_WORDS.reasonLabel, required: true, min: OVERRIDE_REASON_MIN, max: OVERRIDE_REASON_MAX, multiline: true },
    { kind: "choice", id: "problems_seen", label: "Problems the plan check found", required: true, checkbox: true, heading: "The plan check found:", ...(shown.length === 0 ? {} : { lines: shown }),
      options: [{ value: String(problems.length), label: OVERRIDE_WORDS.planProblemsTick(problems.length) }] },
  ];
}
/** The inputs the card lists for an "Approve anyway" (the same two as the door's form; `value` of the tick is the count to send). */
export function overrideInputsOf(task: TaskRecord): ApprovalInput[] {
  const problems = planBlockingProblems(task.workflow);
  return problems.length === 0 ? [] : [
    { id: "override_reason", kind: "text", label: OVERRIDE_WORDS.reasonLabel, required: true },
    { id: "problems_seen", kind: "tick", label: OVERRIDE_WORDS.planProblemsTick(problems.length), required: true, value: String(problems.length) },
  ];
}

export async function describeApproveAnyway(env: ActionEnv, caller: ActionCaller, task: TaskRecord): Promise<Description> {
  const problems = planBlockingProblems(task.workflow);
  if (problems.length === 0) throw agentXError("TASK_ACTION_NOT_OFFERED", "there is nothing to go past now", { reason: "not_offered", writes: "none" });
  const base = await describeApprove(env, caller, task);
  const lines = [...OVERRIDE_WORDS.planConfirmLines, ...problems.slice(0, 5).map((problem) => `- ${inert(problem, 200)}`), ...(base.confirm?.lines ?? [])].slice(0, 20);
  const confirm: ConfirmLines = { title: OVERRIDE_WORDS.planConfirmTitle, lines, button: OVERRIDE_WORDS.planConfirmButton, danger: true };
  return { spec: { fields: [...overrideFields(problems), ...base.spec.fields].slice(0, 8) }, confirm, bound: { problems: listDigestOf(problems), count: problems.length, approval: base.bound }, ...(base.title === undefined ? {} : { title: base.title }) };
}

export async function performApproveAnyway(ctx: PressContext): Promise<Performed> {
  const problems = planBlockingProblems(ctx.task.workflow);
  // What the person was shown is what is on the plan now: the confirm bound the list's digest and its count (a plan check that changed since is stale, nothing written).
  const shown = ctx.confirmed as { problems?: unknown; count?: unknown } | undefined;
  if (problems.length === 0 || shown?.problems !== listDigestOf(problems) || shown.count !== problems.length) throw agentXError("TASK_ACTION_STALE", OVERRIDE_REFUSALS.changed, { reason: "stale", writes: "none" });
  const typed = textOf(ctx.values, "override_reason");
  const reason = overrideReasonOf(typed);
  if (reason === undefined) throw agentXError("TASK_ACTION_NEEDS_INPUT", [...typed.trim()].length > OVERRIDE_REASON_MAX ? OVERRIDE_REFUSALS.reasonLong : OVERRIDE_REFUSALS.reasonShort, { reason: "needs_input", writes: "none" });
  if (textOf(ctx.values, "problems_seen") !== String(problems.length)) throw agentXError("TASK_ACTION_NEEDS_INPUT", OVERRIDE_REFUSALS.countWrong, { reason: "needs_input", writes: "none" });
  return approveThrough(ctx, { reason, problemCount: problems.length, problemsDigest: listDigestOf(problems) });
}

/** The reason the decision carries: the design or high-risk reason when there is one, else the typed reason of an override. */
const decisionReason = (reason: string, override: PlanCheckOverride | undefined): { reason?: string } => (reason !== "" ? { reason } : override === undefined ? {} : { reason: override.reason });

async function approveThrough(ctx: PressContext, override: PlanCheckOverride | undefined): Promise<Performed> {
  const host = ctx.env.plan!;
  const facts = await host.facts(ctx.caller, ctx.task);
  if (facts === undefined || (facts.risk === "high" && !highDecidedBy(host, facts))) throw agentXError("TASK_ACTION_NOT_OFFERED", "this plan is decided on the web", { reason: "not_offered", writes: "none" });
  const inputs = approvalInputsOf(host, facts);
  const acknowledged = needs(inputs, "limit_ack") ? Number(textOf(ctx.values, "limit_ack")) : undefined;
  if (acknowledged !== undefined && acknowledged !== facts.runLimit!.proposedUsd) throw agentXError("TASK_ACTION_NEEDS_INPUT", "accept the new run limit first", { reason: "needs_input", writes: "none" });
  const accepted = requireLeftOutAcceptance(inputs, ctx.values);
  const reason = approvalReason(inputs, ctx.values);
  const checks = ctx.values["checks"] === undefined ? undefined : listOf(ctx.values, "checks");
  const trusted = trustedChecksOf(ctx);
  const result = await host.decide({
    caller: ctx.caller, task: ctx.task, outcome: "approve", binding: ctx.binding, requestId: ctx.requestId,
    ...decisionReason(reason, override), ...(override === undefined ? {} : { overridePlanCheck: override }), ...(checks === undefined ? {} : { selectedOptionalCheckIds: checks }), ...(trusted.length === 0 ? {} : { trustedCheckIds: trusted }), ...(acknowledged === undefined ? {} : { acknowledgedRunLimitUsd: acknowledged }),
    ...accepted,
  });
  if (result.status === "refused") throw refusalOf(result.reason);
  return { status: result.status === "replayed" ? "replayed" : "started" };
}

const reasonField = (label: string): InputField => ({ kind: "text", id: "reason", label, required: true, max: 500, multiline: true });
export const describeRequestChanges = async (): Promise<Description> => ({ spec: { fields: [reasonField("What should change?")] } });
export const describeReject = async (): Promise<Description> => ({ spec: { fields: [reasonField("Why reject it?")] } });

async function decideWith(ctx: PressContext, outcome: "request_changes" | "reject"): Promise<Performed> {
  const reason = textOf(ctx.values, "reason");
  if (reason === "") throw agentXError("TASK_ACTION_NEEDS_INPUT", outcome === "reject" ? "say why you are rejecting this plan" : "say what should change", { reason: "needs_input", writes: "none" });
  const result = await ctx.env.plan!.decide({ caller: ctx.caller, task: ctx.task, outcome, binding: ctx.binding, requestId: ctx.requestId, reason });
  if (result.status === "refused") throw refusalOf(result.reason);
  return { status: result.status === "replayed" ? "replayed" : "done" };
}
export const performRequestChanges = (ctx: PressContext): Promise<Performed> => decideWith(ctx, "request_changes");
export const performReject = (ctx: PressContext): Promise<Performed> => decideWith(ctx, "reject");
