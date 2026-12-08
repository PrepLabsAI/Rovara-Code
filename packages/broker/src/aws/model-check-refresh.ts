// A company's saved model check (the broker's validation on its policy row) lives 60 seconds. The task key's policy lets only the broker's role sign for the model gateway, so a check that ran out while a step waited in
// the dispatch queue is redone by a small HELPER function that runs as that same role (BrokerModelAccess, infra/lib/core-engine.ts; its entry is broker-model-access.ts). The dispatcher holds no signing right and invokes only that
// helper, never the broker: the helper accepts a short allowlist of events (MODEL_ACCESS_SOURCES) and nothing else, so the grant to invoke it is no grant to reach the broker's HTTP or Slack or GitHub paths.
import { OrgIdSchema, type OrgId } from "@agentx/contracts";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";

/** The `source` of the event the dispatcher sends the helper: `{ source: "agentx.model-check-refresh", companyId }`. */
export const MODEL_CHECK_REFRESH_SOURCE = "agentx.model-check-refresh";
/** The next-call reader's source (a stacked change wires its handler; until then the helper refuses it as not wired). */
export const NEXT_CALL_BOUND_SOURCE = "agentx.next-call-bound";
/** The project's own AI-address host names (the egress refusal of those hosts): the helper reads them from the gateway with the task key; the dispatcher cannot sign. */
export const ENDPOINT_HOSTS_SOURCE = "agentx.endpoint-hosts";
/** The company's per-task budget (the gateway's company settings), read with the task key for the dispatcher's cap. */
export const COMPANY_TASK_CAP_SOURCE = "agentx.company-task-cap";
/** THE allowlist of events the helper function answers. Any other event, or one carrying keys its source does not name (a `requestContext`, an authorizer, a Slack action), is refused before anything is read. */
export const MODEL_ACCESS_SOURCES = [MODEL_CHECK_REFRESH_SOURCE, NEXT_CALL_BOUND_SOURCE, ENDPOINT_HOSTS_SOURCE, COMPANY_TASK_CAP_SOURCE] as const;
export type ModelAccessSource = (typeof MODEL_ACCESS_SOURCES)[number];
/** The helper function the dispatcher invokes (a plain variable of the dispatcher, set by the infrastructure beside the invoke permission on that function only). */
export const MODEL_CHECK_REFRESH_FUNCTION_VARIABLE = "BROKER_MODEL_ACCESS_FUNCTION_NAME";
export const MODEL_CHECK_REFRESH_FAILED = "the company's model check could not be redone";
const INVOKE_TIMEOUT_MS = 15_000;
const Event = z.object({ source: z.literal(MODEL_CHECK_REFRESH_SOURCE), companyId: OrgIdSchema }).strict();
const Envelope = z.object({ statusCode: z.literal(200), body: z.string() }).passthrough();
const Answer = z.object({ refreshed: z.literal(true) }).strict();

/** The company a refresh event names, or undefined when the event is anything else (including a malformed one). */
export function modelCheckRefreshCompanyOf(event: unknown): OrgId | undefined {
  const parsed = Event.safeParse(event);
  return parsed.success ? parsed.data.companyId : undefined;
}

/**
 * The dispatcher's side: asks the helper, once and in time, to redo one company's check. Resolves only when the helper answered that it published; throws (fixed words) otherwise.
 * Undefined where the install gave the dispatcher no helper function (the check is then not redone and the step is decided on the row as before).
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
