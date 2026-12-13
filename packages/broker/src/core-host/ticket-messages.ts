// A person's follow-up in a tracker ticket's agent session (Linear's `prompted` event) or a person's new comment on the ticket (Linear's Comment event), delivered to the ticket's running task through the SAME store and delivery path as the website's and Slack's messages
// (`postTaskMessage`, lane m2/midbuild-msg-chat-1204). Who the person is comes from the account Linear names, read live from the company's own account links; what they said, and whether it is Linear's own stop signal,
// come from Linear's record of the activity (read with the company's token), never from the delivery's body.
//
//   - a message: the task's owner by the company's owner rule (the rule of approvals) only; saved once per activity id, read by the task's next step; a finished task refuses it in plain words.
//   - a stop signal: the existing stop (`stopTaskOnRequest`, as the website's Stop and Slack's Stop button): the run is stopped, its hold and run-slot line given back, the task waits for Retry. A repeat stops nothing new.
//   - nobody linked, no access, or no task for the ticket: told so in plain words, privately to the session; nothing is saved or stopped.
// It never starts a task, dispatches a run or decides an approval. No outcome carries the message's words.
import { createHash } from "node:crypto";
import { AgentXError, type DocumentStore, type ExternalAccountRef, type OrgRole, type Principal } from "@agentx/contracts";
import { sessionForSurface } from "../core/sessions/bindings.js";
import { developerIdOf } from "../core/sessions/create.js";
import { LEGACY_CLOSED_TASK, stopTaskOnRequest, type StopCaller } from "../core/task-flow/stop-request.js";
import type { TaskCaller, TaskFlowDeps } from "../core/task-flow/deps.js";
import { readTask } from "../core/task-flow/reads.js";
import { messageStandingOf, postTaskMessage, TASK_MESSAGE_WORDS } from "./app/task-message.js";

export interface TicketPromptInput {
  /** The Linear account Linear says wrote the prompt (its workspace is the tenant). */
  account: ExternalAccountRef;
  /** The ticket the session is on, as the task's binding names it. */
  ticket: { id: string; url: string };
  /** Linear's agent session id, where the "Seen" receipt goes. Absent for a person's comment on the ticket (no session, so no receipt). */
  sessionId?: string | undefined;
  /** The source of the ticket: `linear` (the default) or `jira`. */
  system?: "linear" | "jira" | undefined;
  /** Linear's own id of the prompt activity (or of the comment): one id is one message (or one stop). */
  activityId: string;
  text: string;
  /** Linear's built-in stop signal. */
  stop: boolean;
}

export type TicketPromptOutcome =
  | { outcome: "saved" | "repeated" | "stopped" | "nothing_running" | "no_task" | "not_linked" | "not_yours"; /** UX lane I: the plan waits for review, so the saved note does not change it (the words say so). */ planWaits?: { sessionId: string }; /** The message asks for changes on the task's open pull request (the PR feedback round collects it). */ asksChanges?: true }
  | { outcome: "refused"; words: string };

export interface TicketPromptDeps {
  flow: TaskFlowDeps;
  store: Pick<DocumentStore, "get">;
  /** The person this account is in this company, read live (undefined: nobody). */
  personOf(account: ExternalAccountRef): Promise<Principal | undefined>;
  /** The person's membership, read live (the website's Stop reads the same): its role lets a company owner or admin stop from Linear exactly as on the website. Absent or undefined: no company role. */
  membershipOf?: ((personId: string) => Promise<{ companyId: string; role: OrgRole } | undefined>) | undefined;
}

/** A request id (UUID shape, version 4) made from Linear's activity id: one stop signal is one stop request, whatever copy of it arrives. */
const stopRequestIdOf = (companyId: string, activityId: string): string => {
  const hex = createHash("sha256").update(["linear-stop", companyId, activityId].join("\u0000"), "utf8").digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const NOT_YOURS: TicketPromptOutcome = { outcome: "not_yours" };

/** The person's live role in THIS company (the website's Stop's source): a membership of another company, or none, is no role. A read that fails is no role, never more authority. */
async function companyRoleOf(deps: TicketPromptDeps, person: Principal): Promise<OrgRole | undefined> {
  const membership = await deps.membershipOf?.(person.personId).catch(() => undefined);
  return membership !== undefined && membership.companyId === deps.flow.companyId ? membership.role : undefined;
}

async function stopOf(deps: TicketPromptDeps, caller: StopCaller, taskId: string, activityId: string): Promise<TicketPromptOutcome> {
  try {
    const stopped = await stopTaskOnRequest(deps.flow, caller, taskId, () => ({ requestId: stopRequestIdOf(deps.flow.companyId, activityId) }));
    return { outcome: stopped.nothingRunning === true ? "nothing_running" : "stopped" };
  } catch (error) {
    if (!(error instanceof AgentXError)) throw error;
    if (error.code === "TASK_NOT_FOUND" || error.code === "FORBIDDEN") return NOT_YOURS;
    if (error.code === "CONFIG_INVALID" && error.message === LEGACY_CLOSED_TASK) return { outcome: "refused", words: TASK_MESSAGE_WORDS.closed };
    throw error;
  }
}

/** One prompt of a ticket's agent session, for the company this runtime serves. Throws only what the store throws (the delivery is then given back and retried; the same activity id keeps the retry from acting twice). */
/** Where a ticket's message is stored from: Linear's is its own channel; Jira's is a web-shaped message whose key carries the source (the stored channel list is closed and older readers know only these). */
function messageSourceOf(input: TicketPromptInput): { channel: "web" | "linear"; key: string } {
  return input.system === "jira" ? { channel: "web", key: `jira:${input.activityId}` } : { channel: "linear", key: input.activityId };
}

export async function deliverTicketPrompt(deps: TicketPromptDeps, input: TicketPromptInput): Promise<TicketPromptOutcome> {
  const { flow } = deps;
  const session = await sessionForSurface(deps.store as DocumentStore, flow.companyId, { kind: "tracker_item", system: input.system ?? "linear", id: input.ticket.id, url: input.ticket.url });
  if (session === undefined || session.endedAt !== undefined || session.subject.kind !== "task") return { outcome: "no_task" };
  const person = await deps.personOf(input.account);
  if (person === undefined || person.companyId !== flow.companyId) return { outcome: "not_linked" };
  const caller: TaskCaller = { principal: person };
  const taskId = session.subject.taskId;
  if (input.stop) return await stopOf(deps, { ...caller, companyRole: await companyRoleOf(deps, person) }, taskId, input.activityId);
  const task = await readTask(flow, taskId);
  const standing = await messageStandingOf(flow, caller, task);
  if (standing?.authority !== "owner") return NOT_YOURS;
  const posted = await postTaskMessage(flow, {
    taskId, ...messageSourceOf(input), ...(input.sessionId === undefined ? {} : { replyRef: input.sessionId }), person: { developerId: developerIdOf(person), name: person.displayName.trim().slice(0, 200) || "Rovara member" }, text: input.text, fence: standing.fence,
  });
  if (posted.outcome === "not_allowed") return NOT_YOURS;
  if (posted.outcome === "refused") return { outcome: "refused", words: posted.words };
  const planWaits = task?.workflow?.stage === "PLAN_REVIEW" && task.workflow.state === "WAITING";
  return { outcome: posted.repeated ? "repeated" : "saved", ...(planWaits ? { planWaits: { sessionId: session.sessionId } } : {}), ...(posted.asksChanges === true ? { asksChanges: true as const } : {}) };
}
