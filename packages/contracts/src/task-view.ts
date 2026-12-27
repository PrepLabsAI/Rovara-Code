// ONE-PLAN 1210 (PLAN.md sections 5.2 and 5.3, Appendix A.1): the task view. Code computes it once per task and reader (`projectTaskView`, in the broker); web, Slack, Linear, the pull
// request and the lists render it. No surface works out its own status, "needs you" or action (P1). It is a display contract, read TOLERANTLY (P4): unknown fields are ignored, a
// malformed optional member is left out, over-long text is shortened, and the action never dies with its decoration (P2). Pure zod, browser-safe.
import { z } from "zod";
import { openEnum, type UNKNOWN } from "./forward-reader.js";
import { EMPTY_PROOF, ProofSummarySchema, SummaryLineSchema, PROOF_SHOWN_STATES, type ProofShownState, type ProofSummary, type ProofSummaryLine } from "./proof-record.js";
import { InputFieldSchema, type InputField } from "./task-actions.js";
import { PlanCardApprovalFieldSchema, PlanCardViewSchema, type PlanCardApprovalField, type PlanCardView } from "./plan-one-screen.js";
import { PersonRefSchema, TaskViewActionIdSchema, TaskViewActionSchema, type PersonRef, type TaskViewAction } from "./task-view-action.js";
import { maybe, listOf, shortText } from "./tolerant-read.js";
import { ConnectorIdSchema } from "./source-connector.js";
import { TaskWaitSchema, TypedStopSchema, type TaskWait, type TypedStop } from "./typed-stop.js";
import { MergeAskSchema, type MergeAsk } from "./merge-ask.js";
import { OVERRIDE_KINDS } from "./override.js";
import { TASK_VIEW_HEADLINE_MAX } from "./task-words.js";

export const TASK_VIEW_STAGES = ["plan", "build", "proof", "pull_request", "done"] as const;
export type TaskViewStage = (typeof TASK_VIEW_STAGES)[number];
/** The six status words. Stopped is an unplanned failure; a planned gate is Needs you (this reader can act) or Waiting on someone (they cannot). */
export const TASK_VIEW_STATUSES = ["queued", "working", "needs_you", "waiting", "done", "stopped"] as const;
export type TaskViewStatus = (typeof TASK_VIEW_STATUSES)[number];
export const TASK_VIEW_OUTCOMES = ["merged", "answered", "closed"] as const;
export type TaskViewOutcome = (typeof TASK_VIEW_OUTCOMES)[number];
/** The kinds a task says it came from. A connector of the source registry (`core/sources/registry.ts`) adds its own id here when it ships (Jira did); a reader that does not know a kind reads it tolerantly (`openEnum`). */
export const TASK_SOURCE_KINDS = ["web", "slack", "linear", "jira", "github", "api"] as const;
export type TaskSourceKind = (typeof TASK_SOURCE_KINDS)[number];
/** The view's `source` for a task, minus who asked: the closed `kind`, and the source connector (`source-connector.ts`) and its one display name when the registry names it. */
export interface TaskSourceRef { kind: TaskSourceKind; connector?: string | undefined; label?: string | undefined }
export const TASK_MOVE_WHO = ["you", "person", "role", "rovara", "nobody"] as const;
export type TaskMoveWho = (typeof TASK_MOVE_WHO)[number];
export const TASK_PR_STATES = ["draft", "open", "merged", "closed"] as const;
export const PULL_REQUEST_OPEN_KINDS = ["draft", "open"] as const;
export const TASK_PR_CHECKS = ["pass", "fail", "pending", "none"] as const;

// 200 (12-13 beta: the task page's own title was cut with "…" at 80 while the page is wide enough to show the whole line; a surface that needs fewer characters cuts for itself).
export const TASK_VIEW_TITLE_MAX = 200;
export { TASK_VIEW_HEADLINE_MAX };
/** At most this many secondary actions (e.g. Request changes, Design first, Reject, and the Close every open task carries). Four (JOURNEY-CODE), so Close joins a plan card that offers Design first and Reject without taking either's place. */
export const TASK_VIEW_SECONDARY_MAX = 4;

export type TaskViewPullRequest = { repo: string; url: string; number: number; state: (typeof TASK_PR_STATES)[number]; checks: (typeof TASK_PR_CHECKS)[number] };
/** What a task spent through ONE AI source, in dollars: the source's id (`rovara`, `anthropic_key`, `bedrock_byo`, ...) and the amount. A source that was not used has no row. */
export type TaskViewSpendSource = { source: string; usd: number };
export type TaskViewCost = {
  spentUsd: number; limitUsd: number;
  /** What the run is expected to cost, kept with the plan; absent when no estimate was kept. */
  estimate?: { lowUsd: number; highUsd: number } | undefined;
  /** The spend split by the AI source that served it (Rovara's, the company's own key, ...), biggest first; absent when the ledger does not say, never a guess. The parts add up to `spentUsd` or fewer (a part with no price is left out). */
  bySource?: TaskViewSpendSource[] | undefined;
};

/** Who decided a gate, for "Approved by <name>": the person and when. */
export type TaskViewApproval = { by: PersonRef; at?: string | undefined };
/** Where a queued task stands: its place in line (1 is next) and the sentence the page shows. */
export type TaskViewQueue = { place: number; words?: string | undefined };

/**
 * What a "needs you" item on Home carries beside the task's own row: WHY it needs this reader (one fixed sentence) and the main move. `actionId` is set only when the move is low risk and this reader may press it from Home (a low-risk plan approve
 * or a low-risk merge): Home then sends that id through the one task action door. Otherwise `href` opens the task, where the full card or proof is. Exactly one of the two is present.
 */
export type TaskViewNeeds = {
  reason: string; actionId?: string | undefined; actionLabel?: string | undefined; href?: string | undefined;
  /** A question row only, and only when the gate asks exactly one question that has fixed choices (two to four): the choices to answer with, and the question they answer (`questionId`). Absent for a free-text question or for several questions. */
  options?: Array<{ id: string; label: string }> | undefined;
  questionId?: string | undefined;
};

/**
 * A plan that waits on a company admin because it is over the spending limit for one task (ADMIN_WAIT_WORDS): for the asker, a co-owner and every reader who is not an admin. `admins` are display names only, at most `ADMIN_NAMES_MAX`, and
 * `moreAdmins` counts the rest ("and N more"); `taskLink` is the task's own page for "Copy task link"; `lastRemindedAt` is when the admins were last reminded (the action "task.remind-admins" is in the reader's offers while they may remind them).
 */
export type TaskAdminWait = { words: string; admins: string[]; moreAdmins?: number | undefined; adminsLine?: string | undefined; taskLink?: string | undefined; lastRemindedAt?: string | undefined };

/** One override on the record, for the task page's line "Approved anyway by <name>: <reason>" / "Hold released by <name>: <reason>": what was gone past, who, when, and the redacted reason (owner decision 2026-12-11). */
export type TaskViewOverride = { kind: "plan_check" | "login_bypass" | "finding_accept" | "security_finding_accept"; by: string; at: string; reason: string };

/** One step of the task and the model it ran on, as the pull request words it ("Build", "Claude Sonnet 5.5"): from the newest recorded model choice of each job. */
export type TaskViewStep = { job: string; label: string; model: string };

/**
 * Beta 12-13 (E-5): the answer of a question-only task (outcome `answered`), the words Rovara gave and the files they came from. Without it "Answered. No code change was needed." had no answer to show: the text was only in the raw details.
 * Every surface draws THIS (the task page, the Slack reply, the Linear response, a ticket's comment): plain text, never markup. Only with the outcome `answered`.
 */
export type TaskViewAnswer = { text: string; sources: Array<{ repository: string; path: string; line?: number | undefined }> };
/** The most characters of the answer the view carries (the workflow's own limit, `INTENT_ANSWER_TEXT_MAX`) and the most sources. */
export const TASK_VIEW_ANSWER_TEXT_MAX = 4000;
export const TASK_VIEW_ANSWER_SOURCES_MAX = 10;

export type TaskView = {
  id: string;
  /** Rises on every change; the ETag is this number. */
  version: number;
  project: { id: string; name: string };
  /** A kind a newer Code adds reads as "unknown". */
  /** `kind` is one of the five closed words; `connector` and `label` name the source connector (`source-connector.ts`) and its one display name, so a source added later is shown by its own name and never as "api". */
  source: { kind: TaskSourceKind | typeof UNKNOWN; connector?: string | undefined; label?: string | undefined; requestedBy: PersonRef };
  /** The request as given, never rewritten. */
  asked: string;
  /** The short title Rovara wrote, at most `TASK_VIEW_TITLE_MAX` characters. */
  title: string;
  stage: TaskViewStage;
  status: TaskViewStatus;
  /** Only with `done`. */
  outcome?: TaskViewOutcome | undefined;
  /** Beta 12-13 (E-5): only with the outcome `answered`: what Rovara answered, and where from. Cloud draws it on the task page; the chat and ticket notices carry it. */
  answer?: TaskViewAnswer | undefined;
  /** JOURNEY-CODE: only with `done`: the last stage the task really reached (a task closed at its plan reached `plan`; a merged one `pull_request`). A surface ticks only the stages up to it, never all four for a task that built nothing. */
  reached?: TaskViewStage | undefined;
  /** One sentence from the words table, at most 140 characters. */
  headline: string;
  move: { who: TaskMoveWho; person?: PersonRef | undefined; role?: string | undefined };
  /** The ONE primary action for this reader, if any. */
  action?: TaskViewAction | undefined;
  /** At most two. */
  secondary: TaskViewAction[];
  /** Only when `status` is `stopped`. */
  stop?: TypedStop | undefined;
  /** Only while a pull request waits to be merged and this reader decides it: what the one merge-ask table (`merge-ask.ts`) says for how much of it is proven. Lists, Slack and Linear read the ask and whether one press may merge from here. */
  mergeAsk?: MergeAsk | undefined;
  /** A planned gate: only with `needs_you` or `waiting` (and `queued` for capacity). */
  wait?: TaskWait | undefined;
  proof: ProofSummary;
  /** Optional in the read: a malformed cost is left out rather than taking the action with it. */
  cost?: TaskViewCost | undefined;
  /** One per changed repo. */
  prs: TaskViewPullRequest[];
  /** The capability sentence for the units this task affects ("Proof here: tests and pictures. Not CI."). */
  proofHere: string;
  updatedAt: string;
  /** Whether THIS reader may send Rovara a message about the task now (the page offers the box only when true). Absent: this Code does not say. */
  canMessage?: boolean | undefined;
  /** False while no step has started yet (a task accepted, a first step due, or waiting for a machine): the page shows "machine starting" rather than progress. Absent: this Code does not say. */
  firstStepStarted?: boolean | undefined;
  /**
   * The plan card (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 Part 3): only while the task waits on the approval of its requirements, design or plan. What was asked, what Rovara will do, each requirement with the sentence that says how it will be proved,
   * what changes and what stays, the risk with its reason, the cost against the limit, the time and what happens next, for this reader. Every surface draws this and keeps no plan wording of its own. Absent in every other state, so an open approval
   * and an "Approved" badge never show together.
   */
  card?: PlanCardView | undefined;
  /** Why there is no plan card while the task waits on the approval of a document: one plain sentence (the plan could not be read, or one of its lines did not fit the card). The page says it and offers the full plan, never a silent fallback. Absent when there is a card, or nothing waits. */
  cardUnavailable?: string | undefined;
  /** "Approved by <name>": who approved the plan, once it is approved. Absent before approval and where the record does not say who. */
  approvedBy?: TaskViewApproval | undefined;
  /** Who may decide the gate the task waits on, as one sentence naming roles ("Dana (who asked), a project maintainer or a company admin"). Present while a decision is open. */
  deciders?: string | undefined;
  /** The place in line while the task is queued; absent otherwise. A queued task counts under Queued, never Running. */
  queue?: TaskViewQueue | undefined;
  /** True while the task is Working but no step has started yet ("Starting"): it counts under Running, and the page says it is starting. Absent: not starting, or this Code does not say. */
  starting?: boolean | undefined;
  /**
   * While the task is Working at its pull request step and the pull request already exists: `draft` during the first minutes after the push, while Rovara looks for CI that has not reported (Rovara opens it as a draft), `open` after. Every surface reads
   * it through `statusWordOf` ("Checking") and `stageActionOf` ("Draft pull request open"), so the words are one table. Absent: no pull request yet, another status, or this Code does not say.
   */
  pullRequestOpen?: (typeof PULL_REQUEST_OPEN_KINDS)[number] | undefined;
  /** What the merge asks of this reader before it goes: the inputs (a tick for requirements that couldn't be checked, a reason for a failed one) and the counts they answer. Present only while Merge is the move. */
  mergeApproval?: TaskViewMergeApproval | undefined;
  /** Why this task needs this reader and the main move, for Home's "needs you" list. Present only on the full view, only while the status is Needs you. */
  needs?: TaskViewNeeds | undefined;
  /** Only while a plan waits at the admin-only spending rule and this reader is not an admin: who the admins are, the task's link and when they were last reminded. Absent in every other state. */
  adminWait?: TaskAdminWait | undefined;
  /** The overrides on this task (a plan approved past its blocking problems, a login-bypass hold released), oldest first, each with who, when and the redacted reason. Absent when none. Served to the same readers as the rest of the view. */
  overrides?: TaskViewOverride[] | undefined;
  /** The model each step ran on (one per job, in the order the page shows them). Absent when the task recorded no model choice. */
  steps?: TaskViewStep[] | undefined;
  /** Whether Ask about this task is on for THIS reader now: the install answers an Ask (an Ask answerer is set up and the route is served) and the reader may ask. False when it does not, so the page never offers a button that cannot answer. Absent: this Code does not say. */
  canAsk?: boolean | undefined;
  /** BETA 12-14 (C-3): only while a grown change's higher-level reviews found problems (the stop that says "The standard reviews found problems to fix"): what they found, so the page lists it. Read-only for every reader: the reviews of a grown change have no accept move, a new version is reviewed afresh. Absent at every other stop. */
  growthFindings?: TaskViewGrowthFindings | undefined;
};

/** The findings that must be fixed from the reviews of a grown change: how many the reviews counted, and the words of each that were kept (a version reviewed before the words were kept has a count and no items). */
export const GROWTH_FINDINGS_ITEMS_MAX = 10;
export const GROWTH_FINDING_TEXT_MAX = 300;
export type TaskViewGrowthFindings = { level: string; mustFix: number; items: Array<{ review: "code" | "security"; text: string }> };

/** The merge inputs of a task now: the same list the action door and Slack offer (`mergeProofInputsOf`), with the counts they answer. */
/** One requirement the merge card lists as not proven: its id, its words, its state (never `proven`) and the record's reason. */
export type TaskViewMergeUnproven = { id: string; text: string; state: ProofShownState; reason?: string | undefined; /** The AI reviewer's own words behind a failed test review (one line, redacted): drawn behind a fold, never as the reason. */ reviewerWords?: string | undefined; /** CW 1220: `true` when the row is still being checked (its state stays `could_not_check` for a reader that knows four states, and Merge counts it so). A reader that knows the flag draws "Checking", never "Couldn't check". Absent: the row is final. */ checking?: true | undefined };
/** The most not-proven requirements the merge move carries; the rest are counted in the summary's counts. */
export const MERGE_UNPROVEN_LISTED_MAX = 20;
export type TaskViewMergeApproval = {
  couldNotCheck: number; /** How many requirements read "Not proven" (absent: none): the same tick as `couldNotCheck` covers them. */ notProvenCount?: number | undefined; failed: number; fields: PlanCardApprovalField[]; /** JOURNEY-CODE: the same inputs in the registry's one form dialect (`InputField`); `fields` stays for older readers. */ form?: InputField[] | undefined; /** "Ask Rovara to fix" is offered beside Merge while a requirement failed. */ askToFix?: TaskViewAction | undefined;
  /**
   * Beta 1211: the proof summary ON the merge move, so the merge card draws it beside "Ready to merge" (the four counts, what changed, and why it is or is not safe: `proofSummaryLineOf`), never "Everything required is in" alone beside
   * requirements that are not proven. From the same record the Check tab reads. It informs and gates nothing: only "Couldn't check", "Not proven" (one tick for both) and "Failed" ask for input (`fields`).
   */
  summary?: ProofSummaryLine | undefined;
  /** The requirements that are not proven (Not proven, Couldn't check, Failed), each with the record's reason, at most `MERGE_UNPROVEN_LISTED_MAX`. Absent when every requirement is proven. */
  notProven?: TaskViewMergeUnproven[] | undefined;
  /** K4: review findings the owner accepted for THIS code, so the person merging sees them even if they did not accept them: how many (and how many of those are security findings) and who accepted them (at most three names). Absent when none. */
  acceptedFindings?: TaskViewAcceptedFindings | undefined;
  /** OP-TICK 1225: what the `accept_unchecked` tick is FOR (`tickBasisOf`: the parts of its count, as a short fixed string). A client that sends it back as `acceptedBasis` beside the count is judged against what it was shown; absent where nothing is ticked. */
  tickBasis?: string | undefined;
};
export type TaskViewAcceptedFindings = { count: number; security: number; by: string[] };

const AnswerSchema: z.ZodType<TaskViewAnswer, unknown> = z.looseObject({
  text: shortText(TASK_VIEW_ANSWER_TEXT_MAX),
  sources: listOf(z.looseObject({ repository: shortText(200), path: shortText(500), line: maybe(z.number().int().positive().max(10_000_000)) }), TASK_VIEW_ANSWER_SOURCES_MAX),
});

const usd = z.number().finite().nonnegative();
const PullRequestSchema: z.ZodType<TaskViewPullRequest, unknown> = z.looseObject({
  repo: z.string().min(1).max(256), url: z.string().max(2048), number: z.number().int().positive(), state: z.enum(TASK_PR_STATES), checks: z.enum(TASK_PR_CHECKS).catch("none"),
});
const CostSchema: z.ZodType<TaskViewCost, unknown> = z.looseObject({
  spentUsd: usd, limitUsd: usd, estimate: maybe(z.looseObject({ lowUsd: usd, highUsd: usd })),
  bySource: listOf(z.looseObject({ source: shortText(64), usd }), 12),
});
const ApprovalSchema: z.ZodType<TaskViewApproval, unknown> = z.looseObject({ by: PersonRefSchema, at: maybe(z.string().max(64)) });
const QueueSchema: z.ZodType<TaskViewQueue, unknown> = z.looseObject({ place: z.number().int().positive(), words: maybe(shortText(300)) });
export const TaskViewNeedsSchema: z.ZodType<TaskViewNeeds, unknown> = z.looseObject({
  reason: shortText(200), actionId: maybe(TaskViewActionIdSchema), actionLabel: maybe(shortText(60)), href: maybe(z.string().max(2048)),
  options: listOf(z.looseObject({ id: z.string().min(1).max(128), label: shortText(80) }), 4).transform((choices) => (choices.length === 0 ? undefined : choices)), questionId: maybe(z.string().min(1).max(128)),
});
const MergeUnprovenSchema: z.ZodType<TaskViewMergeUnproven, unknown> = z.looseObject({ id: z.string().min(1).max(128), text: shortText(500), state: z.enum(PROOF_SHOWN_STATES), reason: maybe(shortText(300)), reviewerWords: maybe(shortText(200)), checking: maybe(z.literal(true)) });
export const TaskViewMergeApprovalSchema: z.ZodType<TaskViewMergeApproval, unknown> = z.looseObject({
  couldNotCheck: z.number().int().nonnegative(), notProvenCount: maybe(z.number().int().nonnegative()), failed: z.number().int().nonnegative(), fields: listOf(PlanCardApprovalFieldSchema, 5), form: listOf(InputFieldSchema, 5).transform((rows) => (rows.length === 0 ? undefined : rows)), askToFix: maybe(TaskViewActionSchema),
  summary: maybe(SummaryLineSchema), notProven: listOf(MergeUnprovenSchema, MERGE_UNPROVEN_LISTED_MAX).transform((rows) => (rows.length === 0 ? undefined : rows)),
  acceptedFindings: maybe(z.looseObject({ count: z.number().int().min(1).max(1000), security: z.number().int().min(0).max(1000), by: listOf(shortText(80), 3) })),
  tickBasis: maybe(z.string().min(1).max(64)),
});

/**
 * The tolerant reader of a task view. Required and validated: the id, version, project, source, the request, title, stage, the status word, headline, whose move and the time.
 * Everything else (the action, the stop, the wait, cost, pull requests, secondary actions) is left out or dropped item by item when malformed; a proof that does not read is
 * `EMPTY_PROOF` (nothing proven, never a false "proven").
 */
export const TaskAdminWaitSchema: z.ZodType<TaskAdminWait, unknown> = z.looseObject({
  words: shortText(200), admins: listOf(shortText(80), 5), moreAdmins: maybe(z.number().int().min(0).max(100_000)), adminsLine: maybe(shortText(300)), taskLink: maybe(z.string().max(2048)), lastRemindedAt: maybe(z.string().min(1).max(64)),
});

const OverrideSchema: z.ZodType<TaskViewOverride, unknown> = z.looseObject({ kind: z.enum(OVERRIDE_KINDS), by: shortText(80), at: z.string().min(1).max(64), reason: shortText(600) });

const GrowthFindingsSchema: z.ZodType<TaskViewGrowthFindings, unknown> = z.looseObject({
  level: shortText(16), mustFix: z.number().int().min(0).max(10_000),
  items: listOf(z.looseObject({ review: z.enum(["code", "security"]), text: shortText(GROWTH_FINDING_TEXT_MAX) }), GROWTH_FINDINGS_ITEMS_MAX),
});

const StepSchema: z.ZodType<TaskViewStep, unknown> = z.looseObject({ job: shortText(32), label: shortText(40), model: shortText(80) });

export const TaskViewSchema: z.ZodType<TaskView, unknown> = z.looseObject({
  id: z.string().min(1).max(256),
  version: z.number().int().nonnegative(),
  project: z.looseObject({ id: z.string().min(1).max(256), name: shortText(120) }),
  source: z.looseObject({ kind: openEnum(TASK_SOURCE_KINDS), connector: maybe(ConnectorIdSchema), label: maybe(shortText(40)), requestedBy: PersonRefSchema }),
  asked: z.string().max(100_000),
  title: shortText(TASK_VIEW_TITLE_MAX),
  stage: z.enum(TASK_VIEW_STAGES),
  status: z.enum(TASK_VIEW_STATUSES),
  outcome: maybe(z.enum(TASK_VIEW_OUTCOMES)),
  reached: maybe(z.enum(TASK_VIEW_STAGES)),
  answer: maybe(AnswerSchema),
  headline: shortText(TASK_VIEW_HEADLINE_MAX),
  move: z.looseObject({ who: z.enum(TASK_MOVE_WHO), person: maybe(PersonRefSchema), role: maybe(shortText(80)) }),
  action: maybe(TaskViewActionSchema),
  secondary: listOf(TaskViewActionSchema, TASK_VIEW_SECONDARY_MAX),
  stop: maybe(TypedStopSchema),
  mergeAsk: maybe(MergeAskSchema),
  wait: maybe(TaskWaitSchema),
  proof: ProofSummarySchema.catch(EMPTY_PROOF),
  cost: maybe(CostSchema),
  prs: listOf(PullRequestSchema, 20),
  proofHere: shortText(200).catch(""),
  updatedAt: z.string().min(1).max(64),
  canMessage: maybe(z.boolean()),
  firstStepStarted: maybe(z.boolean()),
  card: maybe(PlanCardViewSchema),
  cardUnavailable: maybe(shortText(300)),
  approvedBy: maybe(ApprovalSchema),
  deciders: maybe(shortText(300)),
  queue: maybe(QueueSchema),
  starting: maybe(z.boolean()),
  pullRequestOpen: maybe(z.enum(PULL_REQUEST_OPEN_KINDS)),
  mergeApproval: maybe(TaskViewMergeApprovalSchema),
  needs: maybe(TaskViewNeedsSchema),
  adminWait: maybe(TaskAdminWaitSchema),
  overrides: maybe(listOf(OverrideSchema, 20)),
  steps: maybe(listOf(StepSchema, 8)),
  canAsk: maybe(z.boolean()),
  growthFindings: maybe(GrowthFindingsSchema),
});

/** Reads a task view; `undefined` when its required core does not read. */
export function parseTaskView(input: unknown): TaskView | undefined {
  const parsed = TaskViewSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

/** The facts the status word is chosen from, for ONE reader. */
export type TaskStatusFacts = {
  /** The task ended: merged, answered, or closed by a person. */
  ended: boolean;
  /** An unplanned failure is open (a typed stop). */
  openStop: boolean;
  /** A planned gate is open; `readerCanAct` says whether THIS reader can act on it. */
  openGate?: { readerCanAct: boolean } | undefined;
  /** Work has started (not just accepted). */
  started: boolean;
};

/**
 * The status word, by the precedence of section 5.3 (first match wins): Done if the task ended; Stopped if an unplanned failure is open; Needs you if this reader can act on an open
 * gate; Waiting on someone if an open gate belongs to someone else; Queued if not started; otherwise Working.
 */
export function taskStatusFor(facts: TaskStatusFacts): TaskViewStatus {
  if (facts.ended) return "done";
  if (facts.openStop) return "stopped";
  if (facts.openGate !== undefined) return facts.openGate.readerCanAct ? "needs_you" : "waiting";
  return facts.started ? "working" : "queued";
}
