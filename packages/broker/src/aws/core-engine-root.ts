import { isPublicCompany } from "../core/public-compute.js";
import type { PackageCacheObjects } from "../core/package-cache/callback.js";
import { readingMembership } from "../core/membership-read.js";
import { rememberUnlessFailed } from "../core/request-memo.js";
import { hostedAutofixDayBudgetHasRoom } from "../core-host/autofix-day-budget.js";
import { queuedSetupStarterOf } from "../core-host/environment-session-routes.js";
import { createGetReadyStarts, notStartedTeller } from "../core-host/get-ready-starts.js";
import type { E2ESourceSnapshot, Tracker } from "@agentx/contracts";
import { withRequestMemo } from "./request-read-memo-client.js";
import { hostedAuthorityStore } from "./core-e2e-authority-store.js";
import { wireHostedApplicationE2E } from "./core-application-e2e.js";
import { composeHostedPrFeedbackRoutes } from "../core-host/pr-feedback-routes.js";
import { createStoreProjectSource } from "../core/task-flow/project-source.js";
import { planDeciderOf } from "../core/task-flow/plan-decider.js";
import { parkedVolumesTestBoundOf } from "../core/task-flow/parked-volumes.js";
import { OrgIdSchema, agentModelName, errorBody, developerTaskPolicy, mutationCheckOf, type ModelIdentifier } from "@agentx/contracts";
import { prepareCoreShare } from "./core-task-sharing.js";
import { runPriceRead, runPriceReader } from "../core-host/run-price-http.js";
import { runPriceMiss } from "../core/model-gateway/cx-a/run-price.js";
import { withFeedbackMergeReads } from "../core/pr-feedback/service.js";
import { accessRetryRoute } from "./core-access-retry.js";
import { sweepCoreIdleSlack } from "./core-idle-slack.js";
import { withNotifyDeliverWork } from "./notify-deliver-pass.js";
import { taskEndedSender } from "../core-host/task-ended-http.js";
import { isContextSourceStage } from "@agentx/contracts";
import { createHostedDesignReview } from "../core-host/hosted-design-review.js";
import { DESIGN_REVIEW_PACKET_PATH, storedBindingOf } from "../core/design-review/packet-route.js";
import { readTaskTokenRecords } from "../core/model-gateway/records.js";
import { withinTaskTokenDeadline } from "../core/model-gateway/deadline.js";
import { modelKeyIssueRecorder } from "../core/model-gateway/key-issues.js";
import { coreContextWorkerRouteOf } from "./dev-route-scopes.js";
import { previewRateReaderFromEnvironment, readStateOf } from "../core-host/start-estimates-rate-read.js";
import { nextCallReaderFromEnvironment, type NextCallReader } from "../core-host/next-call-bound.js";
import { gatewayRateQuoteReaderFromEnvironment } from "../core-host/gateway-quote-http.js";
import { startEstimates } from "../core/cost/start-estimates.js";
import { hostedPreviewContext } from "../core-host/start-estimates.js";
import { recordClosedRunUsage } from "../core/cost/run-usage.js";
import { recordEstimateActual } from "../core/cost/estimate-actual.js";
// Engine host (migration plan v3.2 lane E2, step 6): the core engine's composition root on the deployed BROKER. The dispatcher's half is aws/worker-machines/dispatcher-core.ts.
//
// One object per function container, built at module load, over the core host app (core-host/app.ts). The core engine has no switch (#1275). It wires:
//   - the registry: Code's AWS modules (core-host/code-modules.ts), the step 5 security modules (core-host/hosted-modules.ts) and whatever else the deployment adds, with the policy hook
//     put in front of admission and approvers last before the seal (hosted wiring (c)): ROVARA_POLICY_HOOK holds the install's hook settings; absent, nothing changes; settings without the
//     install's question key refuse the registry.
//   - each company's runtime: the deployed task access (membership plus the project grant the broker already keeps, `hostedTaskAccess`), the callback signing key, the repository grants
//     the broker's exchange verifies, and the services: lessons (`createCoreLessons`, where ROVARA_CORE_LESSONS covers the company and the deployment gives its people) plus the
//     deployment's own.
//   - the developer task routes' core entry (`coreTasks`): the core host's dev routes over the caller mapping (the broker's signed-in developer -> the principal the core knows, company
//     from MEMBERSHIP, never a claim; the verified token's sign-in method rides along), with the session cap (hosted wiring (f)) and every audit event of a script token naming the caller it came
//     through (hosted wiring (d)).
//     Lane L11 adds, per company: the session levels (live membership role, the broker's project grant), the decision cards (the task's own person's waiting documents; an act goes
//     through the approval gate with the approvers point's own signed one-act proof, lane L2a) and how we work (the code host, with the deployment's `codeSettings`). Each part the
//     deployment does not give answers "not on the core yet".
//   - `handleEvent`: a schedule's `agentx.core-job` event runs its job (with the function's time left), and a State table stream batch relays the outbox of the companies whose outbox rows
//     it inserted. Anything else is not the core's (`undefined`).
//
// What the registry still lacks (model keys, the broker's worker machines) and the job services no lane has built for AWS yet (merge tracking, the session sweep, notices)
// refuse the switch by name at the first use: the registry is never half-wired, and a refused build is retried on the next use. The admission's hold sweep is the root's own (lane L8),
// and the company's callback layer books its workers' usage reports into the cost ledger (core-host/usage-booking.ts).
import { profileDisplayName } from "../developer/github-profile.js";
import { projectTaskCapReader, type ProjectSettingsHook } from "./project-settings.js";
import { enginePolicyHook, policyHookSettingsFromEnvironment } from "./engine-policy-hook.js";
import { outboxCompaniesOf, relayCoreOutboxStream } from "./core-outbox-stream.js";
import { TASK_CHANGE_BUDGET_MS, projectTaskChangeStream } from "./core-session-stream.js";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  HostedSavedEnvRegistryAuthSchema,
  DEFAULT_CODE_SETTINGS,
  EVENTS_AUDIT_QUEUE, EVENTS_AUDIT_QUEUE_URL_VARIABLE, EVENTS_AUDIT_DEAD_LETTER_URL_VARIABLE, EVENTS_USAGE_QUEUE, EVENTS_USAGE_QUEUE_URL_VARIABLE, EVENTS_USAGE_DEAD_LETTER_URL_VARIABLE,
  CORE_DISPATCH_QUEUE_URL_VARIABLE, CORE_DISPATCH_DEAD_LETTER_URL_VARIABLE, CORE_LESSONS_REFLECT_QUEUE_URL_VARIABLE, CORE_LESSONS_REFLECT_DEAD_LETTER_URL_VARIABLE, LESSONS_REFLECT_QUEUE, evalStandInsOn, codeRepositoriesOf, OrgRoleSchema, AgentXError, agentXError, WIKI_BUILD_WORDS,
  when, isSystemOwnerId, type PolicySource, type AdapterRegistry, type HostedPolicyHookSettings, type ProjectRole, type DocumentStore, type OrgId, type OrgRole, type Principal,
} from "@agentx/contracts";
import { wakeMergeTrackingForPerson } from "../services/merge-tracking.js";
import { touchHumanActivity } from "../core/branch-sync/human-activity.js";
import { hostedMergeDependencies } from "./hosted-merge-deps.js";
import { hostedSoloOwner } from "./hosted-solo-owner.js";
import { createCoreHostApp, type CoreHostApp } from "../core-host/app.js";
import { CORE_DISPATCH_QUEUE, type CodeModuleDeps } from "../core-host/code-modules.js";
import { resolveTaskPeopleAccess, type TaskPeopleDependencies, type CheckTaskPerson } from "../developer/task-people.js";
import type { DeveloperTaskRecord } from "../developer/task-records.js";
import { taskOwnerKey } from "../developer/task-records.js";
import { listedStepVerdict } from "./hosted-step-owner.js";
import { hostedMachineCapacity } from "../core-host/machine-capacity.js";
import { isWholeLimit, MAX_PER_PERSON, MAX_PER_ORGANIZATION, readWorkspaceLimits } from "../developer/limits.js";
import { costUsdOf } from "../core/cost/ledger.js";
import { estimatePathOf, recordRunCost } from "../core/cost/estimate.js";
import { calibrationFields } from "../core/cost/stage-tokens.js";
import { companyTaskReadersFromEnvironment, withCompanyTaskCap } from "../core-host/company-task-cap-read.js";
import { gatewayTaskLimitProbeFromEnvironment } from "../core-host/gateway-capabilities.js";
import { hostedSourcePinFromEnvironment, withSourcePin } from "../core-host/gateway-source-pin.js";
import type { SourcePinReader } from "../core/model-gateway/token.js";
import { withSharedMergeRecovery, policyCiReporting } from "./core-job-services.js";
import type { CoreServiceWiring, CoreRuntimeOptions, CoreService, CoreServiceName } from "../core-host/core-runtime.js";
import type { CiReporting } from "../core-host/core-wiring-guard.js";
import { createCoreDevRoutes, type CompanyMembership, type DeployedCaller } from "../core-host/dev-routes.js";
import { SETUP_RUN_NOT_ALLOWED, type SetupRunStanding } from "../core-host/standing.js";
import { createHostedTestEnvironmentApproval } from "../core-host/test-environment-approval.js";
import { createHostedEvalApproval } from "../core-host/eval-approval.js";
import { createHostedHostApproval } from "../core-host/host-approval.js";
import { boundEvalMonthlyCap } from "../core/eval-plan/eval-reservation.js";
import { createCompanyTaskSpend } from "../core-host/company-task-spend.js";
import { createUnreportedRunSettler } from "../core-host/unreported-run-settle.js";
import { gatewayRunActualsFrom, gatewayRunReadersFromEnvironment, type GatewayRunActuals } from "../core-host/gateway-run-charges-http.js";
import { hostedStandingInstructions } from "../core-host/standing-instructions.js";
import { lifecycleAccess, manageBasisOf } from "./project-lifecycle-routes.js";
import { codeHostForRecord } from "../plugins/routing.js";
import { sessionAutoSave, sessionBaseline, sessionProfile, sessionRepositories, sessionScan, workerImageSource } from "./environment-session-wiring.js";
import { deployedDecisionCards, deployedDevWiringParts, deployedSessionMembers, hostedChatApproval, hostedDecisionService, approvalDecisionProofs, type DeployedPeople } from "../core-host/deployed-decisions.js";
import { createDecisionsReconcileService, indexMetricEntry } from "../core-host/decisions-reconcile.js";
import { involvedTaskIds } from "../core/task-flow/involved.js";
import { createEvalPlanSources } from "../core/eval-plan/eval-plan-source.js";
import { createEvalStandInDescriptorSource } from "../core/eval-plan/eval-stand-in-descriptor.js";
import { createEvalEnvironmentSource, evalSavedEnvDepsOf, repositoryPathsOf, type EvalEnvironmentSource } from "../core/eval-plan/eval-environment-source.js";
import type { EvalPlanSources } from "../core/proof/eval-plan-delivery.js";
import { approvalProofKeyOf } from "../core-host/hosted-approvers.js";
import type { CodeSettingsReader } from "../core/merge/seams.js";
import {
  HOSTED_IDENTITY_PROVIDER, createHostedHoldSweep, createHostedLedger, createHostedMoneyStop, hostedSecurityModules, hostedTaskCapUsd, hostedTaskCeilingUsd, hostedTaskLimitFigures, hostedTaskMaximumUsd, readHostedAdmissionSettings, runSpendReading, runStopWiredFrom, type HostedAdmissionSettings, type HostedIdentityOptions, type ProjectTaskCap,
} from "../core-host/hosted-modules.js";
import { USAGE_EVENT_TYPE, createUsageBooking } from "../core-host/usage-booking.js";
import { wireHostedTierReview } from "../core-host/hosted-tier-review.js";
import { settleSpendRead } from "../core-host/tier-review-estimate.js";
import { type LessonsApi } from "../core-host/lessons-api.js";
import { createLessonsSlackSwitchApi, type LessonsSlackSwitchApi } from "../core-host/lessons-slack-switch-api.js";
import { createKnowledgeSwitchApi, type KnowledgeSwitchApi } from "../core-host/knowledge-switch-api.js";
import { createHostedSystemRuns, effectiveSystemRunsGateOf, hostedSystemRunsFor, hostedUpkeepOn, readSystemRunsSwitch, upkeepAvailableFor } from "../core-host/system-runs.js";
import { createHostedAutomationStop, createHostedWikiRefresh } from "../core-host/wiki-refresh.js";
import { createWikiAlways, hostedWikiDriftDeps } from "../core-host/wiki-always.js";
import { runWikiDrift } from "../core/wiki/drift.js";
import { recordWikiUpkeepStatus } from "../core/wiki/freshness.js";
import { createWikiStore } from "../core/wiki/store.js";
import { readWikiAutoSwitch } from "../core/wiki/auto-switch.js";
import { runWikiAuto, type WikiAutoDeps } from "../core/wiki-build/auto.js";
import type { PluginKind } from "@agentx/contracts";
import { createUpkeepAdministers, createUpkeepRecipients } from "../core-host/upkeep-recipients.js";
import { tellSetupBroken } from "../core/setup-agent/broken-notice.js";
import { tellAdminNotice, webTeller } from "../core/notifier/index.js";
import type { ChatThreads } from "../core-host/chat-threads.js";
import { projectPageUrl } from "../core/decisions/open-path.js";
import { createCoreTaskRuleRoutes } from "./core-task-rule-routes.js";
import type { DeveloperTaskRouteDependencies } from "./developer-tasks.js";
import { recordChatThread } from "../core-host/chat-thread-record.js";
import { taskActionChatOf } from "../core-host/task-action-routes.js";
import { withTicketChannels, type TicketChannelSeam } from "../core-host/ticket-threads.js";
import { webAppOriginOf } from "./slack-company-wiring.js";
import { taskMovedOn } from "../core/channel/thread-notices.js";
import { hostedChannelView, hostedSeenNotice, hostedThreadDocuments, hostedThreadHandler, hostedThreadNotification } from "../core-host/thread-notification.js";
import { addChatThreadInput } from "../core-host/chat-thread-input.js";
import { addChatDirectMessage } from "../core-host/chat-direct-message.js";
import { readSetupBrokenNotice } from "../core/setup-agent/repair-view.js";
import { admissionEnforcesCost } from "../core/automation/run-seam.js";
import { upkeepPauseHooks } from "../core/upkeep/wiring.js";
import { readUpkeepCap, type UpkeepCapReader } from "../core/upkeep/cap.js";
import { upkeepCapReaderFromEnvironment } from "../core-host/upkeep-cap-http.js";
import { CompanySignInStore } from "../developer/company-membership.js";
import { listProjectMembers } from "./admin-actions.js";
import { hostedMergeApprovers } from "./hosted-merge-approvers.js";
import { hostedAdminReader, type AdminReaderSources } from "./hosted-admin-reader.js";
import type { CompanyAdmin } from "../core/task-actions/types.js";
import { type KnowledgeApi } from "../core-host/knowledge-api.js";
import { developerIdOf } from "../core/sessions/create.js";
import { createCoreLessons, readCoreLessonsSwitch, setCoreLessonsGate, type CoreLessons, type CoreLessonsOptions } from "../core-host/lessons.js";
import type { CoreAdapterModule } from "../core-host/registry.js";
import type { TaskAccess, TaskFlowDeps } from "../core/task-flow/deps.js";
import { WORKSPACE_NOT_FOUND, stopWorkspaceAsAdministrator } from "../core/task-flow/stop-request.js";
import type { RegistryTaskFlowOptions, TaskFlow } from "../core/task-flow/flow.js";
import { warmInstallScans } from "../core/environment/detected-install.js";
import { workspaceKeys } from "../core/task-flow/workspace-location.js";
import { createCompanyArtifactReader } from "../core-host/company-artifact-reader.js";
import { hostedEvidencePackOf, hostedKeepEvidence, hostedReviewBrowserEvidence, hostedReviewEvidence } from "../core-host/hosted-evidence.js";
import { hostedBrowserEvidence } from "../core-host/hosted-browser-evidence.js";
import { hostedPlanEvidence } from "../core-host/hosted-plan-evidence.js";
import { sessionBindingsOf } from "../core/sessions/bindings.js";
import { createLocalAfterMerge } from "../core-host/app/after-merge.js";
import { hostedAutonomy, reviewerRoomLimit, reviewerRoomUsd } from "../core-host/reviewer-authority.js";
import { createHostedReviewers } from "../core-host/hosted-reviewers.js";
import type { PolicyHookInstall } from "../core/policy-hook/index.js";
import { applyHostedPolicyHook } from "../core/policy-hook/hosted.js";
import type { HostedLessonPeople } from "../lessons/hosted-people.js";
import type { HostedAnswersWiring } from "../core-host/answer-routes.js";
import type { LessonsHost } from "../lessons/host-glue.js";
import { wikiToolsGate } from "../lessons/local-tools.js";
import { DocumentLocalToolsSettings } from "../lessons/document-settings.js";
import { mayUseProject } from "../developer/task-project-access.js";
import { SYSTEM_OWNER_NOT_ALLOWED, isSystemPrincipal, systemStartVerdict, systemStepVerdict, type WikiRefreshMark } from "../core/system-runs/access.js";
import { readWikiBuildPointer } from "../core/wiki-build/run.js";
import { Membership, companyMembershipFromDynamo, membershipKey, ownPartitionRow } from "./company-check.js";
import { grantKeyFor, namedCompany } from "./company-layout.js";
import { coreTaskEntryFrom, type CoreEntryCaller, type CoreTaskEntry } from "./engine-boundary.js";
import { type CoreAppEntry } from "./core-app-routes.js";
import { auditSinkForDeployedCaller, hostedSessionCapSeconds } from "./hosted-wiring.js"; import { attentionEmailFromEnvironment, attentionEmailModule } from "./attention-email.js"; import { LambdaClient } from "@aws-sdk/client-lambda";
import { hostedServiceCatalog } from "./hosted-test-services.js";
import { createTaskTestEnvironment } from "../core/test-env/seam.js";
import { hostedFixtureDrafting, hostedFixturesFor } from "./hosted-fixtures.js";
import { repositoryServicesAtHead } from "../core/environment/unit-services.js";
import { savedEnvEnabled } from "../core/test-env/saved-env-switch.js";
import { fixtureObjectPortOf } from "../core/test-env/fixture-store-aws.js";
import { hostedSavedEnvDeps } from "./hosted-saved-env.js";
import { savedEnvRoleSessionsFromEnvironment, type SavedEnvRoleSessions } from "./saved-env-role-sessions.js";
import { companySecretsFromEnvironment } from "./company-secrets-sessions.js";
import { projectSecretReader } from "../core/project-secrets/store.js";
import { companyRegistryStore, companyRegistryStoreOf } from "../core/project-registries/company-registry-store.js";
import { baseFlakyTests } from "../core/test-env/base-flaky.js";
import { flakyFactsPort } from "../lessons/knowledge-facts.js";
import { isCoreJobEvent } from "../core-host/jobs.js";
import { attachCoreTeamRecord, hostedEraseLearning, type CoreTeamRecord } from "../core-host/team-record.js";
import { hostedEraseWiki } from "../core-host/wiki-routes.js";
import { proposeLessonFromNote, type WikiNoteLessonInput, type WikiNoteLessonResult } from "../core/wiki/note-lesson.js";
import type { HostedWikiMapWiring } from "../core-host/wiki-map-routes.js";
import { ciDefinitionReaderOf } from "../core/ci-evidence/eval-check-card.js";
import { createWikiBuildStarter } from "../core/wiki-build/starter.js";
import { hostedWikiResnapshot } from "./wiki-resnapshot.js";
import { projectCitationReader, wikiBuildCallbackWiring, wikiBuildEndedHook } from "../core/wiki-build/wiring.js";
import { createPersonEraseRoute, type PersonEraseCaller } from "../core-host/person-erase-route.js";
import { resumePersonErases, type PersonEraseDeps, type PersonEraseObjects } from "../core/people/erase.js";
import { createCallbackService, type CallbackServiceOptions } from "../services/index.js";
import { createTaskTokenDescriber } from "../core/model-gateway/describer.js";
import { evalHealthRunDeps, evalHealthRunsAvailable } from "../core-host/eval-health-wiring.js";
import { MODEL_ACCESS_PATH } from "../core/model-gateway/route.js";
import { CallbackCapabilities } from "../callbacks.js";
import type { TokenSigner } from "../developer/tokens.js";
import { coreModelGatewayWiring, gatewayModelAccessFromEnvironment, taskTokensFromEnvironment } from "../core-host/gateway-model-access.js";
import type { GatewayParameterReader } from "../core-host/gateway-worker-entry.js";
import { hostedAnswersModel } from "../core-host/gateway-answers.js";
import { createHostedAsk } from "../core-host/hosted-ask.js";
import type { HostedLearningContext } from "../core-host/hosted-learning.js";
import { hostedStartRoute } from "../core/answers/model-start-router.js";
import { adminOfferedModelsFromEnvironment, offeredModelsReaderFromEnvironment, type TaskKeyTokens } from "../core-host/offered-models-http.js";
import { companyEngineModelRoute, companyEngineModelStartCheck, type EngineModelOfferedReader } from "../core-host/company-engine-model.js";
import { companyRecordsGatewayFromEnvironment } from "../core-host/company-records-gateway.js";
import { companyLearningProvider } from "../core-host/company-learning-source.js";
import { createCompanyModelChoices, type OfferedModelsReader } from "../core-host/gateway-model-selection.js";
import { RepositoryGrantService } from "../repository-access.js";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { isCoreWorkspace } from "./engine-boundary.js";
import { workspaceCompanyReader } from "./worker-machines/workspace-company.js";
import { digestPilotOf, switchCovers } from "../core-host/flags.js";

import { handleCoreContextTools } from "../core-host/context-tools.js";
import { createTaskLogHooks } from "../core/task-log/hooks.js";
import { hostedPlanSummaryOf } from "../core-host/plan-summary.js";
import { companyMilestones } from "./milestone-home.js";
import type { DocumentMilestones } from "../core/milestones/milestones.js";
import { hostedTaskLog, hostedTaskShared, hostedTrackerFor, ticketSessionStartExtras, type HostedIntake } from "./hosted-intake.js";
import { AGENT_SEEN, agentActivityIdOf, linearCompanyApiAccess } from "./linear-app-intake.js";
import { linearCommentAuthorResolver } from "./linear-account-links.js";
import type { LinearConnections } from "./linear-connections.js";
import { createWikiOnEvents } from "../core/wiki/agent-context.js";
import { engineProjectRole, grantMay, roleMay } from "../developer/role-may.js";
import { codeAdapterModules } from "../core-host/code-modules.js";
import { runCostInputOf } from "../core/cost/estimate.js";
import { createLessonsApi } from "../core-host/lessons-api.js";
import { createKnowledgeApi, scriptTokenAuthenticator } from "../core-host/knowledge-api.js";
import { taskActionMethodsOf } from "./engine-boundary.js";
import { coreAppEntryFrom } from "./core-app-routes.js";
import { savedEnvImageModules } from "./ecr-image-registry.js";
import { gatewayModelKeysModules } from "../core-host/gateway-model-access.js";
import { evalReservationModules } from "../core-host/eval-authority-http.js";
import { wireHostedPromptChecks } from "../core-host/prompt-checks-access-http.js";
import { companyInstructionsModules } from "../core-host/company-instructions-http.js";
import { createHostedIntake, intakeFenceKeyOf, type HostedIntakeDeps } from "./hosted-intake.js";
import { githubReviewRequestWiring } from "./github-review-request-wiring.js";
import type { ReviewCommentEvent, ReviewRequestResult } from "../core/sources/github-review-request.js";
import { readWikiTaskUse } from "../core/wiki/agent-context.js";
import { creatorMayUseProject } from "../developer/role-may.js";
import { sendChatEvent, sendLinearActivity } from "../core/notifier/sender.js";
import { hostedNotifier, type OwnerStanding } from "./hosted-notifier.js";
import { projectApproverRecipients, taskPeopleRecipients } from "./task-people-recipients.js";
import { canNotifyThrough } from "../services/notices.js";

type DynamoSender = { send(command: unknown): Promise<unknown> };

// The policy hook's settings and the engine's hook live in engine-policy-hook.ts (the dispatcher reads them too, without this root); re-exported for the root's existing importers.
export { CORE_POLICY_HOOK_VARIABLE, enginePolicyHook, policyHookSettingsFromEnvironment } from "./engine-policy-hook.js";

/** What the root gives `codeModules`. */
export interface BrokerCoreModuleContext {
  /** The registry's store, once the registry is built (a call before then waits for it). */
  storage: () => Promise<DocumentStore>;
}

export interface BrokerCoreRootInputs {
  env: NodeJS.ProcessEnv;
  checkTaskPerson?: CheckTaskPerson;
  /**
   * Core task web routes (Cloud #188 item 3): for one signed-in person and their live company, exactly the dependencies the developer routes build for the old task routes (`developerTaskRouteDependencies`), so a core
   * task's People, readers, events and plan comments are answered with the old routes' own rules (aws/core-task-rule-routes.ts). Absent: those routes are not the core's here.
   */
  taskRules?: (person: { developerId: string; name: string }, companyId: OrgId) => DeveloperTaskRouteDependencies;
  /** The State table and the sign-in table, as the broker's document client reads them (membership, project grants, the person's name). */
  documentClient: DynamoSender;
  stateTableName: string;
  signInTableName: string | undefined;
  /** Existing trusted source capture for application planning at the prepared commit. */
  applicationSource?: (repositoryUrl: string, commit: string) => Promise<E2ESourceSnapshot>;
  callbackSigningKey: string;
  /** The key the broker's repository grant exchange verifies with (aws/broker.ts derives it from the callback signing key). */
  repositoryGrantKey: Buffer;
  /** Resolves a worker's repository credential (the GitHub App). */
  repositoryCredential: CoreRuntimeOptions["repositoryCredential"];
  /**
   * Code's AWS adapter inputs, asked for only when the registry is first built. `core.storage` is the built registry's store, for an input that reads the core's own records at call time
   * (the code host's company project catalog, lane L1b); it must not be awaited while the registry is being built.
   */
  codeModules: (core: BrokerCoreModuleContext) => CodeModuleDeps;
  /** More modules after Code's and the step 5 ones (model keys when lane L2b lands). */
  extraModules?: () => readonly CoreAdapterModule[];
  /** Test injection; hosted installs build the real session seam from their bindings. */
  savedEnvSessions?: SavedEnvRoleSessions;
  /** The policy hook's asker (`policyHookInstallFromEnvironment`). Absent: an install with hook settings refuses its registry. */
  policyHookInstall?: () => PolicyHookInstall | undefined;
  /** CORE-ROOT-HOOK-WIRING-TEST-20261117: how the root reaches the company rules service (its keys and its answers), for the engine's per-task limit and the hook in front of admission.
   * Absent: the global fetch (the deployed broker). */
  policyHookFetch?: typeof fetch;
  /**
   * The people lessons ask (per company; `createHostedLessonsPeople`). `context.store` is the company's own core store (the person erase receipts live there), asked for only when an erase is read.
   * Absent: lessons are not built even where ROVARA_CORE_LESSONS covers a company (reported once).
   */
  lessonsPeople?: (companyId: OrgId, context: { store: () => Promise<DocumentStore> }) => HostedLessonPeople;
  /** The pilot companies, whose projects have the weekly lessons summary ON until a project chooses otherwise. Absent: the companies ROVARA_CORE_LESSONS names (`on:<ids>`). One list for the sender and the API. */
  lessonsDigestPilot?: (companyId: OrgId) => boolean;
  /**
   * The learning model port for one company's lessons (`hostedLessonsLearning`: the gateway's learning route, on the company's own provider account and inside its learning cap). Asked only for a company
   * the lessons switch names. Absent, or undefined for a company (or a throw): learning calls refuse and nothing is spent.
   */
  lessonsLearning?: (companyId: OrgId, context?: HostedLearningContext) => CoreLessonsOptions["learning"];
  /**
   * The lessons' Slack source for one company (`hostedLessonsSlack`, aws/hosted-slack-thread.ts, L4-HW8): which company a Slack workspace is (the reader never takes "every tenant is yours" on an install of many
   * companies) and the one signed `thread_messages` command to the deployment's Slack adapter. Absent: no Slack source, as before.
   */
  lessonsSlack?: (companyId: OrgId) => { companyOf: NonNullable<CoreLessonsOptions["channelCompanyOf"]>; command: NonNullable<CoreLessonsOptions["slackThreadCommand"]> };
  /**
   * Optional explicit CI reader. Otherwise the root adapts policySource (D1 today when no source was supplied).
   * The runtime validates this reader and passes the same checked function to merge tracking.
   */
  ciReporting?: CiReporting;
  /** Lane L11: the company's code settings (how a project merges and approves), for how we work. Absent: how we work answers "not on the core yet" (never the laptop's fixed settings). */
  codeSettings?: CodeSettingsReader;
  /** D1 policy resolved per company/project. Absent: D1 today (their_ci_fix); never default on a failed read. */
  policySource?: PolicySource;
  /**
   * L4-HW3d: builds the deployed policy source over the root's own company rules service (the same one the per-task limit reader asks; `hostedPolicySource`, core-policy-source.ts), once
   * per root. Used only when no `policySource` was given. Absent as well: D1 today.
   */
  hostedPolicySource?: (hook: () => ProjectSettingsHook | undefined) => PolicySource;
  /** The job services the deployment builds for a company (merge tracking, the session sweep, notices, the admission hold sweep). */
  services?: (companyId: OrgId, flow: TaskFlow, registry: AdapterRegistry, wiring: CoreServiceWiring) => Partial<Record<CoreServiceName, CoreService>>;
  /**
   * Lane L2b (DEC 236): the task-token signer (the KMS task key, TASK_TOKEN_KEY_ARN) and the token issuer (the install's sign-in issuer, whose JWKS the gateway
   * pins). Asked for only where the model gateway is configured (ROVARA_CORE_MODEL_GATEWAY_URL): a worker's model-access request is then answered with a task token
   * for the gateway. Configured without these: the core callback layer refuses to build (never a worker that cannot reach its model, silently).
   */
  taskTokens?: () => { signer: TokenSigner; issuer: string } | undefined;
  /** #1690: the broker's SSM read of its install gateway's worker entrance and authority (core-host/gateway-worker-entry.ts). Absent (tests, the legacy install): workers keep the gateway setting. */
  gatewayParameters?: GatewayParameterReader;
  /**
   * DEC 243c: what the model gateway offers one company's agents (the contract is `OfferedAgentModels`; the gateway serves it, docs/architecture/agent-model-choice.md). Built automatically
   * whenever the model gateway and task-token signer are configured (unless an explicit reader is injected for tests), so each company chooses its agents' models from that list.
   */
  offeredModels?: OfferedModelsReader;
  /**
   * L4-SR1: the gateway's own answer about one company's projects' nightly upkeep caps (core/upkeep/cap.ts; the contract is `UpkeepCapReadSchema`, a service read on the gateway). Absent, it is built from the environment
   * where the gateway's origin and the task-token signer are configured, and where that gateway does not answer the read nothing that spends AI starts by itself.
   */
  upkeepCap?: (companyId: OrgId) => UpkeepCapReader | undefined;
  /**
   * L4-HW1: whether a workflow task starts on workflow 1.1.0 (Understand first, the plan check, the Rovara Code program), as on a laptop (local/app/app.ts). Default: true. Only a test or a
   * deliberate rollback gives false; a task keeps the version it started on either way (the version is stored with its workflow, and nothing reads this input after the start).
   */
  understandFirst?: boolean;
  /** PC2: the shared package cache bucket (aws/package-cache-objects.ts), for the worker's `package-cache` callback. Absent, or undefined (no bucket on this install): the callback is not served and workers install as before. */
  packageCache?: (() => PackageCacheObjects | undefined) | undefined;
  /** The API's own address (a session's link). */
  origin: () => string;
  log: (entry: Record<string, unknown>) => void;
  now?: () => Date;
  wrapStorage?: (store: DocumentStore) => DocumentStore;
  /**
   * L2-4: the Linear OAuth connections (aws/linear-wiring.ts), where Linear is wired. With them, where the core is wired: the tracker intake per company (`intake`), Linear account links
   * read under the company, and the ticket write-back through the company's own connection on its milestones. Absent: no intake (the Linear app webhook logs `linear.intake_not_wired`).
   */
  linearIntake?: { connections: Pick<LinearConnections, "connection" | "accessToken">; fetch?: typeof fetch };
  /**
   * L4-U5b: the company-scoped chat seam (core-host/chat-threads.ts). With it, a core task started from a chat thread has that thread recorded (`CoreTaskEntry.recordThread`), and its milestones (a pause at Build for a broken
   * setup, the pull request, the end) are told in that thread through the company's own adapter, riding on the company's milestones like the ticket write-back. Absent: no thread is recorded and none is told.
   */
  chatThreads?: ChatThreads;
  /** CONNECTORS J5: the ticket sources (Linear, Jira) as seams for the ONE action door, so a press from a ticket comment is judged as a chat press is (`core-host/ticket-threads.ts`). Absent: the door takes presses from chats only. */
  ticketChannels?: Readonly<Record<string, TicketChannelSeam>> | undefined;
  /** CONNECTORS J5: the member a ticket account of a source other than Linear is (Jira's: `core/sources/jira-identity.ts`). */
  ticketAccountResolvers?: HostedIntakeDeps["accountResolvers"];
  /** CONNECTORS J3: the trackers of the other ticket sources (Jira) a company's tickets are written with, over that company's own connection. */
  ticketTrackersFor?: ((companyId: OrgId) => (system: string) => Tracker | undefined) | undefined;
}

export interface BrokerCoreRoot {
  readonly app: CoreHostApp;
  /** The developer task routes' core entry. Undefined only where the install has no core wired (a test or a self-hosted layout without it): the routes then never reach the core. */
  readonly coreTasks: CoreTaskEntry | undefined;
  /**
   * Lane L12: the core's own /v1/app/* routes for the broker's HTTP API (sessions, decision cards, how we work, script tokens and person erase), over the same caller mapping as
   * `coreTasks` (company and role from membership). Undefined only where the install has no core wired: the developer API then answers every /v1/app/* path "route not found" and reads nothing.
   */
  readonly coreApp: CoreAppEntry | undefined;
  /** Who may decide a core task's document, as the approvers point asks it (`hostedPlanDecider`, the ONE plan rule over this root's own access). The journey harness hands it to its approvers point, so the production wiring is what is tested. */
  readonly planDecider: ReturnType<typeof hostedPlanDecider>;
  /**
   * Lane LM8: the Code lessons API for the developer routes (`deps.lessons`). Undefined where no core is wired, while ROVARA_CORE_LESSONS is off, or without the deployment's
   * people port: every lessons route then answers "Lessons are off." and reads nothing.
   */
  readonly lessons: LessonsApi | undefined;
  /**
   * L4-AK1H: the team knowledge reads for tools outside Rovara (`deps.knowledge`, `core-host/knowledge-api.ts`), behind the same lessons switch and people port as `lessons`. Undefined in the same cases: a person is then
   * given the fixed "off" answer, a script token is refused, and nothing is read.
   */
  readonly knowledge: KnowledgeApi | undefined;
  /** L4-AK1H: whether a person may be told an admin notice now (they are one of the company's owners or admins, read live). Handed to the notice delivery (`notification.adminNotice`). Without the lessons it is read from the sign-in table; undefined only where that is not configured either (a queued admin notice is then dropped). */
  readonly adminNotice: ((orgId: string, developerId: string) => Promise<boolean>) | undefined;
  /** The company's owners and admins now (the people an admin notice is told to, such as a model's retirement). Undefined with `adminNotice`. */
  readonly adminsOf?: ((companyId: OrgId) => Promise<string[]>) | undefined;
  /**
   * SOURCE-PIN: the reader of a company's allowed AI sources this root signs with (core-host/gateway-source-pin.ts). The broker's own gateway readers outside the root (Slack chat, the offered lists, learning, the model test)
   * read the same one through `pinnedTaskTokens`, so no token or service call a pinned company's work reaches the gateway by goes unpinned. Undefined where no gateway is configured (nothing to pin).
   */
  readonly sourcePin?: SourcePinReader | undefined;
  /** L4-SRC-SL: the person's own "Don't learn from my Slack messages" switch (`core-host/lessons-slack-switch-api.ts`), whenever the core serves. */
  readonly lessonsSlackSwitch?: LessonsSlackSwitchApi | undefined;
  /** L4-JA7: the company's "Knowledge stays in Rovara" and a project's "local coding tools can fetch lessons" (`core-host/knowledge-switch-api.ts`), whenever the core serves; it does not depend on the lessons switch. */
  readonly knowledgeSwitch?: KnowledgeSwitchApi | undefined;
  readonly policyHook?: ProjectSettingsHook;
  /** L2-4: the tracker intake per company (aws/hosted-intake.ts). Undefined where no core is wired, its settings are unreadable, or Linear is not wired. */
  readonly intake: HostedIntake | undefined;
  /** ONE-PLAN 1210 (lane sources): a person's GitHub review comment on a Rovara pull request as a request on its task, answered in the thread (`aws/github-review-request-wiring.ts`). Undefined where no core is wired or its settings are unreadable. */
  readonly reviewRequest: ((companyId: string, event: ReviewCommentEvent) => Promise<ReviewRequestResult | undefined>) | undefined;
  /**
   * Guided onboarding PR 16: whether archiving a project of this company takes effect, i.e. the company's tasks run on the core engine (the only engine that reads the
   * archived state). Present wherever the core is wired (it holds for every company: D1); absent: the archive route refuses an archive.
   */
  readonly projectArchiveTakesEffect?: (companyId: string) => boolean;
  /**
   * Person erase (row 13.1, #687) on the deployed API: `POST /v1/app/people/<id>/erase`, with the learning step erasing the person's lessons AND Team record rows. Answers `undefined` where
   * no core is wired or for any other path. The broker's HTTP API reaches it through `coreApp` (lane L12).
   */
  personErase(request: BrokerRequest, caller: PersonEraseCaller): Promise<BrokerResponse | undefined>;
  /** Finishes one company's owed person erases (the learning step first, then the evidence walk). For the scheduled job when it lands. Rejects where no core is wired. */
  resumePersonErases(companyId: string, budgetMs: number): Promise<{ finished: number; owed: number }>;
  /** A schedule's core job event, or a State table stream batch. `undefined`: not the core's. */
  handleEvent(event: unknown, options?: { remainingMs?: number | undefined }): Promise<unknown>;
  /**
   * A worker's callback (`/v1/internal/workspaces/<id>/operations/<id>/<action>`) for a workspace a CORE task holds: served by that company's core callback layer (its capability, its
   * repository grant exchange, the lessons' load report), or a signed context/packet request verified before reads. `undefined`: not a core workspace, or no core is wired.
   */
  callback(request: BrokerRequest): Promise<BrokerResponse | undefined>;
}

const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** A worker callback's path. The action is lower-case letters, digits and hyphens: `e2e-admission` and `e2e-evidence` have a digit, and a route that refused it sent those callbacks to the old routes. */
export const CORE_CALLBACK = /^\/v1\/internal\/workspaces\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/operations\/[0-9a-f-]{36}\/[a-z0-9-]+$/u;
const callbackAnswer = (statusCode: number, code: string, message: string): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json" }, body: JSON.stringify(errorBody({ code, message })) });
const CORE_SETTINGS_REFUSAL_WORDS = "The core engine settings are not readable.";

// ---- the eval plan source of the deployed callback layer (EVAL-PLAN-CORE-WIRING, DEC 253c/253j(1))

/**
 * The trusted eval plan source a deployed company's callback layer answers the `eval-plan` callback from: the company's own stored EVAL_PLAN bound to an approved eval spend item, the
 * approval through the install's bound `eval-reservation` adapter only, and the company's base-score cache. The approver's CURRENT role is the hosted members reader
 * (`deployedSessionMembers`: live `COMPANY_MEMBER#` membership in THIS company, the broker's project grant), never the role stored at approval or a role the gateway names.
 */
export function coreEvalPlanSources(registry: Pick<AdapterRegistry, "names" | "get" | "require">, companyId: OrgId, people: DeployedPeople, log?: (entry: { event: string }) => void, environment?: EvalEnvironmentSource, env: Readonly<Record<string, string | undefined>> = {}): EvalPlanSources {
  // L4-EINT: the stand-in descriptor, only where the operator's switch AGENTX_EVAL_STAND_INS is "1" (default off: today's answer).
  const standIns = evalStandInsOn(env) ? createEvalStandInDescriptorSource({ store: registry.require("storage"), companyId, objects: fixtureObjectPortOf(registry.require("object-storage")) }, env) : undefined;
  return createEvalPlanSources({
    store: registry.require("storage"), companyId, registry, members: deployedSessionMembers(companyId, people), ...(environment === undefined ? {} : { environment }), ...(standIns === undefined ? {} : { standIns }),
    ...(log === undefined ? {} : { log: (event) => { log({ event: `core_engine.${event}` }); } }),
  });
}

// ---- membership and project grants (the broker's own records)

/** A person's live company membership with its role (R4's record, `COMPANY_MEMBER#<person>` in the sign-in table). Undefined: none, or revoked. A read that fails throws. */
export function membershipWithRoleFromDynamo(table: DynamoSender, tableName: string): (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined> {
  // U1: inside one request's read memo (a list, a task read) a person's membership is read from the table once; every check still runs, and a write empties the memo.
  const client = withRequestMemo(table);
  return async (personId) => {
    if (typeof personId !== "string" || personId.length === 0 || personId.length > 256 || /[#\s]/u.test(personId)) return undefined;
    // A read that throws is "the read failed" (a retryable 503, membership-read.ts), never "no membership".
    const response = await readingMembership(() => client.send(new GetCommand({ TableName: tableName, Key: membershipKey(personId), ConsistentRead: true }))) as { Item?: unknown };
    const parsed = Membership.safeParse(response?.Item);
    if (!parsed.success || parsed.data.personId !== personId || parsed.data.revokedAt !== undefined || !OrgRoleSchema.safeParse(parsed.data.role).success) return undefined;
    return { companyId: parsed.data.companyId, role: parsed.data.role };
  };
}

/**
 * The person's project grant role (the broker's own rows, FR-013.1): `developer` or `administrator`, else undefined. `companyId` is the company the grant is read in (the caller's
 * LIVE membership, or the runtime's company): `ORG#<company>#MEMBER#<person>` / `PROJECT#<name>` only (company-layout.ts), and a row there that names another company is none.
 * #1650: no company (or the built-in one) has no grant: nothing is read, so the caller refuses.
 */
export function projectGrantRoleFromDynamo(table: DynamoSender, tableName: string): (personId: string, project: string, companyId?: string) => Promise<"developer" | "administrator" | undefined> {
  // LIST-SPEED 1211: inside one request's read memo (a list, a task read) a person's grant on a project is read from the table once; the check still runs for every row, and a write empties the memo.
  const client = withRequestMemo(table);
  return async (personId, project, companyId) => {
    if (typeof personId !== "string" || personId === "" || /[#\s]/u.test(personId) || typeof project !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(project)) return undefined;
    const company = namedCompany(companyId);
    if (company === undefined) return undefined;
    const key = grantKeyFor(company, personId, project);
    // A grant read that throws is "the read failed" (a retryable 503, membership-read.ts), never "no grant".
    const response = await readingMembership(() => client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }))) as { Item?: Record<string, unknown> };
    const row = response?.Item;
    if (row === undefined || row["pk"] !== key.pk || row["sk"] !== key.sk || row["projectName"] !== project) return undefined;
    if (!ownPartitionRow(row, company)) return undefined;
    return mayUseProject(row["role"]) ? row["role"] : undefined;
  };
}

/**
 * A grant reader that reads each person's grant in the company of their LIVE membership (none: no grant, #1650). A membership read that fails throws.
 * Review L3: a caller that has just checked the person's live membership passes that company (`checkedCompany`), so the grant is read in the company it checked and membership is
 * not read a second time (a person moved between two reads can never have another company's same-named grant counted).
 */
export function liveCompanyGrantRole(
  membershipOf: (personId: string) => Promise<{ companyId: OrgId } | undefined>,
  role: (personId: string, project: string, companyId?: string) => Promise<"developer" | "administrator" | undefined>,
): (personId: string, project: string, checkedCompany?: string) => Promise<"developer" | "administrator" | undefined> {
  return async (personId, project, checkedCompany) => role(personId, project, checkedCompany ?? (await membershipOf(personId))?.companyId);
}

/**
 * What the company's own records say about a person, for person erase (row 13.1): a current `member` of THIS company, a `former` one (removed), or `unknown` (never one of its people, or
 * another company's). No sign-in table, or a read that fails, throws (the route then refuses and erases nothing).
 */
export function personStandingFromDynamo(client: DynamoSender, tableName: string | undefined): (companyId: string, personId: string) => Promise<"member" | "former" | "unknown"> {
  return async (companyId, personId) => {
    if (tableName === undefined || tableName === "") throw new Error("no sign-in table");
    const response = await client.send(new GetCommand({ TableName: tableName, Key: membershipKey(personId), ConsistentRead: true })) as { Item?: unknown };
    const parsed = Membership.safeParse(response?.Item);
    if (!parsed.success || parsed.data.personId !== personId || parsed.data.companyId !== companyId) return "unknown";
    return parsed.data.revokedAt === undefined ? "member" : "former";
  };
}

/**
 * Lead 4 L4-AK2g: the hosted answers' team knowledge briefing. A company's answer is briefed by THAT company's own lessons host, and only on the runtime that is that company's (the engine builds one runtime per
 * company); another company's id, or a company the lessons switch does not cover, has none and the answer is made as before. The seam is asked only after the answer service checked the person's role.
 */
export function answersBriefingOf(runtimeCompanyId: OrgId, hostOf: (companyId: OrgId) => Pick<LessonsHost, "answerBriefing"> | undefined): NonNullable<HostedAnswersWiring["briefing"]> {
  return (companyId) => { const host = companyId === runtimeCompanyId ? hostOf(companyId) : undefined; return host === undefined ? undefined : (input) => host.answerBriefing(input); };
}

/** The project role the lessons API reads, from the broker's grant: a project administrator is a `maintainer`, a developer a `contributor`; anything else none. */
export function projectRoleOf(grant: "developer" | "administrator" | undefined): ProjectRole | undefined {
  return engineProjectRole(undefined, grant);
}

/** Audit gap 11b: the trackers a hosted company's tickets are written back to (Linear only, over the company's own OAuth connection; hosted-intake.ts). */
export const HOSTED_TICKET_TRACKERS: readonly string[] = ["linear"];
export const NOT_A_MEMBER_HERE = "You are not a member of this company.";
export const NO_PROJECT_GRANT = "You do not have access to this project.";

/**
 * Who may start work and act on a core task on a deployed install. Every answer re-reads the person's LIVE membership (never the principal's word): the person must be a member of the
 * principal's company now. A start needs the project grant the broker already keeps. Without PEOPLE, the task remains its own person's; PEOPLE owners need the existing fresh proof
 * and project grant, with a revision fence on acts. A company role grants no reach into another person's task. A step the system starts on its own needs its person to be a
 * member still, with the grant.
 */
/**
 * Guided onboarding L2-3: a person's standing on a project's setup run in this company, read live: PR 16's rule (`lifecycleAccess`) over the person's membership and project grant.
 * A person who is not a live member of THIS company is `none`, whatever grant they hold.
 */
export function setupRunStandingFrom(people: { membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>; projectGrantRole: (personId: string, project: string, checkedCompany?: string) => Promise<"developer" | "administrator" | undefined> }): (personId: string, companyId: OrgId, project: string) => Promise<SetupRunStanding> {
  return async (personId, companyId, project) => {
    const membership = await people.membershipOf(personId);
    if (membership === undefined || membership.companyId !== companyId) return { access: "none" };
    const grant = await people.projectGrantRole(personId, project, membership.companyId);
    const access = lifecycleAccess(membership.role, grant);
    if (access !== "manage") return { access };
    // The live facts travel with the standing: the consumers ask the capability table from them, and `basis` is the audit word only (Q5).
    return { access, basis: manageBasisOf(membership.role), companyRole: membership.role, grant };
  };
}

/**
 * Lead 4 C1: a person's role on a project for the wiki's corrections, read live. Only a live member of THIS company has one: a company owner or admin is a `maintainer` of every project (as
 * `app-projects.ts` says); otherwise the project grant gives `maintainer` or `contributor`; no grant, no role. (A role the install knows only as `viewer` would read but not correct.)
 */
export function wikiProjectRoleFrom(people: { membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>; projectGrantRole: (personId: string, project: string, checkedCompany?: string) => Promise<"developer" | "administrator" | undefined> }): (personId: string, companyId: OrgId, project: string) => Promise<ProjectRole | undefined> {
  return async (personId, companyId, project) => {
    const membership = await people.membershipOf(personId);
    if (membership === undefined || membership.companyId !== companyId) return undefined;
    if (roleMay(membership.role, "project.manage")) return "maintainer";
    return projectRoleOf(await people.projectGrantRole(personId, project, membership.companyId));
  };
}

// L4-P1/L4-P2: the gate every hosted runtime carries (core-host/system-runs.ts). Re-exported: tests/unit/system-runs-hosted-gate.test.ts holds the function and the call on the broker AND on the dispatcher.
export { hostedSystemRunsFor };

/** Both read and action callers must see a People proof denial as a missing task. */
async function taskAccessOrHidden<T>(resolve: () => Promise<T>): Promise<T | undefined> {
  try { return await resolve(); } catch (error) {
    if (error instanceof AgentXError && error.code === "TASK_ACCESS_DENIED") return undefined;
    throw error;
  }
}

export function hostedTaskAccess(inputs: {
  membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>;
  /** The person's grant; `checkedCompany` is the company whose live membership the caller just checked (review L3: the grant is read there, membership is not read again). */
  projectGrant: (personId: string, project: string, checkedCompany?: string) => Promise<boolean>; companyId: OrgId; storage?: () => Promise<DocumentStore>; people?: TaskPeopleDependencies;
  /** Guided onboarding L2-3: the setup run's own rule. With it (and `storage`), a step of a setup-run task is allowed only while the person it runs for still manages the project's setup (DEC 254n 3); any other task's step keeps the project-grant rule. */
  setupRunStanding?: (personId: string, companyId: OrgId, project: string) => Promise<SetupRunStanding>;
  /** L4-P1 (owner DEC 254zzl): whether this company's SystemRuns flag is on, read now. With it, a project's SYSTEM OWNER is accepted for the closed list of system purposes (core/system-runs/access.ts) and for nothing else; members' rules are unchanged. Absent: never. */
  systemRunsOn?: () => boolean | Promise<boolean>;
  /** Whether the person holds the project's administrator grant, read now (membership of the company is proved here, not by this read). With it, `projectAdministers` answers; without it nobody is one. */
  projectAdmin?: (personId: string, project: string, companyId: OrgId) => Promise<boolean>;
}): TaskAccess {
  // The gate may read the company's consent (async): it is settled once per decision, and anything but an explicit true is off (a gate that throws is off).
  const settledOn = async (gate: (() => boolean | Promise<boolean>) | undefined): Promise<(() => boolean) | undefined> => {
    if (gate === undefined) return undefined;
    let on = false;
    try { on = (await gate()) === true; } catch { on = false; }
    return () => on;
  };
  const liveMember = async (personId: string) => {
    const membership = await inputs.membershipOf(personId);
    return membership !== undefined && membership.companyId === inputs.companyId ? membership : undefined;
  };
  // The task's own stored person (a task with no People list) passes only while they STILL hold the project grant, read now: the very test a People entry meets below. A person removed from the project keeps
  // their old task as nothing: no read, no act (a project owner or admin takes it over through People, never through this path).
  const storedPerson = async (principal: Principal, task: { developerId: string; project: string }) => principal.personId === task.developerId && await inputs.projectGrant(principal.personId, task.project, inputs.companyId) ? { revision: undefined, ownerIds: [] as readonly string[] } : undefined;
  const resolveStoredTaskAccess = async (
    principal: Principal,
    task: { developerId: string; project: string; taskId: string },
    roles: readonly string[],
    storage: () => Promise<DocumentStore>,
  ) => {
    const store = await storage();
    const stored = await store.get({ pk: `DEVTASK#${task.taskId}`, sk: "META" });
    if (stored?.["companyId"] !== inputs.companyId || stored["developerId"] !== task.developerId || stored["project"] !== task.project) return undefined;
    // Reuse the broker's existing co-owner proof, including fresh identity/channel eligibility and PEOPLE reconciliation. Missing proof refuses; never trust a role alone.
    const people = inputs.people === undefined ? undefined : await resolveTaskPeopleAccess(inputs.people, stored as unknown as DeveloperTaskRecord, principal.personId);
    if (people === undefined) {
      if (await store.get({ pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" }) !== undefined) return undefined;
      return storedPerson(principal, task);
    }
    if (people.orphaned || !roles.includes(people.role) || !await inputs.projectGrant(principal.personId, task.project, inputs.companyId)) return undefined;
    return { revision: people.peopleRevision, ownerIds: people.ownerActorIds };
  };
  /** The caller's live access to the task, for the roles asked (owners only for every act; owners, commenters and viewers for a read). Undefined: none. Every check re-reads the live proof. */
  const resolve = (principal: Principal, task: { developerId: string; project: string; taskId?: string }, roles: readonly string[]) => taskAccessOrHidden(async () => {
    if (principal.companyId !== inputs.companyId || await liveMember(principal.personId) === undefined) return undefined;
    if (task.taskId === undefined || inputs.storage === undefined) return storedPerson(principal, task);
    return resolveStoredTaskAccess(principal, { ...task, taskId: task.taskId }, roles, inputs.storage);
  });
  const owner = (principal: Principal, task: { developerId: string; project: string; taskId?: string }) => resolve(principal, task, ["owner"]);
  const readWikiRefreshMark = async (store: DocumentStore, project: string): Promise<WikiRefreshMark | undefined> => {
    const pointer = await readWikiBuildPointer(store, inputs.companyId, project).catch(() => undefined);
    return pointer === undefined ? undefined : { taskId: pointer.taskId, unattended: pointer.unattended === true, requestedBy: pointer.requestedBy };
  };
  const checkSystemOwnerStep = async (task: { taskId: string; developerId: string; project: string }): Promise<{ allowed: true } | { allowed: false; message: string }> => {
    const store = inputs.storage === undefined ? undefined : await inputs.storage();
    const stored = store === undefined ? undefined : await store.get({ pk: `DEVTASK#${task.taskId}`, sk: "META" });
    // A wiki refresh's mark: the project's build pointer, read only for a wiki purpose (never for the free kinds), and only this company's (`readWikiBuildPointer` checks company and project).
    const wikiRefreshMark = store !== undefined && stored?.["purpose"] === "wiki_build" ? await readWikiRefreshMark(store, task.project) : undefined;
    return systemStepVerdict({ companyId: inputs.companyId, systemRunsOn: await settledOn(inputs.systemRunsOn), wikiRefreshMark }, task, stored).allowed ? { allowed: true } : { allowed: false, message: SYSTEM_OWNER_NOT_ALLOWED };
  };
  const checkManagedPurposeStep = async (task: { taskId: string; developerId: string; project: string }): Promise<{ allowed: true } | { allowed: false; message: string } | undefined> => {
    if (inputs.setupRunStanding === undefined || inputs.storage === undefined) return undefined;
    const stored = await (await inputs.storage()).get({ pk: `DEVTASK#${task.taskId}`, sk: "META" });
    if (stored?.["purpose"] !== "setup_agent" && stored?.["purpose"] !== "wiki_build") return undefined;
    if (stored["companyId"] !== inputs.companyId) return { allowed: false, message: NOT_A_MEMBER_HERE };
    // A wiki build (W3b) runs on the same rule: the person it runs for must still manage the project (company owner or admin, or the project's administrator), read now.
    const denied = stored["purpose"] === "wiki_build" ? WIKI_BUILD_WORDS.notAllowed : SETUP_RUN_NOT_ALLOWED;
    return (await inputs.setupRunStanding(task.developerId, inputs.companyId, task.project)).access === "manage" ? { allowed: true } : { allowed: false, message: denied };
  };
  return {
    // The hotfix's re-check (the stored person holds a task only while the grant is held, as a People entry does) makes `resolve` prove it for every admission: canAct, canRead and ownerActing.
    provesProjectGrant: true,
    // A listing that asks this rule for many tasks of one person shares the membership and grant reads (per person, and per person and project), for that listing only.
    forRequest() {
      const memberships = new Map<string, Promise<{ companyId: OrgId; role: OrgRole } | undefined>>();
      const grants = new Map<string, Promise<boolean>>();
      // The live proof of one person on one task (the identity checks behind a People owner: the task, the person's rows and their sign-in) is asked several times for the same pair while one listing judges a card (the
      // owner rule, then who pays for the step), each time several reads. For this listing it is read once per task and person, as the membership and the grant are; a proof that failed is asked again, and a display
      // admission (which counts its own calls) always asks.
      const check = inputs.people?.checkTaskPerson;
      type Proof = Awaited<ReturnType<NonNullable<typeof check>>>;
      const proofs = new Map<string, Promise<Proof>>();
      const people = inputs.people === undefined || check === undefined ? inputs.people
        : { ...inputs.people, checkTaskPerson: ((task, developerId, admission) => admission !== undefined ? check(task, developerId, admission) : rememberUnlessFailed(proofs, JSON.stringify([task.taskId, developerId]), () => check(task, developerId))) as NonNullable<typeof check> };
      return hostedTaskAccess({
        ...inputs,
        ...(people === undefined ? {} : { people }),
        membershipOf: (personId) => rememberUnlessFailed(memberships, personId, () => inputs.membershipOf(personId)),
        projectGrant: (personId, project, checkedCompany) => rememberUnlessFailed(grants, JSON.stringify([personId, project, checkedCompany]), () => inputs.projectGrant(personId, project, checkedCompany)),
      });
    },
    async checkStart(principal, project, purpose, origin) {
      // A system owner (by its id shape or its provider) is decided by the system rule alone: it is never a member and never falls through to the member rules.
      if (isSystemPrincipal(principal)) return systemStartVerdict({ companyId: inputs.companyId, systemRunsOn: await settledOn(inputs.systemRunsOn) }, principal, project, purpose, origin).allowed ? { allowed: true } : { allowed: false, code: "FORBIDDEN", message: SYSTEM_OWNER_NOT_ALLOWED };
      if (principal.companyId !== inputs.companyId || (await liveMember(principal.personId)) === undefined) return { allowed: false, code: "FORBIDDEN", message: NOT_A_MEMBER_HERE };
      return (await inputs.projectGrant(principal.personId, project, inputs.companyId)) ? { allowed: true } : { allowed: false, code: "FORBIDDEN", message: NO_PROJECT_GRANT };
    },
    async canAct(principal, task) {
      return await owner(principal, task) !== undefined;
    },
    async canRead(principal, task) {
      return await resolve(principal, task, ["owner", "commenter", "viewer"]) !== undefined;
    },
    async projectAdministers(principal, project) {
      if (inputs.projectAdmin === undefined || isSystemPrincipal(principal) || principal.companyId !== inputs.companyId || (await liveMember(principal.personId)) === undefined) return false;
      return inputs.projectAdmin(principal.personId, project, inputs.companyId);
    },
    async ownerActing(principal, task) {
      const allowed = await owner(principal, task);
      if (allowed === undefined) return undefined;
      const actorId = taskOwnerKey(principal.personId, task.taskId);
      return {
        actorId: allowed.revision === undefined ? task.ownerKey : actorId,
        ...(allowed.revision === undefined ? {} : { authority: { actorId, ownerIds: allowed.ownerIds } }),
        items: [{ kind: "check", key: { pk: `DEVTASK#${task.taskId}`, sk: "PEOPLE" }, condition: allowed.revision === undefined ? when.absent() : when.eq("revision", allowed.revision) }],
      };
    },
    async checkStep(task, by) {
      // A task whose developer is a system owner takes the system rule (the task's own stored row, read now), never the member rules.
      if (isSystemOwnerId(task.developerId)) return checkSystemOwnerStep(task);
      // A task with a People list runs for its CURRENT owner, never for its starter (hosted-step-owner.ts): the starter's own standing is not asked at all. A setup run or wiki build keeps the starter's own rule below.
      const store = inputs.storage === undefined ? undefined : await inputs.storage();
      const stored = store === undefined ? undefined : await store.get({ pk: `DEVTASK#${task.taskId}`, sk: "META" });
      const listed = await listedStepVerdict({ store, companyId: inputs.companyId, people: inputs.people, liveMember, projectGrant: inputs.projectGrant }, task, stored, by);
      if (listed !== undefined) return listed;
      if ((await liveMember(task.developerId)) === undefined) return { allowed: false, message: NOT_A_MEMBER_HERE };
      // A setup run (the stored task says so) runs on the setup run's rule: an owner or admin of the company, or the project's administrator, read now. Any other task: the grant.
      const managed = await checkManagedPurposeStep(task);
      if (managed !== undefined) return managed;
      return (await inputs.projectGrant(task.developerId, task.project, inputs.companyId)) ? { allowed: true } : { allowed: false, message: NO_PROJECT_GRANT };
    },
  };
}

/**
 * Who may decide a core task's document as its owner, for the approvers point's own re-check (web task channel C6, D5): the same live rule as the owner moves (`hostedTaskAccess.canAct`: live membership, the
 * task's own person or a People owner under the live proof, the project grant), over the company's own store. A read that fails throws (the point refuses).
 */
export function hostedTaskOwner(inputs: { membershipOf: Parameters<typeof hostedTaskAccess>[0]["membershipOf"]; projectGrant: Parameters<typeof hostedTaskAccess>[0]["projectGrant"]; people: TaskPeopleDependencies }): NonNullable<Parameters<typeof hostedSecurityModules>[0]["taskOwner"]> {
  return ({ companyId, store, principal, task }) => hostedTaskAccess({ membershipOf: inputs.membershipOf, projectGrant: inputs.projectGrant, companyId, storage: async () => store, people: inputs.people }).canAct(principal, task);
}

/**
 * Who may decide a core task's document, for the approvers point's own re-check (owner decision 2026-12-11): the ONE plan rule (`planDeciderOf`: the asker or a People co-owner, a maintainer of the project, or a company owner or admin), over the
 * company's own store. The company role is the person's LIVE membership of this company (a removed member has none), the maintainer read is the live project grant, and the owner is the same live rule as `hostedTaskOwner`. A read that fails throws (the point refuses).
 */
export function hostedPlanDecider(inputs: { membershipOf: Parameters<typeof hostedTaskAccess>[0]["membershipOf"]; projectGrant: Parameters<typeof hostedTaskAccess>[0]["projectGrant"]; projectAdmin: NonNullable<Parameters<typeof hostedTaskAccess>[0]["projectAdmin"]>; people: TaskPeopleDependencies }): NonNullable<Parameters<typeof hostedSecurityModules>[0]["planDecider"]> {
  return async ({ companyId, store, principal, task }) => {
    const membership = await inputs.membershipOf(principal.personId);
    const companyRole = membership !== undefined && membership.companyId === companyId ? membership.role : undefined;
    const access = hostedTaskAccess({ membershipOf: inputs.membershipOf, projectGrant: inputs.projectGrant, projectAdmin: inputs.projectAdmin, companyId, storage: async () => store, people: inputs.people });
    return await planDeciderOf({ access, companyId }, { principal, companyRole }, task) !== undefined;
  };
}

/** #1612: a caller with no membership row at all is told they are in no company (core-app-routes.ts), not to sign in again. No sign-in table: no check (the sign-in refusal). */
function notInACompanyCheck(documentClient: DynamoSender, signInTableName: string | undefined): { notInACompany?: (caller: CoreEntryCaller) => Promise<boolean> } {
  if (signInTableName === undefined || signInTableName === "") return {};
  const rows = companyMembershipFromDynamo(documentClient, signInTableName);
  return { notInACompany: async (caller) => await rows.absent?.(caller.developerId) === true };
}

/** The name a chat-started caller is given until the person's own name is read (the Slack and Linear paths know the person's id, not their name). */
export const CHAT_CALLER_PLACEHOLDER_NAME = "Rovara member";

/**
 * RR1214: a task started from Slack said "Asked by Rovara member" because the Slack path names its caller with the placeholder. The person's own name (the sign-in table's row for their id, the one the web shows) replaces the placeholder or an empty name; a
 * name the caller already carries (the web's) is kept, and a name that cannot be read leaves the placeholder, never failing the call.
 */
async function callerNameOf(caller: CoreEntryCaller, displayNameOf: ((personId: string) => Promise<string | undefined>) | undefined): Promise<string> {
  if (displayNameOf === undefined || (caller.name.trim() !== "" && caller.name !== CHAT_CALLER_PLACEHOLDER_NAME)) return caller.name;
  try { return (await displayNameOf(caller.developerId))?.trim() || caller.name; } catch { return caller.name; }
}

/**
 * The deployment's caller mapping (lane ID): the broker's signed-in developer -> the principal the core knows. The company and role come from the person's LIVE membership, read on every
 * call (never a token claim); the sign-in method and the client ride along only as the broker's sign-in set them from the verified token. No membership: undefined (the not-in-a-company refusal, #1612).
 */
export function deployedCallerFromMembership(membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>, displayNameOf?: (personId: string) => Promise<string | undefined>): (caller: CoreEntryCaller) => Promise<DeployedCaller | undefined> {
  return async (caller) => {
    const membership = await membershipOf(caller.developerId);
    if (membership === undefined) return undefined;
    const principal: Principal = { companyId: membership.companyId, personId: caller.developerId, displayName: await callerNameOf(caller, displayNameOf), roles: [membership.role], provider: HOSTED_IDENTITY_PROVIDER };
    return { principal, ...(caller.clientId === undefined ? {} : { client: caller.clientId }), ...(caller.amr === undefined ? {} : { amr: caller.amr }), ...(caller.webApp === true ? { webApp: true as const } : {}), ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }) };
  };
}

// ---- the stream hook (shared with the notifier's existing reader)
export { outboxCompaniesOf };

// ---- money (lane L8)

/**
 * One company's money wiring over the sealed registry: the callback layer's usage booking (the usage the company's workers report is booked into the task's cost ledger before the batch
 * is acknowledged, core-host/usage-booking.ts) and the admission's own hold sweep. The company is the runtime's own, never the operation's word (the callback layer has checked they agree).
 */
export function coreMoneyWiring(registry: Pick<AdapterRegistry, "require">, companyId: OrgId, now: () => Date, settings?: HostedAdmissionSettings, projectTaskCap?: ProjectTaskCap, nextCallMicros?: NextCallReader, gatewayActuals?: GatewayRunActuals): { bookUsage: NonNullable<CallbackServiceOptions["bookUsage"]>; trueUpRun: NonNullable<CallbackServiceOptions["trueUpRun"]>; holdSweep: CoreService } {
  const store = registry.require("storage");
  const metering = registry.require("metering");
  const booking = createUsageBooking({ store, metering, now, gatewayActuals });
  const ledger = createHostedLedger({ store, metering, now });
  return {
    // The per-run stop (core-money-stop): after a batch's usage is booked, the run's task and the company's day are read against the caps; a run past one is answered with the stop's code,
    // and the callback layer asks its worker to stop (core/task-flow/money-stop.ts `requestSpendStop`). Without the caps (`settings`) nothing is read.
    bookUsage: async (operation, events) => {
      if (operation.companyId !== companyId) throw new Error("operation belongs to another company");
      // Worker usage is aggregate telemetry only; it cannot authenticate receipts or revise gateway charges.
      const booked = await booking.bookOperationEvents({ id: operation.id, workspaceId: operation.workspaceId, companyId, createdAt: operation.createdAt }, events);
      if (settings === undefined || !events.some((event) => event.type === USAGE_EVENT_TYPE)) return booked;
      const taskId = (await store.get((await workspaceKeys({ store, companyId: operation.companyId }, operation.workspaceId)).taskPointerKey()))?.["taskId"];
      const reading = typeof taskId === "string" && taskId !== "" ? await runSpendReading({ store, ledger, settings, now, projectTaskCap, nextCallMicros }, companyId, taskId) : { state: "spend_unknown" as const };
      // A run within every limit passes on what the task had spent against its limit, so the callback layer can say the 75% and 90% warnings (core/task-flow/money-warning.ts).
      return reading.state === "within" ? { ...booked, ...(reading.taskFigures === undefined || typeof taskId !== "string" ? {} : { spendWarningFigures: reading.taskFigures, spendWarningTask: taskId }) } : { ...booked, spendStop: reading.state, ...(reading.figures === undefined ? {} : { spendStopFigures: reading.figures }) };
    },
    // RUN-TRUEUP: an ended run's spend, brought to the gateway's own figure once per run and model (the callback layer asks after the run's result).
    trueUpRun: async (operation) => {
      if (operation.companyId !== companyId) throw new Error("operation belongs to another company");
      return await booking.trueUpRun({ id: operation.id, workspaceId: operation.workspaceId, companyId, createdAt: operation.createdAt, usageUnflushed: operation.usageUnflushed });
    },
    holdSweep: createHostedHoldSweep({ store, companyId, now }),
  };
}

/**
 * The limit a task is held to on a deployed install, with no spend read: the one cap that applies (L2-5 (b): the project's own per-task limit when lower). No caps, a task of another company, or a limit that cannot
 * be read: throws. A screen that shows the limit alone (the task read's `money`) asks this, so a running task, whose spend cannot be read yet, still shows its limit.
 */
export async function hostedTaskLimit(registry: Pick<AdapterRegistry, "require">, companyId: OrgId, settings: HostedAdmissionSettings | undefined, projectTaskCap: ProjectTaskCap | undefined,
  task: { companyId: string; taskId: string; project: string }): Promise<{ limitUsd: number }> {
  // The flow's own cap reader (the very value Admission, the per-run stop and the owner's round read), asked alone.
  return { limitUsd: await hostedTaskCapUsd({ store: registry.require("storage"), companyId, settings, projectTaskCap })(task) };
}

/**
 * The owner's round's money check (TaskActionsOptions.roundCap) on a deployed install: the task's cap and what it has spent. L2-5 (b): the cap is the one that applies (the project's own
 * per-task limit when lower). No caps, a task of another company, or a limit that cannot be read: throws (the round is refused, never let through).
 */
export async function hostedRoundCap(registry: Pick<AdapterRegistry, "require">, companyId: OrgId, now: () => Date, settings: HostedAdmissionSettings | undefined, projectTaskCap: ProjectTaskCap | undefined,
  task: { companyId: string; taskId: string; project: string }, readSpend?: (taskId: string) => Promise<number | undefined>): Promise<{ limitUsd: number; spentUsd: number | undefined }> {
  const { limitUsd } = await hostedTaskLimit(registry, companyId, settings, projectTaskCap, task);
  // LOST-RUN-ACTUAL-SPEND: with the flow's own spend reader, a round reads the SAME figure the plan Approve does (settled runs, runs still owed their figure refused); without one, the ledger total as before.
  if (readSpend !== undefined) return { limitUsd, spentUsd: await readSpend(task.taskId) };
  const ledger = createHostedLedger({ store: registry.require("storage"), metering: registry.require("metering"), now });
  return { limitUsd, spentUsd: costUsdOf(await ledger.taskCost(companyId, task.taskId)) };
}

/** The most admins one notice names (a company with more is told through its first ones, by the port's sorted list). */
export const ADMIN_NOTICE_PEOPLE_MAX = 20;

/**
 * Who is told an admin notice (L4-MCPA): the company's owners AND admins, read live. The people port is asked company-wide (no project), whose `eligibleIds` are the live owners and admins and never a project's
 * maintainers (`ownerIds` alone would leave out every non-owner admin). They are given as the ids notices are addressed by (`developerIdOf`); a person the identity no longer names is left out. A list the port could
 * not complete tells nobody. Queueing and delivery both ask this one function, so a person removed or demoted since a notice was queued is not told.
 */
export async function adminNoticeIdsOf(
  people: Pick<HostedLessonPeople, "approvers">, identity: { getPrincipal(companyId: string, personId: string): Promise<Pick<Principal, "provider" | "personId"> | undefined> }, companyId: OrgId,
): Promise<string[]> {
  const listed = await people.approvers(companyId, undefined);
  if (!listed.complete) return [];
  const ids: string[] = [];
  for (const personId of listed.eligibleIds.slice(0, ADMIN_NOTICE_PEOPLE_MAX)) {
    const principal = await identity.getPrincipal(companyId, personId);
    if (principal !== undefined) ids.push(developerIdOf(principal));
  }
  return ids;
}

/** The company's live owners and admins for one company, read through its sign-in table (`hostedAdminReader`). Undefined where there is no sign-in table: nobody can be named, and no reminder is offered or sent. */
export function hostedCompanyAdminsOf(input: { documentClient: DynamoSender; signInTableName: string | undefined; displayNameOf: (personId: string) => Promise<string | undefined>; now: () => number }): ((company: OrgId, identity: AdminReaderSources["identity"]) => () => Promise<CompanyAdmin[]>) | undefined {
  const tableName = input.signInTableName;
  if (tableName === undefined || tableName === "") return undefined;
  return (company, identity) => hostedAdminReader({ company, store: new CompanySignInStore({ documentClient: input.documentClient, tableName, now: input.now }), identity, displayNameOf: input.displayNameOf });
}

/**
 * Whether a person may be told an admin notice now, from the sign-in table alone (the company's live owners and admins, `hostedAdminReader`: a person with no name or no identity is not one). Undefined where there is no sign-in table:
 * a queued admin notice is then dropped (fail closed). Any fault in the read is no admin.
 */
export function hostedAdminNotice(input: { documentClient: DynamoSender; signInTableName: string | undefined; registry: () => Promise<{ require: (point: "identity") => AdminReaderSources["identity"] }>; displayNameOf: (personId: string) => Promise<string | undefined>; now: () => number }): ((orgId: string, developerId: string) => Promise<boolean>) | undefined {
  const adminsOf = hostedCompanyAdminsOf(input);
  if (adminsOf === undefined) return undefined;
  return async (orgId, developerId) => {
    const admins = await adminsOf(OrgIdSchema.parse(orgId), (await input.registry()).require("identity"))();
    return admins.some((admin) => admin.noticeId === developerId);
  };
}

/**
 * The deployed identity's display name for a person: read live from their sign-in record, never for a revoked or unknown person. The name goes through the one display helper
 * (`profileDisplayName`, DEC 254p (a)): a GitHub person's is clean, cut text with no markup, address or placeholder shape; any other person's is exactly as stored.
 */
export function hostedDisplayNameOf(documentClient: DynamoSender, signInTableName: string | undefined): (personId: string) => Promise<string | undefined> {
  return async (personId) => {
    if (signInTableName === undefined || signInTableName === "" || /[#\s]/u.test(personId) || personId === "") return undefined;
    const response = await documentClient.send(new GetCommand({ TableName: signInTableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConsistentRead: true })) as { Item?: Record<string, unknown> };
    const row = response?.Item;
    return row === undefined || row["revoked"] === true ? undefined : profileDisplayName(row);
  };
}

/** Whether a person's sign-in is in force now: their sign-in record exists and is not revoked (the same fact the create's own start reads). A read that fails throws. */
export function hostedSignInActive(documentClient: DynamoSender, signInTableName: string | undefined): (personId: string) => Promise<boolean> {
  return async (personId) => {
    if (signInTableName === undefined || signInTableName === "" || /[#\s]/u.test(personId) || personId === "") return false;
    const response = await documentClient.send(new GetCommand({ TableName: signInTableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConsistentRead: true })) as { Item?: Record<string, unknown> };
    return response?.Item !== undefined && response.Item["revoked"] !== true;
  };
}

// ---- the root

function readCoreRootSettings(env: NodeJS.ProcessEnv, log: BrokerCoreRootInputs["log"]): { settingsBlocked: boolean; hookSettings: HostedPolicyHookSettings | undefined; hookProblem: boolean } {
  let settingsBlocked = false;
  let hookSettings: HostedPolicyHookSettings | undefined;
  let hookProblem = false;
  try {
    const admission = readHostedAdmissionSettings(env);
    if ("problem" in admission || readCoreLessonsSwitch(env).problem !== undefined) settingsBlocked = true;
    try { hookSettings = policyHookSettingsFromEnvironment(env); } catch { hookProblem = true; throw new Error("the policy hook settings are not readable"); }
  } catch {
    settingsBlocked = true;
  }
  if (settingsBlocked) log({ event: "core_engine.settings_blocked" });
  return { settingsBlocked, hookSettings, hookProblem };
}

function buildBlockedCoreTasksEntry(membershipOf: (personId: string) => Promise<CompanyMembership | undefined>): CoreTaskEntry {
  return {
    route: async (_request, caller) => {
      let membership: CompanyMembership | undefined;
      try {
        membership = await membershipOf(caller.developerId);
      } catch {
        return callbackAnswer(503, "CORE_SWITCH_BLOCKED", CORE_SETTINGS_REFUSAL_WORDS);
      }
      if (membership === undefined) return undefined;
      return callbackAnswer(503, "CORE_SWITCH_BLOCKED", CORE_SETTINGS_REFUSAL_WORDS);
    },
  };
}

function buildPolicyHookAccessor(
  hookSettings: HostedPolicyHookSettings | undefined,
  hookProblem: boolean,
  policyHookInstall: BrokerCoreRootInputs["policyHookInstall"],
): Pick<BrokerCoreRoot, "policyHook"> {
  if (hookSettings === undefined && !hookProblem) return {};
  return {
    policyHook: {
      get settings() {
        if (hookSettings === undefined) throw new Error("the policy hook settings are not readable");
        return hookSettings;
      },
      get install() {
        const install = policyHookInstall?.();
        if (install === undefined) throw new Error("the policy hook install is unavailable");
        return install;
      },
    },
  };
}

/** The project's "test the tests" setting as the pattern prices read it (the same read the Start estimate makes); absent where the root has no code settings. */
function pricedMutationCheckOf(codeSettings: BrokerCoreRootInputs["codeSettings"]): Parameters<typeof createCompanyModelChoices>[0]["mutationCheck"] {
  return codeSettings === undefined ? undefined : async (companyId, project) => mutationCheckOf(await codeSettings.read(companyId, project));
}

/** CONNECTORS J3: the trackers of the other ticket sources (Jira's) for one company's tickets, or none. */
function ticketTrackersOf(inputs: BrokerCoreRootInputs, companyId: OrgId): ReturnType<NonNullable<BrokerCoreRootInputs["ticketTrackersFor"]>> | undefined {
  return inputs.ticketTrackersFor?.(companyId);
}

/** CONNECTORS J5: the intake's readers of the other ticket sources' accounts (Jira's), when the install has them. */
function ticketAccountResolversOf(inputs: BrokerCoreRootInputs): Pick<HostedIntakeDeps, "accountResolvers"> {
  return inputs.ticketAccountResolvers === undefined ? {} : { accountResolvers: inputs.ticketAccountResolvers };
}

export function createBrokerCoreRoot(inputs: BrokerCoreRootInputs): BrokerCoreRoot {
  const { env, log } = inputs;
  const { settingsBlocked, hookSettings, hookProblem } = readCoreRootSettings(env, log);
  const now = inputs.now ?? (() => new Date());
  /**
   * SLACK-UX-1207: the web app's own origin (WEB_APP_ORIGIN, the CoreAttentionEmailHost setting) for an address in a chat message, a plain https origin, else none: the message then carries no link, and the first
   * time that happens is logged. It is never the API's own address (`inputs.origin`, a session's API link): a task link on the raw API host is not a page anyone can open.
   */
  let webAppOriginLogged = false;
  const originOf = (): string | undefined => {
    const origin = webAppOriginOf(env.WEB_APP_ORIGIN);
    if (origin === undefined && !webAppOriginLogged) { webAppOriginLogged = true; log({ event: "core_engine.web_app_origin_missing" }); }
    return origin;
  };
  const membershipOf = inputs.signInTableName === undefined || inputs.signInTableName === ""
    ? async () => undefined
    : membershipWithRoleFromDynamo(inputs.documentClient, inputs.signInTableName);
  const projectGrantRole = liveCompanyGrantRole(membershipOf, projectGrantRoleFromDynamo(inputs.documentClient, inputs.stateTableName));
  // Owner 2026-12-05: the merge's "only person in the company" reader, over the install's own member list; with no sign-in table nobody is ever the only owner (the second approval is never waived).
  const soloOwnerOf = (company: OrgId) => inputs.signInTableName === undefined || inputs.signInTableName === "" ? undefined
    : hostedSoloOwner({ company, membershipOf, store: new CompanySignInStore({ documentClient: inputs.documentClient, tableName: inputs.signInTableName, now: () => now().getTime() }) });
  // L2-5 (b): each task's cap is lowered to its project's own per-task limit (model_budget_usd) when one is set.
  // The company's rules service, when the install has one, as the settings page reads it (read each time: unreadable settings or no install signer refuse).
  const engineHook = () => enginePolicyHook(hookSettings, hookProblem, inputs.policyHookInstall, inputs.policyHookFetch);
  // PRICING PR 12 (F2): the company's per-task budget, asked of the gateway that enforces it, is part of the one per-task maximum (lower of the project's and the company's).
  // SOURCE-PIN: the company's "Use AI from" choice rides on everything this root signs for the gateway (task tokens, reviewer grants, tier reviews, and the offered-list and rate-quote calls that pick a source), read from its own policy
  // row at the moment of each signing, and only where every gateway task says it reads the claim (the deploy order: the gateway first, then Code). Absent a gateway there is nothing to pin.
  const sourcePinOf = hostedSourcePinFromEnvironment(env, { store: async () => (await app.registry()).require("storage"), log });
  const taskTokens: (() => TaskKeyTokens | undefined) | undefined = withSourcePin(inputs.taskTokens, sourcePinOf);
  const companyReaders = companyTaskReadersFromEnvironment(env, taskTokens);
  const projectTaskCap: ProjectTaskCap = withCompanyTaskCap(projectTaskCapReader({ documentClient: inputs.documentClient, tableName: inputs.stateTableName, now: () => now().getTime() }, engineHook), companyReaders?.cap, companyReaders?.default);
  // L4-HW3d: one cached, company-scoped source for every company's CI mode (its cache is per company and project).
  const policySource = inputs.policySource ?? inputs.hostedPolicySource?.(engineHook);
  const projectGrant = async (personId: string, project: string, checkedCompany?: string): Promise<boolean> => mayUseProject(await projectGrantRole(personId, project, checkedCompany));
  // Guided onboarding L2-3: who may manage a project's setup run (PR 16's rule over live membership and the grant), for the routes and every step of a run.
  const setupRunStanding = setupRunStandingFrom({ membershipOf, projectGrantRole });
  const wikiProjectRole = wikiProjectRoleFrom({ membershipOf, projectGrantRole });
  const displayNameOf = hostedDisplayNameOf(inputs.documentClient, inputs.signInTableName);
  const identity: HostedIdentityOptions = { membershipOf, displayNameOf };
  // HW5b: where the deployment serves ONE chat that can name a person (`ChatThreads.personOf`), a press in it may approve a low or medium risk plan (`hosted-approvers.ts` `chat`).
  // Owner decision 2026-12-11: the company's live owners and admins (names and notice ids, read now) for a plan that waits on one; absent with no sign-in table (the words then name nobody and the reminder is not offered).
  const companyAdminsOf = hostedCompanyAdminsOf({ documentClient: inputs.documentClient, signInTableName: inputs.signInTableName, displayNameOf, now: () => now().getTime() });
  // ONE-PLAN 1210: the owner's reader of a task (the core's own `taskStanding`, asked as the task's owner), filled once the dev routes exist; every company's one notifier asks it at notice time, never before.
  const ownerStanding: { read?: (caller: { developerId: string; name: string }, taskId: string) => Promise<OwnerStanding | undefined> } = {};
  const resolveApprovalProofKey = () => (inputs.callbackSigningKey === undefined ? undefined : approvalProofKeyOf(inputs.callbackSigningKey));
  const chatApproval = hostedChatApproval(inputs.chatThreads, { membershipOf, projectGrantRole }, resolveApprovalProofKey(), inputs.ticketChannels);
  // Web task channel C8 (option b): the attention email, OFF unless ROVARA_ATTENTION_EMAIL is `on` (attention-email.ts). One attempt per invoke: a send whose answer was lost is never sent again.
  const attention = attentionEmailFromEnvironment({ env, lambda: () => new LambdaClient({ maxAttempts: 1 }), documentClient: inputs.documentClient, signInTableName: inputs.signInTableName, callbackSigningKey: inputs.callbackSigningKey, now: () => now().getTime(), membershipOf, log });
  // L2b: read when first needed (a serving switch only); a broken setting throws in fixed words and refuses the runtime.
  // #1690: workers are told the install gateway's worker entrance where it exists (SSM); the broker's own calls keep the gateway setting.
  const modelGateway = () => coreModelGatewayWiring(env, taskTokens, inputs.gatewayParameters);
  // L4-AG: the hosted answers model for each company (one gateway adapter for the deployment, made when first needed, never for an install without the gateway).
  // Only a built model is kept: a first attempt that found no signer yet is tried again on the next runtime build.
  let answersModelFor: ReturnType<typeof hostedAnswersModel>;
  const answersModel = () => (answersModelFor ??= hostedAnswersModel(env, taskTokens));
  // DEC 243c: with the gateway's offered-models reader, the company's per-step model rule chooses each step's model from that list (one rule per company, kept for its page's routes).
  // One reader for every company: the deployment's own (the gateway's route, signed with the task key) unless the root was given one.
  const noSigner = (companyId: string): void => { log({ event: "core_engine.rate_read_no_signer", companyId }); };
  const previewRates = previewRateReaderFromEnvironment(env, taskTokens, noSigner);
  // PRICING PR 12: the task token carries the task's limit only where the live gateway says it enforces it (an older gateway would refuse the claim): the deploy-order guard.
  const gatewayTaskLimit = gatewayTaskLimitProbeFromEnvironment(env);
  // Task cost truth: ONE quote reader (its cache is shared) for the model-access answer (the worker prices from it) and the usage booking (its floor is priced from it).
  const quoteReader = gatewayRateQuoteReaderFromEnvironment(env, taskTokens);
  // LOST-RUN-ACTUAL-SPEND: the gateway's own record of a run's calls, the actual figure of a run whose usage never arrived (none where the gateway or the task key is not set up: the settler then counts without it).
  // TE3: one reader of the gateway's run record. The tier review settle takes it whole (it also tells "run unknown" and "run unreadable"); every lost-run reader takes the narrow answer it always had.
  const { wide: runReader, narrow: runCharges } = gatewayRunReadersFromEnvironment(env, taskTokens);
  const companyRecordsGateway = companyRecordsGatewayFromEnvironment(env, taskTokens);
  const resolveModelChoiceReader = () => inputs.offeredModels ?? offeredModelsReaderFromEnvironment(env, taskTokens);
  const modelChoices = createCompanyModelChoices({ reader: resolveModelChoiceReader(), rateQuote: previewRates, mutationCheck: pricedMutationCheckOf(inputs.codeSettings), now: () => now().getTime(), log, personName: displayNameOf });
  // DEC 254n (1): the company's own engine model (when it set one) replaces the install's for its tasks; its start is refused unless the gateway offers it THAT company now. The list is read
  // through the same reader as the model choice where the root was given one, else the gateway's own route signed with the task key (only the gateway's origin is needed).
  const resolveEngineOffered = (): EngineModelOfferedReader | undefined => (inputs.offeredModels !== undefined ? (companyId) => inputs.offeredModels!.offered(companyId) : adminOfferedModelsFromEnvironment(env, taskTokens ?? (() => undefined)));
  const engineOffered: EngineModelOfferedReader | undefined = resolveEngineOffered();
  const modelFlowOptions = (registry: AdapterRegistry, companyId: OrgId): Partial<RegistryTaskFlowOptions> => {
    const gateway = modelGateway()!.flowOptions;
    const gatewayUrl = gatewayModelAccessFromEnvironment(env)!.gatewayUrl;
    const store = registry.require("storage");
    const modelAccess = companyEngineModelRoute({ store, companyId, offered: engineOffered, install: gateway.modelAccess, now: () => now().getTime() });
    const modelCheck = companyEngineModelStartCheck({ store, companyId, offered: engineOffered, effective: modelAccess });
    // A task's end reaches the gateway, which then refuses (and cuts) the task's calls: sent at once and sent again by the notify-deliver pass (`withTaskEndReconcile`) when it did not get through.
    const taskEnded = taskEndedSender({ gatewayUrl, tokens: () => taskTokens?.(), now: () => now().getTime(), log: (entry) => log({ ...entry, companyId }) });
    // A person's change of a task's model is refused for a model the gateway has no quote for, and for one whose quote could not be read just now (its calls could not be bounded against the task's limit).
    const quoted = previewRates === undefined ? undefined : async (model: ModelIdentifier): Promise<"quoted" | "not_priced" | "read_failed"> => { const name = agentModelName(model); return name === undefined ? "not_priced" : readStateOf(await previewRates(companyId, name).catch(() => undefined)); };
    return { ...modelChoices.flowOptionsFor(registry, companyId, { ...gateway, modelAccess }), ...(quoted === undefined ? {} : { modelQuoted: quoted }), taskEnded, startModelCheck: async () => {
      // First: the model in use (the company's own or the install's) must be one this company's sources offer; that refusal is the company's to fix. Then read THIS company's effective model and signed price on every start:
      // what fails there is the gateway's. A readiness fault throws before the start can mark in-use or audit a refusal.
      const refusal = await modelCheck();
      if (refusal !== undefined) return refusal;
      try {
        const route = await modelAccess.route();
        const tokens = taskTokens?.();
        const price = route === undefined || tokens === undefined ? undefined : await runPriceReader({ gatewayUrl, ...tokens, now: () => now().getTime() })(companyId, route.alias);
        if (price === undefined) throw new Error("unavailable");
      } catch {
        throw agentXError("RUNTIME_UNAVAILABLE", "The signed-price model gateway is not ready. Restore the gateway's signed run prices for this company's engine model, then retry.");
      }
      return undefined;
    } };
  };
  // PRIVATE-PACKAGES P1b: the company secret store (one session per company, company-tagged), or none where the install has no company-secrets role.
  const companySecrets = companySecretsFromEnvironment(env);
  const lessonsSwitch: ReturnType<typeof readCoreLessonsSwitch> = readCoreLessonsSwitch(env);
  // The weekly lessons summary's pilot list, resolved ONCE so the sender (createCoreLessons) and the settings API (createLessonsApi) can never disagree about which companies default to on.
  const lessonsDigestPilot = digestPilotOf({ lessonsSwitch: lessonsSwitch.value, ...(inputs.lessonsDigestPilot === undefined ? {} : { digestPilot: inputs.lessonsDigestPilot }) });
  // The caps the per-run stop reads (the admission module refuses to build without them, so the registry is refused then too).
  const readSettings = readHostedAdmissionSettings(env);
  const admissionSettings = "settings" in readSettings ? readSettings.settings : undefined;
  // L4-P1 (owner DEC 254zzl): the per-company flag of system-started runs, default off. A value that cannot be read is off (reported once).
  const systemRunsFlag: ReturnType<typeof readSystemRunsSwitch> = readSystemRunsSwitch(env);
  // L4-P2: what one company's system runs need beyond the flag: the effective gate (ceiling AND consent), the admins' recipients and live "administers" read, and the pause hooks (the notice of a paused night).
  // Stateless, so the services builder and the worker callback each build their own over the same stores.
  const upkeepPartsFor = (registry: AdapterRegistry, companyId: OrgId) => {
    const store = registry.require("storage");
    const gate = effectiveSystemRunsGateOf(systemRunsFlag.value, companyId, store);
    const memberStore = inputs.signInTableName === undefined || inputs.signInTableName === "" ? undefined : new CompanySignInStore({ documentClient: inputs.documentClient, tableName: inputs.signInTableName, now: () => now().getTime() });
    const sources = {
      membershipOf, projectGrantRole,
      // Owners and admins of THIS company: the install's member list, bounded (20 pages of 100); a list that cannot be read throws.
      companyAdmins: async (company: OrgId): Promise<string[]> => {
        if (memberStore === undefined) throw new Error("no sign-in table");
        const found: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page += 1) {
          const answer = await memberStore.listMembers(company, cursor, 100);
          for (const member of answer.members) if (member.revokedAt === undefined && roleMay(member.role, "project.upkeep")) found.push(member.personId);
          if (!answer.more) return found;
          cursor = answer.cursor;
        }
        return found;
      },
      projectAdmins: async (project: string): Promise<string[]> =>
        (await listProjectMembers({ documentClient: inputs.documentClient, tableName: inputs.stateTableName, limitDefaults: { member: 1, organization: 1 }, now: () => now().getTime() }, project, companyId)).filter((member) => grantMay(undefined, "project.upkeep", { role: member.role })).map((member) => member.developerId),
    };
    const recipients = createUpkeepRecipients(companyId, sources);
    const administers = createUpkeepAdministers(companyId, sources);
    const realtime = registry.get("realtime", registry.names("realtime")[0] ?? "");
    const pauses = upkeepPauseHooks({ store, companyId, now: () => now().getTime(), recipients, realtime, log: (entry) => log({ event: "core_engine.upkeep", ...entry }) });
    // L4-U5: the admins' one "Setup needs repair" notice (told once per re-check), over the same recipients and the same notifier sink as the pause notice.
    const tell = webTeller({ store, orgId: companyId, now: () => now().getTime(), canNotify: () => true, realtime: () => realtime, log: (entry) => log({ event: "core_engine.setup_broken", ...entry }) });
    const setupBroken = (input: { project: string; recheckKey: string }): Promise<unknown> => tellSetupBroken({ store, tell, now: () => now(), recipients, log: (entry) => log({ event: "core_engine.setup_broken", ...entry }) }, { orgId: companyId, project: input.project, recheckKey: input.recheckKey });
    return { gate, administers, pauses, setupBroken };
  };
  // The "waiting on you" index's reconcile and backfill (core-host/decisions-reconcile.ts): the old full scan of each member's tasks, a few people a pass, off the request path. It needs the sign-in table's member list; without it nothing
  // can be reconciled and the job is skipped (`service_not_wired`). The cards are built when the first pass runs, so building a company's runtime never reads the approvers point.
  const decisionsReconcileFor = (registry: AdapterRegistry, companyId: OrgId, flow: TaskFlow) => {
    if (inputs.signInTableName === undefined || inputs.signInTableName === "") return undefined;
    const memberStore = new CompanySignInStore({ documentClient: inputs.documentClient, tableName: inputs.signInTableName, now: () => now().getTime() });
    let cards: ReturnType<typeof deployedDecisionCards> | undefined;
    const cardsOf = () => cards ??= deployedDecisionCards({
      runtime: { companyId, flow }, registry, people: { membershipOf, projectGrantRole }, proofs: approvalDecisionProofs(approvalProofKeyOf(inputs.callbackSigningKey), () => now().getTime()),
      involvedTaskIds: (caller) => involvedTaskIds(flow.deps, caller.principal), log,
    });
    return createDecisionsReconcileService({
      companyId, store: flow.deps.store, now: () => now().getTime(), log,
      // The company's live members: the install's member list, bounded (20 pages of 100); a list that cannot be read throws and the pass is tried again.
      members: async () => {
        const found: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page += 1) {
          const answer = await memberStore.listMembers(companyId, cursor, 100);
          for (const member of answer.members) if (member.revokedAt === undefined) found.push(member.personId);
          if (!answer.more) return found;
          cursor = answer.cursor;
        }
        return found;
      },
      principalOf: async (personId) => await registry.require("identity").getPrincipal(companyId, personId),
      reconcilePerson: (caller, scan) => cardsOf().reconcilePerson(caller, scan),
      metric: (name, count) => { if (count > 0) log(indexMetricEntry(name, count, env["AGENTX_METRICS_NAMESPACE"] || "AgentX")); },
    });
  };
  // L4-SR1: the gateway's cap read for one company (an injected reader wins; else the environment's, only where the gateway's origin and the task-token signer exist). One reader per company: it never reads another's.
  const upkeepCapFor = (companyId: OrgId): UpkeepCapReader | undefined => inputs.upkeepCap !== undefined ? inputs.upkeepCap(companyId) : upkeepCapReaderFromEnvironment(env, taskTokens, companyId);
  const lessonsByCompany = new Map<string, CoreLessons>();
  // Batch WIKI-AUTO-SWITCH: each company's automatic wiki build, so turning a project's switch ON asks that company's unattended door for the first build now (the always-on pass is the fallback).
  const wikiAutoByCompany = new Map<string, (project: string) => Promise<unknown>>();
  // R1 + L1 6.2: each company's milestones host, built outside lessons (`aws/milestone-home.ts`).
  const milestonesByCompany = new Map<string, DocumentMilestones>();
  // ONE-PLAN 1211: each company's one notifier, made with the company's services; a hook that fires before it exists says nothing (the notifier reads the task when it is told).
  const notifiersByCompany = new Map<string, { notify(taskId: string): Promise<unknown> }>();
  const notifyOf = (companyId: string) => async (taskId: string): Promise<void> => { await notifiersByCompany.get(companyId)?.notify(taskId); };
  // L4-HW2: the company's learning port, asked for only where the lessons switch names the company (nothing is made, no token minted, for any other), and never allowed to break the runtime: a throw is "no port".
  // DEC 254zzz63: the port reads the company's own learning model from the company's own core store (its settings row), per call.
  const learningOf = (companyId: OrgId, settings: NonNullable<HostedLearningContext["settings"]>): CoreLessonsOptions["learning"] => {
    if (inputs.lessonsLearning === undefined || !switchCovers(lessonsSwitch.value, companyId)) return undefined;
    try {
      // The company's saved AI choice picks the learning provider (an OpenAI-key company learns on its own OpenAI key); the gateway's company records are where that choice lives.
      const port = inputs.lessonsLearning(companyId, { settings, ...(companyRecordsGateway === undefined ? {} : { source: companyLearningProvider(companyRecordsGateway) }) });
      // Said once per company build: a covered company with no port (no gateway settings, no task-token key, a SET learning model that is not Claude; DEC 254zzz58: never the agent model) learns nothing, and that is never silent.
      if (port === undefined) log({ event: "core_engine.lessons_learning_not_set_up", companyId });
      return port;
    } catch { log({ event: "core_engine.lessons_learning_unavailable", companyId }); return undefined; }
  };
  const teamRecords = new Map<string, CoreTeamRecord>();

  // One People rule for every core act on a task: the owner moves, the reads and the decision cards (the approvers point's own re-check uses it too, through `taskOwner`).
  const taskPeople: TaskPeopleDependencies = {
    documentClient: withRequestMemo(inputs.documentClient), tableName: inputs.stateTableName, now: () => now().getTime(),
    ...(inputs.checkTaskPerson === undefined ? {} : { checkTaskPerson: inputs.checkTaskPerson }),
  };
  const taskOwner = hostedTaskOwner({ membershipOf, projectGrant, people: taskPeople });
  const planDecider = hostedPlanDecider({ membershipOf, projectGrant, projectAdmin: async (personId, project, company) => (await projectGrantRole(personId, project, company)) === "administrator", people: taskPeople });

  // The read the start box and the plan's estimate both take (PRICING PR 10): what each stage of this company's install runs on right now, with its rates.
  const previewContextFor = (registry: Pick<AdapterRegistry, "require">, companyId: OrgId) => (project: string) => hostedPreviewContext({ store: registry.require("storage"), companyId, project, now, rateQuote: previewRates, ...(inputs.codeSettings === undefined ? {} : { mutationCheck: async (name: string) => mutationCheckOf(await inputs.codeSettings!.read(companyId, name)) }), workflowVersion: inputs.understandFirst === false ? "1.0.0" : "1.1.0", settings: admissionSettings, projectTaskCap, defaultRoute: async () => { const gateway = modelGateway(); return gateway === undefined ? undefined : companyEngineModelRoute({ store: registry.require("storage"), companyId, offered: engineOffered, install: gateway.flowOptions.modelAccess }).route(); } });
  const app = createCoreHostApp({
    // B5: a company the lessons switch or the system-runs flag names has its scheduled jobs before its first core task writes an in-use mark.
    alsoNamedBy: [lessonsSwitch.value, systemRunsFlag.value],
    modules: () => [...codeAdapterModules(inputs.codeModules({ storage: async () => (await app.registry()).require("storage") })), ...hostedSecurityModules({ env, identity, log, callbackSigningKey: inputs.callbackSigningKey, runStopWired: runStopWiredFrom(env), projectTaskCap, nextCall: (store) => nextCallReaderFromEnvironment(env, taskTokens, store, now, engineOffered, noSigner), taskOwner, planDecider, ...(quoteReader === undefined ? {} : { rateQuote: quoteReader }), ...(chatApproval === undefined ? {} : { chat: chatApproval }) }), ...gatewayModelKeysModules(env), ...(attention === undefined ? [] : [attentionEmailModule(attention.sender)]), ...evalReservationModules(env, taskTokens), ...companyInstructionsModules(env, taskTokens), ...savedEnvImageModules(env, inputs.savedEnvSessions ?? savedEnvRoleSessionsFromEnvironment(env)), ...(inputs.extraModules?.() ?? [])],
    context: () => ({ now, env, clients: {}, log }),
    wrapStorage: (store) => hostedAuthorityStore(inputs.wrapStorage?.(store) ?? store, inputs),
    beforeSeal: (registry) => {
      const settings = hookSettings;
      if (settings === undefined) return;
      applyHostedPolicyHook(registry, settings, inputs.policyHookInstall?.(), { audit: registry.require("audit-sink"), now: () => now().getTime(), log, ...(inputs.policyHookFetch === undefined ? {} : { fetch: inputs.policyHookFetch }) });
    },
    runtime: (registry, companyId) => ({
      callbackSigningKey: inputs.callbackSigningKey,
      // The per-run stop and the usage flush on Stop and close (core-money-stop): a stopped run whose usage did not arrive is marked unflushed and books nothing; its actual figure is the gateway's record, settled on the next spend read.
      // L2b: every core step on the gateway's agent model (the token's description reads the same route).
      // Configured without the task-token signer: refused here, so no task starts. The money stop is wired in every case.
      flowOptions: { ...(parkedVolumesTestBoundOf(env) === undefined ? {} : { parkedVolumesTestBound: parkedVolumesTestBoundOf(env) }), readRepositoriesAtStart: (project, definition, environment) => warmInstallScans({ store: registry.require("storage"), companyId, codeHosts: registry, now, log }, project, definition, environment), ...(inputs.taskRules === undefined ? {} : { taskSharing: { prepare: async (caller, project, wanted) => {
        const latest = await createStoreProjectSource(registry.require("storage"), companyId).latest(project);
        if (latest === undefined) throw agentXError("CONFIG_INVALID", "this task's project is no longer registered; ask an admin");
        if (!wanted.shareToChannel && developerTaskPolicy(latest.definition).share !== "required") return undefined;
        const person = { developerId: caller.principal.personId, name: caller.principal.displayName };
        return prepareCoreShare(inputs.taskRules!(person, companyId), { ...person, sessionId: "core", amr: "oidc", ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }) }, project, developerTaskPolicy(latest.definition), wanted);
      } } }), captureStartComparison: async ({ project, inputText, options }) => {
        const store = registry.require("storage");
        const context = await previewContextFor(registry, companyId)(project);
        return startEstimates({ store }, { orgId: companyId, project, request: { quoteVersion: 2, ...(inputText.length <= 4000 ? { inputText } : {}), ...(options === undefined ? {} : { options }) }, asOf: now().toISOString(), context });
      },
      // PRICING PR 10: the plan's estimate is the estimate service priced at the SAME read the start box takes, so the plan card and Start agree.
      estimateContext: previewContextFor(registry, companyId), understandFirst: inputs.understandFirst ?? true, limits: async () => {
        const fallback = { member: Number(env.SLACK_MEMBER_WORKSPACE_LIMIT ?? "3"), organization: Number(env.SLACK_ORGANIZATION_WORKSPACE_LIMIT ?? "20") };
        if (!isWholeLimit(fallback.member, MAX_PER_PERSON) || !isWholeLimit(fallback.organization, MAX_PER_ORGANIZATION) || fallback.member > fallback.organization) throw new Error("the workspace limits are not readable");
        return await readWorkspaceLimits(inputs.documentClient, inputs.stateTableName, fallback, log);
      }, ...(modelGateway() === undefined ? {} : modelFlowOptions(registry, companyId)),
      // L4-TSU: what a task has cost, for automatic fixing's per-task dollar cap: the settled figure in THIS company's cost ledger, read fresh each time; anything not known to be complete throws (an ask, never "nothing spent").
      taskSpendUsd: createCompanyTaskSpend({ store: registry.require("storage"), companyId, refused: (reason) => log({ event: "core_engine.task_spend_refused", companyId, reason }),
        // SPEND-UNREPORTED-RUN: an ended run that sent no usage report is settled on this read (the gateway's record, a provable no-call, or an estimate), so the spend is never unreadable for good.
        // TE2: and the task's held tier review calls, at the gateway's figure for each call's own run (never a refusal of the read).
        // TE3 (L2): the held calls are settled even when the lost-run settler throws (its fault still reaches the read), and within a short time of their own (`HELD_TASK_SETTLE_MAX_MS`).
        settle: (taskId) => settleSpendRead({ store: registry.require("storage"), runCharges: runReader, now, companyId, log }, taskId,
          () => createUnreportedRunSettler({ store: registry.require("storage"), companyId, moneyStop: createHostedMoneyStop({ store: registry.require("storage"), companyId, settings: admissionSettings, projectTaskCap, now }), now, log, keysRecorded: modelGateway() !== undefined, ...(runCharges === undefined ? {} : { gatewayCharges: runCharges }) })(taskId)) }),
      // L4-TA6: and the cap it is held to: the task's LIVE cap, the value Admission and the run stop enforce (the install's cap lowered to the project's own limit), never autofix's larger default; unknown throws and asks.
      autofixDayBudgetHasRoom: hostedAutofixDayBudgetHasRoom({ store: registry.require("storage"), companyId, settings: admissionSettings, now }),
      taskCapUsd: hostedTaskCapUsd({ store: registry.require("storage"), companyId, settings: admissionSettings, projectTaskCap }),
      // LIMIT-001: the same cap and the booked spend, stated beside the task's model key so the worker checks every call against them before it is made.
      taskLimitFigures: (task) => hostedTaskLimitFigures({ store: registry.require("storage"), ledger: createHostedLedger({ store: registry.require("storage"), metering: registry.require("metering"), now }), companyId, settings: admissionSettings, projectTaskCap })(task),
      // Task ceiling (owner decision 2026-12-06): an approved plan or an answer to "Keep going" raises a task's one limit under this maximum (the install's safety net, lowered to the company's per-task hard cap the gateway
      // enforces); the ceiling a task starts with is read from its project.
      taskMaximumUsd: hostedTaskMaximumUsd({ companyId, settings: admissionSettings, projectTaskCap }),
      taskCeilingUsd: hostedTaskCeilingUsd({ companyId, settings: admissionSettings, projectTaskCap }),
      // L2-4 + core-task-web-routes (#1045): every person's start (web, Slack, API, intake) gets its session in its own start transaction, as on a laptop, so Retry, Close and the log reach it;
      // a task started from a ticket also gets the ticket binding there. A system owner's start gets nothing added.
      startExtras: ticketSessionStartExtras(companyId, { chatThreads: inputs.chatThreads !== undefined }),
      // People is initialized lazily by its owner view. Starting work must not require the optional person-proof runtime.
      moneyStop: createHostedMoneyStop({ store: registry.require("storage"), companyId, settings: admissionSettings, projectTaskCap, now }),
      // The task queue (core/machine-queue): each company runs at most its cap of machines at once and waits in line past it; the install's own cap is the operator's number when one is set.
      capacity: hostedMachineCapacity(registry.require("storage"), companyId),
      // REGISTRY-WIRE: the company's package token for a run's prepare: the exchange route (this broker) gives the worker the token once; the settings rows come from this company's own store. Where the install has no
      // company-secrets role nothing is wired, and a company's prepare carries no registries (as before). The dispatcher builds the prepare payload itself from the same rows (dispatcher-core.ts).
      ...(companySecrets === undefined ? {} : { projectRegistries: { company: companyRegistryStoreOf(companyId, companyRegistryStore({ env: companySecrets.env, store: registry.require("storage"), secrets: companySecrets.secrets, now: () => now().getTime() })) } }),
      // SECRETS: the one reader of a project secret's value (the worker exchange at `project-secrets` is its only caller), over the same company-tagged session. Without the role, nothing is served.
      ...(companySecrets === undefined ? {} : { projectSecrets: { read: projectSecretReader({ env: companySecrets.env, store: registry.require("storage"), secrets: companySecrets.secrets, now: () => now().getTime() }) } }),
      // L6a: a finished task teaches this company's estimate from the same company-scoped usage ledger as hosted spend.
      onTaskClosed: async (task, closedAt) => {
        const store = registry.require("storage");
        const ledger = createHostedLedger({ store, metering: registry.require("metering"), now });
        const outcome = await recordRunCost({ store }, {
          orgId: companyId, project: task.project, taskId: task.taskId, path: estimatePathOf(task), endedAt: closedAt,
          ...runCostInputOf(await ledger.taskCost(companyId, task.taskId)),
          // PRICING PR 11: a merged task whose receipts are all final leaves its tokens by call stage, so the project's estimates calibrate on completed work only.
          ...await calibrationFields({ store }, task),
        });
        log({ component: "cost", event: "cost.run_recorded", outcome });
        try { await recordClosedRunUsage({ store }, task, closedAt); }
        catch (error) { log({ component: "cost", event: "cost.run_usage_not_recorded", error: error instanceof Error ? error.name : "unknown" }); throw error; }
        // PRICING PR8: what the task was told versus what it cost, for the weekly accuracy report. Measurement only: a failure here never changes the close.
        try { log({ component: "cost", event: "cost.estimate_actual", outcome: await recordEstimateActual({ store }, { companyId, taskId: task.taskId, endedAt: closedAt }) }); }
        catch (error) { log({ component: "cost", event: "cost.estimate_actual_not_recorded", error: error instanceof Error ? error.name : "unknown" }); }
      },
      // L6a: a task started from Linear keeps the session binding available to merge tracking, within this company's store partition.
      sessionBindings: { read: (_orgId, sessionId) => sessionBindingsOf(registry.require("storage"), companyId, sessionId) },
      // L4-ART: the flow's reader of the documents workers and the engine saved (the approved plan, a diff, the eval rounds): the registry's object storage held to THIS company's own workspaces (an
      // outside key, another company's workspace or another owner's key reads as "not there"). Without it each reader of the flow gives its "no reader" answer (core/proof/eval-round-reader.ts: no eval request).
      feedbackArtifacts: registry.require("object-storage"),
      artifacts: createCompanyArtifactReader({ blobs: registry.require("object-storage"), store: registry.require("storage"), companyId, refused: (reason) => log({ event: "core_engine.artifact_read_refused", companyId, reason }) }),
      // L4-HW3: a starting task copies the project's How we work and the company's rules onto its workspace (the broker has the code host and the company-instructions point; the dispatcher has neither and
      // builds every step's block from that copy).
      standingInstructions: hostedStandingInstructions({ registry, companyId, now }),
      // L4-HW4 (the laptop's `evidence.keepAfterChecks`): when a run's checks are recorded for a candidate, the evidence of that run (per-check output, the failing tests with the change that most likely broke each, the baseline words) is
      // kept for the Proof route, in the company-bound object store (only this company's own workspaces; the same data guard and caps as the laptop). A rerun of the checks also asks the worker to save the raw parts (`evidenceCapture`).
      keepEvidence: hostedKeepEvidence({ blobs: registry.require("object-storage"), store: registry.require("storage"), companyId, env, now: () => now().getTime(), log, refused: (reason) => log({ event: "core_engine.evidence_refused", companyId, reason }) }),
      // Rung 3: the EC2 delivery takes the signed-in checks guidance out of a planning prompt for a worker that does not list `task.signedInRunner.v1`, so the planner may be asked.
      signedInChecksPerWorker: true,
      // BV (wiring item 4): the same delivery takes the measure checks guidance out of a planning prompt for a worker that does not list `task.browserEvidenceMeasures.v1`, and the dispatch sends a plan's `pageMeasures` only to one
      // that does (`withoutUnsupportedPageMeasures`), so the planner may be asked for them.
      pageMeasuresPerWorker: true,
      // BVW2: the same delivery takes the signed-in measure checks guidance out for a worker that does not list `task.signedInMeasures.v1`, and the dispatch strips a plan's signed-in measures for one that does not
      // (`withoutUnsupportedSignedInChecks`), so the planner may be asked for them (with the signed-in checks and the measure checks).
      signedInMeasuresPerWorker: true,
      // TE-H1 browser evidence (DEC 241): a project's saved recipe is the switch (none saved: nothing is asked and nothing changes); its pictures ride the pack kept above, and the pull request description gets text lines about them.
      browserEvidence: hostedBrowserEvidence({ blobs: registry.require("object-storage"), store: registry.require("storage"), companyId, env, now: () => now().getTime(), log, webAppOrigin: originOf, refused: (reason) => log({ event: "core_engine.evidence_refused", companyId, reason }) }),
      // The reviewers' summary of what the checks showed reads the same pack back (read only).
      reviewEvidence: hostedReviewEvidence({ blobs: registry.require("object-storage"), store: registry.require("storage"), companyId, env, now: () => now().getTime(), log, refused: (reason) => log({ event: "core_engine.evidence_refused", companyId, reason }) }),
      reviewBrowserEvidence: hostedReviewBrowserEvidence({ blobs: registry.require("object-storage"), store: registry.require("storage"), companyId, env, now: () => now().getTime(), log, refused: (reason) => log({ event: "core_engine.evidence_refused", companyId, reason }) }),
      // Plan-checked test changes: the pack just kept, read to see which tests ran before and are gone.
      evidencePackOf: hostedEvidencePackOf({ blobs: registry.require("object-storage"), store: registry.require("storage"), companyId, env, now: () => now().getTime(), log, refused: (reason) => log({ event: "core_engine.evidence_refused", companyId, reason }) }),
      autonomy: hostedAutonomy({ store: registry.require("storage"), companyId }),
      // PR-SYNC-3b: the files the project lists for regeneration, from its code settings (the company's own record).
      ...(inputs.codeSettings === undefined ? {} : { lockfileRegeneration: async (task: { project: string }) => (await inputs.codeSettings!.read(companyId, task.project)).regenerateLockfiles ?? [] }),
      // "Test the tests": the project's setting from the same record (absent record or install: the default, Auto).
      ...(inputs.codeSettings === undefined ? {} : { mutationCheck: async (task: { project: string }) => mutationCheckOf(await inputs.codeSettings!.read(companyId, task.project)) }),
      // DEC 254zm: a starting task pins the project's newest usable approved test environment (the company's own records), as on a laptop.
      testEnvironment: createTaskTestEnvironment({ store: registry.require("storage"), now: () => now().getTime(), env, audit: registry.require("audit-sink"), serviceCatalog: hostedServiceCatalog(env), fixtureStore: hostedFixturesFor(registry, env, now).factory }, { orgId: companyId, detectAtStart: async ({ definition }) => (await repositoryServicesAtHead({ codeHosts: registry, companyId, log }, definition)).map((entry) => ({ path: entry.path, services: entry.services })), fixtureDrafting: hostedFixtureDrafting({ registry, companyId, env, now, log, answersModel: answersModel() }) }),
        // Lead 4 W4: told when a wiki build's task ended, so the wiki's build record says how it ended.
        wikiBuildEnded: wikiBuildEndedHook({ store: registry.require("storage"), companyId, now: () => now().getTime() }) },
      access: hostedTaskAccess({ membershipOf, projectGrant, projectAdmin: async (personId, project, company) => (await projectGrantRole(personId, project, company)) === "administrator", companyId, storage: async () => registry.require("storage"), setupRunStanding, systemRunsOn: () => effectiveSystemRunsGateOf(systemRunsFlag.value, companyId, registry.require("storage")).enabled(),
        people: taskPeople }),
      repositoryCredential: inputs.repositoryCredential,
      repositoryGrantKey: inputs.repositoryGrantKey,
      now,
      log,
      ciReporting: inputs.ciReporting === undefined ? policyCiReporting(policySource) : inputs.ciReporting,
      services: (flow, wiring) => {
        const wireModelChoiceOutbox = () => {
          const choice = modelChoices.choiceFor(companyId);
          if (choice === undefined) return;
          // Validate immediately before broker-side dispatch handoff, including start, callbacks and scheduled relays.
          const outbox = flow.deps.outbox;
          flow.deps.outbox = { stage: (message) => outbox.stage(message), relay: async (options) => {
            await choice.service().state();
            return await outbox.relay(options);
          } };
        };
        const buildCompanyLessons = (milestones: DocumentMilestones | undefined): CoreLessons | undefined => {
          if (inputs.lessonsPeople === undefined) {
            if (lessonsSwitch.value.mode !== "off") log({ event: "core_engine.lessons_not_wired", companyId });
            return undefined;
          }
          return createCoreLessons({
            // B6: the weekly summary's chats are the company's own chat seam (the same view and `companyOf` the thread notices read), not the raw core registry, which has no `channel` point here.
            ...(inputs.chatThreads === undefined ? {} : { digestChannels: { registry: hostedChannelView(inputs.chatThreads, registry, companyId), companyOf: inputs.chatThreads.companyOf } }),
            flow, registry, companyId, milestones, lessonsSwitch: lessonsSwitch.value, digestPilot: lessonsDigestPilot, people: inputs.lessonsPeople(companyId, { store: async () => registry.require("storage") }), now: () => now().getTime(), log,
            // Lead 4 L4-AK2b: the knowledge briefing's measured facts on a deployed install: the base's known-flaky tests from THIS company's own nightly baseline rows (the same read the laptop makes).
            knowledge: { facts: flakyFactsPort((flakyTask) => baseFlakyTests({ store: registry.require("storage"), now: () => now().getTime() }, flakyTask)) },
            ...((learning) => (learning === undefined ? {} : { learning }))(learningOf(companyId, { get: async (key) => await registry.require("storage").get(key) })),
            // L4-SRC-TK: ticket comments as a (weak) lessons source, through the company's own Linear connection and its own account links only.
            ...(inputs.linearIntake === undefined ? {} : {
              tickets: {
                trackerFor: hostedTrackerFor(companyId, inputs.linearIntake.connections, inputs.linearIntake.fetch, ticketTrackersOf(inputs, companyId)),
                resolveAccount: linearCommentAuthorResolver({ store: registry.require("storage"), connections: inputs.linearIntake.connections, principalOf: (org, personId) => registry.require("identity").getPrincipal(org, personId) }),
              },
            }),
            ...((slack) => (slack === undefined ? {} : { channelCompanyOf: slack.companyOf, slackThreadCommand: slack.command }))(inputs.lessonsSlack?.(companyId)),
            hostFor: async (other) => {
              if (other === companyId) return lessonsByCompany.get(other)?.host;
              try { await app.runtimeFor(other); } catch { return undefined; }
              return lessonsByCompany.get(other)?.host;
            },
          });
        };
        const registerMilestoneHandlers = (milestones: DocumentMilestones | undefined) => {
          if (milestones === undefined) return;
          // L2-4: the ticket write-back rides on the company's milestones, through the company's own Linear connection only. R1 + L1 6.2: on the company's milestones host, whether or not lessons are on.
          // The task log rides with it: the flow tells the hook once an answer, a question or a decision is committed (the entries are written in that change's own transaction), and the plan's summary is read
          // through the company's own decision gate. A company with no Linear write-back gets neither (the hook is never set, so the flow is byte-identical to before).
          if (inputs.linearIntake !== undefined) {
            const taskLog = createTaskLogHooks((event, fields) => { log({ component: "task_log", companyId, event, ...fields }); });
            flow.deps.taskLog = taskLog;
            for (const handler of hostedTaskLog({
              companyId, store: registry.require("storage"), now: () => now().getTime(), log, planSummaryOf: hostedPlanSummaryOf({ flow: flow.deps, registry, companyId, now }), taskLog, notify: notifyOf(companyId),
            })) milestones.register(handler);
          }
          // L4-U5b: the chat thread a task was started from is told its milestones, through this company's own chat adapter only. The person who started the task must still be this company's member.
          if (inputs.chatThreads !== undefined) {
            const threads = inputs.chatThreads;
            milestones.register(hostedThreadHandler({
              threads, registry, companyId, deps: flow.deps, now: () => now().getTime(), origin: originOf,
              isMember: async (orgId, personId) => (await membershipOf(personId))?.companyId === orgId,
              log: (event, fields) => log({ component: "channel_thread", event, companyId, ...fields }),
            }));
          }
          // A task that waited in its person's queue and then started, or was stopped at the re-check instead (a change the workflow's revision does not carry), is told to the one notifier, which tells the thread, the session and the
          // ticket it came from. Best effort: the flow swallows a failure, and the notifier never throws.
          const queueNotices: Array<NonNullable<typeof flow.deps.queueNotice>> = [];
          queueNotices.push(async (event) => {
            if (event.kind === "queued") return;
            await notifyOf(companyId)(event.task.taskId);
          });
          if (queueNotices.length > 0) {
            flow.deps.queueNotice = async (event) => {
              const told = await Promise.allSettled(queueNotices.map(async (notice) => notice(event)));
              const failed = told.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
              if (failed !== undefined) throw failed.reason;
            };
          }
          // A Get ready run that waited in its person's line (owner decision 8, 2026-12-15) is started the way the press starts it: the person's live standing on the project, the audit row and the rows a Continue keeps.
          flow.deps.queuedSetupStart = queuedSetupStarterOf({ companyId, flow: flow.deps, wiring: { standing: setupRunStanding }, audit: flow.deps.audit, now: () => now().getTime() });
          // A message is "Seen" once Rovara read it (a running step took it live, or a step's prompt held it): the chat it was sent from is told once per message (Slack: a short note in the thread; Linear: a `thought` in the agent
          // session). Best effort: the flow swallows a failure, and each receipt has a deterministic id, so a repeat posts nothing twice.
          const seenIn: Array<NonNullable<typeof flow.deps.onNotesSeen>> = [];
          if (inputs.chatThreads !== undefined) {
            const seen = hostedSeenNotice({ threads: inputs.chatThreads, registry, companyId, now: () => now().getTime(), isMember: async (orgId, personId) => (await membershipOf(personId))?.companyId === orgId, log: (event, fields) => log({ component: "channel_thread", event, companyId, ...fields }) });
            seenIn.push(async (taskId, notes) => seen(taskId, notes));
          }
          if (inputs.linearIntake !== undefined) {
            const { connections, fetch: linearFetch } = inputs.linearIntake;
            seenIn.push(async (_taskId, notes) => {
              for (const note of notes) {
                if (note.channel !== "linear" || note.replyRef === undefined) continue;
                await sendLinearActivity(linearCompanyApiAccess(connections, companyId, linearFetch).agentActivity, { sessionId: note.replyRef, activityId: agentActivityIdOf(note.replyRef, "seen", note.messageId), type: "thought", body: AGENT_SEEN, signal: AbortSignal.timeout(5_000) });
              }
            });
          }
          if (seenIn.length > 0) {
            flow.deps.onNotesSeen = async (taskId, notes) => {
              const told = await Promise.allSettled(seenIn.map(async (tell) => tell(taskId, notes)));
              const failed = told.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
              if (failed !== undefined) throw failed.reason;
            };
          }
          // The flow's milestone slot, filled once every handler is registered (a milestone written with no handler is marked told).
          flow.deps.milestones = milestones;
          milestonesByCompany.set(companyId, milestones);
        };
        const remember = <Notifier extends { notify(taskId: string): Promise<unknown> }>(company: string, made: Notifier): Notifier => { notifiersByCompany.set(company, made); return made; };
        const buildProvidedServiceWiring = (milestones: DocumentMilestones | undefined, lessons: CoreLessons | undefined, upkeep: ReturnType<typeof upkeepPartsFor>): Parameters<NonNullable<BrokerCoreRootInputs["services"]>>[3] => ({
          ...wiring,
          ...(attention === undefined && inputs.chatThreads === undefined ? {} : { notification: {
            // HW5: the chat thread's notices (the company's chats, the thread, the task link, the already-told reads), and the attention email's seams beside them.
            ...(inputs.chatThreads === undefined ? {} : hostedThreadNotification({ threads: inputs.chatThreads, registry, companyId, origin: originOf })),
            ...(attention === undefined ? {} : { address: attention.addressFor(flow.deps.store), emailLinks: attention.links }),
            // Every way a nudge is told (the chat thread, the email) reads the task itself right before it is sent, so a "needs you" for a plan already approved is dropped.
            taskMoved: taskMovedOn({ store: registry.require("storage") }),
          } }),
          ...(inputs.chatThreads === undefined ? {} : { threadMoments: milestones !== undefined }),
          // R1 + L1 6.2: a ticket's own plan-ready and closed moments are written only where the ticket write-back is wired (the company has the Linear connection).
          ticketMoments: inputs.linearIntake !== undefined && milestones !== undefined,
          // ONE-PLAN 1210 (PLAN.md 5.6): the ONE notifier, on for every company (no switch): the chat thread and the Linear agent session a task was started from are told by it, from the task's view, once.
          notifier: remember(companyId, hostedNotifier({
            companyId, store: registry.require("storage"), flow: flow.deps, ...(inputs.chatThreads === undefined ? {} : { threads: inputs.chatThreads, documents: hostedThreadDocuments({ threads: inputs.chatThreads, registry, companyId, deps: flow.deps, now: () => now().getTime() }) }),
            isMember: async (orgId, personId) => (await membershipOf(personId))?.companyId === orgId, origin: originOf,
            ...(inputs.linearIntake === undefined ? {} : {
              linearActivity: linearCompanyApiAccess(inputs.linearIntake.connections, companyId, inputs.linearIntake.fetch).agentActivity,
              // The Linear sink's comment mode: the ticket a task started from, written with the company's own Linear connection only.
              tickets: {
                trackerFor: hostedTrackerFor(companyId, inputs.linearIntake.connections, inputs.linearIntake.fetch, ticketTrackersOf(inputs, companyId)),
                taskShared: hostedTaskShared({ store: registry.require("storage"), now: () => now().getTime(), companyId, members: deployedSessionMembers(companyId, { membershipOf, projectGrantRole }) }),
                planSummaryOf: hostedPlanSummaryOf({ flow: flow.deps, registry, companyId, now }),
                setupUrl: (project: string) => projectPageUrl(originOf(), project),
              },
            }),
            // A person's notices (inbox, chat, email): the people who follow the task, the admins of a plan that waits on one, and the hint to their open pages; the notice delivery is the job service's (`notify-deliver`).
            web: {
              peopleOf: taskPeopleRecipients(registry.require("storage")), ...(companyAdminsOf === undefined ? {} : { admins: companyAdminsOf(companyId, registry.require("identity")) }),
              // J8: the project's administrators, read now, are told when a plan of their project waits (they may decide it).
              approvers: projectApproverRecipients(async (project) => await listProjectMembers({ documentClient: inputs.documentClient, tableName: inputs.stateTableName, limitDefaults: { member: 1, organization: 1 }, now: () => now().getTime() }, project, companyId)),
              canNotify: () => canNotifyThrough(inputs.chatThreads === undefined ? registry : hostedChannelView(inputs.chatThreads, registry, companyId)),
              realtime: () => registry.get("realtime", registry.names("realtime")[0] ?? ""),
              ...(attention === undefined ? {} : { remember: async (session) => { await attention.rememberFor(flow.deps.store)({ orgId: session.orgId, sessionId: session.sessionId, session }); } }),
            },
            ownerStanding: async (caller, taskId) => ownerStanding.read?.(caller, taskId), now: () => now().getTime(),
            log: (event, fields) => log({ component: "notifier", event, companyId, ...fields }),
          })),
          ...(lessons === undefined ? {} : { humanEdit: lessons.host.noteHumanEdit }),
          upkeep: { administers: upkeep.administers, setupRead: (orgId, project) => (orgId === companyId ? readSetupBrokenNotice({ flow: flow.deps }, project) : Promise.resolve(undefined)), setupLink: (project) => projectPageUrl(originOf(), project) },
        });
        wireHostedApplicationE2E({ ...inputs, flow: flow.deps, companyId, objects: registry.require("object-storage"), runtimeCatalogId: env["AGENTX_E2E_FEATURE_RUNTIME_CATALOG_ID"] ?? "", capture: inputs.applicationSource });
        composeHostedPrFeedbackRoutes(flow.deps);
        flow.deps.afterPlanStored = hostedPlanEvidence(flow.deps, registry.require("object-storage"));
        const runWatch = flow.sweepRunsOnce.bind(flow);
        const idleScan = { cursor: undefined as string | undefined };
        flow.sweepRunsOnce = async (options) => {
          const report = await runWatch(options);
          const idle = await sweepCoreIdleSlack({ flow: flow.deps, documentClient: inputs.documentClient, threadsTableName: env.SLACK_THREADS_TABLE_NAME,
            scan: idleScan, companyOf: async (where) => inputs.chatThreads?.companyOf(where),
            postNote: async (conversation, text, operationId) => {
              const adapter = inputs.chatThreads?.adapterFor(companyId, conversation.channel);
              if (adapter === undefined) throw new Error("thread transport unavailable");
              await sendChatEvent(adapter, { version: 1, id: `idle-cancel-${operationId}`, channel: conversation.channel, conversation, createdAt: now().toISOString(), type: "progress", data: { text } });
            } });
          report.failed += idle.failed;
          return report;
        };
        // TIER-GROWTH-MERGE: the code and security reviews a change that grew must pass on its current head, over the gateway's agent route as the task's own paid call (the meter is the task's cap and the admission).
        // AI behaviour checks: the project's own AI source, the plan-keyed hold and its signed claim (PLAN-APPROVAL-CLAIM), and the judge, over the same gateway and task key.
        wireHostedPromptChecks({ env, taskTokens, flow: flow.deps, companyId, now: () => now().getTime() });
        wireHostedTierReview({ env, taskTokens, flow: flow.deps, companyId, now, ...(gatewayTaskLimit === undefined ? {} : { taskLimitSupported: gatewayTaskLimit }), ...(runReader === undefined ? {} : { runCharges: runReader }), booking: createUsageBooking({ store: registry.require("storage"), metering: registry.require("metering"), now }),
          taskRoomUsd: (task) => reviewerRoomUsd({ store: registry.require("storage"), metering: registry.require("metering"), companyId, settings: admissionSettings, now, projectTaskCap }, task),
          roomLimit: (task) => reviewerRoomLimit({ store: registry.require("storage"), companyId, settings: admissionSettings, projectTaskCap }, task) });
        flow.deps.secondReview = createHostedReviewers({ flow: flow.deps, registry, companyId, offered: engineOffered, taskRoomUsd: (task) => reviewerRoomUsd({ store: registry.require("storage"), metering: registry.require("metering"), companyId, settings: admissionSettings, now, projectTaskCap }, task) }).secondReview;
        createHostedDesignReview({ flow: flow.deps, registry, companyId, offered: engineOffered,
          taskRoomUsd: (task) => reviewerRoomUsd({ store: registry.require("storage"), metering: registry.require("metering"), companyId, settings: admissionSettings, now, projectTaskCap }, task),
          env, blobs: registry.require("object-storage") });
        wireModelChoiceOutbox();
        // R1 + L1 6.2: the company's milestones host, for every company that has a handler to register (Linear write-back, chat threads, lessons), whether or not lessons are on.
        const milestones = companyMilestones({ flow, companyId, now: () => now().getTime(), log, anyHandler: (inputs.lessonsPeople !== undefined && switchCovers(lessonsSwitch.value, companyId)) || inputs.linearIntake !== undefined || inputs.chatThreads !== undefined });
        const lessons = isPublicCompany(companyId) ? undefined : buildCompanyLessons(milestones);
        registerMilestoneHandlers(milestones);
        if (lessons !== undefined) {
          lessons.attach();
          lessonsByCompany.set(companyId, lessons);
          // The Team record rides on the company's lessons (LM7): a merged or closed task of the company adds its people's decisions and review feedback. Its search is for the
          // context sources' `teamSearch`; only this company's eligible stages advertise it.
          teamRecords.set(companyId, attachCoreTeamRecord(lessons, { store: registry.require("storage"), now: () => now().getTime(), log }));
          flow.deps.contextSources = { stageHasSources: async (_task, mode) => isContextSourceStage(mode) && teamRecords.has(companyId) };
        }
        // L4-P1: the company's SystemRuns flag, on the flow itself (the free re-check at task start stands behind it), and the system starter and the upkeep night where the flag covers the company (nothing is built otherwise).
        hostedSystemRunsFor(flow.deps, companyId, systemRunsFlag.value);
        const upkeep = upkeepPartsFor(registry, companyId);
        // L4-U5: a re-check that settles as broken tells the project's admins once (the notice writes its own marker); the same flow's repair card is what the delivery re-reads before every send.
        flow.deps.setupBroken = async (input) => { await upkeep.setupBroken(input); };
        // L4-P2: the AI step of the night (the wiki refresh) over the SAME flow and its own Admission; it starts only where a dollar cap is really enforced and both locks are open. The file map is the night's own.
        const wikiMapForNight: HostedWikiMapWiring = { standing: setupRunStanding, hostFor: (repository) => codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }) };
        const modelConfigured = (): boolean => { try { return modelGateway() !== undefined; } catch { return false; } };
        // A wiki build whose pinned commit is gone from the default branch (a rewrite) is started again ONCE over a new snapshot, with no person asked (the broker has the code host; the dispatcher wires nothing).
        flow.deps.wikiBuildResnapshot = hostedWikiResnapshot({ flow: flow.deps, companyId, now: () => now().getTime(), map: wikiMapForNight, standing: setupRunStanding, modelAccessConfigured: modelConfigured });
        const wikiRefresh = createHostedWikiRefresh({ flow: flow.deps, companyId, now: () => now().getTime(), gate: upkeep.gate, admission: flow.deps.admission, modelAccessConfigured: modelConfigured(), map: wikiMapForNight, cap: upkeepCapFor(companyId), log });
        // The free freshness check's code host: the same company-bound registry the file map reads.
        const wikiHostFor = (repository: { host?: { kind: PluginKind } | undefined }) => codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } });
        const wikiDrift = hostedWikiDriftDeps({ flow: flow.deps, companyId, now: () => now().getTime(), hostFor: wikiHostFor });
        const wikiStatus = { store: flow.deps.store, companyId, now: () => now().getTime() };
        const systemRuns = createHostedSystemRuns({
          flow, companyId, flag: systemRunsFlag.value, now: () => now().getTime(), log,
          enforcesDollars: admissionEnforcesCost(flow.deps.admission), paused: (input) => upkeep.pauses.paused(input), cap: upkeepCapFor(companyId),
          refresh: wikiRefresh, wikiDrift: (project) => runWikiDrift(wikiDrift, project), wikiStatus: (project, status) => recordWikiUpkeepStatus(wikiStatus, project, status),
        });
        // Owner decision 2026-12-13: the free freshness check runs for every project with a wiki, and Rovara builds the full wiki by itself when a project connects or gains a repository (with its reason written when it cannot).
        // Batch WIKI-AUTO-SWITCH (owner 2026-12-13): the automatic build is per project, on the admin's ask: a project whose own switch is OFF (no row on an existing project) is never built or refreshed by itself.
        const wikiAutoDeps: WikiAutoDeps = {
          ...wikiStatus, log,
          enabled: (project) => isPublicCompany(companyId) ? Promise.resolve(false) : readWikiAutoSwitch(wikiStatus, project),
          repositories: async (project) => (await flow.deps.projects.latest(project))?.definition.repositories.map((repository) => repository.name),
          pages: async (project) => (await createWikiStore({ store: flow.deps.store, companyId, now: () => now().getTime() }).readIndex(project)).length,
          start: (project, input) => wikiRefresh(project, new Date(now().getTime()).toISOString().slice(0, 10), { includeUnwritten: true, auto: input }),
        };
        if (!isPublicCompany(companyId)) wikiAutoByCompany.set(companyId, (project) => runWikiAuto(wikiAutoDeps, project, { force: true }));
        const wikiAlways = createWikiAlways({
          companyId, store: flow.deps.store, now: () => now().getTime(), drift: wikiDrift, log,
          auto: wikiAutoDeps,
        });
        const afterMerge = createLocalAfterMerge({ flow: flow.deps, registry, companyId, now: () => now().getTime(), log });
        const provided = inputs.services?.(companyId, flow, registry, buildProvidedServiceWiring(milestones, lessons, upkeep)) ?? {};
        // The work of the always-wired `notify-deliver` pass, in the order it runs (aws/notify-deliver-pass.ts): the "waiting on you" index's reconcile and backfill (core-host/decisions-reconcile.ts) last, with what is left of the pass.
        const withReconcile = withNotifyDeliverWork(provided, {
          milestones, linear: inputs.linearIntake !== undefined, store: registry.require("storage"), audit: registry.require("audit-sink"), flow, companyId, now: () => now().getTime(), log,
          reconcile: decisionsReconcileFor(registry, companyId, flow), wikiAlways,
        });
        return {
          ...withReconcile, ...(lessons === undefined ? {} : { lessons: lessons.service }),
          // L6a: the project setting is off by default; the service is bound to this runtime's company.
          "after-merge": afterMerge,
          // L4-P2: where the ceiling covers the company: the night, and the sweep that settles an unattended run's reservation and stops one that outlived its minutes.
          ...(systemRuns === undefined ? {} : { upkeep: systemRuns.service, "automation-stop": createHostedAutomationStop({ flow: flow.deps, companyId, admission: flow.deps.admission, now: () => now().getTime(), log }) }),
          "person-erase-resume": { pass: async ({ budgetMs }) => await resumeErases(companyId, budgetMs) },
          // Batch C (C5): the projects a create made are started here, a few at a time, as the person who made them (their live membership), through the ordinary Get ready start (core/environment/pending-start.ts).
          "get-ready-starts": createGetReadyStarts({
            companyId, flow: flow.deps, audit: flow.deps.audit, now: () => now().getTime(), log: (entry) => log({ component: "get_ready_starts", companyId, ...entry }),
            wiring: { standing: setupRunStanding, modelAccessConfigured: modelConfigured, displayName: displayNameOf },
            session: { repositories: sessionRepositories({ companyId, projects: flow.deps.projects, registry }), image: workerImageSource({ env, read: inputs.gatewayParameters }) },
            principalOf: async (personId) => (await deployedCallerFromMembership(membershipOf, displayNameOf)({ developerId: personId, sessionId: "get-ready-starts", name: "" }))?.principal,
            signInActive: hostedSignInActive(inputs.documentClient, inputs.signInTableName),
            // Told once, in the one notifier's admin notice (fixed words), that some projects were not started; the project page says which and why. To the person who made them, or, when that person is no longer a member
            // or their sign-in was revoked (they cannot be told), to the company's live owners and admins (Batch C integration).
            tell: notStartedTeller({
              noticeIdOf: (personId) => developerIdOf({ provider: HOSTED_IDENTITY_PROVIDER, personId }),
              admins: companyAdminsOf === undefined ? undefined : companyAdminsOf(companyId, registry.require("identity")),
              tell: async (notice) => await tellAdminNotice({ store: registry.require("storage"), orgId: companyId, now: () => now().getTime(), canNotify: () => true, realtime: () => registry.get("realtime", registry.names("realtime")[0] ?? ""), log: (entry) => log({ event: "core_engine.get_ready_not_started", ...entry }) }, notice),
            }),
          }),
          // The admission's own hold sweep (lane L8) is always this one: a deployment's services never replace the sweep of the holds this admission takes.
          "admission-hold-sweep": coreMoneyWiring(registry, companyId, now).holdSweep,
        };
      },
    }),
  });
  if (lessonsSwitch.problem !== undefined) log({ event: "core_engine.lessons_switch_unreadable", problem: lessonsSwitch.problem });
  if (systemRunsFlag.problem !== undefined) log({ event: "core_engine.system_runs_switch_unreadable", problem: systemRunsFlag.problem });

  // Off: nothing below is built. Invalid active settings leave only the fixed core refusal entry.
  const buildServingCoreSurfaces = () => {
    // The library's install-wide learning gate follows the lessons switch.
    setCoreLessonsGate(env);
    const companyOf = async (caller: DeployedCaller): Promise<CompanyMembership | undefined> => membershipOf(caller.principal.personId);
    // Lane L11: an act on a decision card carries the approvers point's own proof (lane L2a), signed with the key the point verifies with.
    const decisionProofs = approvalDecisionProofs(approvalProofKeyOf(inputs.callbackSigningKey), () => now().getTime());
    const routes = createCoreDevRoutes({
      app, companyOf, log,
      // S1: the task action registry's chat presses (the chat seam, the install's proof key, the company's approval gate: the same one the web's cards and the chat decision use).
      chat: taskActionChatOf(chatApproval, withTicketChannels(inputs.chatThreads, inputs.ticketChannels), approvalProofKeyOf(inputs.callbackSigningKey), async (runtime, companyId) => hostedDecisionService({ deps: runtime.flow.deps, registry: await app.registry(), companyId, now, people: { membershipOf, projectGrantRole } }).gate),
      wiring: async (runtime) => {
        const companyLessons = lessonsByCompany.get(runtime.companyId);
        // Lane L11: the session levels, the decision cards and how we work, from the company's own records (membership and the broker's project grants).
        const registry = await app.registry();
        // Wiki W0 and W4 share ONE file map wiring (and so one kept map): the free map and the build that plans from it.
        const wikiMapWiring: HostedWikiMapWiring = {
          standing: setupRunStanding,
          hostFor: (repository) => codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
        };
        return {
          origin: inputs.origin,
          startEstimates: (project) => hostedPreviewContext({ store: runtime.flow.deps.store, companyId: runtime.companyId, project, now, rateQuote: previewRates, ...(inputs.codeSettings === undefined ? {} : { mutationCheck: async (name: string) => mutationCheckOf(await inputs.codeSettings!.read(runtime.companyId, name)) }), workflowVersion: inputs.understandFirst === false ? "1.0.0" : "1.1.0", settings: admissionSettings, projectTaskCap, defaultRoute: async () => { const gateway = modelGateway(); return gateway === undefined ? undefined : companyEngineModelRoute({ store: runtime.flow.deps.store, companyId: runtime.companyId, offered: engineOffered, install: gateway.flowOptions.modelAccess }).route(); } }),
          sessionCapSeconds: hostedSessionCapSeconds(),
          scriptTokens: {}, ...(attention === undefined ? {} : { unsubscribeKey: attention.unsubscribeKey }),
          ...(modelChoices.choiceFor(runtime.companyId) === undefined ? {} : { modelChoice: modelChoices.choiceFor(runtime.companyId)! }),
          taskActions: {
            roundCap: async (task) => hostedRoundCap(registry, runtime.companyId, now, admissionSettings, projectTaskCap, task, runtime.flow.deps.taskSpendUsd),
            roundLimit: async (task) => hostedTaskLimit(registry, runtime.companyId, admissionSettings, projectTaskCap, task),
          },
          // Cloud #188 item 3: a core task's People, readers, events and plan comments, with the old task routes' own rules.
          ...(inputs.taskRules === undefined ? {} : { taskRules: createCoreTaskRuleRoutes(inputs.taskRules, runtime.flow.deps.artifacts) }),
          canReadProject: (personId, project, companyId) => projectGrant(personId, project, companyId),
          // Owner decision 2026-12-11: the company's live owners and admins, for the words and the "Remind the admins" move of a plan that waits on one (names and notice ids, read now; absent with no sign-in table).
          ...(companyAdminsOf === undefined ? {} : { companyAdmins: companyAdminsOf(runtime.companyId, registry.require("identity")) }),
          // DEC 254zzz94: the Merge button, over the root's own grant reader, the project's pinned repositories on the registry's code host, and the project's merge method (Code's default: squash).
          merge: {
            projectGrantRole: (personId, project, companyId) => projectGrantRole(personId, project, companyId),
            merge: (audit) => withFeedbackMergeReads(hostedMergeDependencies({ runtime, registry, audit, settings: inputs.codeSettings, defaults: DEFAULT_CODE_SETTINGS, now: () => now().getTime(), policyHook: hookSettings !== undefined || hookProblem, soloOwner: soloOwnerOf(runtime.companyId), taskPeople }), runtime.flow.deps, registry),
            // G1205-242: who could approve a merge that waits for another approver (names of the company's owners, admins and the project's administrators); absent with no sign-in table.
            ...(inputs.signInTableName === undefined || inputs.signInTableName === "" ? {} : { approvers: hostedMergeApprovers({
              company: runtime.companyId, store: new CompanySignInStore({ documentClient: inputs.documentClient, tableName: inputs.signInTableName, now: () => now().getTime() }), membershipOf, displayNameOf,
              projectAdmins: async (project: string) => (await listProjectMembers({ documentClient: inputs.documentClient, tableName: inputs.stateTableName, limitDefaults: { member: 1, organization: 1 }, now: () => now().getTime() }, project, runtime.companyId)).filter((member) => member.role === "administrator").map((member) => member.developerId),
            }) }),
            afterMerge: (taskId) => wakeMergeTrackingForPerson(runtime.flow.deps.store, taskId, now().getTime()),
            touch: (taskId) => touchHumanActivity(runtime.flow.deps.store, taskId, now().getTime(), "page"),
          },
          // DEC 254z-amend3: the project's test environment state, with the install's switches (and the host's "not available here" marker, broker-environment-init.ts) and the owner starter list as the catalog.
          testEnvironment: { env, serviceCatalog: hostedServiceCatalog(env), catalogName: "owner-starter-list" },
          // L4-B3b (DEC 254zm item 4): approving that environment, with the risk-based approver rule read live (company role and project grant) and the approvers point's own proof.
          testEnvironmentApproval: createHostedTestEnvironmentApproval({
            companyId: runtime.companyId,
            deps: { store: registry.require("storage"), now: () => now().getTime(), env, audit: registry.require("audit-sink"), serviceCatalog: hostedServiceCatalog(env), fixtureStore: hostedFixturesFor(registry, env, now).factory },
            store: registry.require("storage"), approvers: registry.require("approvers"), audit: runtime.flow.deps.audit, identity: registry.require("identity"),
            people: { membershipOf, projectGrantRole }, proofKey: approvalProofKeyOf(inputs.callbackSigningKey), now,
          }),
          // L4-MF1: the project's saved environment image panel, read only. Hosted has no image registry wired, so it stays off (404) until the install switch is on.
          savedEnv: { enabled: savedEnvEnabled(env), deps: () => hostedSavedEnvDeps({ registry, flow: runtime.flow.deps, companyId: runtime.companyId, env, now: () => now().getTime(), image: workerImageSource({ env, read: inputs.gatewayParameters }) }) },
          // The Get ready run's own wiring: the live standing and the person's display name (the model use is the gateway's).
          setupRun: {
            standing: setupRunStanding,
            modelAccessConfigured: () => { try { return modelGateway() !== undefined; } catch { return false; } },
            displayName: displayNameOf,
            // NETWORK-B: Allow or refuse an address a Get ready run asked for (a company owner or admin, or the project's administrator), through the ONE approval gate over the company's approvers point.
            hostApproval: createHostedHostApproval({
              flow: runtime.flow.deps, store: runtime.flow.deps.store, approvers: registry.require("approvers"), audit: runtime.flow.deps.audit, identity: registry.require("identity"),
              people: { membershipOf, projectGrantRole }, proofKey: approvalProofKeyOf(inputs.callbackSigningKey), now,
            }),
          },
          // Wiki W0: the free file map reads the company's own code host (company-bound, listings only) and uses the setup run's live standing; no model key is involved.
          wikiMap: wikiMapWiring,
          // Lead 4 W4: the wiki build controls. The same live standing, the same code host and the SAME file map wiring (one kept map), the install's model gateway for the run, and the task
          // flow's wiki build starter (W3b).
          wikiBuild: {
            standing: setupRunStanding,
            starter: createWikiBuildStarter,
            modelAccessConfigured: () => { try { return modelGateway() !== undefined; } catch { return false; } },
            map: wikiMapWiring,
            displayName: displayNameOf,
            autoStart: async (company, project) => await wikiAutoByCompany.get(company)?.(project),
            driftHostFor: (repository) => codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
          },
          // Lead 4 N1 + L4-P1: the nightly upkeep switch. The same live standing as the wiki controls. `available` follows the company's SystemRuns flag (default off): the system starter and the hourly `upkeep-night` job exist exactly there, so with the flag off the page hides the switch and a change is refused. (The per-project schedule is not used: one hourly job starts every due project.)
          upkeep: { standing: setupRunStanding, available: upkeepAvailableFor(systemRunsFlag.value),
            // L4-SR1: the project's monthly cap as the gateway says now (the page's "of $Y"); null where the gateway does not answer.
            cap: async (company, project) => { const read = await readUpkeepCap(upkeepCapFor(company), project, now().getTime(), company); return read.state === "enforced" ? read.limitUsd : null; } },
          // L4-U5b: the project notices in the person's own inbox are checked against the same live reads the notice delivery uses (does the person still administer the project, is the setup still broken).
          projectNotices: {
            administers: upkeepPartsFor(registry, runtime.companyId).administers,
            setupRead: (orgId, project) => (orgId === runtime.companyId ? readSetupBrokenNotice({ flow: runtime.flow.deps }, project) : Promise.resolve(undefined)),
            },
          // L4-EVCI2: the setup card's eval check from the customer's CI. The same live standing; the workflow files are read through the company's own code host (company-bound, listings and one file at a time).
          evalCheck: {
            standing: setupRunStanding,
            readerFor: async (companyId, repository) => companyId !== runtime.companyId ? undefined : ciDefinitionReaderOf(codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }), repository, { orgId: companyId }),
            // SETUP-AGENT-REMOVAL Q1: approving an eval's spend from the CI eval check. The approvers point's proof for the act, the live members, the cap only from the install's bound `eval-reservation` adapter (none: no eval is
            // approved), and the broker's own reads of the question files from the company's own code host.
            eval: {
              approval: createHostedEvalApproval({
                flow: runtime.flow.deps, store: runtime.flow.deps.store, approvers: registry.require("approvers"), audit: runtime.flow.deps.audit, identity: registry.require("identity"),
                people: { membershipOf, projectGrantRole }, proofKey: approvalProofKeyOf(inputs.callbackSigningKey), now,
              }),
              ...(boundEvalMonthlyCap(registry) === undefined ? {} : { monthlyCap: boundEvalMonthlyCap(registry)! }),
              readFile: (repository, path, commit, readOptions) => codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } })
                .fileAtRevision({ url: repository.url }, path, commit, { orgId: runtime.companyId }, { timeoutMs: readOptions.timeoutMs, maxBytes: readOptions.maxBytes }),
            },
          },
          // Audit gap 11b: the project's ticket-sharing settings. The same live standing; the trackers a hosted company's tickets are written back to (Linear, over its own connection: hosted-intake.ts).
          ticketUpdates: { standing: setupRunStanding, trackers: HOSTED_TICKET_TRACKERS },
          // R1 + L1 6.2b: the waiting tickets at the one /v1/app address; the intake itself is built below (read when a request comes).
          intake: { standing: setupRunStanding, intake: () => intake },
          // PRIVATE-PACKAGES P1b: the company's package tokens (write only: the status line is read, no route answers a value). Through the company-tagged session of the CompanySecrets role; an install
          // without that role has no wiring and the path says "not on the core yet". The exchange's company store is wired in the task flow's options (REGISTRY-WIRE), not here.
          ...(companySecrets === undefined ? {} : { packageRegistries: { env: companySecrets.env, secrets: companySecrets.secrets } }),
          // SECRETS: a project's secrets, write only (status is read; no route answers a value), through the same company-tagged session.
          ...(companySecrets === undefined ? {} : { projectSecrets: { env: companySecrets.env, secrets: companySecrets.secrets, standing: setupRunStanding } }),
          // COMPANY-MOVE part A: the model gateway's records of the company (limits, AI choice, lessons switch); without the gateway origin or the task-key signer those routes say they are not reachable.
          ...(companyRecordsGateway === undefined ? {} : { companyRecordsGateway }),
          // Lead 4 W2: the project wiki's reads. Any live role on the project reads (the setup run's standing); the project must be in the company's catalog.
          wiki: {
            standing: setupRunStanding,
            projectRepositories: async (companyId, project) => (companyId !== runtime.companyId ? undefined : (await runtime.flow.deps.projects.latest(project))?.definition.repositories.map((repository) => repository.name)),
            displayName: displayNameOf,
            // Batch WIKI-CODE: the operator's ceiling for Rovara's automatic runs, one of the locks the wiki's freshness line reports on.
            automaticRunsAllowed: upkeepAvailableFor(systemRunsFlag.value),
            // Lead 4 L4-LP3W: "Team lessons for this area" reads this company's own lessons library, and no other company's.
            lessonsOf: (companyId) => (companyId === runtime.companyId ? lessonsByCompany.get(companyId)?.runtime.load : undefined),
            // L4-WKS: the company's "Knowledge stays in Rovara" for the MCP wiki tools (any caller but the web app). The company's own switch is read from its own store even where lessons are not on for it (no lessons runtime);
            // the Regulated preset needs the lessons settings, so it applies where they exist.
            toolGate: async (companyId: OrgId, project: string) => {
              if (companyId !== runtime.companyId) throw new Error("wiki gate: another company");
              return await wikiToolsGate(companyLessons === undefined ? { localTools: new DocumentLocalToolsSettings(registry.require("storage")) } : { localTools: companyLessons.runtime.localTools, settings: companyLessons.runtime.settings }, { workspaceId: runtime.companyId, project });
            },
          },
          // Lead 4 C1: the wiki's corrections. The role is read live from membership; "Suggest as a lesson" exists only where lessons are on for the company (it writes one PENDING lesson, never approves).
          wikiCorrections: {
            projectRole: wikiProjectRole,
            projectRepositories: async (companyId, project) => (companyId !== runtime.companyId ? undefined : (await runtime.flow.deps.projects.latest(project))?.definition.repositories.map((repository) => repository.name)),
            displayName: displayNameOf,
            // The company's lessons are built with its runtime (lessonsByCompany); absent where the lessons switch does not cover the company.
            ...(companyLessons === undefined ? {} : { suggestLesson: async (note: WikiNoteLessonInput): Promise<WikiNoteLessonResult> => (note.companyId !== runtime.companyId ? { state: "refused" as const } : await proposeLessonFromNote({ store: companyLessons.runtime.store, settings: companyLessons.runtime.settings, audit: companyLessons.runtime.audit, now: () => now().getTime() }, note)) }),
          },
          // Lead 4 A1/A2: the cost and time report. A task is filed or moved by its starter or a project maintainer: the standing is the setup run's own live read.
          report: { standing: setupRunStanding, ...(companyRecordsGateway === undefined ? {} : { spend: (company: string, month: string) => companyRecordsGateway.spend(company, month) }) },
          // Lead 4 J3 + L4-HC: the web start box's path suggestion. Any live role on the project asks (the setup run's standing). The classifier is ONE small call through the same answers gateway path as the
          // answers (same purpose, same company binding, the company's own key): `answersModel()` is undefined without the gateway (or an answering model that is not a Claude engine name: ROVARA_CORE_ANSWERS_MODEL, else the agent model; or no task-token key), and then every suggestion says
          // the classifier is unavailable (small talk is still answered, free). The hourly counter is stored per company, project and person.
          startSuggest: {
            standing: setupRunStanding,
            route: hostedStartRoute(answersModel),
          },
          // Lead 4 J1: the smart Just answer. Any live role on the project asks (the setup run's standing); the code is the project's own repositories on the company's code host. The model is the gateway's
          // "answers" purpose (Cloud lane L4-E; L4-AG): the company's own key, its own monthly limit, a fresh answers token per call. No gateway configured (or an answering model that is not a Claude engine name, or no task-token key):
          // every answer is the fixed "answers are not set up here yet" outcome.
          // SESSION-1: the Get ready session's routes share the answers' code repositories (pins and the scan) and the setup run's standing.
          environmentSession: { repositories: sessionRepositories({ companyId: runtime.companyId, projects: runtime.flow.deps.projects, registry }), image: workerImageSource({ env, read: inputs.gatewayParameters }) },
          answers: {
            model: answersModel(),
            // Lead 4 L4-AK2g: this company's own lessons host answers its briefing (never another company's); absent where the lessons switch does not cover it.
            briefing: answersBriefingOf(runtime.companyId, (id) => lessonsByCompany.get(id)?.host),
            standing: setupRunStanding,
            repositories: async (companyId, project) => {
              if (companyId !== runtime.companyId) return undefined;
              const latest = await runtime.flow.deps.projects.latest(project);
              // A repository whose code host cannot be resolved throws here: the answer is then unavailable, never answered over a shorter list (that list also decides what left the project).
              return latest === undefined ? undefined : {
                names: latest.definition.repositories.map((repository) => repository.name),
                handles: codeRepositoriesOf(latest.definition).map((repository) => ({
                  name: repository.name, defaultBranch: repository.defaultBranch, repository: { url: repository.url }, scope: { orgId: runtime.companyId },
                  host: codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
                })),
              };
            },
          },
          auditFor: (caller, sink) => auditSinkForDeployedCaller(sink, { client: caller.client }),
          // Ask about this task: the engine over the company's own records and its own model (the answers gateway; the company pays), run inside the request. With no model set up the task view says `canAsk: false`.
          ask: createHostedAsk({ companyId: runtime.companyId, store: runtime.flow.deps.store, audit: runtime.flow.deps.audit, artifacts: runtime.flow.deps.artifacts, members: deployedSessionMembers(runtime.companyId, { membershipOf, projectGrantRole }), models: answersModel, signingKey: inputs.callbackSigningKey, log, now }),
          ...deployedDevWiringParts({
            runtime, registry, people: { membershipOf, projectGrantRole }, decisionProofs, codeSettings: inputs.codeSettings, log, env, fixtures: hostedFixturesFor(registry, env, now).fixtureStore,
            // How we work's Check step: the free scan of each of the project's repositories through the scan memo (a repository that cannot be scanned is left out, never guessed).
            scans: async (project) => {
              const repositories = sessionRepositories({ companyId: runtime.companyId, projects: runtime.flow.deps.projects, registry });
              const found = await repositories(runtime.companyId, project);
              if (found === undefined) return undefined;
              const scan = sessionScan({ companyId: runtime.companyId, store: runtime.flow.deps.store, now: () => now().getTime(), repositories, log });
              return (await Promise.all(found.names.map((repo) => scan(project, repo)))).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
            },
          }),
        };
      },
    });
    const deployedCallerOf = deployedCallerFromMembership(membershipOf, displayNameOf);
    ownerStanding.read = async (caller, taskId) => {
      const deployed = await deployedCallerOf({ developerId: caller.developerId, sessionId: "", name: caller.name });
      if (deployed === undefined) return undefined;
      const served = await routes.taskStanding?.(deployed, taskId);
      if (served === undefined) return undefined;
      // BETA FIX 1: the plan card of a plan that waits, so a chat message knows whether Approve is a button (never read for any other state).
      const card = await routes.planCardFor?.(deployed, taskId, served).catch(() => undefined);
      return card === undefined ? served : { ...served, card };
    };
    const chatThreads = inputs.chatThreads;
    const coreTasks = coreTaskEntryFrom(routes, deployedCallerOf, chatThreads === undefined ? undefined : (deployed, input) => recordChatThread({ chatThreads, runtimeFor: (companyId) => app.runtimeFor(companyId), now: () => now().getTime() }, deployed, input),
      // L4-U5d: a later message in that thread is input for the task (one line here; the rule and the routing are core-host/chat-thread-input.ts).
      chatThreads === undefined ? undefined : (deployed, input) => addChatThreadInput({ chatThreads, runtimeFor: (companyId) => app.runtimeFor(companyId), now: () => now().getTime(), origin: originOf }, deployed, input),
      // A direct message to Rovara: a reply in a task card's thread, or the person's only running task (core-host/chat-direct-message.ts; the same rule and delivery path as a thread reply).
      chatThreads === undefined ? undefined : (deployed, input) => addChatDirectMessage({ chatThreads, runtimeFor: (companyId) => app.runtimeFor(companyId), now: () => now().getTime() }, deployed, input));
    // Lane L12: the same routes and caller mapping on /v1/app/*, with the person erase (below) next to them.
    const coreApp = coreAppEntryFrom({
      routes, personErase: { route: async (request, caller) => await personErase(request, caller) }, deployedCallerOf, log, ...notInACompanyCheck(inputs.documentClient, inputs.signInTableName),
    });
    // Lane LM8: the lessons API, where the lessons switch is on and the deployment gives its people. The company and role come from membership; a company's lessons are its own
    // runtime's (built once); the person's project role is the broker's own project grant (administrator: maintainer, developer: contributor).
    const lessonsPeopleOf = inputs.lessonsPeople;
    const lessonsPeople = lessonsPeopleOf === undefined ? undefined : (companyId: OrgId) => lessonsPeopleOf(companyId, { store: async () => (await app.registry()).require("storage") });
    let lessons: LessonsApi | undefined;
    let knowledge: KnowledgeApi | undefined;
    let adminNotice: BrokerCoreRoot["adminNotice"];
    let adminsOfPeople: BrokerCoreRoot["adminsOf"];
    if (lessonsSwitch.value.mode !== "off" && lessonsPeople !== undefined) {
      lessons = createLessonsApi({
        lessonsSwitch: lessonsSwitch.value,
        digestPilot: lessonsDigestPilot,
        companyOf: async (caller) => await membershipOf(caller.personId),
        lessonsOf: async (companyId) => {
          try { await app.runtimeFor(companyId); } catch { return undefined; }
          return lessonsByCompany.get(companyId);
        },
        people: {
          onProjectRoster: (companyId, project, personId) => lessonsPeople(companyId).onProjectRoster(companyId, project, personId),
          displayName: (companyId, personId) => lessonsPeople(companyId).displayName(companyId, personId),
          isErased: (companyId, personId) => lessonsPeople(companyId).isErased(companyId, personId),
        },
        projectRole: async (companyId, project, personId) => ((await membershipOf(personId))?.companyId !== companyId ? undefined : projectRoleOf(await projectGrantRole(personId, project, companyId))),
        wikiTaskUse: async (companyId, project, taskId) => {
          try {
            const registry = await app.registry();
            return await readWikiTaskUse({ store: registry.require("storage"), companyId, now: () => now().getTime() }, { project, taskId });
          } catch { return undefined; }
        },
        now: () => now().getTime(),
        log,
      });
      // L4-AK1H: the same company, people and lessons, for the reads a tool outside Rovara makes. A script token is checked against its own company's token store and identity (never the caller's word), and only for a company the
      // lessons switch covers; its creator is read live (a removed member, or one whose role changed, is nobody).
      const switchValue = lessonsSwitch.value;
      // Who is told about an unusual amount of reading: the company's owners and admins now (`adminNoticeIdsOf`; a list that cannot be completed tells nobody, the audit record still says it).
      const adminsOf = async (companyId: OrgId): Promise<string[]> => await adminNoticeIdsOf(lessonsPeople(companyId), (await app.registry()).require("identity"), companyId);
      // Delivery's own check, read now: a queued admin notice is told only to a person who is one of the company's admins at that moment (fail closed on any fault).
      adminNotice = async (orgId, developerId) => (await adminsOf(orgId)).includes(developerId);
      adminsOfPeople = adminsOf;
      knowledge = createKnowledgeApi({
        lessonsSwitch: switchValue,
        companyOf: async (caller) => await membershipOf(caller.personId),
        lessonsOf: async (companyId) => {
          try { await app.runtimeFor(companyId); } catch { return undefined; }
          return lessonsByCompany.get(companyId);
        },
        people: {
          onProjectRoster: (companyId, project, personId) => lessonsPeople(companyId).onProjectRoster(companyId, project, personId),
          approvers: (companyId, project) => lessonsPeople(companyId).approvers(companyId, project),
          projectMembers: async (companyId, project) => (await lessonsPeople(companyId).projectMembers?.(companyId, project)) ?? { complete: true, ids: [] },
        },
        authenticateToken: scriptTokenAuthenticator({
          lessonsSwitch: switchValue, now: () => now().getTime(),
          // The token is checked against the SHARED registry's store (every key is company-scoped) BEFORE any company runtime is built: a made-up company id in an unverified header builds nothing.
          companyOf: async (tokenCompany) => { const registry = await app.registry(); return { store: registry.require("storage"), audit: registry.require("audit-sink"), identity: registry.require("identity"),
            // The creator's project, read live at every use of the token (this company's grant, or an owner's or admin's role): a project they lost stops working for the token.
            projectGrant: (personId, project, role) => creatorMayUseProject(role, () => projectGrant(personId, project, tokenCompany)) }; },
        }),
        // Who is told about an unusual amount of reading: the company's owners now (the people port's ownerIds; company admins who are not owners are not told until the port lists them), by the id notices are addressed by. A list that cannot be completed tells nobody (the audit record still says it).
        adminsOf,
        now: () => now().getTime(),
        log,
      });
    }
    // Where the lessons are off the sign-in table still names the company's owners and admins: the reminder a plan above the spending limit sends them is checked against the SAME live list the button offered it from.
    adminNotice ??= hostedAdminNotice({ documentClient: inputs.documentClient, signInTableName: inputs.signInTableName, registry: async () => await app.registry(), displayNameOf, now: () => now().getTime() });
    return { coreTasks, coreApp, lessons, knowledge, adminNotice, adminsOf: adminsOfPeople };
  };
  const surfaces = settingsBlocked
    ? { coreTasks: buildBlockedCoreTasksEntry(membershipOf), coreApp: undefined, lessons: undefined, knowledge: undefined, adminNotice: undefined, adminsOf: undefined }
    : buildServingCoreSurfaces();
  let coreTasks: CoreTaskEntry | undefined = surfaces.coreTasks;
  const { coreApp, lessons, knowledge, adminNotice, adminsOf } = surfaces;

  // L2-4: the tracker intake, from each company's own runtime (only a company whose new tasks start on the core).
  const linearIntake = inputs.linearIntake;
  const intake = settingsBlocked || linearIntake === undefined ? undefined : createHostedIntake({
    connections: linearIntake.connections, fenceKey: intakeFenceKeyOf(inputs.callbackSigningKey), now: () => now().getTime(), log,
    // CONNECTORS J5: a command in a ticket comment is a press of the same action door the web and Slack use (asked late: the entry is built after this).
    door: () => coreTasks, ...ticketAccountResolversOf(inputs),
    companyFor: async (companyId) => {
      const runtime = await app.runtimeFor(companyId);
      const registry = await app.registry();
      return {
        store: registry.require("storage"), access: runtime.flow.deps.access, flow: runtime.flow, identity: registry.require("identity"), audit: registry.require("audit-sink"), membershipOf,
        // A task started from a ticket is told to the one notifier, which writes the ticket's first comment.
        told: notifyOf(companyId),
      };
    },
  });

  const table = { documentClient: inputs.documentClient, tableName: inputs.stateTableName };
  let capabilities: CallbackCapabilities | undefined;
  /** The workspace of a GET /v1/internal/model-access whose capability verifies (signature, expiry, the `model-access` action); undefined for anything else. */
  const modelAccessWorkspaceOf = (request: BrokerRequest): string | undefined => {
    if (request.method !== "GET" || (request.path.split("?")[0] ?? "") !== MODEL_ACCESS_PATH) return undefined;
    const token = request.headers["x-agentx-callback-capability"];
    if (typeof token !== "string" || token === "" || token.length > 4096) return undefined;
    try {
      capabilities ??= new CallbackCapabilities(Buffer.from(inputs.callbackSigningKey));
      const workspaceId = capabilities.verify(token, "model-access").workspaceId;
      return typeof workspaceId === "string" && WORKSPACE_ID.test(workspaceId) ? workspaceId : undefined;
    } catch { return undefined; }
  };
  const designReviewPacketWorkspaceOf = (request: BrokerRequest): string | undefined => {
    if (request.method !== "GET" || request.path.split("?")[0] !== DESIGN_REVIEW_PACKET_PATH) return undefined;
    const token = request.headers["x-agentx-callback-capability"];
    if (typeof token !== "string" || token.length === 0 || token.length > 4096) return undefined;
    try {
      capabilities ??= new CallbackCapabilities(Buffer.from(inputs.callbackSigningKey));
      const claims = capabilities.verify(token, "design-review-packet");
      if (!WORKSPACE_ID.test(claims.workspaceId) || !WORKSPACE_ID.test(claims.operationId) || !Number.isSafeInteger(claims.fence) || claims.fence < 1
        || !Number.isFinite(claims.expiresAt) || claims.expiresAt <= Math.floor(Date.now() / 1000)) return undefined;
      return claims.workspaceId;
    } catch { return undefined; }
  };
  const companyOfWorkspace = workspaceCompanyReader(inputs.documentClient, inputs.stateTableName);
  // S2: the install administrator's cancel of a core task's workspace, in the workspace's own company's runtime (its discovery pointer and scoped record name the company; a company the
  // core does not serve, or a workspace with no company, answers like a missing workspace).
  const wrapCoreTasksForServing = (entry: CoreTaskEntry): CoreTaskEntry => {
    const stopWorkspaceForAdmin: NonNullable<CoreTaskEntry["stopWorkspaceForAdmin"]> = async (workspaceId, administrator, authorize) => {
      const companyId = await companyOfWorkspace(workspaceId);
      if (companyId === undefined) throw agentXError("NOT_FOUND", WORKSPACE_NOT_FOUND);
      const flow: TaskFlowDeps = (await app.runtimeFor(companyId)).flow.deps;
      // Q2: the administrator's company is their live membership in the sign-in table (the reader every core caller is judged by); the core binds the grant to the task's company with it.
      return await stopWorkspaceAsAdministrator(flow, workspaceId, { id: administrator.id, companyOf: async () => (await membershipOf(administrator.id))?.companyId }, (project) => authorize(project, companyId));
    };
    const coreTasks = {
      route: accessRetryRoute(entry, { caller: deployedCallerFromMembership(membershipOf, displayNameOf), flowFor: async (companyId) => (await app.runtimeFor(companyId)).flow.deps }),
      // L4-U5d: the chat thread's own methods are the entry's (this wrapper once dropped them, so a hosted start never remembered its thread and a later message had nowhere to go).
      ...(entry.recordThread === undefined ? {} : { recordThread: (caller: CoreEntryCaller, input: Parameters<NonNullable<CoreTaskEntry["recordThread"]>>[1]) => entry.recordThread!(caller, input) }),
      ...(entry.threadInput === undefined ? {} : { threadInput: (caller: CoreEntryCaller, input: Parameters<NonNullable<CoreTaskEntry["threadInput"]>>[1]) => entry.threadInput!(caller, input) }),
      ...(entry.directMessage === undefined ? {} : { directMessage: (caller: CoreEntryCaller, input: Parameters<NonNullable<CoreTaskEntry["directMessage"]>>[1]) => entry.directMessage!(caller, input) }),
      // Cloud #188 item 5: the task list's money read for a core task (the caller's own, in their live company).
      ...(entry.taskMoney === undefined ? {} : { taskMoney: entry.taskMoney.bind(entry) }),
      // The same list's Understand round: whether the core's task read would show the caller the task.
      ...(entry.taskReadable === undefined ? {} : { taskReadable: entry.taskReadable.bind(entry) }),
      // M1 STATUS: where the task stands for the caller, on the same list's rows.
      ...(entry.taskStanding === undefined ? {} : { taskStanding: entry.taskStanding.bind(entry) }),
      // A queued task's block on the same list's rows (its place, the cause and the tasks that hold the person's places).
      ...(entry.taskQueue === undefined ? {} : { taskQueue: entry.taskQueue.bind(entry) }),
      // S1: the task action registry's two methods (a method left out here is dropped silently: tests/unit/task-actions-surfaces.test.ts fails when the three places disagree).
      ...taskActionMethodsOf(entry),
      stopWorkspaceForAdmin,
    };
    return coreTasks;
  };
  if (coreTasks !== undefined && !settingsBlocked) coreTasks = wrapCoreTasksForServing(coreTasks);
  const callbackHandlers = new Map<string, Promise<(request: BrokerRequest) => Promise<BrokerResponse>>>();
  const callbackHandlerFor = (companyId: OrgId): Promise<(request: BrokerRequest) => Promise<BrokerResponse>> => {
    let found = callbackHandlers.get(companyId);
    if (found === undefined) {
      found = (async () => {
        const runtime = await app.runtimeFor(companyId);
        const registry = await app.registry();
        const lessons = lessonsByCompany.get(companyId);
        const money = coreMoneyWiring(registry, companyId, now, admissionSettings, projectTaskCap, nextCallReaderFromEnvironment(env, taskTokens, registry.require("storage"), now, engineOffered, noSigner), runCharges === undefined ? undefined : gatewayRunActualsFrom(runCharges));
        const wikiOnEvents = createWikiOnEvents({ store: registry.require("storage"), companyId, now: () => now().getTime() });
        // L2b: a worker's model-access request gets a task token for the gateway (its own operation, company, task and model only).
        const wiring = modelGateway();
        const gateway = wiring?.callbackGateway(createTaskTokenDescriber(runtime.flow.deps, createHostedReviewers({ flow: runtime.flow.deps, registry, companyId, offered: engineOffered, taskRoomUsd: (task) => reviewerRoomUsd({ store: registry.require("storage"), metering: registry.require("metering"), companyId, settings: admissionSettings, now, projectTaskCap }, task) }).grants, { taskLimitSupported: gatewayTaskLimit }));
        const saved = hostedSavedEnvDeps({ registry, flow: runtime.flow.deps, companyId, env, now: () => now().getTime(), image: workerImageSource({ env, read: inputs.gatewayParameters }) });
        const grants = new RepositoryGrantService(inputs.repositoryGrantKey, inputs.repositoryCredential);
        return createCallbackService({
          ...(saved === undefined || !saved.session.config.enabled ? {} : { savedEnv: { deps: saved, inspectGrant: (grant: string) => grants.inspect(grant), registryAuthSchema: HostedSavedEnvRegistryAuthSchema } }),
          // NO-KEY-RUN-SETTLE: every key minted for a run is recorded on its task first, so a run that never got one is settled at $0 (unreported-run-settle.ts).
          ...(gateway === undefined ? {} : { modelGateway: { ...gateway, recordKeyIssued: modelKeyIssueRecorder(registry.require("storage"), now), runPrice: async (model: string) => {
            const tokens = taskTokens?.();
            // MONEY-READ: the typed read, so a refused key logs WHY (`hosted_run_price_unavailable` with the reason, the status and the gateway's own code).
            return tokens === undefined ? runPriceMiss("refused", { reason: "no_signer" }) : runPriceRead({ gatewayUrl: gateway.gatewayUrl, ...tokens, now: () => now().getTime() })(companyId, model);
          }, ...(quoteReader === undefined ? {} : { rateQuote: quoteReader }) } }),
          authorizeDesignReviewPacket: async (claims) => withinTaskTokenDeadline(async (deadline) => {
            const { task, operation, workspace } = await readTaskTokenRecords(runtime.flow.deps, claims, deadline);
            if ((workspace.orgId !== undefined && workspace.orgId !== companyId) || typeof task.developerId !== "string" || task.developerId === ""
              || !["ACCEPTED", "DISPATCHING", "RUNNING"].includes(operation.status)) throw agentXError("CALLBACK_FORBIDDEN", "this operation cannot read that packet");
            storedBindingOf(operation);
            if (!(await runtime.flow.deps.access.checkStep(task)).allowed) throw agentXError("CALLBACK_FORBIDDEN", "this operation cannot read that packet");
            deadline.check();
          }),
          flow: runtime.flow.deps,
          ...(runtime.flow.deps.applicationE2E === undefined ? {} : { e2e: { records: runtime.flow.deps.applicationE2E.rounds.records } }),
          blobs: registry.require("object-storage"),
          // The grants the dispatcher issued for this company's workers (the same key derivation), exchanged here for a credential.
          grants: new RepositoryGrantService(inputs.repositoryGrantKey, inputs.repositoryCredential),
          // A step's events go to the lessons (when the company has them) and to the wiki's report filing (lead 4 A1: "Wiki pages this task read"); each is information only and never throws.
          onEvents: async (operation, events) => { await Promise.all([lessons?.host.onEvents(operation, events), wikiOnEvents(operation, events)]); },
          bookUsage: money.bookUsage,
          trueUpRun: money.trueUpRun,
          // DEC 253c/253j(1): the trusted eval plan, approval and baseline cache for this company's CHECKS runs, with the approver's live role from the hosted members reader.
          // L4-EVS2: and the environment the sealed eval runs in, for this company's project only: its saved image (a cloud registry's login only; none without an image registry that can serve a pull), else its approved
          // install steps, else none.
          evalPlan: coreEvalPlanSources(registry, companyId, { membershipOf, projectGrantRole }, log, createEvalEnvironmentSource({
            store: registry.require("storage"), companyId, now: () => now().getTime(), env, repositoryPaths: repositoryPathsOf(runtime.flow.deps.projects),
            savedEnv: () => evalSavedEnvDepsOf({ store: registry.require("storage"), registry: () => registry.require("image-registry"), envName: env["AGENTX_ENV"] ?? "", now: () => now().getTime(), env, hosted: true }),
            log: (event) => { log({ event: `core_engine.${event}` }); },
          }), env),
          // Test services: the worker's `fixture-set` callback gets a fresh signed address of an APPROVED set its own dispatched plan names (core/test-env/fixture-callback.ts).
          fixtures: { fixtures: hostedFixturesFor(registry, env, now).fixtureStore },
          // PC2: the shared package cache (signed addresses for one object of the run's own company and project), where the install has its bucket.
          ...((cache) => (cache === undefined ? {} : { packageCache: cache }))(inputs.packageCache?.()),
          // L4-EVH: the opt-in eval health run's own preparation asks for its plan and posts its one result here (only where a run can really happen).
          ...(evalHealthRunsAvailable({ registry, modelGatewayConfigured: wiring !== undefined }) ? { evalHealth: evalHealthRunDeps({ registry, environment: env, companyId, now: () => now().getTime(), members: deployedSessionMembers(companyId, { membershipOf, projectGrantRole }), modelGatewayConfigured: true }) } : {}),
          // Guided onboarding L2-3: a hosted setup run's callback (its journal, website asks, polls and eval report). No person types a command into a hosted run (the command route is
          // the laptop page's only), so nothing is ever handed over.
          // L4-E7: and the stand-in writer's sample data goes to this install's object storage (the broker's own bucket access; keys are `private/<company>/standins/<project>/<digest>`).
          setupAgent: { standInObjects: fixtureObjectPortOf(registry.require("object-storage")), scan: sessionScan({ companyId, store: registry.require("storage"), now: () => now().getTime(), repositories: sessionRepositories({ companyId, projects: runtime.flow.deps.projects, registry }), log }),
            // SAVE: a repository the run proved clean is saved as its next revision at once; anything else waits for a person's Save.
            autoSave: sessionAutoSave({ companyId, store: registry.require("storage"), now: () => now().getTime(), audit: registry.require("audit-sink"), projects: runtime.flow.deps.projects, log }),
            // ONE-PLAN 1210 M6b: what the run proved goes into the project's profile (with the run as evidence; secret names only).
            profile: sessionProfile({ companyId, store: registry.require("storage"), now: () => now().getTime(), repositories: sessionRepositories({ companyId, projects: runtime.flow.deps.projects, registry }), fixtureDrafting: hostedFixtureDrafting({ registry, companyId, env, now, log, answersModel: answersModel() }) }),
            // ONE-PLAN 1210 M6a: the run's tests become the project's test baseline (the trusted writer; see core/test-env/setup-baseline.ts). Given to this callback and nothing else.
            baseline: sessionBaseline({ companyId, store: registry.require("storage"), now: () => now().getTime(), env, projects: runtime.flow.deps.projects, repositories: sessionRepositories({ companyId, projects: runtime.flow.deps.projects, registry }) }) },
          // Lead 4 W4: a hosted wiki build's callback: the requester's live standing, the project's own code host read for the citation re-read, and THIS company's wiki store as the page sink.
          wikiBuild: wikiBuildCallbackWiring({
            store: registry.require("storage"), companyId, now: () => now().getTime(),
            // L4-P2: a nightly refresh has no person: each page asks whether system runs are still on for the company (ceiling AND consent) and the project's upkeep is still ON, and ends `access_lost` when not; a pause
            // by the gateway tells the project's admins once (company-bound hooks, recipients read live).
            upkeepOn: hostedUpkeepOn({ gate: upkeepPartsFor(registry, companyId).gate, store: registry.require("storage"), companyId }),
            onUpkeepPaused: (scope, reason) => upkeepPartsFor(registry, companyId).pauses.onRunPaused({ orgId: scope.orgId, project: scope.project }, reason),
            standing: async (personId, project) => {
              const standing = await setupRunStanding(personId, companyId, project);
              return standing?.access === "manage" ? { access: "manage" } : standing?.access === "view" ? { access: "view" } : { access: "none" };
            },
            readFor: (project) => projectCitationReader({
              projects: runtime.flow.deps.projects,
              fileAt: (repository, path, commit, read) => codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }).fileAtRevision({ url: repository.url }, path, commit, { orgId: companyId }, read),
              kindOf: async (repository, path, commit, read) => (await codeHostForRecord(registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }).pathKind?.({ url: repository.url }, path, commit, { orgId: companyId }, read)) ?? "file",
            }, project),
          }),
        });
      })();
      found.catch(() => callbackHandlers.delete(companyId));
      callbackHandlers.set(companyId, found);
    }
    return found;
  };

  // Person erase: the engine's erase with the deployed learning step (lessons and Team record), the evidence bucket's version delete, and the company's audit sink.
  const eraseDepsOver = (registry: AdapterRegistry, companyId: string): PersonEraseDeps => {
    const store = registry.require("storage");
    const audit = registry.require("audit-sink");
    const objects = registry.require("object-storage") as unknown as Partial<PersonEraseObjects>;
    if (typeof objects.deleteEveryVersion !== "function") throw new Error("the object storage cannot delete every version");
    void companyId;
    return { store, audit, objects: objects as PersonEraseObjects, eraseLearning: hostedEraseLearning({ store, audit, now: () => now().getTime(), log }), eraseWiki: hostedEraseWiki({ store, now: () => now().getTime() }), now: () => now().getTime(), log };
  };
  const resumeErases = async (companyId: string, budgetMs: number): Promise<{ finished: number; owed: number }> => {
    const registry = await app.registry();
    return await resumePersonErases(eraseDepsOver(registry, companyId), companyId, budgetMs);
  };
  const standingOf = personStandingFromDynamo(inputs.documentClient, inputs.signInTableName);

  async function personErase(request: BrokerRequest, caller: PersonEraseCaller): Promise<BrokerResponse | undefined> {
    if (!(request.path.split("?")[0] ?? "").startsWith("/v1/app/people/")) return undefined;
    const registry = await app.registry();
    return await createPersonEraseRoute({
      log, standing: standingOf,
      companyOf: async (who) => await membershipOf(who.principal.personId),
      eraseDeps: (companyId) => eraseDepsOver(registry, companyId),
    }).route(request, caller);
  }

  const buildSwitchApis = () => (settingsBlocked ? {} : {
    // The person's own switch: company from live membership, rows in the company's partition of the registry's store. Only where the core serves (no company's data is read otherwise).
    lessonsSlackSwitch: createLessonsSlackSwitchApi({
      companyOf: async (caller) => await membershipOf(caller.personId),
      store: async () => (await app.registry()).require("storage"),
      now: () => now().getTime(),
    }),
    // L4-JA7: the two "knowledge stays in Rovara" switches (company; project). The rows are the ones the knowledge reads and the wiki tools gate read (`DocumentLocalToolsSettings` over the registry's storage); the company comes only from
    // live membership, the project's role from the broker's own grant (administrator: maintainer), and the project must be in that company's own catalog. It does not need the lessons switch.
    knowledgeSwitch: createKnowledgeSwitchApi({
      companyOf: async (caller) => await membershipOf(caller.personId),
      store: async () => (await app.registry()).require("storage"),
      audit: async () => (await app.registry()).require("audit-sink"),
      projectExists: async (companyId, project) => (await (await app.runtimeFor(companyId)).flow.deps.projects.latest(project)) !== undefined,
      projectRole: async (companyId, project, personId) => ((await membershipOf(personId))?.companyId !== companyId ? undefined : projectRoleOf(await projectGrantRole(personId, project))),
      now: () => now().getTime(),
      log,
    }),
  });

  const dispatchCoreWorkspaceCallback = async (request: BrokerRequest, workspaceId: string): Promise<BrokerResponse> => {
    if (settingsBlocked) return callbackAnswer(503, "CORE_SWITCH_BLOCKED", CORE_SETTINGS_REFUSAL_WORDS);
    // A core workspace is never the old routes' (engine-boundary.ts): any refusal here is the core's, in fixed words.
    const companyId = await companyOfWorkspace(workspaceId);
    if (companyId === undefined) return callbackAnswer(404, "NOT_FOUND", "workspace not found");
    let handler: (request: BrokerRequest) => Promise<BrokerResponse>;
    try {
      handler = await callbackHandlerFor(companyId);
    } catch (error) {
      log({ event: "core_engine.callback_unavailable", error: error instanceof Error ? error.name : "unknown" });
      return callbackAnswer(503, "RUNTIME_UNAVAILABLE", "The core engine is not available on this install just now; try again shortly.");
    }
    return await handler(request);
  };

  return {
    app,
    coreTasks,
    coreApp,
    planDecider,
    lessons,
    knowledge,
    adminNotice, adminsOf,
    sourcePin: sourcePinOf,
    ...buildSwitchApis(),
    intake,
    reviewRequest: githubReviewRequestWiring({ app, log, enabled: !settingsBlocked }),
    ...(coreApp === undefined ? {} : { projectArchiveTakesEffect: () => true }),
    ...buildPolicyHookAccessor(hookSettings, hookProblem, inputs.policyHookInstall),
    async personErase(request, caller) {
      if (settingsBlocked && (request.path.split("?")[0] ?? "").startsWith("/v1/app/people/")) return callbackAnswer(503, "CORE_SWITCH_BLOCKED", CORE_SETTINGS_REFUSAL_WORDS);
      return await personErase(request, caller);
    },
    async resumePersonErases(companyId, budgetMs) {
      if (settingsBlocked) throw new Error(CORE_SETTINGS_REFUSAL_WORDS);
      return await resumeErases(companyId, budgetMs);
    },
    async callback(request) {
      if (coreTasks === undefined) return undefined;
      // L5: settings that cannot be read refuse the core's context tools too.
      if (settingsBlocked && coreContextWorkerRouteOf(request.method, request.path.split("?")[0] ?? "") !== undefined) return callbackAnswer(503, "CORE_SWITCH_BLOCKED", CORE_SETTINGS_REFUSAL_WORDS);
      const context = await handleCoreContextTools(request, {
        capabilities: { verify: (token, action) => new CallbackCapabilities(Buffer.from(inputs.callbackSigningKey)).verify(token, action) },
        isCoreWorkspace: (workspaceId) => isCoreWorkspace(table, workspaceId),
        companyOfWorkspace,
        runtimeFor: async (companyId) => ({ flow: (await app.runtimeFor(companyId)).flow.deps, teamSearch: teamRecords.get(companyId)?.search }),
        log,
      });
      if (context !== undefined) return context;
      // L2b: a worker's model-access request names its workspace only inside its signed capability (checked here before any read; the handler checks it again).
      const packetRequest = request.path.split("?")[0] === DESIGN_REVIEW_PACKET_PATH;
      const packetWorkspace = designReviewPacketWorkspaceOf(request);
      if (packetRequest && packetWorkspace === undefined) return callbackAnswer(403, "CALLBACK_FORBIDDEN", "this operation cannot read that packet");
      const workspaceId = packetWorkspace ?? modelAccessWorkspaceOf(request) ?? CORE_CALLBACK.exec(request.path.split("?")[0] ?? "")?.[1];
      if (workspaceId === undefined) return undefined;
      if (!await isCoreWorkspace(table, workspaceId)) return packetRequest ? callbackAnswer(403, "CALLBACK_FORBIDDEN", "this operation cannot read that packet") : undefined;
      return await dispatchCoreWorkspaceCallback(request, workspaceId);
    },
    async handleEvent(event, options) {
      if (settingsBlocked && (isCoreJobEvent(event) || outboxCompaniesOf(event) !== undefined)) throw new Error(CORE_SETTINGS_REFUSAL_WORDS);
      if (isCoreJobEvent(event)) return await withSharedMergeRecovery(() => app.handleScheduledJob(event, options));
      // A State table stream batch: the outbox inserts are relayed, and the task records that changed refresh their sessions, each company's through its own view of the batch (core-session-stream.ts). The refresh
      // never fails the batch (the sweep is its backstop): a throw here would hold the outbox relay for a refresh.
      const relayed = await relayCoreOutboxStream(event, (companies) => app.relayOutbox(companies));
      // The batch's budget is fixed once; each call (a company's first attempt or its retry) is given only what is left of it.
      const budgetMs = Math.min(options?.remainingMs ?? TASK_CHANGE_BUDGET_MS, TASK_CHANGE_BUDGET_MS);
      const sessions = await projectTaskChangeStream(event, (companyId, changes, leftMs) => app.refreshSessions(companyId, changes, { remainingMs: leftMs }), { budgetMs, nowMs: () => now().getTime() }).catch(() => undefined);
      if (sessions !== undefined) log({ event: "core_engine.session_change_batch", ...sessions });
      return relayed === undefined ? relayed : sessions === undefined ? relayed : { ...relayed, sessions };
    },
  };
}

/**
 * The developer API's configuration with the core's entries (lane E2 step 6, lane L12): where a core is wired, the task routes' core entry and the /v1/app/* routes; without one (neither is
 * built), the configuration exactly as given, so the developer API is byte-identical.
 */
export function withCoreRoutes<T extends object>(config: T, root: Pick<BrokerCoreRoot, "coreTasks" | "coreApp" | "policyHook" | "projectArchiveTakesEffect"> & { intake?: HostedIntake | undefined }): T | (T & { coreTasks: CoreTaskEntry; coreApp?: CoreAppEntry; projectArchiveTakesEffect?: (companyId: string) => boolean; coreIntake?: HostedIntake }) {
  if (root.coreTasks === undefined) return config;
  return {
    ...config, ...(root.policyHook === undefined ? {} : { policyHook: root.policyHook }), coreTasks: root.coreTasks, ...(root.coreApp === undefined ? {} : { coreApp: root.coreApp }),
    ...(root.projectArchiveTakesEffect === undefined ? {} : { projectArchiveTakesEffect: root.projectArchiveTakesEffect }),
    ...(root.intake === undefined ? {} : { coreIntake: root.intake }),
  };
}

/** The path of a worker's model-access request (core/model-gateway/route.ts), for the broker's routing. */
export const CORE_MODEL_ACCESS_PATH = MODEL_ACCESS_PATH;

/** L1a's queue piece, called by L6 only when composing a serving broker's complete dependencies. Makes no client or queue. */
export function brokerCoreDispatchQueue(env: NodeJS.ProcessEnv): CodeModuleDeps["queue"] {
  const url = env[CORE_DISPATCH_QUEUE_URL_VARIABLE];
  const deadLetterUrl = env[CORE_DISPATCH_DEAD_LETTER_URL_VARIABLE];
  // Same URL shape and queue-kind rule as the SQS adapter; validate here before a registry can be built, with fixed refusal words.
  const queueUrl = (value: unknown): value is string => typeof value === "string" && /^https?:\/\/[^\s/]+\/(?:[^\s/]+\/)*[A-Za-z0-9_-]{1,80}(?:\.fifo)?$/u.test(value);
  if (!queueUrl(url) || !queueUrl(deadLetterUrl) || url.endsWith(".fifo") !== deadLetterUrl.endsWith(".fifo")) {
    throw Object.assign(new Error("the broker needs valid core dispatch queue URLs"), { name: "BrokerCoreQueueNotConfigured" });
  }
  // L4-SQS (journey audit B3c): the lessons reflection queue, declared wherever the install gives its URLs (a named environment derives both from AGENTX_ENV; the legacy install gives neither, and
  // the queue stays undeclared as before). One without the other, or a URL that is not a queue of the same kind, is a refusal by the same words.
  const reflectUrl = env[CORE_LESSONS_REFLECT_QUEUE_URL_VARIABLE];
  const reflectDeadLetterUrl = env[CORE_LESSONS_REFLECT_DEAD_LETTER_URL_VARIABLE];
  const reflectGiven = reflectUrl !== undefined || reflectDeadLetterUrl !== undefined;
  if (reflectGiven && (!queueUrl(reflectUrl) || !queueUrl(reflectDeadLetterUrl) || reflectUrl.endsWith(".fifo") !== reflectDeadLetterUrl.endsWith(".fifo"))) {
    throw Object.assign(new Error("the broker needs valid core dispatch queue URLs"), { name: "BrokerCoreQueueNotConfigured" });
  }
  // EVENTS-2: the event log's two queues, declared wherever the install derives their URLs (both of a pair or neither; a URL that is not a queue of the same kind is the same refusal).
  const eventQueues: Record<string, { url: string; deadLetterUrl: string }> = {};
  for (const [name, urlVariable, deadVariable] of [[EVENTS_AUDIT_QUEUE, EVENTS_AUDIT_QUEUE_URL_VARIABLE, EVENTS_AUDIT_DEAD_LETTER_URL_VARIABLE], [EVENTS_USAGE_QUEUE, EVENTS_USAGE_QUEUE_URL_VARIABLE, EVENTS_USAGE_DEAD_LETTER_URL_VARIABLE]] as const) {
    const eventUrl = env[urlVariable];
    const eventDead = env[deadVariable];
    if (eventUrl === undefined && eventDead === undefined) continue;
    if (!queueUrl(eventUrl) || !queueUrl(eventDead) || eventUrl.endsWith(".fifo") !== eventDead.endsWith(".fifo")) throw Object.assign(new Error("the broker needs valid core dispatch queue URLs"), { name: "BrokerCoreQueueNotConfigured" });
    eventQueues[name] = { url: eventUrl, deadLetterUrl: eventDead };
  }
  return {
    settings: {
      ...(env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION }),
      queues: { [CORE_DISPATCH_QUEUE]: { url, deadLetterUrl }, ...(reflectGiven ? { [LESSONS_REFLECT_QUEUE]: { url: reflectUrl as string, deadLetterUrl: reflectDeadLetterUrl as string } } : {}), ...eventQueues },
    },
  };
}

export { taskTokensFromEnvironment };

/** What the broker's own adapter inputs still lack (each is an infrastructure or adapter lane), so the registry refuses by these words. Fixed. */
export const BROKER_CORE_NOT_CONFIGURED = "the broker cannot build the core engine's adapters yet";
/** Each input the broker still owes, in fixed words (the refusal names those not yet given). */
export const BROKER_CORE_OWED = {
  queue: "the core dispatch queue's URLs in its environment",
  codeHost: "a code host provider for the core (the GitHub App behind the scoped provider interface)",
  workerMachines: "its side of the workers' operations",
} as const;

/** The broker's own parts of Code's AWS adapter inputs, each from its switch-on lane. */
export interface BrokerCoreModuleParts {
  /** Lane L1b: the company-scoped GitHub App code host and check runner (aws/core-code-host.ts, `brokerCoreCodeHost`). Built only when every other input is there. */
  codeHost?: () => Pick<CodeModuleDeps, "codeHost" | "checkRunner">;
  workerMachines?: () => NonNullable<CodeModuleDeps["workerMachines"]>;
  dynamo?: CodeModuleDeps["dynamo"];
  objects?: CodeModuleDeps["objects"];
  secrets?: CodeModuleDeps["secrets"];
}

/**
 * Code's AWS adapter inputs on the broker. While any input is still owed (see BROKER_CORE_OWED) it refuses, naming those, so a serving switch never builds a half-wired registry here. The
 * dispatcher's inputs live in aws/worker-machines/dispatcher-core.ts. L6 composes the queue (L1a), code host (L1b), and unchanged worker-machines builder output (L1c) here.
 */
export function brokerCoreModuleDeps(env: NodeJS.ProcessEnv, parts: BrokerCoreModuleParts = {}): CodeModuleDeps {
  const owed: string[] = [];
  if (parts.codeHost === undefined) owed.push(BROKER_CORE_OWED.codeHost);
  if (parts.workerMachines === undefined) owed.push(BROKER_CORE_OWED.workerMachines);
  if (owed.length > 0) throw Object.assign(new Error(`${BROKER_CORE_NOT_CONFIGURED}: it needs ${owed.join(", ")}`), { name: "BrokerCoreNotConfigured" });
  const queue = brokerCoreDispatchQueue(env);
  const tableName = env.STATE_TABLE_NAME;
  const bucket = env.ARTIFACT_BUCKET_NAME;
  if (!tableName || !bucket || parts.objects === undefined || parts.secrets === undefined) throw new Error(BROKER_CORE_NOT_CONFIGURED);
  return {
    tableName, queue, ...(env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION }),
    ...(parts.dynamo === undefined ? {} : { dynamo: parts.dynamo }),
    objects: parts.objects, secrets: parts.secrets,
    ...parts.codeHost!(), workerMachines: parts.workerMachines!(),
  };
}
