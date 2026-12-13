// PROMPT-CHECKS (finish c): the plan card's three AI behaviour moves as registry entries: `prompt_check.edit`, `prompt_check.delete`, `prompt_check.add`. Their forms are the registry's own `InputField` list (`promptCheckActionFields`, from the
// waiting plan itself), and the press is checked by the pure reducer (`applyPromptCheckAction`: the plan's own schema decides what a case may hold). An edit is a PLAN REVISION: the press is the plan's own "Ask for changes" with a reason
// Code writes from the reducer's result (which case, with the person's exact words; the gate keeps 500 characters, so the forms take a short input), so the planner revises the plan, the plan check runs again, and the person approves the revised plan, whose digest freezes the new inputs. Nothing here writes a
// plan of its own, and nobody who may not decide the plan is offered or allowed these (`plan-decider`, the plan's own binding).
import { PROMPT_CHECK_LIMITS, agentXError, applyPromptCheckAction, promptCheckActionFields, type ActionBinding, type PlanDocument, type PromptCheck, type PromptCheckActionId, type TaskActionRisk } from "@agentx/contracts";
import type { TaskRecord } from "../../task-flow/records.js";
import { waitingPlanDocumentOf } from "../../task-view/plan-card.js";
import type { ActionCaller, ActionEnv, Description, PressContext, Performed } from "../types.js";
import { planWhen, refusalOf } from "./plan.js";

export const promptCheckRisk = (): TaskActionRisk => "routine";

/** The waiting plan document of the task, read from its own folder (undefined when the task waits on no structured plan or it does not read). */
async function waitingPlan(env: ActionEnv, task: TaskRecord): Promise<PlanDocument | undefined> {
  const artifacts = env.deps.artifacts;
  if (artifacts === undefined) return undefined;
  const read = async (objectKey: string, maxBytes: number): Promise<string | undefined> => { const bytes = await artifacts.get(objectKey, maxBytes); return bytes === undefined ? undefined : new TextDecoder("utf-8", { fatal: true }).decode(bytes); };
  return await waitingPlanDocumentOf(read, task).catch(() => undefined);
}

const claimsOf = (plan: PlanDocument): Array<{ id: string; text: string }> => plan.claims.filter((claim) => !claim.id.includes(".")).map((claim) => ({ id: claim.id, text: claim.text }));

/** Offered while the plan waits on a person who may decide it (the same binding as Ask for changes). Edit and delete need an input to act on, add room for one more; that is judged at describe and at the press, on the plan as it is. */
export function promptCheckWhen() {
  return (env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): Promise<ActionBinding | undefined> => planWhen(env, task, caller, true);
}

const notOffered = (words: string): never => { throw agentXError("TASK_ACTION_NOT_OFFERED", words, { reason: "not_offered", writes: "none" }); };

/** The form of the move, from the waiting plan. */
export function describePromptCheck(action: PromptCheckActionId) {
  return async (env: ActionEnv, _caller: ActionCaller, task: TaskRecord): Promise<Description> => {
    const plan = await waitingPlan(env, task);
    if (plan === undefined) return notOffered("this task's plan cannot be read right now");
    const cases = plan.promptChecks ?? [];
    if (action !== "prompt_check.add" && cases.length === 0) return notOffered("this plan has no AI behaviour inputs");
    if (action === "prompt_check.add" && cases.length >= PROMPT_CHECK_LIMITS.cases) return notOffered(`a plan holds at most ${String(PROMPT_CHECK_LIMITS.cases)} AI behaviour inputs`);
    return { spec: { fields: shortForm(promptCheckActionFields(action, plan, claimsOf(plan))) } };
  };
}

/**
 * The plan's request for changes keeps at most 500 characters (the approval gate's own cut), so the forms here take a short input and a short rule, and the reason Code writes for the planner names the case and gives the person's exact
 * words: never cut, refused instead when it would not fit.
 */
export const PROMPT_CHECK_REASON_MAX = 500;
const FORM_INPUT_MAX = 260;
const FORM_RULE_MAX = 120;
const shortForm = (fields: ReturnType<typeof promptCheckActionFields>): ReturnType<typeof promptCheckActionFields> =>
  fields.map((field) => (field.kind === "text" && field.id === "input" ? { ...field, max: FORM_INPUT_MAX } : field.kind === "text" && field.id === "rule" ? { ...field, max: FORM_RULE_MAX } : field));

const quoted = (text: string): string => JSON.stringify(text.replace(/\s+/gu, " ").trim());
/** The reason for the planner, from the reducer's result: which case, and the person's exact words. Undefined when it would pass the gate's cut. */
export function promptCheckChangeReason(action: PromptCheckActionId, before: readonly PromptCheck[], after: readonly PromptCheck[] | undefined): string | undefined {
  const now = after ?? [];
  const reason = action === "prompt_check.delete" ? removalReason(before, now) : action === "prompt_check.add" ? additionReason(before, now) : editReason(before, now);
  return reason !== undefined && [...reason].length <= PROMPT_CHECK_REASON_MAX ? reason : undefined;
}

const KEEP_REST = " Keep every other part of the plan as it is.";
const rubricOf = (check: PromptCheck): PromptCheck["rules"][number] | undefined => check.rules.find((entry) => entry.kind === "rubric");

function removalReason(before: readonly PromptCheck[], now: readonly PromptCheck[]): string {
  const gone = before.find((check) => !now.some((other) => other.id === check.id));
  return `Remove AI behaviour input ${gone?.id ?? "?"} from promptChecks.${KEEP_REST}`;
}

function additionReason(before: readonly PromptCheck[], now: readonly PromptCheck[]): string | undefined {
  const added = now.find((check) => !before.some((other) => other.id === check.id));
  if (added === undefined) return undefined;
  const rule = rubricOf(added);
  return `Add AI behaviour input ${added.id} to promptChecks (drafted, ${added.role === "proves" ? `proves ${added.proves.join(", ")}` : "guards"}): input ${quoted(added.input)}; passes when ${quoted(rule?.kind === "rubric" ? rule.text : "")}.${KEEP_REST}`;
}

function editReason(before: readonly PromptCheck[], now: readonly PromptCheck[]): string | undefined {
  const edited = now.find((check) => { const old = before.find((other) => other.id === check.id); return old !== undefined && JSON.stringify(old) !== JSON.stringify(check); });
  if (edited === undefined) return undefined;
  const rule = rubricOf(edited);
  return `Change AI behaviour input ${edited.id} in promptChecks (now drafted): input ${quoted(edited.input)}${rule?.kind === "rubric" ? `; passes when ${quoted(rule.text)}` : ""}.${KEEP_REST}`;
}

export function performPromptCheck(action: PromptCheckActionId) {
  return async (ctx: PressContext): Promise<Performed> => {
    const plan = await waitingPlan(ctx.env, ctx.task);
    if (plan === undefined || ctx.env.plan === undefined) return notOffered("this task's plan cannot be read right now");
    const values = Object.fromEntries(Object.entries(ctx.values).map(([key, value]) => [key, typeof value === "string" ? value : Array.isArray(value) ? value[0] : undefined]));
    const applied = applyPromptCheckAction(action, plan, values, claimsOf(plan).map((claim) => claim.id));
    if (!applied.ok) throw agentXError("TASK_ACTION_NEEDS_INPUT", applied.why, { reason: "needs_input", writes: "none" });
    const reason = promptCheckChangeReason(action, plan.promptChecks ?? [], applied.checks);
    if (reason === undefined) throw agentXError("TASK_ACTION_NEEDS_INPUT", "nothing changed, or the input is too long to send as a change: shorten it", { reason: "needs_input", writes: "none" });
    const result = await ctx.env.plan.decide({ caller: ctx.caller, task: ctx.task, outcome: "request_changes", binding: ctx.binding, requestId: ctx.requestId, reason });
    if (result.status === "refused") throw refusalOf(result.reason);
    return { status: result.status === "replayed" ? "replayed" : "done" };
  };
}
