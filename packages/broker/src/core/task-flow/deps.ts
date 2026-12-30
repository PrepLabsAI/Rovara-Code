import type { CloseInspectionProvider } from "./close-inspection.js";
import type { AppNote, LockfileRegenerationEntry, DesignReviewTier, MutationCheckSetting, PreviewV2, ProofLedgerRecord } from "@agentx/contracts";
import type { LedgerKeepInput } from "../proof/proof-ledger.js";
import type { AgentXError, ModelSelection, JsonValue, PromptChecksPayload, ScriptTokenPermission, WorkOrigin } from "@agentx/contracts";
import type { QueuedStart } from "./task-queue.js";
/** The project's AI source as the dispatch carries it (see `promptChecksAccess`). */
export type PromptChecksAccess = NonNullable<PromptChecksPayload["access"]>;
// Lane L6a, task flow core: what the flow is built on. Every dependency is a W0 port or a small seam named here; nothing names DynamoDB, SQS,
// EC2, a chat tool or a code host (decision 51).
import type { WorkspaceCharge } from "./keys.js";
import type { TaskSharing } from "./share.js";
import type { ProjectRegistriesInstall } from "../project-registries/prepare.js";
import type { MoneyStop } from "./money-stop.js";
import type { MachineCapacity } from "../machine-queue/queue.js";
import type { TierReviewCall, TierReviewMeter } from "../build-step/tier-review-calls.js";
import type { TaskTestEnvironment } from "../test-env/seam.js";
import type { SavedEnvDispatchLease } from "../test-env/saved-env-dispatch-lease.js";
import type {
  Admission,
  AgentXErrorCode,
  Autonomy,
  AuditSink,
  BrowserEvidenceNotRunReason,
  BrowserEvidenceAssertionRow,
  SignedInDispatchApp,
  SignedInUnitRow,
  SignedInMeasureUnitRow,
  PageMeasureRun,
  BrowserEvidenceRecipe,
  CheckEntry,
  EvidencePack,
  ReviewBrowserEvidence,
  DocumentStore,
  OrgId,
  ObjectStorage,
  PlanDocument,
  InvocationModelRoute,
  ModelIdentifier,
  Principal,
  ProjectDefinition,
  QueueService,
  RegistryView,
  StandingInstructionsPayload,
  TransactItem,
  TransactionalOutbox,
  WorkerMachines,
  WorkflowPath,
  WorkflowIntent,
  WorkflowOwnerAuthority,
  WorkflowReviewPhase,
  WorkflowSnapshot,
} from "@agentx/contracts";
import type { TaskLogHooks } from "../task-log/hooks.js";
import type { RepositoryGrantService } from "../../repository-access.js";
import type { OperationRecord, DispatchRowRecord, TaskRecord, WorkspaceRecord } from "./records.js";
import type { StepOutcome } from "./outcome.js";
import type { CodeMilestones, SessionBindingsReader } from "../merge/seams.js";
import type { PlaybookMode } from "../playbook/service.js";
import type { PinnedStanding } from "../instructions/pinned.js";
import type { CiDefinitionReader } from "@agentx/environment";
import type { EnvironmentUse } from "../environment/derive.js";
import type { StructuredPlanContext, StructuredPlanInput } from "../plan/prompts.js";
import type { SecondReview } from "../second-review/service.js";
import type { PreviewContext } from "../cost/start-estimates.js";
import type { ModelSelectionService } from "../model-selection/service.js";
import type { UsableModels } from "../model-selection/usable-models.js";
import type { ProofContext } from "../proof/proof-section.js";
import type { E2EVerificationDeps } from "../e2e/authority.js";
import type { ApplicationE2ESeams } from "../e2e/application-seams.js";
import type { AskSurface, KnowledgeContext, LearnedContext, RovaraSkillFile, WikiContext } from "@agentx/contracts";
import type { LessonsUsedSection } from "../proof/pull-request-body.js";
import type { ProofPictureInput } from "../proof/proof-summary.js";
import type { ProofStatePicture } from "../proof/proof-pictures.js";

/** Who is acting, as the identity adapter vouched for them. `client` is the surface's own name for itself (an AI tool, the CLI). */
export interface TaskCaller {
  /** Trusted linked Slack account from the host sign-in; never a body field. */
  slackUserId?: string | undefined;
  /** Server start surface. Set by the route/adapter, never copied from request data. */
  origin?: WorkOrigin;
  principal: Principal;
  client?: string | undefined;
  /**
   * Set only by intake, never by a request body: the task starts from this ticket, so the request text is the ticket's (the plan's "why" credits it to the ticket, not to the person who started the task).
   */
  ticket?: { system: string; id: string; url: string; parent?: { kind: "project" | "parent_issue" | "epic"; id: string; title: string; url?: string | undefined } } | undefined;
  /**
   * Set only by the script token check: the request is a script token's, scoped to these projects and permissions. The start gives such a task the fixed client "Script token", whatever
   * the body says. It is never an approval proof: nothing that decides anything reads it as one, and no route a token may reach decides anything.
   */
  scriptToken?: { tokenId: string; name: string; permissions: readonly ScriptTokenPermission[]; projects: readonly string[] } | undefined;
  /**
   * DEC 236h: set only by the host's sign-in, from the verified client's registration, when the request comes from the Rovara web app's own sign-in client (the one the operator marked; never an administrator's
   * registration, and never another full-access client such as an AI tool's). Only the act that is the web page's alone (accepting a security finding, `security-accept.ts`) reads it.
   */
  webApp?: true | undefined;
}

/** Starting work always names the trusted server surface; other task actions need no origin. */
export interface TaskStartCaller extends TaskCaller { origin: WorkOrigin }

/** A registered project revision, as the flow needs it. */
export interface ProjectRevision {
  definition: ProjectDefinition;
  /** The project is archived: it accepts no new work (Cloud's PROJECT_ARCHIVED). */
  archived?: boolean;
}

/** Where registered projects are read from. `createStoreProjectSource` reads them from the document store. */
export interface ProjectSource {
  latest(project: string): Promise<ProjectRevision | undefined>;
  revision(project: string, revision: number): Promise<ProjectRevision | undefined>;
}

export type StartVerdict = { allowed: true } | { allowed: false; code: AgentXErrorCode; message: string };

/**
 * The answer to "may the system start this task's next step now". `items` are steps the adapter needs in the step's own transaction (Cloud's
 * People-revision fence), so a change of who may act between the check and the commit refuses the step.
 */
export type StepVerdict = { allowed: true; items?: readonly TransactItem[]; owner?: StepOwner } | { allowed: false; message: string };

/**
 * The person the step runs for and is charged to: the task's CURRENT owner, proved live by the check (a task with no People list: its starter). Absent where the host's rule names none (the local owner, a system owner's
 * run): the step then runs for the task's starter, as it always did. A step's `requester` (the model gateway's payer) is this person.
 */
export interface StepOwner { personId: string; /** The owner's own name as the task's People list keeps it, for a surface that says who is charged. */ name?: string }

/**
 * Who may start work and who may act on a task. Code's default is the local owner (`createOwnerTaskAccess`); a hosted product fills it with
 * project roles. The flow asks `checkStart` at a start and `checkStep` before every step the system starts on its own, and never takes a caller's word for a role.
 */
export interface TaskAccess {
  /**
   * `origin` is the work origin of the start (`nightly` only for upkeep AI): a system owner's wiki refresh is accepted only with it. `purpose` is what a TASK start is for (`setup_agent`, `wiki_build`, ...): absent for an ordinary task. Only the hosted rule reads it, and only for a project's system owner (L4-P1): the system owner is accepted for
   * a listed system purpose and for nothing else.
   */
  checkStart(principal: Principal, project: string, purpose?: string, origin?: string): Promise<StartVerdict>;
  /** Whether this principal may read and drive the task. A task of someone else is "not found" to a principal who may not (no leak). */
  canAct(principal: Principal, task: { developerId: string; project: string }): Promise<boolean>;
  /**
   * Whether this principal may only READ the task (web task channel C6): its owners, and the commenters and viewers its People list gives a role to, each under the same live proof. Used for reads and nothing else:
   * every move, answer and decision still asks `canAct` or `ownerActing`. Absent: `canAct` (Code's own rule, where reading and driving are the same).
   */
  canRead?(principal: Principal, task: { taskId: string; developerId: string; project: string }): Promise<boolean>;
  /**
   * Whether this principal administers the task's project right now (a live member of the task's company who holds the project's administrator grant). Read for Stop only: a project administrator may stop, and cancel a waiting task of,
   * anyone's task in their project, as a company owner or admin may of any. Absent: nobody is a project administrator here.
   */
  projectAdministers?(principal: Principal, project: string): Promise<boolean>;
  /**
   * Asked before the system starts any step of a task with no one asking (a dispatch row, the first run): the person it runs for must still be allowed. A hosted product answers for the task's CURRENT owner, not its starter
   * (a task handed over or taken over runs for its new owner), and names the owner it rests on in `owner`. `by` is the person whose press made the step due: the step is charged to them, and
   * refused (never charged to someone else) when they are no longer an owner with access; absent: nobody pressed, and the host's fixed choice applies.
   */
  checkStep(task: { taskId: string; developerId: string; project: string }, by?: string): Promise<StepVerdict>;
  /**
   * The owner moves that decide or start paid work on a task already running (send back, review findings, continue): who the engine records as acting when this principal is the task's owner or a co-owner.
   * `authority` is what the workflow engine checks the actor against (a hosted product's co-owners). `items` are steps for the move's own transaction (a hosted product's live access fence, as `checkStep`'s `items`): a change of who may act between the check and the commit refuses the move. Undefined: not an owner, so the move is refused as a task they cannot see. Absent: Code's own rule,
   * where the owner of the install, or the person the task runs for, acts as the task's owner (`ownerActingOf`).
   */
  ownerActing?(principal: Principal, task: { taskId: string; developerId: string; project: string; ownerKey: string }): Promise<{ actorId: string; authority?: WorkflowOwnerAuthority; items?: readonly TransactItem[] } | undefined>;
  /**
   * `canAct` and `canRead` themselves re-read the person's live company membership and a CURRENT project grant for everyone they admit (the hosted rule: a People entry and the task's stored person alike). The read rule
   * (read-rule.ts) then takes the grant as proved for those two ways in and does not read it a second time. Absent: it is not proved, and the rule asks the host's live-grant seam.
   */
  readonly provesProjectGrant?: true;
  /**
   * The same rule for ONE listing that asks it of many tasks for one person: the person's company membership and their grant on a project are read once and shared by every task asked, instead of once per task. The
   * answers are the live ones of the moment they are first read, never kept past the listing (build one per request and drop it), and a read that failed is not kept. Absent: ask this rule itself, task by task.
   * A wrapper that changes any rule of this access must drop `forRequest` too (a spread copies it, and it answers for the rule it was made from, not for the wrapper).
   */
  forRequest?(): TaskAccess;
}

/**
 * The text of the first request to each step. Understand's is Cloud's (`rovara-code/understand.ts`, ported); the plan's asks for the Markdown document Code keeps (`step-prompts.ts`).
 * `intent` is the workflow's stored understanding (its answers and what Understand found); `phase` is the Full path's current document.
 */
export interface StepPrompts {
  understand(input: { requestText: string; intent?: WorkflowIntent | undefined }): string;
  plan(input: {
    requestText: string; path: WorkflowPath; phase?: WorkflowReviewPhase | undefined; restatement?: string; assumptions?: readonly string[];
    /** What the owner asked to change in the earlier plans, oldest first (lane L9-wire writes them with the decision). */ feedback?: readonly string[];
    intent?: WorkflowIntent | undefined;
    /** The documents of earlier phases the owner approved (a Full task's design is written from its requirements), oldest first. */ earlier?: ReadonlyArray<{ kind: "requirements" | "design" | "plan"; markdown: string }>;
    /** The earlier version of the document being written again after the owner asked for changes. */ previous?: string | undefined;
    /** Present when the planner is asked for a structured plan document (the default): the rules and the document it builds on, as data (`core/plan/prompts.ts`). */
    structured?: { rules: StructuredPlanInput; previous?: StructuredPlanContext | undefined } | undefined;
    /** The planner's automatic second run: what is wrong with its last answer (said by Rovara, from fixed words and plan ids), after the rules. */ revision?: string | undefined;
  }): string;
}

/**
 * What the wiring lane adds to a start: more steps for the start's own transaction (the task's session, whose records must exist if and only if the task does)
 * and the session's id, which the task record then carries so the projector can find it.
 */
export interface StartExtras {
  items: readonly TransactItem[];
  sessionId?: string;
}

export interface StartExtrasInput {
  taskId: string;
  /** The task's workspace (made with the task): a row written in the start's own transaction that has to name it. */
  workspaceId: string;
  project: string;
  title: string;
  principal: Principal;
  client: string;
  receivedAt: string;
  /** The ticket the task starts from (intake only): the session is bound to it in the same transaction, so the task and its ticket follow each other or the start does not commit. */
  ticket?: { system: string; id: string; url: string; parent?: { kind: "project" | "parent_issue" | "epic"; id: string; title: string; url?: string | undefined } } | undefined;
  /** Where the task started (the surface that asked for it). */
  origin?: WorkOrigin | undefined;
  /** What the task is for when it is not ordinary feature work; absent for ordinary work. */
  purpose?: "setup_agent" | "wiki_build" | undefined;
}

/** Reads what a worker saved (a plan, a document) by its object key. At most `maxBytes` are read; undefined when it is not there. Lane L9a's object-storage port fills it. */
export interface ArtifactReader {
  get(objectKey: string, maxBytes: number): Promise<Uint8Array | undefined>;
}

/**
 * The steps after the plan is approved (lane L10): coding, the checks, the reviews and the publication. The stage machine's own runner starts the steps that read (Understand, Plan);
 * a row of any other kind, and the end of any other operation, is handed here. Kept behind this seam so the stage machine does not import the steps that import it.
 */
export interface BuildSteps {
  /** Starts the step a dispatch row stands for. Same answers as the stage machine's own runner: STARTED, DUPLICATE, STALE (the row is no longer wanted), WAITING (try again). */
  runRow(deps: TaskFlowDeps, row: Pick<DispatchRowRecord, "taskId" | "workflowRevision" | "kind" | "firstEvent">): Promise<"STARTED" | "DUPLICATE" | "STALE" | "WAITING">;
  /** After a coding run, a rerun of the checks, the reviews or a publication ended (the operation's result is committed). Idempotent; never throws for a task that moved on. */
  onEnded(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: { status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "INTERRUPTED"; error?: string | undefined; outcome?: StepOutcome | undefined }): Promise<void>;
}

/**
 * Standing instructions: the block one operation carries in its system prompt (the company's rules and the project's How we work). `core/instructions` fills it. Read at every dispatch, so a step
 * started after the rules changed carries the newest ones. A rejection with `CONFIG_INVALID` or `PROCESS_UNAVAILABLE` ends the operation with its sentence; any other waits and tries again.
 */
export interface StandingInstructionsSeam {
  forOperation(input: { project: string; mode: PlaybookMode | undefined; purpose?: string | undefined; playbookCommit?: string | undefined; pinned?: unknown; repos?: readonly string[] | undefined }): Promise<StandingInstructionsPayload | undefined>;
  /** The playbook commit a task starting now is pinned to, kept on its workspace; the task's steps read the file at it. Refuses (as `forOperation`) when the rules cannot be read, so a task does not start under rules it cannot be given. */
  pin(project: string): Promise<string | undefined>;
  /** Hosted: the copy of the rules kept on the task's workspace for the dispatcher (see `createStandingInstructions`). Absent on a laptop. */
  pinContent?(project: string, playbookCommit: string | undefined): Promise<PinnedStanding | undefined>;
}

/**
 * The design review stage: a fresh-context review of a Full task's design document, run in the plan-check stage (PLAN_CRITIQUE) with its own rows (`CRITIQUE`, `CRITIC_REPLAN`). Kept behind this seam so the
 * stage machine does not import the review that imports it; `createDesignReviewSteps` (core/design-review/steps.ts) fills it, and a flow without it never enters the stage.
 */
/** What `answerQuestions` makes: the workflow after the answers, the planner row now due (run it after the commit), and the items that commit with it. */
export interface DesignAnswerMove { next: WorkflowSnapshot; row: "CRITIQUE" | "CRITIC_REPLAN" | undefined; items: TransactItem[] }

export interface DesignReviewSteps {
  /** Starts the step a `CRITIQUE` or `CRITIC_REPLAN` row stands for. Same answers as the stage machine's own runner. */
  runRow(deps: TaskFlowDeps, row: Pick<DispatchRowRecord, "taskId" | "workflowRevision" | "kind">): Promise<"STARTED" | "DUPLICATE" | "STALE" | "WAITING">;
  /** After an operation of the review ended (a round, or the planner's answer to the findings). True when it was this review's (the stage machine then does nothing more). Idempotent; never throws for a task that moved on. */
  onEnded(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: { status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "INTERRUPTED"; error?: string | undefined; outcome?: StepOutcome | undefined }): Promise<boolean>;
  /** Understand answered `ready`: the workflow with the design review switched on when the mode says so (Full path forced), else as it was. */
  afterUnderstand(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, assessment: unknown, now: string): Promise<WorkflowSnapshot>;
  /**
   * Whether a design review could run for this task now: the stage is switched on, the company allows it and the project's effective setting is not `never`. The "bigger than Quick" record reads it (a design reading is only a
   * reason to offer Full where the review the offer is about can run). Rejects when the setting cannot be read; the caller then reads it as "cannot run". Absent: the review cannot run.
   */
  reviewCanRun?(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean>;
  /**
   * What a review switched on now would run with (the project's effective tier and cap), or undefined when it cannot run for this task (the stage is off, the company forbids it or the project is Off). The second decision point reads it
   * (`design-review/second-look.ts`). Rejects when the setting cannot be read; the caller then leaves the review off. Absent: the review cannot be switched on.
   */
  startFor?(deps: TaskFlowDeps, task: TaskRecord): Promise<{ tier: DesignReviewTier; capUsd: number } | undefined>;
  /**
   * Whether every task of this project starts with the design review (its effective setting is `always` and the stage can run): a Full task's planning then includes the review, so the quote it starts with is priced with
   * it ticked (the planning allowance covers it). Rejects when the setting cannot be read; the caller then prices without it. Absent: the review is not part of the start quote.
   */
  reviewAlwaysOn?(deps: TaskFlowDeps, project: string): Promise<boolean>;
  /** The row the workflow's new state makes due (a design handed to the reviewers, the planner's turn to answer them), or undefined. */
  rowFor(workflow: WorkflowSnapshot): "CRITIQUE" | "CRITIC_REPLAN" | undefined;
  /** What the planner is told beside its prompt while the design review is on and the phase is the design (the fixed template), or undefined. */
  planInstructions(workflow: WorkflowSnapshot): string | undefined;
  /** The owner's Retry of a blocked review step. True when it was the review's (a round, or the planner's answer to the findings); false: not this review's, the ordinary retry applies. */
  retryBlocked(deps: TaskFlowDeps, task: TaskRecord, expectedRevision: number | undefined): Promise<boolean>;
  /** The answers to the design question card, as the move the one answer path (`answerTaskOnRequest`) commits: the workflow after the answers, the planner row now due, and the items that commit with it. Throws `WorkflowTransitionError` for answers that cannot be taken. */
  answerQuestions(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, input: { answers: readonly unknown[]; by: { actorId: string; name: string }; surface: AskSurface }): DesignAnswerMove;
  /** The `design first:` prefix of a request, read only while the stage exists for the company. `rest` is the request without it. */
  designFirst(text: string): Promise<{ designFirst: boolean; rest: string }>;
  /** Whether this operation is the planner's answer to the reviewers' findings (a PLAN run while the review is resolving): its saved file is read by `onEnded`, not as a plan. */
  isResolveRun(workflow: WorkflowSnapshot | undefined, operation: Pick<OperationRecord, "workflowMode">): boolean;
  /** The Proof section's input when the task's design was approved (the design line, and the links to the approved design), or undefined: the pull request is then described as for any task. Informational; never throws. */
  proofContext?(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): Promise<ProofContext | undefined>;
}

export interface TaskFlowDeps {
  /** Retained close preparation; absent/unproven means preview unavailable. */
  closeInspection?: CloseInspectionProvider;
  /** Approved accepted-close continuation, invoked only after commit or immutable replay. P4 supplies its durable effects. */
  resumeAcceptedClose?: (operation: OperationRecord) => Promise<void>;
  taskSharing?: TaskSharing;
  /** Advisory snapshot captured by the host; never supplied as browser authority. */
  captureStartComparison?: (input: { project: string; inputText: string; /** The optional work already ticked at Start (the design review: `design first:` or a project that always runs it), priced with the quote. */ options?: { designReview?: boolean } }) => Promise<PreviewV2>;
  /**
   * What each stage of this install runs on right now (its model, key source, price reference and rates): the input of the estimate service, the SAME read the Start quote takes, so the plan's estimate and Start's
   * agree. Absent (a laptop with no priced models): a plan carries no estimate, which is never read as a cheap one.
   */
  estimateContext?: (project: string) => Promise<Pick<PreviewContext, "stages" | "mutationCheck">>;
  /**
   * The most any task's limit may be, in dollars: the install's safety net. An approved plan (`limitAfterApproval`) or an answer to "Keep going" (`keep-going.ts`) raises a task's one limit up to it and no further. Absent or
   * throwing: the limit is derived without it, and `taskCapUsd` still holds the task to the cap it really has.
   */
  taskMaximumUsd?: (task: TaskRecord) => Promise<number | undefined>;
  /** The task ceiling of this task's project, in dollars, read now (owner decision 2026-12-06): its project's own setting, else the bootstrap, under the install's cap. A queued task starts under it when the project lowered it meanwhile. Absent or throwing: the limit the task queued with stands. */
  taskCeilingUsd?: (task: Pick<TaskRecord, "companyId" | "project">) => Promise<number | undefined>;
  /** The company this flow serves (a real company, never the placeholder: #1650); every port call carries it. */
  companyId: OrgId;
  store: DocumentStore;
  queues: QueueService;
  outbox: TransactionalOutbox;
  machines: WorkerMachines;
  /**
   * A deployed install's per-run dollar stop and usage flush (money-stop.ts): a Stop and a close let a running model run send its usage first, a run is stopped at its cap as its usage is
   * booked, and each model run is admitted (`run.start`) before it is handed to a worker that reports usage while it runs. Absent (the laptop): today's Stop, close and dispatch.
   */
  moneyStop?: MoneyStop;
  /**
   * The queue in front of the worker machine (core/machine-queue): a run asks for a slot just before its machine is started, and waits in line when its company or the install has none free. Absent (a laptop, a test that
   * does not ask for it): every run gets its machine at once, as before.
   */
  capacity?: MachineCapacity;
  admission: Admission;
  audit: AuditSink;
  /**
   * Saved project images: the dispatcher's one way to the lease token of a rebuild job (core/test-env/saved-env-dispatch-lease.ts). Asked once per delivery of a rebuild's preparation, for exactly the job the
   * broker stored with the operation, and the token goes into that invocation only. Absent (a laptop, or an install with saved images off): a rebuild's preparation is not delivered.
   */
  savedEnvLease?: SavedEnvDispatchLease;
  projects: ProjectSource;
  /**
   * What this install can do for a project's private package registries (A1): where a stored credential is read from, and the CodeArtifact rules. The prepare carries the project's `registries` and the worker
   * asks for their credentials at `registry-credentials` (core/project-registries). Absent: the install serves none, and a project that declares registries is refused with a fixed sentence at its prepare.
   */
  projectRegistries?: ProjectRegistriesInstall | undefined;
  /**
   * SECRETS: where a project secret's value is read from, for the worker exchange at `project-secrets` (core/project-secrets/exchange.ts) and nothing else. Absent: the install serves none (no company-secrets role).
   */
  projectSecrets?: { read(orgId: OrgId, project: string, name: string): Promise<string | undefined> } | undefined;
  access: TaskAccess;
  /** Final delivery authority, independent of step admission. PARKED means the exact dispatch was durably paused; only an explicit owner retry resumes it. Local installs use their accepted owner authority. */
  deliveryAccess?: (deps: TaskFlowDeps, operation: OperationRecord, workspace: WorkspaceRecord) => Promise<"ALLOWED" | "PARKED">;
  /**
   * L4-P1 (owner DEC 254zzl): whether this company's SYSTEM RUNS are on (the per-company `CoreSystemRuns` flag). Absent (the laptop): today's behaviour. Present and off: Rovara starts nothing by itself, the free
   * re-check at task start included. A hosted install fills it from the flag, read for this company.
   */
  systemRuns?: { enabled(): boolean | Promise<boolean> } | undefined;
  /**
   * L4-U5: tells the project's admins ONCE that its setup broke (the re-check settled as broken). The host builds it over its own recipient read and the one notifier's web sink (`tellSetupBroken`); it never throws and says
   * nothing twice for one re-check. Absent: nobody is told here (the setup page's card and the task's pause still say it).
   */
  setupBroken?: (input: { project: string; recheckKey: string }) => Promise<void>;
  /** Issues the short-lived repository grant a prepare carries. Called when the invocation is built, so a retried delivery gets a fresh one. */
  repositoryGrants: Pick<RepositoryGrantService, "issue">;
  /** Signs the callback capability (HMAC-SHA256, the format the callback API checks). At least 32 bytes. */
  callbackSigningKey: string | Buffer;
  /** When present, a start is refused for a repository whose code host nobody registered. */
  codeHosts?: RegistryView;
  /** Open workspaces one person may hold, and all together. Default 10 and 100. */
  limits?: { member: number; organization: number } | (() => Promise<{ member: number; organization: number }>);
  /** Whether a workflow task starts by understanding the request (workflow 1.1.0). Default: Cloud's `ROVARA_CODE_V2_FOR_NEW_ORGS`. */
  understandFirst?: boolean;
  /**
   * Whether a task on workflow version 1.0.0 may start its approved ordered plan (spec 059). Default off. A version 1.1.0 task (every task `rovara up` starts)
   * does not need it: it exists only where the install started tasks on 1.1.0.
   */
  workflowDependenciesEnabled?: boolean;
  /** The queue operations are dispatched on. Default `task-dispatch`. */
  dispatchQueue?: string;
  /**
   * The project's read-only context sources (MCP servers and monitoring connections the owner has ticked). Asked when a workflow step starts: a stage that may read sources and has some is
   * dispatched with the `context-tools` capability and `contextSources: true`, and so only on a worker that lists `task.contextSources.v1`. Absent: no stage has sources.
   */
  contextSources?: { stageHasSources(task: { project: string }, mode: string): Promise<boolean> };
  /**
   * Told, best effort, after a task ended (closed, or completed by its merge) and its machines and allowances given back (what a task kept only for its own lifetime, such as live-only source text, goes now). Never fails the close.
   * A host that delivers over a network answers `"pending"` when the notice did not get through (and is not an error): the end is then sent again by `reconcileTaskEnds`.
   */
  taskEnded?: (event: { orgId: OrgId; taskId: string }) => Promise<void | "pending">;
  /** How long (seconds) a worker machine may be lost or unhealthy before the operation running on it is ended INTERRUPTED (`sweepLostRuns`). Default `RUN_LOST_GRACE_SECONDS`. */
  runLostGraceSeconds?: number;
  now?: () => Date;
  newId?: () => string;
  log?: (entry: Record<string, unknown>) => void;
  prompts?: StepPrompts;
  /**
   * The document a planning run is asked to write: a structured plan (claims with evidence, decisions, checks; Cloud's format, the default) or the Markdown plan an older worker takes. A structured
   * answer is read, judged and stored by `core/plan`; a Markdown one is kept as the worker wrote it.
   */
  planFormat?: "structured" | "markdown";
  /** Whether a plan the planner wrote is held to Rovara's own checks before the owner sees it, and an unreadable one sent back once (Cloud's `planSelfCheck`). Default on. */
  planSelfCheck?: boolean;
  /**
   * A read-only view of a repository's CI definition (its workflow files), when the install's code host can give one: the checks the CI requires then join a coding plan's proposed checks. The CodeHost
   * port has file reads but no directory listing, so a host that cannot list leaves this out and the plan's checks stay as the planner proposed them.
   */
  ciDefinitionReader?: (repository: { name: string; path: string; url: string }) => Promise<CiDefinitionReader | undefined>;
  /** Whether a coding plan is read by a second step before a person sees it (the plan check). Default on. */
  planCheck?: boolean;
  /** The model the install runs its steps on (every step runs on it, so the plan check says the same model checked the plan). Absent: the critique records it as unknown. */
  installModel?: () => Promise<ModelIdentifier | undefined>;
  /**
   * Called once after a structured plan that cites code was committed: reads the cited code (through the code host of each repository) and attaches it beside the plan. Best effort; never throws into the flow.
   * Absent: the plan page shows the citations as they are.
   */
  afterPlanStored?: (input: { task: TaskRecord; workflow: WorkflowSnapshot; artifactId: string; artifactSha256: string; plan: PlanDocument; prefix: string }) => Promise<void>;
  /** Environment every worker machine of this install is started with (lane L9-wire: where the model proxy is). Never a secret. */
  machineEnvironment?: Readonly<Record<string, string>>;
  /** Lane L10: reads the documents workers saved (the approved plan the coding step is given, the plan the reviewers are shown). */
  artifacts?: ArtifactReader;
  /** Immutable PR feedback evidence, supplied by both host roots. This is an adapter dependency, never a feature switch. */
  feedbackArtifacts?: Pick<ObjectStorage, "put" | "get">;
  /**
   * Lane L10, Rovara's own fixing of a block (the owner's rule: a code fault is sent back to coding by itself at most twice, one hiccup of the checks is retried once, anything unclear is asked
   * about). `capUsd` bounds what automatic rounds may add to a task whose spend is known; `taskSpendUsd` says what it is (undefined: nothing is priced, which Code treats as 0 so the
   * count limits alone bound the rounds, and a Cloud install that cannot read it fills this with a function that throws, which asks the owner instead; the hosted roots fill it with `core-host/company-task-spend.ts`, which never answers undefined: anything not known to be complete, including a run whose usage is not booked yet, throws).
   */
  autofix?: { enabled?: boolean; capUsd?: number; roundEstimateUsd?: number };
  /** DEC 350: fresh company-day dollar room for this fitted automatic round, including its own current-day hold once. A refusal or unreadable result asks the owner. Absent only on installs without a day allowance (laptop). Does not authorize or reserve model calls. */
  autofixDayBudgetHasRoom?: (task: TaskRecord, roundEstimateUsd: number) => Promise<boolean>;
  taskSpendUsd?: (taskId: string) => Promise<number | undefined>;
  /**
   * L4-TA6: the cap this task is held to RIGHT NOW, in dollars: the very value the install's own money checks enforce (hosted: `taskCapOf`, the install's task cap lowered to the project's own per-task limit, the figure
   * Admission, the per-run stop and the owner's round read; laptop: `taskLimitUsd`, the planning allowance plus the plan's run limit, the figure the round cap reads). Automatic fixing holds its rounds to
   * this (`min(this, autofix.capUsd)`), never to a larger default, so it cannot keep sending work back until Admission stops the round with a spending-limit refusal. Throws, answers undefined or a number that is not a
   * finite non-negative one: the cap is unknown, and the owner is asked (the same as an unknown spend). Absent: this install holds no per-task limit (a laptop with `ROVARA_RUN_LIMIT=0`), and `autofix.capUsd` (default 15) is the only cap.
   */
  taskCapUsd?: (task: TaskRecord) => Promise<number | undefined>;
  /**
   * LIMIT-001: the limit this task is held to and what it has spent, in micro-dollars, for the worker's check BEFORE every model call (the model-access answer carries it beside the key): the same cap as `taskCapUsd`
   * (`project` says it is the project's own per-task limit) and the task's booked spend. Throws or answers undefined when either cannot be read: the answer then carries no limit, and the call is left to the gateway and the
   * per-run stop. Absent: no limit is stated.
   */
  taskLimitFigures?: (task: TaskRecord) => Promise<{ capMicros: number; spentMicros: number; project: boolean } | undefined>;
  /**
   * Decision 70(c): how far Rovara may act on its own for this task NOW (the stricter of the task's frozen recipe and the company's limit), read again where a merged base's checks would be re-run by themselves and
   * before the reviews that follow. `suggest` asks the owner instead; `unreadable` and `noCompany` say why a `suggest` is not the owner's setting, so the ask is true. Absent: `suggest` (nothing is re-run by
   * itself) and the reviews are never stopped; an install that lets its owner's machine act on its own says so here (`rovara up` answers `prepare`, as merge tracking does).
   */
  autonomy?: (task: TaskRecord) => Promise<{ autonomy: Autonomy; unreadable?: true; noCompany?: true }>;
  /** PR-SYNC-3b: the files the project lists for regeneration (its code settings, `regenerateLockfiles`). Absent, or a read that fails: none, so a conflict in a lockfile goes to the fix round as before. */
  lockfileRegeneration?: (task: TaskRecord) => Promise<readonly LockfileRegenerationEntry[]>;
  /** "Test the tests": the project's setting (its code settings' `mutationCheck`). Absent, or a read that fails: Auto, the default (a setting that cannot be read never turns the check off). */
  mutationCheck?: (task: Pick<TaskRecord, "project">) => Promise<MutationCheckSetting>;
  /** Lane L10: records a milestone ("fixing", "stuck") in the transaction of the change that caused it. Absent: none is recorded (the workflow change still is). */
  milestones?: CodeMilestones;
  /**
   * The task log's hook (`core/task-log/hooks.ts`): told after a change that wrote log entries in its own transaction is committed (the answers to Understand's questions, the questions it asked), so the surfaces that draw the log
   * catch up. Absent: nothing is told; the entries are written all the same.
   */
  taskLog?: Pick<TaskLogHooks, "changed">;
  /**
   * Lane L12: keeps the evidence of a run whose checks were just recorded for a candidate (the proof page and the pull request read it). Informational: called best effort after the verification is recorded, and
   * a fault or a slow store changes nothing about the task. Absent: no evidence is kept. `dropBrowserUploadOnly`: the run's checks were not recorded (a coding run whose application checks were queued instead), so nothing is kept; only the run's browser-evidence hand-off is removed now.
   */
  keepEvidence?: (input: { task: TaskRecord; operation: OperationRecord; workflow: WorkflowSnapshot; candidateDigest: string; checks: readonly CheckEntry[]; dropBrowserUploadOnly?: true; browserNotRun?: BrowserEvidenceNotRunReason; ledger?: LedgerKeepInput }) => Promise<unknown>;
  /**
   * The evidence pack kept for exactly this code of this task (its per-check outcomes, test counts and failing tests), for the review's summary of what the checks showed. Read only, best effort: absent, or no pack, and the review is
   * told the checks' names and outcomes the workflow recorded instead.
   */
  reviewEvidence?: (task: TaskRecord, candidateDigest: string) => Promise<EvidencePack | undefined>;
  /**
   * TE-H1 stage 3: the browser evidence Rovara took of the changed pages of exactly this code (per page: before and after taken or why not, console errors before and after, and a few masked pictures), for the review. A deliberate
   * read of the pack's `visual` check, which the summary above leaves out; evidence of how a page looked, never a check or proof. Read only, best effort: absent, or none taken, and the review is given nothing about pages.
   */
  reviewBrowserEvidence?: (task: TaskRecord, candidateDigest: string) => Promise<ReviewBrowserEvidence | undefined>;
  /**
   * Plan-checked test changes: the evidence pack kept for a task's code (its tests' ids before and after), read right after `keepEvidence`. A test that ran before and is not in the new report is a change to an existing test. Informational:
   * a fault or an absent pack leaves the judgement to the diff alone. Absent: no pack is read.
   */
  evidencePackOf?: (task: Pick<TaskRecord, "ownerKey" | "workspaceId" | "taskId">, candidateDigest: string) => Promise<EvidencePack | undefined>;
  /**
   * TE-C6 (behind `ROVARA_FLAKY_RERUN`): the failed checks of a run that may be recorded as passed because every test that failed in them passed on the worker's one rerun, with those tests' ids, and the base's flaky set
   * (undefined when it is not known: then no test is flaky on the base). Read BEFORE the verification is recorded; a fault, a missing answer or an empty one changes nothing (the check stays failed). Absent: nothing is excused.
   */
  flakyChecks?: (input: { task: TaskRecord; operation: OperationRecord; candidateDigest: string; checks: readonly CheckEntry[] }) => Promise<{ byCheck: ReadonlyMap<string, readonly string[]>; baseFlaky: readonly string[] | undefined } | undefined>;
  /**
   * Rung 3: set by a host whose delivery withholds the signed-in checks guidance from a worker that has no signed-in runner (hosted EC2 delivery: `task.signedInRunner.v1`). Then, and only then, the coding planner is asked for `signedInChecks`
   * (when the profile also has a sign-in path). Absent: the planner is never asked, because nothing would take that guidance away from a worker that cannot run it.
   */
  signedInChecksPerWorker?: boolean;
  /**
   * BVW2: set by a host whose delivery withholds the signed-in measure checks guidance from a worker that does not list `task.signedInMeasures.v1` (hosted EC2 delivery). The planner is asked for `signedInMeasures` only with this, the signed-in checks
   * and the measure checks. Absent: never asked.
   */
  signedInMeasuresPerWorker?: boolean;
  /**
   * BV3: set by a host whose workers' executor evaluates measure checks (`PAGE_MEASURES_FEATURE`) and whose dispatch sends a plan's `pageMeasures` to them. Then, and only then, a coding planner of a project whose app starts is
   * also asked for `pageMeasures` (typed browser assertions). Absent: never asked, so styling stays `noCheck` "appearance" and no plan carries a check nothing would run.
   */
  pageMeasuresPerWorker?: boolean;
  /**
   * TE-H1 browser evidence (DEC 241), on a laptop and on a hosted company (core-host/hosted-browser-evidence.ts). `recipe`: the project's recipe from the owner's own settings, or undefined for off; it is read fail-closed, so anything
   * unreadable is off. A rerun of the checks that carries it asks the worker for before and after screenshots of the changed pages. `linesOf`: the text lines the pull request description adds about them (never an image).
   * Absent: nothing is asked, and the description is exactly what it was.
   */
  browserEvidence?: {
    /** `context.plan`: the task's approved plan, when it is read (N3: the pages its requirements name, for a recipe derived from the project's verified profile). */
    recipe(task: TaskRecord, context?: { plan?: PlanDocument | undefined }): Promise<BrowserEvidenceRecipe | undefined>;
    /** N3: the fixed reason the task's browser proof could not be tried (`app_not_started`: the project has an app and no proven start), or undefined. Asked only when no recipe was sent. Never a setting to ask for. */
    couldntCheck?(task: TaskRecord, context?: { plan?: PlanDocument | undefined }): Promise<BrowserEvidenceNotRunReason | undefined>;
    linesOf(task: TaskRecord, candidateDigest: string): Promise<readonly string[]>;
    /** Rung 2: the verdicts of the plan's page assertions on exactly this code (ids and results only), or undefined when the run took none. A fault is no answer. Read only. */
    pageAssertionsOf?(task: TaskRecord, candidateDigest: string, pageChecksDigest: string | undefined): Promise<readonly BrowserEvidenceAssertionRow[] | undefined>;
    /** The pictures of exactly this code's pack as the proof record carries them (one per page the browser run showed, addressed `evidence:<sha256>`), or none. A fault is no answer. Read only. */
    picturesOf?(task: TaskRecord, candidateDigest: string): Promise<readonly ProofPictureInput[]>;
    /** PCV: the pictures of exactly this code's pack taken after each measure visit's steps, at its screen size (`ProofContext.statePictures`), for the picture check only; none when there are none. A fault is no answer. Read only. */
    statePicturesOf?(task: TaskRecord, candidateDigest: string): Promise<readonly ProofStatePicture[]>;
    /** BV9: the bytes of one picture (a JPEG) of exactly this code's pack, by its SHA-256, for the picture check; undefined when the pack does not name it or it cannot be read. A fault is no answer. Read only. */
    pictureBytesOf?(task: TaskRecord, candidateDigest: string, sha256: string): Promise<Uint8Array | undefined>;
    /** The fixed reason the pack of exactly this code says its browser proof took no picture (`app_not_started`, `no_page_to_open`, ...), or undefined when it took some or says nothing. A fault is no answer. Read only. */
    notRunOf?(task: TaskRecord, candidateDigest: string): Promise<BrowserEvidenceNotRunReason | undefined>;
    /** ONE-PROOF-PATH P1: the ledger kept for exactly this code (one row per planned check: ran, or could not run and why), or undefined when none was kept (an older keeper, another code). A fault is no answer. Read only. */
    ledgerOf?(task: TaskRecord, candidateDigest: string): Promise<ProofLedgerRecord | undefined>;
    /** BV: the measure run (typed sides only) on exactly this code and exactly the measure checks with this digest, under the default measure policy, or undefined when the run kept none for them. A fault is no answer. Read only. */
    pageMeasureRunOf?(task: TaskRecord, candidateDigest: string, pageMeasuresDigest: string | undefined): Promise<PageMeasureRun | undefined>;
    /** Rung 3: the signed-in units' rows (verdicts only) on exactly this code and exactly the signed-in checks with this digest, or undefined when the run kept none for them. A fault is no answer. Read only. */
    signedInRowsOf?(task: TaskRecord, candidateDigest: string, signedInChecksDigest: string | undefined): Promise<readonly SignedInUnitRow[] | undefined>;
    /** BVW2: the signed-in measure units' rows (typed sides only) on exactly this code and exactly the signed-in measure checks with this digest, or undefined when the run kept none for them. A fault is no answer. Read only. */
    signedInMeasureRowsOf?(task: TaskRecord, candidateDigest: string, measuresDigest: string | undefined): Promise<readonly SignedInMeasureUnitRow[] | undefined>;
    /** Rung 3: the project's verified app and what the scan read of its sign-in (names only), or undefined when the profile has no app whose start was verified. Asked only for a plan with signed-in checks. */
    signedInApp?(task: TaskRecord): Promise<SignedInDispatchApp | undefined>;
  };
  /** The design review stage. Absent: no task enters it. */
  designReview?: DesignReviewSteps;
  /**
   * The browser and API checks (E2E): what a finished round is verified with (the stored admission and evidence, and the install's authority over the owner, the project, the source and the runtime).
   * Absent: a task that needs the checks cannot have a round verified, so it stays at the checks and never passes them.
   */
  e2e?: E2EVerificationDeps;
  /** Internal application-round ports, composed as one group; signature only until the hosted wiring is integrated. */
  applicationE2E?: ApplicationE2ESeams;
  /** Lane L10: the steps after the plan is approved. `createTaskFlow` fills it with the build step when absent. */
  buildSteps?: BuildSteps;
  /**
   * A person's open-task place was given back (a task ended or was closed): start the oldest task they have queued, when there is room. Set by `createTaskFlow` on the object given, so every holder sees it. Best effort: it never throws, and a
   * queued task that is not started now is started by the next release or the next start.
   */
  afterPlaceFreed?: (charge: WorkspaceCharge) => Promise<void>;
  /**
   * The host is told when a person's task is queued, when it started from the queue (the notice "Your queued task started") and when it was stopped instead of started (with the reason). Best effort: a failure here changes nothing.
   */
  queueNotice?: (event: { kind: "queued" | "started" | "stopped"; task: TaskRecord; reason?: string }) => void | Promise<void>;
  /**
   * Lane L9a / L9-wire: the model a task step calls, through the install's model proxy (the worker holds no key). The route is what the worker is told (`modelRoute`); the capability it
   * gets lists the `model-access` action. Undefined from `route()`: no provider key is set up, and the step gets neither (the worker then has no model access and fails with its own reason).
   */
  modelAccess?: { route(): Promise<InvocationModelRoute | undefined> };
  /**
   * NETWORK-B slice 2 (round 2, F4b; AI-STORES V3-4 round 4: asked for the invocation's project): the hosts of the customer's own AI addresses (the project's own address and the company's Coding AI address). No sandbox may reach them in any phase (model calls go through Rovara's own AI route; a script must not spend through the company's gateway outside Rovara's controls). Absent: the company has none stored
   * (no store of them exists yet; the seam is here so the policy carries them the day one does). A reader that throws makes the Get ready invocation restricted, never open without them.
   */
  companyModelGatewayHosts?: (project: string) => Promise<readonly string[]>;
  /**
   * The model gateway's https origin (the install's `ROVARA_CORE_MODEL_GATEWAY_URL`, already checked), set by the dispatcher only where the gateway is configured. A task step that carries an `evalRequest` and goes to a worker that lists
   * EVAL_GATEWAY_FEATURE is sent it as `evalGatewayUrl`, so the hosted worker can bind the final-check eval with no setting of its own. Absent (a laptop, no gateway): nothing is sent and the eval reads "not connected", exactly as before.
   */
  evalGatewayUrl?: string;
  /**
   * AI behaviour checks: what the broker learns of the project's OWN AI source for a verification run (Cloud's store of the project's keys; never a key or an address): the product row the app's calls go to, the whole-stage hold made from the
   * approved plan's digest and the project's budget, and the judges the task's own model routes offer. `"no_key"`: the project has no AI source connected ("Couldn't check: no AI key is connected"). Absent or undefined: not connected. Never throws a refusal.
   * `spentMicros` (review 2134): what this task's earlier runs of the same checks already spent; the hold (and its signed claim) is NET of it, never more than what is left of the task's prompt-check cap.
   */
  promptChecksAccess?(task: TaskRecord, input: { digest: string; spentMicros?: number }): Promise<PromptChecksAccess | "no_key" | undefined> | PromptChecksAccess | "no_key" | undefined;
  /**
   * The company's engine model check, asked once before any refusal audit, admission or task write. Hosted starts also check signed-price readiness here, before marking the company in use.
   * A thrown readiness fault writes nothing; a returned refusal uses the existing refusal audit. Undefined lets the start go on. Absent: no check, exactly as before.
   */
  startModelCheck?: () => Promise<AgentXError | undefined>;
  /** Marks the company as holding core tasks (what `startModelCheck` also does when it passes). A Get ready session whose model check is refused still starts, so it calls this itself. Absent: nothing to mark. */
  markInUse?: () => Promise<void>;
  /**
   * The install's per-step model rule: the model each workflow step runs on, chosen as the step is handed to a worker and kept on the operation. Absent: every step runs on `modelAccess`'s one model, as before.
   * Where it answers, its route replaces `modelAccess.route()` for that step (the worker is told that route, and the model proxy's grant names it).
   * PCV review: `offers` says whether the company may use a model and its account offers it now; absent, it is not known, and the picture check never moves to a model it cannot check.
   */
  stepModels?: Pick<ModelSelectionService, "choose"> & Partial<Pick<ModelSelectionService, "offers">>;
  /**
   * Whether the model gateway quotes a price for a model ("quoted"), has no price for it ("not_priced"), or could not be asked just now ("read_failed"), so what a call on it costs can be bounded against a task's limit. A person's change of a
   * task's model is refused unless the model is quoted: for "not_priced" with words that say choose another model, for "read_failed" with words that say try again. Absent: this install does not price calls at a gateway, and nothing is refused for it.
   */
  modelQuoted?: (model: ModelIdentifier) => Promise<"quoted" | "not_priced" | "read_failed">;
  /** Called once after a task was closed (its machine and allowances went back): the install records what the run cost, for the estimates of the next runs. Never throws into the close. */
  onTaskClosed?: (task: TaskRecord, closedAt: string) => Promise<void>;
  /** The record of models a call to which was refused: told when a step fails for its model, so the next choice leaves it out. Absent: nothing is learned. */
  usableModels?: UsableModels;
  /** The model aliases an operation's calls went out on, from the model proxy (the second opinion counts only when its model was really called). Present: an operation the proxy saw no call for has an empty answer. Absent: the install cannot tell. */
  modelCalls?: (operationId: string) => ReadonlySet<string> | undefined;
  /** Called once an operation reached a terminal status (the model proxy frees its tokens and spend record). Never throws into the flow. */
  onOperationEnded?: (operationId: string) => void;
  /** The outside places a task's session follows, read when a pull request's description is made (the ticket a task started from is closed by the pull request that fixes it). A read that fails leaves the line out; the next rewrite adds it. */
  sessionBindings?: SessionBindingsReader;
  /**
   * Second review by another AI company: asked when the REVIEW step starts (does this review carry a second reviewer?) and when it ends (what is the opinion of this code?). Absent: no second review, the
   * review is exactly what it was. It only ADDS an opinion beside the reviews; it never changes what the first reviews decide, except that an `on` opinion that blocks holds the step.
   */
  secondReview?: Pick<SecondReview, "prepare" | "opinionOf" | "prLines" | "mergeWait" | "operationEnded" | "releaseHold"> & Partial<Pick<SecondReview, "prStatus">>;
  /**
   * A Get ready run that waited in the person's line is started (owner decision 8, 2026-12-15): the host starts it as the setup run does (its own access rule, audit row and kept rows), from what the line entry kept (`setup`, a
   * `QueuedSetupRun`). Set by the host that serves Get ready; absent: a queued Get ready run is stopped with the reason in words, never started.
   */
  queuedSetupStart?: (caller: TaskStartCaller, value: unknown, run: { fromQueue: QueuedStart; setup: JsonValue }) => Promise<unknown>;
  /** Lane L9-wire: called once per start, before the transaction is built. Its items join the start's transaction. */
  startExtras?: (input: StartExtrasInput) => StartExtras;
  /**
   * Called once per start, with the repositories that have no saved setup: reads them where a code host is held (the broker), so the preparation, which is sent from the dispatcher that holds none, can run the install lines of that
   * read (`warmInstallScans`). Best effort and bounded; it never throws and a start never fails for it. Absent: nothing is read at the start.
   */
  readRepositoriesAtStart?: (project: string, definition: { repositories: readonly unknown[] }, environment: Pick<EnvironmentUse, "pins">) => Promise<void>;
  /**
   * Lead 4, slice A4: write work events (`work-events/flow-events.ts`) in the transactions of the flow's own workflow changes, so the cost report can split a task's time into working and waiting and count send-backs.
   * Only `true` writes them (the core host turns it on); absent or false: every transaction is exactly what it was. A failure to make an event never fails a step.
   */
  workEvents?: boolean;
  /** FX3 item 7: a lower bound of parked volumes for ONE named company, set on a beta install only (`parkedVolumesTestBoundOf`). Absent: every company keeps `PARKED_VOLUMES_MAX`. */
  parkedVolumesTestBound?: { companyId: string; bound: number } | undefined;
  /**
   * The project's approved test environment, as the flow uses it: a starting task pins the newest usable revision, and a coding or verification run is told the plan of the revision it pinned (its checks, selection,
   * budget and dependencies). Absent: no task uses an environment and every payload is what it was.
   */
  testEnvironment?: TaskTestEnvironment;
  /** The company's rules and the project's How we work, put in front of every step that reads them. Absent: no block (the step is exactly what it was before). */
  standingInstructions?: StandingInstructionsSeam;
  /** Whether a message to a running step is handed to the worker as it is sent (the kill switch, default on). Off: a message is a note, read by the next step. */
  liveSteer?: boolean;
  /** Whether the planning, understanding and coding steps read the people's notes (the flip-back setting, default on). Off: notes are saved and no step reads them. */
  stepNotes?: boolean;
  /** Told when a step started with the people's messages in its prompt: those messages are now read by Rovara (`seenAt` is set). The host posts the receipts of Slack and Linear messages here. Never needed for the website, which reads the state. A failure is swallowed. */
  onNotesSeen?: (taskId: string, notes: readonly Pick<AppNote, "messageId" | "channel" | "replyRef">[]) => Promise<void>;
  /**
   * The "Lessons used" section of the description of the task's pull request in one repository: what the task was given and, where that repository's readers may read it, which lessons. `undefined`: no section. Absent: the
   * install has no lessons, and the description says so.
   */
  lessonsUsed?: (task: { taskId: string; project: string; startingRevision: number }, repositoryId: string) => Promise<LessonsUsedSection | undefined>;
  /**
   * MR3b: the lines about the order a task's pull requests merge in (and what happened when one was merged ahead of the one it depends on), for the pull request descriptions and the task page (`mergeOrderLinesOfTask`).
   * `undefined`, or an empty answer: the descriptions and the page are exactly what they were. Never throws into the flow (a read that fails leaves the lines out).
   */
  mergeOrderLines?: (task: TaskRecord, repositoryId?: string) => Promise<readonly string[]>;
  /**
   * MR4 (TE-R4): what the task page says about a pull request whose own CI is failing while a repository it depends on has not merged (`ciWaitLinesOfTask`): that CI tests the repository alone, and Rovara is not trying to fix the failure
   * before then. `undefined`, or an empty answer: the page is exactly what it was. Never throws into the flow.
   */
  ciWaitLines?: (task: TaskRecord, repositoryId: string) => Promise<readonly string[]>;
  /**
   * The lessons a step is given: asked when the step's invocation is built, only for a task step. `features` are the worker's. The answer is the worker's `learnedContext` or none; it never throws into the dispatch, and a slow
   * answer is none (the step then runs as it would without lessons). Absent: no step is given a lesson.
   * Lead 4 L4-AK2: for a worker that lists "task.knowledgeContext.v1" the answer may also carry the `knowledgeContext` (facts, skill names, the "more" line, the look-up's pull set), and a fix round passes the correction's
   * words in `fix` so the lessons are picked again by them (ranking only).
   */
  learned?: (input: { workspaceId: string; operationId: string; workflowMode: string | undefined; features: readonly string[]; fix?: { text: string } | undefined }) => Promise<{ learnedContext?: LearnedContext; knowledgeContext?: KnowledgeContext; /** Lead 4 L4-AK3: the project's live Rovara skills for a plan or build step (absent: none). */ rovaraSkills?: RovaraSkillFile[] }>;
  /**
   * The project wiki a step is given (lead 4 A1): asked when the step's invocation is built, only for a task step whose worker lists "task.wikiContext.v1". The caller passes the task's OWN project (from the
   * workspace record), its task id and the repositories of the revision it runs on; the answer is the worker's `wikiContext` or none, built from the company's wiki as it is at that moment. It never throws into the
   * dispatch, and a slow answer is none (the step then runs as it would without the wiki). Absent: no step is given the wiki.
   */
  wiki?: (input: { companyId: string; project: string; taskId: string; operationId: string; workflowMode: string | undefined; repositories: readonly string[] }) => Promise<{ wikiContext?: WikiContext }>;
  /**
   * Learn on send-back: told after a PERSON's send-back of the task to coding is committed (the owner's send-back action calls it, best effort, after its own write). The lessons host queues one reflection of ids so the
   * correction can help the next task while this one is open; it reads the task itself (company, the send-back's words, the switch and the project's mode), so the caller passes only the task's id. It never throws into the
   * action. Absent: the install has no lessons, and the send-back is learned from only when the task ends.
   */
  lessonsSentBack?: (taskId: string) => Promise<void>;
  /**
   * Wiki build (W3b): told after a wiki build run's task ended and its end word was written (by the worker's own last answer, a Stop, or the operation's end), so the wiki store's build record can say how it ended.
   * Best effort: it never throws into the flow. Absent: the build record keeps what the last page report wrote.
   */
  wikiBuildEnded?: (scope: { orgId: string; project: string; taskId: string }) => Promise<void>;
  /**
   * A wiki build run ended `code_moved` (its preparation found the commit it was pinned to gone from the default branch): takes ONE fresh snapshot and starts the run again over the new pins, answering the new run's task id (core/wiki-build
   * `resnapshotWikiBuild`). Absent (the dispatcher, which has no code host) or failing: the run stays ended `code_moved` and the next Build or Continue pins again.
   */
  wikiBuildResnapshot?: (run: { project: string; taskId: string }) => Promise<string | undefined>;
  /**
   * The lighter flow, install-wide: a change whose plan is estimated exactly small skips its planning steps (plan check, design review, the requirements, design and plan approvals) and gets, after each push, the
   * reviewer's fixed questions and the quick checks of what it touched; one that grows after the build stops and gets the grown tier's reviews on its current head before it can merge. Off or absent: today's flow.
   * Switching it on needs `tierReviewCall` (construction refuses it without one), and there is no way to switch the reviewer's questions off.
   */
  lighterFlow?: boolean;
  /**
   * The install's model call for the lighter flow's reviewers (the floor's questions, and the reviews of a tier a change grew to), on the model the checking stage's rule picks. Kept whether or not the switch is on:
   * a task that skipped steps owes the questions after the switch went off. Absent: nothing can be asked, so such a task cannot merge.
   */
  tierReviewCall?: TierReviewCall;
  /** Counts each lighter-flow reviewer call against the task's spend (Cloud's S3 wiring). A refusal makes the reviewer unavailable (the change fails closed). Absent: not metered. */
  tierReviewMeter?: TierReviewMeter;
  /**
   * TE2 (E2E-C-R7 INV3): settles the company's held tier review calls (cost not known when they ended) at the gateway's figure for each call's own run, whatever their task's state, within the pass's time
   * (core-host/tier-review-estimate.ts `sweepHeldReviewCalls`). The tier-checks pass runs it every minute, so the last held call of a task that closed, merged or ended is settled too. Never throws. Absent: nothing to settle.
   */
  tierReviewSettleHeld?: (maxMs: number) => Promise<{ settled: number; waiting: number; complete: boolean }>;
  /**
   * OP 1228: whether a review on this model is sent a reply format. A format's first use can take about 90 seconds to compile, longer than the publication's function lives, so the publication leaves such a model's reviews to the
   * review pass (`publish.ts` `judgeRiskAtOnce`). Absent: no model is sent one.
   * OP 1229: with `now`, whether one would be sent at this moment: no while the model's format is paused or the model cannot be named, so the caller gives the plain call the time a plain call has.
   */
  tierReviewTakesFormat?: (model: ModelSelection | undefined, options?: { now?: true }) => Promise<boolean>;
}

export const DEFAULT_DISPATCH_QUEUE = "task-dispatch";
export const DEFAULT_LIMITS = { member: 10, organization: 100 } as const;
