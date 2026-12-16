// A Get ready run that waits for an open-workspace place (owner decision 8, 2026-12-15): at the person's or the install's workspace limit a Get ready press is not refused, it queues like a task, in the same line and under the
// same fence. This file holds the two pieces the queue needs that are about the run and not about the line:
//   - the QUEUED RUN marker: one item per project naming the queued run's task, written in the queue's own transaction and taken away in the transaction that starts, cancels or stops it. It is what lets a second press, the
//     page's read and Stop find the waiting run (the project's pointer names only a run that has started), and what keeps one project from having two Get ready runs waiting;
//   - what a queued run keeps to be started later: the request as the route made it (pins, kept rows, the person's note), as JSON.
import { when, type DocumentStore, type OrgId, type TransactItem, type DocumentKey } from "@agentx/contracts";
import { setupPartition } from "./keys.js";
import type { Carried } from "./session-carry.js";
import type { EnvironmentRunDescriptor } from "../task-flow/records.js";

/** Why the person who pressed was allowed (the audit word): kept with the queued run so its later start is audited the same way. */
export type QueuedRunBasis = "company-owner" | "company-admin" | "project-admin";

/** What a queued Get ready run keeps in its line entry: everything the start needs that is not in the request itself. Plain data, never a closure. */
export interface QueuedSetupRun {
  requestId: string;
  project: string;
  /** The text of the run's request (what the task is started with). */
  text: string;
  environment: EnvironmentRunDescriptor;
  /** The repositories a Continue keeps: their rows are copied under the run when it starts. */
  carried: readonly Carried[];
  basis: QueuedRunBasis;
  rerun: boolean;
}

/** The project's marker of a Get ready run that waits in line. In the project's setup partition, beside the pointer. */
export const queuedRunKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: setupPartition(orgId, project), sk: "QUEUED_RUN" });

/** The marker's write, for the transaction that queues the run. It holds only while the project has no marker: two presses at once cannot both queue. */
export function queuedRunPutItem(input: { orgId: OrgId; project: string; taskId: string; at: string }): TransactItem {
  return { kind: "put", item: { ...queuedRunKey(input.orgId, input.project), entityType: "SETUP_QUEUED_RUN", orgId: input.orgId, project: input.project, taskId: input.taskId, queuedAt: input.at }, condition: when.absent() };
}

/** The marker's removal, for the transaction that starts, cancels or stops the queued run (so a run is never both waiting and started). */
export const queuedRunLeaveItem = (orgId: OrgId, project: string): TransactItem => ({ kind: "delete", key: queuedRunKey(orgId, project) });

/** The task of the project's queued Get ready run, or undefined when none waits. The marker alone: the caller reads the task to know it still waits. */
export async function queuedRunTaskId(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string): Promise<string | undefined> {
  const item = await store.get(queuedRunKey(orgId, project));
  return item?.["entityType"] === "SETUP_QUEUED_RUN" && item["orgId"] === orgId && typeof item["taskId"] === "string" ? item["taskId"] : undefined;
}
