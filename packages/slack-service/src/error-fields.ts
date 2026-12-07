// #1668: what a log line may say about an error. Before, a failed control-plane call was logged as `errorName: "Error"` and nothing else, so a refusal could not be told from a fault. Now an answer
// from the control plane carries its HTTP status and its error code (a fixed token such as FORBIDDEN). An error's message is never logged: it can echo a project or a person.

/** A control-plane answer that was an error (serviceRequestWith, thread-api.ts): the message as before, with the status and the code beside it. */
export class ServiceRequestError extends Error {
  override readonly name = "ServiceRequestError";
  /** `detail` is the control plane's own sentence for the refusal (without the call's name or the code), when it sent one. */
  constructor(message: string, readonly status: number, readonly code: string | undefined, readonly detail?: string) {
    super(message);
  }
}

/** What a member is told when a failure is not one of the control plane's own answers: its message can echo a provider's answer (a rejected key, a model's refusal), so it is never posted. */
export const GENERIC_FAILURE_TEXT = "something went wrong on Rovara's side. Please try again in a moment.";

/**
 * The broker's answer (400 CONFIG_INVALID) to any error it did not recognise: a dropped socket to DynamoDB, a failed fetch. It says nothing about the request, so a retry may well succeed.
 * Kept in step with UNEXPECTED_REQUEST_MESSAGE in packages/broker/src/aws/broker-shared.ts (tests/unit/slack-service-error-fields.test.ts compares them).
 */
export const BROKER_UNEXPECTED_ERROR_TEXT = "Rovara could not handle this request; check it and try again, or ask an admin to check the broker logs";

/** The broker's refusal of a request that names no company (company-layout.ts NO_COMPANY_REFUSED), by the words that say so. */
const NO_COMPANY_MARKER = /names no company/iu;

/** What a Slack member is told instead of that refusal. Kept in step with the start refusal's words (workflowStartFailureNotice, FORBIDDEN). */
export const NO_PROJECT_TEXT = "This channel isn't connected to a Rovara project you can use. Ask a Rovara admin to check the channel.";

/** The control plane's answers that a retry cannot change: it said no, or the thing asked about is not there. */
const PERMANENT_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "CONFIG_INVALID", "NOT_FOUND"]);

/**
 * Whether the control plane itself refused this request for good, so waiting and trying again will not help: a `ServiceRequestError` (an answer of ours, never a provider SDK's or a bare
 * gateway answer, which can carry a 400, 401 or 403 for a key rotation or a clock skew that mends itself) whose code is FORBIDDEN, CONFIG_INVALID or NOT_FOUND, or whose status is 400 and which names a code.
 * Not the broker's catch-all for an error it did not recognise (BROKER_UNEXPECTED_ERROR_TEXT): that is often transient, so it keeps its retries.
 */
export function isPermanentRefusal(error: unknown): boolean {
  if (!(error instanceof ServiceRequestError) || error.detail === BROKER_UNEXPECTED_ERROR_TEXT) return false;
  const { status, errorCode } = errorFields(error);
  return errorCode !== undefined && (PERMANENT_CODES.has(errorCode) || status === 400);
}

/** Whether a failed delivery is left for SQS to redeliver: not on the last delivery, and not when the control plane refused for good. */
export function leftForRedelivery(error: unknown, finalAttempt: boolean): boolean {
  return !finalAttempt && !isPermanentRefusal(error);
}

/**
 * What the Slack service says when it gives a request up: for a refusal the control plane will repeat, the log event `request.refused`, its fields (status and code, never the message) and the control
 * plane's own sentence when it sent one; for any other failure, `request.abandoned` with the error's name, and the control plane's message when the failure is its own answer (a `ServiceRequestError`) or
 * a fixed sentence when it is anything else (never a provider's text). The text is at most 500 characters.
 */
export function abandonmentReport(error: unknown): { event: "request.refused" | "request.abandoned"; fields: Record<string, unknown>; text: string } {
  const refused = isPermanentRefusal(error);
  const own = error instanceof ServiceRequestError ? (refused ? error.detail : undefined) ?? error.message : GENERIC_FAILURE_TEXT;
  // The broker's own words for a request that reached it with no company ("This request names no company ...") mean nothing to a Slack member: say what to do instead.
  if (error instanceof ServiceRequestError && (NO_COMPANY_MARKER.test(own) || NO_COMPANY_MARKER.test(error.message))) {
    return { event: "request.refused", fields: errorFields(error), text: NO_PROJECT_TEXT };
  }
  return {
    event: refused ? "request.refused" : "request.abandoned",
    fields: refused ? errorFields(error) : { errorName: error instanceof Error ? error.name : "unknown" },
    text: own.length > 500 ? `${own.slice(0, 500)}…` : own,
  };
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

/** The error's name, and its status and code when it has them. */
export function errorFields(error: unknown): { errorName: string; status?: number; errorCode?: string } {
  const errorName = error instanceof Error ? error.name : "unknown";
  const status = (error as { status?: unknown } | undefined)?.status;
  const code = (error as { code?: unknown } | undefined)?.code;
  return {
    errorName,
    ...(typeof status === "number" && Number.isInteger(status) ? { status } : {}),
    ...(typeof code === "string" && ERROR_CODE.test(code) ? { errorCode: code } : {}),
  };
}
