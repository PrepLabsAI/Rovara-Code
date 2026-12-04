// MEMBERSHIP-READ-FAILS-SAFE (briefs/arch-cleanup/REMOVED-MEMBER-ANSWER-FINDINGS.md): the ONE rule for a read of a person's company membership (or of the grant that rides on it).
//   "The read says there is NO membership (or it is revoked)": a positive fact. Access ends and the answer stays as it was (fail closed): a refusal, and where a session is involved the session may end.
//   "The read FAILED" (the store threw, timed out, was throttled): NOT a fact about the person. The answer is a retryable 503 (RUNTIME_UNAVAILABLE, the existing words), nothing is served, and NOTHING is revoked, ended or
//   refused as "no such task" / "sign in again". Absence is never inferred from an error.
// Every place that reads membership wraps the read in `readingMembership` (so any throw becomes the one marked error), and every place that used to catch such a read and treat it as "no membership" lets the marked
// error through (`rethrowMembershipReadFailure`). The token refresh and the request path use this same pair, so the two cannot disagree.
import { agentXError, type AgentXError } from "@agentx/contracts";

/** The existing runtime-unavailable words (aws/broker-shared.ts AWS_TEMPORARY_MESSAGE), the words every retryable AWS failure already answers. */
export const MEMBERSHIP_READ_FAILED_WORDS = "Rovara could not reach AWS just now; try again in a moment";

const failures = new WeakSet<object>();
/** What made a marked read fail, kept beside it (never in its words), so a caller that ends a page on its read budget can tell that failure from any other. */
const causes = new WeakMap<object, unknown>();

/** The one error for "the membership read failed": 503 RUNTIME_UNAVAILABLE with the existing words. Never carries the store's own words. */
export function membershipReadFailed(cause?: unknown): AgentXError {
  const error = agentXError("RUNTIME_UNAVAILABLE", MEMBERSHIP_READ_FAILED_WORDS);
  failures.add(error);
  if (cause !== undefined) causes.set(error, cause);
  return error;
}

/** The error a failed membership read was marked from (undefined for anything else). It is still a failed read everywhere: only a list page uses it, to end on its read budget with a cursor. */
export function membershipReadFailureCause(error: unknown): unknown {
  return typeof error === "object" && error !== null ? causes.get(error) : undefined;
}

export function isMembershipReadFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && failures.has(error);
}

/** Runs a read of a person's membership (or grant). A throw of any kind is "the read failed", never "no membership". */
export async function readingMembership<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw isMembershipReadFailure(error) ? error : membershipReadFailed(error);
  }
}

/** `.catch(orIfNotMembershipFailure(fallback))`: the fallback for any error EXCEPT a failed membership read, which goes on up as the retryable 503. */
export const orIfNotMembershipFailure = <T>(fallback: T) => (error: unknown): T => { rethrowMembershipReadFailure(error); return fallback; };

/** For a `catch` that used to turn any error into "no membership": a failed read goes on up as the retryable answer. */
export function rethrowMembershipReadFailure(error: unknown): void {
  if (isMembershipReadFailure(error)) throw error;
}

/** For a `catch` that answers a refusal value: `otherwise` for any error, `retry` (the retryable answer) when the error is a failed membership read. */
export function failedReadOr<T>(error: unknown, otherwise: T, retry: T): T {
  return isMembershipReadFailure(error) ? retry : otherwise;
}
