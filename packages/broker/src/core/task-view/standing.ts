// F2-A: `taskStandingFor`, the ONE function that says where a task stands for one person: its phase, step and strip, the pill THIS reader sees, who it waits on when that is not them, and the moves they may make now. The person-free
// half is `stateOf` (`state.ts`, shared with the stored session summary); the moves are S1's `actionsFor`, unchanged (ONE actions field; the owner-or-admin rule of Stop stays S1's). The name `standingOf` is S1's (who a person is to a
// task) and stays; this is what the task looks like to them.
//
// The pill is derived from the reader, so no surface looks a decision up itself: `Needs you` for the person the decision waits on (the owner, a co-owner), `Needs the task owner` for anyone else who may read it, `In review` while a pull
// request waits (merge is never a "Needs you" move), `Waiting` for every system wait. A person who may not read the task gets no standing at all (undefined: the surface says "not found").
import { DECISION_MOVES, ROLE_WORDS, planNeedsAdmin, pillOf, type ActionOffer, type RoleKey, type TaskStandingMembers, type TaskStatus, type TaskViewCore } from "@agentx/contracts";
import { actionsFor } from "../task-actions/offers.js";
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
export interface TaskStanding { standing: TaskStandingMembers; statusView: TaskStatus; view: TaskViewCore; /** What the task's pull requests' checks say (for the full view's `prs`). */ prChecks: "pass" | "fail" | "pending" | "none" }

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
export interface StandingOptions { offers?: "all" | "decision-only" }

/** The facts and the offers: both at once (the task read), or the offers only once the state says they matter (a row). */
async function factsAndOffers(env: ActionEnv, caller: ActionCaller, task: TaskRecord, standing: Standing, extra: ExtraFacts, options: StandingOptions): Promise<{ facts: StandingFacts; actions: ActionOffer[] }> {
  if (options.offers !== "decision-only") {
    const [facts, actions] = await Promise.all([standingFactsOf(env.deps, task, extra), actionsFor(env, caller, task, standing)]);
    return { facts, actions };
  }
  const facts = await standingFactsOf(env.deps, task, extra);
  return { facts, actions: viewNeedsOffers(stateOf(facts)) ? await actionsFor(env, caller, task, standing) : [] };
}

export async function taskStandingFor(env: ActionEnv, caller: ActionCaller, task: TaskRecord, extra: ExtraFacts = {}, options: StandingOptions = {}): Promise<TaskStanding | undefined> {
  const standing = await standingOf(env.deps, caller, task);
  if (standing === undefined) return undefined;
  const { facts, actions } = await factsAndOffers(env, caller, task, standing, extra, options);
  const state = stateOf(facts);
  let pill = state.pill === "decision" ? undefined : pillOf(state.pill);
  let waitingOn: TaskStandingMembers["waitingOn"];
  let needed = false;
  if (state.pill === "decision") {
    // A reader is "needed" when they are offered a decision move, or are the very person the decision waits on (a plan the host will not let them approve from here is still theirs).
    needed = actions.some((offer: ActionOffer) => asksReader(offer, standing, task)) || isAsked(state.role, standing);
    pill = needed ? pillOf("needs_you") : pillOf("needs_role", state.role);
    if (!needed) waitingOn = { role: state.role, words: ROLE_WORDS[state.role] };
  }
  const members: TaskStandingMembers = {
    pill: pill!, actions,
    ...(state.phase === undefined ? {} : { phase: state.phase }), ...(state.step === undefined ? {} : { step: state.step }), ...(state.steps === undefined ? {} : { steps: state.steps }),
    ...(waitingOn === undefined ? {} : { waitingOn }),
  };
  // A maintainer or an admin who holds a plan move without being asked: the pill stays neutral, the page keeps their buttons.
  const alsoDecides = !needed && state.pill === "decision" && actions.some((offer: ActionOffer) => DECISION_MOVES.includes(offer.id));
  const view = projectTaskViewCore({ facts, state, needed, alsoDecides, actions, owner: { id: task.developerId, name: task.developerName }, readerIsOwner: standing.kind === "owner", readerIsAdmin: standing.kind === "admin" || (standing.kind === "owner" && standing.admin), incidentSeed: task.taskId, project: task.project });
  return { standing: members, statusView: state.status, view, prChecks: prChecksOf(facts) };
}
