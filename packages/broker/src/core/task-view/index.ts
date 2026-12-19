// F2-A: the standing of a task (A2). `stateOf` is the person-free rule, `taskStandingFor` adds the reader; the words are `@agentx/contracts` `task-words.ts`.
export { mergeStandingStatus, statusOfTask, BUDGET_PAUSE_NEXT, BUDGET_PAUSE_REASON, type MergeStandingWords, type StatusFacts, type StatusInput } from "./status.js";
export { blockedOnSpend, stateOf, type StandingFacts, type StandingWorkflow, type StripStep, type SystemWait, type TaskState } from "./state.js";
export { ciSettlingOf, failedChecksOf, growthOwedFor, mergeHostHoldOf, mergeNoCiOf, mergeStandingOf, needsPersonOf, noCiOf, pullRequestMergeableOf, reviewBlockOf, reviewRoundOf, standingFactsOf, trackedOnce, type ExtraFacts } from "./facts.js";
export { taskStandingFor, type StandingOptions, type TaskStanding } from "./standing.js";
// ONE-PLAN 1210 (M3): the task view. `projectTaskViewCore` is the reader-specific core `taskStandingFor` returns as `view`; `assembleTaskView` adds what the record holds (the request, pull requests, proof, cost).
export { clip, prChecksOf, projectTaskViewCore, stageOf, viewNeedsOffers, type ViewInput } from "./view.js";
export { proofSummaryOf, sourceKindOf, taskRowViewOf, assembleTaskView, taskViewEtag, type TaskViewExtras } from "./view-record.js";

// FABLE-ZERO-SETUP-AND-PLAN-UI-1210 (Part 3): the plan card of the task view, for the document a task waits on.
export { CARD_UNAVAILABLE, planCardOf, planCardResultOf, planCardViewOf, planCardViewResultOf, type PlanCardLog, type PlanCardMoney, type PlanCardRead, type PlanCardResult, type PlanCardUnavailable } from "./plan-card.js";
