// Settings service -> gateway service calls (PRODUCT-VERTEX-CLOUD-CONNECT): the wire both ends read (the signing client is service-call-client.ts, the
// serving handlers are the gateway's service-call.ts). Only the gateway's serving role may assume the Vertex federation
// role, so the settings route cannot run the Vertex connection test itself. It asks the gateway: "test this Vertex federation
// setup for this company". The gateway mints a token for the company and checks that the customer's pool REFUSES a canary
// company (VertexTokens.probe), and answers only the probe's fixed result. the settings service then seals the record in its own store
// transaction, as for every other key (ProductKeyStore.connect / rotate with vertexCheck): the gateway stays read-only on keys.
//
// Authentication: an HMAC from the product key store's KMS HMAC key (ProductKeysMacKey). the settings role may only
// GenerateMac; the gateway's serving role may only VerifyMac; the key never leaves KMS. The MAC covers a fixed purpose (apart
// from the key fingerprints the same key makes: product-seal.ts uses PRODUCT_KEY_PURPOSE), the path, the time and the body's
// SHA-256, so a call can't be moved to another path, company or credential. A call is taken for SERVICE_CALL_SKEW_MS either side
// of the gateway's clock. A replay inside that window only re-runs the same test (no state changes on the gateway).
//
// Every failure is one fixed word: nothing from the request or from KMS/Google is echoed or logged.
import { createHash } from "node:crypto";
import type { VertexCredential } from "./product-vertex-credential.js";

export const SERVICE_CALL_PURPOSE = "rovara-gateway-service-call/v1";
export const VERTEX_CHECK_PATH = "/v1/service/vertex-check";
export const BEDROCK_SETUP_PATH = "/v1/service/bedrock-setup";
export const BEDROCK_CHECK_PATH = "/v1/service/bedrock-check";
export const SERVICE_CALL_AT_HEADER = "x-rovara-call-at";
export const SERVICE_CALL_MAC_HEADER = "x-rovara-call-mac";
export const SERVICE_CALL_SKEW_MS = 60_000;
export const SERVICE_CALL_BODY_MAX = 4_096;
/** The caller's wait for the gateway's answer (the probe makes up to four Google/AWS calls of 5 s each). */
export const SERVICE_CALL_TIMEOUT_MS = 25_000;

export interface MacSigner { generateMac(input: { KeyId: string; Message: Uint8Array }): Promise<{ Mac?: Uint8Array }> }
export interface MacVerifier { verifyMac(input: { KeyId: string; Message: Uint8Array; Mac: Uint8Array }): Promise<boolean> }

/** What the MAC covers: sha256 of [purpose, path, time, sha256(body)]. 32 bytes, under KMS's 4,096-byte message limit. */
export function serviceCallMessage(path: string, at: number, body: Buffer): Uint8Array {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return createHash("sha256").update(JSON.stringify([SERVICE_CALL_PURPOSE, path, at, bodyHash])).digest();
}

/** The body of a Vertex check: the install, the company, and the federation setup the customer typed. */
export interface VertexCheckBody { iss: string; cid: string; credential: Extract<VertexCredential, { scheme: "federation" }> }

/** What the gateway answers to a Bedrock setup call: the company's external id and Rovara's broker role. */
export interface BedrockSetup { externalId: string; brokerRoleArn: string }
