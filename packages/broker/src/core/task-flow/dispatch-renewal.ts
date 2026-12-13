// Renewing a dispatch message (beta 12-12). A dispatch message has a budget of receives (DISPATCH_ATTEMPTS_MAX, about 16 minutes), and a message past it ends its run. Two things used to spend that budget that are no failed try:
//   - a machine that is still being made (a cold boot takes about five minutes, and a start the account's limits held back began its boot late): the budget ran out while the machine was still coming up;
//   - a preparation that never reached a machine at all (the line, the limits, a slow start): it ended with "the worker machine did not become ready in time" and the task said its repository could not be prepared.
// A renewal sends the same dispatch message again through the outbox (the hosted batch cannot enqueue itself, and the message's keys are fixed) and acknowledges this one, so the next delivery starts a new budget. What bounds it is kept on
// the operation: a machine still starting is waited for up to BOOT_WAIT_MS from the first message of its grant, and a preparation that never reached a machine is renewed once.
import { change, when } from "@agentx/contracts";
import type { Queue, ReceivedMessage } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { OperationRecord } from "./records.js";
import { dispatchQueueName, iso, log } from "./support.js";
import { workspaceKeys } from "./workspace-location.js";

/** How long a machine that is still being made is waited for, from the first dispatch message of its grant: the provisioner's own limit (it fails a provisioning at 45 minutes). */
export const BOOT_WAIT_MS = 45 * 60_000;
/** A starting machine is renewed only in the last few receives of a message (a renewal is delivered at once, so it is kept for the end of the budget and not made on every try). */
export const RENEW_MARGIN = 5;

/** A renewal and what it records on the operation (the time the wait began, or that the one renewal of a preparation was used). True when it was sent and this message acknowledged; false when the operation moved on (its fence) and nothing was sent. */
async function renew(deps: TaskFlowDeps, queue: Queue, message: ReceivedMessage, operation: OperationRecord, record: Array<ReturnType<typeof change.set>>, why: string): Promise<boolean> {
  const location = await workspaceKeys(deps, operation.workspaceId);
  const id = `${operation.id}:renew:${Date.parse(iso(deps))}`;
  const body = { v: 1, companyId: deps.companyId, workspaceId: operation.workspaceId, operationId: operation.id };
  const applied = await deps.store.transact([
    { kind: "update", key: location.operationKey(operation.id), ops: record, condition: when.eq("fence", operation.fence) },
    deps.outbox.stage({ id, companyId: deps.companyId, queue: dispatchQueueName(deps), body, attributes: { kind: operation.kind } }),
  ]);
  if (!applied.applied) return false;
  log(deps, { event: "task_flow.dispatch_renewed", operationId: operation.id, why });
  await deps.outbox.relay({ companyId: deps.companyId, ids: [id] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  await queue.ack(message.receiptHandle);
  return true;
}

/**
 * A machine that is still starting, near the end of the message's receives: renew the message, so a boot is never ended by the budget of the tries (it is still bounded: BOOT_WAIT_MS from its first message, and the provisioner
 * fails a provisioning that does not finish). True when it was renewed (the message is acknowledged and its successor sent).
 */
export async function renewWhileStarting(deps: TaskFlowDeps, queue: Queue, message: ReceivedMessage, operation: OperationRecord, attemptsMax: number): Promise<boolean> {
  if (message.receiveCount < attemptsMax - RENEW_MARGIN) return false;
  const since = operation.dispatchWaitSince ?? message.enqueuedAt;
  const waited = Date.parse(iso(deps)) - Date.parse(since);
  if (!Number.isFinite(waited) || waited >= BOOT_WAIT_MS) return false;
  return renew(deps, queue, message, operation, [change.set("dispatchWaitSince", since)], "starting");
}

/** A preparation whose budget is spent and that never reached a machine (nothing was handed to one): accepted once more, with a new budget, before it is ended as failed. True when it was renewed. */
export async function reAcceptPrepare(deps: TaskFlowDeps, queue: Queue, message: ReceivedMessage, operation: OperationRecord): Promise<boolean> {
  if (operation.kind !== "prepare" || operation.machineId !== undefined || operation.reAccepted === true) return false;
  return renew(deps, queue, message, operation, [change.set("reAccepted", true)], "re-accepted");
}
