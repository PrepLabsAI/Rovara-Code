// The answers to the question round a core task waits on (the ONE answer path of every Ask: Understand's questions, and the design review's question card), for a host that serves them (the deployed developer route `POST /v1/dev/tasks/{id}/answers`). The workflow takes the answers
// and Understand runs again with them (the same move as the laptop's session route, `core-host/app/answers.ts`); this adds the host's checks, in one place.
//
// Who may answer (D5: only owners answer the agent; owner decision G1206-256: only the people on the task, so no project administrator answers an Ask of any risk): the task's owner by the company's owner rule (`TaskAccess.ownerActing`: on a deployed install the person the task runs for, or a People
// owner where the task has People). A company owner or administrator who is not the task's owner may not; nor may a People commenter or viewer.
// Anyone who may not read the task (another company, a revoked member, a script token, someone the read rule does not name) is told exactly what a missing task tells them. A person who may
// read the task but is not its owner is told so in fixed words.
//
// One request id is one answer: the id is kept under the task's request key, with the answer's audit line and the owner's live access fence, in the SAME transaction as the workflow's move,
// so a repeat (or a race of two) answers nothing more and answers the task as it is now; the same id used with other answers, or for another action on the task, is refused. The round the
// person was asked is checked (a form left open over a newer round is refused, the stale-form guard), and the body is checked at runtime with fixed words before anything is written.
//
// A refused answer (a reader who is not the owner, an option the question does not have, a round that is not the one waiting) leaves ONE audit fact per person, Ask and reason (`task.questions_refused`):
// who, which Ask and why, never the words. Its event id is made of those four, and its facts carry no time or request id, so a replayed refusal names the same event and the trail keeps it once.
import { z } from "zod";
import {
  INTENT_ANSWER_MAX_CHARS, INTENT_NOT_WAITING_MESSAGE, INTENT_QUESTIONS_MAX, ASK_OPTION_IDS, ASK_RISK_OPTIONS, AskOptionIdSchema, acceptRiskHold, sendBackRiskHold, stopOnRiskHold, IntentAnswerRefusal, WorkflowTransitionError, agentXError, answerIntentQuestions, askAuditFact, openAskOf, openAskQuestionsOf, when,
  type AskSurface, type OpenAsk, type TransactItem, type WorkflowSnapshot,
} from "@agentx/contracts";
import { developerIdOf } from "../sessions/create.js";
import { recordAudit, stageAudit } from "./admission.js";
import { taskNotFound } from "./access.js";
import type { TaskCaller, TaskFlowDeps } from "./deps.js";
import { pressedRowItem } from "./dispatch-rows.js";
import { closeLoadedTask } from "./close.js";
import { findingAcceptItem, type FindingAcceptMethod } from "./finding-accept.js";
import { wakeMergeTrackingForPerson } from "../../services/merge-tracking.js";
import { CLOSED_TASK, requireMayStartWork } from "./owner-round.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { commitWorkflow, readWorkspace, runDispatchRow } from "./stage-machine.js";
import { hashJson, iso } from "./support.js";
import { workspaceKeys } from "./workspace-location.js";

export const ANSWER_NOT_YOURS = "Only the task's owner can answer its questions.";
/** Accepting a risk the review left is a person's own act (owner decision 2026-12-06, Q2): on the Rovara web app, in Slack or in Linear, by the task's owner or a People co-owner. A tool or agent token (the CLI, MCP, any API client) may send it back or stop the task, never accept it: an agent must not accept a risk for a person. */
export const RISK_ACCEPT_BY_A_PERSON = "Accepting a risk is for a person on the Rovara web app, Slack or Linear, not a tool's token";
export const ANSWER_REQUEST_REUSED = "this request_id was already used for other answers or another action on this task; use a new request_id";
export const ANSWERS_BODY_INVALID = "Answers need a request ID (a UUID), the round you were asked (a whole number), and 1 to 3 answers: each names its question (q1 to q3) and picks an option (a to d), says something (1 to 2,000 characters), or both.";
/** The prefix of an answer's request key. */
export const ANSWERS_REQUEST_NAMESPACE = "task-answers:";
export const ANSWERS_TASK_CHANGED = "The task changed while you were answering. Read it again.";

/**
 * One answer as the body gives it: Understand's answer shape (`IntentAnswerSchema`), with the option id in the stored option's own shape (`AskOptionIdSchema`) so a design round stored with ids other than
 * a to d stays answerable (read-compat). `parseTaskAnswers` holds every other Ask to a to d, and each flow's own move checks the id against the question asked.
 */
const TaskAnswerSchema = z
  .object({ questionId: z.string().regex(/^q[1-3]$/), optionId: AskOptionIdSchema.optional(), text: z.string().min(1).max(INTENT_ANSWER_MAX_CHARS).optional() })
  .strict()
  .refine((answer) => answer.optionId !== undefined || answer.text !== undefined, { message: "an answer picks an option or says something" });

/** The body, checked at runtime before anything is read for it. Nothing else is taken. */
export const TaskAnswersRequestSchema = z.object({
  requestId: z.string().uuid(),
  round: z.number().int().min(1).max(1_000_000),
  answers: z.array(TaskAnswerSchema).min(1).max(INTENT_QUESTIONS_MAX),
}).strict();
export type TaskAnswersRequest = z.infer<typeof TaskAnswersRequestSchema>;

/** What an answer did: the task as it is after it, and whether this request was a repeat that answered nothing. */
export interface AnswerResult { task: TaskRecord; repeated: boolean }

/** Who this caller is to the task: its owner (with the actor the workflow records and the owner's live access fence), a reader, or undefined (may not read it: a missing task's answer). */
type AnswerStanding = { authority: "owner"; actorId: string; /** Whether this is the task's own person or a People co-owner (the audit says which). */ as: "owner" | "co_owner"; fence: readonly TransactItem[] } | { authority: "reader" };

async function answerStandingOf(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord | undefined): Promise<AnswerStanding | undefined> {
  // The task must be of the company this runtime serves AND of the caller's company: a task row is found by its id alone, so the company is checked on both sides.
  if (task === undefined || caller.principal.companyId !== deps.companyId || task.companyId !== deps.companyId) return undefined;
  // A script token reads and starts; it never answers.
  if (caller.scriptToken !== undefined) return undefined;
  // Without the company's owner rule nobody is an owner here (the host does not serve the answers then).
  if (deps.access.ownerActing === undefined) return undefined;
  const acting = await deps.access.ownerActing(caller.principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey });
  if (acting !== undefined) return { authority: "owner", actorId: acting.actorId, as: developerIdOf(caller.principal) === task.developerId ? "owner" : "co_owner", fence: acting.items ?? [] };
  // Only the people on the task answer (owner decision G1206-256): a project administrator or an org owner who is not its owner or a People co-owner answers no Ask, a high-risk design question included.
  return (await deps.access.canAct(caller.principal, task)) ? { authority: "reader" } : undefined;
}

/**
 * Whether this caller may answer the task's open Ask: the SAME judgement `answerTaskOnRequest` makes before it reads a body (`answerStandingOf`), asked on its own. The task read carries it as `canAnswerQuestions`, so a client
 * draws the form from Code's answer for the person viewing and never from a role it guessed. Reads only; a refusal or a person who may not read the task is `false`.
 */
export async function mayAnswerQuestions(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord | undefined): Promise<boolean> {
  const authority = (await answerStandingOf(deps, caller, task))?.authority;
  return authority === "owner";
}

/** Who the caller is to the open Ask, as `answerTaskOnRequest` will judge them: `owner` (the task's owner or a People co-owner; nobody else answers, G1206-256), `reader` (may read it, may not answer), or undefined (may not read it). For a surface that must tell an answerer from a reader before it reads a message (a chat reply). */
export async function answerAuthorityOf(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord | undefined): Promise<AnswerStanding["authority"] | undefined> {
  return (await answerStandingOf(deps, caller, task))?.authority;
}

/** What an answer does, for any flow: the workflow after it, the step now due (run after the commit), the items that commit with it, and what is done once it is committed (waking the pull request's tracking, closing the task). */
interface AnswerMove { next: WorkflowSnapshot; row: "UNDERSTAND" | "CRITIQUE" | "CRITIC_REPLAN" | "IMPLEMENT" | undefined; items: readonly TransactItem[]; after?: (() => Promise<void>) | undefined }

/**
 * The surface an answer came from. A chat (Slack, Linear) only from the host's chat entry (`caller.chat`, set from the chat that verified the act), never from `client`: a sign-in client's id is any name its
 * registration chose, "slack" included. The CLI and MCP name themselves by their client; anything else is the website.
 */
type AnswerSurface = Extract<AskSurface, "web" | "slack" | "linear" | "cli" | "mcp">;
function answerSurfaceOf(caller: TaskCaller): AnswerSurface {
  if (caller.chat !== undefined) return caller.chat;
  return caller.client === "mcp" || caller.client === "cli" ? caller.client : "web";
}

type AnswerInput = { round: number; answers: readonly unknown[]; actorId: string; name: string; surface: AnswerSurface; requestId: string; as: "owner" | "co_owner"; personId: string };

/** Understand's questions: the workflow takes the answers and Understand runs again. */
function understandMove(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, input: AnswerInput & { at: string }): AnswerMove {
  const next = answerIntentQuestions(task.workflow, {
    expectedRevision: task.workflow.revision, round: input.round, by: { actorId: input.actorId, name: input.name }, source: input.surface === "web" ? "app" : input.surface, answers: input.answers, now: input.at,
  });
  return { next, row: "UNDERSTAND", items: [pressedRowItem(deps, task.taskId, next.revision, "UNDERSTAND", input.at, input.personId)] };
}

/** The design review's question card: the review's own move takes the answers and the planner answers the findings again. A form left open over another round is refused, as Understand's is. */
function designMove(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, asked: Extract<OpenAsk, { family: "design" }>, input: AnswerInput): AnswerMove {
  if (input.round !== asked.round || deps.designReview === undefined) throw new IntentAnswerRefusal("INTENT_NOT_WAITING", INTENT_NOT_WAITING_MESSAGE);
  const made = deps.designReview.answerQuestions(deps, task, { answers: input.answers, by: { actorId: input.actorId, name: input.name }, surface: input.surface });
  return { next: made.next, row: made.row, items: made.items };
}

/** Whether these answers send a held risk back to coding (option b), which starts a round of work. */
const sendsRiskBack = (asked: OpenAsk, answers: ReadonlyArray<{ optionId?: string | undefined }>): boolean => asked.family === "risk" && answers.some((answer) => answer.optionId === "b");

/** The way an accept reached Rovara, as the pull request's description names it (`finding-accept.ts`): only a person's own surface accepts a risk (`mayAcceptRisk`). */
const acceptMethodOf = (surface: AnswerSurface): FindingAcceptMethod => (surface === "slack" ? "slack" : surface === "linear" ? "linear" : "page");

/**
 * Whether the caller is a person on their own surface: the web app's own sign-in client (`webApp`, from the verified client's registration), or a chat the host verified (`chat`: the Slack event's signature, the Linear
 * webhook's). Never `client`: an API token's client may be registered under any name, "slack" included, and is a tool or an agent whatever it is called.
 */
const mayAcceptRisk = (caller: TaskCaller): boolean => caller.webApp === true || caller.chat !== undefined;

/** Whether these answers accept a held risk (option a). */
const acceptsRisk = (asked: OpenAsk, answers: ReadonlyArray<{ optionId?: string | undefined }>): boolean => asked.family === "risk" && answers.some((answer) => answer.optionId === "a");

/**
 * A risk the review left (`riskHold`), held while its draft pull request waits: the one question (q1) has three answers. Accept risk records the risks as accepted by this person (the decision says whether as the owner or as a co-owner), and wakes the pull request's tracking so
 * it is taken out of draft; Send back starts a new coding round on the same pull request; Stop ends the task (the draft stays on GitHub). Only the people on the task answer (owner decision G1206-256: its owner or a People co-owner; judged before, and again at the press by `answerStandingOf`, the one rule the other owner moves use).
 */
function riskMove(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, asked: Extract<OpenAsk, { family: "risk" }>, input: AnswerInput & { at: string }): AnswerMove {
  if (input.round !== asked.round) throw new IntentAnswerRefusal("INTENT_NOT_WAITING", INTENT_NOT_WAITING_MESSAGE);
  const only = input.answers.length === 1 ? (input.answers[0] as { questionId?: unknown; optionId?: unknown; text?: unknown }) : undefined;
  const choice = typeof only?.optionId === "string" ? ASK_RISK_OPTIONS.find((option) => option.id === only.optionId)?.id : undefined;
  if (only?.questionId !== "q1" || choice === undefined) throw agentXError("CONFIG_INVALID", ANSWERS_BODY_INVALID);
  const answer = { requestId: input.requestId, answerer: { actorId: input.actorId, as: input.as }, ...(typeof only.text === "string" ? { note: only.text } : {}), now: input.at };
  if (choice === "a") {
    const next = acceptRiskHold(task.workflow, answer);
    const accepted = findingAcceptItem({ taskId: task.taskId, requestId: input.requestId, candidateDigest: task.workflow.candidate!.digest, person: { personId: input.personId, displayName: input.name }, method: acceptMethodOf(input.surface), fingerprints: asked.findings.map((finding) => finding.fingerprint), at: input.at, now: new Date(input.at) });
    return { next, row: undefined, items: [accepted], after: async () => { await wakeMergeTrackingForPerson(deps.store, task.taskId, Date.parse(input.at)).catch(() => undefined); } };
  }
  if (choice === "b") {
    const next = sendBackRiskHold(task.workflow, answer);
    return { next, row: "IMPLEMENT", items: [pressedRowItem(deps, task.taskId, next.revision, "IMPLEMENT", input.at, input.personId)] };
  }
  const next = stopOnRiskHold(task.workflow, answer);
  return { next, row: undefined, items: [], after: async () => { const fresh = await readTask(deps, task.taskId); if (fresh !== undefined) await closeLoadedTask(deps, fresh, input.personId); } };
}

/** The move the open Ask's flow makes for these answers, its own refusals told under the codes the session route gives them (their words are fixed: field names only, never a value). */
function moveOf(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, asked: OpenAsk, input: AnswerInput & { at: string }): AnswerMove {
  try {
    return asked.family === "design" ? designMove(deps, task, asked, input) : asked.family === "risk" ? riskMove(deps, task, asked, input) : understandMove(deps, task, input);
  } catch (error) {
    if (error instanceof IntentAnswerRefusal) throw agentXError(error.code, error.message);
    if (error instanceof WorkflowTransitionError) throw agentXError("CONFIG_INVALID", error.message);
    throw error;
  }
}

/** The id an Ask is known by in the audit trail: its flow and round (`design:1`), or `none` when the task waits on no Ask. */
const askIdOf = (asked: OpenAsk | undefined): string => (asked === undefined ? "none" : `${asked.family}:${String(asked.round)}`);

/** Why an answer was refused, as a reason code the audit trail keeps (never the person's words). */
type AnswerRefusal = "not_owner" | "unknown_option" | "stale_round" | "tool_token";

/** The one audit fact a refused answer leaves: who, which Ask, why. A replay names the same event id with the same facts (the trail keeps one); a sink that fails does not change the refusal. */
async function auditRefusal(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord, asked: OpenAsk | undefined, reason: AnswerRefusal): Promise<void> {
  const askId = askIdOf(asked);
  const person = caller.principal.personId;
  await recordAudit(deps, { eventId: `task.questions_refused:${task.taskId}:${askId}:${person}:${reason}`, actor: { type: "person", id: person }, action: "task.questions_refused", subject: { type: "task", id: task.taskId }, details: { project: task.project, askId, reason } });
}

/** Whether an answer picks an option its question (one that was asked) does not have: a forged or stale option id. The flow's own move refuses it; this only names it for the audit. */
function namesUnknownOption(asked: OpenAsk, answers: TaskAnswersRequest["answers"]): boolean {
  const questions = openAskQuestionsOf(asked);
  return answers.some((answer) => {
    const question = questions.find((candidate) => candidate.id === answer.questionId);
    return question !== undefined && answer.optionId !== undefined && !question.options.some((option) => option.id === answer.optionId);
  });
}

/** A tool or agent token never accepts a risk: refused with fixed words, one audit fact and nothing written. Any other answer, and every answer to another Ask, passes. */
async function requirePersonToAcceptRisk(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord, asked: OpenAsk, answers: TaskAnswersRequest["answers"]): Promise<void> {
  if (!acceptsRisk(asked, answers) || mayAcceptRisk(caller)) return;
  await auditRefusal(deps, caller, task, asked, "tool_token");
  throw agentXError("FORBIDDEN", RISK_ACCEPT_BY_A_PERSON, { writes: "none" });
}

/**
 * The body, or the fixed refusal (no field value, no cause). An option id other than a to d is the body's fault unless the open Ask is a design round (read-compat for one stored before Code assigned the ids):
 * Understand's answers are held to a to d exactly as before.
 */
export function parseTaskAnswers(value: unknown, asked?: OpenAsk): TaskAnswersRequest {
  const parsed = TaskAnswersRequestSchema.safeParse(value);
  const storedIds = asked?.family === "design";
  if (!parsed.success || (!storedIds && parsed.data.answers.some((answer) => answer.optionId !== undefined && !(ASK_OPTION_IDS as readonly string[]).includes(answer.optionId)))) throw agentXError("CONFIG_INVALID", ANSWERS_BODY_INVALID);
  return parsed.data;
}

/**
 * Whether this request id already took an answer for the task (the repeat check of `answerTaskOnRequest`, asked on its own). For a caller that sends one chat reply to an answer or to a note
 * by what the task waits for NOW, and must not do both for the same reply once the answer moved the task on. Reads only; a task of another company, or one with no workspace, is `false`.
 */
export async function answerRequestTaken(deps: TaskFlowDeps, task: Pick<TaskRecord, "companyId" | "workspaceId" | "ownerKey">, requestId: string): Promise<boolean> {
  if (task.companyId !== deps.companyId) return false;
  const workspace = await readWorkspace(deps, task.workspaceId);
  const location = await workspaceKeys({ store: deps.store, companyId: task.companyId }, task.workspaceId);
  return (await deps.store.get(location.operationRequestKey(workspace?.ownerKey ?? task.ownerKey, `${ANSWERS_REQUEST_NAMESPACE}${requestId}`))) !== undefined;
}

/**
 * Takes the owner's answers to the round of questions now asked, once per request id. `body` is read only after the caller was judged (a body that is not JSON throws there). Throws the
 * missing task's refusal for a caller who may not read the task, `FORBIDDEN` (fixed words) for a reader who is not its owner, the fixed body refusal, `INTENT_NOT_WAITING` for a task not
 * waiting for these answers (another round, or none), and `IDEMPOTENCY_CONFLICT` for a reused request id. Nothing is written on a refusal but its one audit fact (`auditRefusal`; none for a body that does not parse or a caller who may not read the task).
 */
export async function answerTaskOnRequest(deps: TaskFlowDeps, caller: TaskCaller, taskId: string, body: () => unknown): Promise<AnswerResult> {
  const task = await readTask(deps, taskId);
  // The task is read and the caller judged before the body, so someone who may not see the task learns nothing from what they sent.
  const standing = await answerStandingOf(deps, caller, task);
  if (standing === undefined || task === undefined) throw taskNotFound();
  const asked = task.workflow === undefined ? undefined : openAskOf(task.workflow);
  if (standing.authority === "reader") {
    await auditRefusal(deps, caller, task, asked, "not_owner");
    throw agentXError("FORBIDDEN", ANSWER_NOT_YOURS);
  }
  const facts = { taskOwner: true, projectAdmin: false, coOwner: standing.as === "co_owner" };
  const request = parseTaskAnswers(body(), asked);
  const payloadHash = hashJson({ action: "answers", round: request.round, answers: request.answers });
  const workspace = await readWorkspace(deps, task.workspaceId);
  const location = await workspaceKeys({ store: deps.store, companyId: task.companyId }, task.workspaceId);
  // Answers keep their request ids in a namespace of their own, so an owner's id can never take the place of a step's own request id (which would stop that step from starting).
  const requestKey = location.operationRequestKey(workspace?.ownerKey ?? task.ownerKey, `${ANSWERS_REQUEST_NAMESPACE}${request.requestId}`);
  const repeat = async (): Promise<boolean> => {
    const earlier = await deps.store.get(requestKey);
    if (earlier === undefined) return false;
    if (earlier["payloadHash"] !== payloadHash) throw agentXError("IDEMPOTENCY_CONFLICT", ANSWER_REQUEST_REUSED);
    return true;
  };
  const now = async (): Promise<TaskRecord> => (await readTask(deps, taskId)) ?? task;
  if (task.closedAt !== undefined) throw agentXError("CONFIG_INVALID", CLOSED_TASK);
  // A repeat is answered before the round is checked: the first answer moved the round on, and its repeat must answer the same, not "not waiting".
  if (await repeat()) return { task: await now(), repeated: true };
  const workflow = task.workflow;
  if (workflow === undefined || asked === undefined || request.round !== asked.round) {
    await auditRefusal(deps, caller, task, asked, "stale_round");
    throw agentXError("INTENT_NOT_WAITING", INTENT_NOT_WAITING_MESSAGE);
  }
  if (namesUnknownOption(asked, request.answers)) await auditRefusal(deps, caller, task, asked, "unknown_option");
  await requirePersonToAcceptRisk(deps, caller, task, asked, request.answers);
  // Sending a risk back to coding starts a round of work for this person: the same access check as every other owner move that starts one, before anything is written.
  if (sendsRiskBack(asked, request.answers)) await requireMayStartWork(deps, task);
  const at = iso(deps);
  const surface = answerSurfaceOf(caller);
  const move = moveOf(deps, { ...task, workflow }, asked, { round: request.round, answers: request.answers, actorId: standing.actorId, name: caller.principal.displayName, surface, at, personId: caller.principal.personId, requestId: request.requestId, as: standing.as });
  const next = move.next;
  const fact = askAuditFact({ askId: askIdOf(asked), family: asked.family, answers: request.answers, by: developerIdOf(caller.principal), surface, at, facts });
  const applied = await commitWorkflow(deps, task, next, [
    ...move.items,
    { kind: "put", item: { ...requestKey, entityType: "IDEMPOTENCY", action: "answers", payloadHash, taskId: task.taskId, requestId: request.requestId }, condition: when.absent() },
    // The owner's live access fence (a People revision) joins the move, so a change of who owns the task between the check and the commit refuses it.
    ...standing.fence,
    // The audit fact every answer leaves, the same on every surface (`askAuditFact`): which Ask, what was picked, who, where, when, and under which rule.
    ...stageAudit(deps, { eventId: `task.questions_answered:${task.taskId}:${request.requestId}`, actor: { type: "person", id: caller.principal.personId }, action: "task.questions_answered", subject: { type: "task", id: task.taskId }, details: { project: task.project, round: request.round, ...fact } }),
  ]);
  if (!applied) {
    // The same answer committed first (a race of two): answer it. An owner who is no longer one reads a missing task, as a fresh check would; otherwise the task moved on.
    if (await repeat()) return { task: await now(), repeated: true };
    const again = await answerStandingOf(deps, caller, await readTask(deps, taskId));
    if (again === undefined || again.authority === "reader") throw taskNotFound();
    throw agentXError("CONFIG_INVALID", ANSWERS_TASK_CHANGED);
  }
  if (move.row !== undefined) await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: move.row });
  await move.after?.();
  return { task: await now(), repeated: false };
}
