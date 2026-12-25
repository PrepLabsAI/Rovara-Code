import { checkedCandidate } from "./checked-candidate.js";
import { queuedAnswer } from "../core/task-flow/routes.js";
import { MEMBERSHIP_READ_FAILED_WORDS, orIfNotMembershipFailure, rethrowMembershipReadFailure } from "../core/membership-read.js";
import { feedbackOwner, mayRetryPrFeedback } from "../core/pr-feedback/decide.js";
import { withRequestReadMemo } from "../core/request-read-memo.js";
import { isPrFeedbackPath, type createPrFeedbackRoutes } from "./pr-feedback-routes.js";
import { committedResponse } from "../core/task-flow/committed-response.js";
import type { EvidenceView, ProofSummary, TaskView, TaskViewCore, TaskViewMergeApproval, WorkflowDecisionRequest } from "@agentx/contracts";
import { parityTaskRoute, routeParityTask } from "./parity-task-routes.js";
import { readTaskPlanDocument } from "../aws/task-plan-document.js";
import { textReaderOf } from "../core/build-step/plan-input.js";
import { routeNotServed, errorBody, type PlanCardView, PullRequestResultSchema, openAskOf, rowStandingOf, parseTaskMoneyV1, TASK_MESSAGE_MAX_CHARS, WorkflowResolveFindingsInputSchema, type WorkflowSnapshot } from "@agentx/contracts";
import { mayMessage, postTaskMessage, readTaskMessages, requireMessageStanding } from "./app/task-message.js";
import { taskNotFound } from "../core/task-flow/access.js";
import type { OperationRecord } from "../core/task-flow/records.js";
import { startManualPublication } from "../core/task-flow/manual-publication.js";
import { shareTask } from "../core/task-flow/share.js";
import { parsePreviewRequestV2, restrictPreviewV2 } from "@agentx/contracts";
import { startEstimates, type PreviewContext } from "../core/cost/start-estimates.js";
import { readTaskMoneyFigures } from "../core/cost/task-money.js";
import type { TaskMoneyV1 } from "@agentx/contracts";
// Engine host (lane E2): the core's own handlers, mounted on the deployed developer API (every new task of a member company starts on the core: #1275).
//
// The controller decided that, once the host is deployed, these answers come from the core itself, not from adapters on the old broker:
//   - sessions (`/v1/app/sessions...`): a session's read (the task view with its evidence), the understanding answers (`POST .../answers`), stop, retry, follow;
//   - a task's read (`GET /v1/dev/tasks/<id>`), whose view carries the evidence kept for its checked code;
//   - a task's proof index (`GET /v1/dev/tasks/<id>/evidence`, Cloud's Proof tab): the task read's own rule, then the items the proof page shows for the current code and its failing tests (at most ten);
//   - a task's START (`POST /v1/dev/tasks`), for a member of a company (always the core). A person with no member company
//     gets `undefined`: the old broker starts the task exactly as before (lane E2 step 6; until the spec 056 workflow is removed, #1274). A membership read that fails refuses (the sign-in refusal), never falls back;
//   - decision cards (`/v1/app/decisions`): the list, through the deployment's sources (each checks the caller's live authority). Acting on a card (approve, reject, request changes,
//     evidence-opened) needs the signed-in person's live authority, checked by the performer (DEC 254zzz73: there is no step-up);
//   - the owner's moves on a task already running (DECISIONS 198): `POST /v1/dev/tasks/<id>/workflow/send-back`, `.../workflow/review-findings` and `.../continue`, with the
//     old workflow routes' request and answer (`{ task }`), so Cloud's Send back and Accept findings work for a task of either engine. Served only when the deployment wires the money
//     cap per round (`taskActions.roundCap`) AND the company's owner rule (`TaskAccess.ownerActing` on the runtime's access): without that seam the flow would use Code's laptop rule
//     (the install's owner role), which a hosted company never uses for who owns a task;
//   - the company's agent directory (`GET /v1/app/agents`, lead 4 L4-MF3): read only, for a LIVE company owner or administrator only (agent-directory-routes.ts);
//   - how we work (`GET /v1/app/projects/<p>/how-we-work`, `.../playbook`): read only, for a person the company lets read that project, or a live company owner or admin for a project of their company (L4-PB, DEC 254zzj);
//   - the project's test environment (`GET /v1/app/projects/<p>/test-environment`, DEC 254z-amend3): read only, the laptop's own state answer (`testEnvironmentView`, as local/app/test-environment.ts serves it)
//     from the company's records, with whether test services are on and, when the host cannot run them, why ("Test services not available here: ..."), and the catalog they would use. Same rule as how we work:
//     for a person the company lets read that project, or a live company owner or admin for a project of their company (L4-B3c); proposing and approving are not on the core here (no hosted approval path for a test environment yet);
//   - approving that environment (`POST /v1/app/projects/<p>/test-environment/approve`, L4-B3b): the person's right to read the project, then the risk-based approver rule (a company owner or admin, or
//     the project's maintainer for low and medium risk; high risk a company owner or admin only), read live again inside the decision, with the approvers point's own proof; served only where the deployment wires it;
//   - the project's saved environment image (`GET /v1/app/projects/<p>/environment-image`, L4-MF1): read only, the Environment panel's own view (`savedEnvPanel`, fixed words, counts and times) from the company's
//     saved-environment row for that project, for a person the company lets read that project (any project role; `canReset` is always false here). Saved environments are off on a hosted install until the
//     install switch is on: then it answers a plain 404 "Saved environments are off for this install", never made-up data. Reset and the setting are not on the core here;
//   - a project's ticket-sharing settings (`/v1/app/projects/<p>/intake/updates`, audit gap 11b): the laptop's GET and PUT, any project role reads, a live company owner or admin or the project's administrator changes (ticket-updates-routes.ts);
//   - script tokens (`/v1/app/script-tokens...`): list and revoke; MAKING one needs a live company owner/admin role and the Rovara website's own client (DEC 254zzz73: no step-up; DEC 254zzz91: website only). A token's own requests are not accepted
//     here either (the broker's sign-in decides that).
//
// Rules:
//   - Off (the default) is byte-identical: `route` answers `undefined` for every request without reading anything, and the old broker answers as before.
//   - A path this module does not own is `undefined` too; `/v1/local/*` (the laptop's page routes) is never served.
//   - The caller's company comes from MEMBERSHIP (`companyOf`, R4's reader), never from a header, a query, a body or a token claim. A reader that throws or answers nothing refuses the
//     call with the sign-in refusal; there is no fallback to the install's company.
//   - A handler the deployment has not wired answers a fixed "not on the core yet" (never a laptop default: the session levels, decision authority and the playbook's code host are the
//     deployment's).
import { AgentXError, ON_THE_WEBSITE_MESSAGE, type TaskPeopleView, OrgRoleSchema, type DeveloperSignInMethod, SavedEnvPanelSchema, agentXError, orgProjectCatalogKey, type AnswerResponse, type AuditSink, type DocumentStore, type ObjectStorage, type OrgId, type OrgRole, type Principal } from "@agentx/contracts";
import type { TaskCaller } from "../core/task-flow/deps.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { loadOwnedTask, readTask, taskViewOf } from "../core/task-flow/reads.js";
import { decideTaskRead, maySeeTaskMoney as roleMaySeeTaskMoney, type TaskRead, type TaskReadDecision, type TaskReadSeams } from "../core/task-flow/read-rule.js";
import { coreTaskRuleOf } from "./task-rule-paths.js";
import { readTaskEvidenceFile, taskEvidenceFileRoute } from "./task-evidence-file-routes.js";
import { routeTaskScreen, taskScreenRoute } from "./task-screen-routes.js";
import { involvedListOptions, listInvolvedTasks, wantsInvolved, type InvolvedRowExtras } from "../core/task-flow/involved.js";
import { FINDINGS_ACCEPT_PEOPLE_ONLY, loadTaskAsFindingsAcceptor, type TaskActionsOptions } from "../core/task-flow/owner-round.js";
import { createTaskActions, type TaskActions } from "../core/task-flow/task-actions.js";
import { PAGE_ROUTE_TICK_FIELD, requireFindingsRules, type Answer, type ApprovalInput } from "../core/task-actions/index.js";
import { CARD_UNAVAILABLE, assembleTaskView, mergeHostHoldOf, mergeNoCiOf, planCardResultOf, planCardViewResultOf, taskRowViewOf, type StandingOptions, type TaskStanding } from "../core/task-view/index.js";
import { costOf as taskCostOf, type TaskViewExtras } from "../core/task-view/view-record.js";
import { acceptedFindingsOf, approvedByOf, decidersSentence, mergeApprovalOf, mergeRowOf, needsOf, servedProofOf, viewOverridesOf, viewStepsOf } from "../core/task-view/view-more.js";
import { overridesOf } from "../core/task-flow/overrides.js";
import { planDeciderOf, type PlanDeciderBasis } from "../core/task-flow/plan-decider.js";
import { TASK_VIEW_PATH, taskViewAnswer } from "./task-view-route.js";
import { TASK_ACTION_DOOR_PATH, taskActionDoorAnswer, type TaskActionDoor } from "./task-action-door.js";
import { stopTaskOnRequest } from "../core/task-flow/stop-request.js";
import { setTaskModelChange } from "../core/task-flow/model-change.js";
import { modelMembersOf, picksOfTask } from "../core/task-flow/model-picks.js";
import { SECURITY_ACCEPT_ON_THE_PAGE } from "../core/task-flow/security-accept.js";
import { FINDINGS_OUT_OF_DATE } from "../core/task-flow/review-findings.js";
import { routeDecisionCards, type DecisionCaller, type DecisionRouteDependencies } from "../core/decisions/routes.js";
import type { SessionMembers } from "../core/sessions/access.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { log as flowLog } from "../core/task-flow/support.js";
import { answerTaskOnRequest, mayAnswerQuestions } from "../core/task-flow/answer-request.js";
import { developerIdOf, taskSessionId } from "../core/sessions/create.js";
import type { PlaybookService } from "../core/playbook/service.js";
import { createScriptToken, listScriptTokens, readScriptToken, scriptTokenStatus, revokeScriptToken, scriptTokensEnabled, type ScriptTokenCaller } from "../core/script-tokens/index.js";
import { SCRIPT_TOKEN_CREATE_ADMIN_ONLY } from "../core/script-tokens/store.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { createSessionRoutes } from "./app/session-routes.js"; import type { createAsk } from "../core/sessions/ask.js"; import { growthFindingsOf } from "../core/task-view/growth-findings.js"; import { INBOX_PATH, createInboxRoutes, inboxAnswer, inboxOwns } from "./inbox-routes.js";
import { createLocalPlaybook } from "./app/playbook.js";
import { isKnownFailingPath, routeKnownFailing } from "./known-failing-routes.js";
import { isProjectRulesPath, routeProjectRules } from "./project-rules-routes.js";
import { taskEvidenceViewOf } from "./task-evidence-view.js";
import { isProjectBrowserEvidencePath, routeProjectBrowserEvidence } from "./project-browser-evidence-routes.js";
import { hostedTestingView, observeHostedBlockedTask } from "./known-failing.js";
import { developerTaskView, readsOwnQueue } from "./app/task-view.js";
import { proofIndexOf } from "./app/proof-index.js";
import { proofCountAwaitsFileList, proofSummaryOfTask, requirementProofOf, taskHasProofRecord } from "../core/build-step/requirement-proof.js";
import { personMergeView, readTaskStandings, type PersonMergeAsk } from "../core/merge/merge-standing.js";
import { hostedBlockedWhy } from "./blocked-why.js";
import { loadEvidencePack } from "../core/proof/evidence-keep.js";
import { hostedEvidenceBlobs } from "./hosted-evidence.js";
import type { CoreHostApp } from "./app.js";
import type { TestEnvDeps } from "../core/test-env/deps.js";
import type { ServiceCatalogSource } from "../core/test-env/dependency-plan.js";
import { testEnvironmentView } from "../core/test-env/local-view.js";
import { readProposal } from "../core/test-env/environment.js";
import { readAutoServices } from "../core/test-env/auto-services.js";
import { testServicesSwitchedOn } from "../core/test-env/test-services-switch.js";
import { savedEnvPanel } from "../core/test-env/saved-env-panel.js";
import { documentSavedEnvStore } from "../core/test-env/saved-env-store.js";
import type { CoreRuntime } from "./core-runtime.js";
import { AGENT_MODELS_PATH, MODEL_POLICY_PATH, MODEL_POLICY_PREVIEW_PATH, agentModelRoute, modelPolicyRoute } from "./agent-model-routes.js";
import type { AgentModelChoice } from "./gateway-model-selection.js";
import { type HostedSetupRunWiring } from "./standing.js";
import { isHostDecidePath, routeHostedHostDecide } from "./host-decide-routes.js";
import { isWikiMapPath, routeHostedWikiMap, type HostedWikiMapWiring } from "./wiki-map-routes.js";
import { scriptTokenRoute } from "../core/script-tokens/authenticate.js";
import { isWikiPath, routeHostedWiki, type HostedWikiWiring } from "./wiki-routes.js";
import { isWikiCorrectionPath, routeHostedWikiCorrections, type HostedWikiCorrectionsWiring } from "./wiki-corrections-routes.js";
import type { HostedTestEnvironmentDecider } from "./hosted-test-environment-decision.js";
import { z } from "zod";
import { isReportPath, routeHostedReport, type HostedReportWiring } from "./report-routes.js";
import { isWikiBuildPath, routeHostedWikiBuild, type HostedWikiBuildWiring } from "./wiki-build-routes.js";
import { isEnvironmentBuildsPath, routeHostedEnvironmentBuilds, type HostedBuildsWiring } from "./environment-builds-routes.js";
import { isEnvironmentScanPath, routeHostedEnvironmentScan } from "./environment-scan-routes.js";
import { isEnvironmentSessionPath, routeHostedEnvironmentSession, type HostedSessionWiring } from "./environment-session-routes.js";
import { hostedAnswerService, isAnswersPath, routeHostedAnswers, type HostedAnswersWiring } from "./answer-routes.js";
import { isStartSuggestPath, routeHostedStartSuggest, type HostedStartSuggestWiring } from "./start-suggest-routes.js";
import { isUpkeepPath, routeHostedUpkeep, type HostedUpkeepWiring } from "./upkeep-routes.js";
import { isEvalCheckPath, routeHostedEvalCheck, type HostedEvalCheckWiring } from "./eval-check-routes.js";
import { isAgentDirectoryPath, routeHostedAgentDirectory } from "./agent-directory-routes.js";
import { isAgentGuardrailsPath, routeHostedAgentGuardrails } from "./agent-guardrails-routes.js";
import { isIdentityLinkingSettingPath, routeHostedIdentityLinkingSetting } from "./identity-linking-setting-routes.js";
import { isDesignReviewCompanyPath, routeHostedDesignReviewCompany } from "./design-review-company-routes.js";
import { isSystemRunsPath, routeHostedSystemRuns } from "./system-runs-routes.js";
import { isWikiAutoDefaultPath, routeHostedWikiAutoDefault } from "./wiki-auto-default-routes.js";
import { isCompanyRecordsPath, routeCompanyRecords } from "./company-records-routes.js";
import type { CompanyRecordsGateway } from "./company-records-gateway.js";
import { isPackageRegistriesPath, routeHostedPackageRegistries, type HostedPackageRegistriesWiring } from "./package-registries-routes.js";
import { isHostedMergePath, routeHostedMerge, type HostedMergeWiring } from "./hosted-merge-routes.js";
import { createTaskActionRoutes, type TaskActionChat } from "./task-action-routes.js";
import type { CompanyAdmin } from "../core/task-actions/types.js";
import { isTicketUpdatesPath, routeHostedTicketUpdates, type HostedTicketUpdatesWiring } from "./ticket-updates-routes.js";
import { isFixtureDocsPath, routeHostedFixtureDocs } from "./fixture-docs-routes.js";
import type { PlanFakeLine } from "../core/task-view/also-approving.js";
import { isProjectSecretsPath, routeHostedProjectSecrets, type HostedProjectSecretsWiring } from "./project-secrets-routes.js";
import { isIntakePath, routeHostedIntake, type HostedIntakeAppWiring } from "./intake-routes.js";
import { roleMay, taskMay } from "../developer/role-may.js";
import { allInOrder, readTimer, timed, type ReadRoute, type ReadTimer } from "./read-timing.js";

async function applicationReadProjection(runtime: CoreRuntime, record: TaskRecord, personId: string) {
  if (record.workflow === undefined) return {};
  const e2e = await runtime.flow.deps.applicationE2E?.results.read({ ...record, workflow: record.workflow }, personId === record.developerId ? "owner" : "viewer");
  return e2e === undefined ? {} : { e2ePresentation: e2e.presentation };
}

/** The paths this module owns. Anything else is the old broker's. */
const SESSIONS = /^\/v1\/app\/sessions(?:\/|$)/u;
const TASK_READ = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})$/u;
/** A core task's proof index (Cloud's `tasks.evidence.list`): the task read's own rule, then what the proof page reads (proof-index.ts). */
const TASK_EVIDENCE = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/evidence$/u;
/** The owner's moves on a task already running (DECISIONS 198), on the old workflow routes' paths. */
const TASK_ACTION = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/(workflow\/send-back|workflow\/review-findings|workflow\/review|pull-requests|share|continue)$/u;
/**
 * DEC 254zzz39 (6): the task owner's "Accept findings" on Rovara's web page (`{ requestId, expectedRevision, candidateDigest, resolutions }` in, as the workflow route; `{ task }` out). The one route that accepts a
 * SECURITY finding on a core task: only the web app's own sign-in client (`webApp`), only for the task's owner (or a People co-owner); the move is then made as the page's (`via: "page"`).
 */
const TASK_PAGE_FINDINGS = /^\/v1\/app\/tasks\/([0-9a-f-]{36})\/review-findings$/u;
/** A person's Stop on a core task, on the old cancel route's path (`{ requestId }` in, `{ task }` out), so Cloud's Stop and the AI tools' cancel stop a task of either engine. */
const TASK_CANCEL = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/cancel$/u;
/** A message to Rovara while it builds (`{ requestId, kind?: "steer", text }` in, `{ message }` out): the task's owner by the company's owner rule, read at Rovara's next step. The same save and delivery Slack and Linear use. */
const TASK_MESSAGES = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/messages$/u;
/** A person's change to the models for one task (`{ mode: "one_job", job, model }`, or `{ clear: true }`, in; `{ task }` out): the task's owner or an admin; read only by the model choice of a later step. */
const TASK_MODEL_CHANGE = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/model-change$/u;
/** Whether a path is the person's change of the models for one task (the core's route only: the old task router has none). */
export const isTaskModelChangePath = (path: string): boolean => TASK_MODEL_CHANGE.test(path);
const TASK_START = "/v1/dev/tasks";
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DECISIONS = /^\/v1\/app\/decisions(?:\/|$)/u;
/** The owner's answers to Understand's questions on a core task (D5: owners only), so Cloud's answer form reaches a hosted core task, which has no session record. `{ task }` out. */
const TASK_ANSWERS = /^\/v1\/dev\/tasks\/([0-9a-f-]{36})\/answers$/u;
const PLAYBOOK = /^\/v1\/app\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/(?:how-we-work|playbook)$/u;
const SCRIPT_TOKENS = /^\/v1\/app\/script-tokens(?:\/([^/]+)\/revoke)?$/u;
const START_ESTIMATES = /^\/v1\/dev\/projects\/([a-z][a-z0-9-]{0,62})\/start-estimates$/u;
const SAVED_ENV_IMAGE = /^\/v1\/app\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/environment-image$/u;
const TEST_ENVIRONMENT = /^\/v1\/app\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/test-environment$/u;
/** L4-B3b: approving the proposal that waits (a POST). */
const TEST_ENVIRONMENT_APPROVE = /^\/v1\/app\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/test-environment\/approve$/u;
/** What the person saw, as the approve route's body (strict: nothing else is read from the client). */
const ApproveTestEnvironmentBodySchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  revision: z.number().int().min(1),
  artifactDigest: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

export const SAVED_ENV_OFF = "Saved environments are off for this install";
export const NOT_ON_THE_CORE_YET = "That is not on the core engine on this install yet.";
export const SIGN_IN_AGAIN = "Sign in again.";
export const NOT_FOR_SCRIPT_TOKENS = "A script token cannot do that.";
export const SESSION_CAP_UNREADABLE = "This install's session limit could not be read, so no token was made. Try again later, or ask whoever runs the install.";
const PROJECT_NOT_FOUND = "project not found";
export const INVOLVED_UNAVAILABLE = "Your involved tasks could not be listed right now. Try again in a moment.";

/** The deployed caller, as the broker's sign-in vouches for it. */
export interface DeployedCaller {
  /** Trusted linked Slack account, never supplied by the request. */
  slackUserId?: string | undefined;
  principal: Principal;
  client?: string | undefined;
  /** Set by the broker's sign-in when the request carries a script token (never from a body). Such a caller reaches task reads and explicitly scoped wiki reads here. */
  scriptToken?: { tokenId: string } | undefined;
  /** How the person signed in (the verified token's `amr`), set by the broker's sign-in and never from a header, a query or a body. Kept on a script token's record. Absent: not known. */
  amr?: DeveloperSignInMethod | undefined;
  /**
   * Set only by the broker's sign-in, from the verified client's registration, for the Rovara web app's own sign-in client (DEC 236h; never the CLI's token, a tool's or another client's). Everything else that reads the wiki
   * is a tool outside Rovara and is held to the company's "Knowledge stays in Rovara" switch (`wiki-routes.ts`). DEC 254zzz39 (6): the client must be registered with full access AND marked `webApp`
   * by the operator; never from a header, a query or a body. The web page's own routes also read it (accepting a security finding).
   */
  webApp?: true | undefined;
}

/** A decision card's caller on the deployed API: who acts, as the broker's sign-in vouched for them. */
export interface DeployedDecisionCaller extends DecisionCaller {
  principal: Principal;
  /** Authenticated Rovara website client, carried from sign-in for KF writes only. */
  webApp?: true | undefined;
}

/** What membership says about the caller: the company and the live role in it (never a token claim). */
export interface CompanyMembership {
  companyId: string;
  role: OrgRole;
}

/** What the deployment wires for one company. Each part is optional; a missing one answers `NOT_ON_THE_CORE_YET`. */
export interface CoreDevWiring {
  prFeedback?: ReturnType<typeof createPrFeedbackRoutes> | undefined;
  startEstimates?: (project: string) => Promise<PreviewContext>;
  /**
   * The company's live owners and admins, read now (names are display names, made safe): who a plan above the spending limit waits for, and who "Remind the admins" tells. Absent: nobody is named or reminded and the action is not offered.
   */
  companyAdmins?: () => Promise<readonly CompanyAdmin[]>;
  /** The session levels from the company's own records (lanes ID and T). Without it the session routes are not served (the laptop's default is the sole owner). */
  members?: SessionMembers;
  /**
   * Ask about a task (`createAsk`: the engine and its model answerer). Absent: the install cannot answer an Ask, the Ask routes are not served and the task view says `canAsk: false` (BETA 12-14, C-2: hosted Code wired none, Cloud offered the
   * button and every question got "Not available yet."). The view's `canAsk` and the route read this one seam, so they cannot disagree.
   */
  ask?: ReturnType<typeof createAsk> | undefined;
  /** The decision cards' sources and performer (each checks the caller's live authority). */
  decisions?: DecisionRouteDependencies<DeployedDecisionCaller>;
  /** The existing hosted approval gate, on the developer workflow-decision wire shape. */
  workflowDecision?: (caller: DeployedDecisionCaller, taskId: string, request: WorkflowDecisionRequest) => Promise<void>;
  /** FAKES-PROD: the pending fakes a plan stored at `before` would use, for the plan card's `fakes` group (approving the plan approves them; core-host/plan-fakes.ts). Absent: no group. */
  planFakes?: ((project: string, before: string) => Promise<readonly PlanFakeLine[]>) | undefined;
  /**
   * The owner's moves on a task already running (send back, review findings, continue; DECISIONS 198). `roundCap` is the money cap each round is held to (the task's limit and what it has
   * spent; a throw, or an unreadable spend, refuses the round). It is required so the deployment says what it holds; `async () => undefined` holds none. Served only when the runtime's
   * `TaskAccess.ownerActing` (the company's owner and co-owner rule) is wired too; otherwise these routes are not the core's yet here.
   */
  taskActions?: {
    roundCap: NonNullable<TaskActionsOptions["roundCap"]>;
    /** The task's limit alone, with no spend read (`moneyOf`): a running task's spend read refuses (its usage is not booked yet) and costs a read of every run, which a figure that shows only the limit never needs. Absent: `roundCap` is asked for the limit. */
    roundLimit?: (task: TaskRecord) => Promise<{ limitUsd: number }>;
  };
  /** How we work, read through the company's code host. Served only with `canReadProject`. */
  playbook?: PlaybookService;
  /** Whether this person may read this project (their project grant from the company's own records). A project they may not read answers exactly like a missing one. */
  canReadProject?: (personId: string, project: string, companyId?: string) => Promise<boolean>;
  /**
   * DEC 254z-amend3: the project's test environment, read only. `env` is the install's switches (the function's environment, with the host's test services marker); `serviceCatalog` is the catalog the install would
   * pin dependencies from (hosted: the owner starter list, `hostedServiceCatalog`), `catalogName` how the answer names it. Served only with `canReadProject`.
   */
  testEnvironment?: { env: NodeJS.ProcessEnv; serviceCatalog?: ServiceCatalogSource | undefined; catalogName: "owner-starter-list" };
  /**
   * L4-B3b (DEC 254zm item 4): approving the project's test environment (`POST /v1/app/projects/<p>/test-environment/approve`): the risk-based approver rule read live, the approvers
   * point's own proof, the approval gate (test-environment-approval.ts). Absent: that path says "not on the core yet". Served only with `canReadProject`.
   */
  testEnvironmentApproval?: HostedTestEnvironmentDecider;
  /**
   * L4-MF1: the project's saved environment image, read only (`GET /v1/app/projects/<p>/environment-image`). `enabled` is the install's saved-environments switch (`savedEnvEnabled(env)`); off, the read answers
   * `SAVED_ENV_OFF` (404), never invented data. Served only with `canReadProject`. Absent: "not on the core yet".
   */
  savedEnv?: HostedBuildsWiring;
  /** Script tokens' list and revoke (the token store is the core's; the audit sink is the registry's). */
  scriptTokens?: { enabled?: () => boolean };
  /**
   * The install's session cap in seconds, where it caps every session: a script token made here lives no longer than a session would. Absent: no cap (the days
   * asked for). Anything but a positive whole number makes no token (fixed words), never one without the cap.
   */
  sessionCapSeconds?: number;
  /** The company's agent model choice over the gateway's offered models (`createAgentModelChoice`). Absent: `/v1/app/agent-models` says "not on the core yet". */
  modelChoice?: AgentModelChoice;
  /** The URL clients reach the API at (a session's `link`). */
  origin: () => string; unsubscribeKey?: Buffer;
  /** Hosted wiring (d): the audit sink for one request, naming the caller it came through (`auditSinkForDeployedCaller`). Absent: the registry's sink as it is. */
  auditFor?: (caller: DeployedCaller, sink: AuditSink) => AuditSink;
  /** Guided onboarding L2-3: the hosted setup run (`/v1/app/projects/<p>/setup-agent...`, setup-run-routes.ts). Absent: those paths say "not on the core yet". */
  setupRun?: HostedSetupRunWiring;
  /** Wiki W0: the free file map (`/v1/app/projects/<p>/wiki-map`, wiki-map-routes.ts). Absent: that path says "not on the core yet". */
  wikiMap?: HostedWikiMapWiring;
  /** Lead 4 W2: the project wiki's reads (`/v1/app/projects/<p>/wiki...`, wiki-routes.ts). Absent: those paths say "not on the core yet". */
  wiki?: HostedWikiWiring;
  /** Lead 4 C1: the project wiki's corrections (`.../wiki/pages/<p>/notes|flags|corrections`, `.../wiki/disputed`, wiki-corrections-routes.ts). Absent: those paths say "not on the core yet". */
  wikiCorrections?: HostedWikiCorrectionsWiring;
  /** Lead 4 A1/A2: the cost and time report (`/v1/app/org/report/...` and `POST /v1/app/tasks/<id>/feature`, report-routes.ts). Absent: those paths say "not on the core yet". */
  report?: HostedReportWiring;
  /** Lead 4 W4: the wiki build controls (`/v1/app/projects/<p>/wiki-build...`, wiki-build-routes.ts). Absent: those paths say "not on the core yet". */
  wikiBuild?: HostedWikiBuildWiring;
  /** Lead 4 J3: the web start box's path suggestion (`POST /v1/app/projects/<p>/code/suggest`, start-suggest-routes.ts). Absent: that path says "not on the core yet". */
  startSuggest?: HostedStartSuggestWiring;
  /** Lead 4 J1: the smart Just answer route (`POST /v1/app/projects/<p>/answers`, answer-routes.ts). Absent: that path says "not on the core yet". */
  answers?: HostedAnswersWiring;
  /** SESSION-1: the Get ready session's routes (`/v1/dev/projects/<p>/environment/session...`, environment-session-routes.ts): the project's code repositories (the pins). Absent: those paths say "not on the core yet". */
  environmentSession?: HostedSessionWiring;
  /** Lead 4 N1: the nightly upkeep switch (`/v1/app/projects/<p>/upkeep`, upkeep-routes.ts). Absent: that path says "not on the core yet". */
  upkeep?: HostedUpkeepWiring;
  /**
   * Core task web routes (Cloud #188 item 3): the old task routes a core task had no answer for (People and take-over, readers, the events timeline, plan comments), with the old routes' own access rules
   * (aws/core-task-rule-routes.ts). The task is read here from the caller's own company first; anyone else reads no such task. Absent: those routes are not the core's here (the engine boundary then says so to
   * someone who may read the task, and gives anyone else the missing task's answer).
   */
  taskRules?: {
    route(input: { request: BrokerRequest; path: string; person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown>; store: Pick<DocumentStore, "query">; authorize(read: TaskRead, seams?: TaskReadSeams): Promise<TaskReadDecision> }): Promise<BrokerResponse>;
    /** S1: the People moves the registry's first cut offers, in process (the same People functions the routes above call): the view, and taking over a task nobody owns (propose, then confirm, each re-read). */
    people?: {
      view(input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown> }): Promise<TaskPeopleView>;
      /** The cheap "no" to taking a task over (the stored list and the live proofs only, no list of every person): true only when it is CLEARLY not possible; false or absent means ask `view` as always. */
      takeOverRuledOut?(input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown> }): Promise<boolean>;
      takeOwnership(input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown>; requestId: string; expectedPeopleRevision: number }): Promise<void>;
    };
    /** The task's own person's live hold on their task (the hotfix's one test: the grant, or the access that let them start it): the read rule's live-grant seam asks it for the task's own person. Absent: the grant reader answers for them. */
    holdsOwnTask?(input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown> }): Promise<boolean>;
    /** DEC 254zzz44 (a): the person's stored share (spec 067) on this task: its role as stored, while they are still a member of its project, read live. The read rule (core/task-flow/read-rule.ts) decides what it shows. */
    sharedReader(input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown> }): Promise<{ role: string } | undefined>;
    /** The old People page rule (the plan comments' and the diff's), as the read rule's seam: resolves when it admits, throws its refusal when it does not, says `viaChannelShare` for a person who reads only because the task is shared into their Slack channel. The rule asks it for the Slack channel share on every part of the page (owner decision 254zzz558). Absent: no channel share. */
    peoplePage?(input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown> }): Promise<void | { holdsOwnTask: true } | { viaChannelShare: true }>;
  };
  /** L4-U5b: what the inbox's project notices (`GET /v1/app/inbox/project-notices`) are checked against, live: whether the person still administers the project, and the project's open repair card. Absent: that route lists nothing. */
  projectNotices?: { administers(orgId: string, developerId: string, project: string): Promise<boolean>; setupRead?(orgId: string, project: string): Promise<{ key: string; failedStep: string; fixReady: boolean } | undefined> } | undefined;
  /** L4-EVCI2: the setup card's eval check from the customer's CI (`/v1/app/projects/<p>/ci-eval-check`, eval-check-routes.ts). Absent: that path says "not on the core yet". */
  evalCheck?: HostedEvalCheckWiring;
  /** DEC 254zzz94: the Merge button on a finished task (`/v1/app/tasks/<id>/merge`, hosted-merge-routes.ts). Absent: those paths say merging from Rovara is not set up. */
  merge?: HostedMergeWiring;
  /** Audit gap 11b: a project's ticket-sharing settings (`/v1/app/projects/<p>/intake/updates`, ticket-updates-routes.ts). Absent: that path says "not on the core yet". */
  ticketUpdates?: HostedTicketUpdatesWiring;
  /** R1 + L1 6.2b: a project's waiting tickets at the one `/v1/app/projects/{project}/intake` address (core-host/intake-routes.ts). Absent: those paths are not on the core. */
  intake?: HostedIntakeAppWiring;
  /** PRIVATE-PACKAGES P1b: the company's package tokens (`/v1/app/company/package-registries`, package-registries-routes.ts). Absent: that path says "not on the core yet". */
  packageRegistries?: HostedPackageRegistriesWiring;
  /** SECRETS: a project's secrets (`/v1/dev/projects/<p>/secrets...`, project-secrets-routes.ts). Absent: those paths say "not on the core yet". */
  projectSecrets?: HostedProjectSecretsWiring;
  /** COMPANY-MOVE part A: the model gateway's records of the company (`/v1/app/org/limits`, `rules`, `ai-source`, `learning-switch`, company-records-routes.ts). Absent: the rules still work, the others say they are not reachable. */
  companyRecordsGateway?: CompanyRecordsGateway;
}

export interface CoreDevRoutesOptions {
  app: CoreHostApp;
  /** The caller's company and live role from membership, never a claim. Undefined: not a member (refused). */
  companyOf(caller: DeployedCaller): Promise<CompanyMembership | undefined>;
  /** The company's wiring, built once per company (a build that fails is tried again on the next request, as the runtime is). */
  wiring(runtime: CoreRuntime): CoreDevWiring | Promise<CoreDevWiring>;
  log?: (entry: Record<string, unknown>) => void;
  /** S1: the chat the registry's presses come from (the chat seam, the install's proof key, the company's approval gate). Absent: the registry takes no chat press. */
  chat?: TaskActionChat | undefined;
}

/**
 * Lead 4 J2: what the Slack door asks of the core, in process. Everything here was verified by the caller (the Slack workspace's company, the company-linked person, the project the thread's channel is bound to,
 * the thread's own id): the body of a Slack message names none of them.
 */
export interface SlackThreadAnswerInput {
  companyId: string;
  personId: string;
  project: string;
  /** The verified Slack thread (`slackAnswerThreadId`). */
  threadId: string;
  requestId: string;
  question: string;
}
export interface SlackThreadAnswer {
  answer: AnswerResponse;
  /** The answer as untrusted data for the task a person starts from it; present only when the answer carries its one button and the asker may still attach it. */
  attach?: string | undefined;
}

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const errorAnswer = (error: AgentXError): BrokerResponse => json(error.statusCode, errorBody(error));
const ORG_ID = /^org_[0-9a-z]{20}$/u;
/** A token id from the path; a malformed escape is a token that does not exist. */
function tokenIdOf(raw: string): string {
  try { return decodeURIComponent(raw); } catch { throw routeNotServed(); }
}

const GET_ONLY_PATHS: readonly RegExp[] = [TASK_READ, TASK_VIEW_PATH, TASK_EVIDENCE, PLAYBOOK, TEST_ENVIRONMENT, SAVED_ENV_IMAGE];
const POST_ONLY_PATHS: readonly RegExp[] = [START_ESTIMATES, TASK_ANSWERS, TEST_ENVIRONMENT_APPROVE, TASK_ACTION, TASK_ACTION_DOOR_PATH, TASK_CANCEL, TASK_PAGE_FINDINGS, TASK_MESSAGES, TASK_MODEL_CHANGE];
const HOSTED_ROUTE_MATCHERS: ReadonlyArray<(path: string, method: string) => boolean> = [
  isHostedMergePath, isHostDecidePath, isWikiMapPath, isReportPath, isKnownFailingPath,
  isWikiPath, isWikiCorrectionPath, isWikiBuildPath, isAnswersPath, isStartSuggestPath, isUpkeepPath,
  isEnvironmentScanPath, isEnvironmentBuildsPath, isEnvironmentSessionPath, isEvalCheckPath, isAgentDirectoryPath, isAgentGuardrailsPath, isIdentityLinkingSettingPath, isDesignReviewCompanyPath, isSystemRunsPath, isWikiAutoDefaultPath, isPackageRegistriesPath, isCompanyRecordsPath,
  isTicketUpdatesPath, isFixtureDocsPath, isProjectSecretsPath, isIntakePath, isPrFeedbackPath, isProjectRulesPath, isProjectBrowserEvidencePath,
];

/** Only the methods the core's handlers serve: anything else under these paths stays the old broker's (a playbook PUT is its editor's). */
function owns(path: string, method: string, query: string): boolean {
  // The ordinary list (`GET /v1/dev/tasks`) is the old broker's; only `?involved=1` (exactly) is the core's: the tasks the caller was added to.
  if (path === TASK_START) return method === "POST" || (method === "GET" && wantsInvolved(new URLSearchParams(query)));
  if (POST_ONLY_PATHS.some((pattern) => pattern.test(path))) return method === "POST";
  if (GET_ONLY_PATHS.some((pattern) => pattern.test(path))) return method === "GET";
  if (INBOX_PATH.test(path)) return inboxOwns(path, method);
  if (path === AGENT_MODELS_PATH) return method === "GET" || method === "POST";
  if (path === MODEL_POLICY_PREVIEW_PATH) return method === "GET";
  if (path === MODEL_POLICY_PATH) return method === "GET" || method === "PUT";
  if (HOSTED_ROUTE_MATCHERS.some((matches) => matches(path, method))) return true;
  return SESSIONS.test(path) || DECISIONS.test(path) || SCRIPT_TOKENS.test(path) || coreTaskRuleOf(path, method) !== undefined || parityTaskRoute(path, method) !== undefined || taskScreenRoute(path, method) !== undefined || taskEvidenceFileRoute(path, method) !== undefined;
}
/** Neither decisions surface relies on sign-in time or methods (DEC 254zzz73). */
function decisionCallerOf(caller: DeployedCaller, companyId: string): DeployedDecisionCaller {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- drop legacy sign-in claims
  const { authTime: _ignored, methods: _alsoIgnored, ...principal } = caller.principal;
  return { orgId: companyId, developerId: developerIdOf(caller.principal), principal, ...(caller.webApp === true ? { webApp: true } : {}) };
}

const unauthenticated = (): BrokerResponse => json(401, errorBody({ code: "UNAUTHENTICATED", message: SIGN_IN_AGAIN }));

/** A request body as JSON, whatever its shape (the caller's schema judges it); text that is not JSON is a fixed refusal. */
function jsonBodyOf(request: BrokerRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { throw agentXError("CONFIG_INVALID", "the request body is not JSON"); }
}

/** A request body as one JSON object; anything else is a fixed refusal (no echo of what was sent). */
function bodyOf(request: BrokerRequest): Record<string, unknown> {
  if (request.body === undefined || request.body === "") return {};
  let value: unknown;
  try { value = JSON.parse(request.body); } catch { throw agentXError("CONFIG_INVALID", "the request body is not JSON"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw agentXError("CONFIG_INVALID", "the request body must be an object");
  return value as Record<string, unknown>;
}

/** Dispatch a mounted session request after checking hosted close readiness. */
async function sessionAnswer(target: Mounted, request: BrokerRequest, caller: TaskCaller, path: string, timer?: ReadTimer): Promise<BrokerResponse> {
  if (target.sessions === undefined) throw routeNotServed(NOT_ON_THE_CORE_YET);
  // Readiness follows the production retention provider, never an install switch.
  if (request.method === "POST" && path.endsWith("/close") && target.runtime.flow.deps.closeInspection === undefined) {
    const body = bodyOf(request);
    if (["expectedPreviewDigest", "discard_unpublished", "discardUnpublished"].some((field) => Object.hasOwn(body, field))) throw agentXError("RUNTIME_UNAVAILABLE", "Guarded close and discarding unpublished work are not available yet.");
  }
  return (await target.sessions(request, caller, timer)) ?? errorAnswer(routeNotServed());
}


/**
 * What the answers read may know of a task, for this asker: the task the one read rule shows them. A person the task is shared with sees the whole task page (the owner's decision 254zzz558), the plan included, so
 * nothing of the task's documents is withheld from the scripted answer for them (it was, while Q1 was open: "option B").
 */
function answerTasks(target: Mounted, caller: DeployedCaller, role: OrgRole): NonNullable<Parameters<typeof routeHostedAnswers>[0]["tasks"]> {
  return {
    artifacts: target.runtime.flow.deps.artifacts,
    read: async (_personId, taskId) => (await decideRead(target, caller, role, { read: "answers", taskId })).task,
  };
}

/**
 * The person's live standing, one implementation each: the task's OWN person holds their task by the hotfix's test (the grant, or the access that let them start it, `holdsOwnTask`), read where the task's rules
 * are wired; everyone else by the project grant in the task's company (a People entry, a reader). A way that is not wired answers "no".
 */
export function liveGrantSeamOf(input: { companyId: OrgId; holdsOwnTask?: ((input: { person: { developerId: string; name: string }; companyId: OrgId; task: Record<string, unknown> }) => Promise<boolean>) | undefined; grant?: ((personId: string, project: string, companyId?: string) => Promise<boolean>) | undefined }): TaskReadSeams["liveGrant"] | undefined {
  const { holdsOwnTask, grant, companyId } = input;
  if (holdsOwnTask === undefined && grant === undefined) return undefined;
  return async (person, task) => {
    if (task.developerId === person.personId && holdsOwnTask !== undefined) return holdsOwnTask({ person: { developerId: person.personId, name: "" }, companyId, task });
    return grant === undefined ? false : grant(person.personId, task.project, companyId);
  };
}

function liveGrantOf(target: Mounted): TaskReadSeams["liveGrant"] | undefined {
  const rules = target.wiring.taskRules;
  return liveGrantSeamOf({ companyId: target.runtime.companyId, holdsOwnTask: rules?.holdsOwnTask === undefined ? undefined : (input) => rules.holdsOwnTask!(input), grant: target.wiring.canReadProject });
}

const liveGrantSeam = (target: Mounted): Pick<TaskReadSeams, "liveGrant"> => { const liveGrant = liveGrantOf(target); return liveGrant === undefined ? {} : { liveGrant }; };

/**
 * The one read rule (core/task-flow/read-rule.ts) for one request: the company's flow, this caller and the caller's live company role, with the stored share bound as its seam (DEC 254zzz44 (a): only where the deployment wires the
 * old rules, and only for a task of the caller's own company: the rule checks the company first). Nothing else in this host decides who may read a task.
 */
function decideRead(target: Mounted, caller: DeployedCaller, role: OrgRole | undefined, input: { read: TaskRead; seams?: TaskReadSeams; deciders?: boolean } & ({ taskId: string } | { task: TaskRecord })): Promise<TaskReadDecision> {
  const rules = target.wiring.taskRules;
  const seams: TaskReadSeams = {
    ...(rules === undefined ? {} : { sharedReader: (person, task) => rules.sharedReader({ person, companyId: target.runtime.companyId, task }) }),
    // The People page rule, for the ways in that ask it (the diff, the comments, and the Slack channel share on the rest of the page); a caller's own seam of the same name (the aws routes') takes its place.
    ...(rules?.peoplePage === undefined ? {} : { peoplePage: (task) => rules.peoplePage!({ person: { developerId: caller.principal.personId, name: caller.principal.displayName }, companyId: target.runtime.companyId, task }) }),
    // The person's current project grant IN THE TASK'S COMPANY (the company the mount checked their live membership of), re-read for every way in: a person moved to another company between two reads never has that
    // company's same-named grant counted.
    ...liveGrantSeam(target),
    ...input.seams,
  };
  return decideTaskRead(target.runtime.flow.deps, { ...input, caller: taskCallerOf(caller), role, scriptToken: caller.scriptToken !== undefined, seams });
}

const nowOf = (target: Mounted): number => (target.runtime.flow.deps.now?.() ?? new Date()).getTime();

/** Whether the project has a catalog row in THIS company (the company is the membership's, never the request's). A read that fails is "no". */
async function projectExistsIn(target: Mounted, companyId: string, project: string): Promise<boolean> {
  try {
    return (await target.runtime.flow.deps.store.get(orgProjectCatalogKey(companyId, project)))?.["entityType"] === "PROJECT_CATALOG";
  } catch {
    return false;
  }
}

/**
 * Whether the caller may READ a project's how-we-work or test environment state: a live company owner or admin (the role is the membership's, read for this request) of a project that exists in THEIR company, or
 * a person the company lets read that project (the grant). A grant read that fails is "no". Reads only: nothing that writes, decides or makes a credential uses this.
 */
async function mayReadProject(target: Mounted, caller: DeployedCaller, membership: CompanyMembership, project: string): Promise<boolean> {
  if (roleMay(membership.role, "project.read") && await projectExistsIn(target, membership.companyId, project)) return true;
  try {
    return await target.wiring.canReadProject!(caller.principal.personId, project);
  } catch {
    return false;
  }
}

/**
 * The state answer of a project's test environment on the deployed API: the laptop's view (the same core reader, over the company's own records: every row is under the company's project key) plus the catalog
 * the install would pin from, while test services are switched on. The company is the membership's (the runtime's), never the request's.
 */
async function testEnvironmentAnswer(target: Mounted, wired: NonNullable<CoreDevWiring["testEnvironment"]>, project: string): Promise<Record<string, unknown>> {
  const deps: TestEnvDeps = {
    store: target.runtime.flow.deps.store, now: () => nowOf(target), env: wired.env, audit: target.runtime.flow.deps.audit,
    ...(wired.serviceCatalog === undefined ? {} : { serviceCatalog: wired.serviceCatalog }),
  };
  const read = await testEnvironmentView(deps, target.runtime.companyId, project);
  // Cloud #187/#188 item 4: the proposal that waits carries its whole proposed body (`environment`), read again by the digest the view names and checked against it, so the web app can show what approving
  // makes and forward Approve with the digest and revision the person saw. A body that cannot be read back for exactly that digest leaves the proposal as the view has it (no body), never another body.
  const body = read.proposal === undefined ? undefined : await readProposal(deps, target.runtime.companyId, project, read.proposal.digest).catch(() => undefined);
  // (`readProposal` refuses a stored body whose digest is not the one asked for, another company's or project's row, and an expired one.)
  const view = read.proposal === undefined || body === undefined ? read : { ...read, proposal: { ...read.proposal, environment: body } };
  if (!testServicesSwitchedOn(wired.env)) return { ...view };
  const catalog = await wired.serviceCatalog?.().catch(() => undefined);
  return { ...view, serviceCatalog: catalog === undefined ? { name: wired.catalogName, entries: [] } : { name: wired.catalogName, entries: catalog.entries.map((entry) => ({ id: entry.id, family: entry.family, version: entry.version })) } };
}

interface Mounted {
  runtime: CoreRuntime;
  blobs: ObjectStorage;
  wiring: CoreDevWiring;
  sessions?: ReturnType<typeof createSessionRoutes>; inbox?: ReturnType<typeof createInboxRoutes>;
  playbook?: ReturnType<typeof createLocalPlaybook>;
  actions?: TaskActions;
  /** F2-B: where a task stands for this person (`taskStandingFor`), for a deployment that serves the owner's moves; `undefined` where it does not or the person has no standing. */
  standing?: (membership: CompanyMembership, caller: DeployedCaller, task: TaskRecord, options?: StandingOptions) => Promise<TaskStanding | undefined>;
  /** ONE-PLAN 1210 (plan card): the inputs the approve door will require of this person for this task's waiting plan (the door's own list); undefined when not served. */
  approvalInputs?: (membership: CompanyMembership, caller: DeployedCaller, task: TaskRecord) => Promise<ApprovalInput[] | undefined>;
  /** ONE-PLAN 1210: the task view's action door (`POST /v1/dev/tasks/{taskId}/actions/{actionId}`): one press by this person, judged by the registry. */
  door: TaskActionDoor;
  /** ONE-PLAN 1210: the merge's risk level now for this person (Home's low-risk merge test); undefined where not served. */
  mergeRisk?: (membership: CompanyMembership, caller: DeployedCaller, task: TaskRecord) => Promise<"low" | "medium" | "high" | undefined>;
}

/** The audit sink of one request: the deployment's own (it names the caller), else the runtime's. */
function auditOf(target: Mounted, caller: DeployedCaller): AuditSink {
  return target.wiring.auditFor === undefined ? target.runtime.flow.deps.audit : target.wiring.auditFor(caller, target.runtime.flow.deps.audit);
}

/** Figures belong to the stored task owner or a live company admin. A co-owner's
 * right to act does not disclose another person's money (a live co-owner of THIS task reads that task's own `money` alone: `isLiveCoOwner`, `taskViewFor`; ruling (a) of 2026-11-23, DEC 254zzz398). Scope budgets stay private. */
function maySeeTaskMoney(target: Mounted, task: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): boolean {
  return roleMaySeeTaskMoney({ companyId: target.runtime.companyId, membershipCompanyId: membership.companyId, principal: caller.principal, scriptToken: caller.scriptToken !== undefined, role: membership.role, task });
}
/** The company's live owner rule for THIS task and this person (the owner moves' own rule: the person it runs for, or a People co-owner read now): their own owner key, or none. A throw (People unreadable) is none. */
async function liveOwnerKey(target: Mounted, task: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<string | undefined> {
  const access = target.runtime.flow.deps.access;
  if (access.ownerActing === undefined || caller.scriptToken !== undefined || caller.principal.companyId !== target.runtime.companyId || membership.companyId !== target.runtime.companyId || task.companyId !== target.runtime.companyId) return undefined;
  try {
    return (await access.ownerActing(caller.principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey }))?.actorId;
  } catch {
    return undefined;
  }
}
/**
 * Which of a stop's actions THIS reader may press, from their own live roles: adding a project secret is an owner's or admin's move (`project.secrets.write`); every other action is the task owner's (`task.act`, the person it runs for).
 * A reader who may not still sees the stop and who can act. A throw while reading People is "not the owner".
 */
async function stopActionRule(target: Mounted, task: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<(actionId: string) => boolean> {
  const owner = await isLiveCoOwner(target, task, caller, membership).catch(() => false);
  return (actionId) => (actionId === "secret.add" ? roleMay(membership.role, "project.secrets.write") : taskMay(membership.role, "task.act", owner ? "owner" : undefined));
}
async function isLiveCoOwner(target: Mounted, task: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<boolean> {
  return await liveOwnerKey(target, task, caller, membership) !== undefined;
}
/** DEC 254zzz398 (b): each served feedback decision says whether THE READER made it (`decidedByYou`), computed here as the decision's actor === the reader's own owner key; the key is never added to a view. A reader with no owner key (a script token, no live owner rule) did not decide. */
async function withDecidedByYou(view: Record<string, unknown>, target: Mounted, task: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<Record<string, unknown>> {
  const workflow = view["workflow"] as { feedbackDecisions?: Array<Record<string, unknown>> } | undefined;
  if (workflow?.feedbackDecisions === undefined || workflow.feedbackDecisions.length === 0) return view;
  const mine = await liveOwnerKey(target, task, caller, membership);
  return { ...view, workflow: { ...workflow, feedbackDecisions: workflow.feedbackDecisions.map(decision => ({ ...decision, decidedByYou: mine !== undefined && decision["actorId"] === mine })) } };
}
/** Who reads this task's spend, limit and payer (`TaskMoneyV1`): whoever sees the task's money, or a live co-owner of THIS task. Nobody else, and never another task's or the company's. */
async function maySeeTaskSpend(target: Mounted, task: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<boolean> {
  return maySeeTaskMoney(target, task, caller, membership) || await isLiveCoOwner(target, task, caller, membership);
}
/**
 * The limit a task's screens show: the cap it is held to now, or, before its plan is approved (when it is held to its maximum alone), the limit its plan says it WILL have, so the task page and the plan tab read one
 * number (pricing review PR 12). After approval the two are the same figure.
 */
export const shownLimitUsd = (task: TaskRecord, capUsd: number): number => {
  const planned = task.runEstimate?.runLimitUsd;
  return typeof planned === "number" && Number.isFinite(planned) && planned >= 0 ? Math.min(capUsd, planned) : capUsd;
};
/** ESTIMATE-PENDING: the task's money (what was actually spent) and, apart, what is pending as a broker estimate: one read for the task page, the lists and Admin's per-task row (`readTaskMoneyFigures`). */
async function moneyFiguresOf(target: Mounted, task: TaskRecord, knownCap?: { limitUsd: number }): Promise<{ money: TaskMoneyV1; estimatePendingMicros: number }> {
  // Only the limit is used here (the spend is `readTaskMoney`'s own cost-row read), so the limit is asked for alone: a running task then shows its limit, and no run is read to get a spend this never shows.
  const actions = target.wiring.taskActions;
  const cap = knownCap ?? await (actions?.roundLimit ?? actions?.roundCap)?.(task).catch(() => undefined);
  const maximum = cap === undefined ? undefined : Math.round(shownLimitUsd(task, cap.limitUsd) * 1_000_000);
  return readTaskMoneyFigures({ store: target.runtime.flow.deps.store, companyId: target.runtime.companyId, task, hosted: true, revealPayer: true, ...(maximum === undefined ? {} : { taskMaximumMicros: maximum }) });
}
async function moneyOf(target: Mounted, task: TaskRecord, knownCap?: { limitUsd: number }): Promise<TaskMoneyV1> {
  return (await moneyFiguresOf(target, task, knownCap)).money;
}
/** The task view's own line for a pending broker estimate (never part of `money.spentMicros`): present only when there is one. */
const estimatePendingMember = (micros: number): { estimatePending?: { usd: number } } => (micros > 0 ? { estimatePending: { usd: micros / 1_000_000 } } : {});
/**
 * The developer task view with the caller's share of its figures: the owner's (money, run estimate, design review money), a live co-owner's (the task's `money` alone) or none. The reads that do not depend on one another
 * (the task's own view, the co-owner proof, the money, the standing) run together; each is a round trip or more to the store, and a read that waited for them in turn paid them all.
 */
async function taskViewFor(target: Mounted, record: TaskRecord, caller: DeployedCaller, membership: CompanyMembership, timer?: ReadTimer, sourceCode = false): Promise<Record<string, unknown>> {
  const ownQueue = readsOwnQueue(record, caller.principal);
  const owner = maySeeTaskMoney(target, record, caller, membership);
  const [view, coOwner, ownerMoney, standing, messages, viewer] = await allInOrder([
    timed(timer, "task_view_of", () => taskViewOf(target.runtime.flow.deps, record)),
    owner ? Promise.resolve(false) : timed(timer, "co_owner", () => isLiveCoOwner(target, record, caller, membership)),
    owner ? timed(timer, "money", () => moneyFiguresOf(target, record)) : Promise.resolve(undefined),
    timed(timer, "standing", () => standingRead(target, record, caller, membership)),
    timed(timer, "messages", () => messageMembers(target, record, caller)),
    timed(timer, "viewer_flags", () => viewerFlagMembers(target, record, caller)),
  ]);
  const shown = owner
    ? { ...await withDecidedByYou(await timed(timer, "developer_view", () => developerTaskView(record, view, target.blobs, undefined, ownerMoney?.money, true, ownQueue)), target, record, caller, membership), ...estimatePendingMember(ownerMoney?.estimatePendingMicros ?? 0) }
    : await (async () => {
      const base = await timed(timer, "developer_view", () => developerTaskView(record, view, target.blobs, undefined, undefined, false, ownQueue));
      if (!coOwner) return withDecidedByYou(base, target, record, caller, membership);
      const figures = await timed(timer, "money", () => moneyFiguresOf(target, record));
      return withDecidedByYou({ ...base, money: figures.money, ...estimatePendingMember(figures.estimatePendingMicros) }, target, record, caller, membership);
    })();
  const card = await timed(timer, "plan_card", () => taskPlanCard(target, record, standing, parseTaskMoneyV1(shown["money"]), sourceCode, { membership, caller }));
  const more = await timed(timer, "view_more", () => taskViewMore(target, record, standing, caller, membership));
  return { ...shown, ...standingMembers(standing, record, shown["money"], typeof messages["canMessage"] === "boolean" ? messages["canMessage"] : undefined, card, more), ...messages, ...viewer, ...(await modelMembersOf(target.runtime.flow.deps, record)) };
}

/** Whether the task carries a PR-feedback round the card can show: a review in flight or kept in history, or a fix that came from feedback. */
const hasFeedbackRound = (workflow: TaskRecord["workflow"]): boolean =>
  workflow !== undefined && (workflow.feedbackReview !== undefined || (workflow.feedbackReviewHistory?.length ?? 0) > 0 || workflow.fixSource === "feedback");
/** Whether the task waits for an answer to an Ask (Understand's questions, or the design review's question card): the one state `answerTaskOnRequest` takes answers in. */
const waitsForAnswers = (workflow: TaskRecord["workflow"]): boolean => workflow !== undefined && openAskOf(workflow) !== undefined;

/** A per-viewer flag whose read failed: left out of the answer (never "allowed"), and one line in the company's flow log naming the flag, the task and the error's code (never the person or the error's words). */
const flagUnread = (deps: TaskFlowDeps, flag: "canRetryFeedback" | "canAnswerQuestions", taskId: string) => (error: unknown): undefined => {
  try { flowLog(deps, { level: "warn", event: "task_read.viewer_flag_unread", flag, taskId, code: error instanceof AgentXError ? error.code : "unknown" }); } catch { /* a log never fails the read */ }
  return undefined;
};

/**
 * Per-viewer flags on the task read, each from the function the action's own route judges with, so a client draws the button from Code's answer for the person viewing and never from a role it guessed:
 *   - `canRetryFeedback` (only where the deployment serves the feedback routes): `mayRetryPrFeedback`, the gate the feedback retry, decision and Keep take (`feedbackOwner`), when the task is open and carries a PR-feedback round;
 *   - `canAnswerQuestions` (only where the deployment serves them): `mayAnswerQuestions`, the judgement `POST /v1/dev/tasks/{id}/answers` makes (`answerStandingOf`), when the task is open and waits for answers.
 * `false` where the action cannot be taken on the task as it is (no round, nothing waiting, closed, or a script token); the gate is then not asked. A read that fails leaves the flag out (the client then offers nothing) and is logged
 * (`flagUnread`); it is never "allowed" and it never fails the task read.
 */
async function viewerFlagMembers(target: Mounted, record: TaskRecord, caller: DeployedCaller): Promise<Record<string, unknown>> {
  const deps = target.runtime.flow.deps;
  const taskCaller = taskCallerOf(caller);
  // A script token reads and starts; both routes refuse it before any gate, so it is told `false` without asking one.
  const open = record.closedAt === undefined && caller.scriptToken === undefined;
  const feedbackServed = target.wiring.prFeedback !== undefined;
  const answersServed = deps.access.ownerActing !== undefined;
  const [retry, answer] = await Promise.all([
    feedbackServed ? (open && hasFeedbackRound(record.workflow) ? mayRetryPrFeedback(deps, taskCaller, record.taskId).catch(flagUnread(deps, "canRetryFeedback", record.taskId)) : false) : undefined,
    answersServed ? (open && waitsForAnswers(record.workflow) ? mayAnswerQuestions(deps, taskCaller, record).catch(flagUnread(deps, "canAnswerQuestions", record.taskId)) : false) : undefined,
  ]);
  return { ...(retry === undefined ? {} : { canRetryFeedback: retry }), ...(answer === undefined ? {} : { canAnswerQuestions: answer }) };
}

/**
 * The messages people sent to Rovara while it worked, each with whether Rovara read it (the `messages` member of the task read). A core task always has it, `[]` when there are none: its presence is how the website knows this
 * install takes messages (older installs omit it, so the contract keeps it optional). A read that fails leaves it out, so a message that exists is never shown as none.
 */
/** Whether THIS caller may message the task now: the very function the POST route judges by (served only with the company's owner rule, as the route is; otherwise undefined). A read that fails is "no". */
async function canMessageOf(target: Mounted, record: TaskRecord, caller: DeployedCaller): Promise<boolean | undefined> {
  const flow = target.runtime.flow.deps;
  return flow.access.ownerActing === undefined ? undefined : mayMessage(flow, taskCallerOf(caller), record).catch(() => false);
}

/** Whether Ask is on for THIS caller on this task now: the install answers an Ask (`wiring.ask`), the task is open and the caller may ask (the Ask's own level rule). Never offered when the install cannot answer: a button that can only refuse is not shown. */
async function canAskOf(target: Mounted, record: TaskRecord, caller: DeployedCaller): Promise<boolean> {
  const ask = target.wiring.ask;
  if (ask === undefined || record.closedAt !== undefined) return false;
  return ask.mayAsk(taskCallerOf(caller).principal, target.runtime.companyId, taskSessionId(record.taskId)).catch(() => false);
}

async function messageMembers(target: Mounted, record: TaskRecord, caller: DeployedCaller): Promise<Record<string, unknown>> {
  const flow = target.runtime.flow.deps;
  const canMessage = await canMessageOf(target, record, caller);
  const can = canMessage === undefined ? {} : { canMessage };
  if ((record.threadNoteCount ?? 0) === 0) return { messages: [], ...can };
  try {
    return { messages: await readTaskMessages(flow.store, record), ...can };
  } catch {
    return can;
  }
}

/**
 * F2-B: the task's standing for THIS reader and the person-free status line, from the ONE rule (`taskStandingFor`), added to every task answer (the read and each press's answer: a page redraws from the answer it gets). Both are additive
 * members older readers drop (`standing`) or already know (`statusView`, the strict status of the stored summary, now filled). Not served where the deployment does not serve the owner's moves or the reader has no standing; a standing that
 * cannot be read leaves the answer as it was (the page says the status is unavailable), it never fails the read.
 */
async function standingRead(target: Mounted, record: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<TaskStanding | undefined> {
  try {
    // The page's own read: each action of the view carries its form (JOURNEY-CODE, `TaskViewAction.fields`).
    return await target.standing?.(membership, caller, record, { forms: true });
  } catch {
    return undefined;
  }
}

/**
 * The plan card for this reader (FABLE-ZERO-SETUP-AND-PLAN-UI-1210 Part 3), only while the view waits on the approval of a document. `sourceCode` is the read rule's decision for this reader (file names are shown only with it; absent: counts only), `money` the
 * reader's share of the task's figures (absent: no cost, limit or time). A document that cannot be read, or any failure, leaves the card out: it never fails the task read.
 */
async function taskPlanCard(target: Mounted, record: TaskRecord, served: TaskStanding | undefined, money: TaskMoneyV1 | undefined, sourceCode: boolean, reader: { membership: CompanyMembership; caller: DeployedCaller }): Promise<{ card?: PlanCardView; unavailable?: string }> {
  if (served?.view.wait?.code !== "PLAN_APPROVAL") return {};
  try {
    // The task's derived test services, for the card's `test_services` group (a read that fails leaves the group out).
    const autoServices = await readAutoServices(target.runtime.flow.deps, target.runtime.companyId, record.project, record.taskId);
    const read = await planCardResultOf(textReaderOf(target.blobs), record, { paths: sourceCode, autoServices, fakes: target.wiring.planFakes, money: money === undefined ? undefined : { limitUsd: taskCostOf(money)?.limitUsd }, log: (event) => flowLog(target.runtime.flow.deps, { level: "warn", ...event }) });
    if (read.unavailable !== undefined) return { unavailable: read.unavailable.words };
    const card = read.card;
    // Only a reader who may approve is told what the approve door will ask of them.
    const fields = served.view.action?.allowed === true && target.approvalInputs !== undefined ? await target.approvalInputs(reader.membership, reader.caller, record).catch(() => undefined) : undefined;
    const viewed = planCardViewResultOf(card, served.view, fields, { workflow: record.workflow, askedBy: record.developerName });
    // A string of the view's own members that was mended to read (one odd character in a name or a label): told as rule codes, so it is seen and fixed at its source, never a reason to lose the card.
    if (viewed.repaired !== undefined) flowLog(target.runtime.flow.deps, { level: "warn", event: "plan_card.line_dropped", taskId: record.taskId, code: CARD_UNAVAILABLE.view.code, rules: viewed.repaired });
    if (viewed.unavailable !== undefined) flowLog(target.runtime.flow.deps, { level: "warn", event: "plan_card.unavailable", taskId: record.taskId, code: viewed.unavailable.code, rules: viewed.unavailable.rules ?? [] });
    return viewed.card !== undefined ? { card: viewed.card } : viewed.unavailable === undefined ? {} : { unavailable: viewed.unavailable.words };
  } catch {
    // Never fails the task read; the page is told there is no card (a reason code only, never a word of the plan).
    return { unavailable: CARD_UNAVAILABLE.view.words };
  }
}

/** Every reader of the view reads the overrides (the page's "Approved anyway by ..." lines); a read that fails leaves them out. */
async function overridesMember(flow: TaskFlowDeps, taskId: string): Promise<Pick<TaskViewExtras, "overrides">> {
  const overrides = viewOverridesOf(await overridesOf(flow.store, taskId).catch(() => []));
  return overrides === undefined ? {} : { overrides };
}

/** The model each step ran on, from the task's recorded model choices (the same picks the pull request prints); a read that fails leaves them out. */
async function stepsMember(flow: TaskFlowDeps, record: TaskRecord): Promise<Pick<TaskViewExtras, "steps">> {
  const steps = viewStepsOf(await picksOfTask(flow, record));
  return steps === undefined ? {} : { steps };
}

/** Who may decide the plan and on what basis, for a task that waits for its approval; a read that fails leaves it out. */
async function planBasisOf(target: Mounted, record: TaskRecord, caller: DeployedCaller, membership: CompanyMembership): Promise<PlanDeciderBasis | undefined> {
  const workflow = record.workflow;
  const who = { principal: caller.principal, companyRole: membership.role, ...(caller.scriptToken === undefined ? {} : { scriptToken: caller.scriptToken }) };
  const task = { taskId: record.taskId, companyId: target.runtime.companyId, developerId: record.developerId, project: record.project, ownerKey: record.ownerKey, ...(workflow === undefined ? {} : { workflow }) };
  return (await planDeciderOf(target.runtime.flow.deps, who, task).catch(() => undefined))?.basis;
}

/**
 * What the view says while Merge is the move: the merge's own risk, what Merge asks of this reader, and the merge ask table's answer for how much of the pull request is proven (`merge-ask.ts`), all from the same proof record. While the proof's count waits on
 * the code host's list of changed files the proof is unread, so the ask is "review", never "ready".
 */
async function mergeMembersOf(target: Mounted, record: TaskRecord, served: TaskStanding, who: { caller: DeployedCaller; membership: CompanyMembership }, proof: { fullProof: ProofSummary | undefined; countHeld: boolean }): Promise<{ risk?: "low" | "medium" | "high" | undefined; approval?: TaskViewMergeApproval | undefined; ask?: PersonMergeAsk | undefined }> {
  if (served.view.action?.id !== "task.merge") return {};
  const flow = target.runtime.flow.deps;
  const risk = served.view.status === "needs_you" ? await target.mergeRisk?.(who.membership, who.caller, record).catch(() => undefined) : undefined;
  const noCi = (await mergeNoCiOf(flow.store, target.runtime.companyId, record).catch(() => undefined))?.noCi === true;
  // K4: the findings accepted for this code ride on the merge card, so the person merging sees them even when someone else accepted them. A read that fails leaves them out.
  const acceptedFindings = acceptedFindingsOf(await overridesOf(flow.store, record.taskId).catch(() => []), record.workflow?.candidate?.digest);
  // A task with no proof record at all is asked the same tick (`NO_PROOF_RECORD_STANDING`); a record that could not be read now is not "no record" (the merge refuses it as unreadable).
  const noRecord = proof.fullProof === undefined && !taskHasProofRecord(record.workflow);
  // The code host's own merge rules (a required approving review, required checks): a pull request GitHub refuses is never offered as ready, so the person is told before the press, and again after a reload (retest defect 6).
  const host = await mergeHostHoldOf(flow.store, target.runtime.companyId, record).catch(() => undefined);
  // Batch C C1: the card's ask is the one projection (`personMergeView`) of the stored merge standing (the one the "Rovara" Check shows and the notice waits for), never worked out here. "Checking" until the sweep stored
  // one for every open pull request and Rovara has judged the head; never a final live-proof answer.
  const stored = await readTaskStandings(flow.store, target.runtime.companyId, record.taskId).catch(() => undefined);
  const ask = personMergeView(stored, { pullRequestUrl: host?.pullRequestUrl, pullRequests: record.workflow?.pullRequests }).ask;
  return { risk, approval: mergeApprovalOf(served.view, proof.fullProof, served.standing.actions, { countHeld: proof.countHeld, noCi, noRecord, acceptedFindings }), ask };
}

/**
 * ONE-PLAN 1210 (mocks 12-11): what the full view adds beyond the standing: the proof record of the task's current code (with its summary box), who approved the plan, who may decide, what Merge asks of this reader, and Home's "needs you" item.
 * Every part is read for THIS reader and fails soft (a part that cannot be read is left out; the view never fails because of one). The proof is the one `proofSummaryOfTask` builds, read only for a task that has a candidate.
 */
async function taskViewMore(target: Mounted, record: TaskRecord, served: TaskStanding | undefined, caller: DeployedCaller, membership: CompanyMembership): Promise<Pick<TaskViewExtras, "proof" | "approvedBy" | "deciders" | "mergeApproval" | "needs" | "overrides" | "steps" | "mergeAsk" | "canAsk" | "growthFindings">> {
  if (served === undefined) return {};
  const flow = target.runtime.flow.deps;
  const reader = { id: caller.principal.personId, name: caller.principal.displayName };
  const workflow = record.workflow;
  // The record is read whole (the merge's inputs come from it, as the merge's own read); only the count waits on the code host's list of changed files (`proofCountAwaitsFileList`), never the merge move or its inputs.
  const fullProof = workflow?.candidate === undefined ? undefined : await proofSummaryOfTask(flow, record, workflow).catch(() => undefined);
  const countHeld = fullProof !== undefined && await proofCountAwaitsFileList(flow, record, workflow);
  // CW 1220: while a fix round builds, the record is the previous version's: the served copy says so (never stored, never read by the merge).
  const proof = countHeld ? undefined : servedProofOf(fullProof, workflow);
  const offers = served.standing.actions;
  const code = served.view.wait?.code;
  const planBasis = code === "PLAN_APPROVAL" ? await planBasisOf(target, record, caller, membership) : undefined;
  const approvedBy = approvedByOf(record, reader);
  const merge = await mergeMembersOf(target, record, served, { caller, membership }, { fullProof, countHeld });
  const needs = needsOf(served.view, { taskId: record.taskId, planBasis, mergeRisk: merge.risk, mergeOneTap: merge.ask?.oneTap, mergeHostHeld: merge.ask?.state === "host_blocked", offers });
  // The reviews of a grown change that found problems list them (C-3); read only at the stop that waits on a finding with no resolve move to offer (the findings of the owner's own review wait are the form's).
  const growthFindings = code === "REVIEW_FINDINGS" && !offers.some((offer) => offer.id === "findings.resolve") ? await growthFindingsOf(flow, target.runtime.companyId, record) : undefined;
  return {
    canAsk: await canAskOf(target, record, caller), ...(growthFindings === undefined ? {} : { growthFindings }),
    ...(await overridesMember(flow, record.taskId)), ...(await stepsMember(flow, record)),
    ...(proof === undefined ? {} : { proof }), ...(approvedBy === undefined ? {} : { approvedBy }),
    ...(code === "PLAN_APPROVAL" || code === "READY_TO_MERGE" ? { deciders: decidersSentence(record.developerName) } : {}),
    ...(merge.approval === undefined ? {} : { mergeApproval: merge.approval }), ...(needs === undefined ? {} : { needs }), ...(merge.ask === undefined ? {} : { mergeAsk: merge.ask }),
  };
}

/** The members the standing adds to a task answer: the pill and the status line as before, and the ONE task view (the full view of the same call, so the page, a list row and the `view` route cannot disagree). */
function standingMembers(served: TaskStanding | undefined, record: TaskRecord, money: unknown, canMessage?: boolean, card?: { card?: PlanCardView; unavailable?: string }, more: Awaited<ReturnType<typeof taskViewMore>> = {}): Record<string, unknown> {
  if (served === undefined) return {};
  const view = assembleTaskView(record, served.view, { ...more, money: parseTaskMoneyV1(money), prChecks: served.prChecks, canMessage, ...(card?.card === undefined ? {} : { card: card.card }), ...(card?.unavailable === undefined ? {} : { cardUnavailable: card.unavailable }) });
  return { statusView: served.statusView, standing: served.standing, view };
}

export interface CoreDevRoutes {
  route(request: BrokerRequest, caller: DeployedCaller): Promise<BrokerResponse | undefined>;
  /**
   * Lead 4 J2: the smart Just answer for a Slack thread, in process (the thread is one every participant reads, so its memory is shared; the HTTP route never says so). `undefined`: the core does not serve
   * answers for this company (no answers wiring). Throws the answer service's own refusals (`NOT_FOUND` for no role or no project, `TOO_MANY_REQUESTS`, `RUNTIME_UNAVAILABLE`).
   */
  answerForSlackThread(input: SlackThreadAnswerInput): Promise<SlackThreadAnswer | undefined>;
  /**
   * Core task web routes (Cloud #188 item 5): what one of the caller's own core tasks has cost and the limit it is held to, for the task list's detail (`GET /v1/dev/tasks?detail=1`), in process. The company is the caller's
   * live membership's, the task must be one this caller may act on (the owner moves' rule), and the money is the owner round's own read (`taskActions.roundCap`). `undefined` for anything else (no member
   * company, another company's task, not theirs, no money wiring, a read that fails): the row then carries no money, never a guess.
   */
  taskMoney(caller: DeployedCaller, taskId: string): Promise<{ costUsd?: number; runLimitUsd: number; money?: TaskMoneyV1; /** ESTIMATE-PENDING: a broker estimate still pending (never in `costUsd` or `money.spentMicros`); absent when none. */ estimatePendingUsd?: number } | undefined>;
  /**
   * Understand's round on the task list (`GET /v1/dev/tasks?detail=1`, `round`), in process: whether the core's own task read (`GET /v1/dev/tasks/{id}`: the owner, a co-owner, or a reader of its People list) would show this
   * caller the task. The company is the caller's live membership's; the task must be one of that company's. `false` for anything else (no member company, another company's task, a script token, a malformed or
   * missing id, a read that fails): the row then carries no round. Nothing is returned from the task here, so the list builds the round from the task record it already read.
   */
  taskReadable(caller: DeployedCaller, taskId: string): Promise<boolean>;
  /** S1: what one task offers this person now (the task action registry), in process; `undefined` where the deployment does not serve the owner's moves for the person's company. */
  taskActions: ReturnType<typeof createTaskActionRoutes>["taskActions"];
  /** F2-B: where one task stands for this person now, from the one rule (pill, step, the person-free status line, the offers), in process, for the surfaces that are not the web read (Slack's cards, notices). `undefined` as `taskActions`. */
  taskStanding: ReturnType<typeof createTaskActionRoutes>["taskStanding"];
  /** The queue block of one task that waits for a place (its place in line, why, who holds the person's places), for its owner's list row; `undefined` for anything else. */
  taskQueue: ReturnType<typeof createTaskActionRoutes>["taskQueue"];
  /**
   * BETA FIX 1: the plan card of a task that waits for its plan's approval, in process, for the one notifier (the owner's own read, the standing already served). A chat message decides whether Approve is a button from this card (a high risk plan, a plan that
   * leaves parts out or one with a required box is decided on the page): a message built without it never carried the button. `undefined` for any other task, a reader with no company, or a card that cannot be read now.
   */
  planCardFor(caller: DeployedCaller, taskId: string, served: TaskStanding): Promise<PlanCardView | undefined>;
  /** S1: a chat press of a task action, or the describe of one, judged again by the registry as the person the chat account is linked to. */
  taskAction: ReturnType<typeof createTaskActionRoutes>["taskAction"];
}

function taskCallerOf(caller: DeployedCaller): TaskCaller {
  return { principal: caller.principal, ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }), ...(caller.client === undefined ? {} : { client: caller.client }) };
}

function publicationAnswer(operation: OperationRecord | undefined) {
  if (operation === undefined) return {};
  const result = operation.result as { outcome?: { result?: unknown } } | undefined;
  const published = PullRequestResultSchema.safeParse(result?.outcome?.result ?? operation.result);
  return { operationId: operation.id, operationStatus: operation.status, ...(operation.status === "SUCCEEDED" && published.success ? { pullRequest: { repository: published.data.repository, number: published.data.number, url: published.data.url, state: "open" } } : {}) };
}

async function performTaskAction(target: Mounted, caller: TaskCaller, taskId: string, action: string, body: unknown) {
  if (action === "pull-requests") return startManualPublication(target.runtime.flow.deps, caller, taskId, body);
  if (action === "share") { await shareTask(target.runtime.flow.deps, caller, taskId, body); return undefined; }
  const handlers = { "workflow/send-back": target.actions!.sendBack, "workflow/review-findings": (who: TaskCaller, id: string, value: unknown) => target.actions!.resolveFindings(who, id, value, "api-token"), "workflow/review": target.actions!.review, continue: target.actions!.continue };
  await handlers[action as keyof typeof handlers](caller, taskId, body);
  return undefined;
}

function feedbackOrParity(path: string, method: string): boolean {
  return isPrFeedbackPath(path, method) || parityTaskRoute(path, method) !== undefined;
}
function mutationView(target: Mounted, caller: DeployedCaller, membership: CompanyMembership) {
  return async (record: TaskRecord) => taskViewFor(target, record, caller, membership);
}
async function feedbackAnswer(target: Mounted, request: BrokerRequest, taskCaller: TaskCaller, caller: DeployedCaller, membership: CompanyMembership) {
  if (target.wiring.prFeedback === undefined) return undefined;
  if (request.method === "POST") await feedbackOwner(target.runtime.flow.deps, taskCaller, request.path.split("/")[4]!);
  // A decision, Keep or retry made with a tool's token (the CLI or an AI tool: any client that is not the Rovara web app) is audited "made via tool" (DEC 254zzz334, 375), as a plan approval from a tool is.
  return await target.wiring.prFeedback(request, taskCaller, async (_who, taskId) => {
    const record = await loadOwnedTask(target.runtime.flow.deps, taskCaller, taskId);
    return mutationView(target, caller, membership)(record);
  }, caller.webApp === true ? undefined : "tool");
}

function taskSurfaceAnswer(target: Mounted, request: BrokerRequest, taskCaller: TaskCaller, caller: DeployedCaller, membership: CompanyMembership): Promise<BrokerResponse | undefined> | undefined {
  const path = request.path.split("?")[0]!;
  if (isPrFeedbackPath(path, request.method)) return feedbackAnswer(target, request, taskCaller, caller, membership);
  // RD-2.0: the task page's new reads (spec, checks, changes, timeline), one mount; each answers the code ROUTE_NOT_SERVED (the stub reads' own answer, not the NOT_FOUND + reason `route_not_served` of an unmatched route) until its lane fills its handler (task-screen-routes.ts).
  const screen = taskScreenRoute(path, request.method);
  if (screen !== undefined) return routeTaskScreen({ flow: target.runtime.flow, blobs: target.blobs, caller: taskCaller, request, ...(target.wiring.taskRules === undefined ? {} : { taskRules: target.wiring.taskRules }), authorize: (read, task, seams) => decideRead(target, caller, membership.role, { read, task, ...(seams === undefined ? {} : { seams }) }), decide: (read) => decideRead(target, caller, membership.role, { read, taskId: screen.taskId }) }, screen);
  // RD-2d: the file behind a link of the checks read (GET /v1/app/tasks/{taskId}/evidence/{sha256}): task-evidence-file-routes.ts holds every rule.
  const file = taskEvidenceFileRoute(path, request.method);
  // The one read rule decides who may read it (a share is not shown the checks, so not their files); the route is given the decision and holds no access rule of its own.
  if (file !== undefined) return decideRead(target, caller, membership.role, { read: "evidenceFile", taskId: file.taskId }).then((decision) => readTaskEvidenceFile({ flow: target.runtime.flow, blobs: target.blobs, caller: taskCaller, audit: auditOf(target, caller), now: () => nowOf(target), decision, ...file }));
  const parity = parityTaskRoute(path, request.method);
  if (parity === undefined) return undefined;
  return routeParityTask({
    flow: target.runtime.flow, blobs: target.blobs, wiring: target.wiring, caller: taskCaller,
    decisionCaller: decisionCallerOf(caller, membership.companyId),
    view: mutationView(target, caller, membership),
    decide: (read) => decideRead(target, caller, membership.role, { read, taskId: parity.taskId }),
  }, parity, request);
}

const UNMATCHED = Symbol("unmatched");
type RouteOutcome = BrokerResponse | undefined | typeof UNMATCHED;

interface RouteContext {
  request: BrokerRequest;
  path: string;
  caller: DeployedCaller;
  membership: CompanyMembership;
  companyId: string;
  target: Mounted;
  taskCaller: TaskCaller;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** The read's step timer (task and session reads only; see read-timing.ts). */
  timer?: ReadTimer | undefined;
}

type RouteHandler = (ctx: RouteContext) => Promise<RouteOutcome>;

function requireWired<T>(value: T | undefined): T {
  // A part this install has not wired: the same code and words as ever (a Cloud already running reads them) and the stable reason a client picks its words by, so "not here" is never read from the sentence.
  if (value === undefined) throw routeNotServed(NOT_ON_THE_CORE_YET);
  return value;
}

function isValidMembership(membership: CompanyMembership | undefined): membership is CompanyMembership {
  return membership !== undefined && membership !== null && typeof membership === "object"
    && typeof membership.companyId === "string" && ORG_ID.test(membership.companyId)
    && OrgRoleSchema.safeParse(membership.role).success;
}

type MembershipResolution =
  | { kind: "ok"; membership: CompanyMembership }
  | { kind: "passthrough" }
  | { kind: "response"; response: BrokerResponse };

async function resolveCallerMembership(
  options: CoreDevRoutesOptions,
  caller: DeployedCaller,
  path: string,
  method: string,
): Promise<MembershipResolution> {
  const starting = path === TASK_START && method === "POST";
  let membership: CompanyMembership | undefined;
  try {
    membership = await options.companyOf(caller);
  } catch {
    // The involved list says "nothing" only when it is sure: a membership that could not be read is a fixed outage answer, never an empty list.
    // A membership read that FAILED (any route, not only the involved list) is the retryable 503 (membership-read.ts), never the sign-in refusal or a missing task.
    return { kind: "response", response: errorAnswer(agentXError("RUNTIME_UNAVAILABLE", path === TASK_START && method === "GET" ? INVOLVED_UNAVAILABLE : MEMBERSHIP_READ_FAILED_WORDS)) };
  }
  // A start by a person with no member company is no core company's: the old broker starts it, as before. (Every other route refuses below.)
  if (starting && (membership === undefined || membership === null)) return { kind: "passthrough" };
  // Fail closed: no member company, a malformed one, an unknown role, or a principal of another company is a sign-in refusal, never the install's company.
  if (!isValidMembership(membership) || caller.principal.companyId !== membership.companyId) return { kind: "response", response: unauthenticated() };
  return { kind: "ok", membership };
}

function isScriptTokenHiddenTaskRoute(path: string, method: string): boolean {
  return TASK_ANSWERS.test(path) || feedbackOrParity(path, method) || TASK_ACTION.test(path) || TASK_ACTION_DOOR_PATH.test(path)
    || TASK_CANCEL.test(path) || TASK_MESSAGES.test(path) || TASK_MODEL_CHANGE.test(path) || TASK_PAGE_FINDINGS.test(path) || isHostedMergePath(path, method)
    || taskEvidenceFileRoute(path, method) !== undefined || coreTaskRuleOf(path, method) !== undefined;
}

function scriptTokenPreCheck(caller: DeployedCaller, path: string, method: string): BrokerResponse | undefined {
  if (caller.scriptToken === undefined) return undefined;
  // Answering the agent or acting on a task is never a script token's, and its answer must not tell a token which task ids exist: it reads like a missing task (the boundary's own answer).
  if (isScriptTokenHiddenTaskRoute(path, method)) return errorAnswer(routeNotServed());
  // A task's proof index is refused to a script token too, but only AFTER the task is looked up: refusing it here, by path alone, told another company's token that the id is a real task (403) where an
  // id with no task reads as a missing task (404). Every other path left here names no task id.
  if (!TASK_READ.test(path) && !TASK_EVIDENCE.test(path) && scriptTokenRoute(method, path)?.permission !== "wiki") {
    return errorAnswer(agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS));
  }
  return undefined;
}

async function handleInboxOrSessionRoute(ctx: RouteContext): Promise<RouteOutcome> {
  if (INBOX_PATH.test(ctx.path)) return await inboxAnswer(ctx.target.inbox, ctx.request, ctx.taskCaller);
  if (SESSIONS.test(ctx.path)) return await sessionAnswer(ctx.target, ctx.request, ctx.taskCaller, ctx.path, ctx.timer);
  return UNMATCHED;
}

/**
 * TE-H1: the task read's `evidence` (the pictures are code-derived, so the SAME rule as the evidence file route that serves them: its read, `evidenceFile`, and its `codeDetails` decided for this reader on this request). Never for a script token
 * (the file route is not its own), never for a task with no checked code, and never a failure of the task read: a refusal or a fault leaves it out. The web app polls this read, so the cheap fact comes first: the pack for the current code is read
 * (one object read, as the testing view already does) and the access decision is asked only once that pack is known to hold pictures; a task without any pays no access lookup here. Fail closed: a decision that throws shows nothing.
 */
async function taskBrowserEvidence(ctx: RouteContext, record: TaskRecord): Promise<EvidenceView | undefined> {
  if (ctx.caller.scriptToken !== undefined || record.workflow?.candidate?.digest === undefined) return undefined;
  try {
    const mayShow = async (): Promise<boolean> => (await decideRead(ctx.target, ctx.caller, ctx.membership.role, { read: "evidenceFile", task: record })).codeDetails;
    return await taskEvidenceViewOf(ctx.target.runtime.flow.deps, ctx.target.blobs, record, mayShow);
  } catch {
    return undefined;
  }
}

async function handleTaskRead(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  if (ctx.request.method !== "GET") return undefined;
  // LIST-SPEED 1211: the read's checks ask for the task record, People list, project grant and workspace record many times; within this one request each is read from the table once (core/request-read-memo.ts). A write the read makes empties the memo.
  return withRequestReadMemo(() => readTaskOnce(ctx, taskId));
}

async function readTaskOnce(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  const { timer, target } = ctx;
  // Another company's task, or none, answers the same "not found" (the rule checks the company first). A person's own read also lets the People list's commenters and viewers read it (C6, the same
  // live rule) and someone the owner shared the task with (spec 067); a script token reads exactly as before (its own closed list), never through People.
  const { task: record, sourceCode } = await timed(timer, "decide_read", () => decideRead(target, ctx.caller, ctx.membership.role, { read: "task", taskId, deciders: true }));
  // The three parts below read different records and write none the others read: the testing view needs the block's observation written first (so those two stay in order); the task view and the e2e projection wait for nobody. All three finish before the answer, and a failure answers as the first of them in this order (allInOrder).
  const [testing, view, e2e, evidence] = await allInOrder([
    timed(timer, "testing", async () => {
      await observeHostedBlockedTask(target.runtime.flow.deps, record, target.wiring.testEnvironment?.env);
      return hostedTestingView(target.runtime.flow.deps, target.blobs, record, target.wiring.testEnvironment?.env);
    }),
    timed(timer, "task_view", () => taskViewFor(target, record, ctx.caller, ctx.membership, timer, sourceCode)),
    timed(timer, "e2e", () => applicationReadProjection(target.runtime, record, ctx.caller.principal.personId)),
    // TE-H1: the before and after pictures of the current code, as `evidence.browser` rows (optional: left out when there are none; it never fails the read).
    timed(timer, "evidence", () => taskBrowserEvidence(ctx, record)),
  ]);
  // Blocked says why and what to do next (the failed check and the end of its output, or a missing project secret); nothing for a task that is not blocked.
  const blocked = await hostedBlockedWhy(target.runtime.flow.deps, target.blobs, record, maySeeTaskMoney(target, record, ctx.caller, ctx.membership), await stopActionRule(target, record, ctx.caller, ctx.membership)).catch(() => undefined);
  return json(200, { task: { ...view, ...(testing === undefined ? {} : { testing }), ...(blocked === undefined ? {} : { blocked }), ...(evidence === undefined ? {} : { evidence }), ...e2e } });
}

/**
 * ONE-PLAN 1210 (M3): `GET /v1/dev/tasks/{taskId}/view`, the task view for this reader and nothing else, with a conditional read (`If-None-Match` names the view's ETag: 304, no body). The task read's own rule decides who may read it, the view is the
 * one `taskStandingFor` computes (the same call the task read and the list use), and the cost is shown only to a reader who sees the task's money. A deployment that does not serve the owner's moves has no view: the route is then "not on the core yet".
 */
async function handleTaskView(ctx: RouteContext, taskId: string): Promise<BrokerResponse> {
  return withRequestReadMemo(async () => taskViewAnswer(ctx.request, await viewOfTask(ctx, taskId)));
}

/** The task view for this reader (the read rule decides who may see it; see `handleTaskView`). The door answers the view as it is after a press with this very call. */
async function viewOfTask(ctx: RouteContext, taskId: string): Promise<TaskView> {
  const { target } = ctx;
  const { task: record, sourceCode } = await decideRead(target, ctx.caller, ctx.membership.role, { read: "task", taskId, deciders: true });
  const served = await target.standing?.(ctx.membership, ctx.caller, record, { forms: true });
  if (served === undefined) throw routeNotServed(NOT_ON_THE_CORE_YET);
  const money = await maySeeTaskSpend(target, record, ctx.caller, ctx.membership) ? await moneyOf(target, record).catch(() => undefined) : undefined;
  const card = await taskPlanCard(target, record, served, money, sourceCode, { membership: ctx.membership, caller: ctx.caller });
  const more = await taskViewMore(target, record, served, ctx.caller, ctx.membership);
  const view = assembleTaskView(record, served.view, { ...more, money, prChecks: served.prChecks, canMessage: await canMessageOf(target, record, ctx.caller), ...(card.card === undefined ? {} : { card: card.card }), ...(card.unavailable === undefined ? {} : { cardUnavailable: card.unavailable }) });
  // A checks-only fallback can describe older work. Require the current full proof and the reader's source permission.
  const checked = sourceCode && more.proof !== undefined && ctx.caller.scriptToken === undefined
    ? checkedCandidate(record, view) : undefined;
  return checked === undefined ? view : Object.assign(view, { checked });
}

/**
 * ONE-PLAN 1210 (Code API 1.46): `POST /v1/dev/tasks/{taskId}/actions/{actionId}`, the task view's one action door. The registry judges who may act, exactly as for the move's old route and for Slack (`task-action-routes.ts` `taskDoor`):
 * someone with no standing on the task (another company's, a stranger, a script token) is told the missing task's answer whatever they sent. The answer is the view as it is now.
 */
async function handleTaskActionDoor(ctx: RouteContext, taskId: string, actionId: string): Promise<BrokerResponse> {
  return await taskActionDoorAnswer({
    // Read when the door judges the body (a getter), so a body that is not JSON is refused only to someone with a standing on the task, like any other unreadable body (else a stranger learns the task exists).
    get body() { return jsonBodyOf(ctx.request); }, taskId, actionId, door: ctx.target.door, membership: ctx.membership, caller: ctx.caller,
    // A link action (an `href`) is opened and never pressed; any other id the registry does not know is unknown. Only such an id asks the view, and only for a reader with a standing on the task (else: no such task).
    viewActions: async () => {
      const record = await readTask(ctx.target.runtime.flow.deps, taskId);
      const served = record === undefined || record.companyId !== ctx.companyId ? undefined : await ctx.target.standing?.(ctx.membership, ctx.caller, record);
      if (served === undefined) throw taskNotFound();
      return [served.view.action, ...(served.view.secondary ?? []), served.view.stop?.action].filter((action) => action !== undefined);
    },
    view: async () => await viewOfTask(ctx, taskId),
  });
}

async function handleTaskEvidence(ctx: RouteContext, taskId: string): Promise<BrokerResponse> {
  // Exactly the task read's rule (the flow's owned read: the company, then the company's access rule; another company's task, or none, answers the same "not found"), then the pack kept for
  // exactly the task's current code, as the proof page reads it. A pack that is missing or cannot be read leaves only what Rovara recorded itself.
  const { task: record } = await decideRead(ctx.target, ctx.caller, ctx.membership.role, { read: "evidence", taskId });
  // Only now: someone who may not read the task has been told it is missing; the task's own owner's script token is told what a script token cannot do.
  if (ctx.caller.scriptToken !== undefined && scriptTokenRoute(ctx.request.method, ctx.path)?.permission !== "wiki") throw agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS);
  // The pack is read through the company-bound store (the key must name a workspace of this company and its owner), not the shared bucket as it is.
  const pack = await loadEvidencePack(hostedEvidenceBlobs({ blobs: ctx.target.blobs, store: ctx.target.runtime.flow.deps.store, companyId: ctx.target.runtime.companyId }), { ownerKey: record.ownerKey, workspaceId: record.workspaceId, taskId: record.taskId }, record.workflow?.candidate?.digest);
  // The APPROVED plan's `proves` ties each check to criteria; a plan that is missing, old, cannot be verified, or is a newer draft that is not approved ties none (the checks then show as "also checked").
  const view = await readTaskPlanDocument(record, textReaderOf(ctx.target.blobs), { document: "plan" }).catch(() => undefined);
  // G1204-100/109: the requirement counts come from the description's own table, so the task page and the pull request never disagree on "proven".
  const requirements = await requirementProofOf(ctx.target.runtime.flow.deps, record, record.workflow);
  return json(200, proofIndexOf(record.taskId, record.workflow, pack, view?.approved === true ? view.content : undefined, requirements));
}

/**
 * M1 STATUS: the `standing` (pill, phase, step, who it waits on; never the offers or the strip) and `statusView` members of a list row, from the ONE standing of the task read for this reader, asked for a ROW (`decision-only`: the offers a row never
 * carries are asked only when the pill depends on them). `task` is the one the list already read. Nothing where the deployment does not serve the owner's moves, the person has no standing, or the standing cannot be read: the row then stays as it
 * was (a client says "Status unavailable"), as the task read leaves them out. A store failure here is swallowed on purpose; the 503 for an unreadable membership is the route's own, before the list is read.
 */
function rowStatusExtras(ctx: RouteContext): InvolvedRowExtras {
  return async (task) => {
    try {
      const served = await ctx.target.standing?.(ctx.membership, ctx.caller, task, { offers: "decision-only" });
      if (served === undefined) return {};
      const row = await mergeRowOfTask(ctx.target, task, served.view);
      return { standing: rowStandingOf(served.standing), statusView: served.statusView, view: { ...taskRowViewOf(task.taskId, task.workflow, row.view), ...(row.rowProof === undefined ? {} : { rowProof: row.rowProof }) } };
    } catch {
      return {};
    }
  };
}

/**
 * A row that waits to be merged says what the merge ask table says for how much of it is proven (one proof read per merge row), with the counts for its chips; a proof that cannot be read asks for a review, never a merge. Any other row is returned as it is.
 */
async function mergeRowOfTask(target: Mounted, task: TaskRecord, core: TaskViewCore): Promise<ReturnType<typeof mergeRowOf>> {
  if (core.wait?.code !== "READY_TO_MERGE") return { view: core };
  const flow = target.runtime.flow.deps;
  // The proof is read only for the row's chips (its counts); the ask itself is the stored standing's (`personMergeView`): no no-CI or code-host read per row.
  const proof = task.workflow?.candidate === undefined ? undefined : await proofSummaryOfTask(flow, task, task.workflow).catch(() => undefined);
  const stored = await readTaskStandings(flow.store, target.runtime.companyId, task.taskId).catch(() => undefined);
  return mergeRowOf(core, proof, { stored, pullRequests: task.workflow?.pullRequests });
}

async function handleTaskReadAndStartRoute(ctx: RouteContext): Promise<RouteOutcome> {
  if (ctx.path === TASK_START && ctx.request.method === "GET") {
    // The involved list: the caller's own rows in this company, each re-checked against the live task access (the core's task read rule). Another company's task is never listed.
    // M1 STATUS: each row says where the task stands for THIS reader (the one rule, the task read's own pill and status line), so the Work list draws Code's words for the tasks a person was added to as well.
    return json(200, await listInvolvedTasks(ctx.target.runtime.flow.deps, ctx.taskCaller, involvedListOptions(new URLSearchParams(ctx.request.path.split("?")[1] ?? "")), rowStatusExtras(ctx)));
  }
  if (ctx.path === TASK_START && ctx.request.method === "POST") {
    // The core's own start (it parses the request, checks the person may start on the project, holds the admission and writes the core mark in one transaction). A retry with the
    // same request id answers the first task. The answer is the developer task view, as the old start's.
    const started = await ctx.target.runtime.flow.start({ ...ctx.taskCaller, origin: ctx.caller.client === undefined ? "cli" : "app" }, bodyOf(ctx.request));
    const record = await loadOwnedTask(ctx.target.runtime.flow.deps, ctx.taskCaller, started.task.taskId);
    return json(200, { task: await taskViewFor(ctx.target, record, ctx.caller, ctx.membership), ...queuedAnswer(started.queued) });
  }
  const task = TASK_READ.exec(ctx.path);
  if (task !== null) return await handleTaskRead(ctx, task[1]!);
  const taskView = TASK_VIEW_PATH.exec(ctx.path);
  if (taskView !== null) return await handleTaskView(ctx, taskView[1]!);
  const taskSurface = taskSurfaceAnswer(ctx.target, ctx.request, ctx.taskCaller, ctx.caller, ctx.membership);
  if (taskSurface !== undefined) return await taskSurface;
  const evidence = TASK_EVIDENCE.exec(ctx.path);
  if (evidence !== null) return await handleTaskEvidence(ctx, evidence[1]!);
  return UNMATCHED;
}

async function handleTaskCancel(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  // Served only with the company's owner rule (never Code's laptop rule on a hosted company); without it the engine boundary says "not on the core yet" to a reader, and a missing task to anyone else.
  if (ctx.target.runtime.flow.deps.access.ownerActing === undefined) return undefined;
  // The task's owner, or a live owner or admin of the task's company (the role is membership's, read for this request; the task's company is checked against it). Anyone who may not
  // read the task gets the missing task's answer whatever they sent; a reader who may not stop gets fixed words. One request id is one stop.
  const stopped = await stopTaskOnRequest(ctx.target.runtime.flow.deps, { ...ctx.taskCaller, companyRole: ctx.membership.role }, taskId, () => jsonBodyOf(ctx.request));
  return json(200, { task: await taskViewFor(ctx.target, stopped.task, ctx.caller, ctx.membership) });
}

async function handleTaskModelChange(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  // Served only with the company's owner rule, like the stop (the standing it uses): without it the engine boundary answers as it does for the other task moves.
  if (ctx.target.runtime.flow.deps.access.ownerActing === undefined) return undefined;
  const changed = await setTaskModelChange(ctx.target.runtime.flow.deps, { ...ctx.taskCaller, companyRole: ctx.membership.role }, taskId, jsonBodyOf(ctx.request));
  return json(200, { task: await taskViewFor(ctx.target, changed, ctx.caller, ctx.membership) });
}

async function handleTaskAction(ctx: RouteContext, taskId: string, actionName: string): Promise<BrokerResponse | undefined> {
  // Not wired here: the caller of these routes (the engine boundary) tells a person who may read the task that it is not on the core yet, and anyone else that there is no such task.
  if (ctx.target.actions === undefined) return undefined;
  // The task is read first, so someone who may not see it reads "no such task" whatever they sent (a body the move refuses would otherwise tell them the task exists). Review findings load through their own rule (G1206-256), so a reader who is not on the task's People list hears why.
  const loadMoveTask = (): Promise<TaskRecord> => actionName === "workflow/review-findings" ? loadFindingsTask(ctx, taskId) : loadOwnedTask(ctx.target.runtime.flow.deps, ctx.taskCaller, taskId);
  await loadMoveTask();
  // The body as JSON, judged by the move's own schema (its words name the field), as the old workflow routes do.
  const body = jsonBodyOf(ctx.request);
  // Each move re-checks who acts (owner or co-owner, else "no such task"), the revision they saw, and the round's money, and writes nothing on a refusal.
  const publication = await performTaskAction(ctx.target, ctx.taskCaller, taskId, actionName, body);
  return await committedResponse(async () => {
    const record = await loadMoveTask();
    return json(200, { ...publicationAnswer(publication), task: await taskViewFor(ctx.target, record, ctx.caller, ctx.membership) });
  });
}

async function handleTaskRule(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  // Not wired here: the engine boundary tells a person who may read the task that it is not on the core yet, and anyone else that there is no such task.
  if (ctx.target.wiring.taskRules === undefined) return undefined;
  // The task, from the caller's OWN company (membership's): another company's task, or none, reads "no such task" before any rule is asked.
  const record = await readTask(ctx.target.runtime.flow.deps, taskId);
  if (record === undefined || record.companyId !== ctx.companyId) throw agentXError("TASK_NOT_FOUND", `no task ${taskId} of yours`);
  return await ctx.target.wiring.taskRules.route({
    request: ctx.request, path: ctx.path, person: { developerId: ctx.caller.principal.personId, name: ctx.caller.principal.displayName }, companyId: ctx.target.runtime.companyId,
    task: record, store: ctx.target.runtime.flow.deps.store,
    authorize: (read, seams) => decideRead(ctx.target, ctx.caller, ctx.membership.role, { read, task: record, ...(seams === undefined ? {} : { seams }) }),
  });
}

/**
 * The task, for a caller who may answer its review findings (the move's own rule, `loadTaskAsFindingsAcceptor`: its owner or a People co-owner only, owner decision G1206-256). A person the one read rule lets see the task
 * page (an org owner or a project admin who is not on its People list, a People reader) is refused in fixed words; anyone else reads "no such task".
 */
async function loadFindingsTask(ctx: RouteContext, taskId: string): Promise<TaskRecord> {
  try {
    return (await loadTaskAsFindingsAcceptor(ctx.target.runtime.flow.deps, ctx.taskCaller, taskId)).task;
  } catch (error) {
    if (!(error instanceof AgentXError) || error.code !== "TASK_NOT_FOUND" || ctx.caller.scriptToken !== undefined) throw error;
    const seesPage = await decideRead(ctx.target, ctx.caller, ctx.membership.role, { read: "task", taskId }).then(() => true, () => false);
    if (!seesPage) throw error;
    throw agentXError("FORBIDDEN", FINDINGS_ACCEPT_PEOPLE_ONLY, { reason: "not_yours", writes: "none" });
  }
}

/** The page route's body as an object (anything else is the move's own refusal, which names the field). */
const findingsBodyOf = (body: unknown): Record<string, unknown> => (typeof body === "object" && body !== null && !Array.isArray(body) ? { ...body } : {});

/**
 * The answers a findings body carries, as the door reads its form: one per resolution, with its own note. A body the move's schema refuses has none here, and the move refuses it.
 * The rules are judged on the task as read here, so a new decision for any other revision or code is refused as out of date before they are: the move then commits only at that same revision (its own check), so the
 * findings judged (which are security, which are open) are exactly the ones it records, never a newer round's read between the two.
 */
function answersOfBody(workflow: WorkflowSnapshot, body: Record<string, unknown>): Answer[] {
  const parsed = WorkflowResolveFindingsInputSchema.safeParse(body);
  // A repeat of a decision already made is the move's own answer (the first one's, or a refusal) and writes nothing, so it is not judged again here.
  if (!parsed.success || workflow.decisions.some((decision) => decision.requestId === parsed.data.requestId)) return [];
  if (parsed.data.expectedRevision !== workflow.revision || parsed.data.candidateDigest !== workflow.candidate?.digest) throw agentXError("CHANGE_STALE", FINDINGS_OUT_OF_DATE, { reason: "stale", writes: "none" });
  return parsed.data.resolutions.map((resolution) => ({ findingId: resolution.findingId, action: resolution.action, note: resolution.note }));
}

async function handleTaskPageFindings(ctx: RouteContext, taskId: string): Promise<BrokerResponse> {
  // The web page's own act: anyone else (the CLI's token, an AI tool's, another full-access client) is refused before anything is read, whatever they sent.
  if (ctx.caller.webApp !== true) throw agentXError("FORBIDDEN", SECURITY_ACCEPT_ON_THE_PAGE, { reason: "security_accept_on_page" });
  // Served only with the owner moves' own wiring (the money cap and the company's owner rule); otherwise fixed words, the same for every task id.
  const actions = requireWired(ctx.target.actions);
  // The task's owner or a People co-owner only (G1206-256): a reader who is not (an org owner or project admin included) is refused in fixed words; anyone else, another company's task, or none, reads "no such task".
  const task = await loadFindingsTask(ctx, taskId);
  // ONE DOOR: the same rules the action door's `findings.resolve` holds (`requireFindingsRules`): a security accept needs its own reason per finding and the tick (`securityAck`), and only from the web app. The tick is read and
  // taken off the body (the move's own schema is strict); the rest is the move's own body, so the revision and digest they saw, who accepts and the override rows are the engine's, as at the door.
  const { [PAGE_ROUTE_TICK_FIELD]: tick, ...body } = findingsBodyOf(jsonBodyOf(ctx.request));
  if (task.workflow !== undefined) requireFindingsRules(task.workflow, answersOfBody(task.workflow, body), { via: "page", webApp: true }, typeof tick === "string" ? tick : undefined);
  // The move re-checks who accepts, the revision and digest they saw, and the round's money, then the security-accept rule (the web app's client, `via: "page"`); a refusal writes nothing.
  await actions.resolveFindings({ ...ctx.taskCaller, webApp: true }, taskId, body, "page");
  return await committedResponse(async () => {
    const record = await loadFindingsTask(ctx, taskId);
    return json(200, { task: await taskViewFor(ctx.target, record, ctx.caller, ctx.membership) });
  });
}

function handleHostedMerge(ctx: RouteContext): Promise<BrokerResponse> {
  // DEC 254zzz94: the Merge button (hosted-merge-routes.ts holds every rule: the website only for a press, who may merge, Rovara's checks and GitHub's mergeable state, one merge at a time, audit).
  const audit = auditOf(ctx.target, ctx.caller);
  return routeHostedMerge({
    request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, flow: ctx.target.runtime.flow.deps, wiring: ctx.target.wiring.merge, audit,
    now: () => nowOf(ctx.target), webApp: ctx.caller.webApp === true, ...(ctx.log === undefined ? {} : { log: ctx.log }),
  });
}

async function handleTaskAnswers(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  // Served only with the company's owner rule (never Code's laptop rule on a hosted company); without it the engine boundary says "not on the core yet" to a reader, and a missing task to anyone else.
  if (ctx.target.runtime.flow.deps.access.ownerActing === undefined) return undefined;
  // Only the task's owner (People owners count; a company admin who is not one does not). Anyone who may not read the task gets the missing task's answer whatever they sent; a
  // reader who is not its owner gets fixed words. One request id is one answer, and the round asked is checked.
  const answered = await answerTaskOnRequest(ctx.target.runtime.flow.deps, ctx.taskCaller, taskId, () => jsonBodyOf(ctx.request));
  return json(200, { task: await taskViewFor(ctx.target, answered.task, ctx.caller, ctx.membership) });
}

/** The body of a message to Rovara: strict, so nothing else is read from the client. `kind` is accepted for the website's own sake (it sends `steer`); a comment is Cloud's own and never comes here. */
const TaskMessageBodySchema = z.object({ requestId: z.string().uuid(), kind: z.literal("steer").optional(), text: z.string().max(TASK_MESSAGE_MAX_CHARS * 4) }).strict();

async function handleTaskMessage(ctx: RouteContext, taskId: string): Promise<BrokerResponse | undefined> {
  // Served only with the company's owner rule (never Code's laptop rule on a hosted company); without it the engine boundary says "not on the core yet" to a reader, and a missing task to anyone else.
  const flow = ctx.target.runtime.flow.deps;
  if (flow.access.ownerActing === undefined) return undefined;
  // The task is read and the sender judged BEFORE the body, so someone who may not see the task learns nothing from what they sent; the same rule as answering the agent.
  const { task, fence } = await requireMessageStanding(flow, ctx.taskCaller, taskId);
  const body = TaskMessageBodySchema.safeParse(jsonBodyOf(ctx.request));
  if (!body.success) throw agentXError("CONFIG_INVALID", "A message needs a request ID (a UUID) and its text. Comments are kept on Rovara's website, not sent here.");
  const person = { developerId: developerIdOf(ctx.caller.principal), name: ctx.caller.principal.displayName.trim().slice(0, 200) || "Rovara member" };
  const result = await postTaskMessage(flow, { taskId: task.taskId, channel: "web", key: `${person.developerId}\u0000${body.data.requestId}`, person, text: body.data.text, fence });
  if (result.outcome === "not_allowed") throw taskNotFound();
  if (result.outcome === "refused") throw agentXError(result.reason === "rate_limited" ? "TASK_BUSY" : "CONFIG_INVALID", result.words, { writes: "none" });
  return json(result.repeated ? 200 : 201, { message: result.message });
}

async function handleTaskControlRoute(ctx: RouteContext): Promise<RouteOutcome> {
  const cancel = TASK_CANCEL.exec(ctx.path);
  if (cancel !== null) return await handleTaskCancel(ctx, cancel[1]!);
  const modelChange = TASK_MODEL_CHANGE.exec(ctx.path);
  if (modelChange !== null) return await handleTaskModelChange(ctx, modelChange[1]!);
  const action = TASK_ACTION.exec(ctx.path);
  if (action !== null) return await handleTaskAction(ctx, action[1]!, action[2]!);
  const door = TASK_ACTION_DOOR_PATH.exec(ctx.path);
  if (door !== null) return await handleTaskActionDoor(ctx, door[1]!, door[2]!);
  const rule = coreTaskRuleOf(ctx.path, ctx.request.method);
  if (rule !== undefined) return await handleTaskRule(ctx, rule.taskId);
  const pageFindings = TASK_PAGE_FINDINGS.exec(ctx.path);
  if (pageFindings !== null) return await handleTaskPageFindings(ctx, pageFindings[1]!);
  if (isHostedMergePath(ctx.path, ctx.request.method)) return await handleHostedMerge(ctx);
  const answers = TASK_ANSWERS.exec(ctx.path);
  if (answers !== null) return await handleTaskAnswers(ctx, answers[1]!);
  const messages = TASK_MESSAGES.exec(ctx.path);
  if (messages !== null) return await handleTaskMessage(ctx, messages[1]!);
  return UNMATCHED;
}

async function handleDecisionRoute(ctx: RouteContext): Promise<BrokerResponse> {
  const decisions = requireWired(ctx.target.wiring.decisions);
  const body = ctx.request.method === "GET" ? {} : bodyOf(ctx.request);
  const url = new URL(ctx.request.path, "http://core");
  const decisionCaller = decisionCallerOf(ctx.caller, ctx.companyId);
  const reply = await routeDecisionCards(decisions, decisionCaller, { method: ctx.request.method, pathname: ctx.path, searchParams: url.searchParams, body });
  if (reply === undefined) throw routeNotServed();
  return json(reply.statusCode, reply.body);
}

async function handleDecisionsAndModelsRoute(ctx: RouteContext): Promise<RouteOutcome> {
  if (DECISIONS.test(ctx.path)) return await handleDecisionRoute(ctx);
  if (ctx.path === AGENT_MODELS_PATH) {
    const choice = requireWired(ctx.target.wiring.modelChoice);
    return await agentModelRoute({
      method: ctx.request.method, body: ctx.request.body, query: ctx.request.path.split("?")[1], principal: ctx.caller.principal, role: ctx.membership.role, choice,
      audit: ctx.target.wiring.auditFor === undefined ? undefined : ctx.target.wiring.auditFor(ctx.caller, ctx.target.runtime.flow.deps.audit),
    });
  }
  if (ctx.path === MODEL_POLICY_PATH || ctx.path === MODEL_POLICY_PREVIEW_PATH) {
    const choice = requireWired(ctx.target.wiring.modelChoice);
    return await modelPolicyRoute({
      method: ctx.request.method, body: ctx.request.body, query: ctx.request.path.split("?")[1], principal: ctx.caller.principal, role: ctx.membership.role, choice,
      audit: ctx.target.wiring.auditFor === undefined ? undefined : ctx.target.wiring.auditFor(ctx.caller, ctx.target.runtime.flow.deps.audit),
    }, ctx.path === MODEL_POLICY_PREVIEW_PATH ? "preview" : ctx.request.method === "PUT" ? "save" : "record");
  }
  return UNMATCHED;
}

async function assertScriptTokenWikiAccess(ctx: RouteContext): Promise<void> {
  if (ctx.caller.scriptToken === undefined) return;
  // Re-read scope in the live member company's store: a verified token id alone grants no wiki access.
  const route = scriptTokenRoute(ctx.request.method, ctx.path);
  const token = await readScriptToken({ store: ctx.target.runtime.flow.deps.store }, ctx.companyId, ctx.caller.scriptToken.tokenId);
  const tokensWiring = ctx.target.wiring.scriptTokens;
  if (tokensWiring === undefined || !(tokensWiring.enabled ?? scriptTokensEnabled)()) throw agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS);
  if (route?.permission !== "wiki" || route.project !== "path") throw agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS);
  if (token === undefined || scriptTokenStatus(token, nowOf(ctx.target)) !== "active") throw agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS);
  const matchesPerson = token.personId === undefined || token.personId === ctx.caller.principal.personId;
  if (!matchesPerson || token.developerId !== developerIdOf(ctx.caller.principal) || token.createdRole !== ctx.membership.role) throw agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS);
  if (!token.permissions.includes("wiki") || !token.projects.includes(route.name)) throw agentXError("FORBIDDEN", NOT_FOR_SCRIPT_TOKENS);
}

async function handleSetupAndWikiRoute(ctx: RouteContext): Promise<RouteOutcome> {
  if (isHostDecidePath(ctx.path, ctx.request.method)) {
    // NETWORK-B: the address list's two routes (the run's journal with its address asks, and Allow or refuse): the company's own runtime, the caller's live standing on the project (read inside), the request's audit sink naming the caller.
    return await routeHostedHostDecide({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, client: ctx.caller.client, webApp: ctx.caller.webApp === true, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.setupRun),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isWikiMapPath(ctx.path, ctx.request.method)) {
    // Wiki W0: the company's own runtime, the caller's live standing on the project (read inside), the company's code host.
    return await routeHostedWikiMap({ request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.wikiMap), now: () => nowOf(ctx.target), log: ctx.log });
  }
  if (isWikiPath(ctx.path, ctx.request.method)) {
    // Lead 4 W2: the member company's own store; the caller's live standing on the project is read inside (any project role reads).
    await assertScriptTokenWikiAccess(ctx);
    return await routeHostedWiki({ request: ctx.request, path: ctx.path, personId: ctx.caller.principal.personId, companyId: ctx.target.runtime.companyId, store: ctx.target.runtime.flow.deps.store, wiring: requireWired(ctx.target.wiring.wiki), now: () => nowOf(ctx.target), webApp: ctx.caller.webApp === true });
  }
  if (isWikiCorrectionPath(ctx.path, ctx.request.method)) {
    // Lead 4 C1: the same member company's own store; the caller's role on the project is read live inside (never from the request).
    return await routeHostedWikiCorrections({ request: ctx.request, path: ctx.path, personId: ctx.caller.principal.personId, companyId: ctx.target.runtime.companyId, store: ctx.target.runtime.flow.deps.store, wiring: requireWired(ctx.target.wiring.wikiCorrections), now: () => nowOf(ctx.target) });
  }
  if (isReportPath(ctx.path, ctx.request.method)) {
    // Lead 4 A1/A2: the company's own runtime, the caller's live role from membership, the request's audit sink naming the caller.
    return await routeHostedReport({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, role: ctx.membership.role, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.report),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  return UNMATCHED;
}

async function handleProjectOpsRoute(ctx: RouteContext): Promise<RouteOutcome> {
  if (isUpkeepPath(ctx.path, ctx.request.method)) {
    // Lead 4 N1: the company's own runtime, the caller's live standing on the project (read inside), the request's audit sink naming the caller.
    return await routeHostedUpkeep({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.upkeep), webApp: ctx.caller.webApp === true,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isEvalCheckPath(ctx.path, ctx.request.method)) {
    // L4-EVCI2: the company's own runtime, the caller's live standing on the project (read inside), the request's audit sink naming the caller.
    return await routeHostedEvalCheck({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.evalCheck),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target), log: ctx.log, webApp: ctx.caller.webApp === true,
    });
  }
  if (isProjectRulesPath(ctx.path, ctx.request.method)) {
    // PER-REPO RULES: the company's own runtime and store; the live company role (membership's) and the project grant are read for this request; the request's audit sink names the caller. Served only where the rules are the app's.
    return await routeProjectRules({
      flow: ctx.target.runtime.flow.deps, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, members: ctx.target.wiring.members, webApp: ctx.caller.webApp === true,
      path: ctx.path, request: ctx.request, playbook: ctx.target.wiring.playbook, audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isProjectBrowserEvidencePath(ctx.path, ctx.request.method)) {
    // TE-H1: the project's browser-evidence recipe. The company's own runtime and store; the live company role (membership's) and the project grant are read for this request; the request's audit sink names the caller. A script token is refused before it gets here.
    return await routeProjectBrowserEvidence({
      flow: ctx.target.runtime.flow.deps, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, members: ctx.target.wiring.members,
      path: ctx.path, request: ctx.request, audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isKnownFailingPath(ctx.path, ctx.request.method)) {
    return await routeKnownFailing({ flow: ctx.target.runtime.flow.deps, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, members: ctx.target.wiring.members, webApp: ctx.caller.webApp === true, path: ctx.path, request: ctx.request, ...(ctx.target.wiring.testEnvironment === undefined ? {} : { env: ctx.target.wiring.testEnvironment.env }) });
  }
  if (isIntakePath(ctx.path, ctx.request.method)) {
    // R1 + L1 6.2b: the company's own runtime, the caller's live standing on the project (read inside); the company's intake is built by the root, so an install without it is "not on the core".
    const wiring = requireWired(ctx.target.wiring.intake);
    const intake = requireWired(wiring.intake());
    return await routeHostedIntake({ request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring, intake });
  }
  if (isProjectSecretsPath(ctx.path, ctx.request.method)) {
    // SECRETS: the company's own runtime and store; the standing is read live for this request; the request's audit sink names the caller. No route answers a stored value.
    return await routeHostedProjectSecrets({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.projectSecrets),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isFixtureDocsPath(ctx.path, ctx.request.method)) {
    // Fakes of outside APIs: the documentation page a project admin names for a service with no built-in source. The standing is the ticket settings' (read live inside); the request's audit sink names the caller.
    return await routeHostedFixtureDocs({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.ticketUpdates),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isTicketUpdatesPath(ctx.path, ctx.request.method)) {
    // Audit gap 11b: the company's own runtime and store, the caller's live standing on the project (read inside), the request's audit sink naming the caller.
    return await routeHostedTicketUpdates({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.ticketUpdates),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  return UNMATCHED;
}

async function handleCompanyAndToolsRoute(ctx: RouteContext): Promise<RouteOutcome> {
  if (isPackageRegistriesPath(ctx.path, ctx.request.method)) {
    // PRIVATE-PACKAGES P1b: the company's own runtime and store; the role is membership's, read for this request; the request's audit sink names the caller. No route answers a stored token.
    return await routeHostedPackageRegistries({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, role: ctx.membership.role, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.packageRegistries),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isCompanyRecordsPath(ctx.path, ctx.request.method)) {
    // COMPANY-MOVE part A: the company's limits, rules, AI choice and lessons switch. The role is membership's, read for this request; a write is the web app's own client (checked where the caller is authenticated).
    return await routeCompanyRecords({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, store: ctx.target.runtime.flow.deps.store,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target), gateway: ctx.target.wiring.companyRecordsGateway,
    });
  }
  if (isIdentityLinkingSettingPath(ctx.path, ctx.request.method)) {
    // Identity linking design 1207 (C2): the company's "Recognise people by their work email" switch. The company's own store; the live role from membership (read for this request) decides inside: an owner or admin reads and changes it; the audit event commits with the change.
    return await routeHostedIdentityLinkingSetting({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, store: ctx.target.runtime.flow.deps.store,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isDesignReviewCompanyPath(ctx.path, ctx.request.method)) {
    // The company's design review setting (owner 2026-12-11): allow or forbid it, and the stricter-only lock. The company's own store; the live role from membership (read for this request) decides inside: an owner or admin reads and changes it; the audit event commits with the change.
    return await routeHostedDesignReviewCompany({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, store: ctx.target.runtime.flow.deps.store,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isAgentGuardrailsPath(ctx.path, ctx.request.method)) {
    // What Rovara may do on its own: the company's own store; the live role from membership (read for this request) decides inside: any member reads, an owner or admin changes; the audit entry commits with the change.
    return await routeHostedAgentGuardrails({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, store: ctx.target.runtime.flow.deps.store,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isWikiAutoDefaultPath(ctx.path, ctx.request.method)) {
    // Batch WIKI-AUTO-SWITCH: the company's default for new projects' automatic wiki build. The company's own store; the live role from membership (read for this request) decides inside; the audit event is written before the row.
    return await routeHostedWikiAutoDefault({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, store: ctx.target.runtime.flow.deps.store,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isSystemRunsPath(ctx.path, ctx.request.method)) {
    // L4-P3: the company's one control over Rovara's automatic runs. The role is membership's, read for this request; the ceiling is the upkeep wiring's.
    const upkeep = requireWired(ctx.target.wiring.upkeep);
    return await routeHostedSystemRuns({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, role: ctx.membership.role, available: upkeep.available, webApp: ctx.caller.webApp === true,
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target),
    });
  }
  if (isWikiBuildPath(ctx.path, ctx.request.method)) {
    // Lead 4 W4: the company's own runtime, the caller's live standing on the project (read inside), the request's audit sink naming the caller.
    return await routeHostedWikiBuild({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, client: ctx.caller.client, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps, wiring: requireWired(ctx.target.wiring.wikiBuild),
      audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target), log: ctx.log,
    });
  }
  if (isStartSuggestPath(ctx.path, ctx.request.method)) {
    // Lead 4 J3: the member company's own role read live inside; nothing is started; only the hourly counter row (ids and a count) is stored.
    return await routeHostedStartSuggest({ request: ctx.request, path: ctx.path, personId: ctx.caller.principal.personId, companyId: ctx.target.runtime.companyId, store: ctx.target.runtime.flow.deps.store, wiring: requireWired(ctx.target.wiring.startSuggest), now: () => nowOf(ctx.target), log: ctx.log });
  }
  if (isAnswersPath(ctx.path, ctx.request.method)) {
    // Lead 4 J1: the member company's own store and code; the caller's live standing on the project is read inside (any project role asks).
    return await routeHostedAnswers({
      request: ctx.request, path: ctx.path, personId: ctx.caller.principal.personId, companyId: ctx.target.runtime.companyId, store: ctx.target.runtime.flow.deps.store, wiring: requireWired(ctx.target.wiring.answers), now: () => nowOf(ctx.target), log: ctx.log,
      tasks: answerTasks(ctx.target, ctx.caller, ctx.membership.role),
    });
  }
  if (isEnvironmentSessionPath(ctx.path, ctx.request.method)) {
    // SESSION-1: the Get ready session. The run is a setup-agent task, so it starts under the setup run's own standing and audit; the project's code repositories are the answers' own.
    return await routeHostedEnvironmentSession({
      request: ctx.request, path: ctx.path, principal: ctx.caller.principal, client: ctx.caller.client, companyId: ctx.target.runtime.companyId, flow: ctx.target.runtime.flow.deps,
      wiring: requireWired(ctx.target.wiring.setupRun), session: requireWired(ctx.target.wiring.environmentSession), audit: auditOf(ctx.target, ctx.caller), now: () => nowOf(ctx.target), log: ctx.log,
    });
  }
  if (isEnvironmentBuildsPath(ctx.path, ctx.request.method)) {
    // SAVE: the project's saved machines and Rebuild now; the caller's live standing on the project is read inside (any project role reads, a project administrator rebuilds).
    return await routeHostedEnvironmentBuilds({
      request: ctx.request, path: ctx.path, personId: ctx.caller.principal.personId, companyId: ctx.target.runtime.companyId, store: ctx.target.runtime.flow.deps.store, audit: auditOf(ctx.target, ctx.caller),
      wiring: requireWired(ctx.target.wiring.setupRun), builds: ctx.target.wiring.savedEnv ?? { enabled: false }, now: () => nowOf(ctx.target),
    });
  }
  if (isEnvironmentScanPath(ctx.path, ctx.request.method)) {
    // SCAN: one repository's free scan; the caller's live standing on the project is read inside (any project role). The code host wiring is the answers read's own.
    return await routeHostedEnvironmentScan({
      request: ctx.request, path: ctx.path, personId: ctx.caller.principal.personId, companyId: ctx.target.runtime.companyId, store: ctx.target.runtime.flow.deps.store, wiring: requireWired(ctx.target.wiring.answers),
      now: () => nowOf(ctx.target), log: ctx.log,
    });
  }
  if (isAgentDirectoryPath(ctx.path, ctx.request.method)) {
    // Lead 4 L4-MF3: the company-wide agent directory. The live role from membership (read for this request) decides inside: only a company owner or administrator reads it.
    return await routeHostedAgentDirectory({
      request: ctx.request, path: ctx.path, companyId: ctx.target.runtime.companyId, role: ctx.membership.role, developerId: developerIdOf(ctx.caller.principal),
      store: ctx.target.runtime.flow.deps.store, audit: ctx.target.runtime.flow.deps.audit, now: () => nowOf(ctx.target),
    });
  }
  return UNMATCHED;
}

async function handleStartEstimates(ctx: RouteContext, project: string): Promise<BrokerResponse> {
  requireWired(ctx.target.wiring.canReadProject);
  if (!(await mayReadProject(ctx.target, ctx.caller, ctx.membership, project))) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  const parsed = parsePreviewRequestV2(jsonBodyOf(ctx.request));
  if (parsed === undefined) throw agentXError("CONFIG_INVALID", "invalid start estimate request");
  const context = await ctx.target.wiring.startEstimates?.(project) ?? { policyRevision: "unavailable", stages: {}, limits: [] };
  const quote = await startEstimates({ store: ctx.target.runtime.flow.deps.store }, { orgId: ctx.companyId, project, request: parsed, asOf: new Date(nowOf(ctx.target)).toISOString(), context });
  return json(200, roleMay(ctx.membership.role, "project.start_estimates.full") ? quote : restrictPreviewV2(quote));
}

async function handlePlaybook(ctx: RouteContext, project: string): Promise<BrokerResponse> {
  const playbook = requireWired(ctx.target.playbook);
  requireWired(ctx.target.wiring.canReadProject);
  // A project the person may not read, and one that does not exist, answer the same words. A live company owner or admin needs no grant on a project of THEIR company (GET only: a write is the old broker's).
  if (!(await mayReadProject(ctx.target, ctx.caller, ctx.membership, project))) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  const answer = (await playbook.routes(ctx.request)) ?? errorAnswer(agentXError("NOT_FOUND", PROJECT_NOT_FOUND));
  return answer.statusCode === 404 ? errorAnswer(agentXError("NOT_FOUND", PROJECT_NOT_FOUND)) : answer;
}

function testEnvironmentApprovalErrorCode(reason: string): "NOT_AVAILABLE_HERE" | "CHANGE_STALE" | "NOT_FOUND" | "FORBIDDEN" {
  if (reason === "off") return "NOT_AVAILABLE_HERE";
  if (reason === "stale") return "CHANGE_STALE";
  if (reason === "not_found" || reason === "not_wired") return "NOT_FOUND";
  return "FORBIDDEN";
}

async function handleTestEnvironmentApprove(ctx: RouteContext, project: string): Promise<BrokerResponse> {
  const approval = requireWired(ctx.target.wiring.testEnvironmentApproval);
  const canRead = requireWired(ctx.target.wiring.canReadProject);
  // A live company owner or admin (the risk rule's top approvers, who need no grant on the project), or a person the company lets read the project; anyone else gets the words of a missing project
  // and nothing is decided for them. A project that does not exist is the decision's own "not found" for an owner or admin.
  if (!roleMay(ctx.membership.role, "project.read") && !(await canRead(ctx.caller.principal.personId, project).catch(orIfNotMembershipFailure(false)))) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  const parsedBody = ApproveTestEnvironmentBodySchema.safeParse(jsonBodyOf(ctx.request));
  if (!parsedBody.success) throw agentXError("CONFIG_INVALID", `${parsedBody.error.issues[0]?.path.join(".") || "body"}: invalid`);
  const result = await approval.approve({ personId: ctx.caller.principal.personId, project, approval: parsedBody.data });
  if (result.ok) return json(200, { project, message: result.message });
  // The decision's own words (fixed, never an echo); the status by reason.
  throw agentXError(testEnvironmentApprovalErrorCode(result.reason), result.message);
}

async function handleTestEnvironment(ctx: RouteContext, project: string): Promise<BrokerResponse> {
  const wired = requireWired(ctx.target.wiring.testEnvironment);
  requireWired(ctx.target.wiring.canReadProject);
  // A project the person may not read, and one that does not exist, answer the same words; nothing is read for it. A live company owner or admin (the role is membership's, read for this request)
  // needs no grant on a project of THEIR company (the same reach as approving; the project must exist in that company); anyone else needs the grant.
  if (!(await mayReadProject(ctx.target, ctx.caller, ctx.membership, project))) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  return json(200, await testEnvironmentAnswer(ctx.target, wired, project));
}

async function handleSavedEnvImage(ctx: RouteContext, project: string): Promise<BrokerResponse> {
  const wired = requireWired(ctx.target.wiring.savedEnv);
  const canRead = requireWired(ctx.target.wiring.canReadProject);
  // A project the person may not read, and one that does not exist, answer the same words; nothing is read for it.
  if (!(await canRead(ctx.caller.principal.personId, project).catch(orIfNotMembershipFailure(false)))) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  // The company is the membership's (the runtime's), never the request's. Role "viewer": a reader never gets Reset or the setting control, whatever their grant (the writes are not on the core here).
  const deps = { store: documentSavedEnvStore({ store: ctx.target.runtime.flow.deps.store, audit: ctx.target.runtime.flow.deps.audit }), session: { config: { enabled: wired.enabled === true } }, now: () => nowOf(ctx.target) };
  const panel = await savedEnvPanel(deps, { orgId: ctx.target.runtime.companyId, projectId: project }, { projectRole: "viewer" });
  if (!panel.ok) throw agentXError("NOT_FOUND", SAVED_ENV_OFF);
  return json(200, SavedEnvPanelSchema.parse(panel.panel));
}

async function handleProjectStateRoute(ctx: RouteContext): Promise<RouteOutcome> {
  const preview = START_ESTIMATES.exec(ctx.path);
  if (preview !== null) return await handleStartEstimates(ctx, preview[1]!);
  const playbook = PLAYBOOK.exec(ctx.path);
  if (playbook !== null) return await handlePlaybook(ctx, playbook[1]!);
  const approveEnvironment = TEST_ENVIRONMENT_APPROVE.exec(ctx.path);
  if (approveEnvironment !== null) return await handleTestEnvironmentApprove(ctx, approveEnvironment[1]!);
  const testEnvironment = TEST_ENVIRONMENT.exec(ctx.path);
  if (testEnvironment !== null) return await handleTestEnvironment(ctx, testEnvironment[1]!);
  const savedEnvImage = SAVED_ENV_IMAGE.exec(ctx.path);
  if (savedEnvImage !== null) return await handleSavedEnvImage(ctx, savedEnvImage[1]!);
  return UNMATCHED;
}

async function handleCreateScriptToken(
  ctx: RouteContext,
  deps: Parameters<typeof createScriptToken>[0],
  scriptCaller: ScriptTokenCaller,
): Promise<BrokerResponse> {
  // Refuse the role before reading the body; core creation enforces it too.
  if (!roleMay(scriptCaller.orgRole, "keys.create")) throw agentXError("FORBIDDEN", SCRIPT_TOKEN_CREATE_ADMIN_ONLY);
  // Owner DEC 254zzz91: a long-lived credential is made only from the Rovara website's own client, never by a CLI or AI-tool token.
  if (ctx.caller.webApp !== true) throw agentXError("FORBIDDEN", ON_THE_WEBSITE_MESSAGE);
  const canRead = requireWired(ctx.target.wiring.canReadProject);
  const cap = ctx.target.wiring.sessionCapSeconds;
  if (cap !== undefined && (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap <= 0)) throw agentXError("RUNTIME_UNAVAILABLE", SESSION_CAP_UNREADABLE);
  // A token is made only for projects this person may read now; one they may not read answers exactly like a missing one.
  // The record keeps how the maker signed in (the verified token's amr, when known), and the token never outlives the install's session cap.
  const made = await createScriptToken(deps, scriptCaller, bodyOf(ctx.request), async (project) => {
    if (!(await canRead(ctx.caller.principal.personId, project).catch(orIfNotMembershipFailure(false)))) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  }, { ...(cap === undefined ? {} : { lifetimeCapSeconds: cap }), ...(ctx.caller.amr === undefined ? {} : { signIn: { amr: ctx.caller.amr } }) });
  return json(201, made);
}

async function handleScriptTokenRoute(ctx: RouteContext): Promise<RouteOutcome> {
  const tokens = SCRIPT_TOKENS.exec(ctx.path);
  if (tokens === null) return UNMATCHED;
  const enabled = ctx.target.wiring.scriptTokens?.enabled ?? (() => scriptTokensEnabled());
  if (ctx.target.wiring.scriptTokens === undefined || !enabled()) throw routeNotServed();
  const audit = auditOf(ctx.target, ctx.caller);
  const deps = { store: ctx.target.runtime.flow.deps.store, audit, now: () => nowOf(ctx.target) };
  // Read live for this request: the role controls creation and whether list/revoke reach every company token or only the caller's own.
  const scriptCaller: ScriptTokenCaller = { developerId: developerIdOf(ctx.caller.principal), personId: ctx.caller.principal.personId, orgId: ctx.companyId, orgRole: ctx.membership.role };
  if (tokens[1] === undefined && ctx.request.method === "POST") return await handleCreateScriptToken(ctx, deps, scriptCaller);
  if (tokens[1] === undefined && ctx.request.method === "GET") return json(200, { canCreate: roleMay(scriptCaller.orgRole, "keys.create"), tokens: await listScriptTokens(deps, scriptCaller, async (developerId) => (developerId === scriptCaller.developerId ? ctx.caller.principal.displayName : undefined)) });
  if (tokens[1] !== undefined && ctx.request.method === "POST") return json(200, { token: await revokeScriptToken(deps, scriptCaller, tokenIdOf(tokens[1])) });
  throw routeNotServed();
}

const ROUTE_HANDLERS: readonly RouteHandler[] = [
  handleInboxOrSessionRoute,
  handleTaskReadAndStartRoute,
  handleTaskControlRoute,
  handleDecisionsAndModelsRoute,
  handleSetupAndWikiRoute,
  handleProjectOpsRoute,
  handleCompanyAndToolsRoute,
  handleProjectStateRoute,
  handleScriptTokenRoute,
];

const SESSION_READ = /^\/v1\/app\/sessions(?:\/([^/]+)(?:\/([a-z-]+))?)?$/u;
const SESSION_READ_ACTIONS: Readonly<Record<string, ReadRoute>> = { log: "session_log", activity: "session_activity" };
/** The fixed label of a task or session read, or undefined for any other path. */
function readRouteOf(path: string): ReadRoute | undefined {
  if (TASK_READ.test(path)) return "task";
  const session = SESSION_READ.exec(path);
  if (session === null) return undefined;
  if (session[1] === undefined) return "session_list";
  return session[2] === undefined ? "session" : SESSION_READ_ACTIONS[session[2]];
}
/** The timer of a task or session READ (the reads the task page makes); nothing else is timed. The route's label is a fixed word, never the path. */
function readTimerFor(log: CoreDevRoutesOptions["log"], path: string, method: string): ReadTimer | undefined {
  const route = method === "GET" ? readRouteOf(path) : undefined;
  return route === undefined ? undefined : readTimer(log, route);
}

export function createCoreDevRoutes(options: CoreDevRoutesOptions): CoreDevRoutes {
  const mounted = new Map<string, Promise<Mounted>>();
  const mount = (companyId: string): Promise<Mounted> => {
    let found = mounted.get(companyId);
    if (found === undefined) {
      found = options.app.runtimeFor(companyId).then(async (runtime) => {
        const wiring = await options.wiring(runtime);
        const blobs = (await options.app.registry()).require("object-storage");
        return {
          runtime, wiring, blobs,
          ...(wiring.members === undefined ? {} : { sessions: createSessionRoutes({ flow: runtime.flow, blobs, companyId: runtime.companyId, origin: wiring.origin, members: wiring.members, ...(wiring.ask === undefined ? {} : { ask: wiring.ask }) }), inbox: createInboxRoutes({ store: runtime.flow.deps.store, companyId: runtime.companyId, origin: wiring.origin, members: wiring.members, ...(wiring.unsubscribeKey === undefined ? {} : { unsubscribeKey: wiring.unsubscribeKey }), projectNotices: wiring.projectNotices, ...(options.log === undefined ? {} : { log: options.log }) }) }),
          ...(wiring.playbook === undefined ? {} : { playbook: createLocalPlaybook({ playbook: wiring.playbook, store: runtime.flow.deps.store, companyId: runtime.companyId }) }),
          // The owner's moves need both the money cap and the company's owner rule; with either missing they are not served (never Code's laptop owner rule on a hosted company).
          ...(wiring.taskActions === undefined || runtime.flow.deps.access.ownerActing === undefined ? {} : { actions: createTaskActions(runtime.flow.deps, { roundCap: wiring.taskActions.roundCap }) }),
          standing: (membership, deployed, task, standingOptions) => taskActionRoutes.standingFor({ runtime, wiring }, membership, deployed, task, standingOptions),
          door: (membership, deployed, press) => taskActionRoutes.taskDoor({ runtime, wiring }, membership, deployed, press),
          approvalInputs: (membership, deployed, task) => taskActionRoutes.approvalInputsFor({ runtime, wiring }, membership, deployed, task),
          mergeRisk: (membership, deployed, task) => taskActionRoutes.mergeRiskFor({ runtime, wiring }, membership, deployed, task),
        };
      });
      found.catch(() => mounted.delete(companyId));
      mounted.set(companyId, found);
    }
    return found;
  };

  const taskActionRoutes = createTaskActionRoutes({
    companyOf: (caller) => options.companyOf(caller), chat: options.chat, now: () => Date.now(), ...(options.log === undefined ? {} : { log: options.log }),
    mount: async (companyId) => { const target = await mount(companyId); return { runtime: target.runtime, wiring: target.wiring }; },
  });
  return {
    taskActions: (caller, taskId, place) => taskActionRoutes.taskActions(caller, taskId, place),
    taskAction: (caller, input) => taskActionRoutes.taskAction(caller, input),
    taskStanding: (caller, taskId, standingOptions) => taskActionRoutes.taskStanding(caller, taskId, standingOptions),
    taskQueue: (caller, taskId) => taskActionRoutes.taskQueue(caller, taskId),
    async answerForSlackThread(input) {
      if (!ORG_ID.test(input.companyId)) return undefined;
      const target = await mount(input.companyId);
      // Mounted by the company asked for; a runtime of another company would never be asked.
      if (target.runtime.companyId !== input.companyId || target.wiring.answers === undefined) return undefined;
      const service = hostedAnswerService({ companyId: target.runtime.companyId, store: target.runtime.flow.deps.store, wiring: target.wiring.answers, now: () => nowOf(target), log: options.log });
      const answer = await service.ask({
        personId: input.personId, project: input.project, sharedThread: true,
        body: { requestId: input.requestId, question: input.question, threadId: input.threadId, channel: "slack" },
      });
      if (answer.answerId === undefined || answer.action === undefined) return { answer };
      // Attached only for the person who asked, with a role on the project now (the answer service checks both); anything else leaves the answer without its button.
      const context = await service.taskContext({ personId: input.personId, project: input.project, answerId: answer.answerId }).catch(() => undefined);
      return { answer, ...(context === undefined ? {} : { attach: context.text }) };
    },
    async taskMoney(caller, taskId) {
      if (!TASK_ID.test(taskId)) return undefined;
      try {
        const membership = await options.companyOf(caller);
        if (membership === undefined || membership === null || typeof membership.companyId !== "string" || !ORG_ID.test(membership.companyId) || caller.scriptToken !== undefined) return undefined;
        // The company's own runtime (membership's); the owned read below checks the principal's company and the task's against it.
        const target = await mount(membership.companyId);
        const roundCap = target.wiring.taskActions?.roundCap;
        if (roundCap === undefined) return undefined;
        const taskCaller = taskCallerOf(caller);
        const record = await loadOwnedTask(target.runtime.flow.deps, taskCaller, taskId);
        if (!await maySeeTaskSpend(target, record, caller, membership)) return undefined;
        const cap = await roundCap(record);
        if (cap === undefined || typeof cap.limitUsd !== "number" || !Number.isFinite(cap.limitUsd) || cap.limitUsd < 0) return undefined;
        const spent = cap.spentUsd;
        const { money, estimatePendingMicros } = await moneyFiguresOf(target, record, cap);
        return { money, runLimitUsd: shownLimitUsd(record, cap.limitUsd), ...(typeof spent === "number" && Number.isFinite(spent) && spent >= 0 ? { costUsd: spent } : {}), ...(estimatePendingMicros > 0 ? { estimatePendingUsd: estimatePendingMicros / 1_000_000 } : {}) };
      } catch (error) {
        rethrowMembershipReadFailure(error);
        return undefined;
      }
    },
    async planCardFor(caller, taskId, served) {
      if (!TASK_ID.test(taskId) || served.view.wait?.code !== "PLAN_APPROVAL") return undefined;
      try {
        const membership = await options.companyOf(caller);
        if (membership === undefined || membership === null || typeof membership.companyId !== "string" || !ORG_ID.test(membership.companyId) || caller.scriptToken !== undefined) return undefined;
        const target = await mount(membership.companyId);
        // The standing handed in is the caller's own (the owner's, judged by `taskStanding`); the task is read only to be shown, and only when it is this company's.
        const record = await readTask(target.runtime.flow.deps, taskId);
        if (record === undefined || record.companyId !== membership.companyId) return undefined;
        // The card's limit line is read only for a reader who may see the task's spend (the same rule as the page); a chat message never says a figure, the card's inputs are what it needs.
        const money = await maySeeTaskSpend(target, record, caller, membership) ? await moneyOf(target, record).catch(() => undefined) : undefined;
        // No file names for a chat: `paths` stays off (a channel is read by everyone in it).
        return (await taskPlanCard(target, record, served, money, false, { membership, caller })).card;
      } catch (error) {
        rethrowMembershipReadFailure(error);
        return undefined;
      }
    },
    async taskReadable(caller, taskId) {
      if (!TASK_ID.test(taskId)) return false;
      try {
        const membership = await options.companyOf(caller);
        if (membership === undefined || membership === null || typeof membership.companyId !== "string" || !ORG_ID.test(membership.companyId) || caller.scriptToken !== undefined) return false;
        const target = await mount(membership.companyId);
        // The one read rule's "readable" read (the company, then the company's read access): the same refusal as a missing task for anyone it does not show the task to.
        await decideRead(target, caller, membership.role, { read: "readable", taskId });
        return true;
      } catch (error) {
        rethrowMembershipReadFailure(error);
        return false;
      }
    },
    async route(request, caller) {
      const path = request.path.split("?")[0] ?? request.path;
      if (!owns(path, request.method, request.path.split("?")[1] ?? "")) return undefined;
      const timer = readTimerFor(options.log, path, request.method);
      let outcome: "ok" | "error" = "ok";
      try {
        const resolved = await timed(timer, "membership", () => resolveCallerMembership(options, caller, path, request.method));
        if (resolved.kind === "passthrough") return undefined;
        if (resolved.kind === "response") return resolved.response;
        const tokenRefusal = scriptTokenPreCheck(caller, path, request.method);
        if (tokenRefusal !== undefined) return tokenRefusal;
        const companyId = resolved.membership.companyId;
        const target: Mounted = await timed(timer, "mount", () => mount(companyId));
        const ctx: RouteContext = { request, path, caller, membership: resolved.membership, companyId, target, taskCaller: taskCallerOf(caller), log: options.log, timer };
        try {
          for (const handle of ROUTE_HANDLERS) {
            const handled = await handle(ctx);
            if (handled !== UNMATCHED) return handled;
          }
          return undefined;
        } catch (error) {
          if (error instanceof AgentXError) return errorAnswer(error);
          throw error;
        }
      } catch (error) {
        outcome = "error";
        throw error;
      } finally {
        timer?.done(outcome);
      }
    },
  };
}
