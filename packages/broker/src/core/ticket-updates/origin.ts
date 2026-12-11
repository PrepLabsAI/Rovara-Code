// The ticket a task started from, and what the ticket write-back needs to know about the install it runs in. ONLY the ticket intake itself recorded as started for THIS task is ever written to (a ticket someone linked by
// hand, or any other place, never is): `originTicketOf` is the one place that rule lives. The write itself is the one notifier's (`core/notifier/ticket-sink.ts`, the Linear sink's comment mode).
import {
  intakeItemIdOf, type DocumentStore, type HostScope, type OrgId, type Tracker,
} from "@agentx/contracts";
import { readIntakeItem } from "../intake/store.js";
import type { TaskLogMilestoneDeps } from "../task-log/milestones.js";
import { sessionBindingsOf } from "../sessions/bindings.js";

export const TICKET_UPDATES_PER_HOUR = 120;
/** The most comments one task puts on its ticket: the last of them says where the rest is (the Rovara page). */
export const TICKET_UPDATES_PER_TASK = 12;

/** The ticket a task started from, as intake recorded it (system, id and link checked by the intake schema). */
export interface TicketRef { tracker: string; id: string; url: string }

export interface TicketUpdatesDependencies {
  store: Pick<DocumentStore, "get" | "getMany" | "put" | "update" | "delete" | "query" | "transact">;
  now: () => number;
  /** The tracker registered under a system's name, or undefined. A ticket whose tracker is not registered (or cannot write) is not written to. */
  trackerFor(system: string): Tracker | undefined;
  /** What a tracker call is scoped to (the install's company). */
  scope: HostScope;
  /** L4-U5: the project's setup page when the host has an https address for it. Absent: the comment says to open the setup page in Rovara. */
  setupUrl?: ((project: string) => string | undefined) | undefined;
  log?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
  /**
   * Whether more than the task's owner can see this task (the project's members, a shared task). Absent, a failure, or false: only the owner can, which is every task on a laptop. A task only its owner can see is never
   * written above `status_only` to a tracker that cannot make an internal comment (design B5): fail closed.
   */
  taskShared?: ((orgId: OrgId, taskId: string) => Promise<boolean>) | undefined;
  /** The task's page on the web, when the host has an https address for it. Absent: the thread has no "Full detail" line. */
  taskUrl?: ((taskId: string) => string | undefined) | undefined;
  /** The task's page on the web from what the task record names (its session and project), for a host whose page address needs them (hosted). Read for a stop notice; absent: `taskUrl`'s answer, or no link. */
  pageOf?: ((task: { taskId: string; sessionId?: string | undefined; project?: string | undefined }) => string | undefined) | undefined;
  /** The summary of the plan waiting for review, for the task log's `plan_summary` (`core/task-log`). Absent: no plan summary is logged, so none is written to a ticket. */
  planSummaryOf?: TaskLogMilestoneDeps["planSummaryOf"];
  /**
   * UX lane I: the task's proof in one line (the level and the method, never a check or file name), read when the thread is drawn and only once the task has a pull request. It is NOT stored in the task log, so an older reader of
   * the log (a deployment still rolling out) loses nothing. Absent, a failure or undefined: the thread has no proof line.
   */
  proofOf?: ((orgId: OrgId, taskId: string) => Promise<string | undefined>) | undefined;
}

/** The ticket intake started this task from, verified against the intake item; undefined when the task did not start from a ticket Rovara writes to. */
export async function originTicketOf(
  deps: Pick<TicketUpdatesDependencies, "store" | "now">, input: { orgId: OrgId; project: string; taskId: string; sessionId: string },
  options: { strict?: boolean } = {},
): Promise<TicketRef | undefined> {
  const bindings = await sessionBindingsOf(deps.store, input.orgId, input.sessionId);
  for (const binding of bindings) {
    if (binding.kind !== "tracker_item") continue;
    const item = await readIntakeItem(deps, input.orgId, input.project, intakeItemIdOf(binding.system, binding.id));
    // Intake itself must have started THIS task from this ticket; a ticket bound any other way is not written to.
    if (item === undefined || item.state !== "started" || item.system !== binding.system || item.id !== binding.id) continue;
    if (item.sessionId !== input.sessionId && item.taskId !== input.taskId) continue;
    // Above `status_only` (customer words leave) the item must name THIS task: an item that intake marked started for a session that was already bound to the ticket by hand (a duplicate, a raced start) names no task.
    if (options.strict === true && item.taskId !== input.taskId) continue;
    return { tracker: binding.system, id: binding.id, url: item.url };
  }
  return undefined;
}
