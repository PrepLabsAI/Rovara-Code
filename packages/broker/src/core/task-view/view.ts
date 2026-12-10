// ONE-PLAN 1210 (PLAN.md sections 5.2, 5.3, 5.4; M3): `projectTaskViewCore`, the part of the ONE task view that depends on who is reading: the stage, the status word (one of six, by `taskStatusFor`), the headline, whose move
// it is, the ONE action, and the stop or the wait. It is a pure function of what `taskStandingFor` already holds (`stateOf`'s facts and state, whether this reader is the one a decision waits on, the reader's offers), so the task
// read, the task list, the `view` route and the standing's own pill are computed from the same call and cannot disagree. It adds no read of its own.
//
// What the rule says (PLAN 5.3): a PLANNED gate (approve the plan, answer a question, accept or send back findings, keep going at the limit, merge) is Needs you for the reader who can act and Waiting on someone for everyone else;
// STOPPED is an unplanned failure (a blocked step, a repository that could not be prepared). Stops are typed here from where they happen (the step that is blocked, the facts the engine holds), never from the words of a message:
// a block the engine has not typed yet is `PLATFORM_ERROR`, its cause the block's own sentence, until the typed-stop lane raises it at the source. The old pill (`standing.pill`) stays for older readers and is NOT derived from the status: a
// blocked step the owner may retry is a "Needs you" pill there and Stopped here (an intended difference, see the tests).
import {
  ROLE_WORDS, STATUS_LINES, VIEW_STOP_CAUSE_MAX, VIEW_WORDS, TASK_VIEW_HEADLINE_MAX, TASK_VIEW_SECONDARY_MAX, pillOf, rovaraWords, taskStatusFor,
  type ActionOffer, type PersonRef, type RoleKey, type StopCode, type StopFixer, type TaskStatus, type TaskViewAction, type TaskViewCore, type TaskViewOutcome, type TaskViewStage, type TaskViewStatus,
  type TaskWait, type TypedStop, type WaitCode, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { StandingFacts, TaskState } from "./state.js";

/** What the projector reads: the standing's facts and state, whether this reader is the one a decision waits on, the reader's offers, and the task's own person (named when a gate waits on "the task owner"). */
export interface ViewInput {
  facts: StandingFacts;
  state: TaskState;
  /** This reader is the person a decision waits on, or is offered a decision move (`taskStandingFor`'s own test). False where no decision waits. */
  needed: boolean;
  actions: readonly ActionOffer[];
  owner?: PersonRef | undefined;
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

const PLAN_STAGES: readonly string[] = ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW"];
const PROOF_STAGES: readonly string[] = ["VERIFY", "REVIEW"];
const PR_STAGES: readonly string[] = ["PULL_REQUEST", "WAIT_FOR_MERGE"];
/** The stage a task is at in the five words of the view; a task with no workflow yet has not left the plan. */
export function stageOf(stage: WorkflowSnapshot["stage"] | undefined, over: boolean): TaskViewStage {
  if (over || stage === "MERGED" || stage === "CLOSED") return "done";
  if (stage === undefined || PLAN_STAGES.includes(stage)) return "plan";
  if (stage === "IMPLEMENT") return "build";
  if (PROOF_STAGES.includes(stage)) return "proof";
  return PR_STAGES.includes(stage) ? "pull_request" : "build";
}

// ---- the offers: one primary, at most two secondary

const offerOf = (actions: readonly ActionOffer[], ids: readonly string[]): ActionOffer | undefined => ids.map((id) => actions.find((offer) => offer.id === id)).find((offer) => offer !== undefined);
const asAction = (offer: ActionOffer): TaskViewAction => ({ id: offer.id, label: offer.label, allowed: true });

interface Moves { primary: readonly string[]; secondary: readonly string[] }
/** The moves each gate offers, first match first (the registry's own ids, `task-actions.ts`). */
const GATE_MOVES: Readonly<Record<string, Moves>> = {
  PLAN_APPROVAL: { primary: ["plan.approve"], secondary: ["plan.request-changes", "plan.reject"] },
  QUESTION: { primary: ["task.answer", "feedback.answer"], secondary: ["task.close"] },
  REVIEW_FINDINGS: { primary: ["findings.resolve", "feedback.fix", "work.send-back", "feedback.answer"], secondary: ["work.send-back", "feedback.dismiss", "pull-request.keep"] },
  TASK_LIMIT_REACHED: { primary: ["task.continue"], secondary: ["task.close"] },
  READY_TO_MERGE: { primary: ["task.merge"], secondary: ["task.close"] },
  STOPPED_BY_PERSON: { primary: ["step.retry"], secondary: ["task.close"] },
  STOP: { primary: ["step.retry", "feedback.retry-review", "task.review", "work.send-back"], secondary: ["work.send-back", "task.close"] },
  STOP_CLOSE: { primary: ["task.close"], secondary: [] },
};

/** The reader's primary and secondary action for a set of moves: the offers they hold, never a button they cannot press. */
function actionsFor(moves: Moves, offers: readonly ActionOffer[]): { action?: TaskViewAction; secondary: TaskViewAction[] } {
  const primary = offerOf(offers, moves.primary);
  const secondary = moves.secondary.filter((id) => id !== primary?.id).map((id) => offers.find((offer) => offer.id === id)).filter((offer): offer is ActionOffer => offer !== undefined);
  return { ...(primary === undefined ? {} : { action: asAction(primary) }), secondary: secondary.slice(0, TASK_VIEW_SECONDARY_MAX).map(asAction) };
}

// ---- planned gates

interface Gate { moves: keyof typeof GATE_MOVES; code?: WaitCode; canAct: boolean; role: RoleKey | "ci" }

const spendGate = ({ state, actions }: ViewInput): Gate => ({ moves: "TASK_LIMIT_REACHED", code: "TASK_LIMIT_REACHED", canAct: offerOf(actions, GATE_MOVES["TASK_LIMIT_REACHED"]!.primary) !== undefined, role: state.role });
const personStopGate = ({ state, actions }: ViewInput): Gate => ({ moves: "STOPPED_BY_PERSON", canAct: offerOf(actions, GATE_MOVES["STOPPED_BY_PERSON"]!.primary) !== undefined, role: state.role });

/** Which planned gate a decision is, by where the workflow waits, then by the moves the reader holds. */
function decisionCode({ facts, actions }: ViewInput): WaitCode {
  const workflow = facts.workflow;
  if (workflow?.stage === "PLAN_REVIEW" && workflow.state === "WAITING") return "PLAN_APPROVAL";
  if (workflow?.stage === "UNDERSTAND" && workflow.state === "WAITING") return "QUESTION";
  if (actions.some((offer) => offer.id.startsWith("plan."))) return "PLAN_APPROVAL";
  if (actions.some((offer) => offer.id === "task.answer")) return "QUESTION";
  return "REVIEW_FINDINGS";
}
const decisionGate = (input: ViewInput): Gate => { const code = decisionCode(input); return { moves: code, code, canAct: input.needed, role: input.state.role }; };

/** A pull request that waits: ready to merge is the reader's (when they may merge) or someone else's; not ready yet is CI's. */
function mergeGate(input: ViewInput): Gate | undefined {
  if (input.facts.growthOwed !== undefined) return undefined;
  if (input.facts.pullRequestReady === false) return { moves: "READY_TO_MERGE", code: "CI_RUNNING", canAct: false, role: "ci" };
  return { moves: "READY_TO_MERGE", code: "READY_TO_MERGE", canAct: offerOf(input.actions, GATE_MOVES["READY_TO_MERGE"]!.primary) !== undefined, role: input.state.role };
}

function gateOf(input: ViewInput): Gate | undefined {
  const { facts, state } = input;
  // A task that waits for a place or a machine is Queued: its QUEUED_CAPACITY wait is carried on the view, but it is never an open gate (PLAN 5.3: Queued carries the capacity wait).
  if (!started(input)) return undefined;
  if (state.status.state === "paused_budget") return spendGate(input);
  if (facts.stoppedByPerson === true || state.status.state === "finished_run") return personStopGate(input);
  if (state.pill === "decision") return decisionGate(input);
  return facts.workflow?.stage === "WAIT_FOR_MERGE" && state.pill === "in_review" ? mergeGate(input) : undefined;
}

// ---- unplanned stops

interface StopDraft { code: StopCode; cause: string; moves: keyof typeof GATE_MOVES }

/** The code of a blocked step, from WHERE it is blocked and the facts the engine holds. A block the engine has not typed is PLATFORM_ERROR (the typed-stop lane replaces this at the source). */
function blockedCodeOf(facts: StandingFacts): StopCode {
  if (facts.runLost === true) return "NO_PROGRESS";
  if (facts.askedRole === "project_admin") return "NOT_ALLOWED";
  if (facts.reviewBlock !== undefined) return "REVIEW_COULD_NOT_RUN";
  if (facts.workflow?.stage === "VERIFY") return facts.failedChecks ? "CHECK_FAILING_NEW" : "CHECKS_COULD_NOT_RUN";
  return "PLATFORM_ERROR";
}

const causeOf = (status: TaskStatus, blockReason: string | undefined): string => clip(sentence(blockReason === undefined ? status.reason : rovaraWords(blockReason)), VIEW_STOP_CAUSE_MAX);

/** The planned gates a blocked step can be: the reviewers' findings, and a grown change's reviews that found problems. Everything else blocked is a stop. */
const blockedIsGate = (facts: StandingFacts): boolean => facts.reviewBlock === "findings" || facts.growthOwed?.state === "needs_you";

function stopOf({ facts, state }: ViewInput): StopDraft | undefined {
  if (state.pill === "merged" || state.pill === "closed" || facts.queued !== undefined) return undefined;
  if (facts.failedPrepare) return { code: "INSTALL_FAILED", cause: causeOf(state.status, undefined), moves: "STOP_CLOSE" };
  if (state.status.state === "failed") return { code: "PLATFORM_ERROR", cause: causeOf(state.status, undefined), moves: "STOP" };
  const workflow = facts.workflow;
  if (state.pill !== "decision" || workflow?.state !== "BLOCKED" || blockedIsGate(facts)) return undefined;
  return { code: blockedCodeOf(facts), cause: causeOf(state.status, workflow.blockReason), moves: "STOP" };
}

const fixerOf = (code: StopCode): StopFixer => (code === "NOT_ALLOWED" ? "admin" : code === "PLATFORM_ERROR" ? "rovara" : "requester");

function typedStopOf(draft: StopDraft, input: ViewInput): { stop: TypedStop; secondary: TaskViewAction[] } {
  const own = actionsFor(GATE_MOVES[draft.moves]!, input.actions);
  const action: TaskViewAction = own.action ?? { id: GATE_MOVES[draft.moves]!.primary[0]!, label: VIEW_WORDS.retryLabel, allowed: false, whyNot: VIEW_WORDS.notYours };
  return { stop: { code: draft.code, params: {}, cause: draft.cause, fixer: fixerOf(draft.code), action }, secondary: own.secondary };
}

// ---- who, and the words

function holderOf(role: RoleKey | "ci", owner: PersonRef | undefined): TaskViewCore["move"] {
  if (role === "ci") return { who: "role", role: "CI" };
  return role === "task_owner" && owner !== undefined ? { who: "person", person: owner } : { who: "role", role: ROLE_WORDS[role] };
}

function moveOf(status: TaskViewStatus, input: ViewInput, holder: RoleKey | "ci", stopIsYours: boolean): TaskViewCore["move"] {
  switch (status) {
    case "done": return { who: "nobody" };
    case "needs_you": return { who: "you" };
    case "stopped": return stopIsYours ? { who: "you" } : holderOf(holder, input.owner);
    case "waiting": return holderOf(holder, input.owner);
    default: return { who: "rovara" };
  }
}

function headlineOf(status: TaskViewStatus, input: ViewInput, stop: StopDraft | undefined): string {
  const line = input.state.status;
  switch (status) {
    case "stopped": return join(VIEW_WORDS.stoppedPrefix, stop?.cause);
    case "needs_you": return join(sentence(line.reason), sentence(line.next));
    case "waiting": return join(sentence(line.reason), sentence(line.nextOthers ?? STATUS_LINES.decisionWaiting.nextOthers));
    case "queued": return join("Queued.", sentence(line.reason));
    default: {
      const step = input.state.step?.title;
      return join(`${pillOf(input.state.pill === "decision" ? "working" : input.state.pill).words}${step === undefined ? "" : `: ${step}`}.`, sentence(line.reason));
    }
  }
}

const waitOf = (gate: Gate | undefined, input: ViewInput): TaskWait | undefined => {
  if (input.facts.queued !== undefined || input.facts.wait === "no_machine") return { code: "QUEUED_CAPACITY", role: "Rovara" };
  if (gate?.code === undefined) return undefined;
  const holder = gate.canAct ? undefined : holderOf(gate.role, input.owner);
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

/**
 * THE task view's core, for one reader. Precedence (PLAN 5.3, first match wins): Done, Stopped, Needs you, Waiting on someone, Queued, Working. The one action is the reader's own offer for the gate or stop (a stop whose button the
 * reader may not press keeps the button, turned off, with the reason); a reader with nothing to do has no action.
 */
export function projectTaskViewCore(input: ViewInput): TaskViewCore {
  const outcome = outcomeOf(input);
  const stage = stageOf(input.facts.workflow?.stage, outcome !== undefined);
  if (outcome !== undefined) return { stage, status: "done", outcome, headline: clip(VIEW_WORDS.done[outcome], TASK_VIEW_HEADLINE_MAX), move: { who: "nobody" }, secondary: [], firstStepStarted: true };
  const draft = stopOf(input);
  const gate = draft === undefined ? gateOf(input) : undefined;
  const status = taskStatusFor({ ended: false, openStop: draft !== undefined, ...(gate === undefined ? {} : { openGate: { readerCanAct: gate.canAct } }), started: started(input) });
  const stop = draft === undefined ? undefined : typedStopOf(draft, input);
  const own: ReturnType<typeof actionsFor> = gate?.canAct === true ? actionsFor(GATE_MOVES[gate.moves]!, input.actions) : { secondary: [] };
  const action = stop === undefined ? own.action : stop.stop.action;
  const holder: RoleKey | "ci" = draft?.code === "NOT_ALLOWED" ? "project_admin" : gate?.role ?? input.state.role;
  const wait = waitOf(gate, input);
  return {
    stage, status, headline: clip(headlineOf(status, input, draft), TASK_VIEW_HEADLINE_MAX), move: moveOf(status, input, holder, stop?.stop.action.allowed === true),
    ...(action === undefined ? {} : { action }), secondary: stop === undefined ? own.secondary : stop.secondary,
    ...(stop === undefined ? {} : { stop: stop.stop }), ...(wait === undefined ? {} : { wait }), firstStepStarted: firstStepStartedOf(input),
  };
}
