import { TaskMoneyV1Schema } from "./task-money-schema.js";
import { sharedNoticeKey, type SlackThread, slackThreadSubject } from "./slack.js";
import { z } from "zod";
import type { DeveloperTaskShareSchema, ChannelTurnSchema, DeveloperTaskStatusSchema, DeveloperTaskFailureCategorySchema, DeveloperTaskFailureStageSchema, DeveloperTaskFailureSchema, DeveloperTaskRunViewSchema} from "./developer-tasks.js";
import { DeveloperTaskEventSchema, DeveloperTaskViewSchema, DeveloperTaskClientViewSchema, PullRequestSummarySchema } from "./developer-tasks.js";
import { DeveloperShareModeSchema } from "./project.js";
import { Buffer } from "node:buffer";
import { AgentIdSchema } from "./agent.js";
import { WorkflowPathSchema, WorkflowSnapshotShapeSchema } from "./task-workflow.js";
import { QUEUE_REASONS } from "./task-words.js";
import { INTENT_QUESTIONS_MAX, UNDERSTAND_ROUNDS_MAX, type WorkflowIntent } from "./rovara-code.js";
import { RunInputSchema } from "./agent-run.js";
import { OperationStatusSchema } from "./operation.js";
import { cleanDisplayName } from "./display-name.js";
import { CUSTOMER_SOURCE_HELD_WORDS, CUSTOMER_SOURCE_STOP_WORDS } from "./customer-source-stop.js";
import { TaskRowStandingSchema } from "@preplabsai/rovara-code-api";
import { TaskStatusSchema } from "./task-status.js";
import { TaskRowViewSchema } from "./task-view-core.js";

export const DEVELOPER_TASK_OWNER_ISSUER = "agentx-developer-task";

export const DEVELOPER_INSTRUCTIONS_MAX_BYTES = 65_536;

export const DEVELOPER_TASK_TITLE_MAX = 120;

export const DEVELOPER_CLIENT_NAME_MAX = 40;

export const DEVELOPER_EVENTS_DEFAULT = 10;

export const DEVELOPER_TASK_LIST_MAX = 50;

export const DEVELOPER_TASK_LIST_DEFAULT = 20;

export const DEVELOPER_WAIT_MAX_SECONDS = 600;

export const UNKNOWN_CLIENT_NAME = "an AI tool";
/** UX5b: the client of every task a script token starts. Fixed text: the token's own name never reaches a PR footer, a Slack message or a turn record (the audit names the token). */
export const SCRIPT_TOKEN_CLIENT_NAME = "Script token";

/** Spec 025 phase 25c: sharing a task to its Slack channel (FR-031 to FR-035, FR-054). */
export const DEVELOPER_SHARE_SUMMARY_MAX = 1_500;

export const SHARED_THREAD_NOTICE_INTERVAL_SECONDS = 3_600;

export const CHANNEL_TURN_WAIT_MS = 30 * 60_000;

export const SHARE_DELIVERY_WINDOW_MS = 60 * 60_000;

/** FR-031: the reasons a result gives when the project's policy changed what was asked. */
export const SHARED_BY_POLICY = "required by project";

export const VIEW_ONLY_BY_POLICY = "continue not allowed by project";

/**
 * Q10 and its fail-closed rule: the two share refusals whose next step is their own, not their
 * code's generic one (final review M6). The broker sends the message; the MCP server matches it.
 */
export const PRIVATE_CHANNEL_NOT_A_MEMBER = "you are not a member of that private channel; join it first, or share to one of the project's public channels";

export const PRIVATE_CHANNEL_NOT_A_MEMBER_STEP = "join that private channel in Slack, or send channel with one of the project's public channels";

export const CHANNEL_PRIVACY_NOT_SET_UP = "Rovara cannot tell whether that channel is private; ask your Rovara admin to finish the Slack setup, or share to a channel you are a member of";

export const CHANNEL_PRIVACY_NOT_SET_UP_STEP = "ask your Rovara admin to finish the Slack setup, or send channel with a channel you are a member of";

/** FR-035 and US3 scenario 4: the fixed notices in a shared thread (Q1, Q3). */
export const VIEW_ONLY_NOTICE =
  "You have view-only access to this task from this thread: it follows a task that a developer is driving from their AI tool, so I don't act on messages here. To ask Rovara for something, post a new message in the channel; it starts its own thread workspace.";

export const CLOSED_SHARED_NOTICE =
  "The task this thread followed is closed, so I don't act on messages here. To ask Rovara for something, post a new message in the channel; it starts its own thread workspace.";

/** Which fixed notice a claim is for: the view-only one, or a closed task's (Q3). */
export type SharedNoticeKind = "view" | "closed";

/**
 * C10, F13: the conditional Update that claims a shared thread's hourly notice. The Slack ingress
 * and the Slack service both send it, so "one notice an hour" is the same claim in both. It succeeds
 * for at most one caller per thread per interval and notice kind; a later caller gets
 * ConditionalCheckFailedException. Each kind has its own time on the one item (the live check found
 * a closed notice swallowed by a view-only one sent 18 minutes before), so a thread whose task
 * closes still hears so once. A marker from before the kinds holds `noticedAt` only, which is the
 * view-only time. A closed claim, however old, refuses every later view-only claim (closed wins).
 * The marker expires after two intervals.
 */
export function sharedNoticeClaim(subject: string, nowSeconds: number, kind: SharedNoticeKind): {
  Key: { pk: string; sk: "SHARED_NOTICE" };
  UpdateExpression: string;
  ConditionExpression: string;
  ExpressionAttributeValues: { ":now": number; ":expires": number; ":cutoff": number };
} {
  const at = kind === "closed" ? "closedNoticedAt" : "noticedAt";
  return {
    Key: sharedNoticeKey(subject),
    UpdateExpression: `SET ${at} = :now, expiresAt = :expires`,
    // Closed wins: once a closed notice was claimed, the view-only notice is never claimed again.
    ConditionExpression: kind === "closed"
      ? "attribute_not_exists(closedNoticedAt) OR closedNoticedAt <= :cutoff"
      : "attribute_not_exists(closedNoticedAt) AND (attribute_not_exists(noticedAt) OR noticedAt <= :cutoff)",
    ExpressionAttributeValues: {
      ":now": nowSeconds,
      ":expires": nowSeconds + 2 * SHARED_THREAD_NOTICE_INTERVAL_SECONDS,
      ":cutoff": nowSeconds - SHARED_THREAD_NOTICE_INTERVAL_SECONDS,
    },
  };
}

export type DeveloperTaskShare = z.infer<typeof DeveloperTaskShareSchema>;

export type ChannelTurn = z.infer<typeof ChannelTurnSchema>;

export const ShareDeveloperTaskRequestSchema = z
  .object({ requestId: z.string().uuid(), shareMode: DeveloperShareModeSchema.optional(), channel: z.string().min(1).max(80).optional() })
  .strict();

export type ShareDeveloperTaskRequest = z.infer<typeof ShareDeveloperTaskRequestSchema>;

/** C25: an AgentX admin switches a shared task's mode; no channel, no first share. */
export const AdminShareModeRequestSchema = z.object({ requestId: z.string().uuid(), shareMode: DeveloperShareModeSchema }).strict();

export type AdminShareModeRequest = z.infer<typeof AdminShareModeRequestSchema>;

/** C2: the shared thread record, read by the Slack ingress and the broker's service identity. */
export function sharedTaskKey(thread: SlackThread): { pk: string; sk: "META" } {
  return { pk: `SHARED_TASK#${slackThreadSubject(thread)}`, sk: "META" };
}

export const SharedTaskRecordSchema = z.object({
  taskId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  ownerKey: z.string().regex(/^[a-f0-9]{64}$/),
  developerId: z.string().regex(/^[a-f0-9]{64}$/),
  developerName: z.string().min(1).max(200),
  project: z.string().min(1).max(63),
  mode: DeveloperShareModeSchema,
  sharedAt: z.string().datetime(),
  closedAt: z.string().datetime().optional(),
  /** Set only for a task started in Slack: its thread is where its owner drives it, not a view-only share. */
  workflowThread: z.literal(true).optional(),
});

export type SharedTaskRecord = z.infer<typeof SharedTaskRecordSchema>;

export type DeveloperTaskStatus = z.infer<typeof DeveloperTaskStatusSchema>;

export const ENDED_TASK_STATUSES: ReadonlySet<DeveloperTaskStatus> = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED", "CLOSED"]);

export type DeveloperTaskFailureCategory = z.infer<typeof DeveloperTaskFailureCategorySchema>;

/**
 * Task 16: what a task says when its AI budget ran out and the limit is not named (an agent's, a chain's or a testing allowance, or a refusal that does not say which); the broker reads the category from it.
 * A refusal that names its limit ends with that limit's own words (`budgetExhaustedWords`); which limit stopped a run travels as a typed `stop` (budget-stop.ts), never read back out of these words.
 */
export const BUDGET_EXHAUSTED_FAILURE_MESSAGE = "Stopped: the AI budget for this task ran out. Raise the budget and choose Continue to resume.";

/**
 * Lead 4 TA12: which limit a stopped run reached. The first four are the gateway's refusals (Key= task, Project= project month, Team= company month, User= the person's month); `company_day` is the install's
 * own day limit. W-STOP adds `upkeep` (nightly upkeep's own monthly limit, the gateway's `Upkeep=` refusal) and `project_task` (the project's per-task limit, which lowers the task cap: the broker's own stop, worded the same
 * when a start is refused and when a run is stopped). Fixed words only, so a customer can tell which limit and what to do, never a figure of ours.
 */
export const BUDGET_LIMIT_KINDS = ["task", "project", "org", "member", "company_day", "upkeep", "project_task", "planning", "keep_going", "rovara_allowance", "customer_source", "customer_source_held"] as const;
export type BudgetLimitKind = typeof BUDGET_LIMIT_KINDS[number];
/** AI-ALLOWANCE 1214: what a task paused at the company's used-up Rovara AI allowance says on the task page, Today, Slack and Linear. */
export const ROVARA_AI_ALLOWANCE_STOP_WORDS = "Stopped: your company has used its Rovara AI allowance. The work so far is kept. Connect your own AI key in Admin, Models and spending, then choose Continue to resume.";
/** The project's per-task limit, in one sentence for the start's refusal and the run's stop alike (the words the start's refusal has always had). */
export const PROJECT_TASK_CAP_WORDS = "This task has reached its project's per-task spending limit. A project admin, or a company owner or admin, can raise it in the project's settings.";
const BUDGET_LIMIT_WORDS: Readonly<Record<BudgetLimitKind, string>> = {
  // The task's own limit (the gateway's task row: the task's limit, bounded by the company's per-task hard cap and the install's safety net). The worker says these words when that row refuses; where a card can still raise the
  // limit, the broker blocks the step with the "Keep going?" stop instead, so these words stand only where nothing can raise it (no Spending limits, no Continue).
  task: "Stopped: this task reached its own spending limit. Close it, or start a new task.",
  project: "Stopped: this project reached its monthly AI spending limit. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  org: "Stopped: your company reached its monthly AI spending limit. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  member: "Stopped: your monthly AI spending limit was reached. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  company_day: "Stopped: your company reached today's AI spending limit. It starts again tomorrow (UTC); until then, ask whoever runs the install to raise it. Then choose Continue to resume.",
  upkeep: "Stopped: this project's nightly upkeep reached its monthly spending limit. It starts again next month, or a company owner or admin can raise it on Spending limits.",
  project_task: PROJECT_TASK_CAP_WORDS,
  // The task reached its limit (the task ceiling, or what an answer to "Keep going?" added to it): the stop names the decision, which is where more is allowed. No figure here: a member reads these words too.
  keep_going: "Stopped: this task reached its spending limit. Open the decision \"Keep going?\" to add more, or close the task.",
  // Kept so a task stopped before the one ceiling replaced the planning allowance still reads: the same decision answers it.
  planning: "Stopped: planning needs more than expected. Open the decision \"Keep going?\" to allow more, or close the task.",
  // AI-ALLOWANCE 1214: the company's one-time Rovara AI allowance is used up (the gateway's `allowance` row). A pause, not a failure: the work is kept, and once the company's own AI key is connected the task continues on it.
  rovara_allowance: ROVARA_AI_ALLOWANCE_STOP_WORDS,
  // GATEWAY-LIMIT-1215: the gateway paused the project's use of the company's own AI account. Not a limit anyone raises.
  customer_source: CUSTOMER_SOURCE_STOP_WORDS,
  // The same pause when it does not end by itself (OpenRouter, an unexpected write): until Rovara's team clears it.
  customer_source_held: CUSTOMER_SOURCE_HELD_WORDS,
};
const isBudgetLimitKind = (value: unknown): value is BudgetLimitKind => typeof value === "string" && (BUDGET_LIMIT_KINDS as readonly string[]).includes(value);
/** The words a run stopped at `limit` ends with; any other scope (an agent's, a chain's, a testing allowance) or none: the generic words. */
export const budgetExhaustedWords = (limit: string | undefined): string => (isBudgetLimitKind(limit) ? BUDGET_LIMIT_WORDS[limit] : BUDGET_EXHAUSTED_FAILURE_MESSAGE);

export type DeveloperTaskFailureStage = z.infer<typeof DeveloperTaskFailureStageSchema>;

export type DeveloperTaskFailure = z.infer<typeof DeveloperTaskFailureSchema>;

export const DeveloperInstructionsSchema = z
  .string()
  .min(1, "instructions are empty")
  .refine((value) => Buffer.byteLength(value, "utf8") <= DEVELOPER_INSTRUCTIONS_MAX_BYTES, `instructions exceed ${DEVELOPER_INSTRUCTIONS_MAX_BYTES} UTF-8 bytes`);

const RequestIdSchema = z.string().uuid();

const hasControlCharacter = (value: string) => [...value].some((character) => {
  const code = character.codePointAt(0) ?? 0;
  return code < 32 || code === 127;
});

/** Plan 3, Task 15: the agent a start names, at a published version or as the owner's draft (a test run). Absent means Rovara Code at the org's pin. */
export const StartAgentSelectionSchema = z.object({
  agentId: AgentIdSchema,
  version: z.union([z.number().int().min(1), z.literal("draft")]).optional(),
}).strict();

export type StartAgentSelection = z.infer<typeof StartAgentSelectionSchema>;

/** The refusal for a workflow request with no Quick or Full path where Understand does not choose it (a Rovara Code version 1 task). */
export const WORKFLOW_PATH_REQUIRED = "workflowPath: workflow requests require an explicit Quick or Full path";

export const StartDeveloperTaskRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    project: z.string().min(1).max(200),
    instructions: DeveloperInstructionsSchema,
    title: z.string().max(DEVELOPER_TASK_TITLE_MAX).optional(),
    client: z.string().max(200).optional(),
    // FR-031: sharing. share_to_channel, or a project whose share is required, shares the task.
    shareToChannel: z.boolean().optional(),
    shareMode: DeveloperShareModeSchema.optional(),
    channel: z.string().min(1).max(80).optional(),
    /** Opts this task into the native human-gated task-to-PR workflow. */
    workflow: z.literal(true).optional(),
    /** Selects the required approval sequence for a native workflow. */
    workflowPath: WorkflowPathSchema.optional(),
    /** Plan 3, Task 15: the agent that does the work; without it, Rovara Code. */
    agent: StartAgentSelectionSchema.optional(),
    /** Plan 3, Task 15: what the agent is asked, with context shown to it as information only. `instructions` must equal `input.text`. */
    input: RunInputSchema.optional(),
  })
  .strict().superRefine((request, context) => {
    if (request.input !== undefined && request.instructions !== request.input.text) context.addIssue({ code: "custom", path: ["instructions"], message: "instructions must equal input.text" });
    if (request.workflowPath !== undefined && request.workflow !== true) context.addIssue({ code: "custom", path: ["workflowPath"], message: "workflowPath requires workflow: true" });
    // Plan 6 Task 3: a workflow request without a path is allowed here and means "Understand chooses" on Rovara Code version 2; the start itself refuses it, with
    // `WORKFLOW_PATH_REQUIRED`'s words, where the agent it resolved is not version 2.
  });

export type StartDeveloperTaskRequest = z.infer<typeof StartDeveloperTaskRequestSchema>;

export const ContinueDeveloperTaskRequestSchema = z.object({
  requestId: RequestIdSchema,
  instructions: DeveloperInstructionsSchema,
  /** Optional revision fence for a retry initiated from a staleable UI action. */
  expectedRevision: z.number().int().positive().optional(),
  /** Candidate fence for an independent-review retry. */
  candidateDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Owner-selected, project-approved optional checks for a blocked verification retry. */
  selectedOptionalCheckIds: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(20).optional(),
  /** The approved plan's proposed checks the owner keeps for a blocked verification retry; the rest are removed. */
  selectedProposedCheckIds: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/)).max(8).optional(),
}).strict().superRefine((request, context) => {
  if (request.selectedOptionalCheckIds !== undefined && new Set(request.selectedOptionalCheckIds).size !== request.selectedOptionalCheckIds.length) {
    context.addIssue({ code: "custom", path: ["selectedOptionalCheckIds"], message: "selected optional checks must be unique" });
  }
  if (request.selectedProposedCheckIds !== undefined && new Set(request.selectedProposedCheckIds).size !== request.selectedProposedCheckIds.length) {
    context.addIssue({ code: "custom", path: ["selectedProposedCheckIds"], message: "kept proposed checks must be unique" });
  }
});

export type ContinueDeveloperTaskRequest = z.infer<typeof ContinueDeveloperTaskRequestSchema>;

export const DeveloperTaskActionRequestSchema = z.object({ requestId: RequestIdSchema }).strict();

export type DeveloperTaskActionRequest = z.infer<typeof DeveloperTaskActionRequestSchema>;

/** `closePullRequests`: after the task closes, also close the open pull requests Rovara itself opened for it (the branch stays, so a pull request can be reopened). Absent or false: the pull requests are left as they are. */
export const DeveloperTaskCloseRequestSchema = z.object({ requestId: RequestIdSchema, discard_unpublished: z.boolean().optional(), closePullRequests: z.boolean().optional() }).strict();

export type DeveloperTaskCloseRequest = z.infer<typeof DeveloperTaskCloseRequestSchema>;

export const CanvasCloseoutRetryRequestSchema = z.object({ requestId: RequestIdSchema, workflowRevision: z.number().int().positive(), manifestDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict();

export type CanvasCloseoutRetryRequest = z.infer<typeof CanvasCloseoutRetryRequestSchema>;

/** The owner asks AgentX to open the task's draft pull request again, at the workflow revision they saw. */
export const WorkflowPublishRetryRequestSchema = z.object({ requestId: RequestIdSchema, expectedRevision: z.number().int().positive() }).strict();

export type WorkflowPublishRetryRequest = z.infer<typeof WorkflowPublishRetryRequestSchema>;

/**
 * The owner's decision on a pending PR feedback proposal from an AI tool: the same fields the feedback page sends. APPROVE
 * names the findings to fix; REQUEST_CHANGES and DISMISS carry the owner's note and select nothing.
 */
export const WorkflowFeedbackFindingsDecisionRequestSchema = z.object({
  requestId: RequestIdSchema,
  expectedRevision: z.number().int().positive(),
  reviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
  proposalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  bundleDigests: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(32),
  decision: z.enum(["APPROVE", "REQUEST_CHANGES", "DISMISS"]),
  selectedFindingIds: z.array(z.string().min(1).max(160)).max(128),
  ownerNote: z.string().trim().min(1).max(2000).optional(),
}).strict().superRefine((value, context) => {
  if (new Set(value.bundleDigests).size !== value.bundleDigests.length || new Set(value.selectedFindingIds).size !== value.selectedFindingIds.length) {
    context.addIssue({ code: "custom", message: "each finding and comment set can be named only once" });
  }
  if (value.decision === "APPROVE" && value.selectedFindingIds.length === 0) context.addIssue({ code: "custom", path: ["selectedFindingIds"], message: "name at least one finding to approve" });
  if (value.decision !== "APPROVE" && value.ownerNote === undefined) context.addIssue({ code: "custom", path: ["ownerNote"], message: "add a short note saying what to change or why" });
  if (value.decision !== "APPROVE" && value.selectedFindingIds.length > 0) context.addIssue({ code: "custom", path: ["selectedFindingIds"], message: "only an approval names findings" });
});

export type WorkflowFeedbackFindingsDecisionRequest = z.infer<typeof WorkflowFeedbackFindingsDecisionRequestSchema>;

/** The owner's retry of a PR feedback review that could not finish, naming the failed review. */
export const WorkflowFeedbackReviewRetryRequestSchema = z.object({ reviewDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export type WorkflowFeedbackReviewRetryRequest = z.infer<typeof WorkflowFeedbackReviewRetryRequestSchema>;

export const DeveloperPullRequestRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    title: z.string().trim().min(1).max(256).refine((value) => !hasControlCharacter(value), "title contains control characters"),
    body: z
      .string()
      .refine((value) => !value.includes("\0"), "body contains a NUL character")
      .refine((value) => Buffer.byteLength(value, "utf8") <= 30_000, "body exceeds 30000 UTF-8 bytes")
      .optional(),
    repository: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/).optional(),
    draft: z.boolean().default(true),
  })
  .strict();

export type DeveloperPullRequestRequest = z.infer<typeof DeveloperPullRequestRequestSchema>;

export type DeveloperTaskEvent = z.infer<typeof DeveloperTaskEventSchema>;

export type DeveloperTaskRunView = z.infer<typeof DeveloperTaskRunViewSchema>;

export type DeveloperTaskView = z.infer<typeof DeveloperTaskViewSchema>;

/** Slice 5: a row also carries the task's session and its web link when it has one, so a list (MCP, the CLI) can hand a person the page without guessing. */
export const DeveloperTaskListItemSchema = DeveloperTaskViewSchema.pick({ taskId: true, title: true, project: true, status: true, shared: true, createdAt: true, updatedAt: true, sessionId: true, sessionUrl: true });

export type DeveloperTaskListItem = z.infer<typeof DeveloperTaskListItemSchema>;

/**
 * Core task web routes (Cloud #188 item 5): what `GET /v1/dev/tasks?detail=1` adds to each row, for a task of either engine, so a list page needs no read per task. Asked for only with `detail=1` (an older client's
 * strict list never sees it). Each part is left out when it is not known: the workflow's stage, state, revision, path and block reason (as the task read's `workflow` says them), the pull requests the workflow
 * recorded, what the task has cost in dollars, the run limit it is held to (a core task's cap; a workflow task names none), the Understand round (a core task's) and the workflow's outcome. Never a guess.
 */
/**
 * The Understand round a task waits on or has just been answered in (`GET /v1/dev/tasks?detail=1`, `round`): the round's number (the `round` the answers route takes; the `workflow.revision` beside it is its
 * `expectedRevision`) and each question as it was asked (id, text, options and the recommended one), with whether the round's answers include it. Built by `understandRoundOf`, from the task read's own
 * `workflow.intent`.
 */
export const DeveloperTaskListRoundSchema = z.object({
  round: z.number().int().min(1).max(UNDERSTAND_ROUNDS_MAX),
  questions: z.array(z.object({
    id: z.string().regex(/^q[1-3]$/),
    text: z.string().min(1).max(300),
    options: z.array(z.object({ id: z.string().regex(/^[a-d]$/), label: z.string().min(1).max(80) }).strict()).min(2).max(4).optional(),
    recommended: z.string().regex(/^[a-d]$/).optional(),
    answered: z.boolean(),
  }).strict()).min(1).max(INTENT_QUESTIONS_MAX),
}).strict();
export type DeveloperTaskListRound = z.infer<typeof DeveloperTaskListRoundSchema>;

/**
 * The Understand round a workflow is in, as a list row says it: only while the workflow stands at UNDERSTAND with questions as its assessment (waiting for the answers, or answered and not yet re-assessed).
 * `answered` is true for a question the CURRENT round's answers cover (an earlier round's answers never count). Anything else (no intent, a ready or answer assessment, another stage) is no round.
 */
export function understandRoundOf(workflow: { stage: string; intent?: WorkflowIntent | undefined } | undefined): DeveloperTaskListRound | undefined {
  const intent = workflow?.intent;
  const asked = intent?.assessment;
  if (workflow?.stage !== "UNDERSTAND" || intent === undefined || asked?.kind !== "questions" || intent.rounds < 1) return undefined;
  const given = new Set(intent.answers.filter((set) => set.round === intent.rounds).flatMap((set) => set.answers.map((answer) => answer.questionId)));
  return {
    round: intent.rounds,
    questions: asked.questions.map((question) => ({
      id: question.id, text: question.text,
      ...(question.options === undefined ? {} : { options: question.options.map((option) => ({ id: option.id, label: option.label })) }),
      ...(question.recommended === undefined ? {} : { recommended: question.recommended }),
      answered: given.has(question.id),
    })),
  };
}

/**
 * A queued task's block on a list row: where it stands in its person's line (1 is next), why it waits (`reason`: `QUEUE_REASONS`), the one sentence to show for it (`words`, "Queued (2nd in line). ..." for the owner, who is the only
 * reader of a row's detail) and the tasks that hold the person's places (at most 20, those that wait on a person first; the same cap as the task read's `holding`). Present for a task that waits for a place, whether it waits to start
 * or is a resumed run waiting for a place, and present even when `standing=0` leaves the status out. Absent on every other row and from a Code that predates it (a reader then falls back on `statusView`).
 */
export const DeveloperTaskListQueueSchema = z.object({
  position: z.number().int().positive(),
  reason: z.enum(QUEUE_REASONS),
  words: z.string().max(200),
  holders: z.array(z.object({ taskId: z.string().min(1).max(100), sessionId: z.string().min(1).max(100).optional(), title: z.string().max(320), needsPerson: z.boolean() }).strict()).max(20),
}).strict();
export type DeveloperTaskListQueue = z.infer<typeof DeveloperTaskListQueueSchema>;

export const DeveloperTaskListDetailSchema = z.object({
  startupReason: DeveloperTaskViewSchema.shape.startupReason,
  money: TaskMoneyV1Schema.optional(),
  workflow: z.object({ stage: z.string().min(1).max(40), state: z.string().min(1).max(40), revision: z.number().int().nonnegative(), path: z.string().min(1).max(40), blockReason: z.string().max(1000).optional() }).strict().optional(),
  pullRequests: z.array(z.object({ repository: z.string().min(1).max(200), number: z.number().int().positive(), url: z.string().url().max(2048), state: z.enum(["UNKNOWN", "OPEN", "CLOSED", "MERGED"]) }).strict()).max(32).optional(),
  costUsd: z.number().nonnegative().optional(),
  runLimitUsd: z.number().nonnegative().optional(),
  /** ESTIMATE-PENDING: a broker estimate still pending, in dollars; never part of `costUsd` or `money.spentMicros` (see `DeveloperTaskViewSchema.estimatePending`). Absent when there is none. */
  estimatePendingUsd: z.number().nonnegative().optional(),
  /** The Understand round the task is in (a core task's; see `DeveloperTaskListRoundSchema`), so a list can answer Understand's questions inline. Left out when there is none, or the caller's task read would not show it. */
  round: DeveloperTaskListRoundSchema.optional(),
  /** How the workflow ended, as the task read's `workflow.outcome` says it (the same words; a core task and a workflow task alike). Absent while the task has no outcome. */
  outcome: WorkflowSnapshotShapeSchema.shape.outcome,
  /** M1 STATUS: where the task stands for the person reading the list (the one rule's pill, phase, step and who it waits on; never the offers or the strip, which are the task read's). Left out where the deployment does not serve it or the person has no standing. */
  standing: TaskRowStandingSchema.optional(),
  /** M1 STATUS: the person-free status line of the same rule (`taskStatusText` says it), as the task read's `statusView`. */
  statusView: TaskStatusSchema.optional(),
  /** ONE-PLAN 1210 (M3): the core of the task view for the person reading the list (stage, status word, headline, whose move, the one action, the stop or the wait): the SAME call and the same words as the task read's `view`, so a row and the page cannot disagree. Left out where the standing is not served. */
  view: TaskRowViewSchema.optional().catch(undefined),
  /** The block of a task that waits for a place: its place in line, why, and who holds the places (`DeveloperTaskListQueueSchema`). */
  queue: DeveloperTaskListQueueSchema.optional(),
  /** A task that started from the queue under a per-task limit lowered while it waited, as the task read serves it: for a reader who may see the task's money the limit and the card's line with the amount, for any other reader the same line without amounts. Absent on every other task. */
  limitLoweredWhileQueued: DeveloperTaskViewSchema.shape.limitLoweredWhileQueued,
  /** Where the task was started, in the words the task read's `startedFrom` says (the same field, the same words), so a page that shows a row from the list can say it without a read per task. Optional; absent from a Code that does not send it. */
  startedFrom: DeveloperTaskViewSchema.shape.startedFrom,
}).strict();
export type DeveloperTaskListDetail = z.infer<typeof DeveloperTaskListDetailSchema>;

/** A row of `GET /v1/dev/tasks?detail=1`: the ordinary row and its detail. */
export const DeveloperTaskDetailedListItemSchema = DeveloperTaskListItemSchema.extend(DeveloperTaskListDetailSchema.shape);
export type DeveloperTaskDetailedListItem = z.infer<typeof DeveloperTaskDetailedListItemSchema>;
export const DeveloperTaskDetailedListResponseSchema = z.object({ tasks: z.array(DeveloperTaskDetailedListItemSchema), nextCursor: z.string().optional() }).strict();

/** `nextCursor` is opaque: pass it back as `cursor` for the next page; it is absent on the last page. */
export const DeveloperTaskListResponseSchema = z.object({ tasks: z.array(DeveloperTaskListItemSchema), nextCursor: z.string().optional() });

export const DeveloperTaskResponseSchema = z.object({ task: DeveloperTaskClientViewSchema });

export const DeveloperCloseResponseSchema = z.object({
  task: DeveloperTaskClientViewSchema,
  closed: z.boolean(),
  discardedUnpublished: z.boolean().optional(),
  unpublished: z.array(z.object({ repository: z.string(), reasons: z.array(z.string()) })).optional(),
  /** Present whenever `closed` is false: why the task is not closed yet, and what to do next. */
  message: z.string().optional(),
});

export type DeveloperCloseResponse = z.infer<typeof DeveloperCloseResponseSchema>;

export const DeveloperPullRequestResponseSchema = z.object({
  task: DeveloperTaskClientViewSchema,
  operationId: z.string().uuid(),
  operationStatus: OperationStatusSchema,
  pullRequest: PullRequestSummarySchema.optional(),
});

export type DeveloperPullRequestResponse = z.infer<typeof DeveloperPullRequestResponseSchema>;

export const DeveloperTaskEventsResponseSchema = z.object({ events: z.array(DeveloperTaskEventSchema) });

const KNOWN_CLIENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude[-_ ]?code\b/i, "Claude Code"],
  [/codex/i, "Codex"],
  [/cursor/i, "Cursor"],
];

/**
 * Where a task started, in words, for the surfaces Rovara itself runs (beta 2026-12-09: a task started from Slack read "client: an AI tool"). Each surface sends one fixed word as the task's client; the
 * words here are the only text that reaches the task's read, a pull request footer or a thread post for them. Only the WHOLE cleaned name matches, so a name that merely contains one of these
 * words is still "an AI tool". Like the AI tools' names, the word is the calling surface's own say-so: it is a label, never a permission (the audit names the real caller).
 */
export const SLACK_CLIENT_NAME = "Slack";
export const WEB_APP_CLIENT_NAME = "the web app";
export const CLI_CLIENT_NAME = "the CLI";
// The words these give ("the web app", "the CLI") are matched too, so cleaning a name a task already kept (a wiki build started again from its task) gives the same words back.
const SURFACE_CLIENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^slack$/i, SLACK_CLIENT_NAME],
  [/^(the )?(rovara cloud|rovara web|web|web app|app)$/i, WEB_APP_CLIENT_NAME],
  [/^(the )?(agentx-cli|rovara-cli|cli)$/i, CLI_CLIENT_NAME],
  [/^linear$/i, "Linear"],
  [/^jira$/i, "Jira"],
  [/^(github|github[-_ ]?issues?)$/i, "GitHub"],
];

/** A task that started from a ticket says which tracker it was; a tracker Rovara has no word for is "a ticket tracker", never the tracker's own free text. */
export function trackerClientName(system: string | undefined): string {
  const named = system === undefined ? undefined : SURFACE_CLIENTS.find(([pattern, name]) => pattern.test(system.trim()) && (name === "Linear" || name === "Jira" || name === "GitHub"))?.[1];
  return named ?? "a ticket tracker";
}

/**
 * FR-033: the client's name, cleaned like a Slack display name, then mapped to one of the surfaces above ("Slack", "the web app", "the CLI", "Linear", "Jira", "GitHub"), or for an MCP client to
 * "Claude Code", "Codex" or "Cursor", and otherwise "an AI tool" (said for an MCP client Rovara has no name for, and for a caller that gave no name). Only these fixed strings, and "Script token" for a script
 * token (`SCRIPT_TOKEN_CLIENT_NAME`), ever reach a PR footer or a turn record, so a client cannot choose that text (R25).
 */
export function cleanClientName(value: string | undefined): string {
  const cleaned = value === undefined ? undefined : cleanDisplayName(value);
  if (cleaned === undefined) return UNKNOWN_CLIENT_NAME;
  const surface = SURFACE_CLIENTS.find(([pattern]) => pattern.test(cleaned))?.[1];
  if (surface !== undefined) return surface;
  const known = KNOWN_CLIENTS.find(([pattern]) => pattern.test(cleaned))?.[1] ?? UNKNOWN_CLIENT_NAME;
  return known.slice(0, DEVELOPER_CLIENT_NAME_MAX);
}

/**
 * Where a started task says it came from. The words come from facts the route or the intake set when they can (a script token, the ticket a task started from, the website's own client), and otherwise from the one word
 * the surface sent in the body (`cleanClientName`). A body cannot rename a task that has one of those facts.
 */
export function startClientName(caller: { scriptToken?: unknown; ticket?: { system: string } | undefined; webApp?: true | undefined; client?: string | undefined }, bodyClient: string | undefined): string {
  if (caller.scriptToken !== undefined) return SCRIPT_TOKEN_CLIENT_NAME;
  if (caller.ticket !== undefined) return trackerClientName(caller.ticket.system);
  if (caller.webApp === true) return WEB_APP_CLIENT_NAME;
  return cleanClientName(bodyClient ?? caller.client);
}

/**
 * The client a task's read says, from what the record kept. A task stored since the fix keeps its own words and they are said as they are. A task stored before it kept "an AI tool" for a start from Slack, the
 * web app, the CLI or a ticket alike, so for that exact stored value the record's other facts are asked, and only a fact that is certain changes the words: a ticket on the record (the tracker it names), the
 * Slack-ID name only the Slack workflow gave an owner, or an `app` origin (a person signed in on the web app, or another signed-in app). An old start from the CLI, an AI tool or Slack with no such fact
 * cannot be told apart (the CLI and the AI tools share a route, and Slack's start sent no sign of it), so it keeps the words it has: the stored value is never rewritten.
 */
export function clientNameOfRecord(record: { client: string; origin?: string | undefined; ticket?: { system: string } | undefined; developerName?: string | undefined }): string {
  if (record.client !== UNKNOWN_CLIENT_NAME) return record.client;
  if (record.ticket !== undefined) return trackerClientName(record.ticket.system);
  if (record.developerName !== undefined && /^Slack user U[A-Z0-9]+$/.test(record.developerName.trim())) return SLACK_CLIENT_NAME;
  if (record.origin === "app") return "a signed-in app";
  return record.client;
}

// Control, format and separator characters that must not reach a title.
// eslint-disable-next-line no-control-regex
const TITLE_NOISE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/gu;

/**
 * FR-030: the given title, else the first non-empty line of the instructions, at most 120 characters. A title that is longer is cut at the end of a whole word and ends in an ellipsis
 * (the ellipsis is inside the 120); a first word longer than that has no word end to cut at and is cut inside it, without one.
 */
export function taskTitle(instructions: string, title?: string): string {
  const firstLine = instructions.split(/\r\n|\r|\n/).find((line) => line.trim() !== "") ?? "";
  const source = title !== undefined && title.trim() !== "" ? title : firstLine;
  const clean = source.replace(TITLE_NOISE, " ").replace(/\s+/g, " ").trim();
  const letters = Array.from(clean);
  if (letters.length <= DEVELOPER_TASK_TITLE_MAX) return clean === "" ? "Untitled task" : clean;
  const room = letters.slice(0, DEVELOPER_TASK_TITLE_MAX - 1).join("");
  // The cut falls between words when the next character is a space; otherwise it falls inside a word, so go back to the last space.
  const boundary = /\s/u.test(letters[DEVELOPER_TASK_TITLE_MAX - 1]!) ? room.length : room.search(/\s\S*$/u);
  const kept = boundary > 0 ? room.slice(0, boundary).replace(/[\s,;:.\-\u2013]+$/u, "") : "";
  return kept === "" ? letters.slice(0, DEVELOPER_TASK_TITLE_MAX).join("").trimEnd() : kept + "\u2026";
}

/** The text of the last assistant message among a worker's events (pi's message_end), without thinking blocks. */
export function lastAssistantResponse(events: ReadonlyArray<{ payload: unknown }>): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const payload = events[index]?.payload;
    if (!payload || typeof payload !== "object") continue;
    const event = payload as Record<string, unknown>;
    if (event.type !== "message_end" || !event.message || typeof event.message !== "object") continue;
    const message = event.message as Record<string, unknown>;
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .flatMap((block) => {
        if (!block || typeof block !== "object") return [];
        const content = block as Record<string, unknown>;
        return content.type === "text" && typeof content.text === "string" ? [content.text] : [];
      })
      .join("\n")
      .replace(/<thinking>[\s\S]*?<\/thinking>\s*/gi, "")
      .trim();
    if (text.length > 0) return text;
  }
  return undefined;
}

export interface ChangedFile { repository: string; path: string; added: number; removed: number }

/**
 * Changed files from the worker's workspace.diff artifact: per repository a "## <name>" section
 * with "### status" (git status --short) and "### diff" (git diff against the commit the workspace
 * was prepared at, or HEAD with a note when that commit is gone, #208). Lines are counted only
 * inside hunks, so a removed line that starts with "--" is not taken for a file header.
 * Untracked files (status "??") are listed with no line counts, since git diff omits them.
 */
export function diffStat(diff: string, limit = 200): ChangedFile[] {
  const files: ChangedFile[] = [];
  const untracked: ChangedFile[] = [];
  let repository = "";
  let section: "none" | "status" | "diff" = "none";
  let current: ChangedFile | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    const heading = /^## (\S+)$/.exec(line);
    if (heading) {
      repository = heading[1]!;
      section = "none";
      current = undefined;
      inHunk = false;
      continue;
    }
    if (line === "### status") { section = "status"; continue; }
    if (line === "### diff") { section = "diff"; continue; }
    if (section === "status") {
      const entry = /^\?\? (.+)$/.exec(line);
      if (entry) untracked.push({ repository, path: entry[1]!, added: 0, removed: 0 });
      continue;
    }
    if (section !== "diff") continue;
    const header = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (header) {
      current = { repository, path: header[1]!, added: 0, removed: 0 };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (current === undefined) continue;
    if (line.startsWith("@@")) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith("+")) current.added += 1;
    else if (line.startsWith("-")) current.removed += 1;
  }
  const byRepository = new Map<string, ChangedFile[]>();
  for (const file of [...files, ...untracked.filter((entry) => !files.some((file) => file.repository === entry.repository && file.path === entry.path))]) {
    byRepository.set(file.repository, [...(byRepository.get(file.repository) ?? []), file]);
  }
  return [...byRepository.values()].flat().slice(0, limit);
}

export { DEVELOPER_TASK_SUMMARY_MAX, DEVELOPER_FAILURE_MESSAGE_MAX, DEVELOPER_EVENT_TEXT_MAX, DEVELOPER_EVENTS_MAX, CHANNEL_TURNS_MAX, CHANNEL_TURN_REQUEST_MAX, DeveloperTaskShareSchema, ChannelTurnSchema, DeveloperTaskStatusSchema, DeveloperTaskFailureCategorySchema, DeveloperTaskFailureStageSchema, DeveloperTaskFailureSchema, DeveloperTaskEventSchema, PullRequestSummarySchema, DeveloperTaskRunViewSchema, DeveloperTaskViewSchema, DeveloperTaskClientViewSchema, knownTaskView, TASK_MESSAGE_MAX_CHARS, TaskMessageStateSchema, TaskMessageSourceSchema, TaskMessageViewSchema, type TaskMessageView, type DeveloperTaskClientView } from "./developer-tasks.js";
