// The settings service's side of the signed service calls to the gateway: the Vertex connection test, the Bedrock setup (the company's external
// id and the broker role) and the Bedrock connection test. Each call is signed with a KMS HMAC (service-call-wire.ts), sent once, and answered
// by the gateway's handlers (service-call.ts there). Anything but a well-formed answer is "unavailable" (nothing is saved).
import { BEDROCK_EXTERNAL_ID, BEDROCK_MODEL_CHECKS, bedrockConnectionIds, type BedrockModelCheck } from "./bedrock-byo.js";
import { COMPANY, record } from "./model-gateway-token.js";
import { PROBE_RESULTS } from "./probe-results.js";
import type { BedrockCheck, VertexCheck } from "./product-keys.js";
import {
  BEDROCK_CHECK_PATH, BEDROCK_SETUP_PATH, SERVICE_CALL_AT_HEADER, SERVICE_CALL_MAC_HEADER, SERVICE_CALL_TIMEOUT_MS, serviceCallMessage, VERTEX_CHECK_PATH,
  type BedrockSetup, type MacSigner, type VertexCheckBody,
} from "./service-call-wire.js";

export interface GatewayVertexCheckOptions {
  /** The gateway's address (https://host, no path). */
  address: string;
  /** The Code install's token issuer the key rows are bound to (the gateway refuses another). */
  issuer: string;
  kms: MacSigner;
  macKeyId: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * The settings side: the store's VertexCheck, answered by the gateway. Only a federation setup is sent (a key file never leaves the settings service
 * this way); anything the gateway does not answer with one of the four results is "unavailable" (nothing is saved).
 */
export function gatewayVertexCheck(options: GatewayVertexCheckOptions): VertexCheck {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  return async (cid, credential) => {
    if (credential.scheme !== "federation" || !COMPANY.test(cid)) return "unavailable";
    try {
      const body = Buffer.from(JSON.stringify({ iss: options.issuer, cid, credential: { scheme: "federation", projectId: credential.projectId, location: credential.location, audience: credential.audience, ...(credential.serviceAccount === undefined ? {} : { serviceAccount: credential.serviceAccount }) } } satisfies VertexCheckBody));
      const at = now();
      const signed = await options.kms.generateMac({ KeyId: options.macKeyId, Message: serviceCallMessage(VERTEX_CHECK_PATH, at, body) });
      if (signed.Mac === undefined || signed.Mac.length !== 32) return "unavailable";
      const answer = await send(new URL(VERTEX_CHECK_PATH, options.address), {
        method: "POST", body, redirect: "error", signal: AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS),
        headers: { "content-type": "application/json", [SERVICE_CALL_AT_HEADER]: String(at), [SERVICE_CALL_MAC_HEADER]: Buffer.from(signed.Mac).toString("base64url") },
      });
      if (answer.status !== 200) return "unavailable";
      const text = await answer.text();
      if (text.length > 256) return "unavailable";
      const result = record(JSON.parse(text) as unknown)?.result;
      return PROBE_RESULTS.find((r) => r === result) ?? "unavailable";
    } catch { return "unavailable"; }
  };
}

async function signedPost(options: GatewayVertexCheckOptions, path: string, payload: Record<string, unknown>): Promise<unknown> {
  const send = options.fetch ?? fetch;
  const body = Buffer.from(JSON.stringify(payload));
  const at = (options.now ?? Date.now)();
  const signed = await options.kms.generateMac({ KeyId: options.macKeyId, Message: serviceCallMessage(path, at, body) });
  if (signed.Mac === undefined || signed.Mac.length !== 32) throw new Error("unavailable");
  const answer = await send(new URL(path, options.address), {
    method: "POST", body, redirect: "error", signal: AbortSignal.timeout(SERVICE_CALL_TIMEOUT_MS),
    headers: { "content-type": "application/json", [SERVICE_CALL_AT_HEADER]: String(at), [SERVICE_CALL_MAC_HEADER]: Buffer.from(signed.Mac).toString("base64url") },
  });
  if (answer.status !== 200) throw new Error("unavailable");
  const text = await answer.text();
  if (text.length > 4096) throw new Error("unavailable");
  return JSON.parse(text) as unknown;
}
/** The settings side: the company's external id and Rovara's broker role, from the gateway. Undefined when it can't answer. */
export function gatewayBedrockSetup(options: GatewayVertexCheckOptions): (cid: string) => Promise<BedrockSetup | undefined> {
  return async (cid) => {
    if (!COMPANY.test(cid)) return undefined;
    try {
      const answer = record(await signedPost(options, BEDROCK_SETUP_PATH, { iss: options.issuer, cid }));
      if (answer === undefined || typeof answer.externalId !== "string" || !BEDROCK_EXTERNAL_ID.test(answer.externalId) || typeof answer.brokerRoleArn !== "string" || !/^arn:aws:iam::[0-9]{12}:role\/RovaraBedrockBroker-[a-z0-9-]{1,32}$/u.test(answer.brokerRoleArn)) return undefined;
      return { externalId: answer.externalId, brokerRoleArn: answer.brokerRoleArn };
    } catch { return undefined; }
  };
}
/** The settings side: the store's BedrockCheck, answered by the gateway. Anything but a well-formed answer is "unavailable" (nothing saved). */
export function gatewayBedrockCheck(options: GatewayVertexCheckOptions): BedrockCheck {
  return async (cid, connection) => {
    if (!COMPANY.test(cid)) return { result: "unavailable" };
    try {
      const answer = record(await signedPost(options, BEDROCK_CHECK_PATH, { iss: options.issuer, cid, connection: { scheme: "assume_role", roleArn: connection.roleArn, region: connection.region, models: connection.models, allowGlobal: connection.allowGlobal, ...(connection.productModels === undefined ? {} : { productModels: connection.productModels }) } }));
      const result = PROBE_RESULTS.find((r) => r === answer?.result) ?? "unavailable";
      if (result !== "ok") return { result };
      const models = record(answer?.models);
      const out: Record<string, BedrockModelCheck> = {};
      // The agents' picks and the product models: every id the connection names, so the store reads each one's own answer.
      for (const id of bedrockConnectionIds(connection)) { const state = models?.[id]; out[id] = BEDROCK_MODEL_CHECKS.find((c) => c === state) ?? "unavailable"; }
      return { result, models: out };
    } catch { return { result: "unavailable" }; }
  };
}

