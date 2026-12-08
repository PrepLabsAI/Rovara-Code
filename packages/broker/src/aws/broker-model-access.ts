import "./broker-environment-init.js";
import type { OrgId } from "@agentx/contracts";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { DynamoDocumentStore } from "@rovara/aws-adapters";
import { createModelAccessHandler, modelCheckRefreshHandler, republisherFromEnvironment, type ModelAccessAnswer } from "./model-access-helper.js";
import { MODEL_CHECK_REFRESH_SOURCE } from "./model-check-refresh.js";

// BrokerModelAccess: the helper function the dispatcher invokes for what only the broker's role may do (sign for the model gateway). It runs as the broker's role and answers the allowlisted events of
// model-check-refresh.ts and nothing else (see model-access-helper.ts). It never reaches the broker's router, HTTP adapter or any Slack, GitHub or admin path.
const env = process.env;
const awsClientConfiguration = env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION };
let built: ((event: unknown) => Promise<ModelAccessAnswer>) | undefined;
let republish: ((companyId: OrgId) => Promise<void>) | undefined;

// The clients and the store are built when a refresh event has passed the allowlist, never for an event that is refused.
const refresh = (companyId: OrgId): Promise<void> => (republish ??= republisherFromEnvironment({ env, store: new DynamoDocumentStore({ client: new DynamoDBClient(awsClientConfiguration), tableName: env.STATE_TABLE_NAME ?? "" }), kms: new KMSClient(awsClientConfiguration), now: Date.now }))(companyId);

export const handler = (event: unknown): Promise<ModelAccessAnswer> => (built ??= createModelAccessHandler({ [MODEL_CHECK_REFRESH_SOURCE]: modelCheckRefreshHandler(refresh) }))(event);
