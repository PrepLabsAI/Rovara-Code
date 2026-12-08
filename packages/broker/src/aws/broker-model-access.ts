import "./broker-environment-init.js";
import type { OrgId } from "@agentx/contracts";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { DynamoDocumentStore } from "@rovara/aws-adapters";
import { companyTaskCapDepsFromEnvironment, companyTaskCapHandler, createModelAccessHandler, endpointHostsDepsFromEnvironment, endpointHostsHandler, modelCheckRefreshHandler, nextCallBoundDepsFromEnvironment, nextCallBoundHandler, republisherFromEnvironment, type ModelAccessAnswer } from "./model-access-helper.js";
import { COMPANY_TASK_CAP_SOURCE, ENDPOINT_HOSTS_SOURCE, MODEL_CHECK_REFRESH_SOURCE, NEXT_CALL_BOUND_SOURCE } from "./model-check-refresh.js";

// BrokerModelAccess: the helper function the dispatcher invokes for what only the broker's role may do (sign for the model gateway). It runs as the broker's role and answers the allowlisted events of
// model-check-refresh.ts and nothing else (see model-access-helper.ts). It never reaches the broker's router, HTTP adapter or any Slack, GitHub or admin path.
const env = process.env;
/** The helper's one log sink: one JSON line on stderr, fixed fields only (a source-pin refusal names the company and a fixed reason, never an error's text). */
const log = (entry: Record<string, unknown>): void => { process.stderr.write(`${JSON.stringify({ component: "broker-model-access", ...entry })}\n`); };
const awsClientConfiguration = env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION };
let built: ((event: unknown) => Promise<ModelAccessAnswer>) | undefined;
let republish: ((companyId: OrgId) => Promise<void>) | undefined;

// The clients and the store are built when an event has passed the allowlist, never for an event that is refused.
const store = (): DynamoDocumentStore => (state ??= new DynamoDocumentStore({ client: new DynamoDBClient(awsClientConfiguration), tableName: env.STATE_TABLE_NAME ?? "" }));
let state: DynamoDocumentStore | undefined;
const kms = (): KMSClient => (keys ??= new KMSClient(awsClientConfiguration));
let keys: KMSClient | undefined;
const refresh = (companyId: OrgId): Promise<void> => (republish ??= republisherFromEnvironment({ env, store: store(), kms: kms(), now: Date.now, log }))(companyId);
let nextCall: ReturnType<typeof nextCallBoundHandler> | undefined;
const nextCallBound = (event: unknown): Promise<Record<string, unknown>> => (nextCall ??= nextCallBoundHandler(nextCallBoundDepsFromEnvironment({ env, store, kms, now: Date.now, log })))(event);

let endpointHosts: ReturnType<typeof endpointHostsHandler> | undefined;
const endpointHostsAnswer = (event: unknown): Promise<Record<string, unknown>> => (endpointHosts ??= endpointHostsHandler(endpointHostsDepsFromEnvironment({ env, store, kms, log })))(event);
let companyTaskCap: ReturnType<typeof companyTaskCapHandler> | undefined;
const companyTaskCapAnswer = (event: unknown): Promise<Record<string, unknown>> => (companyTaskCap ??= companyTaskCapHandler(companyTaskCapDepsFromEnvironment({ env, store, kms, log })))(event);

export const handler = (event: unknown): Promise<ModelAccessAnswer> => (built ??= createModelAccessHandler({ [MODEL_CHECK_REFRESH_SOURCE]: modelCheckRefreshHandler(refresh), [NEXT_CALL_BOUND_SOURCE]: nextCallBound, [ENDPOINT_HOSTS_SOURCE]: endpointHostsAnswer, [COMPANY_TASK_CAP_SOURCE]: companyTaskCapAnswer }))(event);
