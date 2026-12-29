// F2-A: THE words table of Rovara Code. Every phase, step, pill, status and action word a surface shows for a task is here and nowhere else (pure data and plain functions, browser-safe, no engine import; Code only: it is never
// copied to Cloud, which draws the words Code serves). Keys come from the engine; words come from the pipeline mock (`mock/pipeline-and-task-mock.html` with its word appendix `MOCK-WORDS-AND-SETTINGS.md`, part 1) plus the
// owner's three additions (DEC 254zzz490): "Needs the task owner", "Merged" and "Closed". "Failed" and "Blocked" are never shown as a task's state (a step may be `failed` on the strip; a task is Stopped or Needs you).
// Plain exported constants: no registry, no hook. A new step is a row. The rule that picks a row for a task and a person is `taskStandingFor` (`broker/src/core/task-view`).

import type { TaskActionId } from "./task-actions.js";
import type { TaskView, TaskViewOutcome, TaskViewStage, TaskViewStatus } from "./task-view.js";

/** The most characters of a task's headline. Here (no value import) so `merge-ask.ts`, which `task-view.ts` reads, can keep to it too; `task-view.ts` exports it as before. */
export const TASK_VIEW_HEADLINE_MAX = 140;

// ---- phases and steps (the mock's PHN and step catalogue)

/** The five phases, in the order a task moves through them (DEC 462). The pipeline editor validates order with the same keys. */
export const PHASE_KEYS = ["prepare", "spec", "build", "verify", "deliver"] as const;
export type PhaseKey = (typeof PHASE_KEYS)[number];
export const PHASES: Readonly<Record<PhaseKey, string>> = { prepare: "Prepare", spec: "Spec", build: "Build", verify: "Verify", deliver: "Deliver" };

/** One step of the strip: its title, its phase and the engine stages it covers (none: the redesign's step the engine does not run yet). Team-added steps carry their own title from the pipeline config, not from here. */
export interface StepRow { key: string; title: string; phase: PhaseKey; stages: readonly string[]; /** The title on the Quick path, when it differs. */ quickTitle?: string }

/** The mock's built-in steps, in strip order within each phase. Today's engine runs the rows that name stages. */
export const STEPS: readonly StepRow[] = [
  { key: "sandbox", title: "Start the sandbox", phase: "prepare", stages: [] },
  { key: "understand", title: "Understand the request", phase: "prepare", stages: ["UNDERSTAND"] },
  { key: "spec1", title: "Spec layer 1: What and why", phase: "spec", stages: ["PLAN"] },
  { key: "spec2", title: "Spec layer 2: Approach", phase: "spec", stages: ["PLAN"] },
  { key: "design", title: "Design review", quickTitle: "Design review (lighter)", phase: "spec", stages: ["PLAN_CRITIQUE"] },
  { key: "spec3", title: "Spec layer 3: Steps", phase: "spec", stages: ["PLAN"] },
  { key: "approve_spec", title: "Approve the spec", phase: "spec", stages: ["PLAN_REVIEW"] },
  { key: "build", title: "Build", phase: "build", stages: ["IMPLEMENT"] },
  { key: "tests", title: "Run the tests", phase: "verify", stages: ["VERIFY"] },
  { key: "mutation", title: "Mutation spot-check", phase: "verify", stages: [] },
  { key: "ai_checks", title: "AI product checks", phase: "verify", stages: [] },
  { key: "browser", title: "Browser check", phase: "verify", stages: [] },
  { key: "review", title: "Code review", phase: "verify", stages: ["REVIEW"] },
  { key: "secret_scan", title: "Secret scan", phase: "verify", stages: [] },
  { key: "security_scan", title: "Security scan", phase: "verify", stages: [] },
  { key: "approve_pr", title: "Approval before the pull request", phase: "deliver", stages: [] },
  { key: "pull_request", title: "Open the pull request", phase: "deliver", stages: ["PULL_REQUEST", "WAIT_FOR_MERGE"] },
];
export const stepRowOf = (key: string): StepRow | undefined => STEPS.find((row) => row.key === key);

/** The state of a step on the strip (the mock's PSIC keys) and its screen-reader word. */
export const STEP_STATE_KEYS = ["done", "doing", "needs", "failed", "todo", "off", "stopped"] as const;
export type StepStateKey = (typeof STEP_STATE_KEYS)[number];
export const STEP_STATE_WORDS: Readonly<Record<StepStateKey, string>> = { done: "Done", doing: "In progress", needs: "Waiting for a person", failed: "Failed", todo: "Not started", off: "Turned off", stopped: "Stopped" };

// ---- the pill (the mock's STATUS and appendix 1.3, plus the owner's additions)

export const PILL_TONES = ["attention", "running", "ok", "idle"] as const;
export type PillTone = (typeof PILL_TONES)[number];
/** The pill keys. `needs_role` is the owner's addition: "Needs the task owner" for a person who cannot act, "Needs a company admin" when an admin is the one needed. There is no `retrying` key: a retry is `working`; every wait is `waiting`. */
export const PILL_KEYS = ["needs_you", "needs_role", "working", "fixing", "waiting", "in_review", "stopped", "merged", "closed"] as const;
export type PillKey = (typeof PILL_KEYS)[number];

/** Who a decision waits on, when the reader is not that person. The role words are the one fixed set. */
export const ROLE_KEYS = ["task_owner", "co_owner", "project_admin", "company_admin"] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];
export const ROLE_WORDS: Readonly<Record<RoleKey, string>> = { task_owner: "task owner", co_owner: "co-owner", project_admin: "project admin", company_admin: "company admin" };
/** The words of the `needs_role` pill, by the role that is needed. */
export const NEEDS_ROLE_WORDS: Readonly<Partial<Record<RoleKey, string>>> = { task_owner: "Needs the task owner", project_admin: "Needs a project admin", company_admin: "Needs a company admin" };

/** The pill rows: words (the `needs_role` row's are in `NEEDS_ROLE_WORDS`), the tone a surface colours it by and the icon key it draws. A surface never maps a key to words: it draws the words Code serves. */
export const PILLS: Readonly<Record<PillKey, { words: string; tone: PillTone; icon: string }>> = {
  needs_you: { words: "Needs you", tone: "attention", icon: "alert" },
  needs_role: { words: NEEDS_ROLE_WORDS.task_owner!, tone: "attention", icon: "alert" },
  working: { words: "Rovara is working", tone: "running", icon: "arc" },
  fixing: { words: "Rovara is fixing it", tone: "running", icon: "arc" },
  waiting: { words: "Waiting", tone: "running", icon: "clock" },
  in_review: { words: "In review", tone: "ok", icon: "ring" },
  stopped: { words: "Stopped", tone: "idle", icon: "dash" },
  merged: { words: "Merged", tone: "ok", icon: "tick" },
  closed: { words: "Closed", tone: "idle", icon: "dash" },
};

/** The one pill a surface draws: its key, its words and its tone. */
export interface PillView { key: PillKey; words: string; tone: PillTone; icon: string }
export function pillOf(key: PillKey, role?: RoleKey): PillView {
  const row = PILLS[key];
  return { key, words: key === "needs_role" ? NEEDS_ROLE_WORDS[role ?? "task_owner"] ?? row.words : row.words, tone: row.tone, icon: row.icon };
}

// ---- the reasons a status line gives (fixed sentences; never task content)

/** The one sentence a state's `reason` or `next` says, where the pill alone does not. Fixed words: never task content. */
export const REASON_WORDS = {
  fullerPlan: "Rovara is asking for a fuller plan",
  fixCi: "Rovara is fixing the failing checks",
  fixConflict: "Rovara is resolving a conflict with the base branch",
  fixFeedback: "Rovara is fixing the review comments",
  fixReview: "Rovara is fixing what the review found",
  fixTests: "Rovara is strengthening a test the review said does not check its requirement",
  waitMachine: "No machine is free; Rovara will try again",
  waitRateLimit: "The AI provider is limiting requests; Rovara will try again",
  waitAllowance: "The daily allowance is used up; the work goes on when it resets",
  // A step whose start failed and the sweep is still trying again (attempts 1 to 7): the task is waiting, not stuck, and nobody is asked yet.
  waitStartReviews: "Starting the reviews, trying again",
  waitStartStep: "Starting the next step, trying again",
  waitSlack: "Rovara is waiting for Slack to answer the access check",
  stoppedFinished: "the run finished and nothing is running; the work is kept",
  unavailable: "Status unavailable",
  // SPEND-UNREPORTED-RUN case (iii): a run that sent no usage report and could not be measured otherwise is counted at what admission held for it, marked as an estimate until the exact figure is in.
  spendEstimated: "Part of this task's spend is an estimate until the exact figure is in",
} as const;

/**
 * Why a task stops at a check that failed (beta 2026-12-13, W7: "Some checks failed or couldn't be run" gave no reason, while the one failing test was the known missing-secret test). The rule is exact and fails closed (`failing-before.ts`): a failed
 * check is set aside only when Rovara can show it failed the same way on the code before the change (its own run on the unchanged code, with the failing tests named, all in the stored baseline). Where it cannot, the owner decides, and says so.
 */
export const checkFailedUnexplainedWords = (name: string | undefined): string =>
  `${name === undefined || name === "" ? "A check" : `The check "${name}"`} failed, and Rovara could not tell whether it was already failing before this change.`;

/** The reason and next lines of the person-free status (the old K4 sentences, moved here: one place). `nextOthers` is what anyone who is not the one needed reads. */
export const STATUS_LINES = {
  // A queued task's reason and next step depend on why it waits (`queuedStatusReason`, `queuedNext`); `reason` here is the one line for a queue whose cause is not known.
  queued: { reason: "starts when a place frees up", next: "Nothing to do: it starts by itself. You can cancel it any time.", nextOthers: "Waiting for a place to free up for the task owner." },
  merged: { next: "Nothing; this task is complete." },
  answered: { reason: "Answered: no code change was needed", next: "Nothing; no code change was needed." },
  prepareFailed: { reason: "the repository could not be prepared for the task", next: "Close the task and start it again." },
  // The preparation never got a machine in time (the line, the account's limits, or a start that did not finish): the repository was never touched, so it is not blamed.
  prepareNoMachine: { reason: "Rovara could not get a machine for the task in time", next: "Close the task and start it again." },
  endedFailed: { next: "Start a new task." },
  endedClosed: { next: "Nothing; this task is closed." },
  spendStopped: { reason: "it reached its spending limit", next: "The work goes on once the limit is raised or the allowance changes." },
  // A person's own Stop: the legacy status has no "stopped" state and may not gain one (released readers parse it strictly), so it says the run finished and waits (`finished_run`: not "Needs you"), agreeing with the Stopped pill.
  stoppedByPerson: { reason: "it was stopped before it finished", next: "Retry it, or close the task." },
  decisionWaiting: { reason: "a decision is waiting", next: "Review it and decide.", nextOthers: "Waiting for the task owner." },
  blocked: { reason: "the task is blocked", next: "Retry it, or ask for changes.", nextOthers: "Waiting for the task owner." },
  // A task held at its own spending limit (the "Keep going?" question) is not blocked and has nothing to retry: it says which limit and the one move that works (the button's own label, `task.keep-going`).
  pausedAtLimit: { reason: "it reached its spending limit", next: "Raise the limit and continue, or close the task.", nextOthers: "Waiting for the task owner." },
  // The same, for a reader offered no way to raise the limit (the company's maximum for one task leaves no room, or it could not be read just now): only the close is left.
  pausedAtLimitNoRoom: { reason: "it reached its spending limit", next: "The limit can't be raised from here. Close the task, or start a new one.", nextOthers: "Waiting for the task owner." },
  planWaiting: { reason: "the plan is waiting for approval", next: "Review it and approve, or ask for changes.", nextOthers: "Waiting for the task owner." },
  questionsWaiting: { reason: "questions about the request need answers", next: "Answer them.", nextOthers: "Waiting for the task owner." },
  readyToMerge: { next: "Ready to merge: review the pull request and merge it.", nextOthers: "The pull request is in review." },
  // A pull request that waits but is not ready to merge yet (its checks, review or branch say so): the status is `checking`, never "Ready to merge".
  pullRequestChecking: { reason: "the pull request is not ready to merge yet", next: "Rovara keeps watching; it tells you when the pull request is ready to merge.", nextOthers: "The pull request is in review." },
  // The first minutes after the push, while Rovara looks for CI that has not reported (`NO_CI_GRACE_MS`): CI is not running yet, so the line never says "Waiting on CI".
  pullRequestSettling: { reason: "Rovara is checking whether this repository has CI to wait for", next: "Nothing to do: it looks for a few minutes after its push, then says what is left.", nextOthers: "The pull request is in review." },
  /** JOURNEY-CODE (J4): an open pull request whose checks fail and that nothing is fixing (no failing check is named, or someone else pushed to its branch): the owner is asked, never left looking at "working". */
  checksNotFixing: { reason: "the pull request's checks are failing and nothing is fixing them", next: "Write what to fix in the message box and Rovara asks which changes to make, or close the task.", nextOthers: "Waiting for the task owner." },
  pullRequestChecksFailing: { reason: "the pull request's checks are failing", next: "Rovara keeps watching; it tells you when the pull request is ready to merge.", nextOthers: "The pull request is in review." },
  // A blocked review says WHY a person is needed: the reviewers found problems with the change, or the review could not finish (unreadable, timed out).
  reviewFoundProblems: { reason: "the review found problems with the change", next: "Accept or fix each problem, or send it back to coding.", nextOthers: "Waiting for the task owner." },
  reviewsCouldNotStart: { reason: "Rovara could not start the reviews", next: "Press Retry.", nextOthers: "Waiting for the task owner." },
  reviewCouldNotFinish: { reason: "the review could not finish", next: "Retry the review.", nextOthers: "Waiting for the task owner." },
  understanding: { next: "A plan follows once the request is understood." },
  planning: { next: "You review the plan when it is ready." },
  building: { next: "Checks and a pull request follow." },
  // A fix round after the pull request exists (coding again): the pull request is already open, so only the checks follow.
  buildingAfterPullRequest: { next: "Checks follow." },
  checking: { next: "A pull request is opened once the checks pass." },
  // SPEND-UNREPORTED-RUN item 3: what a decision card says when the task's spend cannot be read yet (the stable code is `spend_unreadable`, in `DECISION_REFUSAL_REASONS`): the real reason and what happens next,
  // never "This isn't ready to be decided yet". Rovara settles an ended run that sent no usage report by itself, so the next step is waiting, not an action.
  spendUnreadable: { reason: "Rovara could not read this task's spend yet", next: "Rovara settles the spend on its own. Try again in a little while." },
  // LOST-RUN-ACTUAL-SPEND (owner, 2026-11-24): a run lost through no fault of the person says so, and the next step is Retry (once the run's spend is settled: until then the status is `spendUnreadable`, see F2-STANDING-PLAN). The stable code is `RUN_LOST_CODE`. Never "this task has used its run limit": a lost run counts only
  // what it actually spent.
  runLost: { reason: "the run was lost, through no fault of yours", next: "Choose Retry to run it again." },
} as const;

/**
 * The ONE "no owner" sentence: what a task says when nobody who owns it still has access to its project (its starter was removed from the project, every co-owner is gone, or the People list names no owner who passes the
 * live proof), so the next step was refused and nobody can decide for it. It is the reason the workflow is blocked with (the step's own refusal) and what an admin who can still see the task reads on the session view and the
 * work list; it reads as "Needs a project admin" (`NEEDS_ROLE_WORDS.project_admin`). A surface never words it itself. Whoever is listed on the task's People may take it over; nobody is left to decide it otherwise.
 */
export const OWNER_LEFT_PROJECT_WORDS = "The owner of this task no longer has access to this project, so nobody can decide it for them. A project admin or company admin can stop it, or merge its pull request.";

/** The step's refusal when who owns the task could not be read just now (a People or proof read failed): a retry asks again. Never "no owner": nobody has been found to lack access. */
export const OWNER_UNREADABLE_WORDS = "Rovara could not check who owns this task just now, so it did not start the next step. Press Retry in a moment.";

/**
 * ARCH RULING (b), DEC 254zzz523: a task OWNER needs an INDIVIDUAL project grant (the owner is the step's requester, the one the model gateway charges). Someone who reaches the project only through its Slack
 * channel may be a commenter or a viewer, never an owner. The one refusal sentence for every place that would make such a person an owner: a role change, a take-over, a hand-over, and what People shows.
 */
export const OWNER_NEEDS_GRANT_WORDS = "Only someone added to this project can own a task. A project admin can add them to the project first.";

/** The task page's history line for a read's demotion of an owner who holds no grant of their own (nobody did it, so no actor is named; they keep the channel, so it is never "lost access"). */
export const ownerNeedsGrantHistoryWords = (name: string): string => `${name} is now a commenter: only someone added to this project can own a task.`;

/**
 * The rest of a revoke-access plan's effect when the project lets its Slack channel's members in: what that channel access still gives the person, and what it never does (it never makes them an owner).
 * True as the channel-only person's tests show it (tests/contract/channel-only-person-new-engine.test.ts): they read the plan comments and the code changes of a task SHARED into the channel, and comment; they cannot open,
 * start or own a task. The ONE place the sentence lives, so an owner's answer on shares changes it here.
 */
export const CHANNEL_ACCESS_AFTER_REVOKE_WORDS = " Through the project's Slack channel they can still read the plan comments and code changes of tasks shared there, and comment. They cannot open, start or own tasks.";

/** Who pays for the task's next step, as the session view says it (the name is the current owner's display name, cut and made safe by the caller). The one sentence every surface shows for it. */
export const chargedToWords = (name: string): string => `Charged to ${name}`;

/** The one-line notices that are not a status (nobody is asked): a company admin who is not the task's owner stopped the owner's task. The name is the admin's display name, cut and made safe by the caller. */
export const NOTICE_WORDS = {
  stoppedByAdmin: (name: string): string => `${name === "" ? "A company admin" : name} stopped your task`,
} as const;

// ---- a change that grew after its plan (TIER-GROWTH-MERGE): the words the merge view, the task's standing, the session summary and the press all say, one table

/** The words for a change whose diff rates above the level its plan was made at: it can merge only once the code and security reviews of the higher level ran on the version that would be merged. `level` is "standard" or "risky". */
export const GROWTH_WORDS = {
  /** The reviews are being run (or are about to be): the fixed sentence the person reads. */
  running: (level: string): string => `This change grew to ${level}. Rovara is running the ${level} reviews before it can merge.`,
  /** The short reason a pill or status line carries while they run. */
  runningReason: (level: string): string => `This change grew, so Rovara is running the ${level} checks`,
  /**
   * The same two states for a change of documents only whose lines Rovara cannot clear as plain prose (a command, a link, a KEY=value, markup): it did not "grow" in size, so the words say what is in it. A README line is
   * one line; "this change grew" read as if the person had asked for more than they did.
   */
  docsRunning: (level: string): string => `This document change has a command, link or markup in it that Rovara does not treat as plain text. Rovara is running the ${level} reviews before it can merge.`,
  docsRunningReason: (level: string): string => `This document has a command or link in it, so Rovara is running the ${level} checks`,
  /** They ran and found something that must be fixed. */
  foundProblems: (level: string): string => `This change grew to ${level}, and the ${level} reviews found things that must be fixed before it can merge.`,
  /** They could not run (no reviewer, an answer that could not be read, a change too large to put to them). */
  couldNotRun: (level: string, why?: string): string => `This change grew to ${level}, and Rovara could not run the ${level} reviews on this version${why === undefined ? "" : `: ${why}`}, so it can't merge yet.`,
  /** A pass of the reviews could not run (it stopped with an error, or the reviewer did not answer) and is asked again by itself: the true state, with the reason, never "is running". */
  retrying: (level: string, why: string): string => `This change grew to ${level}, and Rovara couldn't run the ${level} reviews: ${why}. It tries again by itself.`,
  retryingReason: (level: string): string => `Rovara couldn't run the ${level} reviews and tries again`,
  nextTryingAgain: "Rovara tries again by itself and tells you when the reviews are done. Asking for changes also starts new reviews.",
  /** Why a pass of the reviews could not run, by where it stopped (one fixed phrase each; the error's own words are in the log, never on the card). */
  why: {
    start: "an unexpected error stopped the pass",
    read_host: "the code host did not answer",
    read_changes: "the changed files could not be read from the code host",
    read_commits: "the pushed commits could not be read from the code host",
    read_plan: "the approved plan could not be read",
    choose_model: "no checking model could be chosen",
    floor: "the reviewer did not answer the first questions",
    reviews: "the reviews stopped with an error",
    write: "the result could not be saved",
    notice: "the result could not be told to you",
    reviewer: "the reviewer did not answer",
    refused: "no model fits the checking stage",
    unreadable: "the reviewer's answer could not be read",
  } as Readonly<Record<string, string>>,
  /**
   * A spending limit, or a spend that could not be read, stopped them. Each cause has its own sentence, so the person knows who can lift it: the task's own limit (the default), its project's per-task limit, the company's limit
   * for the day, a spend Rovara could not read, a task with no room left, a task whose room is less than the reviews could cost.
   */
  cap: (level: string, limit: "task" | "project" | "day" | "spend_unknown" | "no_room" | "room_short" = "task"): string => {
    if (limit === "day") return `This change grew to ${level}, and the company's spending limit for today stopped the ${level} reviews. They run once the day's limit resets or is raised.`;
    if (limit === "project") return `This change grew to ${level}, and the project's per-task spending limit stopped the ${level} reviews. They run once the project's limit is raised.`;
    if (limit === "spend_unknown") return `This change grew to ${level}, and Rovara could not work out what has been spent, so it did not run the ${level} reviews. It looks again by itself.`;
    if (limit === "no_room") return `This change grew to ${level}, and this task has no spending room left for the ${level} reviews, or Rovara could not read how much is left. They run once the limit is raised or the spend can be read.`;
    if (limit === "room_short") return `This change grew to ${level}, and what is left of the task's spending limit is less than the ${level} reviews could cost. They run once the limit is raised.`;
    return `This change grew to ${level}, and the task's spending limit stopped the ${level} reviews. They run once the limit is raised or the allowance changes.`;
  },
  /** The change is smaller now but grew earlier: a change never goes back down a level, so the higher reviews are owed on this version. */
  earlier: (level: string): string => `This change grew to ${level} earlier, so it needs the ${level} reviews on this version before it can merge.`,
  /** This install has no reviewer to run them (no model gateway wired): sending the change back cannot help. */
  noReviewer: (level: string): string => `This change grew to ${level}, and this install has no reviewer wired for the ${level} reviews, so it can't merge through Rovara.`,
  /** The gateway cannot serve the checking model's reviews (its refusal is not the spending limit). */
  unsupported: (level: string): string => `This change grew to ${level}, and the AI source cannot run the ${level} reviews with the checking model chosen, so it can't merge yet.`,
  /** The reviewer was asked as many times as it will be for this version (or for this task): a count, not a spending limit, so waiting or raising the limit does not help; a new version is reviewed again. */
  callLimit: (level: string): string => `This change grew to ${level}, and Rovara has already asked the reviewer as many times as it will for this version, so it did not run the ${level} reviews again. It can't merge yet.`,
  /** The whole task was put to the reviewer as many times as Rovara will by itself: a count, not a spending limit. A person decides: Retry lets it ask again (the count starts again once, audited). */
  taskCallLimit: (level: string): string => `This change grew to ${level}, and Rovara has already asked the reviewer as many times as it will for this task by itself, so it stopped before the ${level} reviews. It can't merge yet.`,
  /** The task's own count is used up: Retry the reviews is what lets it ask again (the count starts again once, for the press). Asking for changes is not offered here as the way on: it is a new version, and the count is the task's. */
  nextTaskCallLimit: "Retry the reviews to let Rovara ask again, or close the task.",
  /**
   * The same states in one short sentence each, for the headline, the pill and the status line (the headline holds `TASK_VIEW_HEADLINE_MAX` characters, reason and next step together: the full sentences above were cut off mid-sentence
   * there, and the next step with them). The full sentence stays what the merge view and the press say.
   */
  short: {
    foundProblems: (level: string): string => `The ${level} reviews found problems to fix.`,
    couldNotRun: (level: string): string => `The ${level} reviews could not run on this version.`,
    unreadable: (level: string): string => `The ${level} reviews' answer could not be read.`,
    taskCallLimit: (): string => "Rovara asked the reviewer as often as it will for this task.",
    callLimit: (): string => "Rovara asked the reviewer as often as it will for this version.",
    unsupported: (level: string): string => `The chosen checking model cannot run the ${level} reviews.`,
    noReviewer: (level: string): string => `This install has no reviewer for the ${level} reviews.`,
    cap: (level: string, limit: "task" | "project" | "day" | "spend_unknown" | "no_room" | "room_short" = "task"): string => {
      if (limit === "day") return `The company's daily limit stopped the ${level} reviews.`;
      if (limit === "project") return `The project's per-task limit stopped the ${level} reviews.`;
      if (limit === "spend_unknown") return "Rovara could not read what the task has spent.";
      if (limit === "no_room") return `The task has no spending room left for the ${level} reviews.`;
      if (limit === "room_short") return `The task's spending left is less than the ${level} reviews cost.`;
      return `The task's spending limit stopped the ${level} reviews.`;
    },
  },
  nextRunning: "Rovara tells you when the reviews are done.",
  /** Found problems, or could not run on this version: a new version gets new reviews. */
  nextNeedsYou: "Ask for changes to get a new version reviewed, or close the task.",
  /** Could not run: a retry asks for the reviews again on this version. */
  nextRetry: "Retry the reviews, ask for changes to get a new version reviewed, or close the task.",
  /** The reviews cannot run on this version and a retry would meet the same answer (it is too large, or this version used its own calls): a new version is reviewed afresh. */
  nextNewVersion: "Ask for changes to get a new version reviewed, or close the task.",
  /** Why a press of Retry the reviews was refused (the move is offered only where a retry can help; each cause says what will work). */
  retryRefused: {
    mustFix: "The reviews found problems that must be fixed, and a retry would not change that. Ask for changes to get a new version reviewed, or close the task.",
    cap: "A spending limit stopped the reviews, and a retry cannot lift it. Raise the limit (or wait for it to reset) and Rovara runs them again by itself, or close the task.",
    version: "Rovara has already asked the reviewer as many times as it will for this version, so a retry would be refused again. Ask for changes to get a new version reviewed, or close the task.",
    nothing: "There are no reviews to retry on this version right now.",
  },
  nextUnsupported: "Choose another checking model, or close the task.",
  nextRaiseLimit: "Raise the task's spending limit, or close the task.",
  /** The project's per-task limit stopped them: a project admin, or a company owner or admin, raises it in the project's settings. */
  nextRaiseProjectLimit: "Ask a project admin to raise the project's per-task limit, or close the task.",
  /** Rovara could not read what the task has spent: it looks again by itself; a person can ask whoever runs the install. */
  nextSpendUnknown: "Rovara looks again by itself. If this stays, ask whoever runs the install, or close the task.",
  /** The company's limit for the day stopped them: it resets by itself, or an owner raises it. */
  nextDayLimit: "Wait for the limit to reset, ask an owner to raise it, or close the task.",
  nextNoReviewer: "Merge it on the code host after your own review, or close the task.",
} as const;

/** "1st", "2nd", "3rd", "11th": a place in line, in words. */
export function placeInLine(position: number): string {
  const rest = position % 100;
  const suffix = rest >= 11 && rest <= 13 ? "th" : (["th", "st", "nd", "rd"][position % 10] ?? "th");
  return `${String(position)}${suffix}`;
}

// ---- a queued task: why it waits and what to do (ONE source: the task list, the task page, Slack, ticket updates and the status line all say it with these functions)

/** Why a task waits in line: every place the person has is held by a task that waits on them, some of their tasks are running, the company's own limit is full, or the cause is not known (a place may have just freed). */
export const QUEUE_REASONS = ["all_need_you", "some_running", "company_full", "waiting"] as const;
export type QueueReason = (typeof QUEUE_REASONS)[number];

/** Why a task waits, with the numbers its sentence needs. `open`: the person's open tasks (all waiting on them); `running` and `needYou`: how the person's open tasks split; `companyLimit`: the company's limit, when it is known. */
export interface QueuedWhy { reason: QueueReason; open?: number; running?: number; needYou?: number; companyLimit?: number }

const tasks = (count: number, adjective: string): string => `${String(count)} ${adjective} task${count === 1 ? "" : "s"}`;
const COMPANY_FULL = "an admin can raise it in Settings";

/** "Your 20 open tasks are all waiting on you. Approve, merge or close one and this starts." and its three siblings: the sentences after the place in line, for the person whose line it is. */
export function queuedDetailWords(why: QueuedWhy): string {
  switch (why.reason) {
    case "all_need_you": {
      const open = why.open ?? 0;
      return open === 1
        ? "Your open task is waiting on you. Approve, merge or close it and this starts."
        : `Your ${tasks(open, "open")} are all waiting on you. Approve, merge or close one and this starts.`;
    }
    case "some_running": {
      const running = why.running ?? 0, needYou = why.needYou ?? 0;
      const base = running === 1 ? "Starts when your running task finishes" : `Starts when one of your ${tasks(running, "running")} finishes`;
      if (needYou === 0) return `${base}.`;
      return `${base}, or when you approve, merge or close ${needYou === 1 ? "the one" : `one of the ${String(needYou)}`} waiting on you.`;
    }
    case "company_full":
      return why.companyLimit === undefined
        ? `Your company has reached its limit of open tasks; ${COMPANY_FULL}.`
        : `Your company has reached its limit of ${tasks(why.companyLimit, "open")}; ${COMPANY_FULL}.`;
    case "waiting":
      return "Starts as soon as a place frees up.";
  }
}

/** The same, for anyone who is not the task's owner: nothing of the owner's own tasks, only the cause. */
export function queuedOthersWords(reason: QueueReason): string {
  switch (reason) {
    case "all_need_you": return "The task owner's open tasks are all waiting on them.";
    case "some_running": return "Waiting for one of the task owner's running tasks to finish.";
    case "company_full": return `The company has reached its limit of open tasks; ${COMPANY_FULL}.`;
    case "waiting": return STATUS_LINES.queued.nextOthers;
  }
}

/** What a surface says of a queued task when it was not told why (an older answer, or a place that just freed): that it waits and starts by itself. */
export const QUEUED_PLAIN_WORDS = "Queued. Starts as soon as a place frees up.";

/** The whole sentence a surface says for a queued task: "Queued (2nd in line). Your 20 open tasks are all waiting on you. Approve, merge or close one and this starts." `others`: the reader is not the owner. */
export const queuedWords = (position: number, why: QueuedWhy, others = false): string => `Queued (${placeInLine(position)} in line). ${others ? queuedOthersWords(why.reason) : queuedDetailWords(why)}`;

/** The reason line of a queued task's status, which anyone may read (it is the sentence after "Queued: "): the place in line and the cause, with no word of the owner's own tasks. */
export const queuedStatusReason = (position: number, reason: QueueReason = "waiting"): string => `${placeInLine(position)} in line. ${reason === "waiting" ? "Starts when a place frees up." : reason === "company_full" ? queuedOthersWords(reason) : reason === "all_need_you" ? "All the open tasks of the owner are waiting on a person." : "Starts when one of the owner's running tasks finishes."}`;

/** The reason line of a task whose run waits in the machine line (no worker machine was free: the install's limit, or EC2 had none): its place in that line, in the queue's own words. Anyone may read it. */
export const machineLineWords = (position: number): string => `Waiting for a machine: ${placeInLine(position)} in line. It starts when one is free.`;

/** What the owner does next for a queued task, by cause: when all their places wait on them, that they approve, merge or close one. */
export const queuedNext = (reason: QueueReason = "waiting"): string => reason === "all_need_you"
  ? "Approve, merge or close one of your open tasks and this starts. You can also cancel it."
  : reason === "company_full" ? `Nothing to do: it starts when a place frees up, or ${COMPANY_FULL}. You can cancel it any time.` : STATUS_LINES.queued.next;

/** The queued status reason with only the place in line ("starts when a place frees up (2nd in line)" read before the cause was known). Kept for a caller that knows no cause. */
export const queuedReasonWords = (position: number): string => queuedStatusReason(position);

/** The one sentence a card refusal for the spend that could not be read says: the reason, then what happens next. Served by every surface that refuses on it (the decision card and, from F2-B, the task standing). */
export const spendUnreadableWords = (): string => `${STATUS_LINES.spendUnreadable.reason}, so it cannot start more work on this task. ${STATUS_LINES.spendUnreadable.next}`;

/** "<sentence> (round 2 of 3)". */
export const roundWords = (sentence: string, round: number, max: number): string => `${sentence} (round ${String(round)} of ${String(max)})`;

// ---- a step the platform gave up starting (fixed sentences with a stable code; never the text of an error)

/**
 * The codes of a worker dispatch that was tried until it gave up (`aws/dispatcher.ts`), with the words a person reads for each. The text of the error behind it (an SDK message, a worker's HTTP body) goes to the
 * dispatcher's log only. `WORKER_REFUSED` carries the broker's own refusal words with it (a worker too old for the step) when it has them; the words here are the fallback.
 */
export const DISPATCH_GAVE_UP_CODES = ["WORKER_REFUSED", "WORKER_ANSWERED_ERROR", "WORKER_NOT_REACHED", "WORKER_START_FAILED"] as const;
export type DispatchGaveUpCode = (typeof DISPATCH_GAVE_UP_CODES)[number];
export const DISPATCH_GAVE_UP_WORDS: Readonly<Record<DispatchGaveUpCode, string>> = {
  WORKER_REFUSED: "Rovara's checks of the worker machine refused this step.",
  WORKER_ANSWERED_ERROR: "The worker machine answered with an error.",
  WORKER_NOT_REACHED: "Rovara could not ask the worker machine what it can do.",
  WORKER_START_FAILED: "Rovara could not start this step on a worker machine.",
};

// ---- the decision moves

/** The action ids that make the pill "Needs you" for a person who is offered one. NOT `task.merge` (a pull request that waits is "In review"), `task.stop`, `task.close`, `task.continue`, `people.*` or `pull-request.keep`. */
export const DECISION_MOVES: readonly string[] = [
  "plan.approve", "plan.approve-anyway", "plan.request-changes", "plan.reject", "hold.release", "task.answer", "step.retry", "task.review", "work.send-back", "findings.resolve",
  "feedback.fix", "feedback.dismiss", "feedback.answer", "feedback.retry-review", "task.retry-reviews", "pull-request.open",
];

// ---- the status model's words (legacy column: the old "one status model" keys stay until the CLI, MCP and inbox move, step 4)

/** The states, in the order a task moves through them. `needs_you` and `failed` always carry a reason sentence. */
export const TASK_STATUS_STATES = [
  "understanding", "planning", "reviewing_design", "building", "checking", "needs_you", "paused_budget", "ready_to_merge", "merged", "closed", "failed",
  // Review I4: a task with no workflow whose run finished waits for its owner's next request; that is not a block, so it is not "Needs you".
  "finished_run",
  // A task made while every one of its person's open-task places was taken: it waits in line, holds nothing and spends nothing, and starts by itself when a place frees. It is followed by ": <reason>" (`taskStatusText`).
  "queued",
] as const;
export type TaskStatusState = (typeof TASK_STATUS_STATES)[number];

/** The one human word of each legacy state. `needs_you` and `failed` are followed by ": <reason>" (`taskStatusText`). The `failed` word is legacy: the pill never says it. */
export const TASK_STATUS_WORDS: Record<TaskStatusState, string> = {
  understanding: "Understanding the request",
  planning: "Planning",
  reviewing_design: "Reviewing the design",
  building: "Building",
  checking: "Checking",
  needs_you: "Needs you",
  paused_budget: "Paused: needs more budget",
  ready_to_merge: "Ready to merge",
  merged: "Merged",
  closed: "Closed",
  // Owner decision (2026-12-11): a task that ends unfinished says "Stopped" and why, never "Failed" ("Failed" stays the word of a requirement's check in the proof states). The state code stays `failed`.
  failed: "Stopped",
  finished_run: "Finished its run",
  queued: "Queued",
};

// ---- the actions (moved from `task-actions.ts`: one place)

/**
 * One label per action id. The mock's where the mock has the action ("Approve", "Send back with instructions", "Stop here and keep the work", "Close task"), the registry's where it does not. `done` is the one line a card shows once
 * the move was taken ("Done in Slack: ..." is the surface's). No Slack or web markup. `label` may depend on the step (a retry's label names the step: `stepRetryLabel`).
 */
export const ACTION_WORDS: Readonly<Record<TaskActionId, { label: string; done: string }>> = {
  "plan.approve": { label: "Approve and build", done: "Approved." },
  "plan.approve-anyway": { label: "Approve anyway", done: "Approved anyway, with your reason on the record." },
  "plan.request-changes": { label: "Ask for changes", done: "Changes requested." },
  "plan.reject": { label: "Reject", done: "Rejected." },
  "hold.release": { label: "Release the hold", done: "Hold released, with your reason on the record." },
  "step.retry": { label: "Retry", done: "Retrying." },
  "work.send-back": { label: "Send back with instructions", done: "Sent back to coding." },
  "findings.resolve": { label: "Resolve findings", done: "Findings resolved." },
  "feedback.fix": { label: "Fix the recommended feedback", done: "Fixing the feedback." },
  "feedback.dismiss": { label: "Dismiss the comments", done: "Comments dismissed; the pull request stays as it is." },
  "feedback.answer": { label: "Answer in my own words", done: "Answer sent; the feedback is being reviewed again." },
  "feedback.retry-review": { label: "Retry review", done: "Retrying the feedback review." },
  "pull-request.keep": { label: "Keep the pull request, the fix changed nothing", done: "Kept the pull request as it is." },
  "task.close": { label: "Close task", done: "Closing the task." },
  "task.stop": { label: "Stop here and keep the work", done: "Stopping." },
  "task.merge": { label: "Merge", done: "Merged." },
  "task.continue": { label: "Send more instructions", done: "Instructions sent." },
  "task.review": { label: "Review again", done: "Reviewing again." },
  "task.retry-reviews": { label: "Retry the reviews", done: "Retrying the reviews." },
  "pull-request.open": { label: "Open a pull request", done: "Opening the pull request." },
  "task.answer": { label: "Answer the questions", done: "Answers sent." },
  "people.view": { label: "People", done: "" },
  "people.add": { label: "Add person", done: "Person added." },
  "people.set-role": { label: "Change role", done: "Role changed." },
  "people.take-ownership": { label: "Take ownership", done: "You are now the owner." },
  "task.remind-admins": { label: "Remind the admins", done: "Reminded the admins." },
  "design.first": { label: "Design first", done: "Design review is on. Rovara is writing the requirements and the design first." },
  "task.keep-going": { label: "Raise the limit and continue", done: "Limit raised. Rovara is continuing." },
  // PROMPT-CHECKS: the plan card's AI behaviour checks (the `prompt_checks` group of `alsoApproving`). Each press is a request for changes the planner applies exactly; the plan is then approved again.
  "prompt_check.edit": { label: "Edit an AI behaviour input", done: "Asked the planner to change the input" },
  "prompt_check.delete": { label: "Remove an AI behaviour input", done: "Asked the planner to remove the input" },
  "prompt_check.add": { label: "Add an AI behaviour input", done: "Asked the planner to add the input" },
};

/**
 * THE ONE table of "not allowed" refusals (ONE-PLAN 1210 UX, FABLE-E2E-REVIEW-1211 section 4): what a person who may not take a move is told, on every surface that refuses it: the web's action door, the Slack buttons, the Slack Stop button and Linear's
 * Stop and messages. The same refusal reads the same on all four. Keyed by the action's id (`task.message` is a message to Rovara while it works). Fixed words, no name, no model text.
 */
export const NOT_ALLOWED_WORDS: Readonly<Record<TaskActionId | "task.message", string>> = {
  "plan.approve": "Only the person who asked, a project maintainer or a company admin can approve this plan.",
  "plan.approve-anyway": "Only the person who asked, a project maintainer or a company admin can approve this plan anyway.",
  "plan.request-changes": "Only the person who asked, a project maintainer or a company admin can ask for changes to this plan.",
  "plan.reject": "Only the person who asked, a project maintainer or a company admin can reject this plan.",
  "hold.release": "Only the person who asked, a project maintainer or a company admin can release this hold.",
  "step.retry": "Only the task's owner can retry this step.",
  "work.send-back": "Only the task's owner can send this work back.",
  "findings.resolve": "Only the task's owner can resolve these findings.",
  "feedback.fix": "Only the task's owner can decide this pull request feedback.",
  "feedback.dismiss": "Only the task's owner can decide this pull request feedback.",
  "feedback.answer": "Only the task's owner can decide this pull request feedback.",
  "feedback.retry-review": "Only the task's owner can retry this review.",
  "pull-request.keep": "Only the task's owner can keep the pull request as it is.",
  "task.close": "Only the task's owner can close this task.",
  "task.stop": "Only the task's owner or a company admin can stop this task.",
  "task.merge": "Only the task's owner, a co-owner, a project admin or a company admin can merge this task.",
  "task.continue": "Only the task's owner can send more instructions.",
  "task.review": "Only the task's owner can ask for the reviews again.",
  "task.retry-reviews": "Only the task's owner can retry the reviews.",
  "pull-request.open": "Only the task's owner can open the pull request.",
  "task.answer": "Only the task's owner can answer its questions.",
  "people.view": "Only the task's owner can see who is on this task.",
  "people.add": "Only the task's owner can add people to this task.",
  "people.set-role": "Only the task's owner can change a person's role on this task.",
  "people.take-ownership": "Only a person on this task's People list can take ownership of it.",
  "task.remind-admins": "Only the person who asked, or a co-owner, can remind the admins.",
  "design.first": "Only the person who asked, a project maintainer or a company admin can ask for the design first.",
  "task.keep-going": "Only the task's owner can raise the limit and continue this task.",
  "prompt_check.edit": "Only the person who asked, a project maintainer or a company admin can change this plan's AI behaviour inputs.",
  "prompt_check.delete": "Only the person who asked, a project maintainer or a company admin can change this plan's AI behaviour inputs.",
  "prompt_check.add": "Only the person who asked, a project maintainer or a company admin can change this plan's AI behaviour inputs.",
  "task.message": "Only the task's owner can message Rovara while it works.",
};
/** What a person who may not take this move is told; any other (or no) move is the owner's plain refusal. */
export const notAllowedWords = (actionId?: string): string => (actionId !== undefined && Object.hasOwn(NOT_ALLOWED_WORDS, actionId) ? NOT_ALLOWED_WORDS[actionId as keyof typeof NOT_ALLOWED_WORDS] : "Only the task's owner can do that.");

// ---- a plan that only a company admin may approve (the spending limit for one task, owner decision 2026-12-11)

/** What the asker, the co-owners and every other reader are told while a plan waits at the admin-only spending rule. Never a dollar figure: a channel's text is read by more people than the task. */
export const ADMIN_WAIT_WORDS = "Waiting for a company admin to approve. It's over the company's spending limit for one task.";
/** The most admin names a view or a message lists; the rest are counted ("and 3 more"). */
export const ADMIN_NAMES_MAX = 5;
/** The admins as one phrase: "Ana, Ben and Cy", or the first five and a count. Empty for none. The names are display names the caller has already made safe. */
export function adminNamesPhrase(names: readonly string[], more = 0): string {
  const shown = names.slice(0, ADMIN_NAMES_MAX);
  const rest = more + Math.max(0, names.length - shown.length);
  if (shown.length === 0) return "";
  if (rest > 0) return `${shown.join(", ")} and ${String(rest)} more`;
  return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)!}`;
}
/** The line the view, Slack and the ticket add under the words: who the admins are. Empty when none is known. */
export const adminWaitNamesLine = (names: readonly string[], more = 0): string => (adminNamesPhrase(names, more) === "" ? "" : `Admins: ${adminNamesPhrase(names, more)}.`);
/** The "Remind the admins" action: once an hour per task. */
export const REMIND_ADMINS_EVERY_MINUTES = 60;
export const remindAdminsTooSoonWords = (nextAtIso: string): string => `The admins were reminded less than an hour ago. You can remind them again at ${nextAtIso.slice(11, 16)} UTC.`;
/** What each admin is sent: the asker's name and why it needs an admin, no dollar figure. The task's title and link ride on the line the notice carries. */
export const adminReminderWords = (askerName: string): string => `${askerName === "" ? "Someone" : askerName} asked for your approval of a plan. It needs a company admin because it's over the company's spending limit for one task.`;
/** What the task's timeline says once the admins were reminded. */
export const REMINDED_ADMINS_WORDS = "Reminded the admins";
/** What the task's timeline says once a person chose "Design first" on a Quick plan. */
export const DESIGN_FIRST_CHOSEN_WORDS = "Chose to write a design first";

/**
 * The retry's label, by the step that stopped. The checks' retry names a choice ("Choose checks and retry") only when there is one to make (`checksChoice`, default true: the project has optional checks the owner may tick);
 * with nothing to choose the press runs the checks again at once, and says so ("Run the checks again").
 */
export function stepRetryLabel(stage: string, checksChoice = true): string {
  switch (stage) {
    case "PLAN": case "UNDERSTAND": case "PLAN_CRITIQUE": return "Retry planning";
    case "IMPLEMENT": return "Retry coding";
    case "VERIFY": return checksChoice ? "Choose checks and retry" : "Run the checks again";
    case "REVIEW": return "Retry reviews";
    case "PULL_REQUEST": return "Open the pull request again";
    case "WAIT_FOR_MERGE": return "Retry the push";
    default: return ACTION_WORDS["step.retry"].label;
  }
}

/** LOST-RUN-ACTUAL-SPEND: the stable code of a run that was lost (its machine stopped, or it was stopped before its usage arrived), through no fault of the person. */
export const RUN_LOST_CODE = "run_lost";
/** The one sentence a lost run's status says: the reason, then the next step. Served by every surface that tells it (the task standing, Slack, the web). */
export const runLostWords = (): string => `${STATUS_LINES.runLost.reason[0]!.toUpperCase()}${STATUS_LINES.runLost.reason.slice(1)}. ${STATUS_LINES.runLost.next}`;

// ---- "This looks bigger than Quick" (SWITCH-TO-FULL): the reasons of a Quick plan that looks bigger than Quick, from the stored record's codes. One sentence per code; the sentence says what the plan changes, in the person's words.

/** The card's heading and its lead line (the board's "read the code" is wrong: Rovara read the plan). */
export const QUICK_SIZE_HEADING = "This looks bigger than Quick";
export const QUICK_SIZE_LEAD = "Rovara read the plan and found reasons to take more care:";
/** A code this release does not know (written by a newer Code). */
export const QUICK_SIZE_UNKNOWN_WORD = "Rovara found another reason to take more care.";
/** The most reason lines shown; the rest become "and N more reasons". */
export const QUICK_SIZE_LINES_MAX = 4;

/** Code to sentence. `{paths}` is up to three planned paths and "and N more"; `{count}` the code files counted; `{service}` the outside service; `{design}` the fixed phrase of Understand's reading. Never the word "risky". */
export const QUICK_SIZE_WORDS: Readonly<Record<string, string>> = {
  data_change: "Changes the database: {paths}.",
  infra_change: "Changes infrastructure or permissions: {paths}.",
  many_files: "Changes {count} code files. Quick is meant for smaller changes.",
  new_service: "Adds a service the code talks to: {service}.",
  design_reading: "From the request: this task {design}.",
  mid_size: "Changes {count} code files.",
  sensitive_area: "Touches sign-in, permission or payment code: {paths}.",
  interface_file: "Changes an interface other code depends on: {paths}.",
  build_file: "Also changes how the app is built: {paths}.",
  env_file: "Also changes an environment file: {paths}.",
  git_settings_file: "Also changes git settings: {paths}.",
  package_source_setting: "Also changes where packages come from: {paths}.",
  setup_small: "Also changes the test setup.",
  instruction_file: "Also changes an instruction file for Rovara or another agent: {paths}.",
  hook_file: "Also changes an editor or tool setting: {paths}.",
};

// ---- JOURNEY-CODE (J14): ONE status vocabulary and ONE step-name set for every surface that tells a person where a task is (the web pill's status, Slack, Linear, the pull request, DM and email). They were three status tables (the web pill's,
// the notifier's six words, and the older status line's) and about four sets of step names. Every table below is read by the others; a guard test fails on a surface that keeps a word of its own.

/** The six status words (section 5.3), one table. */
export const STATUS_LABEL: Readonly<Record<TaskViewStatus, string>> = {
  queued: "Queued", working: "Working", needs_you: "Needs you", waiting: "Waiting on someone", done: "Done", stopped: "Stopped",
};
export const OUTCOME_LABEL: Readonly<Record<TaskViewOutcome, string>> = { merged: "Merged", answered: "Answered", closed: "Closed" };

/** The status word a reader sees: "Done · Merged" for a task that ended, else the plain word. The same on every surface. */
export function statusWordOf(view: Pick<TaskView, "status" | "outcome"> & Partial<Pick<TaskView, "pullRequestOpen">>): string {
  if (view.status === "working" && view.pullRequestOpen !== undefined) return CHECKING_WORD;
  return view.status === "done" && view.outcome !== undefined ? `${STATUS_LABEL.done} · ${OUTCOME_LABEL[view.outcome]}` : STATUS_LABEL[view.status];
}

/** Owner decision (2026-12-14, issue 9): while a task works with its pull request open (the wait that settles whether this repository has CI, and the checks after it), the status word is "Checking", not "Working". */
export const CHECKING_WORD = "Checking";
/** The step's words once the pull request exists: "Opening a pull request" is only true before it does. A draft is what Rovara opens first. */
export const PULL_REQUEST_OPEN_LABEL: Readonly<Record<NonNullable<TaskView["pullRequestOpen"]>, string>> = { draft: "Draft pull request open", open: "Pull request open" };
/** What the first minutes after the push are for, after the step's words and a middle dot: "Draft pull request open · checking whether this repository has CI to wait for". */
export const CI_SETTLING_WORDS = "checking whether this repository has CI to wait for";
/** The same, once the first minutes are over and the pull request still waits for its checks or review. */
export const PULL_REQUEST_CHECKING_WORDS = "checking whether it is ready to merge";
/** FX3 item 6: the step's words while the pull request is a draft whose wait for CI is still on, but every result of the proof is in (no requirement still reads Checking): "Results are in · checking whether this repository has CI to wait for". */
export const RESULTS_ARE_IN_LABEL = "Results are in";
/** Whether every requirement result of this proof record is in: it lists requirements, none still reads Checking, and it is not an earlier version's record (a fix round is building its replacement). */
export const proofResultsAreIn = (proof: Pick<TaskView["proof"], "requirements" | "earlierVersion">): boolean =>
  proof.earlierVersion !== true && proof.requirements.length > 0 && proof.requirements.every((requirement) => requirement.state !== "checking");
/** The present-tense name of the step a task is at, for the view as given: the stage's own word (`STAGE_ACTION_LABEL`), except at the pull request step once the pull request exists, and, for a draft whose proof is final, "Results are in". */
export function stageActionOf(view: Pick<TaskView, "stage"> & Partial<Pick<TaskView, "pullRequestOpen">> & { proof?: Pick<TaskView["proof"], "requirements" | "earlierVersion"> | undefined }): string {
  if (view.stage !== "pull_request" || view.pullRequestOpen === undefined) return STAGE_ACTION_LABEL[view.stage];
  return view.pullRequestOpen === "draft" && view.proof !== undefined && proofResultsAreIn(view.proof) ? RESULTS_ARE_IN_LABEL : PULL_REQUEST_OPEN_LABEL[view.pullRequestOpen];
}

/** The four steps a task moves through before it is done, in order, and the one name of each. */
export const STAGE_ORDER = ["plan", "build", "proof", "pull_request"] as const satisfies readonly TaskViewStage[];
export const STAGE_LABEL: Readonly<Record<TaskViewStage, string>> = { plan: "Plan", build: "Build", proof: "Proof", pull_request: "Pull request", done: "Done" };
/** What Linear's `action` activity calls the step (present tense, for the session's feed). */
export const STAGE_ACTION_LABEL: Readonly<Record<TaskViewStage, string>> = { plan: "Planning", build: "Building", proof: "Checking", pull_request: "Opening a pull request", done: "Finishing" };

/** The step a workflow stage belongs to, in the view's five words (the one mapping: the task view, a retry's activity line and every surface read it). */
export function stageOfWorkflowStage(stage: string | undefined, over = false): TaskViewStage {
  if (over || stage === "MERGED" || stage === "CLOSED") return "done";
  if (stage === undefined || stage === "UNDERSTAND" || stage === "PLAN" || stage === "PLAN_CRITIQUE" || stage === "PLAN_REVIEW") return "plan";
  if (stage === "IMPLEMENT") return "build";
  if (stage === "VERIFY" || stage === "REVIEW") return "proof";
  return stage === "PULL_REQUEST" || stage === "WAIT_FOR_MERGE" ? "pull_request" : "build";
}
/** The name of the step a workflow stage belongs to ("Plan", "Build", "Proof", "Pull request"). */
export const stepNameOfStage = (stage: string): string => STAGE_LABEL[stageOfWorkflowStage(stage)];
