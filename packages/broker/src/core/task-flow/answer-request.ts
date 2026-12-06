// The answers to the question round a core task waits on (the ONE answer path of every Ask: Understand's questions, and the design review's question card), for a host that serves them (the deployed developer route `POST /v1/dev/tasks/{id}/answers`). The workflow takes the answers
// and Understand runs again with them (the same move as the laptop's session route, `core-host/app/answers.ts`); this adds the host's checks, in one place.
//
// Who may answer (D5: only owners answer the agent, and an Ask whose rule says so, `AskWho`, also its project's administrators): the task's owner by the company's owner rule (`TaskAccess.ownerActing`: on a deployed install the person the task runs for, or a People
// owner where the task has People). A company owner or administrator who is not the task's owner may not; nor may a People commenter or viewer.
// Anyone who may not read the task (another company, a revoked member, a script token, someone the read rule does not name) is told exactly what a missing task tells them. A person who may
// read the task but is not its owner is told so in fixed words.
//
// One request id is one answer: the id is kept under the task's request key, with the answer's audit line and the owner's live access fence, in the SAME transaction as the workflow's move,
// so a repeat (or a race of two) answers nothing more and answers the task as it is now; the same id used with other answers, or for another action on the task, is refused. The round the
// person was asked is checked (a form left open over a newer round is refused, the stale-form guard), and the body is checked at runtime with fixed words before anything is written.
import { z } from "zod";
import {
  INTENT_NOT_WAITING_MESSAGE, INTENT_QUESTIONS_MAX, IntentAnswerRefusal, IntentAnswerSchema, WorkflowTransitionError, agentXError, answerIntentQuestions, askAuditFact, askMayAnswer, openAskOf, when,
  type AskSurface, type OpenAsk, type TransactItem, type WorkflowSnapshot,
} from "@agentx/contracts";
import { developerIdOf } from "../sessions/create.js";
import { stageAudit } from "./admission.js";
import { taskNotFound } from "./access.js";
import type { TaskCaller, TaskFlowDeps } from "./deps.js";
import { pressedRowItem } from "./dispatch-rows.js";
import { CLOSED_TASK } from "./owner-round.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { commitWorkflow, readWorkspace, runDispatchRow } from "./stage-machine.js";
import { hashJson, iso } from "./support.js";
import { workspaceKeys } from "./workspace-location.js";

export const ANSWER_NOT_YOURS = "Only the task's owner can answer its questions.";
export const ANSWER_REQUEST_REUSED = "this request_id was already used for other answers or another action on this task; use a new request_id";
export const ANSWERS_BODY_INVALID = "Answers need a request ID (a UUID), the round you were asked (a whole number), and 1 to 3 answers: each names its question (q1 to q3) and picks an option (a to d), says something (1 to 2,000 characters), or both.";
/** The prefix of an answer's request key. */
export const ANSWERS_REQUEST_NAMESPACE = "task-answers:";
export const ANSWERS_TASK_CHANGED = "The task changed while you were answering. Read it again.";

/** The body, checked at runtime before anything is read for it. Nothing else is taken. */
export const TaskAnswersRequestSchema = z.object({
  requestId: z.string().uuid(),
  round: z.number().int().min(1).max(1_000_000),
  answers: z.array(IntentAnswerSchema).min(1).max(INTENT_QUESTIONS_MAX),
}).strict();
export type TaskAnswersRequest = z.infer<typeof TaskAnswersRequestSchema>;

/** What an answer did: the task as it is after it, and whether this request was a repeat that answered nothing. */
export interface AnswerResult { task: TaskRecord; repeated: boolean }

/** Who this caller is to the task: its owner (with the actor the workflow records and the owner's live access fence), a reader, or undefined (may not read it: a missing task's answer). */
type AnswerStanding = { authority: "owner"; actorId: string; fence: readonly TransactItem[] } | { authority: "admin"; actorId: string; fence: readonly TransactItem[] } | { authority: "reader" };

async function answerStandingOf(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord | undefined): Promise<AnswerStanding | undefined> {
  // The task must be of the company this runtime serves AND of the caller's company: a task row is found by its id alone, so the company is checked on both sides.
  if (task === undefined || caller.principal.companyId !== deps.companyId || task.companyId !== deps.companyId) return undefined;
  // A script token reads and starts; it never answers.
  if (caller.scriptToken !== undefined) return undefined;
  // Without the company's owner rule nobody is an owner here (the host does not serve the answers then).
  if (deps.access.ownerActing === undefined) return undefined;
  const acting = await deps.access.ownerActing(caller.principal, { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey });
  if (acting !== undefined) return { authority: "owner", actorId: acting.actorId, fence: acting.items ?? [] };
  // A project administrator answers only an Ask whose rule says so (a high-risk design question), never Understand's: the rule is the Ask's, judged here and again at the press.
  const ask = task.workflow === undefined ? undefined : openAskOf(task.workflow);
  if (ask !== undefined && askMayAnswer(ask.policy.who, { taskOwner: false, projectAdmin: true }) && await deps.access.projectAdministers?.(caller.principal, task.project).catch(() => false) === true) {
    return { authority: "admin", actorId: developerIdOf(caller.principal), fence: [] };
  }
  return (await deps.access.canAct(caller.principal, task)) ? { authority: "reader" } : undefined;
}

/**
 * Whether this caller may answer the task's open Ask: the SAME judgement `answerTaskOnRequest` makes before it reads a body (`answerStandingOf`), asked on its own. The task read carries it as `canAnswerQuestions`, so a client
 * draws the form from Code's answer for the person viewing and never from a role it guessed. Reads only; a refusal or a person who may not read the task is `false`.
 */
export async function mayAnswerQuestions(deps: TaskFlowDeps, caller: TaskCaller, task: TaskRecord | undefined): Promise<boolean> {
  const authority = (await answerStandingOf(deps, caller, task))?.authority;
  return authority === "owner" || authority === "admin";
}

/** What an answer does, for either flow: the workflow after it, the step now due (run after the commit), and the items that commit with it. */
interface AnswerMove { next: WorkflowSnapshot; row: "UNDERSTAND" | "CRITIQUE" | "CRITIC_REPLAN" | undefined; items: readonly TransactItem[] }

/** The surfaces a caller's client names, from the route or adapter that signed them in (never from a body). Anything else is the website. */
type AnswerSurface = Extract<AskSurface, "web" | "slack" | "linear" | "cli" | "mcp">;
function answerSurfaceOf(caller: TaskCaller): AnswerSurface {
  return caller.client === "mcp" || caller.client === "cli" || caller.client === "slack" || caller.client === "linear" ? caller.client : "web";
}

type AnswerInput = { round: number; answers: readonly unknown[]; actorId: string; name: string; surface: AnswerSurface };

/** Understand's questions: the workflow takes the answers and Understand runs again. */
function understandMove(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, input: AnswerInput & { at: string; personId: string }): AnswerMove {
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

/** The move the open Ask's flow makes for these answers, its own refusals told under the codes the session route gives them (their words are fixed: field names only, never a value). */
function moveOf(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, asked: OpenAsk, input: AnswerInput & { at: string; personId: string }): AnswerMove {
  try {
    return asked.family === "design" ? designMove(deps, task, asked, input) : understandMove(deps, task, input);
  } catch (error) {
    if (error instanceof IntentAnswerRefusal) throw agentXError(error.code, error.message);
    if (error instanceof WorkflowTransitionError) throw agentXError("CONFIG_INVALID", error.message);
    throw error;
  }
}

/** The body, or the fixed refusal (no field value, no cause). */
export function parseTaskAnswers(value: unknown): TaskAnswersRequest {
  const parsed = TaskAnswersRequestSchema.safeParse(value);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", ANSWERS_BODY_INVALID);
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
 * waiting for these answers (another round, or none), and `IDEMPOTENCY_CONFLICT` for a reused request id. Nothing is written on a refusal.
 */
export async function answerTaskOnRequest(deps: TaskFlowDeps, caller: TaskCaller, taskId: string, body: () => unknown): Promise<AnswerResult> {
  const task = await readTask(deps, taskId);
  // The task is read and the caller judged before the body, so someone who may not see the task learns nothing from what they sent.
  const standing = await answerStandingOf(deps, caller, task);
  if (standing === undefined || task === undefined) throw taskNotFound();
  if (standing.authority === "reader") throw agentXError("FORBIDDEN", ANSWER_NOT_YOURS);
  const asked = task.workflow === undefined ? undefined : openAskOf(task.workflow);
  const facts = { taskOwner: standing.authority === "owner", projectAdmin: standing.authority === "admin" };
  const request = parseTaskAnswers(body());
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
  if (workflow === undefined || asked === undefined) throw agentXError("INTENT_NOT_WAITING", INTENT_NOT_WAITING_MESSAGE);
  const at = iso(deps);
  const surface = answerSurfaceOf(caller);
  const move = moveOf(deps, { ...task, workflow }, asked, { round: request.round, answers: request.answers, actorId: standing.actorId, name: caller.principal.displayName, surface, at, personId: caller.principal.personId });
  const next = move.next;
  const fact = askAuditFact({ askId: `${asked.family}:${String(asked.round)}`, family: asked.family, answers: request.answers, by: developerIdOf(caller.principal), surface, at, facts });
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
  return { task: await now(), repeated: false };
}
