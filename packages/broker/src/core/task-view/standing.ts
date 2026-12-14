// F2-A: `taskStandingFor`, the ONE function that says where a task stands for one person: its phase, step and strip, the pill THIS reader sees, who it waits on when that is not them, and the moves they may make now. The person-free
// half is `stateOf` (`state.ts`, shared with the stored session summary); the moves are S1's `actionsFor`, unchanged (ONE actions field; the owner-or-admin rule of Stop stays S1's). The name `standingOf` is S1's (who a person is to a
// task) and stays; this is what the task looks like to them.
//
// The pill is derived from the reader, so no surface looks a decision up itself: `Needs you` for the person the decision waits on (the owner, a co-owner), `Needs the task owner` for anyone else who may read it, `In review` while a pull
// request waits (merge is never a "Needs you" move), `Waiting` for every system wait. A person who may not read the task gets no standing at all (undefined: the surface says "not found").
import { ADMIN_NAMES_MAX, ADMIN_WAIT_WORDS, DECISION_MOVES, ROLE_WORDS, adminWaitNamesLine, planNeedsAdmin, pillOf, type ActionOffer, type RoleKey, type TaskAdminWait, type TaskRowProof, type TaskStandingMembers, type TaskStatus, type TaskViewCore } from "@agentx/contracts";
import { waitsOnAdminRule } from "../decisions/waiting-index.js";
import { planApproveBlocked, planApproveNeedsAdmin } from "../task-actions/effects/plan.js";
import { actionsFor, formsOf } from "../task-actions/offers.js";
import { standingOf } from "../task-actions/standing.js";
import type { ActionCaller, ActionEnv, Standing } from "../task-actions/types.js";
import type { TaskRecord } from "../task-flow/records.js";
import { standingFactsOf, type ExtraFacts } from "./facts.js";
import { stateOf, type StandingFacts } from "./state.js";
import { prChecksOf, projectTaskViewCore, viewNeedsOffers } from "./view.js";

/**
 * What `taskStandingFor` answers: the standing for this reader (served as `standing`), the person-free status line (served as `statusView`, never person-specific), and the core of the task view for this reader (`view`: the
 * stage, the status word, the headline, whose move, the one action, the stop or the wait). All three come from the one call, so the task read, a list row and the `view` route cannot disagree.
 */
export interface TaskStanding { standing: TaskStandingMembers; statusView: TaskStatus; view: TaskViewCore; /** What the task's pull requests' checks say (for the full view's `prs`). */ prChecks: "pass" | "fail" | "pending" | "none"; /** A list row's proof (`rowProof`): only on a row that waits to be merged. */ proof?: TaskRowProof }

/** Whether the person the decision waits on is this reader. The owner rule covers the owner and a People co-owner; a company admin stands for `company_admin`. */
function isAsked(role: RoleKey, standing: Standing): boolean {
  if (role === "company_admin" || role === "project_admin") return standing.kind === "admin" || (standing.kind === "owner" && standing.admin);
  return standing.kind === "owner";
}

/** The plan's three decisions: the moves a project maintainer or a company admin holds without the plan waiting on them. */
const PLAN_MOVES: readonly string[] = ["plan.approve", "plan.request-changes", "plan.reject"];

/**
 * Whether a decision offer makes the reader the person the decision waits on. A plan's moves do so only for the asker and the task's co-owners (the `owner` standing); a maintainer or a company admin who may also decide it is not asked
 * (owner decision 2026-12-11), except where the plan needs an admin (above the $25 rule) and the reader is one: then the plan waits on admins too.
 */
function asksReader(offer: ActionOffer, standing: Standing, task: TaskRecord): boolean {
  if (!DECISION_MOVES.includes(offer.id)) return false;
  if (!PLAN_MOVES.includes(offer.id) || standing.kind === "owner") return true;
  return standing.kind === "admin" && planNeedsAdmin((task as { runEstimate?: { highUsd?: number } }).runEstimate?.highUsd);
}

/**
 * What the standing computes. `all` (the default, the task read): every offer. `decision-only` (a work-list ROW, which carries no offers): the offers are asked only when the pill or the view's status depends on them (someone is needed, a pull
 * request waits to be merged, the task is stopped: `viewNeedsOffers`), because a reader offered a move is the one a gate is theirs for; for every other state none is asked and `actions` is empty. The pill, phase, step, waiting, status line and
 * the view are the same lines of the same rule either way.
 */
export interface StandingOptions {
  offers?: "all" | "decision-only"; /** W1211 D5: a list row asks for its proof counts (read only for a row that waits to be merged and whose reader may merge it). */ rowProof?: true;
  /**
   * TODAY-SPEED 1214: a list row asks for its standing without the deep reads for a task that finished (merged or closed) and has not changed for this long (milliseconds). Such a row can only read "Merged" or "Closed" and offers nothing, so
   * the rule is run on the stored record alone (no merge tracking, dispatch, wait or People reads: about nine reads a row on beta, for rows nobody acts on). Absent: every row reads its facts, as before.
   */
  settledAfterMs?: number;
  /** JOURNEY-CODE: the page's own read asks each action of the view for its form (`TaskViewAction.fields`); a list row, the notifier and a chat card never do, so they pay no read for it. */
  forms?: true;
}

/** The facts and the offers: both at once (the task read), or the offers only once the state says they matter (a row). */
async function factsAndOffers(env: ActionEnv, caller: ActionCaller, task: TaskRecord, standing: Standing, extra: ExtraFacts, options: StandingOptions): Promise<{ facts: StandingFacts; actions: ActionOffer[] }> {
  const settled = settledFactsOf(task, options, (env.deps.now?.() ?? new Date()).getTime());
  if (settled !== undefined) return { facts: settled, actions: [] };
  if (options.offers !== "decision-only") {
    const [facts, actions] = await Promise.all([standingFactsOf(env.deps, task, extra), actionsFor(env, caller, task, standing)]);
    return { facts, actions };
  }
  const facts = await standingFactsOf(env.deps, task, extra);
  // A row never draws the take-over offer (no gate of the view uses it) and it costs reads a row (the People list's subject registry, the creator's record): left out of a row's offers.
  return { facts, actions: viewNeedsOffers(stateOf(facts)) ? await actionsFor(env, caller, task, standing, { row: true }) : [] };
}

/** A finished task's facts from its record alone: a row that is merged or closed and unchanged for the options' `settledAfterMs` (see `StandingOptions.settledAfterMs`). The record's own facts are all its pill needs. */
function settledFactsOf(task: TaskRecord, options: StandingOptions, nowMs: number): StandingFacts | undefined {
  if (options.settledAfterMs === undefined || options.offers !== "decision-only") return undefined;
  const changed = Date.parse(task.updatedAt);
  if (!Number.isFinite(changed) || nowMs - changed < options.settledAfterMs) return undefined;
  const facts: StandingFacts = { workflow: task.workflow, closed: task.closedAt !== undefined, budgetPaused: false, failedPrepare: false, needsPerson: false, planRevisionsUsed: 0, failedChecks: false };
  const pill = stateOf(facts).pill;
  return pill === "merged" || pill === "closed" ? facts : undefined;
}

export async function taskStandingFor(env: ActionEnv, caller: ActionCaller, task: TaskRecord, extra: ExtraFacts = {}, options: StandingOptions = {}): Promise<TaskStanding | undefined> {
  const standing = await standingOf(env.deps, caller, task);
  if (standing === undefined) return undefined;
  const { facts, actions } = await factsAndOffers(env, caller, task, standing, extra, options);
  const state = stateOf(facts);
  // A plan above the company's spending limit for one task waits on a company admin: for everyone who is not one (the asker and the co-owners included) it is "Waiting for a company admin", never "Needs you" (it is not theirs to act on).
  const waitsOnAdmin = state.pill === "decision" && waitsOnAdminRule(task) && !isCompanyAdminStanding(standing);
  const { pill, waitingOn, needed } = pillAndWait({ state, actions, standing, task, waitsOnAdmin });
  const members: TaskStandingMembers = {
    pill, actions,
    ...(state.phase === undefined ? {} : { phase: state.phase }), ...(state.step === undefined ? {} : { step: state.step }), ...(state.steps === undefined ? {} : { steps: state.steps }),
    ...(waitingOn === undefined ? {} : { waitingOn }),
  };
  // A maintainer or an admin who holds a plan move without being asked: the pill stays neutral, the page keeps their buttons.
  const alsoDecides = !needed && !waitsOnAdmin && state.pill === "decision" && actions.some((offer: ActionOffer) => DECISION_MOVES.includes(offer.id));
  const planUnreadable = options.offers === "decision-only" ? false : await planDetailsUnreadable(env, caller, task, actions);
  const projected = projectTaskViewCore({ facts, state, needed, alsoDecides, actions, planUnreadable, owner: { id: task.developerId, name: task.developerName }, readerIsOwner: standing.kind === "owner", readerIsAdmin: standing.kind === "admin" || (standing.kind === "owner" && standing.admin), incidentSeed: task.taskId, project: task.project });
  const waited = waitsOnAdmin ? await withAdminWait(env, task, projected, actions, options) : projected;
  const view = options.forms === true ? await formsOf(env, caller, task, waited) : waited;
  return { standing: members, statusView: state.status, view, prChecks: prChecksOf(facts) };
}

/**
 * JOURNEY-CODE (J7): the plan waits, this reader may ask for changes or reject it, and Approve is not on offer because the plan's details (the limit, what is left out) could not be read just now. Not true where Approve is off for a reason the page
 * already says (the plan check's problems, a plan for an admin): those readers are told that reason instead. The facts are read once per request by the host, and the read is the one the offers just made.
 */
async function planDetailsUnreadable(env: ActionEnv, caller: ActionCaller, task: TaskRecord, actions: readonly ActionOffer[]): Promise<boolean> {
  const workflow = task.workflow;
  if (env.plan === undefined || workflow?.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING" || !actions.some((offer) => offer.id === "plan.request-changes") || actions.some((offer) => offer.id === "plan.approve" || offer.id === "plan.approve-anyway")) return false;
  if (planApproveBlocked(task) || planApproveNeedsAdmin(task, caller)) return false;
  return (await env.plan.facts(caller, task).catch(() => undefined)) === undefined;
}

/** The pill and what the task waits on, for this reader: a plan that waits on an admin, a decision that is theirs (`needed`) or another role's, or the state's own pill. */
function pillAndWait(input: { state: ReturnType<typeof stateOf>; actions: readonly ActionOffer[]; standing: Standing; task: TaskRecord; waitsOnAdmin: boolean }): { pill: TaskStandingMembers["pill"]; waitingOn: TaskStandingMembers["waitingOn"]; needed: boolean } {
  const { state, actions, standing, task } = input;
  if (input.waitsOnAdmin) return { pill: pillOf("needs_role", "company_admin"), waitingOn: { role: "company_admin", words: ADMIN_WAIT_WORDS }, needed: false };
  if (state.pill !== "decision") return { pill: pillOf(state.pill), waitingOn: undefined, needed: false };
  // A reader is "needed" when they are offered a decision move, or are the very person the decision waits on (a plan the host will not let them approve from here is still theirs).
  const needed = actions.some((offer: ActionOffer) => asksReader(offer, standing, task)) || isAsked(state.role, standing);
  return needed ? { pill: pillOf("needs_you"), waitingOn: undefined, needed } : { pill: pillOf("needs_role", state.role), waitingOn: { role: state.role, words: ROLE_WORDS[state.role] }, needed };
}

/** Whether the reader is a live company owner or admin (they approve the plan themselves: nothing waits on them to ask someone else). */
const isCompanyAdminStanding = (standing: Standing): boolean => standing.kind === "admin" || (standing.kind === "owner" && standing.admin);

/**
 * The view of a plan that waits on a company admin: its headline is the one sentence (never "Needs you", no dollar figure), the move is the admins', and `adminWait` names them (display names, at most five, then "and N more"), carries the task's link
 * and when they were last reminded. A task row (decision-only) carries the headline and move only: the names are the task page's. A host that cannot name the admins leaves the names out; the words still say a company admin is needed.
 */
async function withAdminWait(env: ActionEnv, task: TaskRecord, view: TaskViewCore, actions: readonly ActionOffer[], options: StandingOptions): Promise<TaskViewCore> {
  // The one thing the reader can do while it waits: remind the admins (offered to the asker and the co-owners while the host can name the admins).
  const remind = actions.find((offer) => offer.id === "task.remind-admins");
  const base: TaskViewCore = { ...view, headline: ADMIN_WAIT_WORDS, move: { who: "role", role: ROLE_WORDS.company_admin }, wait: { code: "PLAN_APPROVAL", role: ROLE_WORDS.company_admin }, ...(remind === undefined ? {} : { action: { id: remind.id, label: remind.label, allowed: true } }) };
  if (options.offers === "decision-only") return base;
  const admins = await Promise.resolve(env.admins?.list()).catch(() => undefined);
  const names = (admins ?? []).map((admin) => admin.name).filter((name) => name !== "");
  const link = env.taskUrl?.(task.taskId, task);
  const remindedAt = task.adminRemindedAt;
  const moreAdmins = Math.max(0, names.length - ADMIN_NAMES_MAX);
  const adminsLine = adminWaitNamesLine(names.slice(0, ADMIN_NAMES_MAX), moreAdmins);
  const adminWait: TaskAdminWait = {
    words: ADMIN_WAIT_WORDS, admins: names.slice(0, ADMIN_NAMES_MAX), ...(moreAdmins === 0 ? {} : { moreAdmins }), ...(adminsLine === "" ? {} : { adminsLine }),
    ...(link === undefined ? {} : { taskLink: link }), ...(remindedAt === undefined ? {} : { lastRemindedAt: remindedAt }),
  };
  return { ...base, adminWait };
}
