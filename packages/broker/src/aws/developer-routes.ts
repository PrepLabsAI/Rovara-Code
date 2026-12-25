import { isPublicCompany as publicProjectCompany, PUBLIC_PROJECT_LIMIT } from "../core/public-compute.js";
import { readingMembership, rethrowMembershipReadFailure } from "../core/membership-read.js";
import { prepareTaskPeopleStart } from "../developer/task-people-start.js";
import { companyMembershipFromDynamo } from "./company-check.js";
import { withRequestMemo } from "./request-read-memo-client.js";
import type { TaskPeopleDependencies } from "../developer/task-people.js";
import { serverReadContext, type AbortableReadSender, type ServerKeyRead } from "./server-read-context.js";
import { taskStartRequestRoute } from "./task-start-request-routes.js";
import { connectionImpactRoute } from "./connection-impact.js";
import { taskOwnerView } from "../developer/task-owner-view.js";
import { slackRecordScope } from "./slack-workspace-tokens.js";
import { listSlackWorkspaceScopes, SlackProjectNotLinked, SlackWorkspaceRefused, type SlackWorkspaceBindings } from "./slack-workspace-binding.js";
import { projectMemberRoleOf, routeNotServed, type ProjectMemberRole, SlackWorkspaceScopeSchema, type SignInAlertRef, type SlackWorkspaceScope } from "@agentx/contracts";
import { CompanySelfServeNameSchema, COMPANY_INVITE_CODE_MAX, COMPANY_SELF_CREATE_TEXT, CompanyInviteCodeHashSchema, CompanyInviteCodeIdSchema, CompanyInviteListSchema, CompanySelfCreateBodySchema, companyInviteCodeHash, newCompanyInviteLink, type CompanyInviteList, type CompanyPreapprovalCreated, type CompanyPreapprovalList, type CompanySelfCreateResponse } from "@agentx/contracts";
import { listCompanyPreapprovals, type StoredPreapprovals } from "./company-preapproval-list.js";
import { projectSettingsComplianceRoute, projectSettingsRoute, type ProjectSettingsHook } from "./project-settings.js";
import { Membership, membershipKey, boundedCompanyReads, companyReadActions, ownPartitionRow, recordInCompany, resolveCompany, strictLiveMembership, type CompanyMembershipReader } from "./company-check.js";
import { grantsPkFor, namedCompany, namedCompanyLatestRevisionRow, noCompanyRefusal, projectMetaArchived, requireNamedCompany } from "./company-layout.js";
import { readNamedCompanyDefinitions } from "./company-project-definitions.js";
import { readNamedCompanyRevisionRow } from "./company-revision-row.js";
import { isProjectUnreadable, logProjectLeftOut } from "../core/project-left-out.js";
import { slackChannelBindingPkFor } from "./slack-company-layout.js";
 import { putCodeSettings, readCodeSettings } from "./project-code-settings.js"; import { putSkip, readProjectSetupStatus } from "./project-setup-status.js"; import { LIFECYCLE_NOT_FOUND, routeProjectLifecycle, type LifecycleAction } from "./project-lifecycle-routes.js";
// Spec 025 FR-009, FR-013, FR-014 and FR-016: GET projects, and the project access check the task
// routes use. /v1/dev/* has no API Gateway authorizer (D17): the broker verifies the developer
// access token itself, then checks the environment, the method and the sign-in session on every
// request (R12, R13), so a revoked session stops at once.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SlackRequestQueue } from "../developer/page-comments.js";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { grantProjectAccess, listProjectCandidates, listProjectMembers, projectGrant, projectMemberKey, resolveDeveloper, revokeProjectAccess, setProjectMemberRole } from "./admin-actions.js";
import { appRouteOf, devRouteOf, type DevRoute } from "./dev-route-scopes.js";
import { isGithubConnectPath, routeGithubConnect, type GithubConnectWiring } from "./github-connect-routes.js";
import { isGithubLinkPath, routeGithubLink, type GithubLinkWiring } from "./github-account-link-routes.js";
import { isLinearAccountLinkPath, routeLinearAccountLink, type LinearLinkWiring } from "./linear-account-link-routes.js";
import { isPendingPath, isSlackPersonLinkPath, routeSlackPersonLink } from "./slack-person-link-routes.js";
import { isCompanyJoinPath, routeCompanyJoin, type CompanyJoinWiring } from "./company-join-routes.js";
import { isIdentityLinkPath, routeIdentityLinks } from "./identity-link-routes.js";
import { afterSlackSignIn, confirmForOldPage, type SlackPersonLinkWiring } from "./slack-person-link.js";
import { isPeopleConfirmAppPath, peopleConfirmToken, routePeopleConfirmApp } from "./people-confirm-app-routes.js";
import { SLACK_LINK_APP_PATH } from "./slack-company-wiring.js";
import { isLinearConnectPath, routeLinearConnect, type LinearConnectWiring } from "./linear-connect-routes.js";
import { isSourceConnectionsAppPath, isSourceConnectionsPath, routeSourceConnections, routeSourceConnectionsApp, type SourceRoutesWiring } from "./source-connection-routes.js";
import type { HostedIntake } from "./hosted-intake.js";
import { LESSONS_OFF, type LessonsApi } from "../core-host/lessons-api.js"; import { knowledgeSwitchedOff, type KnowledgeApi } from "../core-host/knowledge-api.js"; import { isScriptTokenHeader } from "../core/script-tokens/token-format.js";
import type { LessonsRepeatsApi } from "../core-host/lessons-repeats-api.js";
import type { LessonsSlackSwitchApi } from "../core-host/lessons-slack-switch-api.js";
import type { KnowledgeSwitchApi } from "../core-host/knowledge-switch-api.js";
import { isCompanyMemberPath, routeCompanyMembers, type CompanyMemberActions, type CompanyMemberRouteContext } from "./company-member-routes.js";
import { isSlackInstallPath, routeSlackInstall, type SlackInstallWiring } from "./slack-company-install.js";
import { isSlackChannelLinkPath, isSlackProjectBindingPath, routeSlackChannelLink, routeSlackProjectBinding, type SlackChannelWiring } from "./slack-channel-link.js";
import { isCompanyEngineModelPath, routeCompanyEngineModel, type CompanyEngineModelWiring } from "./company-engine-model-routes.js"; import { isCompanyTestModelPath, routeCompanyTestModel, type CompanyTestModelWiring } from "./company-test-model-routes.js"; import { VISION_CAL_WEB_PATH, routeVisionCalTokenForPerson, type VisionCalTokenWiring } from "./vision-cal-token-route.js"; import { isCompanyLearningModelPath, routeCompanyLearningModel, type CompanyLearningModelWiring } from "./company-learning-model-routes.js"; import { isCompanyEgressPath, routeCompanyEgress, type CompanyEgressWiring } from "./company-egress-routes.js"; import { companyRecordName, isCompanyDetailsPath, routeCompanyDetails, type CompanyRename } from "./company-details-routes.js";
import { type DocumentStore, AgentXNameSchema, AgentXError, WIKI_AUTO_SWITCH_AUDIT, IMPLICIT_COMPANY_ID, OrgIdSchema, OrgRoleSchema, type OrgRole, scopesOf, AGENTX_CLI_CLIENT_ID, PEOPLE_CHANGE_CLIENTS_MESSAGE, CreateClientProjectRequestSchema, CreateClientProjectsRequestSchema, BulkCreateClientProjectsRequestSchema, RepositoryChoicesQuerySchema, type CreateClientProjectsRequest, type BulkCreateClientProjectsRequest, type BulkCreateClientProjectsResponse, type ClientRepositoryChoicesResponse, type CreateClientProjectRequest, type ClientRepositoriesResponse, type ClientProjectMemberChangeResponse, type ClientProjectMembersResponse, type ClientProjectResponse, type ClientScope, CHANNEL_MEMBERS_MAX_CHANNELS, DEVELOPER_TOKEN_AUDIENCE, DEVELOPER_WORKSPACES_PER_PROJECT, WORKSPACE_PROJECT_INDEX, WorkspaceInstanceSchema, agentXError, developerTaskPolicy, workspaceProjectIndexValue, workspaceRecordFields, type OrgId, type ChannelByNameRequest, type ChannelByNameResponse, type ChannelInfoRequest, type ChannelInfoResponse, type ChannelMembersRequest, type ChannelMembersResponse, type DeveloperProjectsResponse, type DeveloperSignInMethod, type DeveloperTaskPolicy, type DeveloperWorkspace, type DeveloperWorkspacesResponse, type EndDeveloperSessionsRequest, type EndDeveloperSessionsResponse, SetMyNameBodySchema, type SetDisplayNameRequest, type SetDisplayNameResponse, type SetMyNameResponse, type SlackAuthCheckResponse, type SlackChannelBinding, type SlackUserByEmailRequest, type SlackUserByEmailResponse, type TaskPersonProofRequest, type TaskPersonProofResponse, type TaskChannelPeopleRequest, type TaskChannelPeopleResponse, type TaskPeopleDisplayReadRequest, type TaskPeopleDisplayReadResponse, SLACK_CHANNEL, channelBindingSortPrefix, ActorRefSchema, COMPANY_AUDIT_RECORDS_PATH, COMPANY_EVENTS_PATH, AccessCheckRequestSchema, AccessCheckResponseSchema, SignInClientIdSchema, SignInClientRecordSchema, signInClientKey, type AccessCheckResponse, type SignInClientRecord } from "@agentx/contracts";
import { CHANNEL_LINK_PAGE, createChannelLinkWeb } from "./channel-link-web.js";
import { safeResponse, type WebResponse } from "./web-session.js";
import { listDeveloperLinks, previewLinkCode, redeemLinkCode, removeLink, type ChannelLinkDependencies } from "./channel-links.js";
import { accessDeniedMessage, resolveDeveloperAccess } from "../developer/access.js";
import { routeCompanyReads, type CompanyReadsConfiguration } from "../developer/company-reads.js";
import { evaluateProjectAuthority, mayUseProject } from "../developer/task-project-access.js";
import { renameTaskOwner } from "../developer/task-owner-name.js";
import { taskCompanyId, isHostedTaskProvider, checkTaskPersonIdentity, listTaskWebCandidates, registerTaskChannelPeople, registerTaskWebPerson, resolveTaskPickerPersonWithId, type ProjectAccessSubject, type TaskPersonIdentityDependencies } from "../developer/task-person-identity.js";
import { taskPeopleDisplayAdmission, type TaskPeopleDisplayAdmission } from "../developer/task-people-display-budget.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { decodeJwt } from "jose";
import { applyAccessRules, type AccessCheckContext, type AccessCheckRule } from "../developer/access-rules.js";
import { CompanyIssuerRecord, companyIssuerKey } from "../developer/company-issuer.js";
import { CompanyRecord, companyKey } from "../developer/company-membership.js";
import { INSTALL_COMPANY_PROJECTS_MAX, InstallCompanyRefused, installCompanyCatalog, installCompanyGrants, installCompanyLatestDefinition, installCompanyOf, installUsesCompanyLayout, mergeSurvivor } from "./install-company.js";
import { installCompanyBindings } from "./slack-install-company.js";
import { slackWorkspaceHint } from "../developer/providers.js";
import { META, developerRecordKeyedBy, endedByAdmin, sessionEndBasis, methodSince, startedBeforeMethodOn, type DeveloperRecord, type SessionRecord } from "../developer/store.js";
import type { ChatGptConnections } from "../chatgpt/connections.js";
import type { DeveloperTaskRecord } from "../developer/task-records.js";
import type { DeveloperTaskActions } from "./developer-task-actions.js"; import type { ClientProjectNaming } from "./company-project-names.js";
import { machineReasonWords, projectMetaKey } from "@agentx/contracts";
import { CHOOSABLE_MACHINE_ROWS, machineSizeView, setMachineChoice, type MachineSizeView } from "../core/test-env/machine-size.js";
import { DynamoDocumentStore } from "@rovara/aws-adapters";
import { DocumentAuditSink } from "../plugins/audit-sink/document/sink.js";
import { takeWikiAutoAtConnect } from "../core/wiki/auto-switch.js";
import { GET_READY_AUTO_START_AT_ONCE, environmentRoute, profileRoute, startGetReadyBestEffort } from "./environment-routes.js";
import { addressesRoute } from "./addresses-routes.js";
import { environmentRepositoriesOf } from "../core/environment/store.js";
import { recordNotStarted, recordPendingStarts, settlePendingStart } from "../core/environment/pending-start.js";
import { confirmTaskPeopleProposal, getTaskPeopleProposal, getTaskPeopleProposalMetadata, routeDeveloperTaskRequest, type DeveloperTaskRouteDependencies } from "./developer-tasks.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { coreAnswerValue, isCoreTaskThatExists, type CoreTaskEntry } from "./engine-boundary.js";
import type { CoreAppEntry } from "./core-app-routes.js";
import type { BrokerResponse } from "../handler.js"; import { profileDisplayName } from "../developer/github-profile.js";
import type { CompanyImportRegistry } from "./company-import-forwarding.js"; import { routeSignInLinks, type SignInLinkForward, type SlackAfterSignIn } from "./sign-in-link-routes.js"; import { PERSON_SECURITY_PATH, routePersonSecurity, type PersonSecurityForward } from "./person-security-routes.js"; import { announceSignInChange } from "./sign-in-alerts-announce.js";
import {
  createChannelByNameForwarder,
  createChannelInfoForwarder,
  createChannelMembersForwarder,
  createDeveloperKeysForwarder,
  createEndDeveloperSessionsForwarder,
  createSetDisplayNameForwarder,
  createSignInClientsForwarder,
  createSlackAuthCheckForwarder,
  createSlackUserByEmailForwarder,
  createTaskChannelPeopleForwarder,
  createTaskPeopleDisplayReadForwarder,
  createTaskPersonProofForwarder,
  invokeIdentityLambda,
  SLACK_UNAVAILABLE,
  type ChannelMembersInvokeResult,
  type SignInClientRegistry,
} from "./slack-identity-lambda.js";
import { PEOPLE_CONFIRM_PAGE, type PeopleConfirmActions } from "./people-confirm-web.js";
import { PEOPLE_CONFIRM_API } from "./people-confirm-web.js";
import { createPeopleConfirmWeb } from "./people-confirm-web.js";
import { grantMay, holdsAdministratorGrant, roleMay, taskMay } from "../developer/role-may.js";
import { CLIENT_SCOPES } from "@agentx/contracts";
export type { ChannelMembersInvokeResult, SignInClientRegistry };

export interface DeveloperApiConfiguration {
  /** Host-owned company rules configuration; absence preserves today's policy. */
  policyHook?: ProjectSettingsHook;
  /** `github` (DEC 254h): GitHub sign-in is on; only ever with Code's company layer. Absent: off. */
  issuer: string; env: string; methods: { slack: boolean; oidc: boolean; github?: boolean }; slackTeamId?: string;
  /** Each method's enabled-since cutoff, epoch seconds (FR-045): a session started before it was ended by a disable. */
  since?: Partial<Record<DeveloperSignInMethod, number>>;
  signInTableName: string;
  channelMembers(request: ChannelMembersRequest): Promise<ChannelMembersResponse>;
  /** Lane E2: the core's own handlers for a task stamped `core` (engine-boundary.ts), as the deployment composes them. Absent: a core task reads exactly like a missing one. */
  coreTasks?: CoreTaskEntry;
  /** Lane L12: the core's own /v1/app/* routes (aws/core-app-routes.ts), set only where a core is wired. Absent: every /v1/app/* path answers "route not found", reading nothing. */
  coreApp?: CoreAppEntry;
  /** Guided onboarding PR 16: whether archiving this company's project takes effect (its new tasks start on the core engine, which reads the archived state). Absent: an archive is refused. */
  projectArchiveTakesEffect?: (companyId: string) => boolean;
  /** C0: optional until the compatible identity function is deployed; callers must fail closed when absent. */
  taskPersonProof?: (request: TaskPersonProofRequest) => Promise<TaskPersonProofResponse>;
  taskChannelPeople?: (request: TaskChannelPeopleRequest) => Promise<TaskChannelPeopleResponse>;
  /** E: one request-scoped, metered proof/list transport. Absence makes the complete People view unavailable. */
  taskPeopleDisplayRead?: (request: TaskPeopleDisplayReadRequest) => Promise<TaskPeopleDisplayReadResponse>;
  /** D: exact opt-in for role changes; an existing PEOPLE sidecar remains enforced while false. */
  taskPeopleConfiguration?: { peopleChangesEnabled: boolean };
  /** Spec 059: absent is the safe default; production factories intentionally leave graph starts disabled. */
  workflowDependenciesEnabled?: boolean;
  /** C: optional distinct claim-bound invitation endpoint; production leaves it absent until separately configured. */
  inviteTaskPerson?: DeveloperTaskRouteDependencies["inviteTaskPerson"];
  /** R10: bound channels' names and privacy, read by DeveloperIdentity. Optional: without it channels are listed by ID. */
  channelInfo?: (request: ChannelInfoRequest) => Promise<ChannelInfoResponse>;
  /** How long one request waits for channel names in all; the rest stay unnamed. Default 5 seconds. */
  channelInfoDeadlineMs?: number;
  /** Spec 025 A12: FR-012's email lookup, for an admin's Slack link. */
  slackUserByEmail?: (request: SlackUserByEmailRequest) => Promise<SlackUserByEmailResponse>;
  /** Spec 025 A13: the health route's Slack token check. */
  slackAuthCheck?: (workspace?: SlackWorkspaceScope) => Promise<SlackAuthCheckResponse>;
  /** Spec 025 E9: an admin ends a developer's sign-in sessions, through DeveloperIdentity (the broker only reads the sign-in table). */
  endDeveloperSessions?: (request: EndDeveloperSessionsRequest) => Promise<EndDeveloperSessionsResponse>;
  /** #634: a person sets their own name, through DeveloperIdentity (the broker only reads the sign-in table). */
  setDisplayName?: (request: SetDisplayNameRequest) => Promise<SetDisplayNameResponse>; /** DEC 254w: connected sign-ins, through DeveloperIdentity. Absent: those routes answer not set up. */ signInLinks?: SignInLinkForward; /** AUTH-SESSIONS: the person's sessions and sign-in alerts, through DeveloperIdentity. Absent: those routes answer not set up. */ personSecurity?: PersonSecurityForward;
  /** Spec 063: the sign-in clients' registry, which the sign-in Lambda owns. */
  signInClients?: SignInClientRegistry;
  companies?: CompanyMembershipReader;
  /** False: refused or unreachable. A pre-approval's answer carries its expiry (epoch seconds), which is its invite link's (DEC 254h). */
  companyPreapprovals?: (request: CompanyPreapprovalRequest) => Promise<false | { expiresAt?: number }>;
  /** #1647: the company's invites, through the sign-in Lambda (company-preapproval-list.ts). Absent: the list is unknown. */
  companyPreapprovalList?: (companyId: string) => Promise<StoredPreapprovals | false>;
  /** DEC 253z: `POST /v1/dev/company`'s forward to the sign-in Lambda (companySelfCreateThroughLambda). Absent: that route is unknown. */
  companySelfCreate?: (request: CompanySelfCreateRequest) => Promise<CompanySelfCreateAnswer>;
  /** DEC 254a: the install's invite codes and self-serve switch, through the sign-in Lambda (companyInvitesThroughLambda), for an install administrator's changes and list. */
  companyInvites?: CompanyInviteRegistry;
  /** DEC 254b (b): an install administrator's import of the install's old company layout, and its undo, through the sign-in Lambda (companyImportThroughLambda). With the company layer on or off. */
  companyImport?: CompanyImportRegistry;
  /** Lane W part 4: T3b's member helper (companyMemberActionsThroughLambda), the only way the admin routes list, remove or change a member. Absent: those routes are unknown. */
  companyMembers?: CompanyMemberActions;
  /** Guided onboarding PR 1: the GitHub connect routes (github-connect-routes.ts). Absent (or no company layer): those routes are unknown. */
  githubConnect?: GithubConnectWiring;
  /** L4-GH: a person links their own GitHub account (github-account-link-routes.ts). Absent (or no company layer): those routes are unknown. */
  githubLink?: GithubLinkWiring;
  /** Guided onboarding PR 4: Add to Slack (slack-company-install.ts). Absent (or no company layer): those routes are unknown. */
  slackInstall?: SlackInstallWiring;
  /** Guided onboarding PR 5: a project's Slack channel (slack-channel-link.ts). Absent (or no company layer): those routes are unknown. */
  slackChannels?: SlackChannelWiring;
  /** Guided onboarding PR 7: the Linear connect routes (linear-connect-routes.ts). Absent (or no company layer): those routes are unknown. */
  linearConnect?: LinearConnectWiring;
  /** CONNECTORS: the company's Connections routes for every source connector (`source-connection-routes.ts`). Absent: they are unknown. */
  sourceConnections?: SourceRoutesWiring;
  /** CONNECTORS: a project's first ticket source (Jira): the host saves the new-hosted-project ticket-updates default if none is saved. */
  onFirstTicketSource?: (companyId: string, project: string, personId: string) => Promise<void>;
  /** R1 + L1: a member links their own Linear account, and the company's admin lists and removes links (linear-account-link-routes.ts). Absent (or no company layer): those routes are unknown. */
  linearLink?: LinearLinkWiring;
  /** Slack account linking (slack-person-link-routes.ts): a person links their own Slack account in the web app, and the company's admin lists and removes links. Absent: the pending-link routes answer `not_set_up`, the others are unknown. */
  slackPersonLink?: SlackPersonLinkWiring;
  /** Join policy and requests to join (company-join-routes.ts). Absent: those routes are unknown. */
  companyJoin?: CompanyJoinWiring;
  /** The web app's origin (WEB_APP_ORIGIN, a plain https origin). Set: the old browser pages for a Slack link code and a People confirmation answer a 302 to the app's own page; unset: they serve themselves, as before. */
  webAppOrigin?: string;
  /** L2-4: the company's hosted intake (the first team pick seeds the ticket updates); its waiting-ticket routes are the core's (core-host/intake-routes.ts). Set only where a core is wired and Linear is wired. */
  coreIntake?: HostedIntake;
  /** Guided onboarding PR 14 (DEC 254n item 1): the company engine model route (company-engine-model-routes.ts). Absent (no model gateway, or no company layer): the route is unknown. */
  companyEngineModel?: CompanyEngineModelWiring; /** "Test this model" (company-test-model-routes.ts); absent: the route is unknown. */ companyTestModel?: CompanyTestModelWiring; /** BV9 calibration (vision-cal-token-route.ts): the beta token step for the web app; absent (production, a self-hosted install): the route is unknown. */ visionCalToken?: VisionCalTokenWiring; companyLearningModel?: CompanyLearningModelWiring; companyEgress?: CompanyEgressWiring; /** #1613 (company-details-routes.ts): the company rename, through the sign-in Lambda. */ companyRename?: CompanyRename; // L4-EGR (company-egress-routes.ts): Rovara's outbound addresses; absent (or no company layer): the route is unknown. Kept on this line so the forwarding sites below do not move.
  /*
   * DEC 254zzz81: spec 065's `clientRoutes` switch was here. It is gone: the `/v1/dev/client/*` routes are always on, and each one checks the client's token, its route scope and the
   * person's live company and role (routeClientRequest). Five lines, as the switch's were, so the line-keyed company inventory sites below do not move.
   */

  /** Spec 025 E12: a public channel by its name, through DeveloperIdentity. */
  channelByName?: (request: ChannelByNameRequest) => Promise<ChannelByNameResponse>;
  /** Verifies the Authorization header's developer access token (D17; verify-token.ts) and returns its claims. */
  verifyAccessToken(authorization: string | undefined, audience?: string, read?: ServerKeyRead): Promise<Record<string, unknown>>;
  /**
   * Owner decision 132: a host's stricter rules on the access check (spec 063 FR-004), such as a fresh sign-in or an approval it keeps. They can only refuse
   * or narrow Rovara's own answer (`developer/access-rules.ts`); none means Rovara's answer as is.
   */
  accessRules?: readonly AccessCheckRule[];
  /** Spec 061 slice 2: the Slack service's request queue, set only with SLACK_REQUEST_QUEUE_URL; "Ask AgentX to reply to this comment" needs it. */
  slackRequestQueue?: SlackRequestQueue;
}
export interface DeveloperRouteDependencies {
  serverReadSender?: AbortableReadSender;
  serverReadBudget?: ReturnType<typeof boundedCompanyReads>;
  workspaces?: Pick<SlackWorkspaceBindings, "requireCompany"> & { getProject?(name: string, companyId?: string): Promise<unknown> };
  workspace?: SlackWorkspaceScope;
  channelLinkCodes?: { preview(personId: string, code: string): Promise<{ channel: string; maskedUserId: string } | undefined>; redeem(personId: string, code: string): ReturnType<typeof redeemLinkCode> };
  policyHook?: ProjectSettingsHook;
  companies?: CompanyMembershipReader;
  documentClient: { send(command: unknown): Promise<unknown> };
  /** Batch C (C5): where the rows of the Get ready starts a create owes are kept (core/environment/pending-start.ts). Absent: the State table, through `documentClient`, as the wiki's choice at connect is. A test names its own store. */
  pendingStartStore?: Pick<DocumentStore, "put" | "get" | "delete" | "transact">;
  tableName: string;
  developer: DeveloperApiConfiguration;
  now: () => number;
  /** The developer task routes' broker actions; without them /v1/dev/tasks* answers NOT_FOUND. */
  tasks?: DeveloperTaskActions;
  /** Lane LM8: the Code lessons API (`core-host/lessons-api.ts`), behind the lessons switch. Absent (the default, until the deployment wires it): every lessons route answers "Lessons are off." and reads nothing. */
  lessons?: Pick<LessonsApi, "answer">; /** L4-AK1H: the hosted team knowledge reads for tools outside Rovara (`core-host/knowledge-api.ts`), behind the same lessons switch. Absent: a person gets the fixed "off" answer, a script token is refused, and nothing is read. */ knowledge?: Pick<KnowledgeApi, "answer">;
  /** The Home number "Corrections you had to repeat" (`core-host/lessons-repeats-api.ts`), behind the same switch. Absent: its routes answer "Lessons are off." and read nothing. */
  lessonRepeats?: Pick<LessonsRepeatsApi, "answer">;
  /** L4-SRC-SL: the person's own "Don't learn from my Slack messages" switch (`core-host/lessons-slack-switch-api.ts`). It does not depend on the lessons switch. Absent: its route is not found. */
  lessonsSlackSwitch?: Pick<LessonsSlackSwitchApi, "answer">;
  /** L4-JA7: the company's "Knowledge stays in Rovara" and a project's "local coding tools can fetch lessons" (`core-host/knowledge-switch-api.ts`). It does not depend on the lessons switch. Absent: its routes are not found. */
  knowledgeSwitch?: Pick<KnowledgeSwitchApi, "answer">;
  /**
   * #1649: `POST /v1/dev/projects`, a project definition `rovara project add` built, registered as the signed-in person in `companyId` (theirs, from live membership,
   * where they are an owner or admin). The server sets each repository's GitHub credential reference. Absent: the route is not found.
   */
  registerPersonProject?: (developerId: string, companyId: string, body: unknown) => Promise<unknown>;
  /** Spec 065b: a project from one GitHub repository, as a sign-in client's signed-in Rovara administrator. */
  createClientProject?: (developerId: string, input: CreateClientProjectRequest, naming?: ClientProjectNaming) => Promise<{ name: string; latestRevision: number; companyId?: string }>;
  /** Spec 065b: the repositories the GitHub App can reach, to choose one for a new project. */
  clientRepositories?: (developerId?: string) => Promise<ClientRepositoriesResponse["installations"]>;
  /** Guided onboarding PR 6: one project from several repositories (all on the caller's company's installations, or nothing is created). */
  createClientProjects?: (developerId: string, input: CreateClientProjectsRequest, naming?: ClientProjectNaming) => Promise<{ name: string; latestRevision: number; companyId?: string }>;
  /** Guided onboarding PR 6: one project per repository, with one result row each. */
  createClientProjectsBulk?: (developerId: string, input: BulkCreateClientProjectsRequest, naming?: ClientProjectNaming) => Promise<BulkCreateClientProjectsResponse & { companyId?: string }>;
  /** Guided onboarding PR 6: the repository picker: the company's connected repositories, each marked with the company's projects that hold it. */
  clientRepositoryChoices?: (developerId: string, query: { q?: string | undefined; limit?: number | undefined; after?: string | undefined }) => Promise<ClientRepositoryChoicesResponse>;
  /** Reconciles all already-linked PRs using GitHub's current API state before owner decisions. */
  refreshTaskFeedback?(taskId: string): Promise<void>;
  /** Builds E2E projections only from the task's current server-owned admission and evidence references. */
  workflowE2EPresentation?: DeveloperTaskRouteDependencies["workflowE2EPresentation"];
  workflowE2EPublicationChecks?: DeveloperTaskRouteDependencies["workflowE2EPublicationChecks"];
  workflowE2EScenarioResults?: DeveloperTaskRouteDependencies["workflowE2EScenarioResults"];
  workflowE2EArtifact?: DeveloperTaskRouteDependencies["workflowE2EArtifact"];
  startWorkflowE2EBaseline?: DeveloperTaskRouteDependencies["startWorkflowE2EBaseline"];
  /** Checks a plan's application E2E intent when the owner approves it. */
  validateWorkflowE2EApplicationPlan?: DeveloperTaskRouteDependencies["validateWorkflowE2EApplicationPlan"];
  registeredRepositoryIdentity?: DeveloperTaskRouteDependencies["registeredRepositoryIdentity"];
  /** Sign in with ChatGPT (#338): each developer's connection; without it /v1/dev/chatgpt/* answers NOT_FOUND. */
  chatgpt?: ChatGptConnections;
  /** Spec 062: channel account links; without them /review/link/* and /v1/dev/channel-links answer NOT_FOUND. */
  channelLinks?: ChannelLinkDependencies;
  /** Lanes AU and EV: the company audit and event reads for a company administrator; without them those two routes answer NOT_FOUND. */
  companyReads?: CompanyReadsConfiguration;
}
/** `clientId`: the registered sign-in client whose token made the call (plan v3.2 lane ID); absent for the Rovara CLI. */
export interface DeveloperCaller {
  developerId: string; sessionId: string; amr: DeveloperSignInMethod; name: string; slackUserId?: string; email?: string; clientId?: string;
  /** DEC 236h: set only for the Rovara web app's own sign-in client (registered with full access AND marked `webApp` by the operator), from its registration; never for the Rovara CLI's token, a scoped client's, or another full-access client's. */
  webApp?: true;
}

/**
 * #1648 (owner decision 2026-11-28): who may change a company's people (a role, a removal, a hand-over, an invite's resend): the Rovara web app's own client, and the
 * Rovara CLI's own token, so an owner or admin who never opens the website can run their company. `authenticateCaller` names the client of every other token
 * (`clientId`), so no `clientId` is the CLI's; any other sign-in client, even with full access, is still refused.
 */
export function changesCompanyPeople(caller: Pick<DeveloperCaller, "clientId" | "webApp">): boolean {
  return caller.webApp === true || caller.clientId === undefined;
}

/** One structured log line. Only event names, reasons and error names: never payloads or secrets. */
function logDeveloperEvent(entry: Record<string, unknown>): void {
  console.log(JSON.stringify({ component: "broker", ...entry }));
}
const errorName = (error: unknown) => (error instanceof Error ? error.name : "UnknownError");

/** The broker's channel-members check (FR-013) through the DeveloperIdentity function. */
export function channelMembersThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: ChannelMembersRequest) => Promise<ChannelMembersResponse> {
  return createChannelMembersForwarder(invoke, logDeveloperEvent);
}
/** C0: one fresh proof through DeveloperIdentity. Any old or malformed reply fails closed. */
export function taskPersonProofThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: TaskPersonProofRequest) => Promise<TaskPersonProofResponse> {
  return createTaskPersonProofForwarder(invoke, logDeveloperEvent);
}
/** E: complete fresh channel identities through DeveloperIdentity. Partial or malformed replies fail closed. */
export function taskChannelPeopleThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: TaskChannelPeopleRequest) => Promise<TaskChannelPeopleResponse> {
  return createTaskChannelPeopleForwarder(invoke, logDeveloperEvent);
}
/** E: strict metered display transport. Any missing or malformed usage seals the caller's admission. */
export function taskPeopleDisplayReadThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: TaskPeopleDisplayReadRequest) => Promise<TaskPeopleDisplayReadResponse> {
  return createTaskPeopleDisplayReadForwarder(invoke, logDeveloperEvent);
}
/** R10: bound channels' names and privacy through the DeveloperIdentity function; keeps only well-formed entries. */
export function channelInfoThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: ChannelInfoRequest) => Promise<ChannelInfoResponse> {
  return createChannelInfoForwarder(invoke, logDeveloperEvent);
}
/** A12: who owns a verified email, through DeveloperIdentity; fails closed as slack_unavailable. */
export function slackUserByEmailThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: SlackUserByEmailRequest) => Promise<SlackUserByEmailResponse> {
  return createSlackUserByEmailForwarder(invoke, logDeveloperEvent);
}
/** A13: the bot token's auth.test, through DeveloperIdentity. Slack's refusal code passes through. */
export function slackAuthCheckThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (workspace?: SlackWorkspaceScope) => Promise<SlackAuthCheckResponse> {
  return createSlackAuthCheckForwarder(invoke, logDeveloperEvent);
}
/** E9: ends a developer's sessions through DeveloperIdentity. */
export function endDeveloperSessionsThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: EndDeveloperSessionsRequest) => Promise<EndDeveloperSessionsResponse> {
  return createEndDeveloperSessionsForwarder(invoke, logDeveloperEvent);
}
/** #634: a person's chosen name, through DeveloperIdentity. */
export function setDisplayNameThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: SetDisplayNameRequest) => Promise<SetDisplayNameResponse> {
  return createSetDisplayNameForwarder(invoke, logDeveloperEvent);
}

/**
 * #634 (ported from an earlier private release): `PUT /v1/dev/me/name`, the signed-in person sets their own name. The person is the
 * verified caller, never anything the body carries; the body is the name alone (`SetMyNameBodySchema`). A sign-in then leaves the name alone.
 */
async function setMyName(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest): Promise<SetMyNameResponse> {
  const body = SetMyNameBodySchema.safeParse(jsonBody(request));
  if (!body.success) throw agentXError("CONFIG_INVALID", `name: ${body.error.issues[0]?.message ?? "give a name of 1 to 80 characters"}`);
  const set = deps.developer.setDisplayName;
  if (set === undefined) throw agentXError("NOT_FOUND", "choosing your own name is not set up in this deployment");
  const answer = await set({ kind: "set-display-name", developerId: caller.developerId, name: body.data.name });
  if (answer.ok) {
    // This path has no company in scope (the caller is a person), so it uses the file's one company-less logger, already in the inventory, rather than a new console call.
    logDeveloperEvent({ event: "developer.display_name_chosen", developerId: caller.developerId });
    // #661: the person's tasks take the new name. Best effort: the name is already theirs, so a failure here is logged, not answered.
    try {
      const renamed = await renameTaskOwner(deps.documentClient, deps.tableName, caller.developerId, answer.name);
      logDeveloperEvent({ event: "developer.tasks_renamed", developerId: caller.developerId, ...renamed });
    } catch (error) {
      logDeveloperEvent({ event: "developer.tasks_rename_failed", developerId: caller.developerId, error: errorName(error) });
    }
    return { name: answer.name, nameChosen: true };
  }
  if (answer.error === "not_found") throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  if (answer.error === "invalid_request") throw agentXError("CONFIG_INVALID", "name: give a name of 1 to 80 characters, with no email address");
  throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not reach its sign-in service; try again");
}

/** Spec 063: the sign-in clients' registry, through the sign-in Lambda that owns it. Throws when it cannot be reached. */
// Only these two company-admin operations can be built by broker code.
// DEC 254h: a pre-approval always carries the SHA-256 of the invite link secret the route made for it; the secret never leaves the broker.
type CompanyPreapprovalRequest =
  | { kind: "company-preapprove"; companyId: string; email: string; role: "member"; expiresInHours: number; createdBy: string; inviteHash: string }
  | { kind: "company-preapproval-resend"; companyId: string; emailHash: string; expiresInHours: number; createdBy: string; inviteHash: string }
  | { kind: "company-preapproval-withdraw"; companyId: string; emailHash: string; createdBy: string };
const CompanyPreapprovalInvoke = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("company-preapprove"), companyId: OrgIdSchema, email: z.string().trim().min(3).max(320).email(), role: z.literal("member"), expiresInHours: z.number().int().min(1).max(720), createdBy: z.string().regex(/^[a-f0-9]{64}$/), inviteHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ kind: z.literal("company-preapproval-resend"), companyId: OrgIdSchema, emailHash: z.string().regex(/^[a-f0-9]{64}$/), expiresInHours: z.number().int().min(1).max(720), createdBy: z.string().regex(/^[a-f0-9]{64}$/), inviteHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ kind: z.literal("company-preapproval-withdraw"), companyId: OrgIdSchema, emailHash: z.string().regex(/^[a-f0-9]{64}$/), createdBy: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);
const PreapprovalExpiry = z.number().int().positive();
export function companyPreapprovalsThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: CompanyPreapprovalRequest) => Promise<false | { expiresAt?: number }> {
  return async (request) => {
    const parsed = CompanyPreapprovalInvoke.safeParse(request);
    if (!parsed.success) return false;
    const answer = await invokeIdentityLambda(invoke, parsed.data, (reply) => reply.ok !== true ? (reply.ok === false ? false : undefined)
      : reply.expiresAt === undefined ? {} : PreapprovalExpiry.safeParse(reply.expiresAt).success ? { expiresAt: reply.expiresAt as number } : undefined, "developer.company_preapproval", logDeveloperEvent);
    return typeof answer === "object" && answer !== null && !("ok" in answer) ? answer : false;
  };
}

/** The signed-in caller and session are pinned by Code. The operator's code travels only as a hash. */
const GithubCreationBody = z.object({ mode: z.literal("github"), name: CompanySelfServeNameSchema, requestId: z.uuid() }).strict();
const signupPerson = z.string().regex(/^[a-f0-9]{64}$/);
const CompanySelfCreateInvoke = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("company-self-create"), personId: signupPerson, name: CompanySelfServeNameSchema, codeHash: CompanyInviteCodeHashSchema }).strict(),
  z.object({ kind: z.literal("company-github-create"), personId: signupPerson, sessionId: z.uuid(), name: CompanySelfServeNameSchema, requestId: z.uuid() }).strict(),
  z.object({ kind: z.literal("company-github-check"), personId: signupPerson, sessionId: z.uuid() }).strict(),
]);
const CompanySelfCreateReply = z.union([
  z.object({ ok: z.literal(true), companyId: OrgIdSchema, companyName: z.string().min(1).max(80) }).strict(),
  z.object({ ok: z.literal(true), eligible: z.boolean() }).strict(),
  z.object({ ok: z.literal(false), error: z.enum(["refused", "already_member", "rate_limited", "conflict", "unavailable"]) }).strict(),
]);
type CompanySelfCreateRequest = z.infer<typeof CompanySelfCreateInvoke>;
export type CompanySelfCreateAnswer = z.infer<typeof CompanySelfCreateReply>;
export function companySelfCreateThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: CompanySelfCreateRequest) => Promise<CompanySelfCreateAnswer> {
  return async (request) => {
    const parsed = CompanySelfCreateInvoke.safeParse(request);
    if (!parsed.success) return { ok: false, error: "unavailable" };
    const answer = await invokeIdentityLambda(invoke, parsed.data, (reply) => { const read = CompanySelfCreateReply.safeParse(reply); return read.success ? read.data : undefined; }, "developer.company_self_create", logDeveloperEvent);
    const read = CompanySelfCreateReply.safeParse(answer);
    return read.success ? read.data : { ok: false, error: "unavailable" };
  };
}

/** DEC 254a: what an install administrator's changes and list ask of the sign-in Lambda, which owns the codes. */
type CompanyInviteRequest =
  | { kind: "company-invite-create"; codeHash: string; expiresInHours: number; createdBy: string }
  | { kind: "company-invite-list" }
  | { kind: "company-invite-revoke"; codeId: string; createdBy: string }
  | { kind: "company-self-serve-set"; open: boolean; createdBy: string };
export interface CompanyInviteRegistry {
  create(codeHash: string, expiresInHours: number, createdBy: string): Promise<string>;
  list(): Promise<CompanyInviteList>;
  /** False: no live code has that id. */
  revoke(codeId: string, createdBy: string): Promise<boolean>;
  setSelfServe(open: boolean, createdBy: string): Promise<void>;
}
const Person = z.string().regex(/^[a-f0-9]{64}$/);
const CompanyInviteInvoke = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("company-invite-create"), codeHash: CompanyInviteCodeHashSchema, expiresInHours: z.number().int().min(1).max(720), createdBy: Person }).strict(),
  z.object({ kind: z.literal("company-invite-list") }).strict(),
  z.object({ kind: z.literal("company-invite-revoke"), codeId: CompanyInviteCodeIdSchema, createdBy: Person }).strict(),
  z.object({ kind: z.literal("company-self-serve-set"), open: z.boolean(), createdBy: Person }).strict(),
]);
export function companyInvitesThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): CompanyInviteRegistry {
  const unreachable = () => agentXError("RUNTIME_UNAVAILABLE", "Rovara could not reach its sign-in service; try again");
  const ask = async <T>(request: CompanyInviteRequest, read: (reply: Record<string, unknown>) => T | undefined, notFound?: T): Promise<T> => {
    const parsed = CompanyInviteInvoke.safeParse(request);
    if (!parsed.success) throw agentXError("CONFIG_INVALID", "that invite code change is not one Rovara can make");
    const answer = await invokeIdentityLambda(invoke, parsed.data, (reply) => reply.ok === true ? read(reply) : reply.ok === false && reply.error === "not_found" && notFound !== undefined ? notFound : undefined, "developer.company_invites", logDeveloperEvent);
    if (typeof answer === "object" && answer !== null && "ok" in answer && (answer as { ok: unknown }).ok === false) throw unreachable();
    return answer as T;
  };
  return {
    create: (codeHash, expiresInHours, createdBy) => ask({ kind: "company-invite-create", codeHash, expiresInHours, createdBy }, (reply) => CompanyInviteCodeIdSchema.safeParse(reply.codeId).success ? reply.codeId as string : undefined),
    list: () => ask({ kind: "company-invite-list" }, (reply) => {
      const { ok: _ok, ...rest } = reply; void _ok;
      const parsed = CompanyInviteListSchema.safeParse(rest);
      return parsed.success ? parsed.data : undefined;
    }),
    revoke: (codeId, createdBy) => ask<boolean>({ kind: "company-invite-revoke", codeId, createdBy }, () => true, false),
    setSelfServe: async (open, createdBy) => { await ask({ kind: "company-self-serve-set", open, createdBy }, () => true); },
  };
}

export function signInClientsThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): SignInClientRegistry {
  return createSignInClientsForwarder(invoke, logDeveloperEvent);
}

/** E12 (Q8): a public channel by name through DeveloperIdentity; fails closed as slack_unavailable. */
export function channelByNameThroughLambda(invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult>): (request: ChannelByNameRequest) => Promise<ChannelByNameResponse> {
  return createChannelByNameForwarder(invoke, logDeveloperEvent);
}

/** The broker's copy of each method's enabled-since cutoff (FR-045), from its environment. */
export function developerSinceFromEnvironment(env: NodeJS.ProcessEnv): { slack?: number; oidc?: number; github?: number } {
  const slack = methodSince(env.DEVELOPER_SIGNIN_SLACK_SINCE);
  const oidc = methodSince(env.DEVELOPER_OIDC_SINCE);
  const github = methodSince(env.DEVELOPER_GITHUB_SINCE);
  return { ...(slack === undefined ? {} : { slack }), ...(oidc === undefined ? {} : { oidc }), ...(github === undefined ? {} : { github }) };
}
/** DEC 254h: GitHub sign-in is on when its own switch is (#1614: company mode is the only mode). */
export const githubSignInFromEnvironment = (env: NodeJS.ProcessEnv): boolean => env.DEVELOPER_SIGNIN_GITHUB === "enabled";
const methodName = (amr: DeveloperSignInMethod) => (amr === "slack" ? "Slack" : amr === "github" ? "GitHub" : "Company");

/** The sign-in server's public keys, read by invoking DeveloperIdentity's JWKS route (D17). */
export function developerKeysThroughLambda(invoke: (payload: Uint8Array, options?: { abortSignal: AbortSignal }) => Promise<ChannelMembersInvokeResult>): (read?: ServerKeyRead) => Promise<unknown[]> {
  return createDeveloperKeysForwarder(invoke, logDeveloperEvent);
}

const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";

export function developerClaims(claims: Record<string, unknown> | undefined, config: DeveloperApiConfiguration): { developerId: string; sessionId: string; amr: DeveloperSignInMethod } {
  if (claims === undefined || claims.iss !== config.issuer || claims.aud !== DEVELOPER_TOKEN_AUDIENCE || claims.env !== config.env) {
    throw agentXError("AUTH_REQUIRED", "this route needs a Rovara developer sign-in; run agentx login <url>");
  }
  if (typeof claims.sub !== "string" || !/^[a-f0-9]{64}$/.test(claims.sub) || typeof claims.sid !== "string" || claims.sid === "") {
    throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  }
  const amr = claims.amr;
  if (amr !== "slack" && amr !== "oidc" && amr !== "github") throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  if (config.methods[amr] !== true) {
    throw agentXError("AUTH_REQUIRED", `${methodName(amr)} sign-in is turned off in this environment; sign in another way with agentx login <url>`);
  }
  return { developerId: claims.sub, sessionId: claims.sid, amr };
}

async function getSignIn<T>(deps: DeveloperRouteDependencies, pk: string): Promise<T | undefined> {
  const response = await deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: { pk, sk: META }, ConsistentRead: true })) as { Item?: T };
  return response.Item;
}

/** The stored sign-in identity must still seat the person this session was issued to. */
async function requireSessionSurvivor(deps: DeveloperRouteDependencies, session: SessionRecord, refused: () => Error): Promise<void> {
  if (session.signedInId === undefined) return;
  try {
    // A hop whose read FAILS is not a revoked hop: it answers the retryable 503 and ends nothing (membership-read.ts); a walk that refuses (a revoked hop, a cycle, another survivor) is the refusal.
    const walk = await mergeSurvivor((id) => readingMembership(() => getSignIn(deps, `DEVELOPER#${id}`)), session.signedInId);
    if (walk.survivorId !== session.developerId) throw refused();
  } catch (error) { rethrowMembershipReadFailure(error); throw refused(); }
}

/** Reuse consistent sign-in identity reads within one verifier/request, never across requests. */
function withSignInReads(deps: DeveloperRouteDependencies): DeveloperRouteDependencies {
  const client = deps.documentClient;
  const signInTable = deps.developer.signInTableName;
  const people = new Map<string, Promise<unknown>>();
  return { ...deps, documentClient: { send(command: unknown): Promise<unknown> {
    if (!(command instanceof GetCommand) || command.input.TableName !== signInTable || command.input.ConsistentRead !== true
      || command.input.Key?.sk !== META || typeof command.input.Key.pk !== "string" || !command.input.Key.pk.startsWith("DEVELOPER#")) return client.send(command);
    const id = command.input.Key.pk;
    const prior = people.get(id);
    if (prior !== undefined) return prior;
    const read = client.send(command);
    people.set(id, read);
    return read;
  } } };
}

function usesCompanySignIn(session: SessionRecord): boolean {
  return session.amr === "oidc" || session.amr === "github" || (session.amr === "slack" && session.installMethod !== undefined);
}

async function sessionCompanyId(deps: DeveloperRouteDependencies, session: SessionRecord, scope: ReturnType<typeof boundedCompanyReads>, resolvedCompany?: string): Promise<string | undefined> {
  return resolvedCompany ?? await (deps.serverReadBudget === undefined ? scope.read(() => resolveCompany(deps.companies, session.developerId)) : resolveCompany(deps.companies, session.developerId));
}

const CompanySessionRecordSchema = z.object({
  sessionId: z.string().uuid(), developerId: z.string().regex(/^[a-f0-9]{64}$/), amr: z.enum(["oidc", "slack", "github"]),
  companyId: OrgIdSchema, startedAt: z.iso.datetime(), endsAt: z.number().finite(),
  reviewExpiresAt: z.number().finite().optional(), installMethod: z.literal(true).optional(),
});

async function parseCompanySessionRecord(
  deps: DeveloperRouteDependencies,
  scope: ReturnType<typeof boundedCompanyReads>,
  session: SessionRecord,
): Promise<z.infer<typeof CompanySessionRecordSchema>> {
  const candidate = deps.serverReadBudget === undefined ? await scope.read(async () => session) : session;
  const parsed = CompanySessionRecordSchema.safeParse(candidate);
  if (!parsed.success) throw new Error("session record");
  return parsed.data;
}

function isCompanyIssuerPolicyActive(issuer: z.infer<typeof CompanyIssuerRecord>, startedAt: string): boolean {
  if (!issuer.enabled) return false;
  if (issuer.requiredValues.length > 0 && issuer.requiredClaim === undefined) return false;
  return !startedBeforeMethodOn(startedAt, Math.max(issuer.enabledSince, issuer.since ?? 0));
}

async function verifyCompanyIssuerSession(
  deps: DeveloperRouteDependencies,
  scope: ReturnType<typeof boundedCompanyReads>,
  companyId: string,
  session: SessionRecord,
  parsed: z.infer<typeof CompanySessionRecordSchema>,
): Promise<DeveloperRecord | undefined> {
  const key = companyIssuerKey(companyId);
  const response = await readingMembership(() => scope.client.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: key, ConsistentRead: true }))) as { Item?: unknown };
  // DEC 254b (a): a company with no issuer row signs in only through the install's own OIDC (the shared method), and only a session the sign-in
  // server marked so; the install's switch and since time then hold, as for the built-in company. A company with any issuer row never takes it.
  if (response.Item === undefined) {
    if (parsed.installMethod !== true || deps.developer.methods[parsed.amr] !== true) throw new Error("shared method");
    scope.check();
    return undefined;
  }
  if (parsed.installMethod !== undefined) throw new Error("shared method");
  const issuer = CompanyIssuerRecord.extend({ pk: z.literal(key.pk), sk: z.literal("OIDC") }).safeParse(response.Item);
  if (!issuer.success || !isCompanyIssuerPolicyActive(issuer.data, session.startedAt)) throw new Error("issuer policy");
  const developer = await readingMembership(() => getSignIn<DeveloperRecord>({ ...deps, documentClient: scope.client }, `DEVELOPER#${session.developerId}`));
  if (developer === undefined || developer.provider !== "oidc"
    || developer.issuer !== issuer.data.issuer.replace(/\/+$/, "") || developer.revoked !== false) throw new Error("issuer identity");
  scope.check();
  return developer;
}

/** Company policy is selected only from live membership and the stored session (OIDC, and since DEC 254e Slack too).
 * Fixed-size reads share one budget and the host's existing SDK timeout; no cache or token company.
 * Undefined: the session is held to the install's own method (the built-in company, a shared-method session of a company with no issuer, or a
 * Slack session of a company whose install workspace is bound to it). */
async function companyOidcSession(deps: DeveloperRouteDependencies, session: SessionRecord, resolvedCompany?: string): Promise<DeveloperRecord | undefined> {
  // DEC 254e: a Slack session is checked here when it carries the shared-method mark (the sign-in server rechecks every Slack session at refresh,
  // as before); an OIDC session always.
  // DEC 254h/254n: a GitHub session always, marked or not, as OIDC (an unmarked one is held to the built-in company; GitHub is only the shared method).
  if (deps.companies === undefined || !usesCompanySignIn(session)) return undefined;
  try {
    const scope = deps.serverReadBudget ?? boundedCompanyReads(deps.documentClient, deps.now);
    const companyId = await sessionCompanyId(deps, session, scope, resolvedCompany);
    if ((session.companyId ?? IMPLICIT_COMPANY_ID) !== companyId) throw new Error("session company");
    if (companyId === IMPLICIT_COMPANY_ID) {
      if (session.installMethod !== undefined) throw new Error("session method");
      return undefined;
    }
    const parsed = await parseCompanySessionRecord(deps, scope, session);
    return await verifyCompanyIssuerSession(deps, scope, companyId, session, parsed);
  } catch (error) {
    // The session company's membership, the company's sign-in settings and the identity row are reads: one that FAILED is the retryable 503 (membership-read.ts), never "your sign-in has ended".
    rethrowMembershipReadFailure(error);
    throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  }
}

export async function authenticateDeveloper(deps: DeveloperRouteDependencies, claims: Record<string, unknown> | undefined): Promise<DeveloperCaller> {
  // Delay only OIDC's install-wide switch until the authenticated session can select its policy.
  const config = deps.companies === undefined ? deps.developer : { ...deps.developer, methods: { ...deps.developer.methods, oidc: true } };
  const token = developerClaims(claims, config);
  try {
    return await authenticateSession(deps, token, undefined, true);
  }
  catch (error) {
    if (deps.companies !== undefined && token.amr === "oidc" && !(error instanceof AgentXError)) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
    throw error;
  }
}

function assertLiveDeveloperSession(
  session: SessionRecord | undefined,
  token: { developerId: string; amr: DeveloperSignInMethod },
  nowSeconds: number,
): asserts session is SessionRecord {
  if (session === undefined || session.developerId !== token.developerId || session.revokedAt !== undefined || session.endsAt <= nowSeconds) {
    throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  }
  // Spec 063 FR-003: a registered client's session never acts on Rovara, whatever token names it.
  if (session.clientId !== undefined || session.amr !== token.amr) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
}

function assertInstallMethodStillActive(
  deps: DeveloperRouteDependencies,
  amr: DeveloperSignInMethod,
  startedAt: string,
  checkInstallEnabled: boolean,
): void {
  if (checkInstallEnabled && deps.companies !== undefined && amr === "oidc" && !deps.developer.methods.oidc) {
    throw agentXError("AUTH_REQUIRED", "Company sign-in is turned off in this environment; sign in another way with agentx login <url>");
  }
  // The broker may only read the sign-in table (R13), so it refuses; the token endpoint revokes the
  // session at its next refresh.
  if (startedBeforeMethodOn(startedAt, deps.developer.since?.[amr])) {
    const label = amr === "slack" ? "Slack" : amr === "github" ? "GitHub" : "company sign-in";
    throw agentXError("AUTH_REQUIRED", `your sign-in ended when ${label} was turned off; sign in again with agentx login <url>`);
  }
}

async function authenticateSession(deps: DeveloperRouteDependencies, token: { developerId: string; sessionId: string; amr: DeveloperSignInMethod }, storedSession?: SessionRecord, checkInstallEnabled = false): Promise<DeveloperCaller> {
  deps = withSignInReads(deps);
  const session = storedSession ?? await getSignIn<SessionRecord>(deps, `SESSION#${token.sessionId}`);
  assertLiveDeveloperSession(session, token, Math.floor(deps.now() / 1000));
  // Only the server-side signed-in identity may keep the person this session was issued to.
  await requireSessionSurvivor(deps, session, () => agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN));
  const companyDeveloper = await companyOidcSession(deps, session);
  if (companyDeveloper === undefined) assertInstallMethodStillActive(deps, token.amr, session.startedAt, checkInstallEnabled);
  const developer = companyDeveloper ?? await getSignIn<Pick<DeveloperRecord, "displayName" | "provider" | "subject" | "slackUserId" | "email" | "revoked" | "sessionsEndedAt">>(deps, `DEVELOPER#${token.developerId}`);
  if (developer === undefined || developer.revoked) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  if (endedByAdmin(sessionEndBasis(session), developer.sessionsEndedAt)) {
    // E9: D16's per-request check ends the session at once; the token endpoint revokes it at its next refresh.
    throw agentXError("AUTH_REQUIRED", "a Rovara admin ended your sign-in; run agentx login <url> again");
  }
  return {
    ...token,
    name: profileDisplayName(developer) ?? developer.displayName, // DEC 254p (a): a GitHub name is clean text (github-profile.ts); anyone else's is as stored
    ...(developer.slackUserId === undefined ? {} : { slackUserId: developer.slackUserId }),
    ...(developer.email === undefined ? {} : { email: developer.email }),
  };
}

/** Rechecks an opaque browser-cookie session against DeveloperIdentity on every page/API request. */
export async function authenticateDeveloperSessionId(deps: DeveloperRouteDependencies, sessionId: string): Promise<DeveloperCaller> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  try {
    const session = await getSignIn<SessionRecord>(deps, `SESSION#${sessionId}`);
    if (session === undefined || (session.amr !== "slack" && session.amr !== "oidc")
      || session.reviewExpiresAt === undefined || session.reviewExpiresAt <= Math.floor(deps.now() / 1000)) {
      throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
    }
    return await authenticateSession(deps, { developerId: session.developerId, sessionId, amr: session.amr }, session);
  } catch (error) {
    if (deps.companies !== undefined && !(error instanceof AgentXError)) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
    throw error;
  }
}

/** C4: the most grant rows one person's web proof reads (one row per project they hold). More than this is unreadable, so a refusal. */
export const WEB_PROOF_GRANT_ROWS_MAX = 500;

/** Every item under `pk` with the sort key prefix, following LastEvaluatedKey through each page. */
async function queryAll<T>(deps: DeveloperRouteDependencies, pk: string, prefix: string, maxItems?: number): Promise<T[]> {
  const items: T[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const response = await deps.documentClient.send(new QueryCommand({
      TableName: deps.tableName,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
      ...(start === undefined ? {} : { ExclusiveStartKey: start }),
      ConsistentRead: true,
    })) as { Items?: T[]; LastEvaluatedKey?: Record<string, unknown> };
    items.push(...(response.Items ?? []));
    if (maxItems !== undefined && items.length > maxItems) throw agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
    start = response.LastEvaluatedKey;
  } while (start !== undefined);
  return items;
}

/** Channel names are for display only: they never hold the projects list near a timeout. */
const CHANNEL_NAMES_DEADLINE_MS = 5_000;
const REVISION_READS_AT_ONCE = 8;

/** `fn` over every item, at most `limit` at a time, results in the items' order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The latest revision's number and task policy: the only fields read, so only they are fetched. */
async function latestDefinition(deps: DeveloperRouteDependencies, project: string, companyId?: string): Promise<{ revision: number; developerTasks?: unknown } | undefined> {
  // A company's projects live only in its own partition. #1650: no company (or the built-in one) has none.
  const named = namedCompany(companyId);
  return named === undefined ? undefined : namedCompanyDefinition(deps, named, project);
}

/**
 * DEC 254zzz80: a named company's project's latest revision (the core's order, company-layout.ts) and its task policy. An archived project (its META row) stays listed but takes no
 * new work, as the core engine refuses it: its policy is a stored null, which developerTaskPolicy reads as tasks and channel access off (fail closed). The META row is read
 * once: it decides both "deleted" and "archived" (E2E-C alarm 1).
 */
async function namedCompanyDefinition(deps: DeveloperRouteDependencies, company: OrgId, project: string): Promise<{ revision: number; developerTasks?: unknown } | undefined> {
  const meta = (await deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: projectMetaKey(company, project), ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined)?.Item;
  if (meta?.status === "deleted") return undefined;
  // One project whose current revision cannot be read (arch rule 9 refuses it wherever that project itself is read) is left out, never read from an older revision.
  const row = await readNamedCompanyRevisionRow(deps.documentClient, deps.tableName, company, project).catch((error: unknown) => { if (!isProjectUnreadable(error)) throw error; logProjectLeftOut(company, project); return undefined; });
  if (row === undefined) return undefined;
  const definition = row.definition as { revision: number; developerTasks?: unknown };
  return { revision: definition.revision, developerTasks: projectMetaArchived(meta, company) ? null : definition.developerTasks };
}

/**
 * Each named project's latest revision and task policy; projects with no revision are left out. E2E-C alarm 1: a fixed, small number of reads for any number of projects
 * (batched META, catalogue and revision reads, company-project-definitions.ts), with exactly namedCompanyDefinition's decisions.
 */
export async function projectsWithPolicy(deps: DeveloperRouteDependencies, names: readonly string[], companyId?: string): Promise<Map<string, { revision: number; policy: DeveloperTaskPolicy }>> {
  const unique = [...new Set(names)].sort();
  const found = new Map<string, { revision: number; policy: DeveloperTaskPolicy }>();
  // A company's projects live only in its own partition. #1650: no company (or the built-in one) has none.
  const named = namedCompany(companyId);
  if (named === undefined || unique.length === 0) return found;
  const definitions = await readNamedCompanyDefinitions(deps.documentClient, deps.tableName, named, unique, (project) => logProjectLeftOut(named, project));
  for (const name of unique) {
    const definition = definitions.get(name);
    // developerTaskPolicy fails closed: a policy that no longer parses turns tasks and channel access off.
    if (definition !== undefined) found.set(name, { revision: definition.revision, policy: developerTaskPolicy(definition) });
  }
  return found;
}

function companySlackMode(deps: DeveloperRouteDependencies): boolean {
  return deps.workspaces !== undefined || deps.companies !== undefined || deps.developer.companies !== undefined;
}

/** The channel-members check, failing closed (and logged by error name) when it throws. */
function safeChannelMembers(deps: DeveloperRouteDependencies): (request: ChannelMembersRequest) => Promise<ChannelMembersResponse> {
  return async (request) => {
    try {
      // Without the workspace service only the install's own team is ever asked about (bindingsOf gives it to the implicit company alone), as before company mode.
      if (companySlackMode(deps) && deps.workspaces !== undefined) {
        const scope = SlackWorkspaceScopeSchema.safeParse(request.workspace);
        if (!scope.success || deps.workspaces === undefined || await deps.workspaces.requireCompany(scope.data.teamId) !== scope.data.companyId) return SLACK_UNAVAILABLE;
      }
      return await deps.developer.channelMembers(request);
    } catch (error) {
      logDeveloperEvent({ event: "developer.channel_members_failed", reason: "threw", error: errorName(error) });
      return SLACK_UNAVAILABLE;
    }
  };
}

async function assertChannelInfoWorkspaceAllowed(deps: DeveloperRouteDependencies, workspace?: SlackWorkspaceScope): Promise<void> {
  if (!companySlackMode(deps)) return;
  if (workspace === undefined || deps.workspaces === undefined || await deps.workspaces.requireCompany(workspace.teamId) !== workspace.companyId) {
    throw new SlackWorkspaceRefused();
  }
}

async function fetchChannelInfoBatch(
  channelInfo: NonNullable<DeveloperApiConfiguration["channelInfo"]>,
  channelIds: string[],
  workspace: SlackWorkspaceScope | undefined,
  expired: Promise<"deadline">,
): Promise<Extract<ChannelInfoResponse, { ok: true }> | undefined> {
  let answer: ChannelInfoResponse | "deadline";
  try {
    answer = await Promise.race([channelInfo({ kind: "channel-info", channelIds, ...(workspace === undefined ? {} : { workspace }) }), expired]);
  } catch (error) {
    logDeveloperEvent({ event: "developer.channel_info_failed", reason: "threw", error: errorName(error) });
    return undefined;
  }
  if (answer === "deadline") {
    logDeveloperEvent({ event: "developer.channel_info_failed", reason: "deadline" });
    return undefined;
  }
  return answer.ok ? answer : undefined;
}

/**
 * Channel names and privacy, best effort: without them the channels are listed by ID (R10).
 * Privacy comes from DeveloperIdentity's 10-minute cache. The whole lookup has one deadline.
 */
async function channelNames(deps: DeveloperRouteDependencies, channelIds: readonly string[], workspace?: SlackWorkspaceScope): Promise<Map<string, { name: string; isPrivate: boolean }>> {
  const names = new Map<string, { name: string; isPrivate: boolean }>();
  await assertChannelInfoWorkspaceAllowed(deps, workspace);
  const channelInfo = deps.developer.channelInfo;
  if (channelInfo === undefined || channelIds.length === 0) return names;
  const unique = [...new Set(channelIds)].sort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deps.developer.channelInfoDeadlineMs ?? CHANNEL_NAMES_DEADLINE_MS);
  });
  const onFailure = () => (workspace === undefined ? names : new Map<string, { name: string; isPrivate: boolean }>());
  try {
    for (let start = 0; start < unique.length; start += CHANNEL_MEMBERS_MAX_CHANNELS) {
      const answer = await fetchChannelInfoBatch(channelInfo, unique.slice(start, start + CHANNEL_MEMBERS_MAX_CHANNELS), workspace, expired);
      if (answer === undefined) return onFailure();
      for (const channel of answer.channels) names.set(channel.channelId, { name: channel.name, isPrivate: channel.isPrivate });
    }
    return names;
  } finally {
    clearTimeout(timer);
  }
}

/** A private channel is flagged by ID only: its name never leaves the control plane (R10). */
const describeChannel = (channelId: string, names: Map<string, { name: string; isPrivate: boolean }>) => {
  const known = names.get(channelId);
  if (known === undefined) return { channelId };
  return known.isPrivate ? { channelId, isPrivate: true } : { channelId, name: known.name, isPrivate: false };
};

/**
 * FR-013.1: `developer` and `administrator` rows are grants. A developer ID is built like an admin
 * owner key, so an admin's `administrator` rows sit under the same key when both sign in through one
 * IdP, and that person may use the projects they administer (#630).
 */
async function grantsOf(deps: DeveloperRouteDependencies, caller: ProjectAccessSubject, companyId?: string): Promise<string[]> {
  return (await grantRowsOf(deps, caller.developerId, companyId))
    .filter((membership) => mayUseProject(membership.role))
    .map((membership) => membership.projectName);
}

/**
 * The same dependencies with every read marked: a store read that throws is the one retryable failure (membership-read.ts). Only the SEND is marked, so a refusal the code itself decides (a person
 * with more grant rows than the web proof reads) stays a refusal and is never mistaken for a failed read.
 */
function markedReads(deps: DeveloperRouteDependencies): DeveloperRouteDependencies {
  return { ...deps, documentClient: { send: (command: unknown) => readingMembership(() => deps.documentClient.send(command)) } };
}

/**
 * A person's grant rows for the company named by their LIVE membership, read from its own partition only (`ORG#<company>#MEMBER#<person>`, company-layout.ts); a row there whose
 * keys disagree with its project name, or that names another company, is never this company's grant. #1650: no company (or the built-in one) has no grants.
 */
async function grantRowsOf<T extends { pk?: unknown; sk?: unknown; projectName: string; role?: string }>(deps: DeveloperRouteDependencies, personId: string, companyId: string | undefined, maxItems?: number): Promise<T[]> {
  const company = namedCompany(companyId);
  if (company === undefined) return [];
  const pk = grantsPkFor(company, personId);
  const rows = await queryAll<T>(deps, pk, "PROJECT#", maxItems);
  return rows.filter((row) => row.pk === pk && typeof row.projectName === "string" && row.sk === `PROJECT#${row.projectName}` && ownPartitionRow(row as Record<string, unknown>, company));
}

/** The company of a person's LIVE membership (where their grants live), read now. #1650: no membership reader, or no named company, is refused. */
async function liveNamedCompany(deps: DeveloperRouteDependencies, personId: string): Promise<string> {
  const reader = deps.companies ?? deps.developer.companies;
  if (reader === undefined) throw noCompanyRefusal();
  return requireNamedCompany(await resolveCompany(reader, personId));
}

async function resolveBindingScopes(
  deps: DeveloperRouteDependencies,
  budget: ReturnType<typeof boundedCompanyReads>,
  workspace: SlackWorkspaceScope | undefined,
  companyId: string | undefined,
): Promise<SlackWorkspaceScope[]> {
  if (workspace !== undefined) return [workspace];
  return listSlackWorkspaceScopes({ client: budget.client, tableName: deps.tableName }, companyId!);
}

async function readScopedChannelBindings(
  deps: DeveloperRouteDependencies,
  budget: ReturnType<typeof boundedCompanyReads>,
  scope: SlackWorkspaceScope,
): Promise<SlackChannelBinding[]> {
  if (!SlackWorkspaceScopeSchema.safeParse(scope).success || await deps.workspaces!.requireCompany(scope.teamId) !== scope.companyId) {
    throw new SlackWorkspaceRefused();
  }
  // DEC 254zzz98 (review M1): a company's channel bindings live only in its own partition (`ORG#<company>#SLACK_BINDING#<team>`, slackChannelBindingPkFor), as the Slack
  // ingress, the dispatcher and the channel-link writer read and write them. A row there naming another company is dropped. #1650: no NAMED company, no bindings.
  const named = namedCompany(scope.companyId);
  if (named === undefined) throw new SlackWorkspaceRefused();
  const rows = await queryAll<SlackChannelBinding>({ ...deps, documentClient: budget.client }, slackChannelBindingPkFor(named, scope.teamId), channelBindingSortPrefix(SLACK_CHANNEL));
  if (rows.some((row) => row.teamId !== scope.teamId)) throw new SlackWorkspaceRefused();
  return rows.filter((row) => ownPartitionRow(row as unknown as Record<string, unknown>, named));
}

async function bindingsOf(deps: DeveloperRouteDependencies, workspace?: SlackWorkspaceScope, companyId?: string): Promise<SlackChannelBinding[]> {
  // #1650: every channel binding is a company's; with no Slack company wiring there are none.
  if (deps.workspaces === undefined) return [];
  if (workspace === undefined && companyId === undefined) throw new SlackWorkspaceRefused();
  const budget = boundedCompanyReads(deps.documentClient, deps.now);
  const scopes = await resolveBindingScopes(deps, budget, workspace, companyId);
  const bindings: SlackChannelBinding[] = [];
  for (const scope of scopes) bindings.push(...await readScopedChannelBindings(deps, budget, scope));
  return bindings;
}

/** A link paused because its channel became shared after it was linked (`pausedAt`, slack-channel-link.ts): no sharing target and no standing, until an owner or admin confirms it again. */
const bindingPaused = (row: SlackChannelBinding): boolean => typeof (row as { pausedAt?: unknown }).pausedAt === "string";
/** The bindings that serve: a paused link is left out. */
async function servingBindingsOf(deps: DeveloperRouteDependencies, workspace?: SlackWorkspaceScope, companyId?: string): Promise<SlackChannelBinding[]> {
  return (await bindingsOf(deps, workspace, companyId)).filter((row) => !bindingPaused(row));
}

async function callerWorkspace(deps: DeveloperRouteDependencies, caller: ProjectAccessSubject, record: unknown, teamId: unknown): Promise<SlackWorkspaceScope | undefined> {
  if (!companySlackMode(deps)) return undefined;
  try {
    // #1650: without the workspace service there is no company's workspace to post in.
    if (deps.workspaces === undefined) throw new SlackWorkspaceRefused();
    const scope = slackRecordScope(record, teamId);
    const company = await resolveCompany(deps.companies ?? deps.developer.companies, caller.developerId);
    if (company !== scope.companyId || await deps.workspaces.requireCompany(scope.teamId) !== company) throw new SlackWorkspaceRefused();
    return scope;
  } catch (error) { rethrowMembershipReadFailure(error); throw new SlackWorkspaceRefused(); }
}

/** One answer for every refusal at the access check, so it tells a caller nothing about why. */
const ACCESS_REFUSED = "this access check needs a signed-in person's token for this service, or a confidential service's own credentials";

/** A registered sign-in client, read from the sign-in table; undefined for an unknown ID or an unreadable row. */
async function signInClientOf(deps: DeveloperRouteDependencies, clientId: unknown): Promise<SignInClientRecord | undefined> {
  if (!SignInClientIdSchema.safeParse(clientId).success) return undefined;
  let response: { Item?: Record<string, unknown> };
  try { response = await deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: signInClientKey(clientId as string), ConsistentRead: true })) as typeof response; }
  catch (error) { if (deps.companies !== undefined) return undefined; throw error; }
  if (response.Item === undefined) return undefined;
  if (deps.companies !== undefined && (response.Item.entityType !== "SIGN_IN_CLIENT" || response.Item.sk !== `CLIENT#${String(clientId)}` || response.Item.pk !== "SIGNIN_CLIENTS")) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop the keys
  const { pk: _pk, sk: _sk, entityType: _type, ...rest } = response.Item;
  const parsed = SignInClientRecordSchema.safeParse(rest);
  return parsed.success && (deps.companies === undefined || parsed.data.clientId === clientId) ? parsed.data : undefined;
}

/** Every access refusal has the same bytes, including unreadable membership. */
async function clientCompany(deps: DeveloperRouteDependencies, client: SignInClientRecord, personId: string): Promise<string | undefined> {
  if (deps.companies === undefined) return undefined;
  try {
    const companyId = await resolveCompany(deps.companies, personId);
    if (client.installLevel !== true && (client.companyId ?? IMPLICIT_COMPANY_ID) !== companyId) throw new Error("client unavailable");
    return companyId;
  } catch (error) { rethrowMembershipReadFailure(error); throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED); }
}

/** RFC 6749 2.3.1 HTTP Basic client credentials, or undefined. */
function basicClientCredentials(authorization: string | undefined): { clientId: string; secret: string } | undefined {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec((authorization ?? "").trim());
  if (match === null) return undefined;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 1) return undefined;
  try {
    const formDecode = (text: string) => decodeURIComponent(text.replace(/\+/g, " "));
    return { clientId: formDecode(decoded.slice(0, colon)), secret: formDecode(decoded.slice(colon + 1)) };
  } catch {
    return undefined;
  }
}

function clientSecretMatches(secret: string, secretHash: string | undefined): boolean {
  if (secretHash === undefined || secret === "") return false;
  const given = createHash("sha256").update(secret).digest();
  const kept = Buffer.from(secretHash, "hex");
  return kept.length === given.length && timingSafeEqual(given, kept);
}

interface AccessCheckSubject {
  developerId: string;
  administrator: boolean;
  clientId: string;
  companyId: string | undefined;
  sessionFacts: AccessCheckContext["session"];
  signedInId: string | undefined;
  companyless: boolean;
  joinedByInvite: boolean;
  via: "token" | "client_secret";
}

async function authenticateAccessCheckSubject(
  deps: DeveloperRouteDependencies,
  authorization: string | undefined,
  requestedDeveloperId: string | undefined,
  nowSeconds: number,
  refused: () => Error,
): Promise<AccessCheckSubject> {
  const basic = basicClientCredentials(authorization);
  if (basic !== undefined) {
    const client = await signInClientOf(deps, basic.clientId);
    if (client === undefined || !clientSecretMatches(basic.secret, client.secretHash) || requestedDeveloperId === undefined) throw refused();
    const companyId = await clientCompany(deps, client, requestedDeveloperId);
    return {
      developerId: requestedDeveloperId, administrator: false, clientId: client.clientId, companyId,
      sessionFacts: undefined, signedInId: undefined, companyless: false, joinedByInvite: false, via: "client_secret",
    };
  }
  if (requestedDeveloperId !== undefined) throw refused();
  // DEC 253z: the person's own token is the one form that may answer for a person with no company yet (the web app's "create your company").
  const authenticated = await authenticateClientToken(deps, authorization, nowSeconds, { companyless: true });
  return {
    developerId: authenticated.developerId,
    administrator: authenticated.administrator,
    clientId: authenticated.client.clientId,
    companyId: authenticated.companyId,
    sessionFacts: { sessionId: authenticated.sessionId, amr: authenticated.amr, startedAt: authenticated.startedAt, administrator: authenticated.administrator },
    signedInId: authenticated.signedInId,
    companyless: authenticated.companyless === true,
    joinedByInvite: authenticated.joinedByInvite === true,
    via: "token",
  };
}

type AccessCheckCompanyFields = Pick<AccessCheckResponse, "companyId" | "companyRole" | "companyName" | "joinedByInvite">;
type AccessCheckPersonAccess = Awaited<ReturnType<typeof projectsAPersonUses>>;

async function installLayerAccessOf(
  deps: DeveloperRouteDependencies,
  developerId: string,
  refused: () => Error,
): Promise<{ access: AccessCheckPersonAccess; company: AccessCheckCompanyFields }> {
  // DEC 254: with Code's company layer off, the install's own company records (and a merged sign-in's survivor) decide; none: exactly the legacy read.
  const install = await installCompanyAccess(deps, developerId);
  if (install === "refused") throw refused();
  const access = install === undefined ? await projectsAPersonUses(deps, developerId) : install.access;
  return { access, company: install?.company ?? {} };
}

async function companylessAccessOf(
  deps: DeveloperRouteDependencies,
  client: DeveloperRouteDependencies["documentClient"],
  developerId: string,
): Promise<AccessCheckPersonAccess> {
  // DEC 253z: no company yet: who they are, no company fields, no projects. Nothing company-scoped is read.
  const person = await getSignIn<Pick<DeveloperRecord, "displayName" | "displayNameChosen" | "revoked">>({ ...deps, documentClient: client }, `DEVELOPER#${developerId}`);
  if (person === undefined || person.revoked !== false || typeof person.displayName !== "string") return undefined;
  return { displayName: person.displayName, nameChosen: person.displayNameChosen === true, projects: [], notices: [] };
}

async function resolveAccessCheckProjectsAndCompany(
  deps: DeveloperRouteDependencies,
  subject: AccessCheckSubject,
  refused: () => Error,
): Promise<{ access: AccessCheckPersonAccess; company: AccessCheckCompanyFields }> {
  if (deps.companies === undefined) return installLayerAccessOf(deps, subject.developerId, refused);
  const scope = boundedCompanyReads(deps.documentClient);
  if (subject.companyless) {
    const access = await companylessAccessOf(deps, scope.client, subject.developerId);
    scope.check();
    return { access, company: {} };
  }
  const access = await projectsAPersonUses({ ...deps, documentClient: scope.client }, subject.developerId, subject.companyId);
  // DEC 253z: the company, its role and its name, from live membership read on this call.
  if (subject.companyId === undefined) throw refused();
  let company: AccessCheckCompanyFields = await codeCompanyOf(deps, scope.client, subject.developerId, subject.companyId);
  // DEC 254b (f): only the person's own token, only Code's company layer, only for the company this answer names.
  if (subject.joinedByInvite && company.companyId === subject.companyId) company = { ...company, joinedByInvite: true };
  scope.check();
  return { access, company };
}

/**
 * Spec 063 FR-004: who a registered service's signed-in person is, and what they can use now. Asked with the person's
 * own token for that service (Bearer), or by developer ID with a confidential service's credentials (HTTP Basic). It
 * reads the live session, developer and grants each time, so an ended sign-in or a revoked developer answers 401 at
 * once. Administrator comes only from the person's own company sign-in (FR-005), so the developer-ID form never has it.
 */
export async function checkSignInAccess(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest): Promise<AccessCheckResponse & { githubSignup?: true }> {
  const refused = () => agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  const parsed = AccessCheckRequestSchema.safeParse(jsonBody(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the access check takes an optional developerId (64 hex characters) and nothing else");
  // Authentication and the Slack hint share this request's live identity reads.
  deps = withSignInReads(deps);
  const subject = await authenticateAccessCheckSubject(deps, request.headers.authorization, parsed.data.developerId, Math.floor(deps.now() / 1000), refused);
  const { access, company } = await resolveAccessCheckProjectsAndCompany(deps, subject, refused);
  if (access === undefined) throw refused();
  // L4-SIGNIN: a Slack session of the person's own token also names its workspace (a convenience for the browser; best effort: unreadable is left out).
  // AUTH-P1-FLOW: the same record also gives the strip its method, email and workspace name (the person's own token only).
  const own = subject.via === "token" && subject.sessionFacts !== undefined;
  // Only with Code's company layer on: an install without it answers byte for byte as before.
  const strip = own && deps.companies !== undefined;
  const amr = subject.sessionFacts?.amr, method = strip && (amr === "slack" || amr === "github" || amr === "oidc") ? amr : undefined;
  const found = own ? await signInFactsOf(deps, subject.developerId, subject.signedInId, subject.sessionFacts?.amr === "slack") : {};
  const facts = strip ? found : found.slackTeamId === undefined ? {} : { slackTeamId: found.slackTeamId };
  const answer: AccessCheckResponse = { developerId: subject.developerId, displayName: access.displayName, nameChosen: access.nameChosen, administrator: subject.administrator, projects: access.projects, notices: access.notices, ...company, ...facts, ...(method === undefined ? {} : { signInMethod: method }) };
  const context: AccessCheckContext = { clientId: subject.clientId, via: subject.via, developerId: subject.developerId, ...(subject.sessionFacts === undefined ? {} : { session: subject.sessionFacts }), now: deps.now() };
  const ruled = await applyAccessRules(deps.developer.accessRules, context, answer);
  if (ruled === undefined) throw refused();
  // What leaves is exactly the answer's shape, whatever a rule did.
  const checked = AccessCheckResponseSchema.safeParse(ruled);
  if (!checked.success) throw refused();
  return await withGithubSignup(deps, subject, method, checked.data);
}

// Keep the read-only signup hint independent of access. An unavailable identity service cannot block invitations.
async function withGithubSignup(deps: DeveloperRouteDependencies, subject: AccessCheckSubject, method: string | undefined, checked: AccessCheckResponse): Promise<AccessCheckResponse & { githubSignup?: true }> {
  if (!subject.companyless || method !== "github" || !subject.sessionFacts || subject.signedInId !== undefined) return checked;
  const hint = await deps.developer.companySelfCreate?.({ kind: "company-github-check", personId: subject.developerId, sessionId: subject.sessionFacts.sessionId }).catch(() => undefined);
  return hint?.ok && "eligible" in hint && hint.eligible ? { ...checked, githubSignup: true } : checked;
}

/**
 * L4-SIGNIN and AUTH-P1-FLOW: what the person's own sign-in record says about how they signed in, for the browser's hint and the "Signed in as" strip: the Slack workspace id and name (a Slack
 * sign-in only), and the verified email stored on the identity that signed in. The identity recorded by this session must still belong to its person: a record that walks to another survivor gives
 * nothing, never another person's facts and never a fallback to the survivor's. Every field is best effort and shape-checked; any failure is no field (a convenience, never a gate).
 */
async function signInFactsOf(deps: DeveloperRouteDependencies, developerId: string, signedInId: string | undefined, slack: boolean): Promise<{ slackTeamId?: string; slackTeamName?: string; signInEmail?: string }> {
  try {
    let record: Pick<DeveloperRecord, "slackTeamId" | "slackTeamName" | "email"> | undefined;
    if (signedInId !== undefined) {
      const walk = await mergeSurvivor((id) => getSignIn(deps, `DEVELOPER#${id}`), signedInId);
      if (walk.survivorId !== developerId) return {};
      record = walk.signedIn as Pick<DeveloperRecord, "slackTeamId" | "slackTeamName" | "email">;
    } else record = await getSignIn<Pick<DeveloperRecord, "slackTeamId" | "slackTeamName" | "email">>(deps, `DEVELOPER#${developerId}`);
    if (record === undefined) return {};
    const email = typeof record.email === "string" && record.email.length >= 3 && record.email.length <= 254 && record.email.includes("@") && !/[\p{Cc}\p{Cf}\s]/u.test(record.email) ? record.email : undefined;
    const team = slack ? slackWorkspaceHint(record.slackTeamId) : undefined;
    const name = team !== undefined && typeof record.slackTeamName === "string" && record.slackTeamName.trim() !== "" && record.slackTeamName.length <= 100 && !/[\p{Cc}\p{Cf}]/u.test(record.slackTeamName) ? record.slackTeamName : undefined;
    return { ...(team === undefined ? {} : { slackTeamId: team }), ...(name === undefined ? {} : { slackTeamName: name }), ...(email === undefined ? {} : { signInEmail: email }) };
  } catch {
    return {};
  }
}

/** DEC 253z: the person's company from Code's own company layer: live membership (with its role) and the company's stored profile. Any doubt refuses. */
async function codeCompanyOf(deps: DeveloperRouteDependencies, client: { send(command: unknown): Promise<unknown> }, developerId: string, companyId: string): Promise<Pick<AccessCheckResponse, "companyId" | "companyRole" | "companyName">> {
  const refused = () => agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  let membership: { companyId: string; role: OrgRole } | undefined;
  try { membership = await deps.companies?.membershipOf?.(developerId); } catch (error) { rethrowMembershipReadFailure(error); throw refused(); }
  if (membership === undefined || membership.companyId !== companyId || !OrgRoleSchema.safeParse(membership.role).success) throw refused();
  const key = companyKey(companyId);
  const stored = (await client.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> }).Item;
  // The name is display only: no stored profile (the built-in company until an operator writes one) answers no name. A stored profile that does not
  // read, is not active, or names another company refuses.
  if (stored === undefined) return { companyId, companyRole: membership.role };
  const record = CompanyRecord.safeParse(stored);
  if (!record.success || record.data.companyId !== companyId || stored.pk !== key.pk || stored.sk !== key.sk) throw refused();
  return { companyId, companyRole: membership.role, companyName: record.data.name };
}

type InstallCompanyAccessResult = undefined | "refused" | { access: Awaited<ReturnType<typeof projectsAPersonUses>>; company?: Pick<AccessCheckResponse, "companyId" | "companyRole" | "companyName"> };

async function legacyInstallCompanyFallback(
  deps: DeveloperRouteDependencies,
  scoped: DeveloperRouteDependencies,
  budget: ReturnType<typeof boundedCompanyReads>,
  developerId: string,
  survivorId: string,
): Promise<InstallCompanyAccessResult> {
  // A company-layout install: no pointer means removed or never joined, never "read the legacy keys".
  if (await installUsesCompanyLayout(budget.client, deps.tableName, deps.developer.slackTeamId)) return "refused";
  if (survivorId === developerId) return undefined;
  // A merged sign-in on a legacy install: the survivor's legacy grants.
  const access = await projectsAPersonUses(scoped, survivorId);
  budget.check();
  return access === undefined ? "refused" : { access };
}

async function resolveInstallCompanyProjects(
  deps: DeveloperRouteDependencies,
  budget: ReturnType<typeof boundedCompanyReads>,
  walk: Awaited<ReturnType<typeof mergeSurvivor>>,
  company: NonNullable<Awaited<ReturnType<typeof installCompanyOf>>>,
): Promise<InstallCompanyAccessResult> {
  if (typeof walk.survivor.displayName !== "string") return "refused";
  const { companyId, role } = company;
  const grants = await installCompanyGrants(budget.client, deps.tableName, companyId, walk.survivorId, mayUseProject);
  const catalog = roleMay(role, "company.details.read") ? await installCompanyCatalog(budget.client, deps.tableName, companyId) : [];
  const teamId = deps.developer.slackTeamId;
  const bindings = teamId === undefined ? [] : await installCompanyBindings(budget.client, deps.tableName, companyId, teamId);
  const names = [...new Set([...grants, ...catalog, ...bindings.map((binding) => binding.projectName)])].sort();
  if (names.length > INSTALL_COMPANY_PROJECTS_MAX) return "refused";
  const definitions = await mapLimit(names, REVISION_READS_AT_ONCE, (name) => installCompanyLatestDefinition(budget.client, deps.tableName, companyId, name));
  const policies = new Map<string, DeveloperTaskPolicy>();
  names.forEach((name, index) => { const definition = definitions[index]; if (definition !== undefined) policies.set(name, developerTaskPolicy(definition)); });
  const slackUserId = walk.survivor.slackUserId ?? walk.signedIn.slackUserId;
  const resolved = await resolveDeveloperAccess({
    grants: [...grants, ...catalog].filter((name) => policies.has(name)),
    bindings: bindings.filter((binding) => policies.has(binding.projectName)),
    ...(slackUserId === undefined ? {} : { slackUserId }),
    channelMembersMayUse: (project) => policies.get(project)?.channelMembersMayUse === true,
    channelMembers: safeChannelMembers(deps),
  });
  budget.check();
  return {
    access: {
      displayName: walk.survivor.displayName, nameChosen: walk.survivor.displayNameChosen === true,
      projects: [...resolved.projects].filter(([name]) => policies.has(name)).map(([name, entry]) => ({ name, access: entry.access })),
      notices: resolved.slackUnavailable ? ["slack_unavailable"] : [],
    },
    company: { companyId, companyRole: role, ...(company.name === undefined ? {} : { companyName: company.name }) },
  };
}

/**
 * DEC 254: the access answer from the install's company-scoped records (install-company.ts), for a Code whose own company layer is off. The signed-in id is
 * followed through account merges to its survivor first. Undefined: the person has no company there and was never merged, so the caller reads exactly the
 * legacy keys as before. "refused": the one fixed refusal (a merge loop, a removed or banned member, an unreadable record, a read limit).
 */
async function installCompanyAccess(deps: DeveloperRouteDependencies, developerId: string): Promise<InstallCompanyAccessResult> {
  const budget = boundedCompanyReads(deps.documentClient, deps.now);
  const scoped: DeveloperRouteDependencies = { ...deps, documentClient: budget.client };
  try {
    const walk = await mergeSurvivor((id) => getSignIn(scoped, `DEVELOPER#${id}`), developerId);
    const company = await installCompanyOf(budget.client, deps.tableName, walk.survivorId);
    if (company === undefined) return await legacyInstallCompanyFallback(deps, scoped, budget, developerId, walk.survivorId);
    return await resolveInstallCompanyProjects(deps, budget, walk, company);
  } catch (error) {
    if (error instanceof InstallCompanyRefused || error instanceof AgentXError || error instanceof z.ZodError) return "refused";
    throw error;
  }
}

/**
 * The projects a person may use now, as the access check answers them: task access (developer grants and channels),
 * then (spec 065) the registered projects they administer. Undefined for an unknown or revoked developer.
 */
async function projectsAPersonUses(deps: DeveloperRouteDependencies, developerId: string, companyId?: string): Promise<{ displayName: string; nameChosen: boolean; projects: AccessCheckResponse["projects"]; notices: string[] } | undefined> {
  const developer = await getSignIn<Pick<DeveloperRecord, "displayName" | "displayNameChosen" | "slackUserId" | "email" | "revoked" | "provider">>(deps, `DEVELOPER#${developerId}`);
  if (developer === undefined || developer.revoked) return undefined;
  const { response: listed, grantRows, policies } = await listProjectsAndGrants(deps, {
    developerId, sessionId: "", amr: developer.provider, name: developer.displayName,
    ...(developer.slackUserId === undefined ? {} : { slackUserId: developer.slackUserId }),
  }, companyId);
  // An administrator row also gives task access (#630), but this answer keeps naming it `administrator`, after the rest. E2E-C alarm 1: the administered projects are the
  // grant rows already read, of the company this call names (none when it names none), and their policies are the ones already read: an `administrator` row is a grant
  // (mayUseProject), so each administered project is in `policies` exactly when it has a readable latest revision. Nothing is read twice.
  const administered = (companyId === undefined ? [] : grantRows)
    .filter((membership) => membership.role === "administrator" && typeof membership.projectName === "string")
    .map((membership) => membership.projectName);
  const administeredNames = new Set(administered);
  return {
    displayName: developer.displayName,
    nameChosen: developer.displayNameChosen === true,
    projects: [
      ...listed.projects.filter((project) => !administeredNames.has(project.name)).map((project) => ({ name: project.name, access: project.access })),
      ...administered.filter((name) => policies.has(name)).sort().map((name) => ({ name, access: "administrator" as const })),
    ],
    notices: listed.notices,
  };
}

/** A repository's `owner/name` on GitHub, or undefined for another host. */
function githubFullName(url: string): string | undefined {
  return /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1];
}

/** Spec 065: `GET /v1/dev/client/projects/{project}`, for a person who may use it (no scope: it shows only what they may use). */
async function readClientProject(deps: DeveloperRouteDependencies, developerId: string, project: string, companyId?: string): Promise<ClientProjectResponse> {
  const scope = deps.companies === undefined ? undefined : boundedCompanyReads(deps.documentClient);
  if (scope !== undefined) deps = { ...deps, documentClient: scope.client };
  const access = await projectsAPersonUses(deps, developerId, companyId);
  if (access === undefined) throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  const mine = access.projects.find((entry) => entry.name === project);
  if (mine === undefined) throw agentXError("NOT_FOUND", "project not found");
  // The revision from the company's own partition (company-layout.ts checks the partition). #1650: no company is refused.
  const row = await namedCompanyLatestRevisionRow(deps.documentClient, deps.tableName, requireNamedCompany(companyId), project) as { definition?: { revision?: unknown; repositories?: unknown } } | undefined;
  if (row === undefined) throw agentXError("NOT_FOUND", "project not found");
  scope?.check();
  const definition = row?.definition;
  if (definition === undefined || typeof definition.revision !== "number") throw agentXError("NOT_FOUND", "project not found");
  const repositories = (Array.isArray(definition.repositories) ? definition.repositories : []).flatMap((entry: unknown) => {
    const repository = entry as { name?: unknown; url?: unknown; defaultBranch?: unknown };
    if (typeof repository.name !== "string" || typeof repository.url !== "string" || typeof repository.defaultBranch !== "string") return [];
    const fullName = githubFullName(repository.url);
    return [{ name: repository.name, url: repository.url, defaultBranch: repository.defaultBranch, ...(fullName === undefined ? {} : { fullName }) }];
  });
  return { name: project, latestRevision: definition.revision, access: mine.access, repositories };
}

/**
 * DEC 253z: is this live session one with no company? Only the install-level web app with full access, the install's own OIDC sign-in, a session
 * that names no company, NO membership row for the person at all (a removed member's row stays, so they stay refused), and a sign-in record the
 * no-company sign-in wrote (never a legacy person's) that points at no person (`mergedInto`). Read live, on the sign-in table; any doubt is no.
 */
async function companylessSession(deps: DeveloperRouteDependencies, client: SignInClientRecord, session: SessionRecord): Promise<boolean> {
  if (deps.companies === undefined || client.installLevel !== true || client.fullAccess !== true || client.webApp !== true || (session.amr !== "oidc" && session.amr !== "slack" && session.amr !== "github") || session.companyId !== undefined) return false;
  try {
    // Reads only: a read that FAILS is the retryable 503, never "not companyless" (membership-read.ts); any other doubt is no.
    return await readingMembership(async () => {
      const membership = await deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: membershipKey(session.developerId), ConsistentRead: true })) as { Item?: unknown };
      if (membership.Item !== undefined) return false;
      const developer = await getSignIn<{ revoked?: unknown; companyless?: unknown; mergedInto?: unknown }>(deps, `DEVELOPER#${session.developerId}`);
      // SLACK-LINK-L2: a record that points at a person is never one with no company.
      return developer?.revoked === false && developer.companyless === true && developer.mergedInto === undefined;
    });
  } catch (error) { rethrowMembershipReadFailure(error); return false; }
}

/** Only the token scopes still allowed by the registration, or all scopes for a full-access client. */
function clientTokenScopes(client: SignInClientRecord, scope: unknown): ClientScope[] {
  return client.fullAccess === true ? [...CLIENT_SCOPES] : scopesOf(scope).filter((entry) => client.scopes?.includes(entry) === true);
}

async function resolveClientSessionCompany(
  deps: DeveloperRouteDependencies,
  client: SignInClientRecord,
  session: SessionRecord,
  options: { companyless?: true; signupReplay?: true },
): Promise<{ companyId: string | undefined; companyless: boolean }> {
  try {
    return { companyId: await clientCompany(deps, client, session.developerId), companyless: false };
  } catch (error) {
    if (options.companyless !== true || !await companylessSession(deps, client, session)) throw error;
    return { companyId: undefined, companyless: true };
  }
}

function buildAuthenticatedClientToken(
  client: SignInClientRecord,
  session: SessionRecord,
  claims: Record<string, unknown>,
  amr: "slack" | "oidc" | "github",
  companyId: string | undefined,
  companyless: boolean,
) {
  const joinedByInvite = session.joinedByInvite === true && !companyless && companyId !== undefined && (session.companyId ?? IMPLICIT_COMPANY_ID) === companyId;
  return {
    client,
    ...(session.signedInId === undefined ? {} : { signedInId: session.signedInId }),
    ...(companyId === undefined ? {} : { companyId }),
    ...(companyless ? { companyless: true as const } : {}),
    developerId: session.developerId,
    sessionId: claims.sid as string,
    amr,
    administrator: amr === "oidc" && session.administrator === true && !companyless,
    scopes: clientTokenScopes(client, claims.scope),
    startedAt: session.startedAt,
    ...(joinedByInvite ? { joinedByInvite: true as const } : {}),
  };
}

async function verifyClientSessionAndCompany(
  deps: DeveloperRouteDependencies,
  client: SignInClientRecord,
  claims: Record<string, unknown>,
  amr: "slack" | "oidc" | "github",
  nowSeconds: number,
  options: { companyless?: true; signupReplay?: true },
  refused: () => Error,
) {
  const session = await getSignIn<SessionRecord>(deps, `SESSION#${claims.sid as string}`);
  if (session === undefined || session.clientId !== client.clientId || session.developerId !== claims.sub || session.amr !== amr
    || session.revokedAt !== undefined || session.endsAt <= nowSeconds || Date.parse(session.startedAt) < Date.parse(client.createdAt)) throw refused();
  await requireSessionSurvivor(deps, session, refused);
  const { companyId, companyless } = await resolveClientSessionCompany(deps, client, session, options);
  // A committed signup with a lost response may still have the original unseated session. Only the creation route may
  // re-read a result this way. The sign-in service checks the claim, live owner and original request before returning it.
  const replay = options.signupReplay === true && amr === "github" && session.companyId === undefined && companyId?.startsWith("org_plg1")
    && session.githubPrimaryHash !== undefined && session.signedInId === undefined && client.webApp && client.installLevel && client.fullAccess;
  const companyDeveloper = companyless || replay ? undefined : await companyOidcSession(deps, session, companyId);
  if (companyDeveloper === undefined && (deps.developer.methods[amr] !== true || startedBeforeMethodOn(session.startedAt, deps.developer.since?.[amr]))) throw refused();
  const developer = companyDeveloper ?? await getSignIn<Pick<DeveloperRecord, "sessionsEndedAt">>(deps, `DEVELOPER#${session.developerId}`);
  if (endedByAdmin(sessionEndBasis(session), developer?.sessionsEndedAt)) throw refused();
  return buildAuthenticatedClientToken(client, session, claims, amr, companyId, companyless);
}

function unverifiedBearerAzp(authorization: string | undefined): unknown {
  try {
    return decodeJwt(/^Bearer (\S+)$/.exec(authorization ?? "")?.[1] ?? "").azp;
  } catch {
    return undefined;
  }
}

async function verifyClientAccessClaims(
  deps: DeveloperRouteDependencies,
  authorization: string | undefined,
  client: SignInClientRecord,
  refused: () => Error,
): Promise<{ claims: Record<string, unknown>; amr: "slack" | "oidc" | "github" }> {
  let claims: Record<string, unknown>;
  try { claims = await deps.developer.verifyAccessToken(authorization, client.audience); }
  catch (error) {
    if ((error as { code?: unknown }).code === "RUNTIME_UNAVAILABLE") throw error;
    throw refused();
  }
  if (claims.azp !== client.clientId || claims.env !== deps.developer.env || typeof claims.sub !== "string" || typeof claims.sid !== "string") throw refused();
  const amr = claims.amr;
  if (amr !== "slack" && amr !== "oidc" && amr !== "github") throw refused();
  if (deps.developer.methods[amr] !== true && !(deps.companies !== undefined && amr === "oidc")) throw refused();
  return { claims, amr };
}

/**
 * Spec 063 FR-004, spec 065 FR-003: a registered sign-in client's token, for a live session of its own. The unverified azp
 * only picks which client's audience the token must then verify against. Every refusal is the same 401.
 */
async function authenticateClientToken(deps: DeveloperRouteDependencies, authorization: string | undefined, nowSeconds: number, options: { companyless?: true; signupReplay?: true } = {}): Promise<{ signedInId?: string; client: SignInClientRecord; companyId?: string; companyless?: true; developerId: string; administrator: boolean; scopes: ClientScope[]; sessionId: string; amr: DeveloperSignInMethod; startedAt: string; joinedByInvite?: true }> {
  deps = withSignInReads(deps);
  const refused = () => agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  const client = await signInClientOf(deps, unverifiedBearerAzp(authorization));
  if (client === undefined) throw refused();
  const { claims, amr } = await verifyClientAccessClaims(deps, authorization, client, refused);
  try {
    return await verifyClientSessionAndCompany(deps, client, claims, amr, nowSeconds, options, refused);
  } catch (error) {
    // A failed membership read is not a refusal: it answers the retryable 503 and ends nothing.
    rethrowMembershipReadFailure(error);
    if (deps.companies !== undefined && amr === "oidc") throw refused();
    throw error;
  }
}

/**
 * Plan v3.2 lane ID: a sign-in client's token reaches a route only with the route's named scope, or with full access
 * (spec 066) for a `full` route. The refusal names what is missing, never anything the request carried.
 */
function requireRouteScope(route: DevRoute, caller: { client: SignInClientRecord; scopes: readonly ClientScope[] }): void {
  if (route.requires === "none") return;
  if (route.requires === "full" ? caller.client.fullAccess === true : caller.scopes.includes(route.requires)) return;
  // No company in scope here (the caller is a sign-in client acting as a person), so this uses the file's one company-less logger, already in the log-site inventory, rather than a new console call.
  logDeveloperEvent({ event: "client.scope_refused", clientId: caller.client.clientId, method: route.method, route: route.path, requires: route.requires });
  throw agentXError("FORBIDDEN", route.requires === "full"
    ? `${caller.client.name} needs full access for ${route.method} ${route.path}, which is off for it; an administrator can turn it on`
    : `${caller.client.name} needs the ${route.requires} scope for ${route.method} ${route.path}; an administrator can allow it with that scope`);
}

/**
 * A developer API caller: the Rovara CLI's token, with all the person's rights; or a registered sign-in client's, as its
 * signed-in person, within the route's scope (plan v3.2 lane ID) or, for a `full` route, only with full access (spec
 * 066). A client registered with no scope and no full access is refused with 401, as before. The unverified azp only
 * picks the path; each then verifies the token in full. The client's registration is read at every request, so
 * removing a scope or full access takes effect at once.
 */
function buildClientDeveloperCaller(
  person: Awaited<ReturnType<typeof authenticateClientToken>>,
  developer: Pick<DeveloperRecord, "displayName" | "provider" | "subject" | "slackUserId" | "email">,
): DeveloperCaller {
  return {
    developerId: person.developerId, sessionId: person.sessionId, amr: person.amr, name: profileDisplayName(developer) ?? developer.displayName, clientId: person.client.clientId,
    ...(developer.slackUserId === undefined ? {} : { slackUserId: developer.slackUserId }),
    ...(developer.email === undefined ? {} : { email: developer.email }),
    ...(person.client.fullAccess === true && person.client.webApp === true ? { webApp: true as const } : {}),
  };
}

/**
 * The caller of a developer route: the Rovara CLI's token, or a sign-in client's with the route's scope (or full access). A row the route table marks `webAppOnly` is for the Rovara web app's own sign-in client
 * only: the CLI's token, a scoped client and another full-access client are refused here, for every row, so no handler can forget it. Exported for its tests.
 */
export async function authenticateCaller(deps: DeveloperRouteDependencies, authorization: string | undefined, route: DevRoute, options: { companyless?: true; signupReplay?: true } = {}): Promise<DeveloperCaller> {
  if (options.signupReplay === true && (route.method !== "POST" || route.path !== "/v1/dev/company")) throw routeNotServed();
  const caller = await authenticateAnyCaller(deps, authorization, route, options);
  if (route.webAppOnly === true && caller.webApp !== true) throw agentXError("FORBIDDEN", "This is changed on the Rovara website, not from a tool.");
  return caller;
}

async function authenticateAnyCaller(deps: DeveloperRouteDependencies, authorization: string | undefined, route: DevRoute, options: { companyless?: true; signupReplay?: true }): Promise<DeveloperCaller> {
  const azp = unverifiedBearerAzp(authorization);
  // A client with neither a scope nor full access is refused as before: its tokens are never Rovara's (401).
  const client = typeof azp !== "string" || azp === AGENTX_CLI_CLIENT_ID ? undefined : await signInClientOf(deps, azp);
  if (client === undefined || (client.fullAccess !== true && (client.scopes ?? []).length === 0)) {
    return await authenticateDeveloper(deps, await deps.developer.verifyAccessToken(authorization));
  }
  const person = await authenticateClientToken(deps, authorization, Math.floor(deps.now() / 1000), options);
  const developer = await getSignIn<Pick<DeveloperRecord, "displayName" | "provider" | "subject" | "slackUserId" | "email" | "revoked">>(deps, `DEVELOPER#${person.developerId}`);
  if (developer === undefined || developer.revoked) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  requireRouteScope(route, person);
  return buildClientDeveloperCaller(person, developer);
}

/** What the project member reads and changes (spec 065) need. */
function memberActions(deps: DeveloperRouteDependencies) {
  return {
    documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName,
    ...(deps.companies === undefined ? {} : { companies: deps.companies }),
    ...(deps.developer.slackTeamId === undefined ? {} : { slackTeamId: deps.developer.slackTeamId }),
    limitDefaults: { member: 0, organization: 0 }, now: deps.now,
  };
}

/**
 * Spec 067: a registered, not removed person, with their name and whether they hold a grant on `project`. With `ownTask` (the task's own person asking whether they still hold their task) it also
 * answers `mayStart`: the SAME live test the task start meets, `checkProjectAccess`: the grant, or fresh bound-channel membership while the project lets channel members use it and the person is
 * Slack-linked, for an OLD-engine task only (no engine stamp; a core task's own person needs the grant). Read now, nothing kept; a read that fails (Slack unreachable, a refusal, the stamp) is "no", as at the start; a MEMBERSHIP read that fails is the retryable 503 instead (membership-read.ts). A reader never gets it (a reader needs the grant itself).
 */
async function taskReaderPerson(deps: DeveloperRouteDependencies, developerId: string, project: string, taskCompany?: string, options?: { ownTask?: true; taskId?: string }): Promise<{ name: string; projectMember: boolean; mayStart?: boolean } | undefined> {
  const person = await getSignIn<Pick<DeveloperRecord, "revoked" | "displayName" | "slackUserId">>(deps, `DEVELOPER#${developerId}`);
  if (person === undefined || person.revoked === true) return undefined;
  const name = person.displayName ?? "Unknown";
  const answer = async (held: boolean) => {
    if (options?.ownTask !== true) return { name, projectMember: held };
    if (held) return { name, projectMember: held, mayStart: true };
    try {
      // Channel access holds an OLD-engine task only: the one the engine stamp (`TASK_ENGINE#<id>`, written by the core's own start) is missing for. A core task's own person needs the grant, as its start
      // and every step do (core-engine-root.ts); no task id, a stamp that is there, or a stamp that cannot be read: grant only.
      if (options.taskId === undefined || await isCoreTaskThatExists(deps, options.taskId)) return { name, projectMember: held, mayStart: false };
      await checkProjectAccess(deps, { developerId, ...(person.slackUserId === undefined ? {} : { slackUserId: person.slackUserId }) }, project);
      return { name, projectMember: held, mayStart: true };
    } catch (error) { rethrowMembershipReadFailure(error); return { name, projectMember: held, mayStart: false }; }
  };
  // DEC 254zzz80 / 254zzz98 (review L2): a reader of a task must be a LIVE member of the TASK's company, and their grant is read where that company keeps it (beside its
  // revision): never in the reader's own other company, so a share never says whether a person of another company holds a grant there. No live company (#1650: no company
  // layer either): no grant.
  if ((deps.companies ?? deps.developer.companies) === undefined) return { name, projectMember: false };
  let company: string | undefined;
  // A membership read that FAILED is not "not a member": it goes up as the retryable 503 (membership-read.ts), so the task's own person is never told "no such task" for it.
  try { company = await liveNamedCompany(deps, developerId); } catch (error) { rethrowMembershipReadFailure(error); return { name, projectMember: false }; }
  const owning = taskCompany === undefined ? company : namedCompany(taskCompany);
  if (owning === undefined || owning !== company) return { name, projectMember: false };
  return answer(await projectGrant(memberActions(deps), project, developerId, owning) !== undefined);
}

const CLIENT_PROJECT = /^\/v1\/dev\/client\/projects\/([^/]+)$/;
/** Guided onboarding PR 6: one project per repository, and the repository picker. */
const CLIENT_PROJECTS_BULK = "/v1/dev/client/projects/bulk";
const CLIENT_REPOSITORY_CHOICES = "/v1/dev/client/repositories/available";
const CLIENT_CODE_SETTINGS = /^\/v1\/dev\/client\/projects\/([^/]+)\/code-settings$/;

async function requireActiveClientProfile(deps: DeveloperRouteDependencies, developerId: string): Promise<void> {
  const profile = await getSignIn<Pick<DeveloperRecord, "revoked">>(deps, `DEVELOPER#${developerId}`);
  if (profile === undefined || profile.revoked === true) throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
}

function decodeClientProjectName(rawProject: string): string {
  let project: string;
  try { project = decodeURIComponent(rawProject); } catch { throw agentXError("NOT_FOUND", "project not found"); }
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", "project not found");
  return project;
}

/** Whether the person manages the project: its administrator (the grant alone), or a live owner or admin of the company (with no company layer, a Rovara administrator). */
async function mayManageClientProject(
  deps: DeveloperRouteDependencies,
  person: { developerId: string; administrator: boolean },
  companyId: string | undefined,
  project: string,
  grant: unknown,
): Promise<boolean> {
  if (companyId === undefined) return person.administrator || grantMay(undefined, "project.manage", { name: project, role: grant });
  const membership = await deps.companies?.membershipOf?.(person.developerId);
  return grantMay(membership?.companyId === companyId ? membership.role : undefined, "project.manage", { name: project, role: grant });
}

/**
 * Lane W: `GET|PUT /v1/dev/client/projects/{project}/code-settings`. Read by a person who may use the project (in their company, from membership); changed by its administrator or a
 * company administrator (or, with no company layer, a Rovara administrator). Another company's project, one they may not use and a missing one all answer "project not found".
 */
async function routeClientCodeSettings(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, rawProject: string, route: DevRoute): Promise<unknown> {
  const person = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, person);
  await requireActiveClientProfile(deps, person.developerId);
  const project = decodeClientProjectName(rawProject);
  // As readClientProject: one bounded read budget for the company-checked listing.
  const scope = deps.companies === undefined ? undefined : boundedCompanyReads(deps.documentClient);
  const companyId = await resolveCompany(deps.companies, person.developerId);
  const access = await projectsAPersonUses(scope === undefined ? deps : { ...deps, documentClient: scope.client }, person.developerId, companyId);
  scope?.check();
  if (access === undefined) throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  if (!access.projects.some((entry) => entry.name === project)) throw agentXError("NOT_FOUND", "project not found");
  const store = { documentClient: deps.documentClient, tableName: deps.tableName };
  const company = requireNamedCompany(companyId);
  if (request.method === "GET") return { settings: await readCodeSettings(store, company, project) };
  const own = await projectGrant(memberActions(deps), project, person.developerId, company);
  const mayChange = await mayManageClientProject(deps, person, companyId, project, own?.role);
  return putCodeSettings({ ...store, now: deps.now, // The file's one company-less logger (already in the log-site inventory), with the company added when there is one.
    log: (entry) => logDeveloperEvent({ ...entry, ...(companyId === undefined ? {} : { companyId }) }) }, {
    companyId, project, personId: person.developerId, clientId: person.client.clientId, mayChange, webApp: person.client.fullAccess === true && person.client.webApp === true, body: jsonBody(request),
  });
}
const CLIENT_SETUP_STATUS = /^\/v1\/dev\/client\/projects\/([^/]+)\/setup-status(\/skips)?$/;

/** The project's Slack channel links from the existing binding rows (ids; names only where the company's workspace can be asked, as the access check does). */
async function projectChannelLinks(deps: DeveloperRouteDependencies, project: string, companyId: string | undefined): Promise<Array<{ channelId: string; name?: string; isPrivate?: boolean }>> {
  const bindings = (await servingBindingsOf(deps, undefined, companyId)).filter((binding) => binding.projectName === project);
  const ids = [...new Set(bindings.map((binding) => binding.channelId))].sort();
  if (ids.length === 0) return [];
  const teams = [...new Set(bindings.map((binding) => binding.teamId))];
  let names = new Map<string, { name: string; isPrivate: boolean }>();
  if (deps.workspaces !== undefined && companyId !== undefined && teams.length === 1) {
    try { names = await channelNames(deps, ids, { companyId, teamId: teams[0]! }); } catch { names = new Map(); }
  }
  return ids.map((channelId) => describeChannel(channelId, names));
}

/**
 * Guided onboarding PR 8: `GET /v1/dev/client/projects/{project}/setup-status` (any member of the project's company) and `PUT .../setup-status/skips` (a company owner or admin, or the project's
 * administrator). The company is the caller's live membership; another company's project, an unknown one and an unreadable name all answer "project not found". See project-setup-status.ts.
 */
async function loadClientSetupStatusProject(
  deps: DeveloperRouteDependencies,
  scopeClient: DeveloperRouteDependencies["documentClient"],
  personId: string,
  rawProject: string,
  companyId: string | undefined,
): Promise<{ project: string; revision: number; definition: { revision: number; repositories?: unknown } }> {
  let project: string;
  try { project = decodeURIComponent(rawProject); } catch { throw agentXError("NOT_FOUND", "project not found"); }
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", "project not found");
  // The revision from the company's own partition. #1650: no company is refused.
  const row = await namedCompanyLatestRevisionRow(scopeClient, deps.tableName, requireNamedCompany(companyId), project) as { definition?: { revision?: unknown; repositories?: unknown } } | undefined;
  const definition = row?.definition;
  if (row === undefined || definition === undefined || typeof definition.revision !== "number") throw agentXError("NOT_FOUND", "project not found");
  return { project, revision: definition.revision, definition: { revision: definition.revision, repositories: definition.repositories } };
}

async function resolveSetupStatusPermissions(
  deps: DeveloperRouteDependencies,
  scopeClient: DeveloperRouteDependencies["documentClient"],
  person: { developerId: string; administrator: boolean },
  project: string,
  companyId: string | undefined,
): Promise<{ role: OrgRole | undefined; projectAdmin: boolean; mayChange: boolean }> {
  const membership = companyId === undefined ? undefined : await deps.companies?.membershipOf?.(person.developerId);
  const role = membership !== undefined && membership.companyId === companyId ? membership.role : undefined;
  const own = await projectGrant({ ...memberActions(deps), documentClient: scopeClient }, project, person.developerId, requireNamedCompany(companyId));
  const projectAdmin = holdsAdministratorGrant(own?.role);
  const mayChange = (companyId === undefined && person.administrator) || grantMay(role, "project.setup.skip", { name: project, role: own?.role });
  return { role, projectAdmin, mayChange };
}

async function applyClientSetupSkip(
  deps: DeveloperRouteDependencies,
  scope: ReturnType<typeof boundedCompanyReads>,
  person: Awaited<ReturnType<typeof authenticateClientToken>>,
  loaded: Awaited<ReturnType<typeof loadClientSetupStatusProject>>,
  companyId: string | undefined,
  mayChange: boolean,
  request: AdaptedHttpRequest,
): Promise<unknown> {
  if (request.method !== "PUT") throw routeNotServed();
  const changed = await putSkip({ documentClient: scope.client, tableName: deps.tableName, now: deps.now, companyId: requireNamedCompany(companyId), project: loaded.project, personId: person.developerId, mayChange, body: () => jsonBody(request) });
  scope.check();
  logDeveloperEvent({ event: "client.project_setup_skip_changed", clientId: person.client.clientId, by: person.developerId, project: loaded.project, row: changed.row, skipped: changed.skipped ? "true" : "false", ...(companyId === undefined ? {} : { companyId }) });
  return changed;
}

async function routeClientSetupStatus(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, rawProject: string, change: "/skips" | undefined, route: DevRoute): Promise<unknown> {
  const person = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, person);
  await requireActiveClientProfile(deps, person.developerId);
  const scope = boundedCompanyReads(deps.documentClient, deps.now);
  const companyId = await resolveCompany(deps.companies, person.developerId);
  const loaded = await loadClientSetupStatusProject(deps, scope.client, person.developerId, rawProject, companyId);
  const { role, projectAdmin, mayChange } = await resolveSetupStatusPermissions(deps, scope.client, person, loaded.project, companyId);
  if (change === "/skips") return applyClientSetupSkip(deps, scope, person, loaded, companyId, mayChange, request);
  if (request.method !== "GET") throw routeNotServed();
  const status = await readProjectSetupStatus({
    documentClient: scope.client, tableName: deps.tableName, now: deps.now, companyId: requireNamedCompany(companyId), project: loaded.project, definition: loaded.definition,
    viewer: { companyRole: role ?? null, projectAdmin },
    readers: { channels: () => projectChannelLinks({ ...deps, documentClient: scope.client }, loaded.project, companyId), ...linearTeamReader(deps, companyId, loaded.project) },
  });
  scope.check();
  return status;
}

/**
 * Audit gap 11c: the checklist's Linear row reads the project's picked Linear team (linear-connect-routes.ts's `teamPick`, the company's own pick row) where the install wires Linear and has a company
 * layer, while the company's Linear connection is connected; elsewhere the row stays optional, as before. A pick is shown by its id and name only (the contract's bounds); a read that fails is the checklist's fixed unreadable answer.
 */
function linearTeamReader(deps: DeveloperRouteDependencies, companyId: string | undefined, project: string): { linearTeam?: () => Promise<{ id: string; name?: string } | undefined> } {
  const connections = deps.developer.linearConnect?.connections;
  if (connections === undefined || companyId === undefined) return {};
  return { linearTeam: async () => {
    // A pick counts only while the company's Linear connection is live: a disconnected or needs-reconnect workspace leaves the row not done (its pick may outlive the connection).
    const [connection, pick] = await Promise.all([connections.connection(companyId), connections.teamPick(companyId, project)]);
    if (pick === undefined || connection?.status !== "connected") return undefined;
    const name = pick.teamName.trim().slice(0, 200);
    return { id: pick.teamId, ...(name === "" ? {} : { name }) };
  } };
}

const CLIENT_LIFECYCLE = /^\/v1\/dev\/client\/projects\/([^/]+)\/(archive-preview|archive|restore-preview|restore)$/;

/**
 * Guided onboarding PR 16: `GET .../archive-preview`, `POST .../archive`, `GET .../restore-preview`, `POST .../restore` on `/v1/dev/client/projects/{project}`. The token and its route row
 * first (like every row); then only with the company layer (the live membership names the company and the role). The rule and the writes are project-lifecycle-routes.ts's.
 */
async function routeClientLifecycle(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, rawProject: string, action: LifecycleAction, route: DevRoute): Promise<unknown> {
  const person = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, person);
  // Without the company layer there is no company role to judge by: every project looks missing.
  const reader = deps.companies;
  if (reader?.membershipOf === undefined) throw agentXError("NOT_FOUND", LIFECYCLE_NOT_FOUND);
  const profile = await getSignIn<Pick<DeveloperRecord, "revoked">>(deps, `DEVELOPER#${person.developerId}`);
  if (profile === undefined || profile.revoked === true) throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  return routeProjectLifecycle({
    documentClient: deps.documentClient, tableName: deps.tableName, now: deps.now,
    membershipOf: async (personId) => await reader.membershipOf!(personId),
    grantRole: async (personId, project) => (await projectGrant(memberActions(deps), project, personId, await liveNamedCompany(deps, personId)))?.role,
    archiveTakesEffect: (companyId) => deps.developer.projectArchiveTakesEffect?.(companyId) === true,
    linkedSlackChannels: async (companyId, project) => (await bindingsOf(deps, undefined, companyId)).filter((binding) => binding.projectName === project).length,
  }, { personId: person.developerId, project: rawProject, action, body: request.body });
}
// Guided onboarding PR 19 (declared here, merged into the interface above, so the line-keyed company inventory rows above stay where they are).
export interface DeveloperRouteDependencies {
  /**
   * Design section 4, DEC 254l: the company this person is a live owner or admin of, read now by the same membership reader the create's repository
   * isolation uses; undefined for anyone else. Absent where repositories are not checked against the company's GitHub bindings, so there only a Rovara
   * administrator creates projects.
   */
  companyProjectCreator?: (developerId: string) => Promise<string | undefined>;
}

/**
 * Guided onboarding PR 19: a signed-in person who is not a Rovara administrator may create projects (and read the repository pickers) only as a live owner or
 * admin of the company their sign-in resolved, by the isolation's own reader, and only while their sign-in record is not revoked. Never from the request.
 */
async function companyMayCreateProjects(deps: DeveloperRouteDependencies, creator: { developerId: string; companyId?: string }): Promise<boolean> {
  if (deps.companyProjectCreator === undefined || creator.companyId === undefined) return false;
  if (await deps.companyProjectCreator(creator.developerId) !== creator.companyId) return false;
  const person = await getSignIn<Pick<DeveloperRecord, "revoked">>(deps, `DEVELOPER#${creator.developerId}`);
  return person !== undefined && person.revoked !== true;
}
const CLIENT_MEMBERS = /^\/v1\/dev\/client\/projects\/([^/]+)\/members(?:\/([^/]+))?$/;
/** Who may see and change a project's members; fixed words (no project name echoed), so the refusal never reads like a missing project. */
export const CLIENT_MEMBERS_NOT_ALLOWED = "Only a company owner or admin, or the project's admin, can see and change its members.";

/**
 * Audit gap 12c (DEC 254n item 3, `lifecycleAccess` in project-lifecycle-routes.ts: "owners, admins and the project's administrators manage"): whether the caller is a LIVE owner or admin of the
 * company this project belongs to. The role and company are membership's, read now (never a claim or the request); the sign-in's company, when the install resolved one, must be the same; the
 * project's company is its latest revision's (a legacy row with none is the implicit company's, never the caller's). No company layer, no role reader, or no project: false.
 */
async function companyManagesProject(deps: DeveloperRouteDependencies, caller: { developerId: string; companyId?: string | undefined }, project: string): Promise<boolean> {
  const reader = deps.companies ?? deps.developer.companies;
  if (reader?.membershipOf === undefined) return false;
  const membership = await reader.membershipOf(caller.developerId);
  if (membership === undefined || !roleMay(membership.role, "project.members")) return false;
  if (caller.companyId !== undefined && caller.companyId !== membership.companyId) return false;
  // The company's project is one with a revision in its own partition. #1650: no company (or the built-in one) manages none.
  const named = namedCompany(membership.companyId);
  return named !== undefined && await namedCompanyLatestRevisionRow(deps.documentClient, deps.tableName, named, project) !== undefined;
}

async function routeClientCompanyAudit(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  url: URL,
  route: DevRoute,
): Promise<unknown> {
  const reader = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, reader);
  if (deps.companyReads === undefined) throw routeNotServed();
  const person = await getSignIn<Pick<DeveloperRecord, "revoked">>(deps, `DEVELOPER#${reader.developerId}`);
  if (person === undefined || person.revoked === true) throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  const resolveCompanyFn = deps.companyReads.companyOf;
  const personName = deps.companyReads.personName ?? (async (developerId: string, companyId: string) => {
    if (resolveCompanyFn !== undefined && (await resolveCompanyFn(developerId)) !== companyId) return undefined;
    return (await getSignIn<Pick<DeveloperRecord, "displayName">>(deps, `DEVELOPER#${developerId}`))?.displayName;
  });
  return routeCompanyReads({ ...deps.companyReads, personName }, { developerId: reader.developerId, administrator: reader.administrator, companyId: reader.companyId }, url, deps.now());
}

async function routeClientRepositoryChoices(
  deps: DeveloperRouteDependencies,
  url: URL,
  creator: Awaited<ReturnType<typeof authenticateClientToken>>,
): Promise<ClientRepositoryChoicesResponse> {
  if (deps.clientRepositoryChoices === undefined) throw agentXError("NOT_FOUND", "creating projects is not set up in this deployment");
  const query = RepositoryChoicesQuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success || new Set(url.searchParams.keys()).size !== [...url.searchParams.keys()].length) {
    throw agentXError("CONFIG_INVALID", "invalid repository search: use q, limit (1 to 100) and after, once each");
  }
  return await deps.clientRepositoryChoices(creator.developerId, query.data);
}

async function routeClientProjectsBulk(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  creator: Awaited<ReturnType<typeof authenticateClientToken>>,
  naming: [] | [ClientProjectNaming],
): Promise<BulkCreateClientProjectsResponse> {
  if (publicProjectCompany(creator.companyId)) throw agentXError("WORKSPACE_LIMIT", PUBLIC_PROJECT_LIMIT);
  if (deps.createClientProjectsBulk === undefined) throw agentXError("NOT_FOUND", "creating projects is not set up in this deployment");
  const parsed = BulkCreateClientProjectsRequestSchema.safeParse(jsonBody(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", `invalid projects: ${parsed.error.issues[0]?.path.join(".") || "request"}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const made = await deps.createClientProjectsBulk(creator.developerId, parsed.data, ...naming);
  // The company the create itself used (read from the person's membership): the rows are for that company and no other. The answer to the web is the rows alone, as before.
  const company = made.companyId ?? creator.companyId;
  // Batch C (C5): every created project gets its Get ready recorded (one small row each) and NONE is started inside this request unless no row could be written: a start takes about ten seconds, so a bulk create of 15 ran
  // past its function's time and showed an error for a create that had worked. The starts are made by the one-minute job (core-host/get-ready-starts.ts), a few at a time, and queue in the person's line at the open-workspace limit.
  const created = made.results.flatMap((row) => (row.outcome === "created" ? [row.project] : []));
  const { recorded, lost } = await getReadyAfterClientCreate(deps, creator, created, 0, company);
  // A created project stays `created` in the answer even when its Get ready could be neither recorded nor started: `refused/not_started` means the request ran out before the project was made (the web offers to send it
  // again, which would hit name_taken). Such a project carries the durable `not_recorded` record instead (getReadyAfterCreate), so its page reads `getReady: not_started`.
  const answer: BulkCreateClientProjectsResponse = { results: made.results };
  logDeveloperEvent({
    event: "client.projects_bulk_created", clientId: creator.client.clientId, by: creator.developerId,
    ...(company === undefined ? {} : { companyId: company }), asked: parsed.data.repositories.length,
    created: created.length, getReadyQueued: recorded, getReadyNotStarted: lost.length,
  });
  await wikiAutoAfterClientCreate(deps, creator, company, created, parsed.data.wikiAuto);
  return answer;
}

async function routeClientProjectCreation(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  url: URL,
  route: DevRoute,
): Promise<unknown> {
  const creator = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, creator);
  if (!creator.administrator && !await companyMayCreateProjects(deps, creator)) throw agentXError("FORBIDDEN", "only a Rovara administrator can create a project");
  const naming: [] | [ClientProjectNaming] = creator.administrator ? [] : [{ perCompany: true }];
  if (url.pathname === CLIENT_REPOSITORY_CHOICES && request.method === "GET") return routeClientRepositoryChoices(deps, url, creator);
  if (url.pathname === CLIENT_PROJECTS_BULK && request.method === "POST") return routeClientProjectsBulk(deps, request, creator, naming);
  if (url.pathname === "/v1/dev/client/projects" && request.method === "POST") return routeClientCreateProjectBody(deps, request, creator, naming);
  if (deps.clientRepositories === undefined) throw agentXError("NOT_FOUND", "creating projects is not set up in this deployment");
  return { installations: await deps.clientRepositories(creator.developerId) } satisfies ClientRepositoriesResponse;
}

async function createClientMultiRepoProject(
  deps: DeveloperRouteDependencies,
  body: unknown,
  creator: Awaited<ReturnType<typeof authenticateClientToken>>,
  naming: [] | [ClientProjectNaming],
): Promise<unknown> {
  if (deps.createClientProjects === undefined) throw agentXError("NOT_FOUND", "creating projects is not set up in this deployment");
  const many = CreateClientProjectsRequestSchema.safeParse(body);
  if (!many.success) throw agentXError("CONFIG_INVALID", `invalid project: ${many.error.issues[0]?.path.join(".") || "request"}: ${many.error.issues[0]?.message ?? "invalid"}`);
  if (publicProjectCompany(creator.companyId) && many.data.repositories.length !== 1) throw agentXError("WORKSPACE_LIMIT", PUBLIC_PROJECT_LIMIT);
  const created = await deps.createClientProjects(creator.developerId, many.data, ...naming);
  logDeveloperEvent({
    event: "client.project_created", clientId: creator.client.clientId, by: creator.developerId, project: created.name, repositories: many.data.repositories.length,
    ...(creator.companyId === undefined ? {} : { companyId: creator.companyId }),
  });
  await wikiAutoAfterClientCreate(deps, creator, created.companyId ?? creator.companyId, [created.name], many.data.wikiAuto);
  await getReadyAfterClientCreate(deps, creator, [created.name], 1, created.companyId);
  return readClientProject(deps, creator.developerId, created.name, namedCompany(created.companyId) ?? creator.companyId);
}

async function routeClientCreateProjectBody(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  creator: Awaited<ReturnType<typeof authenticateClientToken>>,
  naming: [] | [ClientProjectNaming],
): Promise<unknown> {
  const body = jsonBody(request);
  if (body !== null && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "repositories")) {
    return createClientMultiRepoProject(deps, body, creator, naming);
  }
  if (deps.createClientProject === undefined) throw agentXError("NOT_FOUND", "creating projects is not set up in this deployment");
  const parsed = CreateClientProjectRequestSchema.safeParse(body);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", `invalid project: ${parsed.error.issues[0]?.path.join(".") || "request"}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const created = await deps.createClientProject(creator.developerId, parsed.data, ...naming);
  console.log(JSON.stringify({ component: "broker", event: "client.project_created", clientId: creator.client.clientId, by: creator.developerId, project: created.name }));
  await wikiAutoAfterClientCreate(deps, creator, created.companyId ?? creator.companyId, [created.name], parsed.data.wikiAuto);
  await getReadyAfterClientCreate(deps, creator, [created.name], 1, created.companyId);
  return readClientProject(deps, creator.developerId, created.name, namedCompany(created.companyId) ?? creator.companyId);
}

/** Who changes a project's members: a sign-in client acting as its signed-in person (within its scope), or (#1673) the person themselves through the Rovara CLI's own token. */
interface ProjectMembersCaller { developerId: string; companyId?: string; administrator: boolean; clientId: string }

/**
 * #1673: the caller of a project member route. The Rovara CLI's own token reaches every row, as the route table says (dev-route-scopes.ts), so `rovara admin project grant`
 * and `revoke` change members as the signed-in person, with the website's rights: their company is their live membership, and they are never a Rovara administrator here.
 */
async function projectMembersCaller(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, route: DevRoute): Promise<ProjectMembersCaller> {
  const azp = unverifiedBearerAzp(request.headers.authorization);
  if (typeof azp !== "string" || azp === AGENTX_CLI_CLIENT_ID) {
    const person = await authenticateCaller(deps, request.headers.authorization, route);
    return { developerId: person.developerId, companyId: await liveNamedCompany(deps, person.developerId), administrator: false, clientId: AGENTX_CLI_CLIENT_ID };
  }
  const client = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, client);
  return { developerId: client.developerId, ...(client.companyId === undefined ? {} : { companyId: client.companyId }), administrator: client.administrator, clientId: client.client.clientId };
}

async function routeClientProjectMembers(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  rawProject: string,
  rawTarget: string | undefined,
  route: DevRoute,
): Promise<unknown> {
  const caller = await projectMembersCaller(deps, request, route);
  const person = await getSignIn<Pick<DeveloperRecord, "revoked" | "displayName">>(deps, `DEVELOPER#${caller.developerId}`);
  if (person === undefined || person.revoked === true) throw agentXError("AUTH_REQUIRED", ACCESS_REFUSED);
  const project = decodeURIComponent(rawProject);
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", "project not found");
  const actions = memberActions(deps);
  const grantCompany = await liveNamedCompany(deps, caller.developerId);
  // #1650: the caller's token names their company, whose own partition holds the project; a token with none is refused.
  const latest = await namedCompanyLatestRevisionRow(deps.documentClient, deps.tableName, requireNamedCompany(caller.companyId), project);
  if (latest === undefined) throw agentXError("NOT_FOUND", "project not found");
  const own = await projectGrant(actions, project, caller.developerId, grantCompany);
  if (!caller.administrator && !grantMay(undefined, "project.members", { name: project, role: own?.role }) && !await companyManagesProject(deps, caller, project)) throw agentXError("FORBIDDEN", CLIENT_MEMBERS_NOT_ALLOWED);
  if (latest === undefined) throw agentXError("NOT_FOUND", `project ${project} is not registered`);
  return executeClientProjectMembersChange(deps, actions, caller, project, grantCompany, request, rawTarget);
}

async function executeClientProjectMembersChange(
  deps: DeveloperRouteDependencies,
  actions: ReturnType<typeof memberActions>,
  caller: ProjectMembersCaller,
  project: string,
  grantCompany: string,
  request: AdaptedHttpRequest,
  rawTarget: string | undefined,
): Promise<unknown> {
  const method = request.method;
  const by = { issuer: `sign-in-client:${caller.clientId}`, subject: caller.developerId };
  if (method === "GET" && rawTarget === undefined) {
    const listed = await listProjectMembers(actions, project, grantCompany);
    const named = await Promise.all(listed.map(async (member) => ({
      ...member, projectRole: projectMemberRoleOf(member.role),
      name: profileDisplayName((await getSignIn<Pick<DeveloperRecord, "displayName" | "provider" | "subject">>(deps, `DEVELOPER#${member.developerId}`)) ?? {}) ?? "Unknown",
    })));
    // Only a person who may change members gets here (a maintainer, or a company owner or admin), so what they may do is the same for every reader: add people at either role. The people they may add are the company's plain members off the project.
    const candidates = await listProjectCandidates(actions, project, grantCompany);
    return {
      project, members: named, grantableRoles: ["contributor", "maintainer"], canAdd: true,
      ...(candidates === undefined ? {} : { candidates: candidates.candidates, candidatesComplete: candidates.complete }),
    } satisfies ClientProjectMembersResponse;
  }
  if (rawTarget === undefined || (method !== "PUT" && method !== "DELETE")) throw routeNotServed();
  const target = await resolveDeveloper(actions, decodeURIComponent(rawTarget), grantCompany);
  if (method === "PUT") {
    const role = memberRoleBody(request);
    if (role !== undefined) return setClientProjectMemberRole(deps, actions, caller, by, project, target.developerId, grantCompany, role);
    // No body is "add as a contributor", as it always was: it never changes a role that is already there (a maintainer is refused in the old words), and a new grant is audited like any role.
    if ((await projectGrant(actions, project, target.developerId, grantCompany)) === undefined) return setClientProjectMemberRole(deps, actions, caller, by, project, target.developerId, grantCompany, "contributor");
    const granted = await grantProjectAccess(actions, by, project, target.developerId, grantCompany);
    console.log(JSON.stringify({ component: "broker", event: "client.project_member_granted", clientId: caller.clientId, by: caller.developerId, developerId: target.developerId, project, already: granted.already }));
    return { project, developerId: target.developerId, outcome: granted.already ? "already_member" : "granted" } satisfies ClientProjectMemberChangeResponse;
  }
  const revoked = await revokeProjectAccess(actions, project, target.developerId, grantCompany);
  console.log(JSON.stringify({ component: "broker", event: "client.project_member_revoked", clientId: caller.clientId, by: caller.developerId, developerId: target.developerId, project, revoked: revoked.revoked }));
  return { project, developerId: target.developerId, outcome: revoked.revoked ? "revoked" : "not_member" } satisfies ClientProjectMemberChangeResponse;
}

const MEMBER_ROLE_BODY_WORDS = "To set a role, send { \"role\": \"contributor\" } or { \"role\": \"maintainer\" }.";
/** The role a PUT names: none for a PUT with no body (the old "add as a contributor"), else exactly `{ role }` with one of the two words. Anything else is refused in these words. */
function memberRoleBody(request: AdaptedHttpRequest): ProjectMemberRole | undefined {
  if (request.body === undefined || request.body === "") return undefined;
  const body = jsonBody(request);
  const keys = body !== null && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
  if (keys.length === 0) return undefined;
  const role = keys.length === 1 && keys[0] === "role" ? (body as { role?: unknown }).role : undefined;
  if (role !== "contributor" && role !== "maintainer") throw agentXError("CONFIG_INVALID", MEMBER_ROLE_BODY_WORDS);
  return role;
}

/**
 * A role change on a project's members (`PUT .../members/{person}` with `{ role }`). The caller passed the members gate (a project maintainer, or a company owner or admin), the one gate for adding, removing and raising anyone: a contributor never gets here.
 * Every change is audited in the same write as the change (no record, no change); a project always keeps one maintainer.
 */
async function setClientProjectMemberRole(
  deps: DeveloperRouteDependencies,
  actions: ReturnType<typeof memberActions>,
  caller: ProjectMembersCaller,
  by: { issuer: string; subject: string },
  project: string,
  developerId: string,
  companyId: string,
  role: ProjectMemberRole,
): Promise<ClientProjectMemberChangeResponse> {
  const done = await setProjectMemberRole(actions, by, project, developerId, companyId, role, (change) => ({
    eventId: `project.member_role_changed:${companyId}:${project}:${developerId}:${randomUUID()}`, companyId, at: new Date(deps.now()).toISOString(), actor: { type: "person", id: caller.developerId },
    action: "project.member_role_changed", subject: { type: "project", id: project }, details: { project, person: developerId, from: change.from, to: change.to },
  }));
  logDeveloperEvent({ event: "client.project_member_role_set", clientId: caller.clientId, by: caller.developerId, developerId, project, outcome: done.outcome });
  return { project, developerId, outcome: done.outcome, projectRole: "to" in done ? done.to : done.role };
}

function isClientProjectCreationRequest(method: string, pathname: string): boolean {
  if (method === "POST") return pathname === "/v1/dev/client/projects" || pathname === CLIENT_PROJECTS_BULK;
  if (method === "GET") return pathname === CLIENT_REPOSITORY_CHOICES || pathname === "/v1/dev/client/repositories";
  return false;
}

async function routeClientReadProject(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  rawProject: string,
  route: DevRoute,
): Promise<ClientProjectResponse> {
  const reader = await authenticateClientToken(deps, request.headers.authorization, Math.floor(deps.now() / 1000));
  requireRouteScope(route, reader);
  const project = decodeURIComponent(rawProject);
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", "project not found");
  return readClientProject(deps, reader.developerId, project, reader.companyId);
}

async function routeClientProjectSubroute(
  deps: DeveloperRouteDependencies,
  request: AdaptedHttpRequest,
  url: URL,
  route: DevRoute,
): Promise<unknown> {
  const lifecycle = CLIENT_LIFECYCLE.exec(url.pathname);
  if (lifecycle !== null) return routeClientLifecycle(deps, request, lifecycle[1]!, lifecycle[2] as LifecycleAction, route);
  const isReadOrWrite = request.method === "GET" || request.method === "PUT";
  const settings = CLIENT_CODE_SETTINGS.exec(url.pathname);
  if (settings !== null && isReadOrWrite) return routeClientCodeSettings(deps, request, settings[1]!, route);
  const setupStatus = CLIENT_SETUP_STATUS.exec(url.pathname);
  if (setupStatus !== null && isReadOrWrite) return routeClientSetupStatus(deps, request, setupStatus[1]!, setupStatus[2] as "/skips" | undefined, route);
  const read = CLIENT_PROJECT.exec(url.pathname);
  if (read !== null && request.method === "GET") return routeClientReadProject(deps, request, read[1]!, route);
  const members = CLIENT_MEMBERS.exec(url.pathname);
  if (members === null) throw routeNotServed();
  return routeClientProjectMembers(deps, request, members[1]!, members[2], route);
}

/**
 * Spec 065: a sign-in client acting as the signed-in person, within its scopes and the person's own rights. 065a: a
 * project's members, which only the project's administrators or a Rovara administrator may see and change.
 */
export async function routeClientRequest(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed();
  if (url.pathname === COMPANY_AUDIT_RECORDS_PATH || url.pathname === COMPANY_EVENTS_PATH) return routeClientCompanyAudit(deps, request, url, route);
  if (isClientProjectCreationRequest(request.method, url.pathname)) return routeClientProjectCreation(deps, request, url, route);
  return routeClientProjectSubroute(deps, request, url, route);
}

async function listedProjectChannelNames(
  deps: DeveloperRouteDependencies,
  project: string,
  channels: readonly string[],
  bindings: readonly SlackChannelBinding[],
  slackUserId: string | undefined,
  companyId: string | undefined,
  fallbackNames: Map<string, { name: string; isPrivate: boolean }>,
): Promise<Map<string, { name: string; isPrivate: boolean }>> {
  if (deps.workspaces === undefined || slackUserId === undefined) return fallbackNames;
  const teams = [...new Set(bindings.filter((row) => row.projectName === project).map((row) => row.teamId))];
  if (teams.length !== 1 || companyId === undefined) return new Map();
  return channelNames(deps, channels, { companyId, teamId: teams[0]! });
}

async function buildListedProjects(
  deps: DeveloperRouteDependencies,
  listed: ReadonlyArray<[string, { access: "granted" | "channel"; channels: string[] }]>,
  policies: Map<string, { revision: number; policy: DeveloperTaskPolicy }>,
  bindings: readonly SlackChannelBinding[],
  slackUserId: string | undefined,
  companyId: string | undefined,
): Promise<DeveloperProjectsResponse["projects"]> {
  // Like checkProjectAccess: a caller with no Slack link is never shown channel names.
  const names = slackUserId === undefined || companySlackMode(deps)
    ? new Map<string, { name: string; isPrivate: boolean }>()
    : await channelNames(deps, listed.flatMap(([, entry]) => entry.channels));
  const projects: DeveloperProjectsResponse["projects"] = [];
  for (const [name, entry] of listed) {
    const known = policies.get(name)!;
    const projectNames = await listedProjectChannelNames(deps, name, entry.channels, bindings, slackUserId, companyId, names);
    projects.push({ name, latestRevision: known.revision, access: entry.access, channels: entry.channels.map((channelId) => describeChannel(channelId, projectNames)), tasks: known.policy });
  }
  return projects;
}

async function listProjects(deps: DeveloperRouteDependencies, caller: DeveloperCaller, companyId?: string): Promise<DeveloperProjectsResponse> {
  return (await listProjectsAndGrants(deps, caller, companyId)).response;
}

/** listProjects, also handing back the grant rows and policies it read, so a caller that needs them (the access check) does not read them a second time (E2E-C alarm 1). */
async function listProjectsAndGrants(deps: DeveloperRouteDependencies, caller: DeveloperCaller, companyId?: string): Promise<{
  response: DeveloperProjectsResponse; grantRows: Array<{ projectName: string; role?: string }>; policies: Map<string, { revision: number; policy: DeveloperTaskPolicy }>;
}> {
  // Company mode, with or without the workspace service: the caller's company filters every project the list shows (the install's own team is the implicit company's).
  companyId ??= companySlackMode(deps) ? await resolveCompany(deps.companies ?? deps.developer.companies, caller.developerId) : undefined;
  // grantsOf, keeping the rows: `developer` and `administrator` rows are grants (FR-013.1).
  const grantRows = await grantRowsOf<{ projectName: string; role?: string }>(deps, caller.developerId, companyId);
  const grants = grantRows.filter((membership) => mayUseProject(membership.role)).map((membership) => membership.projectName);
  const bindings = await bindingsOf(deps, undefined, companyId);
  const policies = await projectsWithPolicy(deps, [...grants, ...bindings.map((binding) => binding.projectName)], companyId);
  const access = await resolveDeveloperAccess({
    ...(deps.workspaces === undefined || companyId === undefined ? {} : { companyId }),
    grants: companyId === undefined ? grants : grants.filter((name) => policies.has(name)),
    bindings: companyId === undefined ? bindings : bindings.filter((binding) => policies.has(binding.projectName)),
    ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }),
    // FR-013 with FR-014: a project's own switch decides whether channel members may use it.
    channelMembersMayUse: (project) => policies.get(project)?.policy.channelMembersMayUse === true,
    channelMembers: safeChannelMembers(deps),
  });
  const listed = [...access.projects].filter(([name]) => policies.has(name));
  const projects = await buildListedProjects(deps, listed, policies, bindings, caller.slackUserId, companyId);
  const response: DeveloperProjectsResponse = {
    developer: {
      id: caller.developerId, name: caller.name, provider: caller.amr,
      ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }),
      ...(caller.email === undefined ? {} : { email: caller.email }),
    },
    projects,
    notices: access.slackUnavailable ? ["slack_unavailable"] : [],
  };
  return { response, grantRows, policies };
}

async function resolveProjectAccessWorkspaceAndBindings(
  deps: DeveloperRouteDependencies,
  caller: ProjectAccessSubject,
  project: string,
  companyId: string | undefined,
): Promise<{ bindings: SlackChannelBinding[]; workspace: SlackWorkspaceScope | undefined }> {
  const requestedWorkspace = deps.workspace === undefined ? undefined : await callerWorkspace(deps, caller, { companyId: deps.workspace.companyId }, deps.workspace.teamId);
  const bindings = (await servingBindingsOf(deps, requestedWorkspace, companyId)).filter((binding) => binding.projectName === project);
  const teams = [...new Set(bindings.map((binding) => binding.teamId))];
  if (deps.workspaces !== undefined && teams.length > 1) throw new SlackWorkspaceRefused();
  const workspace = deps.workspaces === undefined || teams.length === 0 ? undefined : await callerWorkspace(deps, caller, { companyId }, teams[0]);
  return { bindings, workspace };
}

async function fetchFreshChannelMembership(
  deps: DeveloperRouteDependencies,
  slackUserId: string,
  channelIds: readonly string[],
  workspace: SlackWorkspaceScope | undefined,
): Promise<string[]> {
  const memberOf = new Set<string>();
  for (let start = 0; start < channelIds.length; start += CHANNEL_MEMBERS_MAX_CHANNELS) {
    const response = await safeChannelMembers(deps)({
      kind: "channel-members", slackUserId, channelIds: channelIds.slice(start, start + CHANNEL_MEMBERS_MAX_CHANNELS), ...(workspace === undefined ? {} : { workspace }),
    });
    if (!response.ok) throw agentXError("SLACK_UNAVAILABLE", "Slack could not be reached to check your channel membership; try again, or ask an admin for access");
    for (const channelId of response.memberOf) memberOf.add(channelId);
  }
  return [...memberOf];
}

async function throwProjectAccessDenied(
  deps: DeveloperRouteDependencies,
  caller: ProjectAccessSubject,
  project: string,
  channelMembersMayUse: boolean,
  result: { reason: string; visibleChannelIds: readonly string[] },
  workspace: SlackWorkspaceScope | undefined,
): Promise<never> {
  if (result.reason === "tasks-disabled") throw agentXError("PROJECT_TASKS_DISABLED", `tasks from AI tools are turned off for \`${project}\`; use the project's Slack channel, or ask an admin`);
  // Only a channel that would give access is worth naming, and only a public one (R10).
  const visible = caller.slackUserId === undefined || !channelMembersMayUse
    ? []
    : [...(await channelNames(deps, result.visibleChannelIds, workspace)).values()].filter((channel) => !channel.isPrivate).map((channel) => channel.name).sort();
  throw agentXError("PROJECT_ACCESS_DENIED", accessDeniedMessage(project, visible));
}

/**
 * FR-018's first three checks, in order, for one project; the start route calls it (Task 8), and
 * every route must call it before a DeveloperTaskActions member that trusts its caller.
 * PROJECT_NOT_FOUND, then PROJECT_ACCESS_DENIED (naming only public bound channels, R10), or
 * SLACK_UNAVAILABLE when only a channel could have given access and Slack is down, then
 * PROJECT_TASKS_DISABLED.
 */
export async function checkProjectAccess(
  deps: DeveloperRouteDependencies,
  caller: ProjectAccessSubject,
  project: string,
  membership?: { freshMemberOf: readonly string[] },
): Promise<{ revision: number; policy: DeveloperTaskPolicy; access: "granted" | "channel"; channelIds: string[]; companyId?: string }> {
  // A name that is not a project name is never echoed back: it could be long or carry markup.
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("PROJECT_NOT_FOUND", "that is not a valid Rovara project name");
  const companyId = companySlackMode(deps) ? await resolveCompany(deps.companies ?? deps.developer.companies, caller.developerId) : undefined;
  const known = (await projectsWithPolicy(deps, [project], companyId)).get(project);
  if (known === undefined) throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist in this Rovara`);
  const grants = (await grantsOf(deps, caller, companyId)).filter((name) => name === project);
  const { bindings, workspace } = await resolveProjectAccessWorkspaceAndBindings(deps, caller, project, companyId);
  const projectMemberships = grants.map((projectName) => ({ projectName, role: "developer" }));
  const evaluate = (freshMemberOf?: readonly string[]) => evaluateProjectAuthority({
    project,
    revision: { revision: known.revision, definition: { developerTasks: known.policy } },
    memberships: projectMemberships,
    bindings,
    ...(companyId === undefined ? {} : { companyId }),
    ...(freshMemberOf === undefined ? {} : { freshMemberOf }),
    ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }),
  });
  let result = evaluate(membership?.freshMemberOf);
  if (result.kind === "needs-membership") {
    result = evaluate(await fetchFreshChannelMembership(deps, caller.slackUserId!, result.channelIds, workspace));
  }
  if (result.kind === "unavailable" || result.kind === "needs-membership") throw agentXError("SLACK_UNAVAILABLE", "Slack could not be reached to check your channel membership; try again, or ask an admin for access");
  if (result.kind === "not-found") throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist in this Rovara`);
  if (result.kind === "denied") return await throwProjectAccessDenied(deps, caller, project, known.policy.channelMembersMayUse, result, workspace);
  // DEC 254zzz98 (re-review H): the caller's company as resolved here, so the start can check the project row it actually loads (developer-tasks.ts startTask).
  return { revision: result.revision, policy: result.policy, access: result.access, channelIds: result.channelIds, ...(companyId === undefined ? {} : { companyId }) };
}

/**
 * Spec 041 FR-002: a project's workspaces, newest first, from the sparse byWorkspaceProject index.
 * Only a workspace's own fields are read; the index carries the whole item, so no second get is
 * needed per workspace.
 */
async function projectWorkspaces(deps: DeveloperRouteDependencies, project: string, company?: OrgId): Promise<DeveloperWorkspace[]> {
  const items: Array<Record<string, unknown>> = [];
  // DEC 254zzz80: a named company's workspaces are listed from its own index partition (`workspaceProjectIndexValue`), never the bare name another company's project may share;
  // an item there must name this company (`orgId` or `companyId`) and no other: one that names another company, or none, is drift and left out.
  const ownCompany = (item: Record<string, unknown>) => company === undefined
    || ((item.orgId === company || item.companyId === company) && ownPartitionRow(item, company) && item[WORKSPACE_PROJECT_INDEX.partitionKey] === workspaceProjectIndexValue(company, project));
  let start: Record<string, unknown> | undefined;
  do {
    const response = await deps.documentClient.send(new QueryCommand({
      TableName: deps.tableName,
      IndexName: WORKSPACE_PROJECT_INDEX.name,
      KeyConditionExpression: "#project = :project",
      ExpressionAttributeNames: { "#project": WORKSPACE_PROJECT_INDEX.partitionKey },
      ExpressionAttributeValues: { ":project": company === undefined ? project : workspaceProjectIndexValue(company, project) },
      // Newest first, and never more than one page past the cap: a project with thousands of
      // thread workspaces must not turn one page load into an unbounded scan.
      ScanIndexForward: false,
      Limit: DEVELOPER_WORKSPACES_PER_PROJECT,
      ...(start === undefined ? {} : { ExclusiveStartKey: start }),
    })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
    items.push(...(response.Items ?? []).filter((item) => item.entityType !== "WORKSPACE_COMPANY_POINTER" && ownCompany(item)));
    start = items.length >= DEVELOPER_WORKSPACES_PER_PROJECT ? undefined : response.LastEvaluatedKey;
  } while (start !== undefined);

  const workspaces: DeveloperWorkspace[] = [];
  for (const item of items.slice(0, DEVELOPER_WORKSPACES_PER_PROJECT)) {
    const parsed = WorkspaceInstanceSchema.safeParse(workspaceRecordFields(item));
    // A record this release cannot read is left out rather than failing the whole listing.
    if (!parsed.success) {
      logDeveloperEvent({ event: "developer.workspace_unreadable", project, reason: parsed.error.issues[0]?.message ?? "invalid" });
      continue;
    }
    const workspace = parsed.data;
    workspaces.push({
      id: workspace.id,
      projectName: workspace.projectName,
      projectRevision: workspace.projectRevision,
      status: workspace.status,
      busy: workspace.activeOperationId !== null,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    });
  }
  return workspaces;
}

/**
 * FR-001: the projects the caller may use, with the workspaces in each of them. The projects come
 * from listProjects itself, so this route applies exactly the same access rules (grants, and channel
 * membership only where the project's developerTasks policy allows it, failing closed).
 */
async function listWorkspaces(deps: DeveloperRouteDependencies, caller: DeveloperCaller): Promise<DeveloperWorkspacesResponse> {
  // DEC 254zzz80: the caller's company as listProjects resolves it (live membership); a named company's listing and workspaces are read under one bounded company budget.
  const companyId = companySlackMode(deps) ? await resolveCompany(deps.companies ?? deps.developer.companies, caller.developerId) : undefined;
  const company = namedCompany(companyId);
  const scope = company === undefined ? undefined : boundedCompanyReads(deps.documentClient, deps.now);
  if (scope !== undefined) deps = { ...deps, documentClient: scope.client };
  const listing = await listProjects(deps, caller, companyId);
  const workspaces: DeveloperWorkspace[] = [];
  for (const project of listing.projects) workspaces.push(...await projectWorkspaces(deps, project.name, company));
  scope?.check();
  // Across projects, still newest first, so the page's list reads as one timeline.
  workspaces.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return { ...listing, workspaces };
}

function isTaskCommentPost(request: AdaptedHttpRequest, url: URL): boolean {
  return request.method === "POST" && /^\/v1\/dev\/tasks\/[^/]+\/comments$/.test(url.pathname);
}

/**
 * The task-local name of a person the People confirmation page shows, from the immutable PERSON row and its matching PERSON_SUBJECT row (the rows the old presentation reader used), never from the
 * live People view: that view needs the display reads, which a Slack-shared task in a deployment without them refuses, and a confirmation that cannot say whom it changes would be unusable. The page
 * calls this only after the proposal itself was read for this caller (the proposer's own pending request), so no name is given to anyone else.
 */
export async function taskPersonStoredName(deps: DeveloperRouteDependencies, taskId: string, personId: string): Promise<string | undefined> {
  const read = async (sk: string) => (await deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: { pk: `DEVTASK#${taskId}`, sk }, ConsistentRead: true }))) as { Item?: Record<string, unknown> };
  const person = (await read(`PERSON#${personId}`)).Item;
  if (person === undefined || person["personId"] !== personId || typeof person["developerId"] !== "string" || typeof person["name"] !== "string") return undefined;
  const subject = (await read(`PERSON_SUBJECT#${person["developerId"]}`)).Item;
  return subject !== undefined && subject["personId"] === personId && subject["developerId"] === person["developerId"] ? person["name"] : undefined;
}

function optionalWorkflowTaskDependencies(deps: DeveloperRouteDependencies) {
  return {
    ...(deps.workflowE2EPresentation === undefined ? {} : { workflowE2EPresentation: deps.workflowE2EPresentation }),
    ...(deps.workflowE2EPublicationChecks === undefined ? {} : { workflowE2EPublicationChecks: deps.workflowE2EPublicationChecks }),
    ...(deps.workflowE2EScenarioResults === undefined ? {} : { workflowE2EScenarioResults: deps.workflowE2EScenarioResults }),
    ...(deps.workflowE2EArtifact === undefined ? {} : { workflowE2EArtifact: deps.workflowE2EArtifact }),
    ...(deps.startWorkflowE2EBaseline === undefined ? {} : { startWorkflowE2EBaseline: deps.startWorkflowE2EBaseline }),
    ...(deps.validateWorkflowE2EApplicationPlan === undefined ? {} : { validateWorkflowE2EApplicationPlan: deps.validateWorkflowE2EApplicationPlan }),
    ...(deps.registeredRepositoryIdentity === undefined ? {} : { registeredRepositoryIdentity: deps.registeredRepositoryIdentity }),
    ...(deps.refreshTaskFeedback === undefined ? {} : { refreshTaskFeedback: deps.refreshTaskFeedback.bind(deps) }),
  };
}

function optionalTaskConfigDependencies(deps: DeveloperRouteDependencies) {
  return {
    ...(deps.developer.slackTeamId === undefined ? {} : { slackTeamId: deps.developer.slackTeamId }),
    ...(deps.developer.coreTasks === undefined ? {} : { coreTasks: deps.developer.coreTasks }),
    ...(deps.developer.taskPeopleConfiguration === undefined ? {} : { taskPeopleConfiguration: deps.developer.taskPeopleConfiguration }),
    ...(deps.developer.workflowDependenciesEnabled === undefined ? {} : { workflowDependenciesEnabled: deps.developer.workflowDependenciesEnabled }),
    ...(deps.developer.inviteTaskPerson === undefined ? {} : { inviteTaskPerson: deps.developer.inviteTaskPerson }),
    ...(deps.developer.slackRequestQueue === undefined ? {} : { slackRequestQueue: deps.developer.slackRequestQueue }),
  };
}

function optionalTaskDisplayDependencies(
  deps: DeveloperRouteDependencies,
  identityDependencies: (task: DeveloperTaskRecord, admission?: TaskPeopleDisplayAdmission) => Promise<TaskPersonIdentityDependencies>,
  projectChannelIds: (project: string, workspace?: SlackWorkspaceScope) => Promise<string[]>,
) {
  return {
    ...(deps.developer.taskPeopleDisplayRead === undefined ? {} : {
      createTaskPeopleDisplayAdmission: () => taskPeopleDisplayAdmission({ now: deps.now, read: deps.developer.taskPeopleDisplayRead! }),
      listTaskPeople: async (task: DeveloperTaskRecord, admission: TaskPeopleDisplayAdmission) => {
        const identity = await identityDependencies(task, admission);
        const workspace = identity.workspace;
        const channels = [...new Set([...(await projectChannelIds(task.project, workspace)), ...(task.share === undefined ? [] : [task.share.channelId])])].sort();
        admission.assertOpen();
        const answer = await admission.directory({ kind: "task-channel-people", channelIds: channels, ...(workspace === undefined ? {} : { workspace }) });
        if (!answer.ok) throw agentXError("SLACK_UNAVAILABLE", "the complete task People directory is unavailable");
        admission.assertOpen();
        const identities = await registerTaskChannelPeople(identity, task, answer.users, () => admission.assertOpen());
        admission.assertOpen();
        const bySlack = new Map(answer.users.map((user) => [user.id, user]));
        return identities.map((identity) => {
          const slackUserId = identity.slackUserId;
          const user = slackUserId === undefined ? undefined : bySlack.get(slackUserId);
          if (slackUserId === undefined || user === undefined) throw agentXError("SLACK_UNAVAILABLE", "the complete task People directory is unavailable");
          return { subject: { developerId: identity.developerId, slackUserId }, identity, eligible: true,
            channelMember: task.share === undefined || user.memberOf.includes(task.share.channelId) };
        });
      },
    }),
    ...(deps.developer.channelInfo === undefined ? {} : {
      boundChannels: async (channelIds: readonly string[], workspace?: SlackWorkspaceScope) => {
        const known = await channelNames(deps, channelIds, workspace);
        return channelIds.map((channelId) => {
          const channel = known.get(channelId);
          return channel === undefined ? { channelId } : { channelId, name: channel.name, isPrivate: channel.isPrivate };
        });
      },
    }),
  };
}

export function developerTaskRouteDependencies(
  routeDeps: DeveloperRouteDependencies,
  caller: DeveloperCaller,
  initialSlackThread?: { teamId: string; channelId: string; threadTs: string },
  trustedCaller: DeveloperCaller | null = caller,
): DeveloperTaskRouteDependencies {
  // LIST-SPEED 1211: every read these dependencies make of the task record, People list, project grant or workspace record is answered from the request's own memo while a list or a task read has one open (core/request-read-memo.ts); a write
  // through them empties it. Outside such a request the client is used as it is.
  const deps: DeveloperRouteDependencies = { ...routeDeps, documentClient: withRequestMemo(routeDeps.documentClient) };
  const taskWorkspace = (task: DeveloperTaskRecord) => callerWorkspace(deps, caller, task, task.share?.teamId);
  const workspaceForProject = async (project: string): Promise<SlackWorkspaceScope | undefined> => {
    if (!companySlackMode(deps)) return undefined;
    if (deps.workspaces === undefined) throw new SlackWorkspaceRefused();
    const companyId = await resolveCompany(deps.companies ?? deps.developer.companies, caller.developerId);
    if (companyId === undefined || await latestDefinition(deps, project, companyId) === undefined) throw new SlackWorkspaceRefused();
    if (initialSlackThread !== undefined) {
      const candidate = await callerWorkspace(deps, caller, { companyId }, initialSlackThread.teamId);
      const binding = (await servingBindingsOf(deps, candidate)).find((row) => row.projectName === project && row.channelId === initialSlackThread.channelId);
      if (binding === undefined) throw new SlackWorkspaceRefused();
      return callerWorkspace(deps, caller, { companyId }, binding.teamId);
    }
    // The project's workspace is wherever its links are, a paused one included (a paused link is no target, but a share that finds only it must say so, not be refused as no workspace).
    const teams = [...new Set((await bindingsOf(deps, undefined, companyId)).filter((row) => row.projectName === project).map((row) => row.teamId))];
    // A complete, clean read of the company's links with none for the project is the one definite "not linked" answer (every read above throws on
    // failure). Two workspaces is a refusal, not "not linked".
    if (teams.length === 0) throw new SlackProjectNotLinked();
    if (teams.length !== 1) throw new SlackWorkspaceRefused();
    return callerWorkspace(deps, caller, { companyId }, teams[0]);
  };
  const projectChannelIds = async (project: string, workspace?: SlackWorkspaceScope) => (await servingBindingsOf(deps, workspace ?? await workspaceForProject(project)))
    .filter((binding) => binding.projectName === project)
    .map((binding) => binding.channelId)
    .sort();
  /** The project's paused links (never a sharing target): so a share that finds only these can say why. */
  const pausedChannelIds = async (project: string, workspace?: SlackWorkspaceScope) => (await bindingsOf(deps, workspace ?? await workspaceForProject(project)))
    .filter((binding) => binding.projectName === project && bindingPaused(binding))
    .map((binding) => binding.channelId)
    .sort();
  // C2 (plan 4.1, decisions D1, D3): the web proof's reads, none of them Slack's. The developer record and the membership are the sign-in table's
  // own rows (the reviewed reader every sign-in uses); the grant is the project's in the TASK'S company, by grant only (no channel list, no Slack id).
  const developerRecord = async (targetDeveloperId: string): Promise<DeveloperRecord | undefined> => {
    const response = await readingMembership(() => deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: { pk: `DEVELOPER#${targetDeveloperId}`, sk: META }, ConsistentRead: true }))) as { Item?: DeveloperRecord };
    return developerRecordKeyedBy(response.Item, targetDeveloperId); // the id lives only in the row's key (real rows have no `developerId` attribute); a disagreeing attribute refuses
  };
  const definitionReads = new Map<string, ReturnType<typeof latestDefinition>>();
  const webProof: Pick<TaskPersonIdentityDependencies, "companyMembership" | "projectGrant" | "projectMemberIds"> = {
    // C4: one bounded page of the project's side of its grants (admin-actions.ts projectMemberKey rows); each id is proved live before use.
    // DEC 254zzz80: in the TASK'S company's own partition for a named company (company-layout.ts); the legacy rows otherwise.
    projectMemberIds: async (project, limit, companyId) => {
      const response = await readingMembership(() => deps.documentClient.send(new QueryCommand({
        TableName: deps.tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :developer)",
        ExpressionAttributeValues: { ":pk": projectMemberKey(project, "", companyId).pk, ":developer": "DEVELOPER#" }, ConsistentRead: true, Limit: limit,
      }))) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
      const ids = (response.Items ?? []).map((item) => typeof item.sk === "string" && item.sk.startsWith("DEVELOPER#") ? item.sk.slice("DEVELOPER#".length) : "");
      return { ids, complete: response.LastEvaluatedKey === undefined };
    },
    companyMembership: async (targetDeveloperId) => {
      // Only an install with the company layer has live memberships; without it there is no web proof (unavailable, a refusal).
      if ((deps.companies ?? deps.developer.companies) === undefined) throw agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
      const key = membershipKey(targetDeveloperId);
      const response = await readingMembership(() => deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: key, ConsistentRead: true }))) as { Item?: Record<string, unknown> };
      if (response.Item !== undefined && (response.Item.pk !== key.pk || response.Item.sk !== key.sk)) throw agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
      return strictLiveMembership(response.Item, targetDeveloperId);
    },
    projectGrant: async (targetDeveloperId, project, companyId) => {
      // C4 read budget: one project definition read per request however many people are proved (the candidates list proves up to 200), and one
      // person's own grant rows are read up to a cap; a person with more is unreadable (a refusal), never read without bound.
      const definitionKey = `${companyId}\u0000${project}`;
      let pending = definitionReads.get(definitionKey);
      if (pending === undefined) {
        pending = latestDefinition(deps, project, companyId);
        definitionReads.set(definitionKey, pending);
        pending.catch(() => definitionReads.delete(definitionKey));
      }
      const revision = await pending;
      if (revision === undefined) throw agentXError("PROJECT_NOT_FOUND", "task person project was not found");
      const memberships = await grantRowsOf<{ pk?: string; sk?: string; projectName: string; role?: string }>(markedReads(deps), targetDeveloperId, companyId, WEB_PROOF_GRANT_ROWS_MAX);
      const result = evaluateProjectAuthority({ project, revision: { revision: revision.revision, definition: { developerTasks: revision.developerTasks } }, memberships, bindings: [], ...(companyId === undefined ? {} : { companyId }) });
      if (result.kind === "allowed") return result.access === "granted";
      if (result.kind === "denied" && result.reason === "project-access") return false;
      throw agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
    },
  };
  /**
   * When the Slack parts cannot be built (no Slack on this install, or no workspace for the task), only a `web` identity can still be proven:
   * a `slack` identity's check throws the very error the build threw (as before C2), and every Slack port refuses.
   */
  const webOnlyIdentityDependencies = (cause: unknown): TaskPersonIdentityDependencies => {
    const slackUnavailable = cause instanceof Error ? cause : agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
    const noSlack = async (): Promise<never> => { throw slackUnavailable; };
    // Only the definite answer (the project has no Slack link) lets a Slack-linked creator be proved on the web proof; an outage or any other
    // refusal keeps them a `slack` identity, whose check throws this error, so nothing is registered as `web` because a read failed.
    const slackNotLinked = cause instanceof SlackProjectNotLinked;
    return {
      documentClient: deps.documentClient, tableName: deps.tableName, slackTeamId: "", now: deps.now, uuid: randomUUID, slackUnavailable,
      ...(slackNotLinked ? { slackNotLinked } : {}),
      taskPersonProof: noSlack, developerRecord, projectChannelIds: noSlack, targetProjectAccess: noSlack, ...webProof,
      ...(trustedCaller === null ? {} : { trustedCaller }),
    };
  };
  /** A `slack` identity still refuses with the Slack build's own error; a `web` identity needs no Slack (C2). */
  const identityDependenciesOrWebOnly = async (task: DeveloperTaskRecord, admission?: TaskPeopleDisplayAdmission): Promise<TaskPersonIdentityDependencies> => {
    try {
      return await identityDependencies(task, admission);
    } catch (error) {
      return webOnlyIdentityDependencies(error);
    }
  };
  const identityDependencies = async (task: DeveloperTaskRecord, admission?: TaskPeopleDisplayAdmission): Promise<TaskPersonIdentityDependencies> => {
    const workspace = isHostedTaskProvider(task.provider) && task.share === undefined
      ? await workspaceForProject(task.project) : await taskWorkspace(task);
    const slackTeamId = workspace?.teamId ?? deps.developer.slackTeamId;
    const taskPersonProof = admission?.proof.bind(admission) ?? deps.developer.taskPersonProof;
    if (slackTeamId === undefined || taskPersonProof === undefined) throw agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
    return {
      documentClient: deps.documentClient, tableName: deps.tableName, slackTeamId, now: deps.now, uuid: randomUUID, taskPersonProof,
      ...(workspace === undefined ? {} : { workspace }),
      developerRecord,
      ...webProof,
      projectChannelIds: (project) => projectChannelIds(project, workspace),
      targetProjectAccess: async (subject, project, freshMemberOf) => {
        const revision = await latestDefinition(deps, project, workspace?.companyId);
        if (revision === undefined) throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist in this Rovara`);
        const [memberships, allBindings] = await Promise.all([
          grantRowsOf<{ projectName: string; role?: string }>(markedReads(deps), subject.developerId, workspace?.companyId),
          servingBindingsOf(deps, workspace),
        ]);
        const result = evaluateProjectAuthority({
          project,
          revision: { revision: revision.revision, definition: { developerTasks: revision.developerTasks } },
          memberships,
          bindings: allBindings,
          ...(workspace?.companyId === undefined ? {} : { companyId: workspace.companyId }),
          freshMemberOf,
          ...(subject.slackUserId === undefined ? {} : { slackUserId: subject.slackUserId }),
        });
        if (result.kind === "allowed") return result.access;
        if (result.kind === "unavailable" || result.kind === "needs-membership") {
          throw agentXError("SLACK_UNAVAILABLE", "task person identity proof is unavailable");
        }
        if (result.kind === "not-found") throw agentXError("PROJECT_NOT_FOUND", `project \`${project}\` doesn't exist in this Rovara`);
        if (result.kind === "denied" && result.reason === "tasks-disabled") {
          throw agentXError("PROJECT_TASKS_DISABLED", `tasks from AI tools are turned off for \`${project}\`; use the project's Slack channel, or ask an admin`);
        }
        // System qualification has no channel-name lookup or human-facing error decoration.
        throw agentXError("PROJECT_ACCESS_DENIED", "task person identity could not be verified");
      },
      ...(trustedCaller === null ? {} : { trustedCaller }),
    };
  };
  return {
    documentClient: deps.documentClient,
    tableName: deps.tableName,
    taskMoneyVisible: async (task) => {
      const own = taskOwnerView(task)?.developerId === caller.developerId;
      const reader = deps.companies ?? deps.developer.companies;
      if (reader === undefined) return own;
      const membership = await reader.membershipOf?.(caller.developerId);
      if (membership === undefined) return own && await reader.companyOf(caller.developerId) === taskCompanyId(task);
      return membership.companyId === taskCompanyId(task) && taskMay(membership.role, "task.money.view", own ? "requester" : undefined);
    },
    issuer: deps.developer.issuer,
    actions: deps.tasks!,
    ...optionalTaskConfigDependencies(deps),
    ...optionalWorkflowTaskDependencies(deps),
    ...optionalTaskDisplayDependencies(deps, identityDependencies, projectChannelIds),
    taskPeopleStart: async task => prepareTaskPeopleStart(await identityDependenciesOrWebOnly(task), task),
    checkTaskPerson: async (task, developerId, admission) => checkTaskPersonIdentity(await identityDependenciesOrWebOnly(task, admission), task, developerId),
    // C4 (plan 4.2 "Add a person from the web"): the web proof's own reads, which need no Slack.
    registerTaskWebPerson: async (task, developerId) => registerTaskWebPerson(await identityDependenciesOrWebOnly(task), task, developerId),
    listTaskWebCandidates: async (task, limit) => listTaskWebCandidates(await identityDependenciesOrWebOnly(task), task, caller.developerId, limit),
    resolveTaskPickerPerson: async (taskId, slackUserId) => {
      const response = await deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: { pk: `DEVTASK#${taskId}`, sk: "META" }, ConsistentRead: true })) as { Item?: DeveloperTaskRecord };
      if (response.Item === undefined) throw agentXError("PROJECT_ACCESS_DENIED", "task person identity could not be verified");
      const task = response.Item;
      const dependencies = await identityDependencies(task);
      const resolved = await resolveTaskPickerPersonWithId(dependencies, task, slackUserId);
      const proof = await checkTaskPersonIdentity(dependencies, task, resolved.identity.developerId);
      const resolvedSlackUserId = resolved.identity.slackUserId;
      if (!proof.eligible || proof.identity.developerId !== resolved.identity.developerId || resolvedSlackUserId === undefined || proof.identity.slackUserId !== resolvedSlackUserId) {
        throw agentXError("PROJECT_ACCESS_DENIED", "task person identity could not be verified");
      }
      return { personId: resolved.personId, developerId: resolved.identity.developerId, slackUserId: resolvedSlackUserId, channelMember: proof.channelMember };
    },
    taskPeopleChannel: async (taskId) => {
      const response = await deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: { pk: `DEVTASK#${taskId}`, sk: "META" }, ConsistentRead: true })) as { Item?: DeveloperTaskRecord };
      const share = response.Item?.share;
      if (share === undefined || typeof share.teamId !== "string" || typeof share.channelId !== "string" || typeof share.threadTs !== "string") {
        throw agentXError("PROJECT_ACCESS_DENIED", "task channel could not be verified");
      }
      return { teamId: share.teamId, channelId: share.channelId, threadTs: share.threadTs };
    },
    ...(initialSlackThread === undefined ? {} : { initialSlackThread }),
    checkAccess: async (project) => {
      try {
        const workspace = await workspaceForProject(project);
        return await checkProjectAccess(workspace === undefined ? deps : { ...deps, workspace }, caller, project);
      } catch (error) {
        // startTask audits AgentXError refusals; never expose a directory cause as an unaudited 500.
        if (error instanceof SlackWorkspaceRefused) throw agentXError("SLACK_UNAVAILABLE", "This Slack workspace is not available.");
        throw error;
      }
    },
    taskReaderPerson: (developerId, project, taskCompany, options) => taskReaderPerson(deps, developerId, project, taskCompany, options),
    // #1673: the share mode route's rights, read live (a failed read is the retryable answer, membership-read.ts): the caller's company role, and their grant in a company's own partition.
    callerCompanyRights: {
      membership: () => readingMembership(async () => (deps.companies ?? deps.developer.companies)?.membershipOf?.(caller.developerId)),
      projectRole: async (project, companyId) => (await projectGrant(memberActions(deps), project, caller.developerId, companyId))?.role,
    },
    ...(!companySlackMode(deps) ? {} : { workspaceForTask: taskWorkspace, workspaceForProject }),
    channelMember: async (slackUserId, channelId, workspace) => {
      if (companySlackMode(deps) && (workspace === undefined || await callerWorkspace(deps, caller, { companyId: workspace.companyId }, workspace.teamId) === undefined)) throw new SlackWorkspaceRefused();
      const answer = await safeChannelMembers(deps)({ kind: "channel-members", slackUserId, channelIds: [channelId], ...(workspace === undefined ? {} : { workspace }) });
      if (!answer.ok) throw agentXError("SLACK_UNAVAILABLE", "Slack could not be reached to check your membership of that channel; try again shortly");
      return answer.memberOf.includes(channelId);
    },
    projectChannelIds,
    pausedChannelIds,
    now: deps.now,
  };
}

const CompanyInviteInput = z.object({ email: z.string().trim().min(3).max(320).email(), role: z.literal("member"), expiresInHours: z.number().int().min(1).max(720) }).strict();
type CompanyPreapprovalAction =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "resend"; emailHash: string }
  | { kind: "withdraw"; emailHash: string };

function parseCompanyPreapprovalAction(method: string, pathname: string): CompanyPreapprovalAction | undefined {
  if (pathname === "/v1/dev/company/preapprovals") return method === "POST" ? { kind: "create" } : method === "GET" ? { kind: "list" } : undefined;
  const resendHash = /^\/v1\/dev\/company\/preapprovals\/([a-f0-9]{64})\/resend$/.exec(pathname)?.[1];
  if (method === "POST" && resendHash !== undefined) return { kind: "resend", emailHash: resendHash };
  const hash = /^\/v1\/dev\/company\/preapprovals\/([a-f0-9]{64})$/.exec(pathname)?.[1];
  if (method === "DELETE" && hash !== undefined) return { kind: "withdraw", emailHash: hash };
  return undefined;
}

async function requireCompanyAdminMember(
  deps: DeveloperRouteDependencies,
  caller: DeveloperCaller,
  companyId: string | undefined,
  notFound: () => Error,
): Promise<z.infer<typeof Membership>> {
  let member: z.infer<typeof Membership>;
  try {
    const response = await readingMembership(() => deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true }))) as { Item?: unknown };
    member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined) throw new Error("membership unavailable");
  } catch (error) { rethrowMembershipReadFailure(error); throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
  if (!roleMay(member.role, "company.people.invite")) throw notFound();
  return member;
}

function buildCompanyPreapprovalForward(
  action: Exclude<CompanyPreapprovalAction, { kind: "list" }>,
  request: AdaptedHttpRequest,
  companyId: string,
  developerId: string,
): { forwarded: CompanyPreapprovalRequest; link?: { secret: string; secretHash: string } } {
  if (action.kind === "create") {
    const parsed = CompanyInviteInput.safeParse(jsonBody(request));
    if (!parsed.success) throw agentXError("CONFIG_INVALID", "a member invitation needs an email and an expiry from 1 to 720 hours");
    const link = newCompanyInviteLink();
    return { link, forwarded: { kind: "company-preapprove", companyId, ...parsed.data, createdBy: developerId, inviteHash: link.secretHash } };
  }
  if (action.kind === "resend") {
    const parsed = z.object({ expiresInHours: z.number().int().min(1).max(720) }).strict().safeParse(jsonBody(request));
    if (!parsed.success) throw agentXError("CONFIG_INVALID", "an invite resend needs an expiry from 1 to 720 hours");
    const link = newCompanyInviteLink();
    return { link, forwarded: { kind: "company-preapproval-resend", companyId, emailHash: action.emailHash, ...parsed.data, createdBy: developerId, inviteHash: link.secretHash } };
  }
  return { forwarded: { kind: "company-preapproval-withdraw", companyId, emailHash: action.emailHash, createdBy: developerId } };
}

/**
 * DEC 254h / 254zzz184: `GET` lists the company's invites (#1647); `POST` makes a single-use link; `POST .../{inviteId}/resend` atomically replaces it for a live pending invite. `DELETE`
 * withdraws the pre-approval. The secret is answered once and only its SHA-256 travels to the sign-in Lambda and is stored.
 */
async function companyPreapprovalRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<CompanyPreapprovalCreated | CompanyPreapprovalList | { ok: true }> {
  // `notFound` is also the non-admin hide below, so it stays a bare "not found"; an unmatched action or path is an unserved route (same words, plus the reason).
  const notFound = () => agentXError("NOT_FOUND", "not found");
  if (deps.companies === undefined) throw routeNotServed();
  const action = parseCompanyPreapprovalAction(request.method, url.pathname);
  if (action === undefined) throw routeNotServed("not found");
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  // Named scopes never authorize invitations; full access is checked before the live membership role.
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  const member = await requireCompanyAdminMember(deps, caller, companyId, notFound);
  // #1647: the list, for the company of the live membership just read.
  if (action.kind === "list") return await listCompanyPreapprovals(deps.developer.companyPreapprovalList, member.companyId, deps.now());
  if (action.kind === "resend" && !changesCompanyPeople(caller)) throw agentXError("FORBIDDEN", PEOPLE_CHANGE_CLIENTS_MESSAGE);
  const { forwarded, link } = buildCompanyPreapprovalForward(action, request, member.companyId, caller.developerId);
  let answer: false | { expiresAt?: number } | undefined;
  try { answer = await deps.developer.companyPreapprovals?.(forwarded); }
  catch { throw notFound(); }
  if (answer === undefined || answer === false) throw notFound();
  if (link === undefined) return { ok: true };
  // A stored pre-approval whose expiry did not come back (a broken reply): the secret is never shown; the inviter withdraws that invitation and invites again.
  if (answer.expiresAt === undefined) throw notFound();
  return { ok: true, invite: { secret: link.secret, expiresAt: new Date(answer.expiresAt * 1000).toISOString() } };
}

/**
 * POST /v1/dev/company is restricted to the web app. The invitation path forwards only a code hash.
 * Explicit GitHub creation delegates proof and idempotency to the sign-in Lambda. The original
 * companyless session can retry a lost result. A refresh adopts current membership.
 */
async function companySelfCreateRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<CompanySelfCreateResponse> {
  if (deps.companies === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed();
  // The route table's `full` row is applied while authenticating, before anything else is read.
  const caller = await authenticateCaller(deps, request.headers.authorization, route, { companyless: true, signupReplay: true });
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", "creating a company is done in the Rovara web app");
  const create = deps.developer.companySelfCreate;
  if (create === undefined) throw routeNotServed();
  const body = z.union([GithubCreationBody, CompanySelfCreateBodySchema]).safeParse(jsonBody(request));
  if (!body.success) throw agentXError("CONFIG_INVALID", COMPANY_SELF_CREATE_TEXT.badName);
  let answer: CompanySelfCreateAnswer;
  if ("mode" in body.data) {
    if (caller.amr !== "github") throw agentXError("FORBIDDEN", "Sign in with GitHub to create a workspace.");
    answer = await create({ kind: "company-github-create", personId: caller.developerId, sessionId: caller.sessionId, name: body.data.name, requestId: body.data.requestId });
  } else {
    // A missing, non-text or overlong code remains a code attempt, never public signup.
    const code = typeof body.data.inviteCode === "string" && body.data.inviteCode.length <= COMPANY_INVITE_CODE_MAX ? body.data.inviteCode : "";
    answer = await create({ kind: "company-self-create", personId: caller.developerId, name: body.data.name, codeHash: companyInviteCodeHash(code) });
  }
  return companyCreationResponse(answer, "mode" in body.data);
}

function companyCreationResponse(answer: CompanySelfCreateAnswer, github: boolean): CompanySelfCreateResponse {
  if (answer.ok) {
    if (!("companyId" in answer) || (github && !answer.companyId.startsWith("org_plg1"))) throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not confirm workspace creation.");
    return { companyId: answer.companyId, companyName: answer.companyName, companyRole: "owner" };
  }
  if (answer.error === "refused") throw agentXError("FORBIDDEN", github ? "GitHub workspace creation is unavailable for this sign-in. Check your verified primary email and any pending team requests." : COMPANY_SELF_CREATE_TEXT.refused);
  if (answer.error === "conflict") throw agentXError("IDEMPOTENCY_CONFLICT", "This request already created a workspace with another name.");
  if (answer.error === "already_member") throw agentXError("ALREADY_IN_ORG", COMPANY_SELF_CREATE_TEXT.alreadyMember);
  if (answer.error === "rate_limited") throw agentXError("TOO_MANY_REQUESTS", COMPANY_SELF_CREATE_TEXT.rateLimited);
  throw agentXError("RUNTIME_UNAVAILABLE", "Rovara could not reach its sign-in service; try again");
}

/** Lane LM8: the lessons API's paths (`core-host/lessons-api.ts` parses the same paths; a test holds the two equal). */
export const LESSONS_API_ROUTES = /^\/v1\/dev\/projects\/([^/]+)\/(?:lessons(?:\/(mode|mode\/trial-offer|weekly|weekly-summary|retire-requests|decisions|measure|tuning|replay|areas|learning-sources)|\/([^/]+)\/(approve|reject|retire|retire-request|skill|keep))?|tasks\/([^/]+)\/lessons(?:\/([^/]+)\/(not-helpful))?|lessons\/learning-sources\/([a-z0-9_]{1,40})|skills(?:\/([a-z0-9][a-z0-9-]{0,63})(?:\/(approve|retire))?)?)$/u;

/** L4-AK1H: the team knowledge reads' paths (`core-host/knowledge-api.ts` parses the same paths; a test holds the two equal). Both are POSTs (a repository's address stays out of addresses and access logs). */
export const KNOWLEDGE_API_ROUTES = /^\/v1\/dev\/projects\/([^/]+)\/(?:lessons|knowledge\/(?:areas|propose))$/u;

/** Lessons phase 4: the weekly cards and what a person does with them (`core-host/lessons-graduation.ts` parses the same paths, with strict ids; a test holds the two equal where they are valid). Answered by the same lessons API. */
export const LESSONS_GRADUATION_ROUTES = /^\/v1\/dev\/projects\/([^/]+)\/lessons\/(?:(graduation)|tidy\/(retire-chosen|later)|check-drafts\/([^/]+)\/(started|dismiss)|rules\/([^/]+)\/(retire)|([^/]+)\/(graduate|graduate-later|both-places))$/u;

/** The Home number's paths (`core-host/lessons-repeats-api.ts` parses the same paths; a test holds the two equal). */
export const LESSONS_REPEATS_ROUTES = /^\/v1\/dev\/(?:projects\/([^/]+)\/)?lessons\/repeats$/u;

/** Lane W part 4: the company administrator's routes (company-member-routes.ts). Unknown, before anyone is authenticated, when the deployment has no company layer or no member helper. */
async function companyAdminRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const members = deps.developer.companyMembers;
  if (deps.companies === undefined || members === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  // Full access only (DEC ANSWER-4): the route table's `full` row is applied while authenticating, before any membership is read.
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  // The member helper's caller is the signed-in person only (its schema is strict and pinned): the web-app mark (DEC 236h) is not the helper's.
  // #1648: whether this caller may change the company's people (the web app's client or the Rovara CLI's token) is decided here, from the caller.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to drop the mark
  const { webApp: _webApp, ...person } = caller;
  const mayChange = changesCompanyPeople(caller);
  return routeCompanyMembers({
    documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, members,
    projectsInCompany: async (names, company) => new Set((await projectsWithPolicy(deps, names, company)).keys()),
    ...(deps.developer.githubLink === undefined ? {} : { githubLinks: { store: deps.developer.githubLink.store, log: deps.developer.githubLink.log } }),
    ...(deps.developer.linearLink === undefined ? {} : { accountLinks: { store: deps.developer.linearLink.links, log: deps.developer.linearLink.log } }),
    ...(deps.developer.endDeveloperSessions === undefined ? {} : { sessions: { end: deps.developer.endDeveloperSessions, log: (entry) => logDeveloperEvent(Object.fromEntries(Object.entries(entry).filter((field): field is [string, string | number] => typeof field[1] === "string" || typeof field[1] === "number"))) } }),
    ...(taskHandOverOf(deps, person) ?? {}),
  }, { caller: person, companyId, mayChange }, request, url);
}

/**
 * DEC 254zzz84 (5): the task People parts a removal's hand-over needs (the successor's live proof on each task, and their registration on it), built the way the
 * task routes build them. Absent when this deployment has no developer tasks: no task is handed over then.
 */
function taskHandOverOf(deps: DeveloperRouteDependencies, caller: DeveloperCaller): { taskHandOver: NonNullable<CompanyMemberRouteContext["taskHandOver"]> } | undefined {
  if (deps.tasks === undefined) return undefined;
  const route = developerTaskRouteDependencies(deps, caller);
  const { checkTaskPerson, registerTaskWebPerson: register } = route;
  if (checkTaskPerson === undefined || register === undefined) return undefined;
  return { taskHandOver: {
    deps: { documentClient: deps.documentClient, tableName: deps.tableName, now: deps.now, checkTaskPerson,
      ...(route.taskPeopleConfiguration === undefined ? {} : { taskPeopleConfiguration: route.taskPeopleConfiguration }) },
    register: (task, developerId) => register(task, developerId),
  } };
}

/** Guided onboarding PR 1: the GitHub connect routes. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function githubConnectRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.githubConnect;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeGithubConnect({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request, url);
}

/** L4-GH: the person's own GitHub link routes. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function githubLinkRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.githubLink;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeGithubLink({ documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request, url);
}

/** The context the Slack link routes read with (the sign-in table for membership, the State store through the wiring). Undefined where the feature is not wired. */
function slackPersonLinkContext(deps: DeveloperRouteDependencies): Parameters<typeof routeSlackPersonLink>[0] {
  const wiring = deps.developer.slackPersonLink;
  return wiring === undefined ? undefined : { documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, now: deps.now, wiring };
}

/** The caller's live company for a Slack link route, or undefined for a person in none (a refusal that says so, never a guess). Anything else that goes wrong is that error. */
async function companyOrNone(deps: DeveloperRouteDependencies, personId: string): Promise<string | undefined> {
  try { return await resolveCompany(deps.companies, personId); } catch (error) {
    if (error instanceof AgentXError && error.code === "FORBIDDEN") return undefined;
    throw error;
  }
}

/** Connected sign-ins' Slack finish, second step: the same Slack account becomes the person's company channel link (afterSlackSignIn). None where Slack linking is not wired or the person is in no company. */
function slackAfterSignIn(deps: DeveloperRouteDependencies, caller: DeveloperCaller): SlackAfterSignIn | undefined {
  const ctx = slackPersonLinkContext(deps);
  if (ctx === undefined) return undefined;
  return async (account) => {
    const company = await companyOrNone(deps, caller.developerId);
    return company === undefined ? "not_company_workspace" : afterSlackSignIn(ctx, company, caller.developerId, account);
  };
}

/** AUTH-SESSIONS: after a sign-in method was added or removed, the Slack message to the person it concerns (the caller's company: a person is only ever changed by themselves or an admin of their company). None where Slack linking is not wired. */
function signInChangeAnnouncer(deps: DeveloperRouteDependencies, caller: DeveloperCaller): ((alert: SignInAlertRef) => Promise<unknown>) | undefined {
  const ctx = slackPersonLinkContext(deps);
  if (ctx === undefined) return undefined;
  return async (alert) => {
    const company = await companyOrNone(deps, caller.developerId);
    if (company !== undefined) await announceSignInChange(ctx, company, alert);
  };
}

/** Slack account linking: the person's own routes and the admin's (slack-person-link-routes.ts). The pending-code routes answer their refusals as data; everything else is unknown without the wiring and the company layer. */
async function slackPersonLinkRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const pending = isPendingPath(url.pathname);
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  if (deps.companies === undefined) throw routeNotServed();
  const caller = await authenticateCaller(deps, request.headers.authorization, route, pending ? { companyless: true } : {});
  return routeSlackPersonLink(slackPersonLinkContext(deps), caller, await companyOrNone(deps, caller.developerId), request, url);
}

/**
 * Join policy and requests to join (company-join-routes.ts). Unknown, before anyone is authenticated, without the company layer or the wiring. A person with no company is let through to ask; the rows that
 * change a company's people check the caller's live owner or admin membership themselves.
 */
async function companyJoinRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.companyJoin;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route, { companyless: true });
  return routeCompanyJoin({ documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, now: deps.now, ...wiring }, caller, request, url);
}

/** AUTH-IDENTITY #21: the link offer from a company-less session (identity-link-routes.ts). Authenticated here as a company-less caller may be (the one session with no company yet); DeveloperIdentity checks the session and every rule. */
async function identityLinkRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  if (deps.companies === undefined) throw routeNotServed();
  const caller = await authenticateCaller(deps, request.headers.authorization, route, { companyless: true });
  return routeIdentityLinks(deps.developer.signInLinks, caller, request, url, identityLinkAnnouncer(deps));
}

/** AUTH-SESSIONS: after an identity link, the Slack message to the person the link was added to (the alert's person, in their company: the caller was company-less). None where Slack linking is not wired. */
function identityLinkAnnouncer(deps: DeveloperRouteDependencies): ((alert: SignInAlertRef) => Promise<unknown>) | undefined {
  const ctx = slackPersonLinkContext(deps);
  if (ctx === undefined) return undefined;
  return async (alert) => {
    const company = await companyOrNone(deps, alert.personId);
    if (company !== undefined) await announceSignInChange(ctx, company, alert);
  };
}

/** Guided onboarding PR 4: the Add to Slack routes. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function slackInstallRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.slackInstall;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeSlackInstall({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request, url);
}

/** Guided onboarding PR 5: a project's Slack channel. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function slackChannelLinkRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.slackChannels;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeSlackChannelLink({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request, url);
}

/**
 * #1649: `rovara channel add` binds a channel it already joined, as the person signed in with `rovara login`, in their company (slack-channel-link.ts). It makes no Slack
 * call, so it needs no Slack wiring. Someone in no company is refused as the other company Slack routes refuse them.
 */
async function slackProjectBindingRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.companies === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeSlackProjectBinding({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now,
    log: logDeveloperEvent, slack: deps.developer.slackChannels?.slack }, caller, companyId, request, url);
}

/** Guided onboarding PR 7: the Linear connect routes. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function linearConnectRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (isLinearAccountLinkPath(url.pathname)) return linearAccountLinkRoute(deps, request, url);
  const wiring = deps.developer.linearConnect;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeLinearConnect({
    documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, now: deps.now, wiring,
    projectInCompany: async (project, company) => (await projectsWithPolicy(deps, [project], company)).has(project),
    projectRole: async (project, personId, company) => (await projectGrant(memberActions(deps), project, personId, company))?.role,
    // A project's first tracker team: where the new-hosted-project ticket-updates default is saved (once, only if none is saved), for a company whose tasks start on the core.
    ...(deps.developer.coreIntake === undefined ? {} : { onFirstTeam: async (company: string, project: string, personId: string) => { await deps.developer.coreIntake!.seedTicketUpdates(OrgIdSchema.parse(company), project, personId); } }),
  }, caller, companyId, request, url);
}

/** CONNECTORS: the company's Connections routes (every source connector). Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function sourceConnectionsRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.sourceConnections;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeSourceConnections({
    documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, wiring,
    projectInCompany: async (project, company) => (await projectsWithPolicy(deps, [project], company)).has(project),
    projectRole: async (project, personId, company) => (await projectGrant(memberActions(deps), project, personId, company))?.role,
    ...(deps.developer.onFirstTicketSource === undefined ? {} : { onFirstSource: deps.developer.onFirstTicketSource }),
  }, caller, companyId, request, url);
}

/** R1 + L1: the member's own Linear link routes and the admin's list of links. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function linearAccountLinkRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.linearLink;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeLinearAccountLink({ documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request, url);
}

/** Guided onboarding PR 14: the company engine model route. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function companyEngineModelRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.companyEngineModel;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  // Full access only (the route table's row), checked while authenticating, before any membership is read.
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeCompanyEngineModel({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request);
}

/** "Test this model" (model system slice 6): unknown without the company layer or the wiring; full access only (the route table's row), checked while authenticating, before any membership is read. */
async function companyTestModelRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.companyTestModel;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeCompanyTestModel({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request);
}

const MACHINE_SIZE_ON_THE_PAGE = "Changing the machine size needs the Rovara web page";
const MACHINE_SIZE_ROLE_REQUIRED = "Only a company owner or admin, or this project's administrator, may choose a machine size";
export function requireMachineSizePage(caller: DeveloperCaller): void {
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", MACHINE_SIZE_ON_THE_PAGE);
}
export function requireMachineSizeRole(companyAdmin: boolean, projectAdmin: boolean): void {
  if (!companyAdmin && !projectAdmin) throw agentXError("FORBIDDEN", MACHINE_SIZE_ROLE_REQUIRED);
}

async function applyMachineSizeChoice(
  deps: DeveloperRouteDependencies,
  testEnvDeps: { store: DynamoDocumentStore; now: () => number },
  caller: DeveloperCaller,
  orgId: string,
  companyId: string | undefined,
  project: string,
  request: AdaptedHttpRequest,
): Promise<void> {
  const membership = await deps.companies?.membershipOf?.(caller.developerId);
  const companyAdmin = membership !== undefined && membership.companyId === companyId && roleMay(membership.role, "project.machine_size");
  const own = await projectGrant(memberActions(deps), project, caller.developerId, requireNamedCompany(companyId));
  requireMachineSizeRole(companyAdmin, grantMay(undefined, "project.machine_size", { name: project, role: own?.role }));
  const body = jsonBody(request);
  const rowId = body !== null && typeof body === "object" ? (body as Record<string, unknown>)["rowId"] : undefined;
  if (typeof rowId !== "string" || !CHOOSABLE_MACHINE_ROWS.some((row) => row.id === rowId)) throw agentXError("CONFIG_INVALID", "Choose one of the listed machine sizes");
  await setMachineChoice(testEnvDeps, { orgId, project, rowId });
  logDeveloperEvent({ event: "project.machine_size_chosen", companyId: orgId, by: caller.developerId, project, rowId });
}

/** What the machine-size page reads. The first five fields keep the shape the page has always read (`suggestedSize`: what Rovara would pick by itself; `currentSize`: the project's choice, if any); `pick` is what the next task gets, with its reason in words. */
function formatMachineSizeResponse(view: MachineSizeView) {
  return {
    measuredPeakMemoryMiB: view.measured.peakMemoryMiB,
    testTimeMs: view.measured.wallMs,
    suggestedSize: view.auto.rowId,
    currentSize: view.override,
    storedOnlyLine: MACHINE_SIZE_LINE,
    choices: view.choices,
    pick: { size: view.pick.rowId, reason: view.pick.reason, reasonWords: machineReasonWords(view.pick.rowId, view.pick.reason) },
    measuredRuns: view.measured.runs,
  };
}
/** Kept under its old name for the page that reads it; it says what is true now: the size is used. */
const MACHINE_SIZE_LINE = "The next task of this project starts on the size shown as the pick. A chosen size is always used.";

/** Hosted read and page-only choice of a project's machine size. A choice is the project's one size setting and is used by the next task. */
async function checkedMachineSize(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, rawProject: string): Promise<unknown> {
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (request.method === "POST") requireMachineSizePage(caller);
  const project = decodeClientProjectName(rawProject);
  const projects = await listProjects(deps, caller, companyId);
  if (!projects.projects.some((entry) => entry.name === project)) throw agentXError("NOT_FOUND", "project not found");
  const orgId = requireNamedCompany(companyId);
  const store = new DynamoDocumentStore({ client: deps.documentClient, tableName: deps.tableName });
  const testEnvDeps = { store, now: deps.now };
  if (request.method === "POST") await applyMachineSizeChoice(deps, testEnvDeps, caller, orgId, companyId, project, request);
  return formatMachineSizeResponse(await machineSizeView(testEnvDeps, orgId, project));
}

/** ENVREC: `GET .../environment` (any member who may use the project) and `PUT .../environment/{repo}` (the project's administrator, or a live company owner or admin). */
async function routeEnvironment(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, rawProject: string, rawRepo: string | undefined, tail?: "revisions" | "restore"): Promise<unknown> {
  try {
    const companyId = await resolveCompany(deps.companies, caller.developerId);
    const project = decodeClientProjectName(rawProject);
    const projects = await listProjects(deps, caller, companyId);
    if (!projects.projects.some((entry) => entry.name === project)) throw agentXError("NOT_FOUND", "project not found");
    const orgId = requireNamedCompany(companyId);
    const row = await namedCompanyLatestRevisionRow(deps.documentClient, deps.tableName, orgId, project) as { definition?: { repositories?: unknown } } | undefined;
    const repositories = environmentRepositoriesOf(row?.definition?.repositories);
    let repo: string | undefined;
    try { repo = rawRepo === undefined ? undefined : decodeURIComponent(rawRepo); } catch { throw agentXError("NOT_FOUND", "repository not found"); }
    const store = new DynamoDocumentStore({ client: deps.documentClient, tableName: deps.tableName });
    return await environmentRoute({
      method: request.method === "PUT" ? "PUT" : request.method === "POST" ? "POST" : "GET", store, audit: new DocumentAuditSink({ store: () => store }), now: deps.now, orgId, project, repositories, ...(repo === undefined ? {} : { repo }),
      ...(tail === undefined ? {} : { tail }), personId: caller.developerId, ...(request.method === "PUT" || request.method === "POST" ? { body: jsonBody(request) } : {}),
      maySave: async () => {
        const membership = await deps.companies?.membershipOf?.(caller.developerId);
        if (membership !== undefined && membership.companyId === companyId && roleMay(membership.role, "project.environment.save")) return true;
        return grantMay(undefined, "project.environment.save", { name: project, role: (await projectGrant(memberActions(deps), project, caller.developerId, orgId))?.role });
      },
    });
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", "The Environment is unavailable. Try again in a moment.");
  }
}

const pendingStartStoreOf = (deps: DeveloperRouteDependencies): Pick<DocumentStore, "put" | "get" | "delete" | "transact"> => deps.pendingStartStore ?? new DynamoDocumentStore({ client: deps.documentClient, tableName: deps.tableName });

/** How long a start made inside a create's request, for a project that has no row, waits for the core before the project is counted as not started (the request has its function's limit to keep). */
const UNRECORDED_START_WAIT_MS = 12_000;

/** Where each created project stands after `getReadyAfterCreate`: `lost` are the projects with NO row and no start (the store took neither); the create must say so. */
interface GetReadyOutcome { recorded: number; lost: string[] }

/**
 * Row 140: Get ready starts by itself when a project is created. Every create path (web single and multi-repository, bulk, and the CLI's `project add`) calls this once, after the project exists, with the names it made.
 * Batch C (C5): each project first gets ONE small row recording that its Get ready is owed (`recordPendingStarts`, which tries a failed write once more); then the first `inRequest` projects are started before the create answers
 * (a create of one project: as before) and the rest are left to the one-minute job (core-host/get-ready-starts.ts), which starts them a few at a time as the person. A start made here is the core's own `POST .../environment/session`
 * as the person (so the person's standing, the admission and the open-workspace limits apply as for a button press) with the row's request id: if this start is slow or lost, the job's start of the same row is its duplicate, never
 * a second run. A project whose row the store would not take is started in the request instead (bounded: at most one round, each waiting at most `UNRECORDED_START_WAIT_MS`); one that is neither recorded nor started is `lost`, and
 * the caller tells the person (the bulk answer says `not_started`). Best effort: nothing here throws.
 */
async function getReadyAfterCreate(deps: DeveloperRouteDependencies, caller: DeveloperCaller, projects: readonly string[], options: { companyId: string | undefined; inRequest: number }): Promise<GetReadyOutcome> {
  const orgId = namedCompany(options.companyId);
  const unique = [...new Set(projects)];
  // An install with no core has no Get ready to start: nothing is owed, so nothing is recorded and no project is "not started".
  if (deps.developer.coreTasks === undefined) return { recorded: 0, lost: [] };
  let recorded = new Map<string, string>();
  if (orgId !== undefined && unique.length > 0) {
    try { recorded = await recordPendingStarts(pendingStartStoreOf(deps), { orgId, personId: caller.developerId, projects: unique, nowMs: deps.now() }); } catch { /* every project is then unrecorded, below */ }
  }
  const unrecorded = unique.filter((project) => !recorded.has(project));
  if (unrecorded.length > 0) logDeveloperEvent({ event: "project.get_ready_pending_not_recorded", projects: unrecorded.length });
  const startNow = async (project: string, waitMs?: number): Promise<boolean> => {
    const requestId = recorded.get(project) ?? randomUUID();
    const started = await startGetReadyBestEffort({
      project, requestId, log: logDeveloperEvent, ...(waitMs === undefined ? {} : { waitMs }),
      start: (body) => forwardToCore(deps, caller, { method: "POST", path: `/v1/dev/projects/${encodeURIComponent(project)}/environment/session`, headers: {}, body: JSON.stringify(body), requestId: body.requestId }, "The Get ready session is not available on this install."),
    });
    if (started && orgId !== undefined && recorded.has(project)) await settlePendingStart(pendingStartStoreOf(deps), orgId, project);
    return started;
  };
  const lost: string[] = [];
  try {
    await mapLimit(unique.slice(0, options.inRequest).filter((project) => recorded.has(project)), GET_READY_AUTO_START_AT_ONCE, (project) => startNow(project));
    // The projects with no row get ONE round of starts here, bounded in time; any of them that did not start has neither a row nor a run.
    const round = unrecorded.slice(0, GET_READY_AUTO_START_AT_ONCE);
    const started = await mapLimit(round, GET_READY_AUTO_START_AT_ONCE, (project) => startNow(project, UNRECORDED_START_WAIT_MS));
    lost.push(...unrecorded.filter((project) => !round.includes(project) || !started[round.indexOf(project)]));
  } catch {
    logDeveloperEvent({ event: "project.get_ready_auto_start_failed", reason: "error" });
    lost.push(...unrecorded.filter((project) => !lost.includes(project)));
  }
  // The store that would not take a row may take this one (the record that the project was not started, and why): a last, best-effort attempt to leave the person something durable.
  // Tried once more, as the WAIT row was; a project for which even this fails is logged (the store took no write at all for it: its page has the plain Get ready button).
  if (orgId !== undefined) {
    for (const project of lost) {
      const input = { orgId, project, personId: caller.developerId, reason: "not_recorded" as const, nowMs: deps.now(), hadRow: false };
      if (!(await recordNotStarted(pendingStartStoreOf(deps), input)) && !(await recordNotStarted(pendingStartStoreOf(deps), input))) logDeveloperEvent({ event: "project.get_ready_not_started_unrecorded", reason: "not_recorded" });
    }
  }
  return { recorded: recorded.size, lost };
}

/** The same, for a create made as a sign-in client acting as its person: the person is read here, and a person that cannot be read starts nothing. */
/**
 * Batch WIKI-AUTO-SWITCH (owner 2026-12-13): a project just connected takes the person's choice ("Build the wiki automatically?") or, with none, the company's default, as its OWN explicit row, audited before it is written.
 * Best effort and never a reason to fail the create: a row that could not be written leaves the project OFF (nothing builds by itself until an admin asks), and the failure is logged in fixed words.
 */
async function wikiAutoAfterClientCreate(deps: DeveloperRouteDependencies, creator: Awaited<ReturnType<typeof authenticateClientToken>>, companyId: string | undefined, projects: readonly string[], choice: boolean | undefined): Promise<void> {
  const orgId = namedCompany(companyId);
  if (orgId === undefined || publicProjectCompany(orgId) || projects.length === 0) return;
  try {
    const store = new DynamoDocumentStore({ client: deps.documentClient, tableName: deps.tableName });
    const audit = new DocumentAuditSink({ store: () => store });
    for (const project of new Set(projects)) {
      const taken = await takeWikiAutoAtConnect({ store, companyId: orgId, now: deps.now }, project, choice, async (details) => {
        await audit.record({
          eventId: `${WIKI_AUTO_SWITCH_AUDIT}:${orgId}:${project}:connect:${String(deps.now())}`, companyId: orgId, at: new Date(deps.now()).toISOString(), actor: { type: "person", id: creator.developerId },
          action: WIKI_AUTO_SWITCH_AUDIT, subject: { type: "project", id: project }, details: { project, basis: "project-created", on: details.on, fromCompanyDefault: details.fromDefault },
        });
      });
      if (!taken.written) logDeveloperEvent({ event: "project.wiki_auto_not_written", reason: "error" });
    }
  } catch {
    logDeveloperEvent({ event: "project.wiki_auto_not_written", reason: "error" });
  }
}

async function getReadyAfterClientCreate(deps: DeveloperRouteDependencies, creator: Awaited<ReturnType<typeof authenticateClientToken>>, projects: readonly string[], inRequest: number, createdIn?: string): Promise<GetReadyOutcome> {
  if (projects.length === 0) return { recorded: 0, lost: [] };
  try {
    const developer = await getSignIn<Pick<DeveloperRecord, "displayName" | "provider" | "subject" | "slackUserId" | "email" | "revoked">>(deps, `DEVELOPER#${creator.developerId}`);
    // A person that cannot be read, or whose sign-in was revoked, starts nothing: every project is then told as not started.
    if (developer === undefined || developer.revoked) return { recorded: 0, lost: [...new Set(projects)] };
    return await getReadyAfterCreate(deps, buildClientDeveloperCaller(creator, developer), projects, { companyId: createdIn ?? creator.companyId, inRequest });
  } catch {
    logDeveloperEvent({ event: "project.get_ready_auto_start_failed", reason: "error" });
    return { recorded: 0, lost: [...new Set(projects)] };
  }
}

/** Row 141: `GET .../profile` (any member who may use the project; another company's project, an unknown one and an unreadable name are one 404 "project not found"). */
async function routeProjectProfile(deps: DeveloperRouteDependencies, caller: DeveloperCaller, rawProject: string): Promise<unknown> {
  try {
    const companyId = await resolveCompany(deps.companies, caller.developerId);
    const project = decodeClientProjectName(rawProject);
    const projects = await listProjects(deps, caller, companyId);
    if (!projects.projects.some((entry) => entry.name === project)) throw agentXError("NOT_FOUND", "project not found");
    const store = new DynamoDocumentStore({ client: deps.documentClient, tableName: deps.tableName });
    return await profileRoute({ store, orgId: requireNamedCompany(companyId), project });
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", "The project's profile is unavailable. Try again in a moment.");
  }
}

/** The row `project.addresses.change` (its own row: NOT the website-approval row browser testing uses): a live owner or admin of THIS company, or this project's administrator, read now. */
export async function mayChangeAddresses(deps: DeveloperRouteDependencies, caller: DeveloperCaller, companyId: string | undefined, orgId: string, project: string): Promise<boolean> {
  const membership = await deps.companies?.membershipOf?.(caller.developerId);
  if (membership !== undefined && membership.companyId === companyId && roleMay(membership.role, "project.addresses.change")) return true;
  return grantMay(undefined, "project.addresses.change", { name: project, role: (await projectGrant(memberActions(deps), project, caller.developerId, orgId))?.role });
}

/** NETWORK-B: `GET .../addresses` (any member who may use the project), `POST .../addresses` and `POST .../addresses/remove` (a live company owner or admin, or the project's administrator). */
async function routeAddresses(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, rawProject: string, action: "read" | "add" | "remove"): Promise<unknown> {
  try {
    const companyId = await resolveCompany(deps.companies, caller.developerId);
    const project = decodeClientProjectName(rawProject);
    const projects = await listProjects(deps, caller, companyId);
    if (!projects.projects.some((entry) => entry.name === project)) throw agentXError("NOT_FOUND", "project not found");
    const orgId = requireNamedCompany(companyId);
    const row = await namedCompanyLatestRevisionRow(deps.documentClient, deps.tableName, orgId, project) as { definition?: { network?: { allowedDomains?: unknown } } } | undefined;
    const raw = row?.definition?.network?.allowedDomains;
    const fileDomains = Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : [];
    const store = new DynamoDocumentStore({ client: deps.documentClient, tableName: deps.tableName });
    return await addressesRoute({
      action, store, audit: new DocumentAuditSink({ store: () => store }), now: deps.now, orgId, project, fileDomains, personId: caller.developerId,
      mayChange: () => mayChangeAddresses(deps, caller, companyId, orgId, project),
      ...(action === "read" ? {} : { body: jsonBody(request) }),
    });
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", "The project's allowed addresses are unavailable. Try again in a moment.");
  }
}

/** No SDK or parser causes leave the hosted route. */
async function routeMachineSize(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, rawProject: string): Promise<unknown> {
  try { return await checkedMachineSize(deps, caller, request, rawProject); }
  catch (error) {
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", "Machine size settings are unavailable. Try again in a moment.");
  }
}

/** L4-EGR: the company's view of Rovara's outbound addresses. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function companyEgressRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.companyEgress;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  // Full access only (the route table's row), checked while authenticating, before any membership is read.
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeCompanyEgress({ documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, wiring }, caller, companyId, request);
}

/**
 * L4-AK1H: `POST /v1/dev/projects/{project}/lessons` and `POST .../knowledge/areas` on a hosted install. A script token (`Bearer rvst_...`) is checked by the knowledge API itself (it reaches only these two reads, and only with the
 * `lessons` permission naming the project); anything else is a person's sign-in, verified like every other developer route (the row's scope applies). The company is never read from the request.
 */
async function knowledgeRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL, route: DevRoute): Promise<unknown> {
  const wire = { method: request.method, path: url.pathname, authorization: request.headers.authorization, ...(request.body === undefined ? {} : { body: request.body }) };
  if (isScriptTokenHeader(request.headers.authorization)) {
    if (deps.knowledge === undefined) throw agentXError("AUTH_REQUIRED", "Script tokens are turned off here.");
    return deps.knowledge.answer(wire, { kind: "token" });
  }
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  if (deps.knowledge === undefined) return knowledgeSwitchedOff(wire, deps.now());
  return deps.knowledge.answer(wire, { kind: "person", personId: caller.developerId });
}

function makeSessionAuthenticator(deps: DeveloperRouteDependencies): (sessionId: string) => Promise<DeveloperCaller | undefined> {
  return async (sessionId) => {
    try { return await authenticateDeveloperSessionId(deps, sessionId); }
    catch { return undefined; }
  };
}

/** A 302 to the app's own page (the old browser pages, for one release). Never cached, no referrer. */
function appRedirect(location: string): WebResponse {
  const redirect = safeResponse(302, "");
  return { ...redirect, headers: { ...redirect.headers, location, "referrer-policy": "no-referrer" } };
}

function routeReviewLinkPage(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  // With the web app's origin known, the old page is a redirect to the person's Account page there (a notice sent before the move still works for its ten minutes).
  const appOrigin = deps.developer.webAppOrigin;
  const code = CHANNEL_LINK_PAGE.exec(url.pathname)?.[1];
  if (appOrigin !== undefined && code !== undefined) return Promise.resolve(appRedirect(`${appOrigin}${SLACK_LINK_APP_PATH}/${code}`));
  const links = deps.channelLinks;
  if (links === undefined && deps.channelLinkCodes === undefined) throw agentXError("NOT_FOUND", "channel adapters are not enabled in this deployment");
  return createChannelLinkWeb({
    origin: deps.developer.issuer,
    authenticateSession: makeSessionAuthenticator(deps),
    preview: (code, personId) => deps.channelLinkCodes === undefined ? previewLinkCode(links!, code) : deps.channelLinkCodes.preview(personId, code),
    redeem: (developerId, code) => oldPageRedeem(deps, links, developerId, code),
  })(request, url);
}

/**
 * The old link page's confirmation. A company's Slack code goes through Slack account linking's own confirmation (its audit row and safety message, owner decision 4), as the app's page does; a code that is no live Slack
 * code of the person's company is then the install's adapter codes' as before.
 */
async function oldPageRedeem(deps: DeveloperRouteDependencies, links: DeveloperRouteDependencies["channelLinks"], developerId: string, code: string): Promise<{ actor: { channel: string } }> {
  if (deps.channelLinkCodes === undefined) return redeemLinkCode(links!, developerId, code);
  const ctx = slackPersonLinkContext(deps);
  const linked = ctx === undefined ? undefined : await confirmForOldPage(ctx, await companyOrNone(deps, developerId), developerId, code);
  return linked ?? deps.channelLinkCodes.redeem(developerId, code);
}

/** The reads and the confirmation of a People change as the signed-in caller (what the page and the app's routes both make). */
function peopleConfirmActions(deps: DeveloperRouteDependencies): PeopleConfirmActions {
  const routeDeps = (caller: DeveloperCaller) => developerTaskRouteDependencies(deps, caller);
  return {
    getRequest: (caller, taskId, requestId) => getTaskPeopleProposal(routeDeps(caller), caller, taskId, requestId),
    getMetadata: (caller, taskId, requestId) => getTaskPeopleProposalMetadata(routeDeps(caller), caller, taskId, requestId),
    getPersonName: (_caller, taskId, personId) => taskPersonStoredName(deps, taskId, personId),
    confirm: (caller, taskId, requestId) => confirmTaskPeopleProposal(routeDeps(caller), caller, taskId, requestId),
  };
}

/** The People confirmation in the web app (people-confirm-app-routes.ts): the signed-in person's own pending request. Unknown before anyone is authenticated, where no tasks are wired. */
async function peopleConfirmAppRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.tasks === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyName = async (): Promise<string | undefined> => {
    const company = await companyOrNone(deps, caller.developerId);
    return company === undefined ? undefined : (await companyRecordName({ documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName }, company)) ?? undefined;
  };
  return routePeopleConfirmApp(peopleConfirmActions(deps), caller, request, url, companyName);
}

function routeReviewRequest(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  // Spec 062 FR-031: the page a link_required event links to. Signed in like the task page, but needs no tasks.
  if (url.pathname.startsWith("/review/link/")) return routeReviewLinkPage(deps, request, url);
  // D1 (owner DEC 254zzz511): Code's own HTML task page and the old PR-feedback review page are deleted (they served only the old workflow engine's tasks: a core task was always "no task" there).
  // The one page that stays is the People confirmation (people-confirm-web.ts): an AI tool or script proposes a role or ownership change and hands a person this link, and confirming it is a
  // human-in-the-loop security step. Every other /review/ path (besides the channel link page) is a path nobody serves.
  if (deps.tasks === undefined || !(PEOPLE_CONFIRM_PAGE.test(url.pathname) || PEOPLE_CONFIRM_API.test(url.pathname))) throw routeNotServed();
  // The page moved to the app (people-confirm-app-routes.ts): with the web app's origin known, its address answers a 302 there. The JSON API under it stays for the page this release still serves elsewhere.
  const moved = PEOPLE_CONFIRM_PAGE.exec(url.pathname);
  if (moved !== null && deps.developer.webAppOrigin !== undefined) return Promise.resolve(appRedirect(`${deps.developer.webAppOrigin}/app/people/confirm/${peopleConfirmToken(moved[1]!, moved[2]!)}`));
  return createPeopleConfirmWeb({ origin: deps.developer.issuer, authenticateSession: makeSessionAuthenticator(deps), ...peopleConfirmActions(deps) })(request, url);
}

/** The company's own settings and details: its engine and learning models, #1613's details and rename, and Rovara's outbound addresses. */
function routeCompanyOwnPath(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  if (isCompanyEngineModelPath(url.pathname)) return companyEngineModelRoute(deps, request, url);
  if (isCompanyTestModelPath(url.pathname)) return companyTestModelRoute(deps, request, url); if (url.pathname === VISION_CAL_WEB_PATH) return visionCalWebRoute(deps, request, url);
  if (isCompanyLearningModelPath(url.pathname)) return companyLearningModelRoute(deps, request, url);
  if (isCompanyDetailsPath(url.pathname)) return companyDetailsRoute(deps, request, url);
  if (isCompanyEgressPath(url.pathname)) return companyEgressRoute(deps, request, url);
  return undefined;
}

/** The routes about a person's own standing in a company: their Slack links, joining a company, and (AUTH-IDENTITY #21) the identity link offer (the next to each other so the router keeps one branch for all). */
function routePersonLinkPath(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  if (isSlackPersonLinkPath(url.pathname)) return slackPersonLinkRoute(deps, request, url);
  if (isIdentityLinkPath(url.pathname)) return identityLinkRoute(deps, request, url);
  return isCompanyJoinPath(url.pathname) ? companyJoinRoute(deps, request, url) : undefined;
}

/** The company's tracker and source connections: Linear's own connect routes, and the Connections routes of every other source connector. */
function routeTrackerConnectPath(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  if (isLinearConnectPath(url.pathname)) return linearConnectRoute(deps, request, url);
  return isSourceConnectionsPath(url.pathname) ? sourceConnectionsRoute(deps, request, url) : undefined;
}

function routePreAuthDeveloperPath(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  if (isServerReadRequest(request.method, url.pathname)) return routeServerRead(deps, request, url);
  if (isCompanyMemberPath(url.pathname)) return companyAdminRoute(deps, request, url);
  if (isGithubConnectPath(url.pathname)) return githubConnectRoute(deps, request, url);
  if (isGithubLinkPath(url.pathname)) return githubLinkRoute(deps, request, url);
  const person = routePersonLinkPath(deps, request, url);
  if (person !== undefined) return person;
  if (isPeopleConfirmAppPath(url.pathname)) return peopleConfirmAppRoute(deps, request, url);
  if (isSlackProjectBindingPath(url.pathname)) return slackProjectBindingRoute(deps, request, url);
  if (isSlackChannelLinkPath(url.pathname)) return slackChannelLinkRoute(deps, request, url);
  if (isSlackInstallPath(url.pathname)) return slackInstallRoute(deps, request, url);
  const tracker = routeTrackerConnectPath(deps, request, url);
  if (tracker !== undefined) return tracker;
  const companyOwn = routeCompanyOwnPath(deps, request, url);
  if (companyOwn !== undefined) return companyOwn;
  if (url.pathname === "/v1/dev/company/preapprovals" || url.pathname.startsWith("/v1/dev/company/preapprovals/")) return companyPreapprovalRoute(deps, request, url);
  if (url.pathname === "/v1/dev/company") return companySelfCreateRoute(deps, request, url);
  if (url.pathname.startsWith("/review/")) return routeReviewRequest(deps, request, url);
  return undefined;
}

/** The core host's answer to a developer route it alone serves, returned as the value the router answers with (the path keeps its query). No core wired, or no answer: the fixed `words`, never "route not found". Any 2xx (a started run is 202) is a success. */
async function forwardToCore(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, words: string): Promise<unknown> {
  const core = deps.developer.coreTasks;
  if (core === undefined) throw agentXError("NOT_FOUND", words);
  const answer = await core.route({ method: request.method, path: request.path, headers: {}, ...(request.body === undefined ? {} : { body: request.body }), requestId: request.requestId }, caller);
  if (answer === undefined) throw agentXError("NOT_FOUND", words);
  return coreAnswerValue(answer);
}

const routeStartEstimates = (deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest): Promise<unknown> => forwardToCore(deps, caller, request, "Start estimates are not available on this install.");

/**
 * SCAN and SESSION-1 (and SAVE's `GET|POST .../environment/builds`): `GET .../environment/scan`, `POST|GET .../environment/session`, `POST .../environment/session/stop`, `POST .../environment/session/skip` and `GET .../environment/session/journal` are the core host's alone (core-host/environment-scan-routes.ts,
 * environment-session-routes.ts). A repository literally named "scan" or "session" is still `PUT .../environment/{repo}` (a different method, handled by routeEnvironmentPath).
 */
function routeEnvironmentCorePath(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  const match = /^\/v1\/dev\/projects\/[^/]+\/environment\/(scan|builds|session(?:\/stop|\/skip|\/journal)?)$/u.exec(url.pathname);
  if (match === null) return undefined;
  const tail = match[1]!;
  const get = request.method === "GET";
  const post = request.method === "POST";
  if (!(tail === "scan" || tail === "session/journal" ? get : tail === "session/stop" || tail === "session/skip" ? post : get || post)) return undefined;
  return forwardToCore(deps, caller, request, tail === "scan" ? "The environment scan is not available on this install." : tail === "builds" ? "Saved machines are not available on this install." : "The Get ready session is not available on this install.");
}

/** SECRETS: `GET .../projects/{project}/secrets` and `PUT|DELETE .../secrets/{name}` are the core host's alone (core-host/project-secrets-routes.ts); the core checks the live standing and answers no value. */
function routeProjectSecretsPath(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  const match = /^\/v1\/dev\/projects\/[^/]+\/secrets(?:\/([^/]+))?$/u.exec(url.pathname);
  if (match === null || (match[1] === undefined ? request.method !== "GET" : request.method !== "PUT" && request.method !== "DELETE")) return undefined;
  return forwardToCore(deps, caller, request, "Project secrets are not available on this install.");
}

/** The paths the core host alone serves that are not the environment's: a project's secrets and the company record's Preview and Save. */
const routeCoreOwnedPaths = (deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined =>
  routeProjectSecretsPath(deps, caller, request, url) ?? routeModelPolicyPath(deps, caller, request, url);

/** MODEL POLICY (slice 3): `GET /v1/dev/company/model-policy` (the record now), `GET .../model-policy/preview` and `PUT /v1/dev/company/model-policy` are the core host's alone (core-host/agent-model-routes.ts): the core reads the live role, plans Preview and Save the same way, and audits the Save. */
function routeModelPolicyPath(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  const preview = url.pathname === "/v1/dev/company/model-policy/preview" && request.method === "GET";
  const record = url.pathname === "/v1/dev/company/model-policy" && (request.method === "GET" || request.method === "PUT");
  if (!preview && !record) return undefined;
  return forwardToCore(deps, caller, request, "The company's model rules are not available on this install.");
}

async function routeDeveloperProjectsList(deps: DeveloperRouteDependencies, caller: DeveloperCaller): Promise<unknown> {
  const scope = deps.companies === undefined ? undefined : boundedCompanyReads(deps.documentClient);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  const result = await listProjects(scope === undefined ? deps : { ...deps, documentClient: scope.client }, caller, companyId);
  scope?.check();
  return result;
}

function optionalRequestBody(request: AdaptedHttpRequest) {
  return request.body === undefined ? {} : { body: request.body };
}

function answerLessonsApi(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.lessons === undefined) throw agentXError("LESSONS_SWITCHED_OFF", LESSONS_OFF);
  return deps.lessons.answer({ method: request.method, path: url.pathname, query: url.searchParams, ...optionalRequestBody(request) }, { personId: caller.developerId });
}

function answerKnowledgeSwitch(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  // Where the core does not serve (no switch API), the routes are there but not served: a fixed answer that is not "route not found" (named-scopes: a route row is never an unknown route).
  if (deps.knowledgeSwitch === undefined) throw agentXError("NOT_FOUND", "These settings are not available on this install.");
  return deps.knowledgeSwitch.answer({ method: request.method, path: url.pathname, ...optionalRequestBody(request) }, { personId: caller.developerId, webApp: caller.webApp === true });
}

function answerLessonsSlackSwitch(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.lessonsSlackSwitch === undefined) throw agentXError("LESSONS_SWITCHED_OFF", LESSONS_OFF);
  return deps.lessonsSlackSwitch.answer({ method: request.method, path: url.pathname, ...optionalRequestBody(request) }, { personId: caller.developerId });
}

function answerLessonRepeats(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.lessonRepeats === undefined) throw agentXError("LESSONS_SWITCHED_OFF", LESSONS_OFF);
  return deps.lessonRepeats.answer({ method: request.method, path: url.pathname, query: url.searchParams }, { personId: caller.developerId });
}

function routeDeveloperLessonsRequest(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  // Lane LM8: the lessons API answers as the signed-in person; the company comes from their membership, inside it.
  if (LESSONS_API_ROUTES.test(url.pathname) || LESSONS_GRADUATION_ROUTES.test(url.pathname)) return answerLessonsApi(deps, caller, request, url);
  if (url.pathname === "/v1/dev/company/lessons/local-tools" || /^\/v1\/dev\/projects\/[^/]+\/lessons\/local-tools$/u.test(url.pathname)) return answerKnowledgeSwitch(deps, caller, request, url); // L4-JA7 (core-host/knowledge-switch-api.ts parses the same paths; a test holds the two equal)
  if (url.pathname === "/v1/dev/me/lessons-slack") return answerLessonsSlackSwitch(deps, caller, request, url); // L4-SRC-SL (core-host/lessons-slack-switch-api.ts parses the same path; a test holds the two equal)
  if (LESSONS_REPEATS_ROUTES.test(url.pathname)) return answerLessonRepeats(deps, caller, request, url);
  return undefined;
}

function isCheckedTaskRead(request: AdaptedHttpRequest, url: URL): boolean {
  return request.method === "GET" && (url.pathname === "/v1/dev/tasks" || /^\/v1\/dev\/tasks\/[^/]+(?:\/(messages|diff|comments|events|readers))?$/.test(url.pathname));
}

function wrapTaskDepsForCompanyReads(taskDeps: DeveloperTaskRouteDependencies, scope: ReturnType<typeof boundedCompanyReads> | undefined): DeveloperTaskRouteDependencies {
  if (scope === undefined) return taskDeps;
  return {
    ...taskDeps,
    actions: companyReadActions(taskDeps.actions, scope),
    ...(taskDeps.workflowE2EPresentation === undefined ? {} : { workflowE2EPresentation: (input: Parameters<NonNullable<DeveloperTaskRouteDependencies["workflowE2EPresentation"]>>[0]) => scope.read(() => taskDeps.workflowE2EPresentation!(input)) }),
  };
}

/**
 * Whether a checked task read shows a task's cost: the task is of the caller's company, and the caller is a company owner or admin or the task's requester. A deployment that reads no membership (`role` undefined) has
 * always let the requester alone decide: the role defaults to a member's, as `grantMay` does, never to an admin's.
 */
export function checkedTaskMoneyVisible(role: unknown, companyId: string | undefined, developerId: string): (task: DeveloperTaskRecord) => Promise<boolean> {
  return async (task) => recordInCompany(task, companyId) && taskMay(role ?? "member", "task.money.view", taskOwnerView(task)?.developerId === developerId ? "requester" : undefined);
}

async function routeDeveloperTasksRequest(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.tasks === undefined) throw agentXError("NOT_FOUND", "developer tasks are not set up in this deployment");
  const checked = isCheckedTaskRead(request, url);
  const scope = checked && deps.companies !== undefined ? boundedCompanyReads(deps.documentClient) : undefined;
  const commenting = isTaskCommentPost(request, url);
  // Reuse this route's live membership for money visibility; never read it again per task.
  let membership: Awaited<ReturnType<NonNullable<CompanyMembershipReader["membershipOf"]>>>;
  const companies = deps.companies;
  const checkedCompanies = companies?.membershipOf === undefined ? companies : {
    companyOf: async (personId: string) => {
      membership = await companies.membershipOf!(personId);
      return membership?.companyId;
    },
  };
  const companyId = checked || commenting ? await resolveCompany(checkedCompanies, caller.developerId) : undefined;
  const taskDeps = developerTaskRouteDependencies(scope === undefined ? deps : { ...deps, documentClient: scope.client }, caller);
  if (checked && companies !== undefined) {
    taskDeps.taskMoneyVisible = checkedTaskMoneyVisible(membership?.role, companyId, caller.developerId);
  }
  const checkedDeps = wrapTaskDepsForCompanyReads(taskDeps, scope);
  const result = await routeDeveloperTaskRequest({
    ...checkedDeps, ...(companyId === undefined ? {} : { companyId }),
  }, caller, request, url);
  // Only a completed list page with an explicit continuation may consume an item-bound signal.
  scope?.check(url.pathname === "/v1/dev/tasks" && result !== null && typeof result === "object" && "nextCursor" in result);
  return result;
}

/** ENVREC: GET `/v1/dev/projects/{project}/environment` and PUT `.../environment/{repo}`; SAVE: GET `.../{repo}/revisions` and POST `.../{repo}/restore`; row 141: GET `/v1/dev/projects/{project}/profile`. Any other method or shape is not this route's. */
function routeEnvironmentPath(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  // Row 141: the project's profile, the end of a Get ready run's own record, is read beside the Environment.
  const profile = request.method === "GET" ? /^\/v1\/dev\/projects\/([^/]+)\/profile$/u.exec(url.pathname) : null;
  if (profile !== null) return routeProjectProfile(deps, caller, profile[1]!);
  const match = /^\/v1\/dev\/projects\/([^/]+)\/environment(?:\/([^/]+)(?:\/(revisions|restore))?)?$/u.exec(url.pathname);
  if (match === null) return undefined;
  const tail = match[3] as "revisions" | "restore" | undefined;
  // `GET` is the project's view (no repository) or a repository's history; `PUT` saves one repository; `POST .../restore` puts an earlier revision back.
  const served = tail === "revisions" ? request.method === "GET" : tail === "restore" ? request.method === "POST" : request.method === "GET" ? match[2] === undefined : request.method === "PUT" && match[2] !== undefined;
  if (!served) return undefined;
  return routeEnvironment(deps, caller, request, match[1]!, match[2], tail);
}

function routeDeveloperProjectAndWorkspaceRequest(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  // The preview is read-only; the core resolves live company membership and project access.
  if (/^\/v1\/dev\/projects\/([^/]+)\/start-estimates$/u.test(url.pathname)) return routeStartEstimates(deps, caller, request);
  const machineSize = /^\/v1\/dev\/projects\/([^/]+)\/machine-size$/u.exec(url.pathname);
  if (machineSize !== null && (request.method === "GET" || request.method === "POST")) return routeMachineSize(deps, caller, request, machineSize[1]!);
  const projectSecrets = routeCoreOwnedPaths(deps, caller, request, url);
  if (projectSecrets !== undefined) return projectSecrets;
  const environmentCore = routeEnvironmentCorePath(deps, caller, request, url);
  if (environmentCore !== undefined) return environmentCore;
  const environment = routeEnvironmentPath(deps, caller, request, url);
  if (environment !== undefined) return environment;
  const settings = /^\/v1\/dev\/projects\/([^/]+)\/settings$/.exec(url.pathname);
  if (settings !== null) return projectSettingsRoute(deps, caller, request, settings[1]!);
  if (url.pathname === "/v1/dev/company/settings-compliance") return projectSettingsComplianceRoute(deps, caller, url);
  if (request.method === "GET" && url.pathname === "/v1/dev/projects") return routeDeveloperProjectsList(deps, caller);
  if (request.method === "POST" && url.pathname === "/v1/dev/projects") return routePersonProjectRegistration(deps, caller, request);
  if (request.method === "GET" && url.pathname === "/v1/dev/workspaces") return listWorkspaces(deps, caller);
  return undefined;
}

/** #1649: who may add a project with `rovara project add`, in which company. Fixed words: nothing the request carried is echoed. */
export const PERSON_PROJECT_ADD_REFUSED = "only an owner or admin of your company can add a project";

/**
 * #1649: `rovara project add` registers its project as the signed-in person, never as the install admin: in the company they are a live owner or admin of (membership,
 * read now), so the project, its grant and its Slack bindings all live in that company. Anyone else is refused before anything is read about the project.
 */
async function routePersonProjectRegistration(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest): Promise<unknown> {
  if (deps.registerPersonProject === undefined) throw agentXError("NOT_FOUND", "adding projects is not set up in this deployment");
  const companyId = await deps.companyProjectCreator?.(caller.developerId);
  if (companyId === undefined || !await companyMayCreateProjects(deps, { developerId: caller.developerId, companyId })) throw agentXError("FORBIDDEN", PERSON_PROJECT_ADD_REFUSED);
  const registered = await deps.registerPersonProject(caller.developerId, companyId, jsonBody(request));
  // Only a project's first revision is a create (a later revision of an existing project, or a repeat of one already registered, starts nothing).
  const made = registered as { duplicate?: unknown; project?: { definition?: { name?: unknown; revision?: unknown } } } | null;
  const definition = made?.project?.definition;
  if (made?.duplicate !== true && definition?.revision === 1 && typeof definition.name === "string") await getReadyAfterCreate(deps, caller, [definition.name], { companyId, inRequest: 1 });
  return registered;
}

/** NETWORK-B: the project's allowed-address rows (`GET`/`POST .../addresses`, `POST .../addresses/remove`); undefined for any other path. */
function routeAddressesRequest(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  const found = /^\/v1\/dev\/projects\/([^/]+)\/addresses(\/remove)?$/u.exec(url.pathname);
  if (found === null) return undefined;
  const byMethod: Record<string, "read" | "add" | "remove" | undefined> = { GET: found[2] === undefined ? "read" : undefined, POST: found[2] === undefined ? "add" : "remove" };
  const action = Object.hasOwn(byMethod, request.method) ? byMethod[request.method] : undefined;
  return action === undefined ? undefined : routeAddresses(deps, caller, request, found[1]!, action);
}

function routeAuthenticatedDeveloperRequest(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const projectResponse = routeDeveloperProjectAndWorkspaceRequest(deps, caller, request, url);
  if (projectResponse !== undefined) return projectResponse;
  const addressesResponse = routeAddressesRequest(deps, caller, request, url);
  if (addressesResponse !== undefined) return addressesResponse;
  if (request.method === "PUT" && url.pathname === "/v1/dev/me/name") return setMyName(deps, caller, request);
  if (/^\/v1\/dev\/(?:me\/sign-ins(?:\/link|\/link\/finish|\/[^/]+)?|company\/members\/[^/]+\/sign-ins(?:\/[^/]+)?)$/.test(url.pathname)) return routeSignInLinks(deps.developer.signInLinks, caller, request, url, slackAfterSignIn(deps, caller), signInChangeAnnouncer(deps, caller)); // DEC 254w: connected sign-ins (sign-in-link-routes.ts).
  if (PERSON_SECURITY_PATH.test(url.pathname)) return routePersonSecurity(deps.developer.personSecurity, caller, request, url); // AUTH-SESSIONS: sessions and sign-in alerts (person-security-routes.ts).
  const lessonsResponse = routeDeveloperLessonsRequest(deps, caller, request, url);
  if (lessonsResponse !== undefined) return lessonsResponse;
  if (url.pathname === "/v1/dev/tasks" || url.pathname.startsWith("/v1/dev/tasks/")) return routeDeveloperTasksRequest(deps, caller, request, url);
  if (url.pathname === CHATGPT_CONNECTION_PATH || url.pathname === `${CHATGPT_CONNECTION_PATH}/finish`) return routeChatGptConnection(deps, caller, request, url);
  if (url.pathname === "/v1/dev/channel-links" || url.pathname.startsWith("/v1/dev/channel-links/")) return routeOwnChannelLinks(deps, caller, request, url);
  throw routeNotServed();
}

export async function routeDeveloperRequest(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const preAuth = routePreAuthDeveloperPath(deps, request, url);
  if (preAuth !== undefined) return preAuth;
  // Plan v3.2 lane ID: a method and path with no row in the route table is refused before anyone is authenticated.
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed();
  // Spec 063 FR-004: a registered service's own route, authenticated as such, never as a Rovara caller.
  if (request.method === "POST" && url.pathname === "/v1/dev/access") return checkSignInAccess(deps, request);
  // Spec 065: a registered service acting as its signed-in person, within its scopes.
  if (url.pathname.startsWith("/v1/dev/client/")) return routeClientRequest(deps, request, url);
  // L4-AK1H: team knowledge for a tool outside Rovara: a signed-in person, or a script token with the Team knowledge permission. It is answered before the person sign-in below because a script token is not a JWT.
  if (request.method === "POST" && KNOWLEDGE_API_ROUTES.test(url.pathname)) return knowledgeRoute(deps, request, url, route);
  // Never request.jwtClaims: no API Gateway authorizer runs on /v1/dev/* (D17).
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  return routeAuthenticatedDeveloperRequest(deps, caller, request, url);
}

/**
 * Lane L12: the core engine's own /v1/app/* routes. Like /v1/dev/*, no API Gateway authorizer runs on them: a method and path with no row in the route table (APP_ROUTES), or any
 * /v1/app/* path where no core is wired (no `coreApp`), is refused before anyone is authenticated; otherwise the broker verifies the developer token, checks the row's scope and
 * hands the signed-in caller (with its verified sign-in method) to the core, which takes the company from live membership. The core's answer is returned as it is (its status and body), never cached.
 */
export async function routeAppRequest(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<BrokerResponse> {
  const core = deps.developer.coreApp;
  if (core === undefined) throw routeNotServed();
  // The core matches the raw path; a path the URL parser would read differently (a backslash, say) is refused rather than matched two ways.
  if ((request.path.split("?")[0] ?? "") !== url.pathname) throw routeNotServed();
  const route = appRouteOf(request.method, url.pathname);
  if (route === undefined) {
    // #1175: a path the core may serve but the route table does not list is refused here, before auth; say so once, bounded (method and the first
    // three path segments only: never a project, task or person id).
    logDeveloperEvent({ event: "developer.app_route_unlisted", method: request.method.slice(0, 10), path: url.pathname.split("/").slice(0, 4).join("/").slice(0, 80) });
    throw routeNotServed();
  }
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  // CONNECTORS: the Connections card's routes are the broker's own (the source connectors' wiring is the broker's, not the core's).
  if (isSourceConnectionsAppPath(url.pathname) && deps.developer.sourceConnections !== undefined && deps.companies !== undefined) {
    const companyId = await resolveCompany(deps.companies, caller.developerId);
    if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
    const value = await routeSourceConnectionsApp({
      documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, wiring: deps.developer.sourceConnections,
      projectInCompany: async (project, company) => (await projectsWithPolicy(deps, [project], company)).has(project),
      projectRole: async (project, personId, company) => (await projectGrant(memberActions(deps), project, personId, company))?.role,
    }, caller, companyId, request, url);
    return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) };
  }
  // The core gets the request without its credentials: the caller is already the verified one.
  const { authorization: _credential, ...headers } = request.headers;
  void _credential;
  const answer = await core.route({ method: request.method, path: request.path, headers, ...(request.body === undefined ? {} : { body: request.body }), requestId: request.requestId }, caller);
  if (answer === undefined) throw routeNotServed();
  // Never cached: a made script token is in its body.
  return { ...answer, headers: { ...answer.headers, "cache-control": "no-store" } };
}

function linkingRouteKind(method: string, pathname: string): "projects" | "workspaces" | "links" | "name" | undefined {
  if (method === "GET" && pathname === "/v1/dev/projects") return "projects";
  if (method === "GET" && pathname === "/v1/dev/workspaces") return "workspaces";
  if (pathname === "/v1/dev/channel-links" || pathname.startsWith("/v1/dev/channel-links/")) return "links";
  if (method === "PUT" && pathname === "/v1/dev/me/name") return "name";
  return undefined;
}

/**
 * Spec 064: the legacy deployment's developer API: the link page, a registered service's access check, a person's own
 * links, and (spec 066) their projects and workspaces. Tasks and ChatGPT sign-in are not there: the legacy deployment
 * runs no task workflow.
 */
export async function routeLinkingRequest(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (url.pathname.startsWith("/review/link/")) return routeDeveloperRequest(deps, request, url);
  // Plan v3.2 lane ID: as routeDeveloperRequest, only a route in the table.
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed();
  if (request.method === "POST" && url.pathname === "/v1/dev/access") return checkSignInAccess(deps, request);
  if (url.pathname.startsWith("/v1/dev/client/")) return routeClientRequest(deps, request, url);
  const kind = linkingRouteKind(request.method, url.pathname);
  if (kind === undefined) throw routeNotServed();
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  if (kind === "projects") return routeDeveloperProjectsList(deps, caller);
  if (kind === "name") return setMyName(deps, caller, request);
  if (kind === "workspaces") return listWorkspaces(deps, caller);
  return routeOwnChannelLinks(deps, caller, request, url);
}

/** Spec 062 FR-031: a developer lists and removes their own channel links, and only theirs. */
async function routeOwnChannelLinks(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const links = deps.channelLinks;
  if (links === undefined) throw agentXError("NOT_FOUND", "channel adapters are not enabled in this deployment");
  if (url.pathname === "/v1/dev/channel-links" && request.method === "GET") return { links: await listDeveloperLinks(links, caller.developerId) };
  const one = /^\/v1\/dev\/channel-links\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (one !== null && request.method === "DELETE") {
    const actor = ActorRefSchema.safeParse({ channel: decodeURIComponent(one[1]!), tenant: decodeURIComponent(one[2]!), userId: decodeURIComponent(one[3]!) });
    if (!actor.success || actor.data.channel === "slack") throw agentXError("NOT_FOUND", "link not found");
    return removeLink(links, actor.data, caller.developerId);
  }
  throw routeNotServed();
}

/** Sign in with ChatGPT (#338): the caller's own connection, and only theirs. No route answers a token. */
export const CHATGPT_CONNECTION_PATH = "/v1/dev/chatgpt/connection";

async function routeChatGptConnection(deps: DeveloperRouteDependencies, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.chatgpt === undefined) throw agentXError("NOT_FOUND", "Sign in with ChatGPT is not set up in this deployment");
  const finish = url.pathname.endsWith("/finish");
  if (finish && request.method === "POST") return deps.chatgpt.finish(caller.developerId, jsonBody(request));
  if (!finish && request.method === "GET") return deps.chatgpt.view(caller.developerId);
  if (!finish && request.method === "POST") return deps.chatgpt.start(caller.developerId);
  if (!finish && request.method === "DELETE") return deps.chatgpt.disconnect(caller.developerId);
  throw routeNotServed();
}

function jsonBody(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try {
    return JSON.parse(request.body) as unknown;
  } catch {
    throw agentXError("CONFIG_INVALID", "the request body is not JSON");
  }
}

/** DEC 254zzz63: the company learning model route. Unknown, before anyone is authenticated, without the company layer or the wiring. */
async function companyLearningModelRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.companyLearningModel;
  if (deps.companies === undefined || wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  // Full access only (the route table's row), checked while authenticating, before any membership is read.
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  const companyId = await resolveCompany(deps.companies, caller.developerId);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return routeCompanyLearningModel({ documentClient: deps.documentClient, tableName: deps.tableName, signInTableName: deps.developer.signInTableName, now: deps.now, wiring }, caller, companyId, request);
}

/** #1613: the caller's own company (`rovara company show`) and its rename (`rovara company rename`). Unknown before anyone is authenticated and without the company layer. */
async function companyDetailsRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  if (deps.companies === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  // Full access only (the route table's row), checked while authenticating, before any membership is read. A person in no company is let through to be told so.
  const caller = await authenticateCaller(deps, request.headers.authorization, route, { companyless: true });
  return routeCompanyDetails({ documentClient: deps.documentClient, signInTableName: deps.developer.signInTableName, ...(deps.developer.companyRename === undefined ? {} : { rename: deps.developer.companyRename }),
    log: (entry) => logDeveloperEvent(Object.fromEntries(Object.entries(entry).filter((field): field is [string, string | number] => typeof field[1] === "string" || typeof field[1] === "number"))) }, caller, request);
}

const START_REQUEST_READ_PATH = "/v1/dev/tasks/start-requests/{requestId}";
const START_REQUEST_READ_PREFIX = START_REQUEST_READ_PATH.slice(0, -"{requestId}".length);

/** Exact methods only. Malformed start selectors remain owned by the dedicated validator. */
export function isServerReadRequest(method: string, path: string): boolean {
  return (method === "GET" && (path === START_REQUEST_READ_PREFIX.slice(0, -1) || path.startsWith(START_REQUEST_READ_PREFIX)))
    || (method === "POST" && path === "/v1/dev/company/connections/impact");
}

async function routeServerRead(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const start = request.method === "GET";
  // Invalid selectors cannot fall through as a generic task ID. Registration still fails closed.
  const route = devRouteOf(request.method, start ? `${START_REQUEST_READ_PREFIX}invalid` : url.pathname);
  if (route === undefined) throw routeNotServed();
  const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", start ? "Start status is unavailable." : "GitHub disconnect preview is unavailable.");
  if (deps.serverReadSender === undefined || deps.companies === undefined) throw unavailable();
  const context = serverReadContext(deps.serverReadSender, deps.now);
  const companies = companyMembershipFromDynamo(context.client, deps.developer.signInTableName);
  const scoped: DeveloperRouteDependencies = { ...deps, documentClient: context.client, companies, serverReadBudget: context.budget,
    developer: { ...deps.developer, companies, verifyAccessToken: (authorization, audience) => deps.developer.verifyAccessToken(authorization, audience, context) } };
  let authenticated = false;
  try {
    const caller = await authenticateCaller(scoped, request.headers.authorization, route);
    context.check(); authenticated = true;
    const standing = async () => {
      const fresh = await authenticateCaller(scoped, request.headers.authorization, route);
      const member = await companies.membershipOf!(fresh.developerId);
      if (fresh.developerId !== caller.developerId || fresh.sessionId !== caller.sessionId || member === undefined) throw unavailable();
      context.check(); return { caller: fresh, companyId: member.companyId, role: member.role };
    };
    let startCompany: string | undefined;
    const startCompanyOf = async () => {
      const key = membershipKey(caller.developerId);
      const response = await context.client.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> };
      if (response.Item !== undefined && (response.Item.pk !== key.pk || response.Item.sk !== key.sk)) throw unavailable();
      const live = strictLiveMembership(response.Item, caller.developerId);
      if (live === undefined || (startCompany !== undefined && live.companyId !== startCompany)) throw agentXError("TASK_NOT_FOUND", "That task is unavailable.");
      const fresh = await standing();
      if (fresh.companyId !== live.companyId) throw agentXError("TASK_NOT_FOUND", "That task is unavailable.");
      startCompany = live.companyId;
      return live.companyId;
    };
    const result = start
      ? await taskStartRequestRoute(scoped, request, url, caller, context, startCompanyOf, webOnlyTaskPersonReader(scoped))
      : await connectionImpactRoute(scoped, request, url, caller, context, standing);
    context.check(); return result;
  } catch (error) {
    // Aggregate invalidation wins even when an inner reader masked a transport exception.
    try { context.check(); } catch { throw unavailable(); }
    if (!authenticated && context.readFailed()) throw unavailable();
    if (error instanceof AgentXError && (!authenticated || ["CONFIG_INVALID", "TASK_NOT_FOUND", "NOT_FOUND", "FORBIDDEN"].includes(error.code))) throw error;
    throw unavailable();
  } finally { await context.close(); }
}

/** Selected web-only local proof; never constructs the Slack adapter or memoizes project authority. */
export function webOnlyTaskPersonReader(deps: DeveloperRouteDependencies): NonNullable<TaskPeopleDependencies["checkTaskPerson"]> {
  const local = { ...deps };
  delete local.workspaces; // Every selected proof read must use the counted local client.
  const noSlack = async (): Promise<never> => { throw agentXError("RUNTIME_UNAVAILABLE", "Start status is unavailable."); };
  return (task, personId) => checkTaskPersonIdentity({
    documentClient: deps.documentClient, tableName: deps.tableName, now: deps.now, uuid: randomUUID, slackTeamId: "",
    slackUnavailable: agentXError("RUNTIME_UNAVAILABLE", "Start status is unavailable."), taskPersonProof: noSlack, projectChannelIds: noSlack, targetProjectAccess: noSlack,
    developerRecord: async id => {
      const key = { pk: `DEVELOPER#${id}`, sk: META };
      const response = await deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: key, ConsistentRead: true })) as { Item?: DeveloperRecord & { pk?: unknown; sk?: unknown } };
      if (response.Item !== undefined && (response.Item.pk !== key.pk || response.Item.sk !== key.sk)) return noSlack();
      return developerRecordKeyedBy(response.Item, id);
    },
    companyMembership: async id => {
      const key = membershipKey(id);
      const response = await deps.documentClient.send(new GetCommand({ TableName: deps.developer.signInTableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> };
      if (response.Item !== undefined && (response.Item.pk !== key.pk || response.Item.sk !== key.sk)) return noSlack();
      return strictLiveMembership(response.Item, id);
    },
    projectGrant: async (id, project, companyId) => {
      const revision = await latestDefinition(local, project, companyId);
      if (revision === undefined) return noSlack();
      const memberships = await grantRowsOf<{ pk?: string; sk?: string; projectName: string; role?: string }>(deps, id, companyId, WEB_PROOF_GRANT_ROWS_MAX);
      const result = evaluateProjectAuthority({ project, revision: { revision: revision.revision, definition: { developerTasks: revision.developerTasks } }, memberships, bindings: [], ...(companyId === undefined ? {} : { companyId }) });
      if (result.kind === "allowed") return result.access === "granted";
      if (result.kind === "denied" && result.reason === "project-access") return false;
      return noSlack();
    },
  }, task, personId);
}

/** BV9 calibration: the web app's mint of the beta calibration token. Unknown, before anyone is authenticated, without the wiring (only the beta release with its secret has it); the web app's own client with full access (the route table's row). */
async function visionCalWebRoute(deps: DeveloperRouteDependencies, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const wiring = deps.developer.visionCalToken;
  if (wiring === undefined) throw routeNotServed();
  const route = devRouteOf(request.method, url.pathname);
  if (route === undefined) throw routeNotServed("not found");
  const caller = await authenticateCaller(deps, request.headers.authorization, route);
  // The web app's own client only (the row has no `webAppOnly`, which would change the Code API contract digest): the CLI's token and any other client are refused, as on a `webAppOnly` row.
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", "This is done on the Rovara website, not from a tool.");
  return routeVisionCalTokenForPerson(wiring, caller.developerId, deps.companies, request.method, jsonBody(request));
}
