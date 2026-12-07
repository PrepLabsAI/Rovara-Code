// A company's saved model check (the broker's validation on its policy row) lives 60 seconds. The broker alone signs for the model gateway, so a check that ran out while a step waited in the dispatch queue
// is redone BY THE BROKER: the dispatcher invokes the broker function with one small event naming the company, the broker publishes the check again (the same `publishAgentModelChoice` it runs before each handoff,
// over its own pinned list and its own signing), and the dispatcher reads the row again. The dispatcher holds no signing right and no list reader.
import { OrgIdSchema, type OrgId } from "@agentx/contracts";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";

/** The `source` of the event the dispatcher sends the broker: `{ source: "agentx.model-check-refresh", companyId }`. */
export const MODEL_CHECK_REFRESH_SOURCE = "agentx.model-check-refresh";
/** The broker function the dispatcher invokes (a plain variable of the dispatcher, set by the infrastructure beside the invoke permission). */
export const MODEL_CHECK_REFRESH_FUNCTION_VARIABLE = "BROKER_FUNCTION_NAME";
export const MODEL_CHECK_REFRESH_FAILED = "the broker could not redo the company's model check";
const INVOKE_TIMEOUT_MS = 15_000;
const Event = z.object({ source: z.literal(MODEL_CHECK_REFRESH_SOURCE), companyId: OrgIdSchema }).strict();
const Envelope = z.object({ statusCode: z.literal(200), body: z.string() }).passthrough();
const Answer = z.object({ refreshed: z.literal(true), requestId: z.literal("core-engine").optional() }).strict();

/** The company a refresh event names, or undefined when the event is anything else (including a malformed one). */
export function modelCheckRefreshCompanyOf(event: unknown): OrgId | undefined {
  const parsed = Event.safeParse(event);
  return parsed.success ? parsed.data.companyId : undefined;
}

/** The broker's side: the company's runtime is built (which registers its model choice), then its check is published again. Throws when there is no choice for the company or the publish fails. */
export async function refreshModelCheckOf(input: { companyId: OrgId; ready: (companyId: OrgId) => Promise<unknown>; choiceFor: (companyId: string) => { republish(): Promise<void> } | undefined }): Promise<{ refreshed: true }> {
  await input.ready(input.companyId);
  const choice = input.choiceFor(input.companyId);
  if (choice === undefined) throw new Error(MODEL_CHECK_REFRESH_FAILED);
  await choice.republish();
  return { refreshed: true };
}

/**
 * The dispatcher's side: asks the broker, once and in time, to redo one company's check. Resolves only when the broker answered that it published; throws (fixed words) otherwise.
 * Undefined where the install gave the dispatcher no broker function name (the check is then not redone and the step is decided on the row as before).
 */
export function modelCheckRefreshFromEnvironment(env: NodeJS.ProcessEnv, clientConfiguration: { region?: string }, client?: Pick<LambdaClient, "send">): ((companyId: OrgId) => Promise<void>) | undefined {
  const functionName = env[MODEL_CHECK_REFRESH_FUNCTION_VARIABLE];
  if (functionName === undefined || functionName === "") return undefined;
  let lambda: Pick<LambdaClient, "send"> | undefined = client;
  return async (companyId) => {
    try {
      lambda ??= new LambdaClient(clientConfiguration);
      const response = await lambda.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify({ source: MODEL_CHECK_REFRESH_SOURCE, companyId })) }), { abortSignal: AbortSignal.timeout(INVOKE_TIMEOUT_MS) });
      if (response.StatusCode !== 200 || response.FunctionError !== undefined || response.Payload === undefined || response.Payload.byteLength > 16_000) throw new Error();
      const envelope = Envelope.parse(JSON.parse(Buffer.from(response.Payload).toString("utf8")));
      Answer.parse(JSON.parse(envelope.body));
    } catch { throw new Error(MODEL_CHECK_REFRESH_FAILED); }
  };
}
