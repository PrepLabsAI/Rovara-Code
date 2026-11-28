// #1668: what a log line may say about an error. Before, a failed control-plane call was logged as `errorName: "Error"` and nothing else, so a refusal could not be told from a fault. Now an answer
// from the control plane carries its HTTP status and its error code (a fixed token such as FORBIDDEN). An error's message is never logged: it can echo a project or a person.

/** A control-plane answer that was an error (serviceRequestWith, thread-api.ts): the message as before, with the status and the code beside it. */
export class ServiceRequestError extends Error {
  override readonly name = "ServiceRequestError";
  constructor(message: string, readonly status: number, readonly code: string | undefined) {
    super(message);
  }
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
