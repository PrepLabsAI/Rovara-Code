import { isMembershipReadFailure, membershipReadFailed } from "../core/membership-read.js";
import { hostedPrFeedbackRoutes } from "./pr-feedback-routes.js";
import { taskOwnerView } from "../developer/task-owner-view.js";
// Switch-on lane L11: the decision cards, the session levels and how we work on the deployed core's developer routes (`core-host/dev-routes.ts`, `CoreDevWiring`), from the company's OWN records.
//
//   - Session levels (`deployedSessionMembers`): the person's company role is their LIVE membership (R4's `COMPANY_MEMBER#` row: owner, admin or member), and their role on a project is the broker's own
//     project grant (administrator: maintainer, developer: contributor; nothing else is a grant). The person is the principal the broker's sign-in vouched for, and it must be the same person the session
//     layer names (its developer id) in the same company; anything else, and a re-check that has no principal, finds no one (fail closed: a session then reads as missing).
//   - Decision cards (`deployedDecisionCards`): the cards of the documents a task waits on (the requirements, the design or the coding plan) for the task's OWNERS, while they are still a member with the
//     project grant: the task's own person, and (web task channel C6, decision D5) the co-owners its People list names, each under the live People rule the core's owner moves use (`TaskAccess.ownerActing`:
//     live membership, the live proof of the person, the project grant). Commenters and viewers never decide. A host without that rule (Code's laptop) keeps the task's own person. Acting on a card needs the signed-in person the route authenticated (DEC 254zzz73: no step-up); the performer re-checks the person's live authority (member, the task's own person, the grant)
//     and only then asks the approval gate, with a proof the deployment's approvers point issues and verifies (lane L2a: `DecisionProofIssuer`). The gate's Approvers seam (the policy hook's stricter-only
//     wrapper in front of it) and the workflow decision decide; nothing here approves anything. The gate records the approver as the task owner who decided (the task's own person, or the co-owner, with the People
//     revision fenced into the decision's transaction); there is no project approver path on the core yet.
//   - How we work (`deployedPlaybook`): the repository's `.rovara/playbook.yaml` through the company's code host, with the deployment's code settings. Without a code host or the settings it is not
//     built (the route answers "not on the core yet"): never "no file" and never the laptop's fixed settings, which would be a wrong answer about the company.
//
// Rules: every read is the company's (the runtime's company, never a claim); a caller of another company, a non-member and a malformed caller get nothing; one listing reads a bounded number of tasks.
import {
  OrgIdSchema, OrgRoleSchema, agentXError, decideWorkflow as transitionWorkflowDecision, WorkflowTransitionError,
  type WorkflowDecisionRequest,
  type AdapterRegistry, type OrgId, type OrgRole, type Principal, type WorkflowArtifact, type WorkflowSnapshot,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, companyLog, when } from "@agentx/contracts";
import { WAITING_ROWS_SCAN_MAX, dropAdminWaitingRow, dropWaitingRow, listAdminWaitingRows, listWaitingRows, nominatesDecision, renewWaitingRow, repairAdminWaitingRow, waitingIndexBackfilled, waitingRowKey, waitingRowOf, waitingRowPut, waitsOnAdminRule } from "../core/decisions/waiting-index.js";
import { createDecisionService, type DecisionService, type DecisionServiceOptions } from "../services/decisions.js";
import { auditViaCaller } from "../core/audit-read/index.js";
import { hostedKnownFailing } from "./known-failing.js";
import { setupAskItems } from "./setup-ask-items.js";
import { fixtureCardActs, fixtureCardItems } from "./fixture-card-items.js";
import { approvePlanFakes, planFakesOf, type PlanFakesDeps } from "./plan-fakes.js";
import type { PlanFakeLine } from "../core/task-view/also-approving.js";
import type { FixtureStore } from "../core/test-env/fixture-store.js";
import { createDecisionGate } from "../core/decisions/approval-gate.js";
import { CARD_REFUSAL_OF_GATE } from "../core/decisions/performer.js";
import type { Credential, DecisionOutcome } from "../core/decisions/approval-gate.js";
import { WORKFLOW_DOCUMENT_CARD_KINDS, createDecisionPerformer, workflowDocumentHandler, type KindHandler, type ProvingCaller } from "../core/decisions/performer.js";
import type { DecisionItem } from "../core/decisions/project.js";
import { planChangeFilesOf, planFactsOf, planOpensAccess, planSetupCardMembers } from "../core/decisions/plan-risk.js";
import type { DecisionPerformer, DecisionRouteDependencies, DecisionSources, PerformInput, PerformOutcome } from "../core/decisions/routes.js";
import { documentDecisionStore } from "../core/decisions/store.js";
import { WORKFLOW_DOCUMENT_KIND, currentDocumentType } from "../core/decisions/workflow-subject.js";
import { taskOpenPath } from "../core/decisions/open-path.js";
import { designApproveItem, designCardFactsOf } from "../core/design-review/card-source.js";
import { designTouchesOf, isReviewedDesign } from "../core/design-review/decision.js";
import type { CodeSettingsReader } from "../core/merge/seams.js";
import { createPlaybookService, type PlaybookService, type PlaybookServiceDeps } from "../core/playbook/service.js";
import { createCodeHostPlaybookSource } from "../core/playbook/source.js";
import type { SessionCompanyRole, SessionMembers, SessionPerson } from "../core/sessions/access.js";
import { engineProjectRole, roleMay, taskMay } from "../developer/role-may.js";
import { developerIdOf } from "../core/sessions/create.js";
import { involvedTaskIds } from "../core/task-flow/involved.js";
import { waitsForKeepGoing } from "../core/task-flow/keep-going.js";
import { limitOnApproval } from "../core/task-flow/task-limit.js";
import { keepGoingCardActs, keepGoingCardItem, needsAdminOf } from "./keep-going-card.js";
import { listTasks, readTask } from "../core/task-flow/reads.js";
import { ownerActingProved, planDeciderOf, type PlanDecider } from "../core/task-flow/plan-decider.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { createStoreProjectSource } from "../core/task-flow/project-source.js";
import { textReaderOf } from "../core/build-step/plan-input.js";
import { loadWorkflowDocument } from "../developer/plan-document-reader.js";
import { loadPlanSelfCheck } from "../developer/plan-self-check.js";
import { standingBlockingPoints } from "../rovara-code/critique-lines.js";
import { planCheckPointsOf } from "../core/decisions/plan-points.js";
import { readRowsInOrder } from "../core/ordered-reads.js";
import { rememberUnlessFailed } from "../core/request-memo.js";
import { taskOwnerKey } from "../developer/task-records.js";
import type { CoreRuntime } from "./core-runtime.js";
import type { CoreDevWiring, DeployedDecisionCaller } from "./dev-routes.js";
import { APPROVAL_PROOF_METHOD, issueApprovalProof, issueKnownFailingApprovalProof, type HostedChatApproval, type ApprovalProofInput } from "./hosted-approvers.js";
import type { ChatThreads } from "./chat-threads.js";
import type { TicketChannelSeam } from "./ticket-threads.js";
import { type PlanCheckPoint } from "@agentx/contracts";

/** The company's own records of its people, as the broker keeps them. A read that fails throws (the caller refuses); `undefined` is "none". */
export interface DeployedPeople {
  /** The person's LIVE company membership and role (`COMPANY_MEMBER#<person>`). Undefined: none, or revoked. */
  membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>;
  /** The person's project grant (`MEMBER#<person>` / `PROJECT#<name>`): `developer` or `administrator`, else undefined. */
  projectGrantRole: (personId: string, project: string) => Promise<"developer" | "administrator" | undefined>;
}

/**
 * The cost a plan's card shows: the whole range of the task's own estimate, and the time when it has one, so the card says what the start box said ("about $1.00 to $3.00"), not only its high end. The low end and the
 * minutes are kept only when they are sound numbers; the high end alone (what an older estimate gives) still reads as the one amount it is.
 */
function planCostOf(estimate: { lowUsd?: unknown; updatedAfterPlanning?: unknown; minutes?: { low?: unknown; high?: unknown } } | undefined, highUsd: number, fromPlan: boolean): { lowUsd?: number; highUsd: number; updatedAfterPlanning?: true; pricedFromPlan?: true; minutes?: { low: number; high: number } } {
  const low = estimate?.lowUsd;
  const minutesLow = estimate?.minutes?.low;
  const minutesHigh = estimate?.minutes?.high;
  return {
    highUsd,
    ...(estimate?.updatedAfterPlanning === true ? { updatedAfterPlanning: true as const } : {}),
    ...(fromPlan ? { pricedFromPlan: true as const } : {}),
    ...(typeof low === "number" && Number.isFinite(low) && low >= 0 && low <= highUsd ? { lowUsd: low } : {}),
    ...(typeof minutesLow === "number" && typeof minutesHigh === "number" && Number.isInteger(minutesLow) && Number.isInteger(minutesHigh) && minutesLow >= 0 && minutesLow <= minutesHigh ? { minutes: { low: minutesLow, high: minutesHigh } } : {}),
  };
}

/**
 * The plan card's `limitRaise`: the limit approving sets, by the rule the approval writes with (`limitOnApproval`), said only for a viewer who sees money (`revealMoney`) and only when it goes up. A limit that
 * cannot be read (the cap or the maximum failed to read) says nothing.
 */
async function limitRaiseOf(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord, estimate: unknown, revealMoney: boolean): Promise<{ limitRaise?: { fromUsd: number; toUsd: number; byPlan: boolean } }> {
  if (!revealMoney || typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0) return {};
  const approval = await limitOnApproval(flow, task, { highUsd: estimate }).catch(() => undefined);
  return approval === undefined || approval.unreadable || approval.raised.usd <= approval.currentUsd ? {} : { limitRaise: { fromUsd: approval.currentUsd, toUsd: approval.raised.usd, byPlan: approval.byPlan } };
}

/** What the plan leaves out of the request, for its card; nothing when it covers every ask. */
const notInPlanOf = (loaded: Awaited<ReturnType<typeof loadWorkflowDocument>>): { notInPlan?: string[] } => (loaded?.format === "structured" && (loaded.plan.notInPlan?.length ?? 0) > 0 ? { notInPlan: loaded.plan.notInPlan! } : {});

/** A promise's outcome, never a rejection: a read started early and used (or dropped) later. */
const settled = <T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> => Promise.allSettled([promise]).then(([outcome]) => outcome);

/** What one listing counts for its timing line: the rows whose task could draw no card and was left out without a proof (`skipped`), and the rows that paid the grant and owner proofs (`proved`). */
interface ListTally { skipped: number; proved: number }

/** A card's reads that wait on no proof (see `readAhead`), already started. */
interface CardAhead {
  loaded: Promise<Awaited<ReturnType<typeof loadWorkflowDocument>>>;
  revealMoney: Promise<boolean>;
  problems?: Promise<{ planProblems?: number }>;
}

/** The most bytes of a plan's self-check record read for its card. */
const PLAN_SELF_CHECK_READ_BYTES = 70_000;
/**
 * What Rovara's own checks left standing in a plan, for its card: checks the unchanged code contradicted (after the planner's one revision) and blocking points of the plan check still open. A record
 * that cannot be read adds none. `{}` when there is nothing to say.
 */
async function planProblemsOf(blobs: Parameters<typeof textReaderOf>[0], artifact: { objectKey: string; sha256: string }, workflow: Pick<WorkflowSnapshot, "critique">): Promise<{ planProblems?: number }> {
  const selfCheck = await loadPlanSelfCheck((key) => textReaderOf(blobs)(key, PLAN_SELF_CHECK_READ_BYTES), artifact).catch(() => undefined);
  // Points the planner already answered by revising the plan (and the revision was not checked again) do not stand.
  const planProblems = (selfCheck?.contradicted ?? 0) + standingBlockingPoints(workflow.critique);
  return planProblems === 0 ? {} : { planProblems };
}

/** The plan check's open points for the plan's card (`core/decisions/plan-points.ts`); nothing when it left none. */
function planPointsOfLoaded(workflow: Pick<WorkflowSnapshot, "critique" | "checkPolicy">, loaded: Awaited<ReturnType<typeof loadWorkflowDocument>>): { planPoints?: PlanCheckPoint[] } {
  const planPoints = planCheckPointsOf(workflow.critique, loaded?.format === "structured" ? loaded.plan : undefined, workflow.checkPolicy);
  return planPoints.length === 0 ? {} : { planPoints };
}

const PERSON_ID = /^[^#\s]{1,256}$/u;
const isPrincipal = (value: unknown): value is Principal => value !== null && typeof value === "object" && typeof (value as Principal).personId === "string" && typeof (value as Principal).provider === "string" && typeof (value as Principal).companyId === "string";

/**
 * The person's live membership in THIS company, or undefined (another company's, none, revoked, malformed). A read that FAILED is NOT "none": it throws the retryable membership-read failure
 * (membership-read.ts), so no session, decision or task read answers "no such session" for a member whose row could not be read just now.
 */
export async function liveMemberRole(people: DeployedPeople, companyId: OrgId, personId: string): Promise<OrgRole | undefined> {
  if (typeof personId !== "string" || !PERSON_ID.test(personId)) return undefined;
  let membership: { companyId: OrgId; role: OrgRole } | undefined;
  try { membership = await people.membershipOf(personId); } catch (error) { throw isMembershipReadFailure(error) ? error : membershipReadFailed(); }
  if (membership === undefined || membership === null || typeof membership !== "object" || membership.companyId !== companyId || !OrgRoleSchema.safeParse(membership.role).success) return undefined;
  return membership.role;
}

/** The approver's LIVE company role in this company, for the rule that a plan above $25 needs an owner or admin: undefined for anyone who is not a current member, or whose role cannot be read. */
export const liveCompanyRoleOf = (people: DeployedPeople, companyId: OrgId) => async (approver: Principal): Promise<string | undefined> => (typeof approver.personId === "string" ? await liveMemberRole(people, companyId, approver.personId).catch(() => undefined) : undefined);

/**
 * HW5b: the chat the approvers point lets a person approve a low or medium risk plan in, from the deployment's chat seam (`ChatThreads`) and the company's own records of its people. ONE chat that can name a person
 * (`personOf`), else none (the install takes the page's proof alone). Everything is read at each use: the workspace's company, the account's link or sign-in, the person's live membership in THAT company and their project grant.
 * CONNECTORS J5: the ticket sources (`tickets`: Linear, Jira) join the same approval with their own method each, their tenant's company and their account's link answered by their own seam (`core-host/ticket-threads.ts`), so a press
 * from a ticket comment is judged by exactly the chat's rules. They ride on the chat: no chat, no ticket presses.
 */
export function hostedChatApproval(threads: Pick<ChatThreads, "channels" | "companyOf" | "personOf"> | undefined, people: DeployedPeople, key: Buffer | undefined, tickets?: Readonly<Record<string, TicketChannelSeam>>): HostedChatApproval | undefined {
  const personOf = threads?.personOf;
  // A seam of a test double may carry no `channels` at all: then it names no chat.
  const channels: readonly string[] | undefined = threads?.channels;
  const channel = channels !== undefined && channels.length === 1 ? channels[0] : undefined;
  if (threads === undefined || personOf === undefined || channel === undefined || key === undefined) return undefined;
  const ticket = (name: string): TicketChannelSeam | undefined => (tickets !== undefined && name !== channel && Object.hasOwn(tickets, name) ? tickets[name] : undefined);
  const ticketNames = tickets === undefined ? [] : Object.keys(tickets).filter((name) => name !== channel);
  return {
    channel, key, ...(ticketNames.length === 0 ? {} : { tickets: ticketNames }),
    companyOf: async (where) => { const own = ticket(where.channel); return own === undefined ? await threads.companyOf(where) : await own.companyOf(where.tenant); },
    personOf: async (companyId, account) => {
      const own = ticket(account.provider);
      if (own !== undefined) return (await own.personOf(OrgIdSchema.parse(companyId), account.accountId, account.tenant))?.personId;
      return (await personOf.call(threads, companyId, { channel: account.provider, tenant: account.tenant, userId: account.accountId }))?.personId;
    },
    // A chat press is not a request whose answer can be retried as a 503: a failed read refuses the press, as before.
    holdsProjectGrant: async (companyId, personId, project) => {
      try { return (await liveMemberRole(people, companyId, personId)) !== undefined && (await liveGrant(people, personId, project)) !== undefined; } catch { return false; }
    },
  };
}

/** The person's live project grant, read fresh. A read that FAILED is not "no grant": it throws the retryable membership-read failure (membership-read.ts). */
export async function liveGrant(people: DeployedPeople, personId: string, project: string): Promise<"developer" | "administrator" | undefined> {
  try {
    const role = await people.projectGrantRole(personId, project);
    return role === "developer" || role === "administrator" ? role : undefined;
  } catch (error) {
    throw isMembershipReadFailure(error) ? error : membershipReadFailed();
  }
}

/**
 * The company's people for ONE listing: a person's membership once, and their grant on a project once per project, however many cards ask at the same time. Build one per listing and drop it with the listing;
 * the keys name the person (and project), a read that failed is not kept, and nothing is answered from an earlier request.
 */
function requestPeople(people: DeployedPeople): DeployedPeople {
  const memberships = new Map<string, Promise<{ companyId: OrgId; role: OrgRole } | undefined>>();
  const grants = new Map<string, Promise<"developer" | "administrator" | undefined>>();
  return {
    membershipOf: (personId) => rememberUnlessFailed(memberships, personId, () => people.membershipOf(personId)),
    projectGrantRole: (personId, project) => rememberUnlessFailed(grants, JSON.stringify([personId, project]), () => people.projectGrantRole(personId, project)),
  };
}

// ---- session levels

/** The company role a session level reads: the membership role as it is (owner, admin, member). An auditor role is not a membership role on the broker, so none is given. */
const SESSION_COMPANY_ROLE: Readonly<Record<OrgRole, SessionCompanyRole>> = { owner: "owner", admin: "admin", member: "member" };

/**
 * The deployed session levels for one company. The person is the principal the broker's sign-in vouched for: it must name this company and be the very person the session layer asks about (its
 * developer id is `developerIdOf(principal)`). A person without a principal (a follower's re-check) is found by no one.
 */
export function deployedSessionMembers(companyId: OrgId, people: DeployedPeople): SessionMembers {
  const personOf = (person: SessionPerson): string | undefined => {
    if (person === null || typeof person !== "object" || person.companyId !== companyId) return undefined;
    const principal = person.principal;
    if (!isPrincipal(principal) || principal.companyId !== companyId || developerIdOf(principal) !== person.developerId) return undefined;
    return principal.personId;
  };
  return {
    async companyRole(person) {
      const personId = personOf(person);
      if (personId === undefined) return undefined;
      const role = await liveMemberRole(people, companyId, personId);
      return role === undefined ? undefined : SESSION_COMPANY_ROLE[role];
    },
    async projectGrant(person, project) {
      const personId = personOf(person);
      if (personId === undefined || (await liveMemberRole(people, companyId, personId)) === undefined) return undefined;
      const grant = await liveGrant(people, personId, project);
      // The project role a grant gives: a project administrator maintains it, a developer contributes (the one mapping, `engineProjectRole`).
      return grant === undefined ? undefined : engineProjectRole(undefined, grant);
    },
  };
}

// ---- decision cards

/**
 * The deployment's approvers point's own proof for one act on a card (lane L2a). The performer asks for it only after the route authenticated the signed-in person and the performer re-checked the person's live
 * authority; the token is handed to the approval gate, which hands it to the same point's `verify` (never stored or logged). A throw refuses the act (nothing is decided).
 */
export interface DecisionProofIssuer {
  /** The approval method the point accepts for this proof (one of its `ApprovalRequirement.methods`). */
  readonly method: string;
  issue: (act: DecisionAct) => Credential | Promise<Credential>;
}

/**
 * What one act on a card is, as the route and the performer checked it (lane L2a's `ApprovalProofInput`): the company, the person the sign-in vouched for, the
 * decision's request id and kind (the `ApprovalRequest.kind` the gate will ask about: the waiting document's type), the task, the revision and digest the card was drawn at, the answer, and
 * the card at that document version. Nothing here comes from the request body but the request id the card route validated.
 */
export type DecisionAct = ApprovalProofInput;

/** The deployed issuer: lane L2a's signed, card-bound, one-time proof (`issueApprovalProof`), under the install's proof key. */
export function approvalDecisionProofs(key: Buffer, nowMs: () => number): DecisionProofIssuer {
  return { method: APPROVAL_PROOF_METHOD, issue: (act) => act.kind === "known_failing" ? issueKnownFailingApprovalProof(key, { ...act, subjectId: act.taskId }, nowMs()) : issueApprovalProof(key, act, nowMs()) };
}

/** The `ApprovalRequest.kind` the workflow decision asks about for each document card (the subject's `currentDocumentType`), never the gate's subject kind. */
const APPROVAL_KIND_OF: Readonly<Partial<Record<string, "plan" | "requirements" | "design">>> = { approve_plan: "plan", approve_requirements: "requirements", approve_design: "design" };

/** What one person's reconcile found: how many tasks it judged, how many should be nominated, how many of those draw a card, how many had no row (and how many of those a card), and how many rows it wrote. Counts only. */
export interface ReconcileCounts { scanned: number; nominated: number; cards: number; missing: number; missingCards: number; repaired: number; /** Rows confirmed and given a new expiry. */ renewed: number }

/**
 * Most waiting tasks one listing judges at the same time. A task's judgement is one short chain of reads (about thirty on the deployed store, a few milliseconds each), so the listing's time is the number of groups times
 * that chain: at the old eight a person with twenty-one waiting rows paid four chains one after another (beta 2026-12-09: 2.6 to 3.0 s for five cards). One group of this size reads the rows a person normally has together.
 */
export const DECISION_ROW_CONCURRENCY = 32;

/** Where one person's reconcile scan stopped, to carry on from there in the next pass: which part, and the place in it (counts only; no task, title or name). */
export type PersonScanResume = {
  /** `tasks`: the person's own task index, newest first; `involved`: the tasks they were added to; `confirm`: their waiting rows the scan did not reach. */
  phase: "tasks" | "involved" | "confirm";
  /** `tasks`: the task index's cursor for the next page. `confirm`: the last row's task id (the rows are taken in task id order). */
  cursor?: string;
  /** `tasks`: the rows read and the index reads made so far (the scan's own bounds, kept whole across passes). */
  read: number;
  calls: number;
};
/** How a person's reconcile is bounded: it asks `hasRoom` after each chunk of work (a page of tasks, or a few rows) and, with none, returns where it stopped (`resume`) after saving it (`checkpoint`). */
export interface PersonScanOptions {
  resume?: PersonScanResume | undefined;
  hasRoom?: (() => boolean) | undefined;
  /** Called with where the scan stands after each chunk, before the next: the job saves it, so a pass that ends (or is cut) inside a person's scan carries on from there. */
  checkpoint?: ((resume: PersonScanResume) => Promise<void>) | undefined;
}
/** One person's reconcile: the counts, and `resume` when the scan stopped for want of room (it is not finished). */
export type ReconcileResult = ReconcileCounts & { resume?: PersonScanResume | undefined };

/** Most task index rows the reconcile's scan reads for one person (five pages of a hundred, as the laptop's pending list). A listing no longer reads them: it reads the person's "waiting on you" rows. */
export const DECISION_SOURCE_TASKS_MAX = 500;
const DECISION_SOURCE_PAGE = 100;
/** The reconcile's pages are smaller (the most it does between two looks at the clock): the same 500 rows, twenty pages. */
export const DECISION_RECONCILE_PAGE = 25;
/** The waiting rows the reconcile judges between two looks at the clock. */
export const DECISION_RECONCILE_CONFIRM_CHUNK = 25;

/** The caller the card routes pass, checked again here: of this company, the session id of the person the sign-in vouched for. Undefined: not a caller we act for. */
function personOfCaller(companyId: OrgId, caller: DeployedDecisionCaller): string | undefined {
  if (caller === null || typeof caller !== "object" || caller.orgId !== companyId || !isPrincipal(caller.principal)) return undefined;
  if (caller.principal.companyId !== companyId || developerIdOf(caller.principal) !== caller.developerId) return undefined;
  return caller.principal.personId;
}

/** The document a task waits on now, if it waits for its owner: the task is open, the workflow reads, and it waits at the plan review with a document of the waiting type. */
function waitingDocument(task: TaskRecord): { workflow: WorkflowSnapshot; artifact: WorkflowArtifact; type: "plan" | "requirements" | "design" } | undefined {
  if (task.closedAt !== undefined) return undefined;
  const parsed = WorkflowSnapshotSchema.safeParse(task.workflow);
  if (!parsed.success) return undefined;
  const workflow = parsed.data;
  if (workflow.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING") return undefined;
  const type = currentDocumentType(workflow);
  const artifact = workflow.artifacts.filter((entry) => entry.type === type).at(-1);
  return artifact === undefined ? undefined : { workflow, artifact, type };
}

/** Whether a task can give a listing anything: a card (it waits on a document or on the planning card) or the known-failing observation of a blocked workflow. Every other task is answered with nothing whoever asks. */
const mayDrawCard = (task: TaskRecord): boolean => task.workflow?.state === "BLOCKED" || waitingDocument(task) !== undefined;

/**
 * Whether the principal is an owner of the task NOW, and as whom the engine records them: the company's live owner rule (`TaskAccess.ownerActing`: the task's own person, or a People owner under the live proof, with the
 * project grant). A throw (People or the proof unreadable) is no owner: nothing is decided on a guess. `authority` and `items` (the People revision fence) go to the decision's transaction. Only meaningful where the host
 * gave the rule; the engine records one actor under the owner id it knows: the person's own owner key, and a rule that names another actor is not believed.
 */
async function ownerActingFor(deps: TaskFlowDeps, principal: Principal, task: { taskId: string; developerId: string; project: string; ownerKey: string }): Promise<NonNullable<Awaited<ReturnType<NonNullable<TaskFlowDeps["access"]["ownerActing"]>>>> | undefined> {
  return await ownerActingProved(deps.access, principal, task);
}

/**
 * Whether a plan card shows its money to this viewer: a company admin, the task's starter, or the person the task's next step is charged to (its current owner once it was handed or taken over; a read that fails shows none).
 */
async function moneyShownTo(deps: TaskFlowDeps, task: TaskRecord, viewer: { principal: Principal; role: OrgRole }): Promise<boolean> {
  if (taskMay(viewer.role, "task.money.view", taskOwnerView(task)?.developerId === viewer.principal.personId ? "requester" : undefined)) return true;
  const payer = await deps.access.checkStep(task).catch(() => undefined);
  return payer?.allowed === true && payer.owner?.personId === viewer.principal.personId && taskMay(viewer.role, "task.money.view", "requester");
}

/**
 * The decision gate's own rule for a verified approver: who may decide the task's plan (`planDeciderOf`, the ONE function: the asker or a co-owner, a maintainer of the task's project, or a company owner or admin), as whom the engine records them, read live on the
 * task and workflow as the decision reads them (anything unreadable is no one). `roleOf` is the person's LIVE company role (a removed member has none); without it only the owner and the project's maintainer can decide.
 */
function approverOwnerActing(deps: TaskFlowDeps, companyId: OrgId, roleOf?: (approver: Principal) => Promise<string | undefined>): NonNullable<NonNullable<DecisionServiceOptions["workflowSubject"]>["ownerActing"]> {
  return async (approver, task, workflow) => {
    if (approver.companyId !== companyId || typeof approver.personId !== "string" || typeof task["developerId"] !== "string" || typeof task["project"] !== "string") return undefined;
    const companyRole = roleOf === undefined ? undefined : await roleOf(approver).catch(() => undefined);
    const found = await planDeciderOf(deps, { principal: approver, companyRole }, { taskId: workflow.taskId, companyId, developerId: task["developerId"], project: task["project"], ownerKey: workflow.ownerId });
    return found === undefined ? undefined : { actorId: found.actor.actorId, role: found.actor.role, ...(found.authority === undefined ? {} : { authority: found.authority }), ...(found.items === undefined ? {} : { items: found.items }) };
  };
}

/**
 * The approval gate of one company's deployed core: over the company's approvers point (with the policy hook's wrapper the registry was sealed with), where the task's own person, or a People owner the live owner rule names, decides its documents.
 * One definition for the decision cards and for what only READS the gate (HW5: the plan card's `requirement`), so both ask the same gate, the same approvers and the same rule for who decides.
 */
export function hostedDecisionService(input: { deps: TaskFlowDeps; registry: AdapterRegistry; companyId: OrgId; now: () => Date; /** The company's people: a plan above $25 is approved only by a company owner or admin, read live from here. Absent: the roles the verified principal carries. */ people?: DeployedPeople }): DecisionService {
  const { deps, registry, companyId } = input;
  return createDecisionService({
    flow: deps, blobs: registry.require("object-storage"), store: deps.store, approvers: registry.require("approvers"), audit: deps.audit, companyId, identity: registry.require("identity"),
    now: input.now,
    ...(input.people === undefined ? {} : { companyRole: liveCompanyRoleOf(input.people, companyId) }),
    workflowSubject: {
      actorFor: (approver, workflow) => (approver.companyId === companyId && typeof approver.personId === "string" && taskOwnerKey(approver.personId, workflow.taskId) === workflow.ownerId
        ? { actorId: workflow.ownerId, role: "TASK_OWNER" } : undefined),
      // The task's CURRENT owner decides, not only its starter: a person the task was handed or taken over to, or a co-owner, read live (as the web's cards do).
      ...(deps.access.ownerActing === undefined ? {} : { ownerActing: approverOwnerActing(deps, companyId, input.people === undefined ? undefined : liveCompanyRoleOf(input.people, companyId)) }),
    },
  });
}

export interface DeployedDecisionCardsOptions {
  runtime: Pick<CoreRuntime, "companyId" | "flow">;
  registry: AdapterRegistry;
  people: DeployedPeople;
  proofs: DecisionProofIssuer;
  env?: NodeJS.ProcessEnv;
  /**
   * More tasks a person's listing reads besides their own index: the task ids of the tasks they were ADDED to (the involved rows of the involved list, C5). Only ids: every one is read as a task of this
   * company and judged by the live owner rule like any other, so a stale or foreign id shows nothing. At most INVOLVED_TASKS_MAX are read; a throw lists only the person's own. Absent: the person's own index.
   */
  involvedTaskIds?: (caller: DeployedDecisionCaller) => Promise<readonly string[]>;
  /** The install's fixture store: the fakes waiting for a person are cards, and an approve or reject on one is the store's own decision. Absent: no fake cards. */
  fixtures?: Pick<FixtureStore, "review" | "approve" | "reject"> | undefined;
  log?: (entry: Record<string, unknown>) => void;
}

/** Most involved task ids one listing reads. */
export const INVOLVED_TASKS_MAX = 100;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The card routes' dependencies for one company on the deployed core. */
export function deployedDecisionCards(options: DeployedDecisionCardsOptions): DecisionRouteDependencies<DeployedDecisionCaller> & { decideWorkflow: NonNullable<CoreDevWiring["workflowDecision"]>; reconcilePerson: (caller: DeployedDecisionCaller, scan?: PersonScanOptions) => Promise<ReconcileResult | undefined> } {
  const { runtime, registry, people, proofs } = options;
  const companyId = runtime.companyId;
  const deps = runtime.flow.deps;
  const blobs = registry.require("object-storage");
  const nowMs = (): number => (deps.now?.() ?? new Date()).getTime();
  const log = (entry: Record<string, unknown>): void => { try { options.log?.(entry); } catch { /* a log never changes an answer */ } };

  const isOwner = async (principal: Principal, task: TaskRecord, flow: TaskFlowDeps = deps): Promise<boolean> => (flow.access.ownerActing === undefined
    ? task.developerId === principal.personId
    : (await ownerActingFor(flow, principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey })) !== undefined);

  // The approval gate over the company's approvers point (with the policy hook's wrapper the registry was sealed with). The task's own person is the only decider of its documents.
  const decisionOptions: DecisionServiceOptions = {
    flow: deps, blobs, store: deps.store, approvers: registry.require("approvers"), audit: deps.audit, companyId, identity: registry.require("identity"),
    now: () => new Date(nowMs()),
    // A plan above $25 is approved only by a company owner or admin, read live (never from the proof alone).
    companyRole: liveCompanyRoleOf(people, companyId),
    workflowSubject: {
      // Who decides as the task's owner: read live for each verified approver (`ownerOf`), never from the proof alone.
      actorFor: (approver, workflow) => (approver.companyId === companyId && typeof approver.personId === "string" && taskOwnerKey(approver.personId, workflow.taskId) === workflow.ownerId
        ? { actorId: workflow.ownerId, role: "TASK_OWNER" } : undefined),
      ...(deps.access.ownerActing === undefined ? {} : { ownerActing: approverOwnerActing(deps, companyId, liveCompanyRoleOf(people, companyId)) }),
    },
  };
  const decisions = createDecisionService(decisionOptions);
  // The dev workflow route is a tool surface; keep the same gate and person, with the caller recorded in its atomic audit.
  const toolDecisions = createDecisionService({ ...decisionOptions, audit: auditViaCaller(deps.audit, "tool") });
  const handler = workflowDocumentHandler<ProvingCaller>(decisions.gate);
  const knownFailing = hostedKnownFailing({ flow: deps, blobs, people, ...(options.env === undefined ? {} : { env: options.env }) });
  const kfGate = createDecisionGate({ store: deps.store, audit: deps.audit, approvers: registry.require("approvers"), subjects: [knownFailing.subject], now: () => new Date(nowMs()) });


  /** The task, if the person may decide its document now: still a member, an owner of the task (its own person or a co-owner, live), in this company, with the project grant. */
  const ownTask = async (principal: Principal, taskId: string | undefined): Promise<TaskRecord | undefined> => {
    const personId = principal.personId;
    if (taskId === undefined || (await liveMemberRole(people, companyId, personId)) === undefined) return undefined;
    const task = await readTask(deps, taskId);
    if (task === undefined || task.companyId !== companyId || !(await isOwner(principal, task))) return undefined;
    return (await liveGrant(people, personId, task.project)) === undefined ? undefined : task;
  };
  /**
   * The task, if the person may decide its plan now (owner decision 2026-12-11): a live member of this company, and for the plan decisions the ONE function `planDeciderOf` (the asker or a co-owner, a maintainer of the task's project, or a company owner
   * or admin, each read live). The asker keeps the project grant they always needed; a maintainer's own grant and an admin's role are what `planDeciderOf` just proved. Only the plan decisions ask this: "Keep going" is still the owner's alone (`ownTask`).
   */
  const planDecidedTask = async (principal: Principal, taskId: string | undefined, flow: TaskFlowDeps = deps, live: DeployedPeople = people, known?: TaskRecord): Promise<{ task: TaskRecord; decider: PlanDecider } | undefined> => {
    const personId = principal.personId;
    const role = taskId === undefined ? undefined : await liveMemberRole(live, companyId, personId);
    if (taskId === undefined || role === undefined) return undefined;
    const task = known ?? await readTask(deps, taskId);
    if (task === undefined || task.companyId !== companyId) return undefined;
    const decider = await planDeciderOf(flow, { principal, companyRole: role }, task);
    if (decider === undefined) return undefined;
    return decider.basis !== "task-owner" || (await liveGrant(live, personId, task.project)) !== undefined ? { task, decider } : undefined;
  };
  /** The card for one task, or undefined when it waits on nothing the person can see. A structured document that does not read back is not offered (the decision would refuse it too). */
  /**
   * The reads a card needs that do not depend on the person's proofs: the document, whether this viewer sees the money, and (a plan's) what the checks left standing. Only this task's own stored documents are read (the laptop's
   * rule): a pointer elsewhere is a document that does not read. A listing starts them beside the owner and grant proofs (`judge`), so a card is not a chain of proofs and then reads; what is read for a person who then fails
   * a proof is dropped with the row, never shown. None of them rejects.
   */
  const readAhead = (task: TaskRecord, viewer: { principal: DeployedDecisionCaller["principal"]; role: OrgRole }, flow: TaskFlowDeps): CardAhead | undefined => {
    const waiting = waitingDocument(task);
    if (waiting === undefined) return undefined;
    const { workflow, artifact, type } = waiting;
    const ownPrefix = `private/${task.ownerKey}/${task.workspaceId}/`;
    return {
      loaded: artifact.objectKey.startsWith(ownPrefix) ? loadWorkflowDocument(textReaderOf(blobs), artifact, {}).catch(() => undefined) : Promise.resolve(undefined),
      revealMoney: moneyShownTo(flow, task, viewer).catch(() => false),
      ...(type === "plan" ? { problems: planProblemsOf(blobs, artifact, workflow).catch(() => ({})) } : {}),
    };
  };
  const itemOf = async (task: TaskRecord, viewer: { principal: DeployedDecisionCaller["principal"]; role: OrgRole }, flow: TaskFlowDeps = deps, /** The card's own reads, already started by the listing. */ started?: CardAhead): Promise<DecisionItem | undefined> => {
    const waiting = waitingDocument(task);
    if (waiting === undefined) return undefined;
    const { workflow, artifact, type } = waiting;
    // The document and whether this viewer sees the money are independent reads: they run together (a card was a chain of them, one after another).
    const ahead = started ?? readAhead(task, viewer, flow)!;
    const [loaded, revealMoney] = await Promise.all([ahead.loaded, ahead.revealMoney]);
    if (artifact.format === "structured" && loaded?.format !== "structured") return undefined;
    const facts = planFactsOf(loaded, workflow);
    const base = {
      revealMoney,
      subjectId: task.taskId, taskId: task.taskId, project: task.project, title: task.title, createdAt: artifact.createdAt, contentVersion: artifact.sha256,
      binding: { revision: workflow.revision, artifactDigest: artifact.sha256 }, openPath: taskOpenPath(task),
    };
    const claims = loaded?.format === "structured" ? loaded.plan.claims.length : 0;
    if (type === "plan") {
      const runEstimate = (task as { runEstimate?: { lowUsd?: unknown; highUsd?: unknown; updatedAfterPlanning?: unknown; minutes?: { low?: unknown; high?: unknown } } }).runEstimate;
      const estimate = runEstimate?.highUsd;
      const problems = await (ahead.problems ?? planProblemsOf(blobs, artifact, workflow));
      const limitRaise = await limitRaiseOf(flow, task, estimate, revealMoney);
      // A plan whose up-to figure is above $25 is approved only by a company owner or admin; the card says so, and for anyone else carries no Approve (the decision refuses them in words anyway).
      return {
        ...needsAdminOf(estimate, viewer.role),
        ...problems,
        ...planPointsOfLoaded(workflow, loaded),
        ...base, kind: "approve_plan", path: workflow.path === "FULL" ? "full" : "quick", files: facts.files, changeFiles: planChangeFilesOf(loaded), claims, untestedClaims: facts.untestedClaims,
        // D5: the card's label is the approval gate's (`gradePlanRisk` reads the same texts), so a plan that opens a door is never shown as Medium and then refused as High.
        ...(planOpensAccess({ loaded, workflow, requestText: typeof task["requestText"] === "string" ? task["requestText"] : undefined }) ? { accessChange: true } : {}),
        ...(facts.unread ? { unread: true } : {}), ...planSetupCardMembers(loaded), ...(typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0 ? { cost: planCostOf(runEstimate, estimate, (task as { runEstimateFromPlan?: unknown }).runEstimateFromPlan === true) } : {}),
        ...notInPlanOf(loaded),
        ...limitRaise,
      };
    }
    if (type === "requirements") return { ...base, kind: "approve_requirements", claims };
    if (isReviewedDesign(workflow) && workflow.designReview !== undefined) {
      return designApproveItem({ ...base, files: facts.files, review: designCardFactsOf(workflow.designReview, designTouchesOf(loaded?.markdown)) });
    }
    return { ...base, kind: "approve_design", files: facts.files, changesAllowed: true };
  };

  /**
   * One person's judgement of tasks, with the live reads of the company's people shared across everything that asks for them (the person's membership once and their grant once per project, however many cards ask together).
   * Undefined: not a member now (or not a caller we act for), so there is nothing to judge.
   */
  const forPerson = async (caller: DeployedDecisionCaller) => {
    const personId = personOfCaller(companyId, caller);
    const live = requestPeople(people);
    const memberRole = personId === undefined ? undefined : await liveMemberRole(live, companyId, personId);
    if (personId === undefined || memberRole === undefined) return undefined;
    const viewer = { principal: caller.principal, role: memberRole };
    // The owner rule for this listing: the person's membership and project grants are read once for all the tasks asked (`TaskAccess.forRequest`); each task still has its own owner check.
    const asked: TaskFlowDeps = deps.access.forRequest === undefined ? deps : { ...deps, access: deps.access.forRequest() };
    const granted = async (project: string): Promise<boolean> => (await liveGrant(live, personId, project)) !== undefined;
    // The observation of a blocked task writes the project's one known-failing record under a version check, so two of them at once would refuse each other: a listing makes them one after another (the rest of the judging runs together).
    let observing: Promise<unknown> = Promise.resolve();
    const observeBlocked = (input: Parameters<typeof knownFailing.observeBlocked>[0]): Promise<void> => {
      const run = observing.then(() => knownFailing.observeBlocked(input));
      observing = run.catch(() => undefined);
      return run;
    };
    /** Whether the card of this task may be drawn for this person (a plan's card by `planDecidedTask`; "Keep going?" and a blocked task's card by the owner rule and the grant). */
    const cardAccess = async (task: TaskRecord, taskId: string, flow: TaskFlowDeps, peopleNow: DeployedPeople, principal: Principal): Promise<boolean> => {
      if (waitingDocument(task) !== undefined && !waitsForKeepGoing(task)) {
        const decided = await planDecidedTask(principal, taskId, flow, peopleNow, task);
        return decided !== undefined;
      }
      const [hasGrant, owns] = await Promise.all([granted(task.project), isOwner(principal, task, flow)]);
      return hasGrant && owns;
    };
    /**
     * One task's judgement, live: its card if it waits on the person's decision now (this company's, waiting, with the grant, and the person an owner of it, read live). `stale` says the task is nothing to this person's
     * list any more (gone, another company's, not waiting or blocked, or the person is no owner of it or lacks the grant): the index row that nominated it is then removed. A task that is still blocked or waiting
     * and has no card to draw is NOT stale (a blocked task is still observed).
     */
    const judge = async (taskId: string, listing = false, tally?: ListTally): Promise<{ item?: DecisionItem | undefined; stale: boolean }> => {
      const task = await readTask(deps, taskId);
      // A task that is neither blocked nor waiting on a document answers nothing for anyone, so it never pays the grant and owner checks (a People list's live proof of each person is several reads).
      if (task === undefined || task.companyId !== companyId || !mayDrawCard(task)) return { stale: true };
      // A LISTING does not pay those checks for a task that can draw no card at all (blocked, and not at its limit, so no "Keep going?"; waiting on no document): its answer is "no card" whoever the person is. What the full
      // judgement adds for such a task is the known-failing observation and the removal of a row the person no longer owns: both belong to the reconcile (which judges in full, off the request path), so a person with
      // many stopped tasks does not wait for a chain of live proofs per task on every listing. A closed task is stale as before (it needs no proof to say so).
      if (listing && !waitsForKeepGoing(task) && waitingDocument(task) === undefined) { if (tally !== undefined) tally.skipped += 1; return { stale: task.closedAt !== undefined }; }
      if (tally !== undefined) tally.proved += 1;
      // A LISTING starts the card's own reads (its document, whether the viewer sees the money, a plan's open checks) beside the proofs, so the card does not wait for the proofs and then read: the chain is the proofs OR the reads,
      // not both. They are read only for a task that waits on a document (never a stopped one) and are dropped with the row when a proof fails: a card is shown only after both proofs held.
      const started = listing && !waitsForKeepGoing(task) ? readAhead(task, viewer, asked) : undefined;
      try {
        // Not the task's owner or a People co-owner (the plan's rule): no card (D4: nobody else answers "Keep going?", an admin included).
        // The grant and the owner check do not depend on each other: both are asked together, and either failing to hold is the same answer (the row is stale). The membership and grant they share are one read for the whole listing.
        // The plan decisions are the asker's, a project maintainer's or a company admin's (`planDecidedTask`); "Keep going?" is the owner's alone.
        if (!(await cardAccess(task, taskId, asked, live, caller.principal))) return { stale: true };
        if (task.workflow !== undefined) await observeBlocked({ companyId, project: task.project, taskId, workflow: task.workflow });
        if (waitsForKeepGoing(task)) return { item: await keepGoingCardItem(deps, task, async () => moneyShownTo(asked, task, viewer)), stale: false };
        // A closed task (closing leaves a blocked workflow as it was) waits on no one: nothing to nominate, and the reconcile never counts it as a missing row.
        if (waitingDocument(task) === undefined) return { stale: task.closedAt !== undefined };
        return { item: await itemOf(task, viewer, asked, started), stale: false };
      } finally {
        // Whatever ended the judgement, the reads started for it have ended too: nothing keeps running after the listing answers.
        if (started !== undefined) await Promise.all([started.loaded, started.revealMoney, started.problems]);
      }
    };
    return { personId, live, viewer, judge };
  };

  /**
   * The tasks the old listing read for a person: their own index newest first (five pages of a hundred) and the tasks they were added to. The reconcile's scan, no longer any request's. Each chunk comes with `next`, where a
   * scan that stopped after it carries on (`from`): the page's cursor and the scan's own counts, so a scan that takes more than one pass still reads no more than the bounds say. The last chunk's `next` is the confirm phase.
   */
  const scanPages = async function* (caller: DeployedDecisionCaller, from?: PersonScanResume, pageSize: number = DECISION_SOURCE_PAGE): AsyncGenerator<{ ids: string[]; next: PersonScanResume }> {
    if (from === undefined || from.phase === "tasks") yield* scanTaskPages(caller, from, pageSize);
    // The tasks the person was added to (the involved rows): ids only, each judged like the rest.
    if (from === undefined || from.phase === "tasks" || from.phase === "involved") yield { ids: await involvedIds(caller), next: { phase: "confirm", read: 0, calls: 0 } };
  };

  /** The person's own task index, a page at a time, newest first. */
  const scanTaskPages = async function* (caller: DeployedDecisionCaller, from: PersonScanResume | undefined, pageSize: number): AsyncGenerator<{ ids: string[]; next: PersonScanResume }> {
    let cursor: string | undefined = from?.cursor;
    let read = from?.read ?? 0;
    let calls = from?.calls ?? 0;
    for (;;) {
      calls += 1;
      const page = await listTasks(deps, { principal: caller.principal }, { limit: Math.min(pageSize, DECISION_SOURCE_TASKS_MAX - read), ...(cursor === undefined ? {} : { cursor }) });
      read += page.tasks.length;
      cursor = page.cursor;
      // Bounded by rows AND by index reads: pages of another company's rows (read and dropped by listTasks) never walk the whole index.
      const more = cursor !== undefined && read < DECISION_SOURCE_TASKS_MAX && calls < DECISION_SOURCE_TASKS_MAX / pageSize;
      yield { ids: page.tasks.map((row) => row.taskId), next: more ? { phase: "tasks", ...(cursor === undefined ? {} : { cursor }), read, calls } : { phase: "involved", read: 0, calls: 0 } };
      if (!more) return;
    }
  };

  /** The tasks the person was added to (a list that cannot be read is none; a malformed or foreign id is dropped; at most `INVOLVED_TASKS_MAX`). */
  const involvedIds = async (caller: DeployedDecisionCaller): Promise<string[]> => {
    let involved: readonly string[] = [];
    if (options.involvedTaskIds !== undefined) {
      try { involved = await options.involvedTaskIds(caller); } catch { involved = []; }
    }
    return (Array.isArray(involved) ? involved : []).filter((id): id is string => typeof id === "string" && TASK_ID.test(id)).slice(0, INVOLVED_TASKS_MAX);
  };

  /** The listing's scan (the old way, until the backfill has ended): the ids a person's tasks and involvements give, page by page. */
  const scanTaskIds = async function* (caller: DeployedDecisionCaller): AsyncGenerator<string[]> {
    for await (const chunk of scanPages(caller)) yield chunk.ids;
  };

  const sources: DecisionSources<DeployedDecisionCaller> = {
    async list(caller, wantedLater, only) {
      const started = performance.now();
      const tally: ListTally = { skipped: 0, proved: 0 };
      const oneTask = only !== undefined && TASK_ID.test(only.subjectId) ? only.subjectId : undefined;
      // The person's waiting rows are their own partition's (the caller's id, never a claim): they are read beside the live proof that the person is a member now, not after it. They are used only when that proof holds, and
      // settled either way (a failure is the one the sequential read would have raised, at the same place; nothing keeps reading after the answer).
      const ownPersonId = personOfCaller(companyId, caller);
      const rowsAhead = oneTask === undefined && ownPersonId !== undefined ? settled(Promise.all([waitingIndexBackfilled(deps.store, companyId), listWaitingRows(deps.store, companyId, ownPersonId)])) : undefined;
      const person = await forPerson(caller).catch(async (error: unknown) => { await rowsAhead; throw error; });
      if (person === undefined) { await rowsAhead; return []; }
      const { personId, live, viewer, judge } = person;
      const items: DecisionItem[] = [];
      const seen = new Set<string>();
      const staleTasks = new Set<string>();
      // The cards of some tasks, read a few at a time (the very first one alone) and kept in the order the tasks came: a read that failed (the read budget running out too) fails the listing, never a card quietly left out.
      let drawn = 0;
      const drawCards = (taskIds: readonly string[], most?: number): Promise<void> => readRowsInOrder(
        taskIds, { alone: () => most === undefined && drawn === 0, room: () => Number.POSITIVE_INFINITY, ...(most === undefined ? {} : { most }) }, async (taskId) => {
          const judged = await judge(taskId, true, tally);
          if (judged.stale) staleTasks.add(taskId);
          return judged.item;
        },
        (_taskId, outcome) => {
          if (outcome.status === "rejected") throw outcome.reason;
          drawn += 1;
          if (outcome.value !== undefined) items.push(outcome.value);
        },
      );
      // A press on one task's card reads that task alone (the task's own card, judged like any other): no list, no setup asks, no known failures. The route looks in the whole list when this finds nothing.
      // What Get ready still needs from a person (a token, a secret, a version, a choice): the company's owners and admins, and each project's administrator, are shown the asks of their projects. It reads nothing the
      // cards read, so it runs beside them.
      const setupAsks: Promise<DecisionItem[]> = oneTask !== undefined ? Promise.resolve([]) : setupAskItems({
        store: deps.store, projects: deps.projects, log, wantedLater,
        mayAnswer: async (project) => roleMay(viewer.role, "project.environment.save")
          || roleMay(viewer.role, "project.environment.save", { name: project, role: await liveGrant(live, personId, project).catch(() => undefined) }),
      }, companyId);
      // Fakes waiting for a person (drafted from public API documentation or the project's own OpenAPI file): the people who may answer a setup ask may decide them, read live.
      const fixtureCards: Promise<DecisionItem[]> = oneTask !== undefined || options.fixtures === undefined ? Promise.resolve([]) : fixtureCardItems({
        store: deps.store, fixtures: options.fixtures, log,
        mayAnswer: async (project) => roleMay(viewer.role, "project.environment.save") || roleMay(viewer.role, "project.environment.save", { name: project, role: await liveGrant(live, personId, project).catch(() => undefined) }),
      }, companyId).catch(() => []);
      /** The ids not drawn yet, each marked drawn (a task listed twice is judged once). */
      const unseen = (ids: readonly string[]): string[] => ids.filter((id) => { if (seen.has(id)) return false; seen.add(id); return true; });
      // A plan above the spending limit waits on every live company owner and admin too (the admins' pool, `waiting-index.ts`): one row per task, read only while the person is an owner or admin NOW (the live membership above, never the row).
      // Each nominated task is judged like any card (`judge`: the live plan-decider rule makes a removed or demoted person's card nothing); a row whose task no longer waits at the rule is removed, a row a person simply may not use stays.
      const drawAdminPool = async (): Promise<void> => {
        if (viewer.role !== "owner" && viewer.role !== "admin") return;
        const { rows: pool, cut: poolCut } = await listAdminWaitingRows(deps.store, companyId);
        const nominated = await Promise.all(pool.map(async (row) => {
          const task = await readTask(deps, row.taskId);
          if (task !== undefined && task.companyId === companyId && waitsOnAdminRule(task)) return row.taskId;
          await dropAdminWaitingRow(deps.store, row).catch(() => false);
          return undefined;
        }));
        await drawCards(unseen(nominated.filter((id): id is string => id !== undefined)), DECISION_ROW_CONCURRENCY);
        if (poolCut) log({ event: "core_engine.decision_cards_cut", companyId, read: pool.length });
      };
      const cards = async (): Promise<void> => {
        if (oneTask !== undefined) { await drawCards(unseen([oneTask])); return; }
        // Until the reconcile's first complete cycle (the backfill) has ended, a task that was already waiting when the index shipped may have no row: the listing reads the person's tasks the old way (slower, never missing a
        // card), so nobody sees an empty "waiting on you" while their cards exist. The marker never goes back, so this is one read a listing once the backfill is done.
        const ahead = await rowsAhead;
        if (ahead === undefined || ahead.status === "rejected") throw ahead === undefined ? new Error("the waiting rows were not read") : ahead.reason;
        const [backfilled, found] = ahead.value;
        if (!backfilled) {
          for await (const ids of scanTaskIds(caller)) await drawCards(unseen(ids));
          await drawAdminPool();
          log({ event: "decisions.index_not_backfilled", companyId });
          return;
        }
        // The person's "waiting on you" rows nominate the tasks (written in the transaction that made each task wait); each is judged live like any card, so the index never decides what a person sees. A stale row costs this one read
        // and is removed. No page of the person's tasks is read here: a person with years of old tasks reads only the ones that wait.
        const { rows, cut } = found;
        // The rows are already the person's own few waiting tasks, so they are judged together, not in groups of eight after a lone first one (a group is a whole chain of reads).
        await drawCards(unseen(rows.map((row) => row.taskId)), DECISION_ROW_CONCURRENCY);
        for (const row of rows) {
          if (!staleTasks.has(row.taskId)) continue;
          const removed = await dropWaitingRow(deps.store, row).catch(() => false);
          log({ event: "decisions.index_stale_dropped", companyId, removed });
        }
        await drawAdminPool();
        // More rows are stored than a listing reads; the log says the listing was cut.
        if (cut) log({ event: "core_engine.decision_cards_cut", companyId, read: rows.length });
      };
      // If the cards fail the setup asks are not waited for; their own failures are already answered inside (they list none and log).
      // The known-failing cards (one company query) read nothing the cards read either, so they run beside them too; they are added after the setup asks, as they always were.
      const failing: Promise<DecisionItem[]> = oneTask === undefined ? knownFailing.items(companyId, caller.principal) : Promise.resolve([]);
      failing.catch(() => undefined);
      const [, asks] = await Promise.all([cards(), setupAsks]);
      items.push(...asks);
      items.push(...await fixtureCards);
      items.push(...await failing);
      // One line per listing for the measuring: how many rows were judged, how many a task that can draw no card left out without a proof, how many paid the proofs, how many cards, and how long. Counts only.
      if (oneTask === undefined) log({ event: "decisions.list_timing", rows: drawn, skipped: tally.skipped, proved: tally.proved, cards: items.length, ms: Math.round(performance.now() - started) });
      return items;
    },
    async locks() { return {}; },
  };

  /**
   * One person's reconcile (the reconcile run in the notify-deliver pass): the old full scan of their tasks, off the request path, judged exactly as a listing judges (`judge`), against the index. A task that should be nominated
   * and has no row is a MISS: the row is written (never over a newer one) and the counts are returned for the job to log. Counts only: no id, no title, no name. Undefined: the person is not a member now.
   */
  const reconcilePerson = async (caller: DeployedDecisionCaller, scan: PersonScanOptions = {}): Promise<ReconcileResult | undefined> => {
    const person = await forPerson(caller);
    if (person === undefined) return undefined;
    const counts: ReconcileCounts = { scanned: 0, nominated: 0, cards: 0, missing: 0, missingCards: 0, repaired: 0, renewed: 0 };
    const seen = new Set<string>();
    // With a bound (`hasRoom`) the scan is paged small and stops between chunks, saving where it stands: a person whose scan is longer than one pass still advances, a chunk at a time. At least one chunk is done per call, so it always does.
    const bounded = scan.hasRoom !== undefined;
    const stopHere = async (next: PersonScanResume): Promise<boolean> => {
      if (!bounded) return false;
      await scan.checkpoint?.(next);
      return !scan.hasRoom!();
    };
    const from = scan.resume;
    if (from?.phase !== "confirm") {
      for await (const { ids, next } of scanPages(caller, from, bounded ? DECISION_RECONCILE_PAGE : DECISION_SOURCE_PAGE)) {
        await reconcileChunk(person, ids, seen, counts);
        if (await stopHere(next)) return { ...counts, resume: next };
      }
    }
    // The rows of the scan's last chunk(s) are what is known as scanned here; the confirm judges every other row once more (a resumed scan re-judges the rows of its earlier chunks: the same live judgement, only more reads).
    let after = from?.phase === "confirm" ? from.cursor : undefined;
    for (;;) {
      const chunk = await confirmUnscannedRows(person, seen, counts, after);
      if (chunk.done) return counts;
      after = chunk.after;
      const next: PersonScanResume = { phase: "confirm", ...(after === undefined ? {} : { cursor: after }), read: 0, calls: 0 };
      if (await stopHere(next)) return { ...counts, resume: next };
    }
  };

  /** One chunk of a person's scan: the tasks not judged yet, each judged live, and the rows of those that should be nominated and have none written. */
  const reconcileChunk = async (person: NonNullable<Awaited<ReturnType<typeof forPerson>>>, ids: readonly string[], seen: Set<string>, counts: ReconcileCounts): Promise<void> => {
    const fresh = ids.filter((id) => !seen.has(id));
    for (const id of fresh) seen.add(id);
    counts.scanned += fresh.length;
    // The person's rows for these tasks, read BEFORE judging: a task judged stale has its row removed only if it is still the row read here (a row a transition or a People change wrote after the judgement stays). A listing
    // leaves the row of a task that can draw no card to this judgement, so a scanned task's stale row is removed here, not only an unscanned one's (`confirmUnscannedRows`).
    const before = fresh.length === 0 ? [] : await deps.store.getMany(fresh.map((taskId) => waitingRowKey({ companyId, personId: person.personId, taskId })));
    const judged: Array<{ taskId: string; item: DecisionItem | undefined }> = [];
    for (const [index, taskId] of fresh.entries()) {
      const result = await person.judge(taskId);
      if (!result.stale) { judged.push({ taskId, item: result.item }); continue; }
      const stored = before[index];
      const row = stored === undefined ? undefined : waitingRowOf(stored, companyId, person.personId);
      if (row !== undefined) await dropWaitingRow(deps.store, row).catch(() => false);
    }
    counts.nominated += judged.length;
    counts.cards += judged.filter((entry) => entry.item !== undefined).length;
    await repairMissingRows(person.personId, judged, counts);
    await repairAdminPool(judged.map((entry) => entry.taskId));
  };

  /** A plan already waiting at the admin-only spending rule when the pool shipped has no pool row: the scan of its asker writes it (never over a newer one). The person rows' own counts are not touched. */
  const repairAdminPool = async (taskIds: readonly string[]): Promise<void> => {
    for (const taskId of taskIds) {
      const task = await readTask(deps, taskId);
      if (task?.workflow === undefined || task.companyId !== companyId || !waitsOnAdminRule(task)) continue;
      const at = new Date(nowMs()).toISOString();
      if (await repairAdminWaitingRow(deps.store, { companyId, taskId, revision: task.workflow.revision, at, nowMs: nowMs() }).catch(() => false)) log({ event: "decisions.admin_pool_repaired", companyId });
    }
  };

  /**
   * The person's rows whose task the scan did not reach (a task older than the scan's newest 500, or one they were made an owner of long ago): each is judged like any card; a row that still nominates is kept and its expiry
   * renewed, a stale one is removed. So a task that waits for a very long time keeps its row whatever its age. The rows are taken in task id order, `DECISION_RECONCILE_CONFIRM_CHUNK` at a time, from after `after`: `done` says
   * there were no more, `after` is where the next chunk starts.
   */
  const confirmUnscannedRows = async (person: NonNullable<Awaited<ReturnType<typeof forPerson>>>, seen: ReadonlySet<string>, counts: ReconcileCounts, after: string | undefined): Promise<{ done: boolean; after?: string }> => {
    const { rows } = await listWaitingRows(deps.store, companyId, person.personId, WAITING_ROWS_SCAN_MAX);
    const todo = rows.filter((row) => after === undefined || row.taskId > after).sort((left, right) => (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0));
    const chunk = todo.slice(0, DECISION_RECONCILE_CONFIRM_CHUNK);
    for (const row of chunk) {
      if (seen.has(row.taskId)) continue;
      const judged = await person.judge(row.taskId);
      if (judged.stale) await dropWaitingRow(deps.store, row).catch(() => false);
      else if (await renewWaitingRow(deps.store, row, nowMs()).catch(() => false)) counts.renewed += 1;
    }
    return todo.length <= chunk.length ? { done: true } : { done: false, after: chunk.at(-1)!.taskId };
  };

  /**
   * The tasks judged to wait on the person that have no row: each row is written (never over a newer one). A MISS is counted only for a row this scan wrote and then confirmed: the task, read again after the write, still waits at
   * the revision written. A task whose wait ended between its judgement and the row read (a decision made while the scan ran: its row was removed by that decision), or whose row a writer put in that time, is not a miss, and a
   * row written for a wait that ended in that moment is taken back. What stays is a task that waited, at one revision, with no row, and that is what a writer that did not keep the index leaves.
   */
  const repairMissingRows = async (personId: string, judged: ReadonlyArray<{ taskId: string; item: DecisionItem | undefined }>, counts: ReconcileCounts): Promise<void> => {
    if (judged.length === 0) return;
    const have = await deps.store.getMany(judged.map((entry) => waitingRowKey({ companyId, personId, taskId: entry.taskId })));
    for (const [index, entry] of judged.entries()) {
      const stored = have[index];
      // A row that is there and still nominates: its expiry is renewed (a long wait never loses its row to the expiry).
      const row = stored === undefined ? undefined : waitingRowOf(stored, companyId, personId);
      if (row !== undefined && await renewWaitingRow(deps.store, row, nowMs()).catch(() => false)) counts.renewed += 1;
      if (stored !== undefined) continue;
      if (!await writeMissingRow(personId, entry.taskId)) continue;
      counts.repaired += 1;
      if (!await stillWaitingAtWrite(personId, entry.taskId)) { counts.repaired -= 1; continue; }
      counts.missing += 1;
      if (entry.item !== undefined) counts.missingCards += 1;
    }
  };

  const writeMissingRow = async (personId: string, taskId: string): Promise<boolean> => {
    const task = await readTask(deps, taskId);
    const kind = task === undefined ? undefined : nominatesDecision(task);
    if (task?.workflow === undefined || kind === undefined) return false;
    const at = new Date(nowMs()).toISOString();
    return (await deps.store.put({ ...waitingRowPut({ companyId, personId, taskId, revision: task.workflow.revision, kind, at, nowMs: nowMs() }), condition: when.absent() })).applied;
  };

  /** After a row was written: the task still waits at the row's revision (else the row is taken back, if it is still the one written, and the write was no miss). */
  const stillWaitingAtWrite = async (personId: string, taskId: string): Promise<boolean> => {
    const key = waitingRowKey({ companyId, personId, taskId });
    const written = await deps.store.get(key);
    const writtenRow = written === undefined ? undefined : waitingRowOf(written, companyId, personId);
    if (writtenRow === undefined) return false;
    const task = await readTask(deps, taskId);
    if (task?.workflow?.revision === writtenRow.revision && nominatesDecision(task) !== undefined) return true;
    await dropWaitingRow(deps.store, writtenRow).catch(() => false);
    return false;
  };

  /** Who a replayed decision is recorded as: the decider the one plan rule named, or (where the host gives no owner rule) the person as the task's owner. Undefined: nobody. */
  const actingOf = (task: TaskRecord, principal: Principal, decider: PlanDecider | undefined): { actorId: string; role: "TASK_OWNER" | "PROJECT_ADMIN"; authority?: PlanDecider["authority"] } | undefined => {
    if (deps.access.ownerActing === undefined) return { actorId: taskOwnerKey(principal.personId, task.taskId), role: "TASK_OWNER" };
    return decider === undefined ? undefined : { actorId: decider.actor.actorId, role: decider.actor.role, ...(decider.authority === undefined ? {} : { authority: decider.authority }) };
  };
  // The gate's proofs contain a fresh nonce. A dev-route retry has no proof to retain, so validate the already-recorded decision with the engine's historical transition after checking live authority again.
  const replayWorkflow = async (task: TaskRecord, principal: Principal, request: WorkflowDecisionRequest, decider: PlanDecider | undefined): Promise<boolean> => {
    const workflow = task.workflow;
    const prior = workflow?.decisions.find((entry) => entry.requestId === request.requestId);
    if (workflow === undefined || prior === undefined) return false;
    const acting = actingOf(task, principal, decider);
    if (acting === undefined) throw agentXError("TASK_NOT_FOUND", `no task ${task.taskId} of yours`);
    const artifact = workflow.artifacts.find((entry) => entry.sha256 === request.artifactDigest);
    const loaded = artifact === undefined ? undefined : await loadWorkflowDocument(textReaderOf(blobs), artifact, {}).catch(() => undefined);
    const planDecisions = loaded?.format === "structured" ? loaded.plan.decisions.map((entry) => ({ id: entry.id, optionIds: entry.options.map((option) => option.id), recommended: entry.recommended })) : undefined;
    try {
      transitionWorkflowDecision(workflow, { ...request, workBreakdownDigest: request.workBreakdownDigest ?? prior.workBreakdownDigest }, { actorId: acting.actorId, role: acting.role }, { now: new Date(nowMs()).toISOString(), allowedSkipStages: [], ...(acting.authority === undefined ? {} : { authority: acting.authority }), ...(planDecisions === undefined ? {} : { decisions: planDecisions }) });
    } catch (error) {
      if (error instanceof WorkflowTransitionError) throw agentXError("IDEMPOTENCY_CONFLICT", error.message);
      throw error;
    }
    return true;
  };

  /**
   * FAKES-PROD (owner decision 12-13): a plan approved by a person the plan rule let approve it ALSO approves the pending fakes its card showed (the drafted sets of the task's project from no later than the plan). Never fails
   * the plan's approval: a set the store refuses stays pending on the company card.
   */
  const fakesWithPlan = async (task: TaskRecord, personId: string, outcome: DecisionOutcome, artifact: WorkflowArtifact | undefined): Promise<void> => {
    if (options.fixtures === undefined || outcome !== "approve" || artifact?.type !== "plan") return;
    const approved = await approvePlanFakes({ store: deps.store, fixtures: options.fixtures }, { orgId: companyId, project: task.project, before: artifact.createdAt, actor: personId, log });
    if (approved.length > 0) log({ event: "fixtures.approved_with_plan", companyId, taskId: task.taskId, count: approved.length });
  };

  // The retired dev route's body goes to the same subject and gate as the cards; no token or body can choose an approver.
  const decideWorkflow = async (caller: DeployedDecisionCaller, taskId: string, request: WorkflowDecisionRequest): Promise<void> => {
    const decided = await planDecidedTask(caller.principal, taskId);
    const personId = personOfCaller(companyId, caller);
    if (decided === undefined || personId === undefined) throw agentXError("TASK_NOT_FOUND", `no task ${taskId} of yours`);
    const { task } = decided;
    if (await replayWorkflow(task, caller.principal, request, decided.decider)) return;
    const artifact = task.workflow?.artifacts.find((entry) => entry.sha256 === request.artifactDigest);
    if (artifact === undefined || !["plan", "requirements", "design"].includes(artifact.type)) throw agentXError("IDEMPOTENCY_CONFLICT", "this decision is out of date; refresh the task and try again");
    if (request.decision === "SKIP") throw agentXError("CONFIG_INVALID", "this workflow stage cannot be skipped");
    const outcome = request.decision === "APPROVE" ? "approve" : request.decision === "REJECT" ? "reject" : "request_changes";
    const kind = artifact.type;
    const card = { cardId: `approve_${kind}:${taskId}`, contentVersion: artifact.sha256 };
    const credential = await proofs.issue({ companyId, personId, requestId: request.requestId, kind, taskId, revision: request.expectedRevision, artifactDigest: request.artifactDigest!, outcome, card });
    if (credential.method !== proofs.method || typeof credential.token !== "string" || credential.token === "") throw agentXError("FORBIDDEN", "That person cannot decide this.");
    const { requestId, expectedRevision, artifactDigest, decision: _decision, reason, ...details } = request;
    void _decision;
    const result = await toolDecisions.gate.decide({ companyId, kind: WORKFLOW_DOCUMENT_KIND, subjectId: taskId, requestId, outcome, seen: { revision: expectedRevision, artifactDigest: artifactDigest! }, credentials: [credential], reason, details, card });
    if (result.status !== "refused") return await fakesWithPlan(task, personId, outcome, artifact);
    if (["stale", "not_waiting", "request_id_reused", "proof_already_used"].includes(result.reason)) throw agentXError("IDEMPOTENCY_CONFLICT", "this decision is out of date; refresh the task and try again");
    // The gate's refusal says its own words (a fixed sentence, never a token): they are logged and shown, not folded into the one line "That isn't available" (beta 2026-12-12: an approval refused for its reason read as unavailable).
    log({ event: "core_engine.workflow_decision_refused", companyId, reason: result.reason, detail: result.detail });
    throw agentXError("CONFIG_INVALID", result.detail, { said: result.detail });
  };

  /** One act: the person's live authority again, then the point's proof, then the gate (through the workflow decision). Anything that does not hold is refused; nothing is decided. */
  const act = (outcome: DecisionOutcome, run: NonNullable<KindHandler<ProvingCaller>["reject"]>) => async (caller: DeployedDecisionCaller, input: PerformInput & { reason?: string }): Promise<PerformOutcome> => {
    const personId = personOfCaller(companyId, caller);
    if (personId === undefined) return { kind: "refused", reason: "forbidden" };
    const task = (await planDecidedTask(caller.principal, input.item.taskId))?.task;
    if (task === undefined) return { kind: "refused", reason: "forbidden" };
    const binding = input.item.binding;
    if (binding === undefined) return { kind: "refused", reason: "stale" };
    const kind = APPROVAL_KIND_OF[input.item.kind];
    if (kind === undefined) return { kind: "refused", reason: "unsupported" };
    let credential: Credential;
    try {
      credential = await proofs.issue({
        companyId, personId, requestId: input.requestId, kind, taskId: task.taskId,
        revision: binding.revision, artifactDigest: binding.artifactDigest, outcome,
        // The card at the document version the gate is given (`workflowDocumentHandler`): the same card the gate names to the point.
        card: { cardId: input.card.id, contentVersion: binding.artifactDigest },
      });
    } catch {
      log({ event: "core_engine.decision_proof_unavailable", companyId });
      return { kind: "refused", reason: "forbidden" };
    }
    if (credential === null || typeof credential !== "object" || credential.method !== proofs.method || typeof credential.token !== "string" || credential.token === "") return { kind: "refused", reason: "forbidden" };
    const done = await run({ orgId: companyId, developerId: caller.developerId, credentials: [{ method: credential.method, token: credential.token }] }, input as PerformInput & { reason: string });
    if (done.kind === "done") await fakesWithPlan(task, personId, outcome, task.workflow?.artifacts.find((entry) => entry.sha256 === binding.artifactDigest));
    return done;
  };
  const deployedHandler: KindHandler<DeployedDecisionCaller> = {
    approve: act("approve", (who, input) => handler.approve(who, input)),
    reject: act("reject", (who, input) => handler.reject!(who, input)),
    requestChanges: act("request_changes", (who, input) => handler.requestChanges!(who, input)),
  };
  const kfAct = (outcome: "approve" | "reject") => async (caller: DeployedDecisionCaller, input: PerformInput): Promise<PerformOutcome> => {
    const personId = personOfCaller(companyId, caller), binding = input.item.binding;
    if (caller.webApp !== true || personId === undefined) return { kind: "refused", reason: "forbidden" };
    if (binding === undefined || input.item.kind !== "fix_setup") return { kind: "refused", reason: "stale" };
    const credential = await proofs.issue({ companyId, personId, requestId: input.requestId, kind: "known_failing", taskId: input.item.subjectId, revision: binding.revision, artifactDigest: binding.artifactDigest, outcome, card: { cardId: input.card.id, contentVersion: input.item.contentVersion } });
    const result = await kfGate.decide({ companyId, kind: "known_failing", subjectId: input.item.subjectId, requestId: input.requestId, outcome, seen: binding, credentials: [credential], card: { cardId: input.card.id, contentVersion: input.item.contentVersion }, details: { webApp: true } });
    return result.status === "refused" ? { kind: "refused", reason: CARD_REFUSAL_OF_GATE[result.reason] } : { kind: "done" };
  };
  // The same live rule as the listing's: a company owner or admin, or the project's administrator, decides a fake of the project.
  const mayDecideFake = async (caller: DeployedDecisionCaller, project: string): Promise<boolean> => {
    const person = await forPerson(caller);
    if (person === undefined) return false;
    return roleMay(person.viewer.role, "project.environment.save") || roleMay(person.viewer.role, "project.environment.save", { name: project, role: await liveGrant(person.live, person.personId, project).catch(() => undefined) });
  };
  const fixtureHandler: KindHandler<DeployedDecisionCaller> | undefined = options.fixtures === undefined ? undefined : fixtureCardActs<DeployedDecisionCaller>({ fixtures: options.fixtures, companyId, personOf: (caller) => personOfCaller(companyId, caller), mayAnswer: mayDecideFake });
  const performer: DecisionPerformer<DeployedDecisionCaller> = createDecisionPerformer<DeployedDecisionCaller>({ ...Object.fromEntries(WORKFLOW_DOCUMENT_CARD_KINDS.map((kind) => [kind, deployedHandler])), ...(fixtureHandler === undefined ? {} : { approve_fixture_set: fixtureHandler }), fix_setup: { approve: kfAct("approve"), reject: kfAct("reject") }, approve_spend: keepGoingCardActs({ deps, companyId, ownTask, personOf: (caller) => personOfCaller(companyId, caller) }) });

  return {
    decideWorkflow, sources, performer, store: documentDecisionStore({ store: deps.store, now: nowMs }), now: nowMs, reconcilePerson, omissionLog: companyLog(companyId, log),
    // As in Code: a high-risk document is approved on its card (the gate asks the point for the strong proof itself), with its evidence opened first.
    highOnCard: new Set<string>(WORKFLOW_DOCUMENT_CARD_KINDS), evidenceFirstOnHigh: new Set<string>(WORKFLOW_DOCUMENT_CARD_KINDS),
  };
}

// ---- how we work

/**
 * How we work for one company: the repository's file through the company's code host, with the deployment's code settings. Undefined (not served) without a registered code host or without the
 * settings: the answer would otherwise be "no file" or the laptop's fixed settings, which says something untrue about the company.
 */
export function deployedPlaybook(options: { runtime: CoreRuntime; registry: AdapterRegistry; codeSettings: CodeSettingsReader | undefined; scans?: PlaybookServiceDeps["scans"] }): PlaybookService | undefined {
  const { runtime, registry, codeSettings } = options;
  if (codeSettings === undefined || registry.names("code-host").length === 0) return undefined;
  const deps = runtime.flow.deps;
  const projects = createStoreProjectSource(deps.store, runtime.companyId);
  return createPlaybookService({
    companyId: runtime.companyId, store: deps.store, audit: deps.audit, projects, codeSettings, now: () => deps.now?.() ?? new Date(), scans: options.scans,
    // The rules kept in the app are shown on How we work beside the repository's file and are what the rules route reads and writes (the file is only read, never written).
    appRules: true,
    source: createCodeHostPlaybookSource({ companyId: runtime.companyId, projects, codeHosts: registry, now: () => (deps.now?.() ?? new Date()).getTime() }),
  });
}

// ---- the parts the broker's root adds to each company's wiring

export interface DeployedDevWiringInputs {
  runtime: CoreRuntime;
  registry: AdapterRegistry;
  env?: NodeJS.ProcessEnv;
  people: DeployedPeople;
  /** The approvers point's proof issuer (lane L2a). Absent: no decision cards. */
  decisionProofs?: DecisionProofIssuer | undefined;
  /** The company's code settings. Absent: no how we work. */
  codeSettings?: CodeSettingsReader | undefined;
  /** The install's fixture store, for the fake cards. Absent: none. */
  fixtures?: Pick<FixtureStore, "review" | "approve" | "reject"> | undefined;
  /** The free scan of each of a project's repositories, for How we work's Check step (the answers' code repositories through the scan memo). Absent: the Check step says nothing from the scan. */
  scans?: PlaybookServiceDeps["scans"];
  log?: (entry: Record<string, unknown>) => void;
}

/** Lane L11's part of one company's `CoreDevWiring`: the session levels always, the decision cards with the point's proof issuer, how we work with a code host and the settings. */
export function deployedDevWiringParts(inputs: DeployedDevWiringInputs): Pick<CoreDevWiring, "members" | "decisions" | "workflowDecision" | "playbook" | "prFeedback" | "planFakes"> {
  const playbook = deployedPlaybook({ runtime: inputs.runtime, registry: inputs.registry, codeSettings: inputs.codeSettings, scans: inputs.scans });
  const decisions = inputs.decisionProofs === undefined ? undefined : deployedDecisionCards({ runtime: inputs.runtime, registry: inputs.registry, people: inputs.people, proofs: inputs.decisionProofs, ...(inputs.env === undefined ? {} : { env: inputs.env }), involvedTaskIds: (caller) => involvedTaskIds(inputs.runtime.flow.deps, caller.principal), ...(inputs.fixtures === undefined ? {} : { fixtures: inputs.fixtures }), ...(inputs.log === undefined ? {} : { log: inputs.log }) });
  return {
    prFeedback: hostedPrFeedbackRoutes(inputs.runtime.flow.deps),
    members: deployedSessionMembers(inputs.runtime.companyId, inputs.people),
    ...(decisions === undefined ? {} : { decisions, workflowDecision: decisions.decideWorkflow }),
    ...(playbook === undefined ? {} : { playbook }),
    ...(inputs.fixtures === undefined ? {} : { planFakes: planFakesReader({ store: inputs.runtime.flow.deps.store, fixtures: inputs.fixtures }, inputs.runtime.companyId) }),
  };
}

/** FAKES-PROD: the plan card's `fakes` group lines for a project's plan stored at `before` (core-host/plan-fakes.ts; the same rule the approval reads). */
const planFakesReader = (deps: PlanFakesDeps, companyId: OrgId) => async (project: string, before: string): Promise<PlanFakeLine[]> =>
  (await planFakesOf(deps, companyId, project, before)).map((fake) => ({ service: fake.service, from: fake.from, sourceHost: fake.sourceHost, calls: fake.calls }));
