// S1: the task action registry on the hosted core, in process (no HTTP request is made or faked). `CoreDevRoutes.taskActions` answers what one task offers a person now; `CoreDevRoutes.taskAction` takes a press (or the describe of one)
// that a chat surface made, as a request for the registry to judge again (`core/task-actions`): the chat account is the caller's own NOW (the same person resolver and workspace checks as the chat decision), the surface is bound HERE
// (the audit names the chat, never anything the press says), and the move is made under the chat link's own fence where the chat account is a link.
//
// What this file adds to the registry, and nothing else: the host's capabilities (the plan's card facts and its decision through the approval gate with the chat's method, the merge core's own press, the People moves) and the chat account
// checks. Every right is still the registry's `who` rule and the engine's own.
import {
  AgentXError, ON_THE_WEBSITE_MESSAGE, WorkflowDecisionRequestSchema, companyLog, type ActionDescription, type ActionOffer, type ActionResult, type ActionValues, type ActorRef, type ConversationRef, type InputField, type OrgId, type OrgRole, type ConfirmLines,
} from "@agentx/contracts";
import { channelLinkFence } from "../core/channel/links.js";
import { tenantIsCompanys } from "../core/channel/company.js";
import { sessionPageUrl } from "../core/decisions/open-path.js";
import { auditViaCaller } from "../core/audit-read/index.js";
import type { DecisionGate } from "../core/decisions/approval-gate.js";
import { WORKFLOW_DOCUMENT_CARD_KINDS } from "../core/decisions/performer.js";
import { logDecisionOmissions, projectDecisionCards } from "../core/decisions/project.js";
import { WORKFLOW_DOCUMENT_KIND } from "../core/decisions/workflow-subject.js";
import { developerIdOf } from "../core/sessions/create.js";
import { approvalInputsOf, overrideInputsOf, describeAction, performRegistryAction, type ApprovalInput, type ActionCaller, type ActionEnv, type MergeHost, type PeopleHost, type PlanFacts, type PlanHost } from "../core/task-actions/index.js";
import { isRefusal, judgeNow, refusal, type Judged } from "../core/task-actions/judge.js";
import { parseBody } from "../core/task-flow/owner-round.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { readTask } from "../core/task-flow/reads.js";
import { queueBlockOf, type QueueBlock } from "../core/task-flow/task-queue-read.js";
import { readsOwnQueue } from "./app/task-view.js";
import { mergeHostHoldOf, mergeNoCiOf, taskStandingFor, type StandingOptions, type TaskStanding } from "../core/task-view/index.js";
import { mergeRowOf } from "../core/task-view/view-more.js";
import { readTaskStandings } from "../core/merge/merge-standing.js";
import { proofSummaryOfTask } from "../core/build-step/requirement-proof.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import type { ChatThreads } from "./chat-threads.js";
import { chatApprovalMethod, chatPressToken } from "./hosted-chat-approval.js";
import { fencedFlow } from "./parity-task-actions.js";
import { hostedMergePressAsPerson, hostedMergeReadiness, hostedMergeStanding, type HostedMergeInput } from "./hosted-merge-routes.js";
import type { CompanyMembership, CoreDevWiring, DeployedCaller, DeployedDecisionCaller } from "./dev-routes.js";
import type { CoreRuntime } from "./core-runtime.js";
import { orIfNotMembershipFailure } from "../core/membership-read.js";
import { memoizedRead } from "../core/request-read-memo.js";
import { WEB_APPROVAL_REASON } from "../core/design-review/approval.js";
import { withSharedDocumentLoads } from "../developer/plan-document-reader.js";
import { sourceStopHostOf } from "./company-records-gateway.js";

/** What the hosted install gives the registry for a chat: the chat seam (which company a workspace is, which person an account is), the install's proof key, and the company's approval gate. */
export interface TaskActionChat {
  threads: Pick<ChatThreads, "companyOf" | "adapterFor" | "personOf">;
  proofKey: Buffer;
  /** The company's decision gate (the web's, with the chat's method offered): rebuilt per press, as the chat decision's is. */
  gateFor(runtime: CoreRuntime, companyId: OrgId): Promise<DecisionGate> | DecisionGate;
}

/** The chat account that pressed, with the conversation (the thread's own workspace) the card is in. Set only by the broker's Slack event, never copied from a body. */
export interface ChatPresser { conversation: ConversationRef; actor: ActorRef }

export type TaskActionInput =
  | ({ mode: "describe"; actionId: string; taskId: string; binding: unknown; values?: ActionValues | undefined } & ChatPresser)
  | ({ mode: "perform"; actionId: string; taskId: string; binding: unknown; values?: ActionValues | undefined; confirmDigest?: string | undefined; requestKey: string } & ChatPresser);

export type TaskActionAnswer = { mode: "describe"; description: ActionDescription } | { mode: "perform"; result: ActionResult };

export interface TaskActionMount { runtime: CoreRuntime; wiring: CoreDevWiring }

/** One press of the web's action door (`POST /v1/dev/tasks/{taskId}/actions/{actionId}`): the task and action the path names, and the body's `requestId`, the `version` the person saw and their `confirmed`. */
export interface TaskDoorPress {
  taskId: string; actionId: string; requestId: string; version?: number | undefined; confirmed?: true | undefined;
  /** The digest of the confirm the person said yes to (the one the door answered with): a held move is made only on that confirm. */
  confirmDigest?: string | undefined;
  /** The move's form as the person filled it (a plan approval's reason, run limit, left-out acceptance and checks): judged by the registry's own rules for the move, never trusted. */
  values?: ActionValues | undefined;
}
/**
 * What the door answers, in the registry's terms. `refused`/`done` are the registry's own result. `moved`: the task is no longer at the version the person saw (nothing was done), with the version it is at. `confirm`: the move waits for the
 * person's yes (nothing was done), with the words to show and the digest of what they say (`confirm_changed`: the person said yes to another confirm than the one shown now, so nothing was done and the new one is here). `not_served`: this deployment does not serve the owner's moves for this person's company.
 */
export type TaskDoorAnswer = { kind: "result"; result: ActionResult } | { kind: "moved"; version: number } | { kind: "confirm" | "confirm_changed"; words: string; digest: string; /** The confirm as lines (title, one line each, the button), whole: nothing cut. */ lines: ConfirmLines; /** JOURNEY-CODE: the form the move needs, with the confirm (Close with unpublished work asks for its `discard` choice here). */ fields?: InputField[] | undefined } | { kind: "not_served" };

/** How long a finished press is remembered, and how many are kept: a double press (a double click, a retry after a lost answer) is the same press for this long. */
const PRESS_MEMORY_MS = 10 * 60_000;
const PRESS_MEMORY_MAX = 2_000;
/** The words a held confirmation carries (the cloud reads at most 300 characters of them). */
const CONFIRM_WORDS_MAX = 300;

export interface TaskActionRoutesOptions {
  companyOf(caller: DeployedCaller): Promise<CompanyMembership | undefined>;
  mount(companyId: string): Promise<TaskActionMount>;
  chat: TaskActionChat | undefined;
  now: () => number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

const ORG_ID = /^org_[0-9a-z]{20}$/u;

function callerOf(deployed: DeployedCaller, role: OrgRole): ActionCaller {
  return { principal: deployed.principal, ...(deployed.slackUserId === undefined ? {} : { slackUserId: deployed.slackUserId }), ...(deployed.client === undefined ? {} : { client: deployed.client }), companyRole: role };
}

const decisionCallerOf = (caller: ActionCaller, companyId: string): DeployedDecisionCaller => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- legacy sign-in claims are dropped
  const { authTime: _authTime, methods: _methods, ...principal } = caller.principal;
  return { orgId: companyId, developerId: developerIdOf(caller.principal), principal };
};

/**
 * The plan's card facts for this person (what a plan decision shows and what a raised limit asks), for any surface: one task's card, asked for that task ALONE (`only`: a press never needs the company's other cards; listing them all was ~2,000
 * reads and ~15 s of one Approve), and asked for ONCE per press however many steps of it (offered, described, performed) want them.
 */
function planFactsHostFor(input: { runtime: CoreRuntime; wiring: CoreDevWiring }): Pick<PlanHost, "facts"> {
  const { runtime, wiring } = input;
  const companyId = runtime.companyId;
  const factsOfTask = new Map<string, Promise<PlanFacts | undefined>>();
  async function readFacts(caller: ActionCaller, task: TaskRecord): Promise<PlanFacts | undefined> {
    const sources = wiring.decisions?.sources;
    if (sources === undefined) return undefined;
    const decisionCaller = decisionCallerOf(caller, companyId);
    const [items, locks] = await Promise.all([sources.list(decisionCaller, new Set(), { subjectId: task.taskId }), sources.locks(decisionCaller)]);
    const item = items.find((candidate) => candidate.taskId === task.taskId && WORKFLOW_DOCUMENT_CARD_KINDS.includes(candidate.kind));
    if (item === undefined) return undefined;
    const projection = projectDecisionCards([item], { locks });
    logDecisionOmissions(projection, (entry) => { companyLog(companyId, runtime.flow.deps.log ?? (() => undefined))(entry); });
    const card = projection.cards[0];
    if (card === undefined) return undefined;
    const reasonRequired = item.kind === "approve_design" && (item.review?.blockers.length ?? 0) > 0;
    const files = "files" in item ? item.files.length : undefined;
    return {
      risk: card.risk, riskReasons: card.riskReasons, reasonRequired, next: card.next.text,
      ...(card.runLimit === undefined ? {} : { runLimit: card.runLimit }), ...(card.notInPlan === undefined ? {} : { notInPlan: card.notInPlan }), ...(files === undefined ? {} : { filesTouched: files }),
    };
  }
  return {
    // One press is one person on one task at one moment: the first answer is the press's answer (a rejected read is read again, never kept).
    facts(caller, task): Promise<PlanFacts | undefined> {
      const kept = factsOfTask.get(task.taskId);
      if (kept !== undefined) return kept;
      const read = readFacts(caller, task);
      factsOfTask.set(task.taskId, read);
      read.catch(() => { if (factsOfTask.get(task.taskId) === read) factsOfTask.delete(task.taskId); });
      return read;
    },
  };
}

/**
 * The plan's card facts for this person, and the decision through the approval gate with the chat's method (`hosted-chat-approval.ts`): the same gate, the same approvers, the same refusals as the web.
 */
export function planHostFor(input: { runtime: CoreRuntime; wiring: CoreDevWiring; chat: TaskActionChat; presser: ChatPresser; fence: ReturnType<typeof channelLinkFence>[] }): PlanHost {
  // The gate builds its audit on the runtime's own sink: it is stamped with the surface (`via`, from the verified chat) so the decision's audit row says Slack as every other move of this entry does.
  const stamped = (runtime: CoreRuntime): CoreRuntime => ({ ...runtime, flow: { ...runtime.flow, deps: { ...runtime.flow.deps, audit: auditViaCaller(runtime.flow.deps.audit, input.presser.actor.channel) } } });
  const { runtime, chat, presser } = input;
  const companyId = runtime.companyId;
  return {
    ...planFactsHostFor(input),
    async decide(decision) {
      if (decision.binding.digest === undefined) return { status: "refused", reason: "stale" };
      // A chat cannot take a typed reason, so it never goes past the plan check's lock: the registry does not offer it there, and a decision that carries one is refused here too.
      if (decision.overridePlanCheck !== undefined) return { status: "refused", reason: "method_not_allowed" };
      const gate = await chat.gateFor(stamped(runtime), companyId);
      const outcome = decision.outcome;
      const token = chatPressToken(chat.proofKey, {
        companyId, requestId: decision.requestId, revision: decision.binding.revision, artifactDigest: decision.binding.digest, outcome, tenant: presser.actor.tenant, userId: presser.actor.userId,
      });
      const details = {
        ...(decision.selectedOptionalCheckIds === undefined ? {} : { selectedOptionalCheckIds: decision.selectedOptionalCheckIds }),
        ...(decision.acknowledgedRunLimitUsd === undefined ? {} : { acknowledgedRunLimitUsd: decision.acknowledgedRunLimitUsd }),
        ...(decision.acknowledgedNotInPlan === undefined ? {} : { acknowledgedNotInPlan: decision.acknowledgedNotInPlan }),
        ...(decision.trustedCheckIds === undefined || decision.trustedCheckIds.length === 0 ? {} : { trustedCheckIds: decision.trustedCheckIds }),
      };
      const result = await gate.decide({
        companyId, kind: WORKFLOW_DOCUMENT_KIND, subjectId: decision.task.taskId, requestId: decision.requestId, outcome, seen: { revision: decision.binding.revision, artifactDigest: decision.binding.digest },
        credentials: [{ method: chatApprovalMethod(presser.conversation.channel), token, claimedAccount: { provider: presser.conversation.channel, tenant: presser.actor.tenant, accountId: presser.actor.userId } }],
        ...(decision.reason === undefined ? {} : { reason: decision.reason }), fence: input.fence, details,
      });
      if (result.status === "refused") return { status: "refused", reason: result.reason };
      return { status: result.status === "replayed" ? "replayed" : "decided" };
    },
  };
}

/**
 * The plan's card facts, and the decision as the web's own: the SAME call the retired `POST .../workflow/decision` makes (`wiring.workflowDecision`: the live person, the task's owner by the web's own rule, the project grant, the risk ladder,
 * the stale-revision and spend refusals are that call's). The registry's rule for who may decide is judged first; nothing is widened. The facts come from the same card the chat press reads. Undefined where the install wires no decision.
 */
export function webPlanHostFor(input: { runtime: CoreRuntime; wiring: CoreDevWiring; deployed: DeployedCaller }): PlanHost | undefined {
  const { runtime, wiring, deployed } = input;
  const decideWorkflow = wiring.workflowDecision;
  if (decideWorkflow === undefined) return undefined;
  return {
    ...planFactsHostFor(input),
    // The web's own decision route decides every risk: its ladder (who may approve what, the strong method) is the call's, not this file's.
    decidesHighRisk: true,
    async decide(decision) {
      if (decision.binding.digest === undefined) return { status: "refused", reason: "stale" };
      const request = parseBody(WorkflowDecisionRequestSchema, {
        requestId: decision.requestId, expectedRevision: decision.binding.revision, artifactDigest: decision.binding.digest,
        decision: decision.outcome === "approve" ? "APPROVE" : decision.outcome === "reject" ? "REJECT" : "REQUEST_CHANGES",
        reason: decision.reason ?? WEB_APPROVAL_REASON,
        ...(decision.overridePlanCheck === undefined ? {} : { overridePlanCheck: decision.overridePlanCheck }),
        ...(decision.selectedOptionalCheckIds === undefined ? {} : { selectedOptionalCheckIds: decision.selectedOptionalCheckIds }),
        ...(decision.trustedCheckIds === undefined || decision.trustedCheckIds.length === 0 ? {} : { trustedCheckIds: decision.trustedCheckIds }),
        ...(decision.acknowledgedRunLimitUsd === undefined ? {} : { acknowledgedRunLimitUsd: decision.acknowledgedRunLimitUsd }),
        ...(decision.acknowledgedNotInPlan === undefined ? {} : { acknowledgedNotInPlan: decision.acknowledgedNotInPlan }),
      });
      // Its refusals are the old route's own (a task that is not yours, a decision out of date): thrown, and judged into the registry's refusals by the press.
      await decideWorkflow({ ...decisionCallerOf({ principal: deployed.principal }, runtime.companyId), ...(deployed.webApp === true ? { webApp: true } : {}) }, decision.task.taskId, request);
      return { status: "decided" };
    },
  };
}

/** The merge core's own press, as the person: its WHO rule, its lock, its audit and its gates, bound to the heads and risk the confirm showed. */
function mergeHostFor(input: { runtime: CoreRuntime; flow: TaskFlowDeps; wiring: CoreDevWiring; membership: CompanyMembership; now: () => number; audit: TaskFlowDeps["audit"]; log: TaskActionRoutesOptions["log"] }): MergeHost | undefined {
  const { wiring, membership } = input;
  const merge = wiring.merge;
  if (merge === undefined) return undefined;
  const inputFor = (caller: ActionCaller, taskId: string): HostedMergeInput => ({
    request: { method: "POST", path: `/v1/app/tasks/${taskId}/merge`, headers: {} }, path: `/v1/app/tasks/${taskId}/merge`, principal: caller.principal, companyId: membership.companyId, role: membership.role,
    flow: input.flow, wiring: merge, audit: input.audit, now: input.now, ...(input.log === undefined ? {} : { log: input.log }),
  });
  return {
    async standing(caller, task) {
      const found = await hostedMergeStanding(inputFor(caller, task.taskId), merge, task.taskId).catch(() => undefined);
      return { may: found?.may !== undefined };
    },
    async readiness(caller, task) {
      return await hostedMergeReadiness(inputFor(caller, task.taskId), merge.merge(input.audit), task);
    },
    async press(caller, task, body) {
      const found = await hostedMergeStanding(inputFor(caller, task.taskId), merge, task.taskId);
      if (found.may === undefined) throw new AgentXError("FORBIDDEN", "FORBIDDEN: only the task's owner, a co-owner, a project admin or a company admin can merge this task", 403, { reason: "not_yours", writes: "none" });
      await hostedMergePressAsPerson(inputFor(caller, task.taskId), merge, task.taskId, found.may, body);
    },
  };
}

/** The refusal of a move whose chat account was unlinked while the request ran. */
const unlinkedMidRequest = (): AgentXError => new AgentXError("SLACK_ACCOUNT_NOT_LINKED", "SLACK_ACCOUNT_NOT_LINKED: the chat account is no longer linked", 403, { reason: "not_linked", writes: "none" });

/**
 * The writes that cannot join the core store's transaction (the merge on GitHub, and the People write in the state table) read the chat link AGAIN, just before they are made, so an unlink that landed since the press was checked refuses them
 * (the window is that one call). Everything that does commit through the core store carries `channelLinkFence` itself.
 */
export function relinkedBefore(recheck: () => Promise<boolean>): { merge(host: MergeHost | undefined): MergeHost | undefined; people(host: PeopleHost | undefined): PeopleHost | undefined } {
  const guard = async (): Promise<void> => { if (!(await recheck())) throw unlinkedMidRequest(); };
  return {
    merge: (host) => host === undefined ? undefined : { ...host, press: async (caller, task, body) => { await guard(); await host.press(caller, task, body); } },
    people: (host) => host === undefined ? undefined : { ...host, takeOwnership: async (caller, task, body) => { await guard(); await host.takeOwnership(caller, task, body); } },
  };
}

export function peopleHostFor(wiring: CoreDevWiring, runtime: CoreRuntime): PeopleHost | undefined {
  const people = wiring.taskRules?.people;
  if (people === undefined) return undefined;
  const ofTask = (caller: ActionCaller, task: TaskRecord) => ({ person: { developerId: caller.principal.personId, name: caller.principal.displayName }, companyId: runtime.companyId, task: task as unknown as Record<string, unknown> });
  return {
    view: async (caller, task) => {
      const view = await people.view(ofTask(caller, task)).catch(() => undefined);
      return view === undefined ? undefined : { lines: view.people.map((person) => `${person.you ? "You" : person.name}: ${person.role}`).concat(view.orphaned ? ["Nobody owns this task now."] : []) };
    },
    canTakeOwnership: async (caller, task) => {
      // A task that is clearly not up for take-over (almost every read: it has a live owner) is answered from the cheap read; only a task that may be taken over (or whose cheap read did not say) reads the whole view, as before.
      if (await people.takeOverRuledOut?.(ofTask(caller, task)).catch(() => false) === true) return undefined;
      const view = await people.view(ofTask(caller, task)).catch(() => undefined);
      return view !== undefined && view.canTakeOwnership ? { peopleRevision: view.revision } : undefined;
    },
    takeOwnership: async (caller, task, request) => { await people.takeOwnership({ ...ofTask(caller, task), ...request }); },
  };
}

/** The surface the audit names for a press of the web's door: the page, as the page's own security accept does. */
const DOOR_VIA = "page";

/**
 * The confirm's words as one sentence, for a client that can show only a line (never empty, and NEVER longer than `CONFIRM_WORDS_MAX`: the cloud answers 502 to a longer one). The risk lines ("Risk: high." and each reason under it) are the part
 * most likely to matter and go in first, whole. The lines after them (the run limit, the files, what approving starts) are added whole while the sentence stays within the limit, and a line that does not fit is left out whole. When the risk
 * lines alone pass the limit, the sentence ends in an ellipsis at the limit (the last reasons are the ones cut). A client that shows lines reads `confirmLines` instead, which holds everything and is never cut.
 */
export function confirmWordsOf(confirm: ConfirmLines): string {
  const flat = (text: string): string => text.replace(/\s+/gu, " ").trim();
  // The risk lines: "Risk: ..." and the bullets that follow it directly (each a reason).
  const riskAt = new Set<number>();
  let inRisk = false;
  for (const [index, line] of confirm.lines.entries()) {
    inRisk = line.startsWith("Risk:") || (inRisk && line.startsWith("- "));
    if (inRisk) riskAt.add(index);
  }
  let words = flat([confirm.title, ...confirm.lines.filter((_line, index) => riskAt.has(index))].join(" "));
  for (const [index, line] of confirm.lines.entries()) {
    if (riskAt.has(index)) continue;
    const next = flat(`${words} ${line}`);
    if (next.length <= CONFIRM_WORDS_MAX) words = next;
  }
  if (words.length > CONFIRM_WORDS_MAX) words = `${words.slice(0, CONFIRM_WORDS_MAX - 1).trimEnd()}…`;
  return words || confirm.button;
}

/**
 * The actions whose press must name the `version` the person saw: the plan's three decisions and the merge. Their binding is "what was shown", and a routine plan has no confirm, so `version` is the only thing tying the yes to the view. A press of
 * one of them with no `version` is refused (`needs_input`, nothing written), never taken as "the one offered now". Every other action keeps its optional `version`.
 */
const VERSION_REQUIRED: ReadonlySet<string> = new Set(["plan.approve", "plan.request-changes", "plan.reject", "task.merge"]);

/**
 * JOURNEY-CODE (J16): a merge is pressed only from the Rovara website's own sign-in client (`webApp`: DEC 254zzz91, `hosted-merge-routes.ts` `routeOf`). The door builds the merge's input itself and calls its press directly, which does not run that
 * route's rule, so a token of another client with the person's rights could merge through the door. Asked after the person is known to act on the task (a stranger still hears "no such task") and before anything is read or done. A chat press
 * (Slack's confirm dialog, DEC 254zzz477) is not the door and is unchanged.
 */
function websiteOnly(actionId: string, deployed: DeployedCaller): ReturnType<typeof refusal> | undefined {
  return actionId === "task.merge" && deployed.webApp !== true ? { ...refusal("FORBIDDEN", "needs_web"), said: ON_THE_WEBSITE_MESSAGE } : undefined;
}

/** The door's fence on the view the person saw: a task whose version is not the one sent is stale (nothing is done), and `moved` says what version it is at. */
function versionFence(press: TaskDoorPress): { between: (task: TaskRecord) => ReturnType<typeof refusal> | undefined; moved: () => number | undefined } {
  let moved: number | undefined;
  return {
    between: (task) => {
      if (press.version === undefined) return VERSION_REQUIRED.has(press.actionId) ? refusal("TASK_ACTION_NEEDS_INPUT", "needs_input") : undefined;
      const current = task.workflow?.revision ?? 0;
      if (press.version === current) return undefined;
      moved = current;
      return refusal("TASK_ACTION_STALE", "stale");
    },
    moved: () => moved,
  };
}

/** Whether the press already carries a (non-empty) value for the form field with this id. */
function answeredByPress(values: TaskDoorPress["values"], id: string): boolean {
  const value = values?.[id];
  return Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.trim() !== "";
}

/**
 * A move with a confirm is made only on the confirm the person said yes to: they send back its digest (what the heads, the risk and the limit shown were), and Code refuses a yes to any other (the registry checks it again before the write).
 * Either the press goes on (with the digest it carries, if the move has a confirm) or the answer is here: a refusal of the describe, the confirm to show, or the new confirm of a yes that is no longer to the one shown.
 */
async function confirmStep(env: ActionEnv, caller: ActionCaller, press: TaskDoorPress, judged: Judged, reuse = true): Promise<{ confirmDigest?: string } | { answer: TaskDoorAnswer }> {
  if (judged.entry.describe === undefined) return {};
  // The press was judged a moment ago (`judgeNow`), so the describe does not judge it again; a confirm asked AGAIN after the move found its heads stale is described from a fresh judgment (`reuse` off), as it always was.
  const described = await describeAction(env, caller, { actionId: press.actionId, taskId: press.taskId, binding: judged.binding, ...(press.values === undefined ? {} : { values: press.values }), ...(reuse ? { judged } : {}) });
  if (described.status === "refused") return { answer: { kind: "result", result: { status: "refused", ...refusal(described.code, described.reason), ...(described.said === undefined ? {} : { said: described.said }) } } };
  if (described.confirm === undefined) return {};
  const digest = described.confirmDigest ?? "";
  // The merge's inputs (the tick for what could not be checked, the reason for a failed requirement) are asked ONCE, on the card, and the press carries them: the confirm asks only for what the press did not already answer.
  const asked = judged.entry.id === "task.merge" ? described.spec.fields.filter((field) => !answeredByPress(press.values, field.id)) : described.spec.fields;
  const fields = asked.length === 0 ? {} : { fields: asked };
  if (press.confirmed !== true || press.confirmDigest === undefined) return { answer: { kind: "confirm", words: confirmWordsOf(described.confirm), digest, lines: described.confirm, ...fields } };
  if (press.confirmDigest !== digest) return { answer: { kind: "confirm_changed", words: confirmWordsOf(described.confirm), digest, lines: described.confirm, ...fields } };
  return { confirmDigest: press.confirmDigest };
}

/**
 * One timing line per press of the door (`core_host.door_press`): the milliseconds of each step (the judgment, the confirm, the move) and the whole, with the action's id and how the press ended. Fixed words and numbers only: never a task, a
 * person, a value or a body. A host with no log writes nothing, and a fault of the log never reaches the press.
 */
function pressTimer(log: TaskActionRoutesOptions["log"], actionId: string): { step<T>(name: "judge" | "confirm" | "perform", run: () => Promise<T>): Promise<T>; done(outcome: string): void } {
  const started = performance.now();
  const steps: Record<string, number> = {};
  let written = false;
  return {
    async step(name, run) {
      const begun = performance.now();
      try { return await run(); } finally { steps[name] = Math.round(((steps[name] ?? 0) + (performance.now() - begun)) * 10) / 10; }
    },
    done(outcome) {
      if (written || log === undefined) return;
      written = true;
      try { log({ component: "core-host", event: "core_host.door_press", action: actionId, outcome, totalMs: Math.round((performance.now() - started) * 10) / 10, steps }); } catch { /* the log never fails a press */ }
    },
  };
}

/** The name a task's standing for one reader is kept under in a request's read memo: the reader, the task at its revision and change time, and how the standing was asked (the offers, the proof, the forms, the settled age). */
export const standingMemoName = (input: { companyId: string; personId: string; role: string | undefined; task: Pick<TaskRecord, "taskId" | "workflow" | "updatedAt"> & { closedAt?: string | undefined }; options?: StandingOptions | undefined }): string =>
  ["standing", input.companyId, input.personId, input.role ?? "", input.task.taskId, input.task.workflow?.revision ?? "", input.task.updatedAt, input.task.closedAt ?? "", input.options?.offers ?? "", input.options?.rowProof === true, input.options?.forms === true, input.options?.settledAfterMs ?? ""].join("\u0000");

/** Whether a list row waits to be merged: the only row whose proof counts are read (for every reader, whatever their moves: the chips show them to all). */
export const rowWaitsForMerge = (view: Pick<TaskStanding["view"], "wait">): boolean => view.wait?.code === "READY_TO_MERGE";

/** The name a task's proof reads (the proof summary and the no-CI mark) are kept under in a request's read memo: the proof is the task's, not the reader's, so it is read once per task at its revision and change time, whoever asks. */
export const rowProofMemoName = (task: Pick<TaskRecord, "taskId" | "workflow" | "updatedAt">): string =>
  ["rowproof", task.taskId, task.workflow?.revision ?? "", task.updatedAt].join("\u0000");

export function createTaskActionRoutes(options: TaskActionRoutesOptions) {
  /**
   * The door's presses by person, task, action and request id: a press that is still running, or that was made (done, started, replayed), is answered again to the same press, so a double press acts once even when the task has moved
   * on since (which would otherwise read "not offered"). A press that was refused, held for a confirmation or fenced is forgotten at once: the person may press again. In this process, for `PRESS_MEMORY_MS`; across processes the move's own
   * request id (derived from the same key) is what the engine answers once.
   */
  const pressed = new Map<string, { at: number; answer: Promise<TaskDoorAnswer> }>();
  function pressedOnce(key: string, press: () => Promise<TaskDoorAnswer>): Promise<TaskDoorAnswer> {
    const at = options.now();
    for (const [old, kept] of pressed) if (at - kept.at > PRESS_MEMORY_MS || pressed.size > PRESS_MEMORY_MAX) pressed.delete(old); else break;
    const kept = pressed.get(key);
    if (kept !== undefined) return kept.answer;
    const answer = press();
    pressed.set(key, { at, answer });
    const forget = (): void => { if (pressed.get(key)?.answer === answer) pressed.delete(key); };
    answer.then((done) => { if (!(done.kind === "result" && done.result.status !== "refused")) forget(); }, forget);
    return answer;
  }


  /** The registry's environment for one company, or undefined when the deployment does not serve the owner's moves there (they need the company's owner rule and the money cap). */
  function envOf(target: TaskActionMount, membership: CompanyMembership, deps: TaskFlowDeps, plan: PlanHost | undefined, relink?: ReturnType<typeof relinkedBefore>): ActionEnv | undefined {
    const roundCap = target.wiring.taskActions?.roundCap;
    if (roundCap === undefined || target.runtime.flow.deps.access.ownerActing === undefined) return undefined;
    const merge = (relink?.merge ?? ((host: MergeHost | undefined) => host))(mergeHostFor({ runtime: target.runtime, flow: deps, wiring: target.wiring, membership, now: options.now, audit: deps.audit, log: options.log }));
    const people = (relink?.people ?? ((host: PeopleHost | undefined) => host))(peopleHostFor(target.wiring, target.runtime));
    const companyAdmins = target.wiring.companyAdmins;
    const origin = target.wiring.origin;
    // The task's own page (its session's address) for "Copy task link"; the company's admins for the words a plan above the spending limit says and for "Remind the admins".
    const taskUrl = (_taskId: string, task?: { sessionId?: string | undefined }): string | undefined => sessionPageUrl(origin(), task?.sessionId);
    // The web's plan host is the one that takes typed reasons (the chat's does not): "Approve anyway" and "Release the hold" are offered only there, and Slack is given a link to the page.
    // B3 + B5-HOLDS: the gateway's project source stops of this company, for the Continue an owner or admin chooses at a paused own AI account.
    const sourceStops = sourceStopHostOf(target.wiring.companyRecordsGateway, target.runtime.companyId);
    return { deps, options: { roundCap }, taskUrl, ...(plan === undefined ? {} : { plan }), ...(plan?.decidesHighRisk === true ? { takesReasons: true as const } : {}), ...(merge === undefined ? {} : { merge }), ...(people === undefined ? {} : { people }), ...(companyAdmins === undefined ? {} : { admins: { list: companyAdmins } }), ...(sourceStops === undefined ? {} : { sourceStops }) };
  }

  async function standingOf(target: TaskActionMount, membership: CompanyMembership, deployed: DeployedCaller, task: TaskRecord, standingOptions?: StandingOptions, web = false): Promise<TaskStanding | undefined> {
    // The task page's own read carries the web's plan host, so a plan that waits offers Approve there (the same host the door presses with); a row of the list (decision-only) and the chat's offers are as they were.
    const plan = web && standingOptions?.offers !== "decision-only" ? webPlanHostFor({ runtime: target.runtime, wiring: target.wiring, deployed }) : undefined;
    const env = envOf(target, membership, target.runtime.flow.deps, plan);
    return env === undefined ? undefined : taskStandingFor(env, callerOf(deployed, membership.role), task, {}, standingOptions);
  }

  async function membershipOf(deployed: DeployedCaller): Promise<CompanyMembership | undefined> {
    const membership = await options.companyOf(deployed).catch(orIfNotMembershipFailure(undefined));
    return membership !== undefined && typeof membership.companyId === "string" && ORG_ID.test(membership.companyId) && deployed.principal.companyId === membership.companyId ? membership : undefined;
  }

  /** The chat account is the caller's own, now, in a workspace that is the task's company's (step 1 of a press). Returns the link fence, or the refusal. */
  async function chatStanding(chat: TaskActionChat, companyId: OrgId, deployed: DeployedCaller, presser: ChatPresser) {
    const { conversation, actor } = presser;
    if (actor.channel !== conversation.channel || actor.tenant !== conversation.tenant || chat.threads.adapterFor(companyId, conversation.channel) === undefined) return refusal("TASK_NOT_FOUND", "not_found");
    if (!(await tenantIsCompanys(chat.threads.companyOf, companyId, conversation.channel, conversation.tenant))) return refusal("TASK_NOT_FOUND", "not_found");
    const found = chat.threads.personOf === undefined ? undefined : await chat.threads.personOf(companyId, actor).catch(() => undefined);
    if (found === undefined || found.personId !== deployed.principal.personId) return refusal("SLACK_ACCOUNT_NOT_LINKED", "not_linked");
    return { fence: found.via === "link" ? [channelLinkFence(companyId, actor, found.personId)] : [] };
  }

  /** A task's standing for this reader, and (for a list row that asked for its proof) the proof counts of a pull request that waits to be merged. */
  async function standingServed(target: TaskActionMount, membership: CompanyMembership, deployed: DeployedCaller, task: TaskRecord, standingOptions?: StandingOptions): Promise<TaskStanding | undefined> {
    const served = await standingOf(target, membership, deployed, task, standingOptions);
    // W1211 D5: a list row that waits to be merged carries the proof summary's counts.
    if (served === undefined || standingOptions?.rowProof !== true || !rowWaitsForMerge(served.view)) return served;
    // The row says what the merge ask table says for how much of the pull request is proven (never "Ready to merge" for work that is not), and its press never merges in one tap unless it is fully proven.
    // TODAY-SPEED 1214: every row that waits to be merged reads it (the chips show the counts to every reader), once per task for a request: the proof and the no-CI mark are the task's, whoever asks.
    const { proof, noCi, host, stored } = await memoizedRead(rowProofMemoName(task), async () => ({
      proof: await proofSummaryOfTask(target.runtime.flow.deps, task, task.workflow).catch(() => undefined),
      noCi: (await mergeNoCiOf(target.runtime.flow.deps.store, target.runtime.companyId, task).catch(() => undefined))?.noCi === true,
      // #2177: what the code host's own merge rules say (the row never reads "Ready to merge" while the host holds the pull request); the task's too, whoever asks.
      host: await mergeHostHoldOf(target.runtime.flow.deps.store, target.runtime.companyId, task).catch(() => undefined),
      // Batch A L1: the stored merge standing the card and the "Rovara" Check read: the row's merge ask and its one press come from it (`mergeAskForPerson`), never worked out here.
      stored: await readTaskStandings(target.runtime.flow.deps.store, target.runtime.companyId, task.taskId).catch(() => undefined),
    }));
    const row = mergeRowOf(served.view, proof, { noCi, ...host, stored });
    return { ...served, view: row.view, ...(row.rowProof === undefined ? {} : { proof: row.rowProof }) };
  }

  return {
    /** What one task offers this person now (the registry's `actionsFor`), or undefined when the deployment does not serve the registry for this person's company. */
    async taskActions(deployed: DeployedCaller, taskId: string, presser?: ChatPresser): Promise<ActionOffer[] | undefined> {
      const membership = await membershipOf(deployed);
      if (membership === undefined) return undefined;
      const target = await options.mount(membership.companyId);
      const task = await readTask(target.runtime.flow.deps, taskId);
      if (task === undefined || task.companyId !== membership.companyId) return undefined;
      // A press from a chat or a ticket comment asks for the offers it will press: a plan's Approve, Ask for changes and Reject exist only where the surface has a plan host (the chat's own, which decides by the chat's method), so the
      // offers are read with the chat's plan host, as the press itself is (never the bare list: it has no plan move at all, and "approve" typed in a ticket was answered "not available" for a plan that was waiting).
      if (presser !== undefined && options.chat !== undefined) {
        const standing = await chatStanding(options.chat, membership.companyId, deployed, presser);
        if ("reason" in standing) return undefined;
        const plan = planHostFor({ runtime: target.runtime, wiring: target.wiring, chat: options.chat, presser, fence: standing.fence });
        const env = envOf(target, membership, target.runtime.flow.deps, plan);
        return env === undefined ? [] : (await taskStandingFor({ ...env, chat: true }, callerOf(deployed, membership.role), task, {}))?.standing.actions ?? [];
      }
      // F2-B: the offers are the standing's own `actions` (the same call, not a copy); a person with no standing is offered nothing.
      const served = await standingOf(target, membership, deployed, task);
      return served === undefined ? (envOf(target, membership, target.runtime.flow.deps, undefined) === undefined ? undefined : []) : served.standing.actions;
    },

    /** F2-B: where one task stands for this person now (the one rule `taskStandingFor`: pill, step, the person-free status line, the offers), or undefined when the deployment does not serve the registry for this person's company or the person has no standing. */
    async taskStanding(deployed: DeployedCaller, taskId: string, standingOptions?: StandingOptions): Promise<TaskStanding | undefined> {
      const membership = await membershipOf(deployed);
      if (membership === undefined) return undefined;
      const target = await options.mount(membership.companyId);
      const task = await readTask(target.runtime.flow.deps, taskId);
      if (task === undefined || task.companyId !== membership.companyId) return undefined;
      // TODAY-SPEED 1214: within one request (a list, a task read) a task's standing for one reader is worked out once: the same task at the same revision and change time, asked the same way, is answered from the request's own read (a write empties it).
      return memoizedRead(standingMemoName({ companyId: membership.companyId, personId: deployed.principal.personId, role: membership.role, task, options: standingOptions }), () => standingServed(target, membership, deployed, task, standingOptions));
    },

    /**
     * The queue block of one task that waits for a place, for its owner's list row (`GET /v1/dev/tasks?detail=1`, `queue`): its place in line, why it waits and who holds the person's places. `undefined` for a task that does not wait, a task of
     * another company or another person (the block names the person's own tasks: only the owner reads it) and a deployment that has no company for the caller.
     */
    async taskQueue(deployed: DeployedCaller, taskId: string): Promise<QueueBlock | undefined> {
      const membership = await membershipOf(deployed);
      if (membership === undefined) return undefined;
      const target = await options.mount(membership.companyId);
      const task = await readTask(target.runtime.flow.deps, taskId);
      if (task === undefined || task.companyId !== membership.companyId || !readsOwnQueue(task, deployed.principal)) return undefined;
      return queueBlockOf(target.runtime.flow.deps, task);
    },

    /** F2-B: the same, for a task a route has already read, with the membership it already resolved (the web task read serves it with every answer). */
    standingFor: (target: TaskActionMount, membership: CompanyMembership, deployed: DeployedCaller, task: TaskRecord, standingOptions?: StandingOptions) => standingOf(target, membership, deployed, task, standingOptions, true),

    /**
     * ONE-PLAN 1210 (task view): the merge's own risk level now for this person, from the same readiness the Merge door reads; undefined where the install serves no merge or it is not ready. Read once, only while Merge is the move.
     */
    async mergeRiskFor(target: TaskActionMount, membership: CompanyMembership, deployed: DeployedCaller, task: TaskRecord): Promise<"low" | "medium" | "high" | undefined> {
      const host = mergeHostFor({ runtime: target.runtime, flow: target.runtime.flow.deps, wiring: target.wiring, membership, now: options.now, audit: target.runtime.flow.deps.audit, log: options.log });
      return (await host?.readiness(callerOf(deployed, membership.role), task).catch(() => undefined))?.risk;
    },

    /**
     * ONE-PLAN 1210 (plan card): the inputs the approve door will require of this person for this task's waiting plan, from the SAME list the door validates with (`approvalInputsOf`, over the same facts and the same host). Undefined where the
     * install wires no decision or the facts cannot be read; a card then lists no fields (the door still asks for what it needs).
     */
    async approvalInputsFor(target: TaskActionMount, membership: CompanyMembership, deployed: DeployedCaller, task: TaskRecord): Promise<ApprovalInput[] | undefined> {
      const plan = webPlanHostFor({ runtime: target.runtime, wiring: target.wiring, deployed });
      if (plan === undefined) return undefined;
      const facts = await plan.facts(callerOf(deployed, membership.role), task);
      // A plan the check's problems lock offers the inputs of "Approve anyway" (the reason, and the tick that names how many problems were seen) before the ones Approve would ask: the card draws what the door will ask.
      return facts === undefined ? undefined : [...overrideInputsOf(task), ...approvalInputsOf(plan, facts, task)];
    },

    /**
     * The web's action door: one press of a button of the task view, by the person who pressed (the caller and membership the broker resolved; never a body). It is the chat press's own path with the web's capabilities: the registry judges who
     * may act (the same rules as every other surface and the move's old route), then makes ONE call into the move's existing function. What the door adds is only this: the binding is the one OFFERED NOW (the person's `version` is the fence:
     * a view that moved on is `moved`, nothing done), a move with a confirm waits for `confirmed`, and the same `requestId` by the same person is one press (the engine's own idempotency keyed by it, and a finished press answered again).
     */
    async taskDoor(target: TaskActionMount, membership: CompanyMembership, deployed: DeployedCaller, press: TaskDoorPress): Promise<TaskDoorAnswer> {
      const companyId = membership.companyId;
      const key = `${companyId}|${deployed.principal.personId}|${press.taskId}|${press.actionId}|${press.requestId.toLowerCase()}`;
      // One press loads each document (the plan) once, however many of its checks ask for it (the card's facts, the risk, the decision's own facts, the work breakdown).
      return await pressedOnce(key, () => withSharedDocumentLoads(async () => {
        const refused = (reason: ReturnType<typeof refusal>): TaskDoorAnswer => ({ kind: "result", result: { status: "refused", ...reason } });
        if (!ORG_ID.test(companyId) || deployed.principal.companyId !== companyId) return refused(refusal("TASK_NOT_FOUND", "not_found"));
        const deps: TaskFlowDeps = { ...target.runtime.flow.deps, audit: auditViaCaller(target.runtime.flow.deps.audit, DOOR_VIA) };
        const plan = webPlanHostFor({ runtime: target.runtime, wiring: target.wiring, deployed });
        const env = envOf(target, membership, deps, plan);
        if (env === undefined) return { kind: "not_served" };
        // The web app's own client, set by the broker's sign-in (never from the press): only the door carries it, so a security finding is accepted only from the page (K1). A script token is never the page.
        const caller: ActionCaller = { ...callerOf(deployed, membership.role), ...(deployed.webApp === true && deployed.scriptToken === undefined ? { webApp: true as const } : {}) };
        const fence = versionFence(press);
        const timing = pressTimer(options.log, press.actionId);
        const answer = await (async (): Promise<TaskDoorAnswer> => {
          const judged = await timing.step("judge", () => judgeNow(env, caller, press, (task) => fence.between(task) ?? websiteOnly(press.actionId, deployed)));
          if (isRefusal(judged)) {
            const moved = fence.moved();
            return moved === undefined ? refused(judged) : { kind: "moved", version: moved };
          }
          const { binding } = judged;
          const held = await timing.step("confirm", () => confirmStep(env, caller, press, judged));
          if ("answer" in held) return held.answer;
          const confirmDigest = held.confirmDigest;
          const result = await timing.step("perform", () => performRegistryAction(env, caller, {
            actionId: press.actionId, taskId: press.taskId, binding, ...(press.values === undefined ? {} : { values: press.values }), ...(confirmDigest === undefined ? {} : { confirmDigest }),
            requestKey: `door:${companyId}:${press.taskId}:${press.actionId}:${press.requestId.toLowerCase()}`, via: DOOR_VIA,
            // The press was judged at the top of this one (who they are to the task, the rule, what is offered, the version they saw): it is not judged again, and the move's own call still refuses at the write what it refuses.
            judged,
          }));
          // A yes that the move itself found stale (the heads moved between the digest check and the move) is answered as every changed confirm is: with the confirm as it is now, and nothing done.
          if (result.status === "refused" && result.reason === "stale" && confirmDigest !== undefined) {
            const again = await confirmStep(env, caller, { ...press, confirmed: undefined }, judged, false);
            if ("answer" in again && again.answer.kind === "confirm") return { kind: "confirm_changed", words: again.answer.words, digest: again.answer.digest, lines: again.answer.lines, ...(again.answer.fields === undefined ? {} : { fields: again.answer.fields }) };
          }
          return { kind: "result", result };
        })().catch((error: unknown) => { timing.done("error"); throw error; });
        timing.done(answer.kind === "result" ? answer.result.status : answer.kind);
        return answer;
      }));
    },

    /** A chat press, or the describe of one. Always an answer (a refusal is one); a throw means nothing was done and the chat may press again. */
    async taskAction(deployed: DeployedCaller, input: TaskActionInput): Promise<TaskActionAnswer> {
      const refused = (reason: ReturnType<typeof refusal>): TaskActionAnswer => input.mode === "describe"
        ? { mode: "describe", description: { status: "refused", code: reason.code, reason: reason.reason } }
        : { mode: "perform", result: { status: "refused", ...reason } };
      const membership = await membershipOf(deployed);
      if (membership === undefined || options.chat === undefined || !ORG_ID.test(membership.companyId)) return refused(refusal("TASK_NOT_FOUND", "not_found"));
      const companyId = membership.companyId;
      const standing = await chatStanding(options.chat, companyId, deployed, input);
      if ("reason" in standing) return refused(standing);
      const target = await options.mount(companyId);
      // The surface is bound here, from the verified chat; the link's fence joins every transaction of the move.
      const via = input.actor.channel;
      const fenced = standing.fence.length === 0 ? target.runtime.flow.deps : fencedFlow(target.runtime.flow.deps, standing.fence);
      const plan = planHostFor({ runtime: target.runtime, wiring: target.wiring, chat: options.chat, presser: input, fence: standing.fence });
      const deps: TaskFlowDeps = { ...fenced, audit: auditViaCaller(fenced.audit, via) };
      const relink = relinkedBefore(async () => !("reason" in await chatStanding(options.chat!, companyId, deployed, input)));
      const built = envOf(target, membership, deps, plan, relink);
      if (built === undefined) return refused(refusal("TASK_ACTION_NOT_OFFERED", "not_offered"));
      // A chat press cannot type a reason, so the registry marks the env: a merge with a failed requirement is then done on the task page.
      const env: ActionEnv = { ...built, chat: true };
      const caller = callerOf(deployed, membership.role);
      if (input.mode === "describe") return { mode: "describe", description: await describeAction(env, caller, input) };
      return { mode: "perform", result: await performRegistryAction(env, caller, { ...input, via }) };
    },
  };
}


/** The chat the registry takes presses from, when the install serves a chat that can name a person (the chat's own seam, the install's proof key and the company's approval gate); undefined otherwise. */
export function taskActionChatOf(approval: unknown, threads: TaskActionChat["threads"] | undefined, proofKey: Buffer, gateFor: TaskActionChat["gateFor"]): TaskActionChat | undefined {
  return approval === undefined || threads?.personOf === undefined ? undefined : { threads, proofKey, gateFor };
}
