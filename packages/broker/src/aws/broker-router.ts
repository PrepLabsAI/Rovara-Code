// Top-level Lambda event & HTTP route dispatchers for the AWS broker (extracted and decomposed from aws/broker.ts).
import { routeNotServed, errorBody,
  ActorRefSchema, BROKER_HTTP_DEADLINE_MS, AgentXError, CORE_OFFERED_MODELS_ADMIN_PATH, IMPLICIT_COMPANY_ID, OrgIdSchema, SLACK_CHANNEL, WEB_API_RUNTIME_PROFILE_ID, agentXError, companyLog, isAdminChangePressEvent, type OfferedAgentModels,
} from "@agentx/contracts";
import { z } from "zod";
import type { AuthenticatedIdentity } from "../auth.js";
import { CORE_OFFERED_MODELS_NOT_SET_UP, OFFERED_MODELS_READ_FAILED } from "../core-host/offered-models-http.js";
import { isCoreJobEvent } from "../core-host/jobs.js";
import { routeAdminChange, type AdminChangeDependencies } from "./admin-changes.js";
import { OFFERED_MODELS_COMPANY_PARAMETER, offeredModelsCompany } from "./admin-offered-models.js";
import { routeAdminRead, type AdminReadDependencies } from "./admin-reads.js";
import { VISION_CAL_TOKEN_PATH, routeVisionCalToken } from "./vision-cal-token-route.js";
import { getItem } from "./cancellation.js";
import {
  deleteChannelAdapter,
  deleteChannelBinding,
  listChannelAdapters,
  putChannelBinding,
  registerChannelAdapter,
} from "./channel-adapters.js";
import { removeLink } from "./channel-links.js";
import { resolveAdminCompany } from "./company-check.js";
import { outboxCompaniesOf } from "./core-engine-root.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { DeveloperTaskActions } from "./developer-task-actions.js";

import { readE2ERuntimeStatus } from "./e2e-runtime-readiness.js";
import { githubBindingRefusal, type GithubInstallationBindings } from "./github-credentials.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { isSourcesPollEvent, JIRA_BELL_PATH } from "./source-wiring.js";
import { handleLinearAppWebhook, LINEAR_WEBHOOK_PATH, linearWebhookResponse } from "./linear-app-webhook.js";
import { issueRuntimeInstallChallenge, registerRuntimeInstallation, type RuntimeInstallationDependencies } from "./runtime-installation.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "./slack-action-classes.js";
import { isSlackChatGptCommandEvent, isSlackChatGptFinishEvent } from "./slack-chatgpt.js";
import { companyRecordName } from "./company-details-routes.js";
import { isSlackChannelSharedEvent, SlackChannelSharedEventSchema } from "./slack-channel-shared.js";
import { pauseUnconfirmedSharedLink } from "./slack-channel-link.js";
import { handleSlackWorkspaceRemoved } from "./slack-company-install.js";
import { answerSlackLinkNotice, answerSlackOutsiderNotice, isSlackLinkNoticeEvent, isSlackOutsiderNoticeEvent } from "./slack-company-wiring.js";
import { answerSlackTaskAction, isSlackTaskActionEvent } from "./slack-core-task-action.js";
import { handleSlackRovara, isSlackRovaraEvent, SlackRovaraEventSchema, slackSignInUrlOf } from "./slack-rovara-command.js";
import { createSlackWorkspaceBindings, isSlackWorkspaceOperatorEvent, SlackWorkspaceOperatorEventSchema } from "./slack-workspace-binding.js";
import { isSlackWorkspaceRemovedEvent, SlackWorkspaceRemovedEventSchema } from "./slack-workspace-removal.js";

import { channelAdapterDependencies, channelLinkRouteDependencies, json, parseBody } from "./broker-primitives.js";
import type { SlackQueuedNotice } from "./slack-workflow-choice.js";
import { isSlackDirectMessageEvent, isSlackIntakeRecordEvent, isSlackStopTaskEvent, isSlackTaskAuthorizationEvent, isSlackTaskPeopleChangeEvent, isSlackTaskPeopleConfirmEvent, isSlackTaskPeopleReadEvent, isSlackTaskPeopleTakeOwnershipEvent, isSlackThreadNoteEvent, isSlackWorkflowCloseEvent, isSlackWorkflowDecisionEvent, isSlackWorkflowFeedbackFindingsDecisionEvent, isSlackWorkflowFeedbackNoteEvent, isSlackWorkflowFeedbackReviewRetryEvent, isSlackWorkflowKeepPullRequestsEvent, isSlackWorkflowPublishRetryEvent, isSlackWorkflowResolveFindingsEvent, isSlackWorkflowRetryEvent, isSlackWorkflowReviewRetryEvent, isSlackWorkflowSendBackEvent, isSlackWorkflowStartEvent, type SlackDirectMessageEvent, type SlackIntakeRecordEvent, type SlackStopTaskEvent, type SlackTaskAuthorizationEvent, type SlackThreadNoteEvent, type SlackWorkflowStartEvent, type SlackThread } from "./slack-broker-events.js";
import { RETIRED_SCHEDULE_ANSWER, isRetiredScheduleEvent } from "./retired-schedules.js";
import { SLACK_RETIRED_BUTTON_CODE, SLACK_RETIRED_BUTTON_WORDS } from "./slack-retired-buttons.js";
import type { AwsBrokerDependencies, AwsBrokerInput } from "./broker-types.js";

export type BrokerHttpResponse = { statusCode: number; headers: Record<string, string>; body: string };

export interface OperatorEventHooks {
  operatorGithubBindings: (dependencies: AwsBrokerDependencies) => GithubInstallationBindings;
  brokerLogLine: (entry: Record<string, unknown>) => void;
  logStderr: (entry: Record<string, unknown>) => void;
  operatorEventRefused: (event: string, error: unknown) => void;
}

/** What a press of one of the ten old workflow card buttons carries (the fields the retired answer and the core press need). */
export type SlackLegacyPressEvent = { taskId: string; userId: string; thread: SlackThread; requestId: string; action?: string; stop?: true; expectedRevision?: number };

export interface SlackIngressHooks {
  brokerLogLine: (entry: Record<string, unknown>) => void;
  developerTaskActions: (dependencies: AwsBrokerDependencies) => DeveloperTaskActions;
  unexpectedErrorAnswer: (error: unknown, requestId: string) => BrokerHttpResponse;
  replyNotSavedAnswer: (error: unknown, event: { taskId: string; eventId: string }) => BrokerHttpResponse;
  stopSlackThreadTask: (dependencies: AwsBrokerDependencies, event: SlackStopTaskEvent) => Promise<unknown>;
  authorizeSlackTaskAction: (dependencies: AwsBrokerDependencies, tasks: DeveloperTaskActions, event: SlackTaskAuthorizationEvent) => Promise<unknown>;
  startSlackWorkflow: (dependencies: AwsBrokerDependencies, event: SlackWorkflowStartEvent) => Promise<{ task: { taskId: string }; queued?: true; queue?: SlackQueuedNotice }>;
  recordSlackIntake: (dependencies: AwsBrokerDependencies, event: SlackIntakeRecordEvent) => Promise<unknown>;
  companySlackCaller: (dependencies: AwsBrokerDependencies, thread: SlackThread, userId: string) => Promise<DeveloperCaller>;
  recordSlackThreadNote: (dependencies: AwsBrokerDependencies, event: SlackThreadNoteEvent) => Promise<{ outcome: string; [key: string]: unknown }>;
  /** A direct message to Rovara: the core decides which task it is for and whether the person may message it (slack-core-direct-message.ts). */
  recordSlackDirectMessage: (dependencies: AwsBrokerDependencies, event: SlackDirectMessageEvent) => Promise<{ outcome: string; [key: string]: unknown }>;
  /** A press whose task carries the core's mark, answered as before D1; `undefined`: no core mark, so the press is an old workflow card's. */
  answerCoreTaskLegacyPress: (dependencies: AwsBrokerDependencies, event: SlackLegacyPressEvent, awsRequestId: string | undefined) => Promise<BrokerHttpResponse | undefined>;
  answerRetiredSlackPress: (dependencies: AwsBrokerDependencies, event: SlackLegacyPressEvent, awsRequestId: string | undefined) => Promise<BrokerHttpResponse>;
}

export interface PreAuthHttpHooks {
  routeGithubWebhook: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest) => Promise<BrokerHttpResponse>;
  handleProjectSetupCallback: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, setupId: string, operationId: string) => Promise<unknown>;
  handleProjectSetupExecutionRead: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, setupId: string, offset: string | null) => Promise<unknown>;
  handleProjectSetupEvidenceInit: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, setupId: string) => Promise<unknown>;
  handleProjectSetupEvidenceChunk: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, setupId: string) => Promise<unknown>;
  handleProjectSetupEvidenceFinalize: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, setupId: string) => Promise<unknown>;
}

export interface AdminHttpHooks {
  adminChanges: AdminChangeDependencies | undefined;
  adminReads: AdminReadDependencies;
  retryProjectSetupAsAdministrator: (dependencies: AwsBrokerDependencies, identity: AuthenticatedIdentity, executionId: string, body: unknown) => Promise<unknown>;
  routeSetupProposal: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, identity: AuthenticatedIdentity, body: unknown) => Promise<BrokerHttpResponse>;
  routeSetupApproval: (dependencies: AwsBrokerDependencies, request: AdaptedHttpRequest, identity: AuthenticatedIdentity, body: unknown) => Promise<BrokerHttpResponse>;
  adminModelChecks: (dependencies: AwsBrokerDependencies, method: string, checkId: string | undefined, body: unknown, requestId: string) => Promise<BrokerHttpResponse>;
  prepareWorkspace: (dependencies: AwsBrokerDependencies, identity: AuthenticatedIdentity, body: unknown) => Promise<unknown>;
  putSlackBinding: (dependencies: AwsBrokerDependencies, identity: AuthenticatedIdentity, teamId: string, channelId: string, body: unknown) => Promise<unknown>;
  deleteSlackBinding: (dependencies: AwsBrokerDependencies, identity: AuthenticatedIdentity, teamId: string, channelId: string) => Promise<unknown>;
  cancelWorkspaceTask: (dependencies: AwsBrokerDependencies, identity: AuthenticatedIdentity, workspaceId: string) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// 0. The HTTP request path's deadline
// ---------------------------------------------------------------------------

/** What an HTTP request needs left in the function to write its answer after the deadline fires. */
const HTTP_DEADLINE_ANSWER_MARGIN_MS = 1_000;

/**
 * Batch TR2 (P2): the time an HTTP request may run. The broker function has 60 s (the test-review pass needs it), but API Gateway answers the client 503 at 30 s, so the HTTP path
 * keeps its own deadline: BROKER_HTTP_DEADLINE_MS, or less when the function has less left (less the margin to answer). Scheduled jobs never come here: they keep their own budgets.
 */
export function httpRequestDeadlineMs(remainingMs: number | undefined): number {
  if (remainingMs === undefined || !Number.isFinite(remainingMs)) return BROKER_HTTP_DEADLINE_MS;
  return Math.max(0, Math.min(BROKER_HTTP_DEADLINE_MS, remainingMs - HTTP_DEADLINE_ANSWER_MARGIN_MS));
}

/**
 * Serves one HTTP request within its deadline. A request that is not done by then is answered 503 RUNTIME_UNAVAILABLE (the client may try again) and logged; its handler gets no
 * more of this invocation, because the function returns (Lambda freezes it), so it never runs on for the 30 s after the gateway gave up. The timer is always cleared.
 */
export async function answerWithinHttpDeadline(
  serve: () => Promise<BrokerHttpResponse>,
  remainingMs: number | undefined,
  requestId: string,
  log: (entry: Record<string, unknown>) => void,
): Promise<BrokerHttpResponse> {
  const deadlineMs = httpRequestDeadlineMs(remainingMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<BrokerHttpResponse>((answer) => {
    timer = setTimeout(() => {
      log({ component: "broker", event: "http.deadline_reached", requestId, deadlineMs });
      answer(json(errorBody({ code: "RUNTIME_UNAVAILABLE", message: "Rovara could not finish this request in time. Try again." }), requestId, 503));
    }, deadlineMs);
  });
  try {
    return await Promise.race([serve(), late]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 1. Core engine, operator & scheduled recovery direct-invoke events
// ---------------------------------------------------------------------------

async function handleCoreEngineEvent(
  core: NonNullable<AwsBrokerInput["core"]>,
  event: unknown,
  context: { getRemainingTimeInMillis?: () => number } | undefined,
  logStderr: (entry: Record<string, unknown>) => void,
): Promise<BrokerHttpResponse> {
  try {
    const remainingMs = typeof context?.getRemainingTimeInMillis === "function" ? context.getRemainingTimeInMillis() : undefined;
    return json((await core.handleEvent(event, { remainingMs })) ?? { skipped: "not_core" }, "core-engine");
  } catch (error) {
    logStderr({ component: "broker", event: "core_engine.event_failed", error: error instanceof Error ? error.name : "unknown" });
    if (error instanceof Error && error.message === "The core engine settings are not readable.") {
      return json(errorBody({ code: "CORE_SWITCH_BLOCKED", message: "The core engine settings are not readable." }), "core-engine", 503);
    }
    return json({ error: "core_event_failed" }, "core-engine", 500);
  }
}

/** #1650: an admin change's Slack buttons were the no-company install's; a company's admin changes are made on the website or with the CLI. */
function handleAdminChangePress(): BrokerHttpResponse {
  return json(errorBody({ code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE }), "slack-ingress", 403);
}

async function handleSlackWorkspaceOperator(dependencies: AwsBrokerDependencies, event: unknown): Promise<BrokerHttpResponse> {
  const parsed = SlackWorkspaceOperatorEventSchema.safeParse(event);
  if (!parsed.success) return json({ outcome: "refused" }, "slack-workspace", 404);
  const workspaces = createSlackWorkspaceBindings({ client: dependencies.documentClient, tableName: dependencies.tableName });
  try {
    await workspaces.bind(parsed.data.companyId, parsed.data.teamId, parsed.data.by);
    return json({ outcome: "bound" }, "slack-workspace");
  } catch { return json({ outcome: "refused" }, "slack-workspace", 404); }
}

async function handleSlackWorkspaceRemovedEvent(dependencies: AwsBrokerDependencies, event: unknown): Promise<BrokerHttpResponse> {
  const parsed = SlackWorkspaceRemovedEventSchema.safeParse(event);
  if (!parsed.success || dependencies.slackInstall === undefined) {
    return parsed.success ? json({ outcome: "ignored" }, "slack-workspace") : json({ outcome: "refused" }, "slack-workspace", 404);
  }
  try {
    return json(await handleSlackWorkspaceRemoved({ documentClient: dependencies.documentClient, tableName: dependencies.tableName, now: Date.now, wiring: dependencies.slackInstall }, parsed.data), "slack-workspace");
  } catch { return json({ outcome: "failed" }, "slack-workspace", 500); }
}

/** The Rovara company's display name from the sign-in table's company record, for the outsider's reply; none where there is no sign-in table, no record or one that does not read. */
function companyNameReader(dependencies: AwsBrokerDependencies): { companyName?: (companyId: string) => Promise<string | undefined> } {
  const signInTableName = dependencies.developer?.signInTableName;
  if (signInTableName === undefined) return {};
  return { companyName: async (companyId) => (await companyRecordName({ documentClient: dependencies.documentClient, signInTableName }, companyId)) ?? undefined };
}

/** Shared Slack channels: the Slack ingress's verified `channel_shared`. A linked channel not yet confirmed as shared is paused (pauseUnconfirmedSharedLink); a failure answers 500 so Slack retries the event. */
async function handleSlackChannelSharedEvent(dependencies: AwsBrokerDependencies, event: unknown): Promise<BrokerHttpResponse> {
  const parsed = SlackChannelSharedEventSchema.safeParse(event);
  if (!parsed.success) return json({ outcome: "refused" }, "slack-channel-shared", 400);
  try {
    const outcome = await pauseUnconfirmedSharedLink({ documentClient: dependencies.documentClient, tableName: dependencies.tableName, now: Date.now, log: dependencies.slackChannels?.log ?? (() => undefined) }, parsed.data);
    return json({ outcome }, "slack-channel-shared");
  } catch { return json({ outcome: "failed" }, "slack-channel-shared", 500); }
}

async function handleSlackRovaraEvent(dependencies: AwsBrokerDependencies, event: unknown): Promise<BrokerHttpResponse> {
  const parsed = SlackRovaraEventSchema.safeParse(event);
  if (!parsed.success) return json({ error: "invalid_request" }, "slack-rovara", 400);
  const signInTableName = dependencies.developer?.signInTableName;
  const signInUrl = slackSignInUrlOf(dependencies.slackSignInUrl);
  const context = dependencies.slackChannels === undefined || signInTableName === undefined ? undefined : {
    documentClient: dependencies.documentClient, tableName: dependencies.tableName, signInTableName, now: Date.now, wiring: dependencies.slackChannels,
    ...(dependencies.slackInstallTeamId === undefined ? {} : { installTeamId: dependencies.slackInstallTeamId }),
    ...(dependencies.slackPerson === undefined ? {} : { person: dependencies.slackPerson }),
    ...(signInUrl === undefined ? {} : { signInUrl }),
  };
  return json(await handleSlackRovara(context, parsed.data), "slack-rovara");
}

function eventSource(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null || !("source" in event)) return undefined;
  return typeof (event as { source?: unknown }).source === "string" ? (event as { source: string }).source : undefined;
}

async function handleGithubBindingEvent(
  dependencies: AwsBrokerDependencies,
  event: unknown,
  hooks: OperatorEventHooks,
): Promise<BrokerHttpResponse | undefined> {
  const source = eventSource(event);
  if (source === "agentx.github-binding-claim") {
    try {
      const input = z.object({ source: z.literal("agentx.github-binding-claim"), installationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), companyId: OrgIdSchema.refine((id) => id !== IMPLICIT_COMPANY_ID) }).strict().parse(event);
      const bindings = hooks.operatorGithubBindings(dependencies);
      if (dependencies.githubBindingInstallations === undefined) throw githubBindingRefusal();
      const installation = await dependencies.githubBindingInstallations.get(input.installationId);
      if (installation === undefined || installation.installationId !== input.installationId) throw githubBindingRefusal();
      await bindings.claimOperator(input.companyId, installation);
      companyLog(input.companyId, hooks.brokerLogLine)({ event: "github.binding_claimed", installationId: input.installationId });
      return json({ claimed: true }, "github-binding-claim");
    } catch (error) {
      hooks.operatorEventRefused("github.binding_claim_refused", error);
      return json(errorBody({ code: "GITHUB_NOT_CONNECTED", message: "the GitHub installation is not connected" }), "github-binding-claim", 403);
    }
  }
  return undefined;
}

/** D1: the three schedules of the old workflow engine are gone from the stack; their events, still in flight during the deploy window, are answered and nothing is done (retired-schedules.ts). */
function handleRecoveryEvent(event: unknown): BrokerHttpResponse | undefined {
  if (isRetiredScheduleEvent(event)) return json(RETIRED_SCHEDULE_ANSWER, "retired-schedule");
  return undefined;
}

export async function dispatchCoreAndOperatorEvent(
  core: AwsBrokerInput["core"],
  dependencies: AwsBrokerDependencies,
  adminChanges: AdminChangeDependencies | undefined,
  event: unknown,
  context: { awsRequestId?: string; getRemainingTimeInMillis?: () => number } | undefined,
  hooks: OperatorEventHooks,
): Promise<BrokerHttpResponse | undefined> {
  if (core !== undefined && (isCoreJobEvent(event) || outboxCompaniesOf(event) !== undefined)) return handleCoreEngineEvent(core, event, context, hooks.logStderr);
  if (dependencies.workspaces !== undefined && isSlackLinkNoticeEvent(event)) return json(await answerSlackLinkNotice(dependencies, event), "slack-link-notice");
  if (dependencies.workspaces !== undefined && isSlackOutsiderNoticeEvent(event)) return json(await answerSlackOutsiderNotice({ workspaces: dependencies.workspaces, ...companyNameReader(dependencies) }, event), "slack-outsider-notice");
  if (isSlackChannelSharedEvent(event)) return handleSlackChannelSharedEvent(dependencies, event);
  if (isAdminChangePressEvent(event)) return handleAdminChangePress();
  if (isSlackWorkspaceOperatorEvent(event)) return handleSlackWorkspaceOperator(dependencies, event);
  if (isSlackWorkspaceRemovedEvent(event)) return handleSlackWorkspaceRemovedEvent(dependencies, event);
  if (isSlackRovaraEvent(event)) return handleSlackRovaraEvent(dependencies, event);
  const githubBinding = await handleGithubBindingEvent(dependencies, event, hooks);
  if (githubBinding !== undefined) return githubBinding;
  return handleRecoveryEvent(event);
}

// ---------------------------------------------------------------------------
// 2. Slack ingress direct-invoke events
// ---------------------------------------------------------------------------

async function runSlackIngressAction(
  run: () => Promise<unknown>,
  unexpectedErrorAnswer: (error: unknown, requestId: string) => BrokerHttpResponse,
): Promise<BrokerHttpResponse> {
  try {
    return json(await run(), "slack-ingress");
  } catch (error) {
    if (error instanceof AgentXError) {
      return json(errorBody(error), "slack-ingress", error.statusCode);
    }
    return unexpectedErrorAnswer(error, "slack-ingress");
  }
}

async function dispatchSlackDirectActions(
  slackView: AwsBrokerDependencies,
  slackTasks: DeveloperTaskActions,
  event: unknown,
  hooks: SlackIngressHooks,
): Promise<BrokerHttpResponse | undefined> {
  if (isSlackStopTaskEvent(event)) return runSlackIngressAction(() => hooks.stopSlackThreadTask(slackView, event), hooks.unexpectedErrorAnswer);
  if (isSlackTaskAuthorizationEvent(event)) return runSlackIngressAction(() => hooks.authorizeSlackTaskAction(slackView, slackTasks, event), hooks.unexpectedErrorAnswer);
  // #1650: Slack's task-people buttons were the no-company install's; a company's people are changed on the website.
  if (isSlackTaskPeopleConfirmEvent(event) || isSlackTaskPeopleReadEvent(event) || isSlackTaskPeopleChangeEvent(event) || isSlackTaskPeopleTakeOwnershipEvent(event)) {
    return runSlackIngressAction(async () => { throw agentXError("FORBIDDEN", SLACK_WEB_SIGNIN_NOTICE); }, hooks.unexpectedErrorAnswer);
  }
  if (isSlackWorkflowStartEvent(event)) {
    return runSlackIngressAction(async () => { const started = await hooks.startSlackWorkflow(slackView, event); return { taskId: started.task.taskId, ...(started.queued === true ? { queued: true } : {}), ...(started.queue === undefined ? {} : { queue: started.queue }) }; }, hooks.unexpectedErrorAnswer);
  }
  return undefined;
}

function dispatchSlackWorkflowPress(
  slackView: AwsBrokerDependencies,
  event: unknown,
  awsRequestId: string | undefined,
  hooks: SlackIngressHooks,
): Promise<BrokerHttpResponse> | undefined {
  // D1 ruling (a): every press of an old workflow card gets one fixed answer with a stable code, told to the presser privately (slack-retired-buttons.ts). D2 deletes the Slack side.
  // A press whose task carries the core's mark is NOT an old card's: it is answered as before D1 (answerCoreTaskLegacyPress), never as "out of date".
  if (isSlackWorkflowDecisionEvent(event) || isSlackWorkflowRetryEvent(event) || isSlackWorkflowReviewRetryEvent(event) || isSlackWorkflowPublishRetryEvent(event) || isSlackWorkflowKeepPullRequestsEvent(event)
    || isSlackWorkflowSendBackEvent(event) || isSlackWorkflowResolveFindingsEvent(event) || isSlackWorkflowCloseEvent(event) || isSlackWorkflowFeedbackFindingsDecisionEvent(event) || isSlackWorkflowFeedbackReviewRetryEvent(event)) {
    return (async () => await hooks.answerCoreTaskLegacyPress(slackView, event, awsRequestId) ?? await hooks.answerRetiredSlackPress(slackView, event, awsRequestId))();
  }
  return undefined;
}

async function dispatchSlackNotesAndCore(
  slackView: AwsBrokerDependencies,
  event: unknown,
  hooks: SlackIngressHooks,
): Promise<BrokerHttpResponse | undefined> {
  if (isSlackIntakeRecordEvent(event)) return runSlackIngressAction(() => hooks.recordSlackIntake(slackView, event), hooks.unexpectedErrorAnswer);
  if (isSlackTaskActionEvent(event)) return answerSlackTaskAction(slackView.developer?.coreTasks, event, (thread, userId) => hooks.companySlackCaller(slackView, thread, userId));
  if (isSlackThreadNoteEvent(event)) {
    try {
      const result = await hooks.recordSlackThreadNote(slackView, event);
      hooks.brokerLogLine({ component: "broker", event: "slack.thread_note", taskId: event.taskId, eventId: event.eventId, outcome: result.outcome });
      return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(result) };
    } catch (error) {
      return hooks.replyNotSavedAnswer(error, event);
    }
  }
  if (isSlackDirectMessageEvent(event)) {
    try {
      const result = await hooks.recordSlackDirectMessage(slackView, event);
      hooks.brokerLogLine({ component: "broker", event: "slack.direct_message", eventId: event.eventId, outcome: result.outcome });
      return { statusCode: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(result) };
    } catch (error) {
      return hooks.replyNotSavedAnswer(error, { taskId: "direct-message", eventId: event.eventId });
    }
  }
  // D1: a PR feedback note for the old engine's review page. The ingress reads a 4xx as an expected refusal (no Slack retry).
  if (isSlackWorkflowFeedbackNoteEvent(event)) return json(errorBody({ code: SLACK_RETIRED_BUTTON_CODE, message: SLACK_RETIRED_BUTTON_WORDS }), "slack-ingress", 404);
  return undefined;
}

export async function dispatchSlackIngressEvent(
  dependencies: AwsBrokerDependencies,
  tasks: DeveloperTaskActions,
  event: unknown,
  awsRequestId: string | undefined,
  hooks: SlackIngressHooks,
): Promise<BrokerHttpResponse | undefined> {
  if (isSlackChatGptCommandEvent(event) || isSlackChatGptFinishEvent(event)) {
    // #1650: ChatGPT is connected on the website in a company; Slack's own ChatGPT commands were the no-company install's.
    return json(errorBody({ code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE }), "slack-ingress", 403);
  }
  // CONNECTORS J2: the scheduled tick (an EventBridge rule): the Jira sources and the Jira comments. It has no request context, so a request from outside can never be one.
  if (isSourcesPollEvent(event)) {
    const report = await dependencies.sources?.poll();
    return json({ ok: true, ...(report === undefined ? {} : { sources: { polled: report.sources.polled, started: report.sources.started, failed: report.sources.failed }, comments: { read: report.comments.comments, pressed: report.comments.pressed, messaged: report.comments.messaged } }) }, "sources-poll");
  }
  const slackView = dependencies;
  const slackTasks = tasks;
  const direct = await dispatchSlackDirectActions(slackView, slackTasks, event, hooks);
  if (direct !== undefined) return direct;
  const press = dispatchSlackWorkflowPress(slackView, event, awsRequestId, hooks);
  if (press !== undefined) return press;
  return dispatchSlackNotesAndCore(slackView, event, hooks);
}

// ---------------------------------------------------------------------------
// 3. Pre-JWT webhooks & internal project-setup routes
// ---------------------------------------------------------------------------

async function dispatchProjectSetupInternalRoute(
  dependencies: AwsBrokerDependencies,
  request: AdaptedHttpRequest,
  url: URL,
  hooks: PreAuthHttpHooks,
): Promise<BrokerHttpResponse | undefined> {
  const setupCallback = /^\/v1\/internal\/project-setups\/([0-9a-f-]{36})\/operations\/([0-9a-f-]{36})\/result$/.exec(url.pathname);
  if (request.method === "POST" && setupCallback?.[1] && setupCallback[2]) {
    return json(await hooks.handleProjectSetupCallback(dependencies, request, setupCallback[1], setupCallback[2]), request.requestId);
  }
  const setupArtifact = /^\/v1\/internal\/project-setups\/([0-9a-f-]{36})\/(execution|evidence(?:\/init|\/chunks|\/finalize)?)$/.exec(url.pathname);
  const setupId = setupArtifact?.[1];
  const kind = setupArtifact?.[2];
  if (!setupId || !kind) return undefined;
  if (kind === "execution" && request.method === "GET") return json(await hooks.handleProjectSetupExecutionRead(dependencies, request, setupId, url.searchParams.get("offset")), request.requestId);
  if (request.method !== "POST") return undefined;
  if (kind === "evidence/init") return json(await hooks.handleProjectSetupEvidenceInit(dependencies, request, setupId), request.requestId);
  if (kind === "evidence/chunks") return json(await hooks.handleProjectSetupEvidenceChunk(dependencies, request, setupId), request.requestId);
  if (kind === "evidence/finalize") return json(await hooks.handleProjectSetupEvidenceFinalize(dependencies, request, setupId), request.requestId);
  return undefined;
}

export async function dispatchPreAuthHttpRoute(
  dependencies: AwsBrokerDependencies,
  request: AdaptedHttpRequest,
  url: URL,
  hooks: PreAuthHttpHooks,
): Promise<BrokerHttpResponse | undefined> {
  if (url.pathname === LINEAR_WEBHOOK_PATH) {
    if (request.method !== "POST" || dependencies.linearWebhook === undefined) return json(errorBody(routeNotServed()), request.requestId, 404);
    return linearWebhookResponse(await handleLinearAppWebhook(dependencies.linearWebhook, { rawBody: request.body, headers: request.headers }), request.requestId);
  }
  // CONNECTORS J4: Jira's webhook is a bell, verified by the company's own secret and only ever meaning "look now" (core/sources/jira-bell.ts).
  if (url.pathname === JIRA_BELL_PATH) {
    if (request.method !== "POST" || dependencies.sources === undefined) return json(errorBody(routeNotServed()), request.requestId, 404);
    const answer = await dependencies.sources.bell({ rawBody: request.body, headers: request.headers, query: Object.fromEntries(url.searchParams.entries()) });
    return json(answer.body, request.requestId, answer.status);
  }
  if (url.pathname === "/v1/github/webhooks") return hooks.routeGithubWebhook(dependencies, request);
  return dispatchProjectSetupInternalRoute(dependencies, request, url, hooks);
}

// ---------------------------------------------------------------------------
// 4. OIDC /v1/admin/* routes
// ---------------------------------------------------------------------------

function requireAdminClaim(identity: AuthenticatedIdentity): void {
  if (!identity.isAdministrator) throw agentXError("FORBIDDEN", "administrator claim is required");
}

function runtimeInstallationDeps(dependencies: AwsBrokerDependencies): RuntimeInstallationDependencies {
  if (!dependencies.projectSetupRuntimeCatalogId || !dependencies.e2eFeatureRuntimeCatalogId) {
    throw agentXError("RUNTIME_UNAVAILABLE", "runtime installation catalogs are not configured in this deployment");
  }
  return {
    documentClient: dependencies.documentClient, s3: dependencies.s3,
    tableName: dependencies.tableName, artifactBucketName: dependencies.artifactBucketName,
    setupCatalogId: dependencies.projectSetupRuntimeCatalogId, featureCatalogId: dependencies.e2eFeatureRuntimeCatalogId,
  };
}

async function dispatchAdminCredentialsAndRuntimeStatus(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  body: unknown,
): Promise<BrokerHttpResponse | undefined> {
  if (url.pathname === "/v1/admin/credentials" && (request.method === "POST" || request.method === "GET")) {
    requireAdminClaim(identity);
    if (!dependencies.credentialRegistry) throw agentXError("RUNTIME_UNAVAILABLE", "connector credentials are not configured in this deployment");
    return request.method === "POST"
      ? json(await dependencies.credentialRegistry.register(identity, body), request.requestId, 201)
      : json(await dependencies.credentialRegistry.list(identity), request.requestId);
  }
  if (request.method === "GET" && url.pathname === "/v1/admin/runtime-installation/status") {
    requireAdminClaim(identity);
    if (!dependencies.e2eFeatureRuntimeCatalogId) throw agentXError("NOT_FOUND", "browser and API runtimes are not set up in this deployment");
    return json(await readE2ERuntimeStatus({ runtimeCatalogId: dependencies.e2eFeatureRuntimeCatalogId, profileId: WEB_API_RUNTIME_PROFILE_ID,
      read: (key) => getItem<Record<string, unknown>>(dependencies, key) }), request.requestId);
  }
  return undefined;
}

async function dispatchAdminRuntimeAndSetup(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  body: unknown,
  hooks: AdminHttpHooks,
): Promise<BrokerHttpResponse | undefined> {
  if (request.method === "POST" && url.pathname === "/v1/admin/runtime-installation/challenges") {
    requireAdminClaim(identity);
    return json(await issueRuntimeInstallChallenge(runtimeInstallationDeps(dependencies), identity, body), request.requestId, 201);
  }
  if (request.method === "POST" && url.pathname === "/v1/admin/runtime-installation/registrations") {
    requireAdminClaim(identity);
    return json(await registerRuntimeInstallation(runtimeInstallationDeps(dependencies), identity, body), request.requestId, 201);
  }
  if (request.method === "POST" && url.pathname === "/v1/admin/projects/setup-proposals") return hooks.routeSetupProposal(dependencies, request, identity, body);
  if (request.method === "POST" && url.pathname === "/v1/admin/projects/setup-approvals") return hooks.routeSetupApproval(dependencies, request, identity, body);
  return dispatchAdminCredentialsAndRuntimeStatus(dependencies, identity, request, url, body);
}

async function handleAdminOfferedModels(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  url: URL,
  requestId: string,
): Promise<BrokerHttpResponse> {
  if (dependencies.coreOfferedModels === undefined) throw agentXError("NOT_FOUND", CORE_OFFERED_MODELS_NOT_SET_UP);
  const signIn = dependencies.developer ?? dependencies.linking;
  const company = await offeredModelsCompany({
    named: url.searchParams.getAll(OFFERED_MODELS_COMPANY_PARAMETER),
    companies: signIn?.companies,
    ownerKey: identity.ownerKey,
    signIn: signIn === undefined ? undefined : { documentClient: dependencies.documentClient, signInTableName: signIn.signInTableName },
  });
  let offered: OfferedAgentModels;
  try { offered = await dependencies.coreOfferedModels(company); } catch { throw agentXError("RUNTIME_UNAVAILABLE", OFFERED_MODELS_READ_FAILED); }
  return json(offered, requestId);
}

async function dispatchAdminHealthAndModels(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  url: URL,
  requestId: string,
): Promise<BrokerHttpResponse | undefined> {
  if (url.pathname === "/v1/admin/chatgpt") {
    requireAdminClaim(identity);
    if (!dependencies.chatgpt) throw agentXError("NOT_FOUND", "Sign in with ChatGPT is not set up in this deployment");
    return json(await dependencies.chatgpt.health(), requestId);
  }
  if (url.pathname === CORE_OFFERED_MODELS_ADMIN_PATH) { requireAdminClaim(identity); return handleAdminOfferedModels(dependencies, identity, url, requestId); }
  if (url.pathname === "/v1/admin/turns") {
    requireAdminClaim(identity);
    if (!dependencies.turnRecords) throw agentXError("RUNTIME_UNAVAILABLE", "turn records are not configured in this deployment");
    return json(await dependencies.turnRecords.page(url.searchParams), requestId);
  }
  return undefined;
}

async function dispatchAdminDirectoryAndHealth(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  body: unknown,
  hooks: AdminHttpHooks,
): Promise<BrokerHttpResponse | undefined> {
  const modelCheck = /^\/v1\/admin\/e2e\/model-checks(?:\/([0-9a-f-]{36}))?$/.exec(url.pathname);
  const isModelCheck = modelCheck !== null && ((request.method === "POST" && modelCheck[1] === undefined) || (request.method === "GET" && (modelCheck[1] !== undefined || url.pathname.endsWith("/model-checks"))));
  if (isModelCheck) {
    requireAdminClaim(identity);
    return hooks.adminModelChecks(dependencies, request.method, modelCheck[1], body, request.requestId);
  }
  if (request.method !== "GET") return undefined;
  if (url.pathname === "/v1/admin/sign-in-clients") {
    requireAdminClaim(identity);
    const registry = (dependencies.developer ?? dependencies.linking)?.signInClients;
    if (registry === undefined) throw agentXError("NOT_FOUND", "developer sign-in is not set up in this deployment");
    return json({ clients: await registry.list(await resolveAdminCompany((dependencies.developer ?? dependencies.linking)?.companies, identity.ownerKey)) }, request.requestId);
  }
  if (url.pathname === "/v1/admin/company-invites") {
    requireAdminClaim(identity);
    const invites = dependencies.developer?.companyInvites;
    if (invites === undefined) throw agentXError("NOT_FOUND", "company sign-up is not set up in this deployment");
    return json(await invites.list(), request.requestId);
  }
  return dispatchAdminHealthAndModels(dependencies, identity, url, request.requestId);
}

async function dispatchAdminChannelAdapterRoute(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  body: unknown,
  match: RegExpExecArray,
): Promise<BrokerHttpResponse | undefined> {
  const channels = channelAdapterDependencies(dependencies);
  const [, channel, tenant, space] = match;
  if (channel === undefined && request.method === "GET") return json(await listChannelAdapters(channels, identity), request.requestId);
  if (channel !== undefined && tenant === undefined && request.method === "PUT") {
    return json(await registerChannelAdapter(channels, identity, channel, body, { rotate: url.searchParams.get("rotate") === "true" }), request.requestId);
  }
  if (channel !== undefined && tenant === undefined && request.method === "DELETE") return json(await deleteChannelAdapter(channels, identity, channel), request.requestId);
  if (channel !== undefined && tenant !== undefined && space !== undefined && request.method === "PUT") {
    return json(await putChannelBinding(channels, identity, channel, tenant, space, body), request.requestId);
  }
  if (channel !== undefined && tenant !== undefined && space !== undefined && request.method === "DELETE") {
    return json(await deleteChannelBinding(channels, identity, channel, tenant, space), request.requestId);
  }
  return undefined;
}

async function dispatchAdminChannelsAndEvals(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  body: unknown,
  hooks: AdminHttpHooks,
): Promise<BrokerHttpResponse | undefined> {
  const slackBinding = /^\/v1\/admin\/slack\/bindings\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (slackBinding?.[1] && slackBinding[2] && request.method === "PUT") return json(await hooks.putSlackBinding(dependencies, identity, slackBinding[1], slackBinding[2], body), request.requestId);
  if (slackBinding?.[1] && slackBinding[2] && request.method === "DELETE") return json(await hooks.deleteSlackBinding(dependencies, identity, slackBinding[1], slackBinding[2]), request.requestId);
  const channelRoute = /^\/v1\/admin\/channels(?:\/([^/]+)(?:\/bindings\/([^/]+)\/([^/]+))?)?$/.exec(url.pathname);
  if (channelRoute !== null) {
    const handled = await dispatchAdminChannelAdapterRoute(dependencies, identity, request, url, body, channelRoute);
    if (handled !== undefined) return handled;
  }
  const adminLink = /^\/v1\/admin\/channel-links\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (adminLink !== null && request.method === "DELETE") {
    requireAdminClaim(identity);
    const links = channelLinkRouteDependencies(dependencies).channelLinks;
    if (links === undefined) throw agentXError("NOT_FOUND", "channel adapters are not enabled in this deployment");
    const actor = ActorRefSchema.safeParse({ channel: decodeURIComponent(adminLink[1]!), tenant: decodeURIComponent(adminLink[2]!), userId: decodeURIComponent(adminLink[3]!) });
    if (!actor.success || actor.data.channel === SLACK_CHANNEL) throw agentXError("NOT_FOUND", "link not found");
    return json(await removeLink(links, actor.data, undefined), request.requestId);
  }
  return undefined;
}

async function dispatchAdminWorkspaceAndTaskOps(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  body: unknown,
  hooks: AdminHttpHooks,
): Promise<BrokerHttpResponse | undefined> {
  // BV9 calibration (vision-cal-token-route.ts): beta only; anywhere else the wiring is absent and the route is not served.
  if (url.pathname === VISION_CAL_TOKEN_PATH) return json(await routeVisionCalToken(dependencies.visionCalToken, identity, (dependencies.developer ?? dependencies.linking)?.companies, request.method, body), request.requestId);
  if (request.method === "POST" && url.pathname === "/v1/admin/workspaces/prepare") return json(await hooks.prepareWorkspace(dependencies, identity, body), request.requestId, 202);
  const cancelTask = /^\/v1\/admin\/workspaces\/([0-9a-f-]+)\/cancel$/.exec(url.pathname);
  if (request.method === "POST" && cancelTask?.[1]) return json(await hooks.cancelWorkspaceTask(dependencies, identity, cancelTask[1]), request.requestId, 202);
  // D1: the admin audit replay of an old workflow engine task round (/v1/admin/tasks/<id>/e2e-replay) is gone with that engine; `agentx admin task e2e-replay` went with it.
  return undefined;
}

export async function dispatchAdminHttpRoute(
  dependencies: AwsBrokerDependencies,
  identity: AuthenticatedIdentity,
  request: AdaptedHttpRequest,
  url: URL,
  hooks: AdminHttpHooks,
): Promise<BrokerHttpResponse> {
  const projectSetupRetry = /^\/v1\/admin\/projects\/setup-executions\/([0-9a-f-]{36})\/retry$/.exec(url.pathname);
  if (request.method === "POST" && projectSetupRetry?.[1]) return json(await hooks.retryProjectSetupAsAdministrator(dependencies, identity, projectSetupRetry[1], parseBody(request.body)), request.requestId, 202);
  const body = parseBody(request.body);
  const changed = await routeAdminChange(hooks.adminChanges, identity, { method: request.method, headers: request.headers, body }, url);
  if (changed !== undefined) return json(changed.body, request.requestId, changed.status);
  const adminRead = await routeAdminRead(hooks.adminReads, identity, request, url);
  if (adminRead !== undefined) return json(adminRead, request.requestId);
  const handled = await dispatchAdminRuntimeAndSetup(dependencies, identity, request, url, body, hooks)
    ?? await dispatchAdminDirectoryAndHealth(dependencies, identity, request, url, body, hooks)
    ?? await dispatchAdminChannelsAndEvals(dependencies, identity, request, url, body, hooks)
    ?? await dispatchAdminWorkspaceAndTaskOps(dependencies, identity, request, url, body, hooks);
  if (handled !== undefined) return handled;
  throw agentXError("FORBIDDEN", "Rovara developer workflows run in the project's Slack channel; this endpoint serves administration only");
}
