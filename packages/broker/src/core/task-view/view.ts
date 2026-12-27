// ONE-PLAN 1210 (PLAN.md sections 5.2, 5.3, 5.4; M3): `projectTaskViewCore`, the part of the ONE task view that depends on who is reading: the stage, the status word (one of six, by `taskStatusFor`), the headline, whose move
// it is, the ONE action, and the stop or the wait. It is a pure function of what `taskStandingFor` already holds (`stateOf`'s facts and state, whether this reader is the one a decision waits on, the reader's offers), so the task
// read, the task list, the `view` route and the standing's own pill are computed from the same call and cannot disagree. It adds no read of its own.
//
// What the rule says (PLAN 5.3): a PLANNED gate (approve the plan, answer a question, accept or send back findings, keep going at the limit, merge) is Needs you for the reader who can act and Waiting on someone for everyone else;
// STOPPED is an unplanned failure (a blocked step, a repository that could not be prepared). Stops are typed here from where they happen (the step that is blocked, the facts the engine holds), never from the words of a message:
// a block the engine has not typed yet is `PLATFORM_ERROR`, its cause the block's own sentence, until the typed-stop lane raises it at the source. The old pill (`standing.pill`) stays for older readers and is NOT derived from the status: a
// blocked step the owner may retry is a "Needs you" pill there and Stopped here (an intended difference, see the tests).
import {
  CI_SETTLING_WORDS, PLAN_CARD_WORDS, PULL_REQUEST_CHECKING_WORDS, PULL_REQUEST_OPEN_LABEL, ROLE_WORDS, STAGE_ACTION_LABEL, STATUS_LINES, redactBlockReason, VIEW_STOP_CAUSE_MAX, VIEW_WORDS, TASK_VIEW_HEADLINE_MAX, TASK_VIEW_SECONDARY_MAX, pillOf, rovaraWords, stageOfWorkflowStage, taskStatusFor,
  type ActionOffer, type PersonRef, type RoleKey, type StopCode, type StopFixer, type TaskStatus, type TaskViewAction, type TaskViewCore, type TaskViewOutcome, type TaskViewStage, type TaskViewStatus,
  CHECKS_NOT_PASSED_REASON, CI_FIX_STOP_PREFIX, MERGE_NOT_READY_MESSAGES, checkFailedUnexplainedWords, isLoginBypassHold, legacyWorkflowStopOf, limitStopHeadline, readStop, workflowStopOf, stopOf as stopWordsOf, ROVARA_ALLOWANCE_REASON, SPEND_LIMIT_STATES, limitStopOf, stopFixLinkOf, installFailedLinkOf, STOP_ASK_WORDS, SOURCE_STOP_ASK_ADMIN, isProjectSourceStop, type StopLinkFacts, type TaskWait, type TypedStop, type WaitCode,
} from "@agentx/contracts";
import { failedCheckNameOf, typedBlockStopOf } from "./blocked-why.js";
import { pausedAtLimit } from "../task-flow/keep-going.js";
import { planDocumentKindOf } from "../plan/answer.js";
import { stopRefOf } from "./stop-ref.js";
import type { StandingFacts, TaskState } from "./state.js";

/** What the projector reads: the standing's facts and state, whether this reader is the one a decision waits on, the reader's offers, and the task's own person (named when a gate waits on "the task owner"). */
export interface ViewInput {
  facts: StandingFacts;
  state: TaskState;
  /** This reader is the person a decision waits on, or is offered a decision move (`taskStandingFor`'s own test). False where no decision waits. */
  needed: boolean;
  /**
   * This reader may decide the plan (a project maintainer or a company admin, read live by the plan's one rule) but is not the person it waits on: the page keeps their buttons, and the status reads "waiting" (never "Needs you"), with
   * "You can also decide." Owner decision 2026-12-11: a waiting plan is "Needs you" only for the asker and the task's co-owners (and an admin where the plan needs one).
   */
  alsoDecides?: boolean | undefined;
  actions: readonly ActionOffer[];
  owner?: PersonRef | undefined;
  /** This reader is the task's own owner (the move is theirs: it reads "you", never their own name, and they are never told "only the owner can"). */
  readerIsOwner?: boolean | undefined;
  /** This reader is a company admin (or the owner who is one): the person who may add a project secret. */
  readerIsAdmin?: boolean | undefined;
  /** What the incident ref of a stop nobody typed is made from (the task's id), so the same failure has the same ref on every surface. */
  incidentSeed?: string | undefined;
  /** The task's project: the page a stop that is fixed elsewhere sends the reader to (project settings, setup). Absent: no link is given and the stop says where to go. */
  project?: string | undefined;
  /** JOURNEY-CODE (J7): the plan waits and its details could not be read now, so Approve is off; the reader who may decide keeps Ask for changes, Reject and Close, and the headline says why. */
  planUnreadable?: boolean | undefined;
}

/** What a task's pull requests' checks say, in the view's four words, from the standing's facts: failing, ready (passing), still pending, or nothing read. */
export function prChecksOf(facts: Pick<StandingFacts, "failedChecks" | "pullRequestReady">): "pass" | "fail" | "pending" | "none" {
  if (facts.failedChecks) return "fail";
  return facts.pullRequestReady === undefined ? "none" : facts.pullRequestReady ? "pass" : "pending";
}

/** The offers a row must ask for as well as a task read: where a gate or a stop is the reader's to act on, the reader's offers decide whether it is theirs, so a list and the page cannot disagree. */
export const viewNeedsOffers = (state: Pick<TaskState, "pill">): boolean => state.pill === "decision" || state.pill === "in_review" || state.pill === "stopped";

// ---- words

const chars = (text: string): string[] => [...text];
/** `text` cut to `max` characters, with an ellipsis: a long cause shortens, it never takes the action with it (P2). */
export function clip(text: string, max: number): string {
  const all = chars(text);
  return all.length <= max ? text : `${all.slice(0, Math.max(0, max - 1)).join("")}…`;
}
/** A fixed fragment as a sentence: first letter up, one full stop at the end. */
function sentence(text: string | undefined): string {
  const flat = (text ?? "").replace(/\s+/gu, " ").trim();
  if (flat === "") return "";
  const up = `${flat.charAt(0).toUpperCase()}${flat.slice(1)}`;
  return /[.!?…]$/u.test(up) ? up : `${up}.`;
}
const join = (...parts: Array<string | undefined>): string => parts.filter((part) => part !== undefined && part !== "").join(" ");

// ---- the end, the stage

function outcomeOf({ facts, state }: ViewInput): TaskViewOutcome | undefined {
  if (state.pill === "merged") return "merged";
  if (state.pill === "closed") return facts.workflow?.outcome === "ANSWERED" ? "answered" : "closed";
  return undefined;
}

/** The stage a task is at in the five words of the view; a task with no workflow yet has not left the plan. One mapping, the contracts' (`stageOfWorkflowStage`). */
export const stageOf = stageOfWorkflowStage;

// ---- the offers: one primary, at most two secondary

const offerOf = (actions: readonly ActionOffer[], ids: readonly string[]): ActionOffer | undefined => ids.map((id) => actions.find((offer) => offer.id === id)).find((offer) => offer !== undefined);
/** The moves that are the message box itself (a request to change, a send-back with no form, a message): Code says so on the action, so a surface keeps no list of such ids. */
const MESSAGE_BOX_MOVES = /(?:^|[._-])(?:request-changes|send-back|message)$/u;
const asAction = (offer: ActionOffer): TaskViewAction => ({ id: offer.id, label: offer.label, allowed: true, binding: offer.binding, ...(offer.needsDialog ? { needsDialog: true } : {}), ...(MESSAGE_BOX_MOVES.test(offer.id) ? { opensBox: true } : {}) });

interface Moves { primary: readonly string[]; secondary: readonly string[] }
/** The moves each gate offers, first match first (the registry's own ids, `task-actions.ts`). */
const GATE_MOVES: Readonly<Record<string, Moves>> = {
  // While the plan check's blocking problems lock Approve (`planApproveWhen`) the reader holds no Approve, so Ask for changes is the primary move (it is how the problems get fixed) and "Approve anyway" (a typed reason, on the record) is beside it: the page must not draw "Waiting on ..." with no button for the person who may decide.
  /** Close is always last, and `actionsFor` keeps it when the list is cut: a plan or design that waits is never a dead end. */
  PLAN_APPROVAL: { primary: ["plan.approve", "plan.request-changes"], secondary: ["plan.request-changes", "design.first", "plan.approve-anyway", "plan.reject", "task.close"] },
  QUESTION: { primary: ["task.answer", "feedback.answer"], secondary: ["task.close"] },
  /** `feedback.retry-review` (JOURNEY-CODE, J5): a feedback review that could not finish waits for a person too, and Retry is the move that lifts it (the others need a finished review). */
  REVIEW_FINDINGS: { primary: ["findings.resolve", "feedback.fix", "work.send-back", "feedback.answer", "feedback.retry-review"], secondary: ["work.send-back", "feedback.dismiss", "pull-request.keep"] },
  /** A grown change whose higher-level reviews need a person (they found problems, or cannot run): Retry the reviews where a retry can help (`GrowthOwed.retry`), then Close, which the page can always press; asking for changes is the message box under it (a new version gets new reviews). */
  GROWTH_REVIEWS: { primary: ["task.retry-reviews", "task.close"], secondary: ["task.close"] },
  /** `task.keep-going` (JOURNEY-CODE, J3): the workflow task's own move at its spending limit (`task.continue` is a task with no workflow's). */
  TASK_LIMIT_REACHED: { primary: ["task.keep-going", "task.continue", "task.close"], secondary: ["task.close"] },
  /** JOURNEY-CODE (J4): failed checks on an open pull request that nothing is fixing. Asking Rovara to fix them is the message box (an ask for changes on the open pull request); the button is the close. */
  CHECKS_FAILING: { primary: ["task.close"], secondary: [] },
  READY_TO_MERGE: { primary: ["task.merge"], secondary: ["task.close"] },
  STOPPED_BY_PERSON: { primary: ["step.retry"], secondary: ["task.close"] },
  STOP: { primary: ["step.retry", "feedback.retry-review", "task.review", "work.send-back"], secondary: ["work.send-back", "task.close"] },
  /** A build the login-bypass gate holds for a person: send it back to remove the bypass, release the hold with a typed reason (the people who may approve), or close. */
  STOP_HOLD: { primary: ["work.send-back", "hold.release"], secondary: ["hold.release", "task.close"] },
  STOP_CLOSE: { primary: ["task.close"], secondary: [] },
  /** A failed install: Try again (the step's own retry, when the reader is offered it), then the close. "See what failed" is a link the view adds. */
  STOP_INSTALL: { primary: ["step.retry"], secondary: ["task.close"] },
};

/** The reader's primary and secondary action for a set of moves: the offers they hold, never a button they cannot press. */
function actionsFor(moves: Moves, offers: readonly ActionOffer[]): { action?: TaskViewAction; secondary: TaskViewAction[] } {
  const primary = offerOf(offers, moves.primary);
  const secondary = moves.secondary.filter((id) => id !== primary?.id).map((id) => offers.find((offer) => offer.id === id)).filter((offer): offer is ActionOffer => offer !== undefined);
  // Close is the one move a cut never drops: it takes the last place when the list is longer than the page draws.
  const close = secondary.find((offer) => offer.id === "task.close");
  const kept = secondary.slice(0, TASK_VIEW_SECONDARY_MAX);
  if (close !== undefined && !kept.includes(close)) kept[TASK_VIEW_SECONDARY_MAX - 1] = close;
  return { ...(primary === undefined ? {} : { action: asAction(primary) }), secondary: kept.map(asAction) };
}

// ---- planned gates

interface Gate { moves: keyof typeof GATE_MOVES; code?: WaitCode; canAct: boolean; role: RoleKey | "ci"; /** The reader holds the moves (`canAct`) without being the person the gate waits on. */ alsoDecides?: true }

/** The owner's gate is theirs while they hold any of its moves: Raise the limit, and the Close that is the way on when the company's maximum leaves no room to raise it (J3: it was "Waiting for the task owner" with no button for the owner). */
const spendGate = ({ state, actions }: ViewInput): Gate => ({ moves: "TASK_LIMIT_REACHED", code: "TASK_LIMIT_REACHED", canAct: offerOf(actions, [...GATE_MOVES["TASK_LIMIT_REACHED"]!.primary, ...GATE_MOVES["TASK_LIMIT_REACHED"]!.secondary]) !== undefined, role: state.role });
const personStopGate = ({ state, actions }: ViewInput): Gate => ({ moves: "STOPPED_BY_PERSON", canAct: offerOf(actions, GATE_MOVES["STOPPED_BY_PERSON"]!.primary) !== undefined, role: state.role });

/** The task is held at its own spending limit (the stop the "Keep going?" question answers): paused, not failed. */
const atOwnLimit = (facts: StandingFacts): boolean => facts.workflow !== undefined && pausedAtLimit(facts.workflow);

/** Which planned gate a decision is, by where the workflow waits, then by the moves the reader holds. */
function decisionCode({ facts, actions }: ViewInput): WaitCode {
  const workflow = facts.workflow;
  if (workflow?.stage === "PLAN_REVIEW" && workflow.state === "WAITING") return "PLAN_APPROVAL";
  if (workflow?.stage === "UNDERSTAND" && workflow.state === "WAITING") return "QUESTION";
  if (actions.some((offer) => offer.id.startsWith("plan."))) return "PLAN_APPROVAL";
  if (actions.some((offer) => offer.id === "task.answer")) return "QUESTION";
  return "REVIEW_FINDINGS";
}
const decisionGate = (input: ViewInput): Gate => {
  const code = decisionCode(input);
  const also = !input.needed && input.alsoDecides === true && code === "PLAN_APPROVAL";
  const growth = input.facts.growthOwed?.state === "needs_you" && code === "REVIEW_FINDINGS" && offerOf(input.actions, GATE_MOVES["REVIEW_FINDINGS"]!.primary) === undefined;
  return { moves: growth ? "GROWTH_REVIEWS" : code, code, canAct: input.needed || also, role: input.state.role, ...(also ? { alsoDecides: true as const } : {}) };
};
/** What the headline adds when the plan's details cannot be read now (J7): why Approve is not offered, and what the reader can still do. */
const PLAN_UNREADABLE_WORDS = "Approve is off because Rovara could not read this plan's details just now. You can still ask for changes, reject it or close the task.";
/** What the headline adds for a reader who may decide a plan that waits on someone else. */
const ALSO_DECIDES_WORDS = "You can also decide.";
/** What the headline says of a pull request in a repository with no CI at all: Rovara's own checks and reviews are what there is, and nothing runs for anyone to wait on. */
const NO_CI_WORDS = "No CI in this repo · Rovara's checks only";
/** The same aside when the full one does not fit the headline beside the reason and next step (BETA 12-14, C-3: the headline of the grown-change stop was cut mid-sentence at "Rovara's..."). */
const NO_CI_SHORT_WORDS = "No CI in this repo";
/** The same two asides where the repository has workflow files and nothing ran on the pull request (`noCiRan`): "No CI in this repo" would be untrue there. */
const NO_CI_RAN_WORDS = "No CI ran on this pull request · Rovara's checks only";
const NO_CI_RAN_SHORT_WORDS = "No CI ran on this pull request";

/**
 * A pull request that waits: ready to merge is the reader's (when they may merge) or someone else's; not ready yet is CI's. A check that FAILED is not CI running, a repository with no CI has none to run, and while Rovara is still
 * looking for CI that has not reported nothing is known to run: no "Waiting on CI" gate then (Rovara is fixing it, or the CI fix has
 * stopped and the task is a Stopped one, `CI_FAILING_AFTER_FIXES`). The status line says the checks are failing and the move is Rovara's.
 */
function mergeGate(input: ViewInput): Gate | undefined {
  if (input.facts.growthOwed !== undefined) return undefined;
  // J4: failed checks that no step is coming for are the task owner's to decide, never "Working" for ever (see `checksUnattendedOf` for what Rovara does take).
  if (input.facts.checksUnattended === true && input.facts.failedChecks) return { moves: "CHECKS_FAILING", code: "CHECKS_FAILING", canAct: offerOf(input.actions, GATE_MOVES["CHECKS_FAILING"]!.primary) !== undefined, role: input.state.role };
  if (input.facts.pullRequestReady === false && (input.facts.failedChecks || input.facts.noCi === true || input.facts.ciSettling === true)) return undefined;
  if (input.facts.pullRequestReady === false) return { moves: "READY_TO_MERGE", code: "CI_RUNNING", canAct: false, role: "ci" };
  return { moves: "READY_TO_MERGE", code: "READY_TO_MERGE", canAct: offerOf(input.actions, GATE_MOVES["READY_TO_MERGE"]!.primary) !== undefined, role: input.state.role };
}

function gateOf(input: ViewInput): Gate | undefined {
  const { facts, state } = input;
  // A task that waits for a place or a machine is Queued: its QUEUED_CAPACITY wait is carried on the view, but it is never an open gate (PLAN 5.3: Queued carries the capacity wait).
  if (!started(input)) return undefined;
  // J3: a workflow task that stopped at its own limit ("Keep going?") is the spending gate too: the question is the owner's, with Raise the limit in hand, not a stop with a Retry that cannot work.
  if (state.status.state === "paused_budget" || atOwnLimit(facts)) return spendGate(input);
  if (facts.stoppedByPerson === true || state.status.state === "finished_run") {
    // A person's Stop is the reader's to lift when they are offered the retry; a reader who holds a decision move instead (the plan waits for them) has that decision, never a gate they cannot act on.
    const stop = personStopGate(input);
    return !stop.canAct && input.needed ? decisionGate(input) : stop;
  }
  if (state.pill === "decision") return decisionGate(input);
  return facts.workflow?.stage === "WAIT_FOR_MERGE" && state.pill === "in_review" ? mergeGate(input) : undefined;
}

// ---- unplanned stops

/** A stop before its action is chosen: its code and cause, and the typed stop the engine raised or read (carried unchanged: code, params, cause, fixer) when there is one. */
interface StopDraft { code: StopCode; cause: string; moves: keyof typeof GATE_MOVES; typed?: TypedStop; /** Who fixes it when that is not the code's usual fixer. */ fixer?: StopFixer }

/** The code of a blocked step, from WHERE it is blocked and the facts the engine holds. A block the engine has not typed is PLATFORM_ERROR (the typed-stop lane replaces this at the source). */
function blockedCodeOf(facts: StandingFacts): StopCode {
  if (facts.runLost === true) return "NO_PROGRESS";
  if (facts.askedRole === "project_admin") return "NOT_ALLOWED";
  if (facts.reviewBlock !== undefined) return "REVIEW_COULD_NOT_RUN";
  if (facts.workflow?.stage === "VERIFY") return facts.failedChecks ? "CHECK_FAILING_NEW" : "CHECKS_COULD_NOT_RUN";
  // The CI fix gave up on the pull request (its rounds are used): the project's CI still fails after Rovara's fixes, and a person looks at GitHub. Only that block says so: the ask ("set to suggest"), the "looks unrelated" stop and a marked
  // check's block tried no fix, so they keep their own words under the untyped code.
  if (facts.workflow?.blockReason?.startsWith(CI_FIX_STOP_PREFIX) === true) return "CI_FAILING_AFTER_FIXES";
  return "PLATFORM_ERROR";
}

/** The stop's cause: the block's own sentence, REDACTED before it is cut (a token in a stored block reason never reaches a reader), as the task read shows a block reason. */
const causeOf = (status: TaskStatus, blockReason: string | undefined): string => clip(sentence(blockReason === undefined ? status.reason : redactBlockReason(rovaraWords(blockReason), VIEW_STOP_CAUSE_MAX)), VIEW_STOP_CAUSE_MAX);

/** The planned gates a blocked step can be: the reviewers' findings, and a grown change's reviews that found problems. Everything else blocked is a stop. */
const blockedIsGate = (facts: StandingFacts): boolean => facts.reviewBlock === "findings" || facts.growthOwed?.state === "needs_you" || atOwnLimit(facts);

/**
 * A step stopped at a spending limit (`workflow.stop`) is that limit's own stop, never a Rovara error (beta 2026-12-15: the company's limit read "Something failed on Rovara's side" with a Retry that fails again): the company's month, the project's,
 * a person's, the install's day and upkeep's limit say which limit and how it is raised, with the link to Spending limits; a step paused at the company's used-up Rovara AI allowance (AI-ALLOWANCE 1214) is the company's AI setup to change (connect its
 * own key). The step's own Continue sits beside the link (`retryBeside`).
 */
const limitStopFor = (workflow: Parameters<typeof workflowStopOf>[0]): TypedStop | undefined => limitStopOf(workflowStopOf(workflow));
/** The stop the engine typed where the block happened, or the spending-limit stop a paused step carries; none for a lost run or a project admin's ask (those have their own codes). The limit comes first: it is read only while the block is that limit's own words, so it is exact. */
const knownStopOf = (facts: StandingFacts, workflow: Parameters<typeof workflowStopOf>[0] & Parameters<typeof typedBlockStopOf>[0]): TypedStop | undefined =>
  (facts.runLost === true || facts.askedRole === "project_admin" ? undefined : limitStopFor(workflow) ?? typedBlockStopOf(workflow));
const isSpendLimitStop = (typed: TypedStop): boolean => typed.code === "COMPANY_LIMIT_REACHED" && SPEND_LIMIT_STATES.some((limit) => limit === typed.params["state"]);
/** The label of the step's own retry kept beside an admin's fix link: a model stop only the company can fix (a rejected key, a model not offered, a used-up quota) says "Try again"; a used-up Rovara AI allowance or a spending limit says "Continue". */
const retryBeside = (typed: TypedStop): string | undefined => {
  if (typed.code === "MODEL_UNAVAILABLE") return "Try again";
  return isSpendLimitStop(typed) || (typed.code === "AI_NOT_SET_UP" && typed.params["reason"] === ROVARA_ALLOWANCE_REASON) ? "Continue" : undefined;
};

/** The stop of a failed preparation: a spending limit that refused it (the company's day cap refuses a machine start) is that limit's stop, not a repository that could not be prepared. */
function failedPrepareStopOf(input: ViewInput): StopDraft {
  const { facts, state } = input;
  const limit = withIncidentRef(facts.prepareLimit === undefined ? undefined : limitStopOf({ limit: facts.prepareLimit }), input);
  return limit === undefined ? { code: "INSTALL_FAILED", cause: causeOf(state.status, undefined), moves: "STOP_INSTALL" } : { code: limit.code, cause: clip(sentence(limit.cause), VIEW_STOP_CAUSE_MAX), moves: "STOP", typed: limit };
}

/**
 * B3: a typed Rovara-side stop (PLATFORM_ERROR: a money read that failed closed, written from its stop reason) carries the incident ref support looks up, as every other platform stop on the page does; the cause is rendered again with it.
 */
function withIncidentRef(typed: TypedStop | undefined, input: ViewInput): TypedStop | undefined {
  if (typed?.code !== "PLATFORM_ERROR" || typed.incidentRef !== undefined || input.incidentSeed === undefined) return typed;
  const incidentRef = stopRefOf(`${input.incidentSeed}:${String(input.facts.workflow?.revision ?? "")}`);
  return { ...typed, incidentRef, cause: stopWordsOf(typed.code, typed.params, { incidentRef }).cause };
}

function stopOf(input: ViewInput): StopDraft | undefined {
  const { facts, state } = input;
  if (state.pill === "merged" || state.pill === "closed" || facts.queued !== undefined) return undefined;
  if (facts.failedPrepare) return failedPrepareStopOf(input);
  if (state.status.state === "failed") return { code: "PLATFORM_ERROR", cause: causeOf(state.status, undefined), moves: "STOP" };
  const workflow = facts.workflow;
  if (state.pill !== "decision" || workflow?.state !== "BLOCKED" || blockedIsGate(facts)) return undefined;
  // The stop the engine typed where the block happened (or the missing secret a failed check names) is the stop the page shows: the same code, params, cause and fixer as the `blocked` record's, never re-guessed from where the step is.
  const typed = withIncidentRef(knownStopOf(facts, workflow), input);
  const moves = isLoginBypassHold(workflow.blockReason) && workflow.stage === "VERIFY" ? "STOP_HOLD" : "STOP";
  if (typed !== undefined) return { code: typed.code, cause: clip(sentence(typed.cause), VIEW_STOP_CAUSE_MAX), moves, typed };
  const code = blockedCodeOf(facts);
  // A stop at a failed check names the check and why Rovara stops (`checkFailedUnexplainedWords`), where the stored reason is only "Some checks failed or couldn't be run".
  const failed = code === "CHECK_FAILING_NEW" && rovaraWords(workflow.blockReason ?? "") === CHECKS_NOT_PASSED_REASON ? failedCheckNameOf(workflow) : undefined;
  // A check that failed with no proof it was failing before is a decision, not a Rovara fault (a repository with known-failing tests, retest 1214 S4): the person who owns the task runs the checks again or sends it back, so the stop never reads "Who can fix it: Rovara".
  return failed === undefined ? { code, cause: causeOf(state.status, workflow.blockReason), moves } : { code, cause: clip(sentence(checkFailedUnexplainedWords(failed)), VIEW_STOP_CAUSE_MAX), moves, fixer: "requester" };
}

/** Who fixes an untyped stop: the words table's own fixer for its code, so the page and every other surface name the same one. */
const fixerOf = (code: StopCode): StopFixer => stopWordsOf(code).fixer;

/** The action of a typed stop for this reader: a move that is someone else's stays as the stop says it; every other action is the step's own Retry, offered or not by the reader's own offers. Adding a secret is a LINK (`typedLinkOf`), not a registry action. */
function typedActionOf(typed: TypedStop, own: TaskViewAction | undefined, fallback: TaskViewAction): TaskViewAction {
  if (!typed.action.allowed) return typed.action;
  if (typed.action.id === "secret.add") return typed.action;
  const base = own ?? fallback;
  return base.id === typed.action.id ? { ...base, label: typed.action.label } : base;
}

/** Whether this reader is the one who can fix a stop with this fixer: an admin's or the owner's fix is an admin's; the requester's is the task owner's (or an admin's). */
const readerFixes = (fixer: StopFixer, input: ViewInput): boolean => (fixer === "admin" || fixer === "owner" ? input.readerIsAdmin === true : fixer === "requester" ? input.readerIsOwner === true || input.readerIsAdmin === true : false);
const linkAction = (id: string, label: string, href: string): TaskViewAction => ({ id, label, allowed: true, href });

/**
 * ONE-PLAN 1210 UX: where the fix lives on another page, the reader who can fix it gets a LINK to that page (an action with an `href`, never a registry id the door does not know), not a disabled "Waiting on an admin". A reader who cannot
 * keeps the waiting line and is told whom to ask (the words table's `whyNot`). `secret.add` is such a link too.
 */
function typedLinkOf(typed: TypedStop, shownBefore: TaskViewAction, input: ViewInput): TaskViewAction {
  const facts: StopLinkFacts = { project: input.project };
  const link = stopFixLinkOf(typed.code, facts, typed.params);
  if (typed.action.id === "secret.add") {
    // Adding a secret is the admin's: a link to the project's settings for an admin (when the project is known), and for anyone else the waiting words with whom to ask.
    if (input.readerIsAdmin === true) return link === undefined ? typed.action : linkAction("secret.add", typed.action.label, link.href);
    return { ...typed.action, allowed: false, whyNot: `An admin can do this. Ask ${STOP_ASK_WORDS.admin}.` };
  }
  if (typed.action.allowed || !typed.action.id.startsWith("waiting.")) return shownBefore;
  if (link !== undefined && readerFixes(typed.fixer, input)) return linkAction("link.fix", link.label, link.href);
  const asked = stopWordsOf(typed.code, typed.params).action;
  return asked.allowed ? shownBefore : { ...typed.action, ...(asked.whyNot === undefined ? {} : { whyNot: asked.whyNot }) };
}

/** A failed install: "Try again" (the step's own retry, when the reader is offered it) and "See what failed" (a link to the project's setup page), beside the close. A reader offered no retry has the link first. */
function installFailedStop(draft: StopDraft, input: ViewInput, own: ReturnType<typeof actionsFor>, closeFallback: TaskViewAction): { stop: TypedStop; secondary: TaskViewAction[] } {
  const link = installFailedLinkOf({ project: input.project });
  const seeWhat = link === undefined ? undefined : linkAction("link.setup", link.label, link.href);
  const retry = own.action === undefined ? undefined : { ...own.action, label: "Try again" };
  const close = own.secondary.find((offer) => offer.id === "task.close") ?? (retry === undefined && seeWhat === undefined ? closeFallback : undefined);
  const [first, ...rest] = [retry, seeWhat, close].filter((entry): entry is TaskViewAction => entry !== undefined);
  const action = first ?? closeFallback;
  return { stop: { code: draft.code, params: {}, cause: draft.cause, fixer: fixerOf(draft.code), action }, secondary: rest.slice(0, TASK_VIEW_SECONDARY_MAX) };
}

/** B3 + B5-HOLDS: a project's paused own AI account is cleared by a company owner's or admin's Continue; anyone else sees whom to ask, never a button that would be refused. Every other stop: its link, as before. */
const shownActionOf = (typed: TypedStop, typedAction: TaskViewAction, input: ViewInput): TaskViewAction =>
  isProjectSourceStop(typed) && input.readerIsAdmin !== true ? { ...typedAction, allowed: false, whyNot: SOURCE_STOP_ASK_ADMIN } : typedLinkOf(typed, typedAction, input);

function typedStopOf(draft: StopDraft, input: ViewInput): { stop: TypedStop; secondary: TaskViewAction[] } {
  const own = actionsFor(GATE_MOVES[draft.moves]!, input.actions);
  const id = GATE_MOVES[draft.moves]!.primary[0]!;
  const action: TaskViewAction = own.action ?? { id, label: id === "task.close" ? VIEW_WORDS.closeLabel : VIEW_WORDS.retryLabel, allowed: false, whyNot: input.readerIsOwner === true ? VIEW_WORDS.notNow : VIEW_WORDS.notYours };
  const { typed } = draft;
  if (typed !== undefined) {
    const typedAction = typedActionOf(typed, own.action, action);
    const shown = shownActionOf(typed, typedAction, input);
    // A model stop only the company can fix (a rejected key, a model not offered, a used-up quota) keeps the step's own "Try again" beside the admin's link: the person presses it once the admin has fixed it.
    const beside = retryBeside(typed);
    const retry = beside !== undefined && !typed.action.allowed && own.action?.id === "step.retry" ? [{ ...own.action, label: beside }] : [];
    return { stop: { ...typed, cause: draft.cause, action: shown }, secondary: [...retry, ...own.secondary].slice(0, TASK_VIEW_SECONDARY_MAX) };
  }
  if (draft.code === "INSTALL_FAILED") {
    const close = actionsFor(GATE_MOVES["STOP_CLOSE"]!, input.actions).action ?? { id: "task.close", label: VIEW_WORDS.closeLabel, allowed: false, whyNot: input.readerIsOwner === true ? VIEW_WORDS.notNow : VIEW_WORDS.notYours };
    return installFailedStop(draft, input, own, close);
  }
  const ref = draft.code === "PLATFORM_ERROR" && input.incidentSeed !== undefined ? { incidentRef: stopRefOf(`${input.incidentSeed}:${String(input.facts.workflow?.revision ?? "")}`) } : {};
  return { stop: { code: draft.code, params: {}, cause: draft.cause, fixer: draft.fixer ?? fixerOf(draft.code), action, ...ref }, secondary: own.secondary };
}

// ---- who, and the words

function holderOf(role: RoleKey | "ci", input: ViewInput): TaskViewCore["move"] {
  if (role === "ci") return { who: "role", role: "CI" };
  if (role === "task_owner" && input.readerIsOwner === true) return { who: "you" };
  return role === "task_owner" && input.owner !== undefined ? { who: "person", person: input.owner } : { who: "role", role: ROLE_WORDS[role] };
}

function moveOf(status: TaskViewStatus, input: ViewInput, holder: RoleKey | "ci", stopIsYours: boolean): TaskViewCore["move"] {
  switch (status) {
    case "done": return { who: "nobody" };
    case "needs_you": return { who: "you" };
    case "stopped": return stopIsYours ? { who: "you" } : holderOf(holder, input);
    case "waiting": return holderOf(holder, input);
    default: return { who: "rovara" };
  }
}

const PRE_CALL_RAISE_NEXT = "Raise the limit, or close the task.";
/**
 * A task held at its own spending limit says which limit and what was spent (to a reader who may see the task's money: its owner or an admin), then the one move that works: the button's own words, never the generic "Retry it, or ask for changes"
 * (beta 2026-12-13). A reader offered no way to raise the limit is told only of the close.
 */
function limitLineOf(input: ViewInput): { reason: string; next: string; nextOthers: string } {
  const workflow = input.facts.workflow!;
  const stop = workflowStopOf(workflow) ?? legacyWorkflowStopOf(workflow) ?? readStop(workflow.stop);
  const lines = offerOf(input.actions, ["task.keep-going", "task.continue"]) !== undefined ? STATUS_LINES.pausedAtLimit : STATUS_LINES.pausedAtLimitNoRoom;
  // The headline holds 140 characters: the pre-call sentence ("Stopped before starting: ... (about $3.41).") is longer than the actual-spend one, so its move is said shorter, or "or close the task." would be cut off.
  const next = stop?.nextMicros !== undefined && lines === STATUS_LINES.pausedAtLimit ? PRE_CALL_RAISE_NEXT : lines.next;
  return { reason: limitStopHeadline(stop, input.readerIsOwner === true || input.readerIsAdmin === true), next, nextOthers: lines.nextOthers };
}

/** What a decision gate says when a person's Stop is also on the task: the decision's own words, not the Stop's ("Retry it" would point at a button the reader does not have). */
const DECISION_LINES: Readonly<Partial<Record<WaitCode, { reason: string; next: string; nextOthers: string }>>> = {
  PLAN_APPROVAL: STATUS_LINES.planWaiting, QUESTION: STATUS_LINES.questionsWaiting, REVIEW_FINDINGS: STATUS_LINES.decisionWaiting,
};
function lineOf(input: ViewInput, gate: Gate | undefined): { reason?: string | undefined; next?: string | undefined; nextOthers?: string | undefined } {
  if (gate?.code === "CHECKS_FAILING") return STATUS_LINES.checksNotFixing;
  if (gate?.code === "TASK_LIMIT_REACHED" && atOwnLimit(input.facts)) return limitLineOf(input);
  // One set of words on every surface (beta 2026-12-13): a pull request that waits to be merged says "Ready to merge" and a document that waits to be approved says what it is ("Requirements to approve", "Design to approve", "Plan to approve"), as the
  // task page's card does, never the older "A decision is waiting" or "The plan is waiting for approval" that Slack and Linear printed.
  if (gate?.code === "READY_TO_MERGE") return STATUS_LINES.readyToMerge;
  if (gate?.code === "PLAN_APPROVAL" && input.facts.workflow !== undefined && input.facts.stoppedByPerson !== true) return { reason: PLAN_CARD_WORDS.label[planDocumentKindOf(input.facts.workflow)], next: STATUS_LINES.planWaiting.next, nextOthers: STATUS_LINES.planWaiting.nextOthers };
  const own = gate?.code === undefined || gate.moves === "STOPPED_BY_PERSON" || input.facts.stoppedByPerson !== true ? undefined : DECISION_LINES[gate.code];
  return own ?? input.state.status;
}

function headlineOf(status: TaskViewStatus, stage: TaskViewStage, input: ViewInput, stop: StopDraft | undefined, gate: Gate | undefined): string {
  const words = headlineWordsOf(status, stage, input, stop, gate);
  if (input.facts.noCi !== true || !(status === "needs_you" || status === "waiting" || status === "working")) return words;
  // The no-CI aside is only added whole: the headline holds `TASK_VIEW_HEADLINE_MAX` characters and a cut one reads "Rovara's..." with the rest gone. The short aside when the full one does not fit; none when neither does.
  return (input.facts.noCiRan === true ? [NO_CI_RAN_WORDS, NO_CI_RAN_SHORT_WORDS] : [NO_CI_WORDS, NO_CI_SHORT_WORDS]).map((aside) => join(words, `${aside}.`)).find((whole) => chars(whole).length <= TASK_VIEW_HEADLINE_MAX) ?? words;
}

function headlineWordsOf(status: TaskViewStatus, stage: TaskViewStage, input: ViewInput, stop: StopDraft | undefined, gate: Gate | undefined): string {
  const line = lineOf(input, gate);
  switch (status) {
    case "stopped": return join(VIEW_WORDS.stoppedPrefix, stop?.cause);
    case "needs_you": return join(sentence(line.reason), sentence(line.next), gate?.code === "PLAN_APPROVAL" && input.planUnreadable === true ? PLAN_UNREADABLE_WORDS : undefined);
    case "waiting": return join(sentence(line.reason), sentence(line.nextOthers ?? STATUS_LINES.decisionWaiting.nextOthers), gate?.alsoDecides === true ? ALSO_DECIDES_WORDS : undefined);
    case "queued": return join("Queued.", sentence(line.reason));
    default: {
      const open = pullRequestOpenWords(input, stage, status, line.reason);
      if (open !== undefined) return open;
      // The step is named in the stage's own words ("Planning", "Building", "Checking": the words the task page's chips say), never the strip's internal step titles ("Spec layer 3: Steps", "Design review (lighter)"): Slack, Linear and the page then say the same thing.
      const step = input.state.step === undefined ? undefined : STAGE_ACTION_LABEL[stage];
      return join(`${pillOf(input.state.pill === "decision" ? "working" : input.state.pill).words}${step === undefined ? "" : `: ${step}`}.`, sentence(line.reason));
    }
  }
}

/** `draft` while Rovara looks for CI that has not reported (`ciSettling`), `open` for any other time the task works at its pull request step with the pull request there. Absent before the pull request exists and in every other status. */
function pullRequestOpenOf(input: ViewInput, stage: TaskViewStage, status: TaskViewStatus): "draft" | "open" | undefined {
  const workflow = input.facts.workflow;
  // The wait for the merge is the pull request being open by definition; the step before it counts once the record names one.
  if (status !== "working" || stage !== "pull_request" || workflow === undefined || input.facts.failedChecks || (workflow.stage !== "WAIT_FOR_MERGE" && (workflow.pullRequests?.length ?? 0) === 0)) return undefined;
  return input.facts.ciSettling === true ? "draft" : "open";
}

/**
 * "Draft pull request open · checking whether this repository has CI to wait for." for a pull request that is open (draft while Rovara looks for CI): never "Opening a pull request" for one that exists. A line that has its own
 * reason (a grown change's higher reviews run on the open pull request) keeps it after the step: "Pull request open. This change grew, so Rovara is running the standard checks."
 */
function pullRequestOpenWords(input: ViewInput, stage: TaskViewStage, status: TaskViewStatus, reason: string | undefined): string | undefined {
  const open = pullRequestOpenOf(input, stage, status);
  if (open === undefined) return undefined;
  const own = reason !== undefined && reason !== STATUS_LINES.pullRequestSettling.reason && reason !== STATUS_LINES.pullRequestChecking.reason;
  if (own) return join(`${PULL_REQUEST_OPEN_LABEL[open]}.`, sentence(reason));
  return join(PULL_REQUEST_OPEN_LABEL[open], "·", `${open === "draft" ? CI_SETTLING_WORDS : PULL_REQUEST_CHECKING_WORDS}.`);
}

const waitOf = (gate: Gate | undefined, input: ViewInput): TaskWait | undefined => {
  if (input.facts.queued !== undefined || input.facts.wait === "no_machine") return { code: "QUEUED_CAPACITY", role: "Rovara" };
  if (gate?.code === undefined) return undefined;
  const holder = gate.canAct && gate.alsoDecides !== true ? undefined : holderOf(gate.role, input);
  return { code: gate.code, ...(holder?.person === undefined ? {} : { who: holder.person }), ...(holder?.role === undefined ? {} : { role: holder.role }) };
};

/**
 * Whether the first step has started: not while the task waits for a place or a machine, nor while the strip's first step is the one that is due and has not begun. The status stays "working" (the work was
 * accepted); this is the signal the page reads for its "machine starting" line.
 */
const firstStepStartedOf = (input: ViewInput): boolean =>
  started(input) && !(input.facts.stepDue === true && input.state.step !== undefined && input.state.steps?.[0]?.key === input.state.step.key);

/** Whether the task has started: a task that waits for a place, or for a machine, has not. */
const started = (input: ViewInput): boolean => input.facts.queued === undefined && input.facts.wait !== "no_machine";

/** The core of a finished task: the same for every reader, so a list row of a closed task gets it from the record alone (no standing read). */
export function doneViewCore(outcome: TaskViewOutcome): TaskViewCore {
  return { stage: "done", status: "done", outcome, headline: clip(VIEW_WORDS.done[outcome], TASK_VIEW_HEADLINE_MAX), move: { who: "nobody" }, secondary: [], firstStepStarted: true };
}

/**
 * THE task view's core, for one reader. Precedence (PLAN 5.3, first match wins): Done, Stopped, Needs you, Waiting on someone, Queued, Working. The one action is the reader's own offer for the gate or stop (a stop whose button the
 * reader may not press keeps the button, turned off, with the reason); a reader with nothing to do has no action.
 */
export function projectTaskViewCore(input: ViewInput): TaskViewCore {
  const outcome = outcomeOf(input);
  if (outcome !== undefined) return doneViewCore(outcome);
  const stage = stageOf(input.facts.workflow?.stage, false);
  const draft = stopOf(input);
  const gate = draft === undefined ? gateOf(input) : undefined;
  const status = taskStatusFor({ ended: false, openStop: draft !== undefined, ...(gate === undefined ? {} : { openGate: { readerCanAct: gate.canAct && gate.alsoDecides !== true } }), started: started(input) });
  const stop = draft === undefined ? undefined : typedStopOf(draft, input);
  const own: ReturnType<typeof actionsFor> = gate?.canAct === true ? actionsFor(GATE_MOVES[gate.moves]!, input.actions) : { secondary: [] };
  const action = stop === undefined ? own.action : stop.stop.action;
  const holder: RoleKey | "ci" = draft?.code === "NOT_ALLOWED" ? "project_admin" : gate?.role ?? input.state.role;
  const wait = waitOf(gate, input);
  const firstStepStarted = firstStepStartedOf(input);
  return {
    stage, status, headline: clip(headlineOf(status, stage, input, draft, gate), TASK_VIEW_HEADLINE_MAX), move: moveOf(status, input, holder, stop?.stop.action.allowed === true),
    ...(action === undefined ? {} : { action }), secondary: endMovesOf([...(stop === undefined ? own.secondary : stop.secondary), ...stopWhileWorkingOf(input, status, stop === undefined && gate === undefined), ...quietMergeWhileChangingOf(input, status, stop === undefined && gate === undefined)], action, input, status),
    ...(stop === undefined ? {} : { stop: stop.stop }), ...(wait === undefined ? {} : { wait }), firstStepStarted,
    ...queueMembersOf(input, status, firstStepStarted),
    ...((open) => (open === undefined ? {} : { pullRequestOpen: open }))(pullRequestOpenOf(input, stage, status)),
  };
}

/**
 * JOURNEY-CODE (J2): a task that works or waits in line offers the existing Stop (`task.stop`, when the reader holds it), whatever step runs: a task started in the wrong project, or going wrong, could be stopped only until its first step began,
 * and the page said "use Stop" with no Stop. Only where nothing else is asked of the reader.
 */
function stopWhileWorkingOf(input: ViewInput, status: TaskViewStatus, nothingElse: boolean): TaskViewAction[] {
  if (!nothingElse || (status !== "working" && status !== "queued")) return [];
  return actionsFor({ primary: [], secondary: ["task.stop"] }, input.actions).secondary;
}

/** The steps of a round that changes a pull request that is already open: coding, its checks and reviews, and the push of the new head. */
const CHANGING_STAGES: ReadonlySet<string> = new Set(["IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST"]);

/** Rovara is changing a pull request that is open (a fix or follow-up round, or the push of its new head): the stage the merge core answers "I'm still changing this pull request." for (`workflowRefusal`). */
function changingOpenPullRequest(workflow: StandingFacts["workflow"]): boolean {
  if (workflow === undefined || !(workflow.pullRequests ?? []).some((pullRequest) => pullRequest.required && (pullRequest.state === "OPEN" || pullRequest.state === "UNKNOWN"))) return false;
  return CHANGING_STAGES.has(workflow.stage) || (workflow.stage === "WAIT_FOR_MERGE" && workflow.state !== "BLOCKED" && workflow.fixSource !== undefined);
}

/**
 * E2E-C r2 (W9 follow-up, owner): while Rovara works on a pull request that is already open, the card keeps its quiet Merge, as the "Checking" card does (`keepMerge`, D2/C1), drawn but NOT pressable, with the merge core's own
 * refusal as the reason: the core refuses a press until the round is over and the new head is checked. Never primary, never one press. Only for the task owner or an admin (the people a merge ask is drawn for), only where
 * nothing else is asked of the reader, and never on top of a merge offer the reader already has.
 */
function quietMergeWhileChangingOf(input: ViewInput, status: TaskViewStatus, nothingElse: boolean): TaskViewAction[] {
  if (!nothingElse || status !== "working" || !(input.readerIsOwner === true || input.readerIsAdmin === true) || !changingOpenPullRequest(input.facts.workflow)) return [];
  if (input.actions.some((offer) => offer.id === "task.merge")) return [];
  return [{ id: "task.merge", label: QUIET_MERGE_LABEL, allowed: false, whyNot: MERGE_NOT_READY_MESSAGES.changing, kind: "secondary" }];
}
/** The quiet Merge's words: the merge ask's own label (`mergeLabel`). */
const QUIET_MERGE_LABEL = "Merge";

/**
 * JOURNEY-CODE (J2): every open task carries its Close for the person who holds it, beside whatever else the state asks: a person always has a way to end a task that went the wrong way. Closing is always the task owner's, so a reader who does not hold
 * it sees nothing added. It is kept when the list is full (the last of the others gives way to it, never a gate's own first moves).
 */
function endMovesOf(secondary: readonly TaskViewAction[], action: TaskViewAction | undefined, input: ViewInput, status: TaskViewStatus): TaskViewAction[] {
  const close = status === "done" || action?.id === "task.close" || secondary.some((entry) => entry.id === "task.close") ? undefined : input.actions.find((offer) => offer.id === "task.close");
  const kept = secondary.slice(0, close === undefined ? TASK_VIEW_SECONDARY_MAX : TASK_VIEW_SECONDARY_MAX - 1);
  return close === undefined ? kept : [...kept, asAction(close)];
}

/**
 * The queue's place and its sentence (only while the task waits in line), and "Starting": working, but no step has begun yet. A starting task counts under Running; a queued one never does. Both are absent
 * where the facts do not say them.
 */
function queueMembersOf(input: ViewInput, status: TaskViewStatus, firstStepStarted: boolean): Pick<TaskViewCore, "queue" | "starting"> {
  const queued = input.facts.queued;
  const words = queued === undefined ? undefined : sentence(input.state.status.reason);
  return {
    ...(status === "working" && !firstStepStarted ? { starting: true as const } : {}),
    ...(queued === undefined ? {} : { queue: { place: queued.position, ...(words === undefined || words === "" ? {} : { words: clip(words, 300) }) } }),
  };
}
