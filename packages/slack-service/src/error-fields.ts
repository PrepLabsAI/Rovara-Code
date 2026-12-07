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

/** Answers that a retry cannot change: the control plane said no (a refusal or a request it will never accept), so SQS redelivery would only repeat it. Anything else is treated as transient. */
const PERMANENT_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "CONFIG_INVALID"]);
const PERMANENT_STATUSES: ReadonlySet<number> = new Set([400, 401, 403]);

/** Whether the control plane refused this request for good (FORBIDDEN, CONFIG_INVALID, or HTTP 400, 401 or 403), so waiting and trying again will not help. */
export function isPermanentRefusal(error: unknown): boolean {
  const { status, errorCode } = errorFields(error);
  return (errorCode !== undefined && PERMANENT_CODES.has(errorCode)) || (status !== undefined && PERMANENT_STATUSES.has(status));
}

/** Whether a failed delivery is left for SQS to redeliver: not on the last delivery, and not when the control plane refused for good. */
export function leftForRedelivery(error: unknown, finalAttempt: boolean): boolean {
  return !finalAttempt && !isPermanentRefusal(error);
}

/**
 * What the Slack service says when it gives a request up: for a refusal the control plane will repeat, the log event `request.refused`, its fields (status and code, never the message) and the control
 * plane's own sentence when it sent one; for any other failure (the last delivery of a transient one), `request.abandoned` with the error's name and its message. The text is at most 500 characters.
 */
export function abandonmentReport(error: unknown): { event: "request.refused" | "request.abandoned"; fields: Record<string, unknown>; text: string } {
  const refused = isPermanentRefusal(error);
  const words = (refused && error instanceof ServiceRequestError ? error.detail : undefined) ?? (error instanceof Error ? error.message : "unknown error");
  return {
    event: refused ? "request.refused" : "request.abandoned",
    fields: refused ? errorFields(error) : { errorName: error instanceof Error ? error.name : "unknown" },
    text: words.length > 500 ? `${words.slice(0, 500)}…` : words,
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
