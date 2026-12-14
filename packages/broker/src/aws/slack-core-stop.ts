// S2 (core switch-on gate): Slack's thread stop and the Slack Stop button for a task the core owns (see core-stop-entry.ts for the whole picture). Each reaches the core's authorized stop
// (`POST /v1/dev/tasks/{id}/cancel`, S1) as the Slack person's linked Rovara person, so the rule is the core's (the task's owner, or a live owner/admin of the task's company), never
// weaker; a refusal reads as the workflow's own "not the owner" answer. On purpose, the workflow's thread checks (this task's own thread, a view-only share) are not added: the core's rule
// alone decides, and a refusal never says which check failed. `undefined`: not the core's, and the broker runs exactly what it ran before.
import { agentXError, notAllowedWords, SLACK_CHANNEL, type ActionOffer, type SharedTaskRecord, type SlackChannelBinding, type SlackThread } from "@agentx/contracts";
import { closeCoreTaskAs, coreTaskStatusAs, isCoreTask, stopCoreTaskAs, type CoreEntryCaller, type CoreTaskEntry, type EngineStateTable, type SlackPlace } from "./engine-boundary.js";
import type { CoreStopOutcome } from "./core-stop-entry.js";
import { sessionPageUrl } from "../core/decisions/open-path.js";
import { taskSessionId } from "../core/sessions/create.js";

export interface SlackCallerLike { developerId: string; sessionId: string; name: string }
const entryCallerOf = (caller: SlackCallerLike): CoreEntryCaller => ({ developerId: caller.developerId, sessionId: caller.sessionId, name: caller.name });

/**
 * What Slack's thread stop answers for a core task: a stop asked, a close made or sent to the web, nothing to do, or not the person's to do. `CLOSE_CHANGED`: the task changed while it was being closed (nothing was closed). `CLOSE_FAILED`: the close could not be made just now (unavailable, busy, raced): try again, never "not the owner". `ALREADY_ENDED`: the task is
 * already closed or stopped. `OWNER_ONLY`: the task waits, so nothing runs to stop, and only its owner can close it (a company admin who is not the owner is told so, never "stopping").
 */
export type CoreThreadStopOutcome = CoreStopOutcome | { outcome: "NOTHING_RUNNING" } | { outcome: "NOT_OWNER" } | { outcome: "CLOSED"; taskId: string } | { outcome: "CLOSE_ON_WEB"; taskId: string } | { outcome: "CLOSE_CHANGED"; taskId: string } | { outcome: "CLOSE_FAILED"; taskId: string }
  | { outcome: "ALREADY_ENDED"; taskId: string } | { outcome: "OWNER_ONLY"; taskId: string; /** The task's page, where its owner closes it (absent when the install has no web address). */ pageUrl?: string };

/** The task view's status words of a task that is over (closed, merged, answered) or stopped: nothing is running and nothing is left to stop. */
const ENDED_STATUSES: ReadonlySet<string> = new Set(["done", "stopped"]);
/** The status words of a task that waits for a person (a plan, an answer, a review, a merge): no step is running. */
const WAITING_STATUSES: ReadonlySet<string> = new Set(["needs_you", "waiting"]);

/** The Slack place of a typed stop: the thread and the person who wrote it, the way the task action registry takes them. */
export const slackPlaceOf = (thread: SlackThread, userId: string): SlackPlace => ({
  conversation: { channel: SLACK_CHANNEL, tenant: thread.teamId, space: thread.channelId, thread: thread.threadTs },
  actor: { channel: SLACK_CHANNEL, tenant: thread.teamId, userId },
});

/**
 * What this person is offered on the task now, read as the Slack person from this thread (the same offers the Slack card shows). `undefined` where the offers cannot be read: the core's stop then runs as before.
 */
async function offersOf(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string, place: SlackPlace): Promise<ReadonlyMap<string, ActionOffer> | undefined> {
  if (entry?.taskActions === undefined) return undefined;
  try { const offers = await entry.taskActions(caller, taskId, place); return offers === undefined ? undefined : new Map(offers.map((offer) => [offer.id, offer])); } catch { return undefined; }
}

/** The close of a task whose offers include Close, made through the Slack door: what the thread is told. */
async function closeOutcome(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string, place: SlackPlace, close: ActionOffer): Promise<CoreThreadStopOutcome> {
  const closed = await closeCoreTaskAs(entry, caller, taskId, place, close);
  if (closed === "closed") return { outcome: "CLOSED", taskId };
  if (closed === "needs_web") return { outcome: "CLOSE_ON_WEB", taskId };
  if (closed === "changed") return { outcome: "CLOSE_CHANGED", taskId };
  return closed === "failed" ? { outcome: "CLOSE_FAILED", taskId } : { outcome: "NOT_OWNER" };
}

/**
 * Neither Stop nor Close is offered: say what is true of the task instead of "stopping" something that is not running. A task that is over is over for everyone; a waiting one is the owner's to close (said only where the offers were read, so a
 * person whose offers could not be read is never told they may not). `undefined`: the standing says neither, or cannot be read.
 */
async function idleOutcome(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string, offersRead: boolean, webAppOrigin: string | undefined): Promise<CoreThreadStopOutcome | undefined> {
  const status = await coreTaskStatusAs(entry, caller, taskId);
  if (status === undefined) return undefined;
  if (ENDED_STATUSES.has(status)) return { outcome: "ALREADY_ENDED", taskId };
  if (!offersRead || !WAITING_STATUSES.has(status)) return undefined;
  const pageUrl = sessionPageUrl(webAppOrigin, taskSessionId(taskId));
  return { outcome: "OWNER_ONLY", taskId, ...(pageUrl === undefined ? {} : { pageUrl }) };
}

/**
 * Slack's thread stop, for a thread whose shared task the core owns. A closed share, or a channel now bound to another project, stops nothing (as the workflow's thread stop).
 *
 * A task that waits (for a plan's approval, an answer, a review) has nothing running, so the registry offers its owner Close and no Stop. A typed stop does what the page does: where Stop is offered the core's stop runs; where Close is offered the
 * task is closed through the Slack task action door (the audit says Slack); where neither is offered, the task's own standing says why (`idleOutcome`). Where the offers or the standing cannot be read, the core's stop runs as before and its own
 * rule decides.
 */
export async function coreThreadStop(table: EngineStateTable, entry: CoreTaskEntry | undefined, shared: SharedTaskRecord | undefined, binding: Pick<SlackChannelBinding, "projectName">,
  caller: () => Promise<SlackCallerLike>, place: SlackPlace, webAppOrigin?: string): Promise<CoreThreadStopOutcome | undefined> {
  if (shared === undefined || !await isCoreTask(table, shared.taskId)) return undefined;
  if (shared.closedAt !== undefined || binding.projectName !== shared.project) return { outcome: "NOTHING_RUNNING" };
  const taskId = shared.taskId;
  const as = entryCallerOf(await caller());
  const offered = await offersOf(entry, as, taskId, place);
  if (offered?.has("task.stop") !== true) {
    const close = offered?.get("task.close");
    const told = close === undefined ? await idleOutcome(entry, as, taskId, offered !== undefined, webAppOrigin) : await closeOutcome(entry, as, taskId, place, close);
    if (told !== undefined) return told;
  }
  return await stopCoreTaskAs(entry, as, taskId) === "stopped" ? { outcome: "CANCEL_REQUESTED", taskId } : { outcome: "NOT_OWNER" };
}

/** The Stop button's refusal for a person who may not stop the task (the words the old Slack workflow gave, kept). */
export const CORE_STOP_BUTTON_REFUSAL = notAllowedWords("task.stop");

/**
 * The Slack Stop button (`workflow-close` with `stop`) on a task the core owns: its running step is stopped; the core closes nothing here yet. `checks` is the press's own Slack checks
 * (the Slack workspace is enabled, and the person is a linked person of its company), run before the stop. A refusal is the owner-only refusal. `undefined`: not a Stop of a core task.
 */
export async function coreStopButton(table: EngineStateTable, entry: CoreTaskEntry | undefined, event: { taskId: string; stop?: true }, caller: () => Promise<SlackCallerLike>): Promise<{ stopped: "cancelling" } | undefined> {
  if (event.stop !== true || !await isCoreTask(table, event.taskId)) return undefined;
  if (await stopCoreTaskAs(entry, entryCallerOf(await caller()), event.taskId) !== "stopped") throw agentXError("FORBIDDEN", CORE_STOP_BUTTON_REFUSAL);
  return { stopped: "cancelling" };
}
