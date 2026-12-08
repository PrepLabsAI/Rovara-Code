// The dispatcher's one way of asking the helper function (BrokerModelAccess) a question it cannot answer itself because the answer is signed with the task key, which only the broker's role may use. The event goes out
// as one strict payload, with a 15 second abort; the answer is accepted only as exactly the shape the caller names. Anything else (no function name, an invoke error, a timeout, a function error, a non-200, a body that
// is not the helper's `{ statusCode: 200, body }` envelope, an answer of another shape) is a failure with a fixed stage and reason, never a message, a name or a figure of a company. The caller turns a failure into its own
// fail-closed result.
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";
import { MODEL_CHECK_REFRESH_FUNCTION_VARIABLE } from "./model-check-refresh.js";

const INVOKE_TIMEOUT_MS = 15_000;
const Envelope = z.object({ statusCode: z.literal(200), body: z.string() }).passthrough();

/** Where a question the dispatcher could not get answered went wrong: asking the helper (`invoke`), reading its answer (`answer`), or the helper's own "unknown" (`broker`). */
export type ModelAccessStage = "invoke" | "answer" | "broker";
export type ModelAccessAsked<T> = { ok: true; answer: T } | { ok: false; stage: ModelAccessStage; reason: string };

/** The Lambda client the dispatcher asks with (built on the first question; tests give a fake). */
export type ModelAccessClient = Pick<LambdaClient, "send">;

/** Sends `payload` to the helper named by the environment and parses the answer with `answerShape`. Never throws. */
export async function askModelAccessHelper<T>(input: {
  env: NodeJS.ProcessEnv;
  clientConfiguration: { region?: string };
  client: { current: ModelAccessClient | undefined };
  payload: Record<string, unknown>;
  answerShape: z.ZodType<T>;
}): Promise<ModelAccessAsked<T>> {
  const functionName = input.env[MODEL_CHECK_REFRESH_FUNCTION_VARIABLE];
  if (functionName === undefined || functionName === "") return { ok: false, stage: "invoke", reason: "no_helper_function" };
  try {
    input.client.current ??= new LambdaClient(input.clientConfiguration);
    const response = await input.client.current.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(input.payload)) }), { abortSignal: AbortSignal.timeout(INVOKE_TIMEOUT_MS) });
    if (response.StatusCode !== 200 || response.FunctionError !== undefined || response.Payload === undefined || response.Payload.byteLength > 16_000) return { ok: false, stage: "invoke", reason: "invoke_failed" };
    try { return { ok: true, answer: input.answerShape.parse(JSON.parse(Envelope.parse(JSON.parse(Buffer.from(response.Payload).toString("utf8"))).body)) }; } catch { return { ok: false, stage: "answer", reason: "bad_answer" }; }
  } catch (error) {
    return { ok: false, stage: "invoke", reason: error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "invoke_failed" };
  }
}

/** Writes one fixed-words line; a log that fails never turns an unknown answer into a known one. */
export function logUnknown(log: (entry: Record<string, unknown>) => void, entry: Record<string, unknown>): void {
  try { log(entry); } catch { /* see above */ }
}

/** One client for the life of the process, built on the first question (the given one in tests), shared by every asker of the dispatcher. */
export function lazyModelAccessClient(clientConfiguration: { region?: string }, client?: ModelAccessClient): ModelAccessClient {
  let current = client;
  return { send: ((...args: Parameters<ModelAccessClient["send"]>) => (current ??= new LambdaClient(clientConfiguration)).send(...args)) as ModelAccessClient["send"] };
}
