// Lane L9-wire: the task flow's side of a session's stop, retry and message (L6b's `SessionControlHost`). Each runs only after the sessions module checked who is asking.
import { INDEX_EXPIRY_ATTRIBUTE, RUN_MESSAGE_WORDS, agentXError, change, when, type TransactItem } from "@agentx/contracts";
import type { SessionMembers } from "../../core/sessions/access.js";
import { createSessionControl, type MessagePlan, type MessageToDeliver, type SessionControlHost } from "../../core/sessions/control.js";
import { sendLiveSteer } from "../../core/sessions/live-steer.js";
import { noteKey, sessionNoteItems } from "../../core/sessions/notes.js";
import { PLAIN_TASK_REASON, SESSION_ENDED_REASON, TASK_FULL_REASON, routeOfTask } from "../../core/sessions/steer.js";
import type { TaskFlowDeps } from "../../core/task-flow/deps.js";
import { cancelTask } from "../../core/task-flow/cancel.js";
import { prepareTaskCloseAcceptance } from "../../core/task-flow/close-acceptance.js";
import { closeTask } from "../../core/task-flow/close.js";
import { readTask } from "../../core/task-flow/reads.js";
import { retryActivityLine, retryBlockedStep } from "../../core/task-flow/retry.js";
import { pausedAtLimit } from "../../core/task-flow/keep-going.js";
import { PAUSED_AT_LIMIT_REFUSAL } from "../../core/task-flow/owner-round.js";
import { readWorkspace } from "../../core/task-flow/stage-machine.js";
import type { LiveSteerResult } from "../../core/sessions/live-steer.js";

/** A person may message a session this many times an hour (a token bucket), and a task keeps this many messages: a live message can mean paid model work. */
export const MESSAGES_PER_HOUR = 20;
export const MESSAGE_RATE_LIMITED = "You have sent a lot of messages to this task in the last hour. Wait a little, then try again.";

export function createSessionControlHost(deps: TaskFlowDeps, options: { expectedRevision?: number } = {}): SessionControlHost {
  return {
    async cancelTask(taskId): Promise<{ nothingRunning: boolean; message?: string }> {
      return cancelTask(deps, taskId);
    },

    async closeTask(taskId, _requestId, principal) {
      await closeTask(deps, { principal, client: "app" }, taskId);
    },

    async planCloseTask(taskId, input, principal, sessionId) {
      return prepareTaskCloseAcceptance(deps, { principal, client: "app" }, taskId, input, sessionId);
    },

    async retryWorkflow(taskId, _requestId, by, name) {
      const workflow = (await readTask(deps, taskId))?.workflow;
      // A task paused at its limit is not retried (nothing to run again until Keep going): the same words the task page gives.
      if (workflow !== undefined && pausedAtLimit(workflow)) throw agentXError("CONFIG_INVALID", PAUSED_AT_LIMIT_REFUSAL);
      // The same activity line a Retry from the task page writes: who asked, and which step.
      await retryBlockedStep(deps, taskId, options.expectedRevision, undefined, by, workflow === undefined ? undefined : retryActivityLine(name, workflow.stage));
    },

    /**
     * Where a message goes: the task keeps it as a note (`NOTE#<messageId>`, the count on the task) that its next step reads, and a step that is running now takes it live through the worker (when the
     * worker lists `task.liveSteer.v1`). The rate limit is L9-wire's, unchanged: a token bucket of `MESSAGES_PER_HOUR`, and at most `WORKFLOW_THREAD_NOTES_MAX` notes a task. The note, the count and the token go in the message's own
     * transaction (the items), so nothing is counted for a message that is not saved.
     */
    async planMessage(taskId, message): Promise<MessagePlan> {
      const task = await readTask(deps, taskId);
      const route = routeOfTask({ sessionId: message.sessionId }, task);
      if (route.kind === "ended") return { state: "not_delivered", reason: SESSION_ENDED_REASON };
      if (route.kind === "not_delivered") return { state: "not_delivered", reason: route.reason };
      const nowMs = (deps.now?.() ?? new Date()).getTime();
      if (route.kind === "run") return planRunMessage(deps, task!, message, nowMs);
      // A repeat of a message already saved (a crash between its note and its session message) is answered again and not counted.
      const saved = await deps.store.get(noteKey(taskId, message.messageId));
      if (saved !== undefined) return { state: saved["liveDeliveredAt"] === undefined ? "queued" : "delivered" };
      const token = await takeToken(deps, taskId, nowMs);
      if (token === undefined) return { state: "not_delivered", reason: MESSAGE_RATE_LIMITED };
      const built = sessionNoteItems(task, { taskId, source: "app", developerId: message.author.developerId, name: message.author.name, isOwner: message.owner, sessionId: message.sessionId, messageId: message.messageId, text: message.text }, nowMs);
      if (built.outcome === "refused") return { state: "not_delivered", reason: built.reason === "full" ? TASK_FULL_REASON : built.reason === "closed" ? SESSION_ENDED_REASON : PLAIN_TASK_REASON };
      return {
        state: "queued", items: [token, ...built.items],
        async goLive() {
          const sent = await sendLiveSteer({ ...deps, ...(deps.liveSteer === undefined ? {} : { enabled: deps.liveSteer }) }, { taskId, messageId: message.messageId, text: message.text, owner: message.owner, developerId: message.author.developerId });
          if (sent !== "steered") return { taken: false };
          return { taken: true, items: [{ kind: "update", key: noteKey(taskId, message.messageId), ops: [change.set("liveDeliveredAt", (deps.now?.() ?? new Date()).toISOString())] }] };
        },
      };
    },
  };
}

/**
 * The hourly token of a task's messages: a token bucket of `MESSAGES_PER_HOUR`, refilled evenly over the hour (so no burst of twice the limit across an hour boundary). The write is conditioned on the bucket as it was read, so
 * two messages racing cannot both take the last token (the loser's transaction fails and the message is planned again). Undefined: no token left.
 */
export async function takeToken(deps: TaskFlowDeps, taskId: string, nowMs: number): Promise<TransactItem | undefined> {
  const bucketKey = { pk: `DEVTASK#${taskId}`, sk: "MESSAGE_BUCKET" };
  const bucket = await deps.store.get(bucketKey);
  const tokens = bucket === undefined ? MESSAGES_PER_HOUR : Math.min(MESSAGES_PER_HOUR, Number(bucket["tokens"]) + ((nowMs - Number(bucket["at"])) * MESSAGES_PER_HOUR) / 3_600_000);
  if (!(tokens >= 1)) return undefined;
  return {
    kind: "put", item: { ...bucketKey, entityType: "MESSAGE_BUCKET", tokens: tokens - 1, at: nowMs, version: bucket === undefined ? 1 : Number(bucket["version"]) + 1, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + 2 * 3_600 },
    condition: bucket === undefined ? when.absent() : when.eq("version", Number(bucket["version"])),
  };
}

/** The fixed sentence a message to a Get ready run is answered when it was not taken, by why. */
const NOT_TAKEN_WORDS: Readonly<Record<LiveSteerResult, string>> = {
  steered: "", held: "", full: RUN_MESSAGE_WORDS.full, not_ready: RUN_MESSAGE_WORDS.unconfirmed, no_step: RUN_MESSAGE_WORDS.notTaking, old_worker: RUN_MESSAGE_WORDS.notTaking, failed: RUN_MESSAGE_WORDS.notTaking,
};

/**
 * A message to a Get ready run. It is never a note (a run has no thread notes and no note count) and goes live or is refused in fixed words, at once. Two checks come first, in this order: the sender must be able to manage the
 * project (the session levels already refused anyone below `use`), and the run must be past its preparation; only then is a token of the hourly limit taken. A sender who passes both is a project administrator, so the run frames
 * the message as an instruction (`owner_instruction`); what it can ask is limited by the run's own rules, not by who sent it.
 */
async function planRunMessage(deps: TaskFlowDeps, task: NonNullable<Awaited<ReturnType<typeof readTask>>>, message: MessageToDeliver, nowMs: number): Promise<MessagePlan> {
  if (message.manage !== true) return { state: "not_delivered", reason: RUN_MESSAGE_WORDS.manage };
  if ((await readWorkspace(deps, task.workspaceId))?.status === "PREPARING") return { state: "not_delivered", reason: RUN_MESSAGE_WORDS.preparing };
  const token = await takeToken(deps, task.taskId, nowMs);
  if (token === undefined) return { state: "not_delivered", reason: MESSAGE_RATE_LIMITED };
  return {
    state: "queued", items: [token], liveOnly: true,
    async goLive() {
      const sent = await sendLiveSteer({ ...deps, ...(deps.liveSteer === undefined ? {} : { enabled: deps.liveSteer }) }, { taskId: task.taskId, messageId: message.messageId, text: message.text, owner: true, developerId: message.author.developerId });
      if (sent === "steered") return { taken: true };
      return sent === "held" ? { taken: true, reason: RUN_MESSAGE_WORDS.heldForFix } : { taken: false, reason: NOT_TAKEN_WORDS[sent] };
    },
  };
}

/** The session control (who may stop, retry or message; the request recorded once under its id, with the event and the audit step) over this install's flow. Every route that stops or retries uses this one. */
export function createLocalSessionControl(deps: TaskFlowDeps, options: { expectedRevision?: number; members?: SessionMembers | undefined } = {}) {
  return createSessionControl({ store: deps.store, audit: deps.audit, host: createSessionControlHost(deps, options), members: options.members, now: deps.now ?? (() => new Date()) });
}
