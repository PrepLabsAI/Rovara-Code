// The attention queue's pending rows: the partition and the key of one row (company, person, session, kind), in a file of their own so the task flow can write a row (an admin's stop tells the owner) without importing the queue.
export const PENDING_PK = "NOTIFY_PENDING";
/** An admin stopped the task of its owner (F2-B): a notice to the owner, in plain words, with no "needs you". */
export const STOPPED_BY_ADMIN = "stopped_by_admin";
/** The asker (or a co-owner) reminded the company's admins of a plan that waits on one (`task.remind-admins`): told to each admin, in plain words, only while they are an admin and the plan still waits at the spending rule. */
export const PLAN_ADMIN_REMINDER = "plan_admin_reminder";
export const pendingRowKey = (orgId: string, developerId: string, sessionId: string, kind: string): { pk: string; sk: string } => ({ pk: PENDING_PK, sk: `${orgId}#${developerId}#${sessionId}#${kind}` });
/**
 * A stale-wait reminder or notice (core/stale-wait) is a row of its OWN: the same key with this ending. It must never share the key of the ordinary row of the same session and kind (a plain "needs you" that is still waiting to be told),
 * because a put on a shared key would replace that row.
 */
export const STALE_WAIT_SK_SUFFIX = "~stale-wait";
export const pendingStaleWaitKey = (orgId: string, developerId: string, sessionId: string, kind: string): { pk: string; sk: string } => {
  const key = pendingRowKey(orgId, developerId, sessionId, kind);
  return { pk: key.pk, sk: `${key.sk}${STALE_WAIT_SK_SUFFIX}` };
};
