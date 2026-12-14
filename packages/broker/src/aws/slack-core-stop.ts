// S2 (core switch-on gate): Slack's thread stop and the Slack Stop button for a task the core owns (see core-stop-entry.ts for the whole picture). Each reaches the core's authorized stop
// (`POST /v1/dev/tasks/{id}/cancel`, S1) as the Slack person's linked Rovara person, so the rule is the core's (the task's owner, or a live owner/admin of the task's company), never
// weaker; a refusal reads as the workflow's own "not the owner" answer. On purpose, the workflow's thread checks (this task's own thread, a view-only share) are not added: the core's rule
// alone decides, and a refusal never says which check failed. `undefined`: not the core's, and the broker runs exactly what it ran before.
import { agentXError, notAllowedWords, type SharedTaskRecord, type SlackChannelBinding } from "@agentx/contracts";
import { closeCoreTaskAs, isCoreTask, stopCoreTaskAs, type CoreEntryCaller, type CoreTaskEntry, type EngineStateTable } from "./engine-boundary.js";
import type { CoreStopOutcome } from "./core-stop-entry.js";

export interface SlackCallerLike { developerId: string; sessionId: string; name: string }
const entryCallerOf = (caller: SlackCallerLike): CoreEntryCaller => ({ developerId: caller.developerId, sessionId: caller.sessionId, name: caller.name });

/** What Slack's thread stop answers for a core task: a stop asked, a close made or sent to the web, nothing to do, or not the person's to do. */
export type CoreThreadStopOutcome = CoreStopOutcome | { outcome: "NOTHING_RUNNING" } | { outcome: "NOT_OWNER" } | { outcome: "CLOSED"; taskId: string } | { outcome: "CLOSE_ON_WEB"; taskId: string };

/**
 * A task that waits (for a plan's approval, an answer, a review) has nothing running, so the web offers it Close and no Stop. A typed stop does what the web does: it asks the task's offers, and where Stop is not offered but Close is, it closes the
 * task through the web's own door and says so. Where the offers cannot be read, or offer neither, the core's stop runs as before.
 */
async function closeOfferedInstead(entry: CoreTaskEntry | undefined, caller: CoreEntryCaller, taskId: string): Promise<boolean> {
  if (entry?.taskActions === undefined) return false;
  let offers: Awaited<ReturnType<NonNullable<CoreTaskEntry["taskActions"]>>>;
  try { offers = await entry.taskActions(caller, taskId); } catch { return false; }
  return offers !== undefined && !offers.some((offer) => offer.id === "task.stop") && offers.some((offer) => offer.id === "task.close");
}

/** Slack's thread stop, for a thread whose shared task the core owns. A closed share, or a channel now bound to another project, stops nothing (as the workflow's thread stop). */
export async function coreThreadStop(table: EngineStateTable, entry: CoreTaskEntry | undefined, shared: SharedTaskRecord | undefined, binding: Pick<SlackChannelBinding, "projectName">,
  caller: () => Promise<SlackCallerLike>): Promise<CoreThreadStopOutcome | undefined> {
  if (shared === undefined || !await isCoreTask(table, shared.taskId)) return undefined;
  if (shared.closedAt !== undefined || binding.projectName !== shared.project) return { outcome: "NOTHING_RUNNING" };
  const as = entryCallerOf(await caller());
  if (await closeOfferedInstead(entry, as, shared.taskId)) {
    const closed = await closeCoreTaskAs(entry, as, shared.taskId);
    if (closed === "closed") return { outcome: "CLOSED", taskId: shared.taskId };
    return closed === "needs_web" ? { outcome: "CLOSE_ON_WEB", taskId: shared.taskId } : { outcome: "NOT_OWNER" };
  }
  return await stopCoreTaskAs(entry, as, shared.taskId) === "stopped" ? { outcome: "CANCEL_REQUESTED", taskId: shared.taskId } : { outcome: "NOT_OWNER" };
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
