// S1: what a task offers now. `stateOffers` is what the task's state alone offers (for the card a thread is given: public, so it carries no right, no price and no text a person wrote); `actionsFor` is what THIS person may do now (the
// served `actions` of a task read, for a surface that renders per person); `describeAction` answers a press that needs a form or a confirm, judged for the presser FIRST, so a public card never leaks findings text, a close preview or a
// money figure to someone who may not act. All three are pure over the stored task and the person's live standing.
import { TASK_ACTION_NOTES, type ActionBinding, type ActionDescription, type ActionOffer, type ActionValues, type TaskActionId, type TaskActionRisk, type TaskViewAction, type TaskViewCore } from "@agentx/contracts";
import type { TaskRecord } from "../task-flow/records.js";
import { confirmDigestOf } from "./digest.js";
import { mayContinueSourceStop } from "./effects/source-stop.js";
import { isRefusal, judge, refusalOfError, type Judged } from "./judge.js";
import { TASK_ACTION_ENTRIES, entryOf } from "./entries.js";
import { mayDecidePlan, satisfies, standingOf } from "./standing.js";
import type { ActionCaller, ActionEnv, Standing, TaskActionEntry } from "./types.js";

const needsDialogFor = (entry: TaskActionEntry, task: TaskRecord, risk: TaskActionRisk): boolean => risk === "high" || risk === "irreversible" || (entry.dialog === undefined ? entry.describe !== undefined : entry.dialog(task));

async function offerOf(env: ActionEnv, task: TaskRecord, entry: TaskActionEntry, caller: ActionCaller | undefined): Promise<ActionOffer | undefined> {
  if (entry.who === "held") return undefined;
  const binding = await Promise.resolve(entry.when(env, task, caller as ActionCaller)).catch(() => undefined);
  if (binding === undefined) return undefined;
  const risk = entry.risk(task, {});
  return { id: entry.id, label: entry.label(task), risk, needsDialog: needsDialogFor(entry, task, risk), binding };
}

/** What a host can serve, for the offers a card shows before anyone presses (no person is known): a capability is only whether the host has it. */
export interface OfferCapabilities { plan?: boolean | undefined; merge?: boolean | undefined; people?: boolean | undefined; admins?: boolean | undefined }
const NEVER_ASKED = (): never => { throw new Error("a state-only offer asks nobody"); };

/**
 * What the task's state offers, for no one in particular (the card a thread is given: public, so it carries no right, no price and no text a person wrote). Entries that need a person (taking over a task) are left out. `env` is a full
 * environment, or just what the host can serve.
 */
export async function stateOffers(env: ActionEnv | OfferCapabilities, task: TaskRecord): Promise<ActionOffer[]> {
  const full: ActionEnv = "deps" in env ? env : {
    deps: undefined as never, options: {},
    ...(env.plan === true ? { plan: { facts: NEVER_ASKED, decide: NEVER_ASKED } } : {}),
    ...(env.merge === true ? { merge: { standing: NEVER_ASKED, readiness: NEVER_ASKED, press: NEVER_ASKED } } : {}),
    ...(env.people === true ? { people: { view: NEVER_ASKED, canTakeOwnership: NEVER_ASKED, takeOwnership: NEVER_ASKED } } : {}),
    ...(env.admins === true ? { admins: { list: NEVER_ASKED } } : {}),
  };
  const offers = await Promise.all(TASK_ACTION_ENTRIES.map((entry) => offerOf(full, task, entry, undefined)));
  return offers.filter((offer): offer is ActionOffer => offer !== undefined);
}

/** What this person may do with the task now: the entries offered by the state whose rule the person satisfies. */
export async function actionsFor(env: ActionEnv, caller: ActionCaller, task: TaskRecord, known?: Standing, options: { row?: true } = {}): Promise<ActionOffer[]> {
  // `known`: the standing the caller already read for this person and task (the standing's own call), so it is not read twice.
  const standing = known ?? await standingOf(env.deps, caller, task);
  // The plan decisions are read live by their own function, once for the three entries, and only for a task whose state offers them (`when` is pure over the stored task until a plan waits): a running task asks nothing more.
  let decidesPlan: Promise<boolean> | undefined;
  const mayDecidePlanNow = async (entry: TaskActionEntry): Promise<boolean> => {
    if (await Promise.resolve(entry.when(env, task, caller)).catch(() => undefined) === undefined) return false;
    decidesPlan ??= mayDecidePlan(env.deps, caller, task);
    return await decidesPlan;
  };
  const offers = await Promise.all(TASK_ACTION_ENTRIES.map(async (entry) => {
    // TODAY-SPEED 1214: a list row (`row`) is never offered the take-over: no gate of the task view reads it, and its `when` reads the People list's registry and the creator's record for every row.
    if (options.row === true && entry.who === "take-over") return undefined;
    // The merge standing is a read of its own (the pull request's people and the project's admins): it is asked only for a task whose state offers the merge at all (`when` is pure over the stored task for that entry), never for every task read.
    const may = entry.who === "merge" ? (env.merge === undefined || await Promise.resolve(entry.when(env, task, caller)).catch(() => undefined) === undefined ? false : (await env.merge.standing(caller, task).catch(() => ({ may: false }))).may) : entry.who === "take-over" ? standing !== undefined : entry.who === "plan-decider" ? await mayDecidePlanNow(entry) : (mayContinueSourceStop(entry.id, standing, task) ?? satisfies(entry.who, standing));
    return may ? offerOf(env, task, entry, caller) : undefined;
  }));
  return offers.filter((offer): offer is ActionOffer => offer !== undefined);
}

/** What a declared exclusion says, for a surface that lists the actions it does not offer. */
export const declaredExclusions = (): Array<{ id: TaskActionId; reason: string }> => Object.entries(TASK_ACTION_NOTES).map(([id, reason]) => ({ id: id as TaskActionId, reason: reason ?? "" }));

/**
 * The form and the confirm of one press, for the person who pressed. A refusal (not found, not yours, not offered, stale) is answered INSTEAD of a spec. The confirm digest hashes what this confirm showed this person at this state.
 */
export async function describeAction(env: ActionEnv, caller: ActionCaller, press: { actionId: string; taskId: string; binding: unknown; values?: ActionValues | undefined; /** The judgment the entry point just made of this very press (the web door's), so it is not made twice. */ judged?: Judged | undefined }): Promise<ActionDescription> {
  const judged = press.judged ?? await judge(env, caller, press);
  if (isRefusal(judged)) return { status: "refused", code: judged.code, reason: judged.reason };
  const { entry, task, binding } = judged;
  try {
    const description = entry.describe === undefined ? { spec: { fields: [] } } : await entry.describe(env, caller, task, binding, press.values ?? {});
    const confirmDigest = description.confirm === undefined ? undefined : confirmDigestOf({ action: entry.id, taskId: task.taskId, personId: caller.principal.personId, binding, confirm: description.confirm, bound: description.bound });
    return { status: "ok", label: entry.label(task), ...(description.title === undefined ? {} : { title: description.title }), spec: description.spec, ...(description.confirm === undefined ? {} : { confirm: description.confirm }), ...(confirmDigest === undefined ? {} : { confirmDigest }), binding };
  } catch (error) {
    const failed = refusalOfError(error);
    return { status: "refused", code: failed.code, reason: failed.reason, ...(failed.said === undefined ? {} : { said: failed.said }) };
  }
}

export type { ActionBinding };

/**
 * JOURNEY-CODE (J13): the form each action of a task view needs, in the registry's own field shapes, so a surface draws any form from the view and keeps no table of forms by action id. The form is the entry's own `describe` (the list the door
 * validates `values` with), asked for the binding the view offers. Two moves are left to the door's confirm answer: Close (its form depends on a read of the workspace) and Merge (its form is `mergeApproval.fields`, and describing it reads the
 * pull requests). A form that cannot be described now (a refusal, a read that failed) leaves its action without `fields`, never fails the view; an action with no input has none.
 */
const FORM_AT_THE_PRESS: ReadonlySet<string> = new Set(["task.close", "task.merge", "people.take-ownership", "people.view"]);

async function formOf(env: ActionEnv, caller: ActionCaller, task: TaskRecord, action: TaskViewAction): Promise<TaskViewAction> {
  const entry = entryOf(action.id as TaskActionId);
  if (entry?.describe === undefined || FORM_AT_THE_PRESS.has(action.id) || !action.allowed || action.href !== undefined || action.binding === undefined) return action;
  const described = await entry.describe(env, caller, task, action.binding, {}).catch(() => undefined);
  if (described === undefined || described.spec.fields.length === 0) return action;
  return { ...action, fields: described.spec.fields, ...(described.title === undefined ? {} : { title: described.title }) };
}

/** The view with each of its actions (the primary, the secondary ones and the stop's) carrying its form. */
export async function formsOf(env: ActionEnv, caller: ActionCaller, task: TaskRecord, view: TaskViewCore): Promise<TaskViewCore> {
  const [action, secondary, stopAction] = await Promise.all([
    view.action === undefined ? undefined : formOf(env, caller, task, view.action),
    Promise.all(view.secondary.map((entry) => formOf(env, caller, task, entry))),
    view.stop === undefined ? undefined : formOf(env, caller, task, view.stop.action),
  ]);
  return { ...view, ...(action === undefined ? {} : { action }), secondary, ...(view.stop === undefined || stopAction === undefined ? {} : { stop: { ...view.stop, action: stopAction } }) };
}
