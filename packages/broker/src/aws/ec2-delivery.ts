import { PAGE_MEASURES_FEATURE, PAGE_MEASURE_CONTAINERS_FEATURE, PAGE_MEASURE_GAPS_FEATURE, SIGNED_IN_MEASURES_FEATURE, GROUNDING_CHECKS_FEATURE, machineLabelOfInstanceType, PLAN_DRY_RUN_FEATURE, PROVES_TESTS_FEATURE, REQUIREMENT_KINDS_FEATURE, REQUIREMENT_KINDS_V2_FEATURE, PLAN_CHECK_NOT_CHANGING_FEATURE, ENVIRONMENT_RUN_TEST_SERVICES_FEATURE, SETUP_CARRY_OVER_FEATURE, SIGNED_IN_RUNNER_FEATURE, SIGNED_IN_SIGN_UP_FEATURE, WORKER_INVOKE_AUTHORIZATION_SCHEME, WORKFLOW_PULL_REQUEST_UPDATE_WORKER_OUTDATED, AgentXError, errorStatus, modelSelectionFor, redactText, workerInvokeToken, workerInvokeTokenPayload, workflowPublicationContext, workflowPublicationContextDigest, type AgentXErrorCode, type Ec2RuntimeBinding, type WorkerInvocation, type MachineFallback } from "@agentx/contracts";
import { asksForApplicationPlan, asksForCodeAnchors, asksForPlanQuality, asksForProvesTests, asksForRequirementKinds, asksForNewRequirementKinds, asksForDoubtNotChanging, withoutDoubtNotChangingText, asksForSignedInChecks, asksForSignUpSetup, asksForPageMeasures, asksForPageMeasureContainers, asksForPageMeasureGaps, asksForSignedInMeasures, withoutPageMeasuresText, withoutPageMeasureContainersText, withoutPageMeasureGapsText, withoutSignedInMeasuresText, withoutApplicationPlanText, withoutCodeAnchorText, withoutPlanQualityText, withoutProvesTestsText, withoutRequirementKindsText, withoutNewRequirementKindsText, withoutSignedInChecksText, withoutSignUpSetupText } from "./broker-shared.js";
import type { Ec2OutboxRecord } from "./lambda.js";
import { withoutReviewBrowserEvidence, withoutReviewPicturesWhenLarge } from "./ec2-review-browser-evidence.js";
import { MACHINE_GONE_WORDS, type MachineToCheck, type MachineVerifier } from "./machine-check.js";
import type { SessionManager } from "./sessions.js";

/**
 * A refusal in the broker's own, fixed words (a worker that is too old for the step, a binding that is missing): the words are written in this code, so the dispatcher may show them to the people
 * the task belongs to when it gives up. Anything that is not one of these is shown as a fixed sentence with a code (`dispatcher.ts` terminalDispatchError).
 */
export class DeliveryRefusal extends AgentXError {
  constructor(code: AgentXErrorCode, message: string) {
    super(code, message, errorStatus(code));
  }
}
const deliveryRefusal = (code: AgentXErrorCode, message: string): DeliveryRefusal => new DeliveryRefusal(code, message);

/**
 * A delivery that failed for a reason only the worker or the network can state. `message` is fixed words; the text the worker or the network gave (`upstreamText`, bounded here) and the HTTP status the
 * worker answered with are for the dispatcher's log. Never stored where a person can read it.
 */
export class DeliveryFailure extends AgentXError {
  readonly upstreamText: string | undefined;
  private readonly answer: { reason?: unknown; workspaceId?: unknown; generation?: unknown } | undefined;
  constructor(message: string, upstreamText: string | undefined, readonly httpStatus?: number, readonly where?: DeliveryTarget) {
    super("RUNTIME_UNAVAILABLE", message, errorStatus("RUNTIME_UNAVAILABLE"));
    // The text is redacted first and cut after (a cut first can leave half of a secret in view); what is read as the worker's answer is read from the text as it came (a body of 64 KiB at most).
    const received = upstreamText?.slice(0, 65_536);
    this.upstreamText = received === undefined ? undefined : redactText(received).slice(0, 512);
    this.answer = httpStatus === 401 && received !== undefined ? parsedAnswer(received) : undefined;
  }
  /** The fixed word a worker's 401 gives (`worker/src/server.ts` `unauthorized`), when it gave one: `wrong_workspace` says the address belongs to a worker of another workspace, `wrong_generation` to an older or newer machine of this one. */
  get workerReason(): string | undefined {
    const reason = this.answer?.reason;
    return typeof reason === "string" && /^[a-z_]{1,32}$/u.test(reason) ? reason : undefined;
  }
  /** The workspace and generation the refusing worker says are its own (given with those two reasons only), when it said. */
  get workerIdentity(): { workspaceId?: string; generation?: number } {
    const workspaceId = this.answer?.workspaceId;
    const generation = this.answer?.generation;
    return {
      ...(typeof workspaceId === "string" && /^[0-9a-f-]{36}$/iu.test(workspaceId) ? { workspaceId } : {}),
      ...(typeof generation === "number" && Number.isSafeInteger(generation) && generation > 0 ? { generation } : {}),
    };
  }
}

function parsedAnswer(text: string): { reason?: unknown; workspaceId?: unknown; generation?: unknown } | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

/** Where a delivery was sent: the session's address and generation (for the dispatcher's log; never stored where a person reads it). */
export interface DeliveryTarget { privateIp: string; generation: number }

/** The worker's port; its /invocations accepts only KMS-signed tokens (#80). */
const WORKER_PORT = 8080;
/** A token outlives one delivery attempt and nothing more (design in #76). */
const TOKEN_LIFETIME_SECONDS = 60;
export const STARTING_COMPUTE_MESSAGE = "Starting workspace compute";
/**
 * DEC 254zb: what a task is told when its worker runs on the default size instead of the project's chosen one. Fixed words per reason; the size named is the one the worker
 * launched as (its recorded instance type, read from the same table the launch uses), never a literal, and left out when the type is not one of the rows.
 */
export function machineFallbackMessage(reason: MachineFallback, launchedInstanceType?: string): string {
  const size = machineLabelOfInstanceType(launchedInstanceType);
  const words = { "size-unavailable": "The chosen machine size wasn't available, so this task runs on a smaller size" } as const satisfies Record<MachineFallback, string>;
  return `${words[reason]}${size === undefined ? "" : ` (${size})`}.`;
}

/** "MACHINE_GONE": EC2 says the row's machine is not the one at its address (machine-check.ts); nothing was sent, the row is marked lost and the operation already failed with the fixed words. The message is done. */
export type Ec2Delivery = "DELIVERED" | "WAITING_FOR_SESSION" | "WAITING_FOR_TASK_ACCESS" | "MACHINE_GONE";

export interface ProjectSetupSessionPort {
  ensureSession(input: { setupExecutionId: string; subjectId: string; approvalRevision: number; transportCorrelationId: string; binding: Ec2RuntimeBinding; waitingOutboxId: string }):
    Promise<{ ready: true; generation: number; privateIp: string; instanceId?: string | undefined } | { ready: false; generation: number; state: string }>;
}

export interface Ec2DeliveryDependencies {
  sessions: Pick<SessionManager, "ensureSession">;
  binding: (workspaceId: string) => Promise<Ec2RuntimeBinding | undefined>;
  /** Project setup has a separate lease namespace and never calls SessionManager.ensureSession. */
  projectSetupSessions?: ProjectSetupSessionPort;
  /** Reads the registered default binding only after stored setup authority is rechecked. */
  projectSetupBinding?: (input: { setupExecutionId: string; subjectId: string }) => Promise<Ec2RuntimeBinding | undefined>;
  /** KMS Sign, ECDSA_SHA_256 over the message bytes; returns the DER signature. */
  sign: (message: Uint8Array) => Promise<Uint8Array>;
  post: (url: string, init: { authorization: string; body: string }) => Promise<{ status: number; body: string }>;
  /**
   * Asked immediately before every POST (after the token is signed): is the machine at the row's address still the row's machine (machine-check.ts)? `{ ok: false }` means it is gone: nothing is sent,
   * the row is already marked lost, and `failOperation` ends the operation. A rejection (EC2 could not be asked) is a retryable failure of the attempt; nothing was sent.
   */
  verifyMachine: MachineVerifier;
  /** Ends the record's operation for good with these words, as the dispatcher's own terminal transition does (outbox-failure.ts). */
  failOperation: (record: Ec2OutboxRecord, error: string, machine: { markedLost: boolean }) => Promise<void>;
  /** Records a progress event on the operation, once per outbox record. */
  progress: (record: Ec2OutboxRecord, message: string) => Promise<void>;
  /** DEC 254zb: records the machine size note on the operation, once per outbox record. Absent: no note (today). */
  machineNote?: (record: Ec2OutboxRecord, message: string) => Promise<void>;
  /**
   * GET on the worker's /ping; resolves to the invocation features it reports (spec 053), none for a
   * worker built before them. Without it, no optional field is sent.
   */
  workerFeatures?: (url: string) => Promise<readonly string[]>;
  /** Rechecks fresh PEOPLE authority after compute is ready, immediately before signing and POST. */
  guardTaskDispatch?: (record: Ec2OutboxRecord, context?: { remainingTimeMs: () => number }) => Promise<"ALLOWED" | "PARKED">;
  /** Rechecks stored project setup authority independently from feature-task access. */
  guardProjectSetupDispatch?: (record: Ec2OutboxRecord, context?: { remainingTimeMs: () => number }) => Promise<"ALLOWED" | "PARKED">;
  remainingTimeMs?: () => number;
  now?: () => number;
}

/**
 * Delivers one ec2-ebs invocation (flows 1 to 3 in #76). When the workspace's session is not ready,
 * ensureSession starts it and parks the outbox record, and this returns WAITING_FOR_SESSION: the
 * caller acknowledges the message without using a retry attempt, and markReady re-queues it.
 */
export function createEc2Delivery(dependencies: Ec2DeliveryDependencies) {
  return async (record: Ec2OutboxRecord, invocation: WorkerInvocation, context?: { remainingTimeMs: () => number }): Promise<Ec2Delivery> => {
    const remainingTimeMs = context?.remainingTimeMs ?? dependencies.remainingTimeMs;
    // D1-2 (pre-review S1): a record queued by the retired old workflow engine's internal E2E warm-up (it carries the readiness marker) "must never reach the worker"; the marker is no longer judged here, and `resume` is an
    // ordinary worker invocation now, so such a record still in flight at deploy is refused rather than sent on as a real resume.
    if (record.workflowE2EReadiness !== undefined) throw deliveryRefusal("CALLBACK_FORBIDDEN", "the internal E2E readiness operation is retired and cannot be delivered");
    const guardCurrentAuthority = async () => {
      if (invocation.kind === "project-setup-smoke") {
        if (dependencies.guardProjectSetupDispatch === undefined) throw deliveryRefusal("RUNTIME_UNAVAILABLE", "project setup smoke authority is not configured");
        return dependencies.guardProjectSetupDispatch(record, remainingTimeMs === undefined ? undefined : { remainingTimeMs });
      }
      return dependencies.guardTaskDispatch?.(record, remainingTimeMs === undefined ? undefined : { remainingTimeMs });
    };
    if (invocation.kind === "project-setup-smoke" && await guardCurrentAuthority() === "PARKED") return "WAITING_FOR_TASK_ACCESS";
    let binding: Ec2RuntimeBinding | undefined;
    let session: { ready: true; generation: number; privateIp: string; instanceId?: string | undefined; subnetId?: string | undefined; instanceType?: string | undefined; machineFallback?: MachineFallback } | { ready: false; generation: number; state: string };
    if (invocation.kind === "project-setup-smoke") {
      if (dependencies.projectSetupSessions === undefined || dependencies.projectSetupBinding === undefined) {
        throw deliveryRefusal("RUNTIME_UNAVAILABLE", "project setup session transport is not configured");
      }
      binding = await dependencies.projectSetupBinding({ setupExecutionId: invocation.payload.setupExecutionId, subjectId: invocation.payload.subjectId });
      if (binding === undefined) throw deliveryRefusal("RUNTIME_UNAVAILABLE", "approved project setup default runtime binding is unavailable");
      session = await dependencies.projectSetupSessions.ensureSession({
        setupExecutionId: invocation.payload.setupExecutionId, subjectId: invocation.payload.subjectId,
        approvalRevision: invocation.payload.approvalRevision,
        transportCorrelationId: invocation.payload.transportCorrelationId, binding, waitingOutboxId: record.id,
      });
    } else {
      binding = await dependencies.binding(record.workspaceId);
      if (binding === undefined) throw deliveryRefusal("CONFIG_INVALID", `workspace ${record.workspaceId} has no ec2-ebs runtime binding`);
      session = await dependencies.sessions.ensureSession({ workspaceId: record.workspaceId, binding, waitingOutboxId: record.id });
    }
    if (!session.ready) {
      if (invocation.kind !== "project-setup-smoke") await dependencies.progress(record, STARTING_COMPUTE_MESSAGE);
      return "WAITING_FOR_SESSION";
    }
    // DEC 254zb: a task step whose worker runs on the default size instead of its project's choice says so (fixed words; a note that cannot be written never stops the step).
    if (invocation.kind === "task" && session.machineFallback !== undefined && dependencies.machineNote !== undefined) {
      await dependencies.machineNote(record, machineFallbackMessage(session.machineFallback, session.instanceType)).catch(() => undefined);
    }
    if (await guardCurrentAuthority() === "PARKED") return "WAITING_FOR_TASK_ACCESS";
    const sent = await forWorker(invocation, `http://${session.privateIp}:${WORKER_PORT}/ping`, dependencies.workerFeatures);
    if (await guardCurrentAuthority() === "PARKED") return "WAITING_FOR_TASK_ACCESS";
    const payload = workerInvokeTokenPayload({
      workspaceId: record.workspaceId,
      generation: session.generation,
      operationId: invocation.operationId,
      fence: invocation.fence,
      expiresAt: Math.floor((dependencies.now?.() ?? Date.now()) / 1_000) + TOKEN_LIFETIME_SECONDS,
      ...(invocation.kind === "project-setup-smoke" ? { purpose: "PROJECT_SETUP" as const,
        setupExecutionId: invocation.payload.setupExecutionId, setupSubjectId: invocation.payload.subjectId,
        setupApprovalRevision: invocation.payload.approvalRevision } : { purpose: "WORKSPACE" as const,
        ...(invocation.kind === "publish" && invocation.payload.publicationMode !== undefined
          ? { publicationMode: invocation.payload.publicationMode,
            publicationContextDigest: invocation.payload.publicationContextDigest } : {}) }),
    });
    const signature = await dependencies.sign(Buffer.from(payload, "ascii"));
    // Signing may cross an authority revocation boundary. Recheck setup approval immediately before
    // the transport side effect; the opaque worker correlation is not durable setup authority.
    if (invocation.kind === "project-setup-smoke" && await guardCurrentAuthority() === "PARKED") return "WAITING_FOR_TASK_ACCESS";
    // WORKER-DELIVERY-IDENTITY (b-plus): the last thing before the bytes leave. A machine that is not the row's gets nothing, and no retry goes to its address.
    const verdict = await dependencies.verifyMachine(machineToCheck(invocation, record.workspaceId, session, binding));
    if (!verdict.ok) {
      await dependencies.failOperation(record, MACHINE_GONE_WORDS, { markedLost: verdict.markedLost });
      return "MACHINE_GONE";
    }
    const response = await dependencies.post(`http://${session.privateIp}:${WORKER_PORT}/invocations`, {
      authorization: `${WORKER_INVOKE_AUTHORIZATION_SCHEME} ${workerInvokeToken(payload, signature)}`,
      body: JSON.stringify(sent),
    });
    if (response.status >= 300) {
      // The worker's own words go to the dispatcher's log, never into the message: the message is what the task's people can read once the dispatch is given up.
      throw new DeliveryFailure(`EC2 worker returned HTTP ${response.status}`, response.body, response.status, { privateIp: session.privateIp, generation: session.generation });
    }
    return "DELIVERED";
  };
}

/** The row's machine as the check names it. A project setup row is the shared setup runtime: it carries the instance of its runtime catalog row when that was registered with one (machine-check.ts). */
function machineToCheck(invocation: WorkerInvocation, workspaceId: string, session: { generation: number; privateIp: string; instanceId?: string | undefined; subnetId?: string | undefined }, binding: Ec2RuntimeBinding | undefined): MachineToCheck {
  const base = { workspaceId, generation: session.generation, instanceId: session.instanceId, privateIp: session.privateIp };
  // A setup run's subnets are its runtime binding's (the digest the setup session was admitted under); a workspace's is the subnet its own session was placed in (the project's binding may have changed since).
  return invocation.kind === "project-setup-smoke"
    ? { ...base, kind: "project-setup", setupExecutionId: invocation.payload.setupExecutionId, subnetIds: (binding?.subnets ?? []).map((subnet) => subnet.subnetId) }
    : { ...base, kind: "workspace", subnetIds: session.subnetId === undefined ? [] : [session.subnetId] };
}

/**
 * Spec 053: the invocation as the worker can parse it. Worker payloads are strict and a running
 * worker keeps its image after a release (or after a worker-image rollback), so a thinking level goes
 * only to a worker whose /ping lists it. A task's level is dropped and the worker runs at its own
 * default level. Prepare, publish and maintain carry the whole stored project definition, whose
 * models carry levels the worker does not use there, so those are stripped. Spec 051: a task's
 * readiness goes only to a worker whose /ping lists "task.readiness"; one built before spec 051 has no
 * verification at all, so it neither checks nor reports (it is a new worker under an old broker, which sends no
 * readiness, that checks the agent's own test commands), and a publication's reportChecks goes only to one whose /ping lists
 * "publish.reportChecks". A review's workflowReviewChecks goes only to one whose /ping lists "task.workflowReviewChecks";
 * an older one reviews without being told which checks ran, and its workflowReviewPlan goes only to one whose /ping lists
 * "task.workflowReviewPlan"; an older one reviews without seeing the approved plan, and its workflowReviewFeedback goes only to one whose
 * /ping lists "task.workflowReviewFeedback"; an older one judges a feedback fix against the plan alone. The retry note goes only to one whose /ping lists "task.workflowReviewNote"; older workers review without it. A planning run's workflowPhase and planFormat go only to one whose /ping lists
 * "task.structuredPlans"; an older one plans without checking the answer's format. A planning run's workflowE2EPlanVersion (the schema-v2 application plan)
 * goes only to one whose /ping lists "task.workflowE2EApplicationPlan"; an older one is sent the portable-only prompt, and its review plan without a v2 intent. A planning prompt asks for anchor lines on
 * code citations only on one whose /ping lists "task.codeAnchors"; for an older one that text is left out of the prompt. The invoke token signs the operation, not the payload, so
 * dropping a field leaves it valid. A ping that fails fails the attempt: the worker journals a hash of
 * the whole invocation, so a retry must send what the first attempt would have, and a blip must not
 * run a capable worker at the default level.
 */
async function forWorker(
  invocation: WorkerInvocation,
  pingUrl: string,
  workerFeatures: Ec2DeliveryDependencies["workerFeatures"],
): Promise<WorkerInvocation> {
  // The CLI's stored model check results (`lastCheck`) are not for workers, and a worker built before them refuses the whole invocation for an unknown key: they never go out.
  return forWorkerFeatures(withoutLastCheck(invocation), pingUrl, workerFeatures);
}

/** The review's retry note, then its request, check summary and earlier findings, dropped for a worker that does not parse them (it reviews the change as before); `omitted` names each drop for the log. */
function withoutReviewText(invocation: WorkerInvocation, features: readonly string[]): { invocation: WorkerInvocation; omitted: string[] } {
  const noteless = withoutReviewNote(invocation, features);
  const untiered = withoutSecurityTier(noteless, features);
  const unpaged = withoutReviewBrowserEvidence(untiered, features);
  const contextless = withoutReviewContext(unpaged, features);
  const unpictured = withoutReviewPicturesWhenLarge(contextless);
  return {
    invocation: unpictured,
    omitted: [...(noteless === invocation ? [] : ["dispatch.review_note_omitted"]), ...(untiered === noteless ? [] : ["dispatch.security_tier_omitted"]), ...(unpaged === untiered ? [] : ["dispatch.review_browser_evidence_omitted"]), ...(contextless === unpaged ? [] : ["dispatch.review_context_omitted"]), ...(unpictured === contextless ? [] : ["dispatch.review_pictures_omitted"])],
  };
}

/** The review context without the security review's tier, for a worker that does not parse it (its strict schema refuses the field): it runs the one security review it always did. A context that held only the tier goes. */
function withoutSecurityTier(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewContext?.securityTier === undefined || features.includes("task.workflowSecurityTier.v1")) return invocation;
  const { securityTier: _securityTier, ...context } = invocation.payload.workflowReviewContext;
  void _securityTier;
  const payload = { ...invocation.payload };
  if (Object.keys(context).length === 0) delete payload.workflowReviewContext;
  else payload.workflowReviewContext = context;
  return { ...invocation, payload };
}

/** A review without the request, the check summary and the earlier findings, for a worker that does not parse them: it reviews the change as before. */
function withoutReviewContext(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewContext === undefined || features.includes("task.workflowReviewContext.v1")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowReviewContext;
  return { ...invocation, payload };
}

async function forWorkerFeatures(
  invocation: WorkerInvocation,
  pingUrl: string,
  workerFeatures: Ec2DeliveryDependencies["workerFeatures"],
): Promise<WorkerInvocation> {
  const requestedThinkingLevel = carriedThinkingLevel(invocation);
  const carriesReadiness = invocation.kind === "task" && invocation.payload.readiness !== undefined;
  const carriesReviewChecks = invocation.kind === "task" && (invocation.payload.workflowReviewChecks !== undefined || invocation.payload.workflowReviewPlan !== undefined
    || invocation.payload.workflowReviewFeedback !== undefined || invocation.payload.workflowReviewNote !== undefined || invocation.payload.workflowReviewContext !== undefined);
  const carriesApprovedPlan = invocation.kind === "task" && invocation.payload.workflowApprovedPlan !== undefined;
  const carriesWorkflowMode = invocation.kind === "task" && invocation.payload.workflowMode !== undefined;
  const carriesFeedbackReview = invocation.kind === "task" && invocation.payload.workflowMode === "FEEDBACK_REVIEW";
  const carriesFeedbackApproval = invocation.kind === "task" && invocation.payload.workflowFeedbackApproval !== undefined;
  const carriesWorkflowDependencies = invocation.kind === "task" && invocation.payload.workflowDependencies !== undefined;
  const carriesWorkflowBase = invocation.kind === "task" && invocation.payload.workflowBase !== undefined;
  const carriesStructuredPlans = invocation.kind === "task" && (invocation.payload.workflowPhase !== undefined || invocation.payload.planFormat !== undefined);
  const carriesCodeAnchors = invocation.kind === "task" && asksForCodeAnchors(invocation.payload.prompt);
  const carriesPlanQuality = invocation.kind === "task" && asksForPlanQuality(invocation.payload.prompt);
  const carriesApplicationPlans = invocation.kind === "task" && (invocation.payload.workflowE2EPlanVersion !== undefined || asksForApplicationPlan(invocation.payload.prompt)
    || invocation.payload.workflowReviewPlan?.e2eIntent?.schemaVersion === 2);
  const carriesReportChecks = invocation.kind === "publish" && invocation.payload.reportChecks !== undefined;
  const carriesCandidateTree = invocation.kind === "publish" && invocation.payload.candidateTreeSha !== undefined;
  const carriesPublicationMode = invocation.kind === "publish" && invocation.payload.publicationMode !== undefined;
  const carriesPublicationContextDigest = invocation.kind === "publish" && invocation.payload.publicationContextDigest !== undefined;
  const carriesPublishBase = invocation.kind === "publish" && invocation.payload.workflowBaseCommit !== undefined;
  const carriesPullRequestUpdate = invocation.kind === "maintain" && invocation.payload.workflowCandidateTreeSha !== undefined;
  const carriesChatGpt = invocation.kind === "task" && invocation.payload.chatgpt !== undefined;
  const carriesProjectSetupSmoke = invocation.kind === "project-setup-smoke";
  if (requestedThinkingLevel === undefined && !carriesChatGpt && !carriesReadiness && !carriesReviewChecks && !carriesApprovedPlan && !carriesWorkflowMode && !carriesWorkflowBase && !carriesStructuredPlans && !carriesCodeAnchors && !carriesPlanQuality && !carriesApplicationPlans && !carriesReportChecks && !carriesCandidateTree && !carriesPublicationMode && !carriesPublishBase && !carriesPullRequestUpdate && !carriesWorkflowDependencies && !carriesProjectSetupSmoke) return invocation;
  let features: readonly string[] = [];
  if (workerFeatures !== undefined) {
    try {
      features = await workerFeatures(pingUrl);
    } catch (error) {
      throw new DeliveryFailure("could not ask the EC2 worker which invocation fields it parses", error instanceof Error ? error.message : String(error));
    }
  }
  if (carriesWorkflowMode && !features.includes("task.workflowMode")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "Rovara workflow mode requires a compatible worker that advertises the read-only tool boundary");
  }
  if (invocation.kind === "task" && invocation.payload.workflowMode === "REVIEW" && !features.includes("task.workflowReview")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "independent workflow review requires a compatible worker");
  }
  if (invocation.kind === "task" && invocation.payload.workflowMode === "CHECKS" && !features.includes("task.workflowChecks")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "verification retry requires a compatible worker that runs checks without code-editing tools");
  }
  if (carriesFeedbackReview && !features.includes("task.workflowFeedbackReview")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "PR feedback critic requires a compatible worker");
  }
  if (carriesFeedbackApproval && !features.includes("task.workflowFeedbackApproval")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "feedback approval requires a compatible worker");
  }
  if (carriesWorkflowDependencies && !features.includes("task.workflowDependencies")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "ordered work requires a compatible worker that advertises task.workflowDependencies");
  }
  if (carriesProjectSetupSmoke && !features.includes("project.setupSmoke")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "project setup smoke requires a worker that implements project.setupSmoke");
  }
  // The pinned base decides what reviewers judge and whether a finding blocks, so it is never dropped.
  if (carriesWorkflowBase && !features.includes("task.workflowBase")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "workflow reviews need a worker that receives the task's pinned base commit");
  }
  // The checked tree binds the publication to what passed checks and reviews, so it is never dropped either.
  if (carriesCandidateTree && !features.includes("publish.candidateTree")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "publishing the checked code needs a worker that publishes exactly the checked tree");
  }
  if (carriesPublicationMode && !features.includes("publish.mode")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "publishing a workflow candidate needs a worker that authenticates the broker-selected publication mode");
  }
  if (carriesPublicationMode && !features.includes("publish.contextDigest")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "publishing a workflow candidate needs a worker that authenticates its complete publication context");
  }
  if (carriesPublicationContextDigest !== carriesPublicationMode) {
    throw deliveryRefusal("CONFIG_INVALID", "workflow publication context digest is missing or unexpected");
  }
  if (invocation.kind === "publish" && carriesPublicationMode) {
    const context = workflowPublicationContext(invocation);
    if (context === undefined || workflowPublicationContextDigest(context) !== invocation.payload.publicationContextDigest) {
      throw deliveryRefusal("CONFIG_INVALID", "stored workflow publication context does not match its invocation");
    }
  }
  // The pinned base is the published commit's parent, which the broker checks on GitHub, so it is never dropped either.
  if (carriesPublishBase && !features.includes("publish.workflowBase")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", "publishing the checked code needs a worker that builds it on the task's pinned base commit");
  }
  // A reviewed fix is pushed only as exactly its reviewed tree; an older worker would push the workspace as it is, so it gets nothing.
  if (carriesPullRequestUpdate && !features.includes("task.workflowPullRequestUpdate")) {
    throw deliveryRefusal("RUNTIME_UNAVAILABLE", WORKFLOW_PULL_REQUEST_UPDATE_WORKER_OUTDATED);
  }
  const reason = workerFeatures === undefined ? "no-probe" : "worker-lacks-feature";
  const leveled = withoutUnparsedFields(invocation, features);
  if (leveled !== invocation) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.thinking_level_omitted",
      reason,
      requestedThinkingLevel,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  // #341: an older worker cannot fetch a ChatGPT token, so its task runs on the default model it also carries.
  const unsupportedChatGpt = carriesChatGpt && !features.includes("model.chatgpt");
  if (unsupportedChatGpt) {
    console.log(JSON.stringify({ component: "dispatcher", event: "dispatch.chatgpt_omitted", reason, operationId: invocation.operationId, workspaceId: invocation.workspaceId }));
  }
  const checked = withoutReadiness(unsupportedChatGpt ? withoutChatGpt(leveled) : leveled, features);
  if (checked !== leveled) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.readiness_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const reported = withoutReportChecks(checked, features);
  if (reported !== checked) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.report_checks_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const phased = withoutStructuredPlans(reported, features);
  if (phased !== reported) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.structured_plans_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const withChecks = withoutReviewChecks(phased, features);
  if (withChecks !== phased) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.review_checks_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const withPlan = withoutReviewPlan(withChecks, features);
  if (withPlan !== withChecks) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.review_plan_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const withKeptPlan = withoutApprovedPlan(withPlan, features);
  if (withKeptPlan !== withPlan) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.approved_plan_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const withFeedback = withoutReviewFeedback(withKeptPlan, features);
  if (withFeedback !== withKeptPlan) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.review_feedback_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  // The owner's retry note and the request, check summary and earlier findings go only to a worker that parses them; each one dropped is said in the log.
  const { invocation: withContext, omitted: reviewTextOmitted } = withoutReviewText(withFeedback, features);
  for (const event of reviewTextOmitted) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event,
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const anchored = withoutCodeAnchors(withContext, features);
  if (anchored !== withContext) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.code_anchors_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  const planned = withoutApplicationPlans(anchored, features);
  if (planned !== anchored) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.application_plan_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  // Rung 3: the signed-in checks guidance goes only to a worker that has a real signed-in runner (`task.signedInRunner.v1`); any other would keep every signed-in row "Couldn't check".
  const unsigned = withoutDoubtNotChanging(withoutNewRequirementKinds(withoutRequirementKinds(withoutProvesTests(withoutSignUpSetup(withoutSignedInChecks(withoutSignedInMeasures(withoutPageMeasureGaps(withoutPageMeasureContainers(withoutPageMeasures(planned, features), features), features), features), features), features), features), features), features), features);
  const qualified = withoutPlanQuality(unsigned, features);
  if (qualified !== unsigned) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.plan_quality_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  // M1.3 Task 3.7b: the request to export the unchanged code is only for a worker that can; an older one runs the coding without it (a baseline never stops the coding), and the
  // baseline then says it could not be checked.
  const baselineTrimmed = withoutBaselineSource(qualified, features);
  // T7b: a planning run's request to export the unchanged code (to ground the plan) goes only to a worker that can, and only while the run still negotiates the application plan the
  // request depends on (a worker that does not parse that plan has it removed above, and the schema refuses the request without it).
  const sent = withoutGroundingSource(baselineTrimmed, features);
  if (sent !== baselineTrimmed) {
    console.log(JSON.stringify({ component: "dispatcher", event: "dispatch.grounding_source_omitted", operationId: invocation.operationId, workspaceId: invocation.workspaceId }));
  }
  if (baselineTrimmed !== qualified) {
    console.log(JSON.stringify({
      component: "dispatcher",
      event: "dispatch.baseline_source_omitted",
      reason,
      operationId: invocation.operationId,
      workspaceId: invocation.workspaceId,
    }));
  }
  return withoutEnvironmentTestServices(withoutSetupCarryOver(sent, features, reason), features, reason);
}

/**
 * GET READY LOCAL AWS: a Get ready run's services plan (`setupAgent.environmentRun.testServices`) goes only to a worker whose /ping lists "task.environmentRun.testServices.v1"; an older worker's strict payload would refuse the
 * field, so it is sent the run without it and runs every check as it always did (the plan only adds a way to run a test check; dropping it changes no limit and no rule).
 */
export function withoutEnvironmentTestServices(invocation: WorkerInvocation, features: readonly string[], reason: string): WorkerInvocation {
  const run = invocation.kind === "task" ? invocation.payload.setupAgent?.environmentRun : undefined;
  if (invocation.kind !== "task" || run?.testServices === undefined || features.includes(ENVIRONMENT_RUN_TEST_SERVICES_FEATURE)) return invocation;
  const { testServices: _testServices, ...environmentRun } = run;
  void _testServices;
  logGuidanceOmitted("dispatch.environment_test_services_omitted", invocation, reason);
  return { ...invocation, payload: { ...invocation.payload, setupAgent: { ...invocation.payload.setupAgent!, environmentRun } } };
}

/**
 * DEC 254zzz431: a setup re-run's carry-over (`setupAgent.carryOver`) goes only to a worker whose /ping lists "task.setupAgent.carryOver.v1"; an older worker's strict payload would refuse the field, so it is sent the
 * run without it and starts as it always did. The carry-over only informs the agent, so dropping it changes no limit and no rule.
 */
function withoutSetupCarryOver(invocation: WorkerInvocation, features: readonly string[], reason: string): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.setupAgent?.carryOver === undefined || features.includes(SETUP_CARRY_OVER_FEATURE)) return invocation;
  const { carryOver: _carryOver, ...setupAgent } = invocation.payload.setupAgent;
  void _carryOver;
  console.log(JSON.stringify({ component: "dispatcher", event: "dispatch.setup_carry_over_omitted", reason, operationId: invocation.operationId, workspaceId: invocation.workspaceId }));
  return { ...invocation, payload: { ...invocation.payload, setupAgent } };
}

/** A coding run without the request to export the unchanged code, for a worker that does not list "task.workflowE2EBaselineSource": it would reject the field. The export reads the repository alone, so this feature is not withheld with the executor image. */
function withoutBaselineSource(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowE2EBaselineSource === undefined || features.includes("task.workflowE2EBaselineSource")) return invocation;
  const { workflowE2EBaselineSource: _request, ...payload } = invocation.payload;
  void _request;
  return { ...invocation, payload };
}

/** A planning run without the request to export the unchanged code for grounding, for a worker that does not list the grounding feature or whose run no longer negotiates the application plan. */
function withoutGroundingSource(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowE2EGroundingSource === undefined) return invocation;
  if (features.includes(GROUNDING_CHECKS_FEATURE) && invocation.payload.workflowE2EPlanVersion === 2) return invocation;
  const { workflowE2EGroundingSource: _request, ...payload } = invocation.payload;
  void _request;
  return { ...invocation, payload };
}

/** A planning prompt that does not ask for anchor lines, for a worker that does not parse them: it would reject a plan that carried one. */
function withoutCodeAnchors(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForCodeAnchors(invocation.payload.prompt) || features.includes("task.codeAnchors")) return invocation;
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutCodeAnchorText(invocation.payload.prompt) } };
}

/** The one log line of a run sent without a guidance or a field its worker cannot take: ids only (and the fixed reason word where the caller has one). */
function logGuidanceOmitted(event: "dispatch.signed_in_checks_omitted" | "dispatch.sign_up_setup_omitted" | "dispatch.page_measures_omitted" | "dispatch.page_measure_containers_omitted" | "dispatch.page_measure_gaps_omitted" | "dispatch.signed_in_measures_omitted" | "dispatch.environment_test_services_omitted", invocation: WorkerInvocation, reason?: string): void {
  console.log(JSON.stringify({ component: "dispatcher", event, ...(reason === undefined ? {} : { reason }), operationId: invocation.operationId, workspaceId: invocation.workspaceId }));
}

/** A planning prompt without the signed-in checks guidance, for a worker that does not list a signed-in runner. */
function withoutSignedInChecks(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForSignedInChecks(invocation.payload.prompt) || features.includes(SIGNED_IN_RUNNER_FEATURE)) return invocation;
  logGuidanceOmitted("dispatch.signed_in_checks_omitted", invocation);
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutSignedInChecksText(invocation.payload.prompt) } };
}

/** BV: a planning prompt without the measure checks guidance, for a worker that does not list `task.browserEvidenceMeasures.v1` (its executor cannot read them, or its plan parser predates them). */
function withoutPageMeasures(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForPageMeasures(invocation.payload.prompt) || features.includes(PAGE_MEASURES_FEATURE)) return invocation;
  logGuidanceOmitted("dispatch.page_measures_omitted", invocation);
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutPageMeasuresText(invocation.payload.prompt) } };
}

/**
 * LOC: a planning prompt (or a plan check's) without the container locator, for a worker that does not list `task.browserEvidenceMeasureContainers.v1` (its executor image cannot resolve one, or its plan parser predates it). The
 * plan check then keeps to its note (no locator reaches the panel today; the requirement reads Not proven).
 */
function withoutPageMeasureContainers(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForPageMeasureContainers(invocation.payload.prompt) || features.includes(PAGE_MEASURE_CONTAINERS_FEATURE)) return invocation;
  logGuidanceOmitted("dispatch.page_measure_containers_omitted", invocation);
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutPageMeasureContainersText(invocation.payload.prompt) } };
}

/** GAP: a planning prompt (or a plan check's) without the distance measure, for a worker that does not list `task.browserEvidenceMeasureGaps.v1` (its executor image cannot judge one, or its plan parser predates it). */
function withoutPageMeasureGaps(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForPageMeasureGaps(invocation.payload.prompt) || features.includes(PAGE_MEASURE_GAPS_FEATURE)) return invocation;
  logGuidanceOmitted("dispatch.page_measure_gaps_omitted", invocation);
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutPageMeasureGapsText(invocation.payload.prompt) } };
}

/** BVW2: a planning prompt without the signed-in measure checks guidance, for a worker that does not list `task.signedInMeasures.v1` (its runner or executor cannot read them, or its plan parser predates them). */
function withoutSignedInMeasures(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForSignedInMeasures(invocation.payload.prompt) || features.includes(SIGNED_IN_MEASURES_FEATURE)) return invocation;
  logGuidanceOmitted("dispatch.signed_in_measures_omitted", invocation);
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutSignedInMeasuresText(invocation.payload.prompt) } };
}

/** A planning prompt without the sign-up setup guidance, for a worker whose signed-in runner does not list `task.signedInSignUp.v1`: its strict parser would refuse a plan that carried `signUpSetup`. */
function withoutSignUpSetup(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForSignUpSetup(invocation.payload.prompt) || features.includes(SIGNED_IN_SIGN_UP_FEATURE)) return invocation;
  logGuidanceOmitted("dispatch.sign_up_setup_omitted", invocation);
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutSignUpSetupText(invocation.payload.prompt) } };
}

/** A planning prompt without the per-test links (`provesTests`), for a worker that does not list "task.provesTests.v1": its strict plan parser would refuse a plan that carried them. The plan is then read from the whole check, as before. */
function withoutProvesTests(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForProvesTests(invocation.payload.prompt) || features.includes(PROVES_TESTS_FEATURE)) return invocation;
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutProvesTestsText(invocation.payload.prompt) } };
}

/** A planning prompt without the requirement kinds, for a worker that does not list "task.requirementKinds.v1": its strict plan parser would refuse a claim that carried `kind`. Its rows keep the word reading, as before. */
function withoutRequirementKinds(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForRequirementKinds(invocation.payload.prompt) || features.includes(REQUIREMENT_KINDS_FEATURE)) return invocation;
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutRequirementKindsText(invocation.payload.prompt) } };
}

/** A planning prompt without the run-inclusion and placement kinds, for a worker that does not list "task.requirementKinds.v2": its plan parser would refuse a claim that carried one. Those rows keep their other reading, as before. */
function withoutNewRequirementKinds(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForNewRequirementKinds(invocation.payload.prompt) || features.includes(REQUIREMENT_KINDS_V2_FEATURE)) return invocation;
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutNewRequirementKindsText(invocation.payload.prompt) } };
}

/** A plan check's prompt without the ids of the "Not changing" items, for a worker that does not list "task.planCheckNotChanging.v1": its answer tool would refuse them. */
function withoutDoubtNotChanging(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForDoubtNotChanging(invocation.payload.prompt) || features.includes(PLAN_CHECK_NOT_CHANGING_FEATURE)) return invocation;
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutDoubtNotChangingText(invocation.payload.prompt) } };
}

/** A planning prompt without the plan quality guidance, for a worker that does not list the plan-quality feature: it would reject a plan that carried the members the guidance names. */
function withoutPlanQuality(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || !asksForPlanQuality(invocation.payload.prompt) || features.includes(PLAN_DRY_RUN_FEATURE)) return invocation;
  return { ...invocation, payload: { ...invocation.payload, prompt: withoutPlanQualityText(invocation.payload.prompt) } };
}

/**
 * A worker that does not list "task.workflowE2EApplicationPlan" parses only the portable schemaVersion 1 intent, so it is never handed a version 2
 * one: a planning run is sent the portable-only prompt without the plan version, and a review's approved plan without its (version 2) E2E intent.
 * The edit is deterministic, so a retry sends what the first attempt did.
 */
function withoutApplicationPlans(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || features.includes("task.workflowE2EApplicationPlan")) return invocation;
  const payload = { ...invocation.payload };
  let changed = false;
  if (payload.workflowE2EPlanVersion !== undefined) {
    delete payload.workflowE2EPlanVersion;
    changed = true;
  }
  const prompt = withoutApplicationPlanText(payload.prompt);
  if (prompt !== payload.prompt) {
    payload.prompt = prompt;
    changed = true;
  }
  if (payload.workflowReviewPlan?.e2eIntent?.schemaVersion === 2) {
    const { e2eIntent: _applicationIntent, ...plan } = payload.workflowReviewPlan;
    void _applicationIntent;
    payload.workflowReviewPlan = plan;
    changed = true;
  }
  return changed ? { ...invocation, payload } : invocation;
}

/** A planning run without the kind and format of plan it writes, for a worker that does not parse them; it plans without checking the answer's format. */
function withoutStructuredPlans(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || (invocation.payload.workflowPhase === undefined && invocation.payload.planFormat === undefined) || features.includes("task.structuredPlans")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowPhase;
  delete payload.planFormat;
  return { ...invocation, payload };
}

/**
 * A review without the note of which checks ran, for a worker that does not parse it. The note only informs the
 * reviewers' prompt; such a worker reviews the same change as before, without being told which checks ran.
 */
function withoutReviewChecks(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewChecks === undefined || features.includes("task.workflowReviewChecks")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowReviewChecks;
  return { ...invocation, payload };
}

/**
 * A coding run without the approved plan it keeps through compaction, for a worker that does not parse it. Such a worker's conversation summaries carry no plan, as before.
 */
function withoutApprovedPlan(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowApprovedPlan === undefined || features.includes("task.workflowApprovedPlan.v1")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowApprovedPlan;
  return { ...invocation, payload };
}

/**
 * A review without the approved plan, for a worker that does not parse it. The plan only informs the reviewers'
 * prompt; such a worker reviews the same change as before, without seeing the plan.
 */
function withoutReviewPlan(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewPlan === undefined || features.includes("task.workflowReviewPlan")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowReviewPlan;
  return { ...invocation, payload };
}

/**
 * A review without the owner's approved PR feedback, for a worker that does not parse it. It only informs the reviewers'
 * prompt; such a worker reviews the same change as before, judging it against the plan alone.
 */
function withoutReviewFeedback(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewFeedback === undefined || features.includes("task.workflowReviewFeedback")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowReviewFeedback;
  return { ...invocation, payload };
}

/** A review without the owner's retry note for a worker that does not parse it; its review remains unchanged. */
function withoutReviewNote(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.workflowReviewNote === undefined || features.includes("task.workflowReviewNote")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.workflowReviewNote;
  return { ...invocation, payload };
}

/**
 * A publication without reportChecks, for a worker that does not parse it (spec 051, D-7). Such a worker refuses a
 * failing readiness check, as before, and reports no checks, so the broker opens the pull request as it did.
 */
function withoutReportChecks(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "publish" || invocation.payload.reportChecks === undefined || features.includes("publish.reportChecks")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.reportChecks;
  return { ...invocation, payload };
}

/** A task without its ChatGPT plan, for a worker that cannot use one (#341). */
function withoutChatGpt(invocation: WorkerInvocation): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.chatgpt === undefined) return invocation;
  const payload = { ...invocation.payload };
  delete payload.chatgpt;
  return { ...invocation, payload };
}

/** A task without its readiness, for a worker that does not parse it (spec 051). */
function withoutReadiness(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind !== "task" || invocation.payload.readiness === undefined || features.includes("task.readiness")) return invocation;
  const payload = { ...invocation.payload };
  delete payload.readiness;
  return { ...invocation, payload };
}

/** The first thinking level the invocation carries: a task's model, or a project definition's models. */
function carriedThinkingLevel(invocation: WorkerInvocation): string | undefined {
  if (invocation.kind === "task") return invocation.payload.model?.thinkingLevel;
  if (!carriesProject(invocation)) return undefined;
  const models = invocation.payload.project.models;
  if (models === undefined) return undefined;
  return [models.default, ...models.approved].find((model) => model.thinkingLevel !== undefined)?.thinkingLevel;
}

function withoutUnparsedFields(invocation: WorkerInvocation, features: readonly string[]): WorkerInvocation {
  if (invocation.kind === "task") {
    if (invocation.payload.model === undefined) return invocation;
    const model = modelSelectionFor(invocation.payload.model, features);
    return model === invocation.payload.model ? invocation : { ...invocation, payload: { ...invocation.payload, model } };
  }
  if (!carriesProject(invocation) || features.includes("model.thinkingLevel")) return invocation;
  const models = invocation.payload.project.models;
  if (models === undefined) return invocation;
  const project = { ...invocation.payload.project, models: { default: withoutLevel(models.default), approved: models.approved.map(withoutLevel) } };
  // Identical branches so each keeps its own payload type within the discriminated union.
  if (invocation.kind === "prepare") return { ...invocation, payload: { ...invocation.payload, project } };
  if (invocation.kind === "publish") return { ...invocation, payload: { ...invocation.payload, project } };
  return { ...invocation, payload: { ...invocation.payload, project } };
}

/** The same invocation with every project model's stored check result dropped (and the very object back when it carries none). */
function withoutLastCheck(invocation: WorkerInvocation): WorkerInvocation {
  if (!carriesProject(invocation)) return invocation;
  const models = invocation.payload.project.models;
  if (models === undefined || ![models.default, ...models.approved].some((model) => model.lastCheck !== undefined)) return invocation;
  const strip = <Model extends { lastCheck?: unknown }>(model: Model): Omit<Model, "lastCheck"> => { const rest: Model = { ...model }; delete rest.lastCheck; return rest; };
  const project = { ...invocation.payload.project, models: { default: strip(models.default), approved: models.approved.map(strip) } };
  if (invocation.kind === "prepare") return { ...invocation, payload: { ...invocation.payload, project } };
  if (invocation.kind === "publish") return { ...invocation, payload: { ...invocation.payload, project } };
  return { ...invocation, payload: { ...invocation.payload, project } };
}

/** Prepare, publish and maintain carry the whole stored project definition; cancel, resume and close carry none. */
function carriesProject(invocation: WorkerInvocation): invocation is Extract<WorkerInvocation, { kind: "prepare" | "publish" | "maintain" }> {
  return invocation.kind === "prepare" || invocation.kind === "publish" || invocation.kind === "maintain";
}

function withoutLevel<Model extends { thinkingLevel?: unknown }>(model: Model): Omit<Model, "thinkingLevel"> {
  const rest: Model = { ...model };
  delete rest.thinkingLevel;
  return rest;
}
