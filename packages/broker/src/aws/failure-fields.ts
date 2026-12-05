/**
 * What a failure says about itself, for the log and nothing else: the error's class name, a document store's own code, and the AWS error's name when the store's message carries it (`the put failed: AccessDeniedException`).
 * Never the message's text beyond that one name, a token or anything from the direct message.
 */
export function failureFields(error: unknown): Record<string, string> {
  const code = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
  const aws = error instanceof Error ? /^the [A-Za-z]{1,20} failed: ([A-Za-z]{3,60})$/u.exec(error.message)?.[1] : undefined;
  return { errorName: error instanceof Error ? error.name : "unknown", ...(code === undefined ? {} : { errorCode: code.slice(0, 60) }), ...(aws === undefined ? {} : { awsError: aws }) };
}
