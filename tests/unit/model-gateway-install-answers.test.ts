// #1685: an install's model gateway (no Cloud Companies table, no product key store) serves the answers route (Slack "Just answer", hosted Ask)
// and the learning route on the install's own model source, the one its agents use, for a company with no key of its own. Each route keeps its
// own meter, combined with the agent meter's company row, so its spend counts against the install's company cap.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ANSWERS_CLIENT_PATH, ANSWERS_PATH, ANSWERS_STEP } from "../../packages/model-gateway/src/answers-route.js";
import { GATEWAY_ENV, GATEWAY_STANDALONE_ENV } from "../../packages/model-gateway/src/deploy.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { LEARNING_PATH, LEARNING_STEP } from "../../packages/model-gateway/src/learning-route.js";
import { LITELLM_URL } from "../../packages/model-gateway/src/price-sources.js";
import { GatewayConfigError, readGatewayConfig, startServe, type RunningGateway, type ServeConfig } from "../../packages/model-gateway/src/process.js";
import type { ProviderRequest } from "../../packages/model-gateway/src/provider.js";
import { RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import { createStandaloneKeySource } from "../../packages/model-gateway/src/secrets.js";
import { claims, jwk, keys, kid, mint, now } from "./model-gateway-fixture.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const TABLES = { meter: "gw-meter", ledger: "gw-ledger", markers: "gw-markers", prices: "gw-prices" };
const ANSWERS = { meter: "gwa-meter", ledger: "gwa-ledger", markers: "gwa-markers" };
const LEARNING = { meter: "gwl-meter", ledger: "gwl-ledger", markers: "gwl-markers" };
const ANTHROPIC_SECRET = "arn:aws:secretsmanager:us-west-2:123456789012:secret:agentx/test/anthropic-AbCdEf";
const MODEL = "claude-sonnet-4-6";

/** What the one gateway stack (infra/lib/model-gateway.ts) gives an install's serving task: the install's own source, the answers and learning tables. */
const INSTALL_ENV: Record<string, string | undefined> = {
  [GATEWAY_ENV.mode]: "serve", AWS_REGION: "us-west-2", [GATEWAY_ENV.port]: "8080",
  [GATEWAY_ENV.installIssuer]: claims.iss, [GATEWAY_ENV.installJwksUrl]: `${claims.iss}/.well-known/jwks.json`, [GATEWAY_ENV.installTaskKids]: kid,
  [GATEWAY_ENV.meterTable]: TABLES.meter, [GATEWAY_ENV.ledgerTable]: TABLES.ledger, [GATEWAY_ENV.markersTable]: TABLES.markers, [GATEWAY_ENV.pricesTable]: TABLES.prices,
  [GATEWAY_STANDALONE_ENV.defaultCompanyCapMicros]: "100000000",
  [GATEWAY_ENV.rovaraAiModels]: "on",
  [GATEWAY_STANDALONE_ENV.standaloneProvider]: "bedrock",
  [GATEWAY_STANDALONE_ENV.seedPricesOnStart]: "on",
  [GATEWAY_ENV.answersMeterTable]: ANSWERS.meter, [GATEWAY_ENV.answersLedgerTable]: ANSWERS.ledger, [GATEWAY_ENV.answersMarkersTable]: ANSWERS.markers,
  [GATEWAY_ENV.learningMeterTable]: LEARNING.meter, [GATEWAY_ENV.learningLedgerTable]: LEARNING.ledger, [GATEWAY_ENV.learningMarkersTable]: LEARNING.markers,
};

class FakeResponse extends EventEmitter {
  statusCode = 0; headers: Record<string, string> = {}; chunks: Buffer[] = []; headersSent = false; destroyed = false;
  writeHead(status: number, headers: Record<string, string>) { this.statusCode = status; this.headers = headers; this.headersSent = true; return this; }
  write(bytes: Uint8Array) { this.chunks.push(Buffer.from(bytes)); return true; }
  end(bytes?: Uint8Array | string) { if (bytes !== undefined) this.chunks.push(Buffer.from(bytes)); this.emit("finish"); this.emit("close"); return this; }
  destroy() { this.destroyed = true; this.emit("close"); return this; }
  text() { return Buffer.concat(this.chunks).toString(); }
}
function request(server: RunningGateway["server"], method: string, url: string, headers: Record<string, string> = {}, body?: unknown): Promise<FakeResponse> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers });
  const res = new FakeResponse();
  const done = new Promise<FakeResponse>((resolve) => res.once("close", () => resolve(res)));
  server.emit("request", req, res);
  return done;
}
function serviceToken(aud: string): string {
  const input = [
    JSON.stringify({ alg: "RS256", typ: "rovara-service+jwt", kid }),
    JSON.stringify({ iss: claims.iss, aud, cid: claims.cid, jti: "00000000-0000-4000-8000-000000000001", iat: now / 1000, nbf: now / 1000 - 30, exp: now / 1000 + 60 }),
  ].map((v) => Buffer.from(v).toString("base64url")).join(".");
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`;
}
const prices = Buffer.from(JSON.stringify({
  [MODEL]: { litellm_provider: "anthropic", mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6, max_output_tokens: 64_000 },
  [`us.anthropic.${MODEL}`]: { litellm_provider: "bedrock", mode: "chat", input_cost_per_token: 3e-6, output_cost_per_token: 15e-6, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6, max_output_tokens: 64_000 },
  ...Object.fromEntries(Array.from({ length: 520 }, (_, i) => [`model-${String(i)}`, { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }])),
}));
const jwksAndPrices: typeof fetch = async (input) => {
  const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
  if (url === `${claims.iss}/.well-known/jwks.json`) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  if (url === LITELLM_URL) { const response = new Response(prices, { status: 200 }); Object.defineProperty(response, "url", { value: url }); return response; }
  throw new Error(`unexpected fetch: ${url}`);
};
/** The provider's answer: a whole message, as a non-streaming request (the broker's answers adapter) gets. */
const ANSWER = { id: "msg_1", type: "message", role: "assistant", model: MODEL, content: [{ type: "text", text: "It builds a command line tool." }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
async function* reply() { yield Buffer.from(JSON.stringify(ANSWER)); }
const settleAll = async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve)); };
const scope = { iss: claims.iss, cid: claims.cid, pid: claims.pid, tid: claims.tid };
const running: RunningGateway[] = [];
afterEach(async () => { for (const gateway of running.splice(0)) await gateway.drain(); });

async function install(env: Record<string, string | undefined>, options: { anthropicKey?: string } = {}) {
  const wire = new WireDynamo([...Object.values(TABLES), ...Object.values(ANSWERS), ...Object.values(LEARNING)], { namespaceTables: true });
  const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
  const bedrock: ProviderRequest[] = [];
  const anthropic: ProviderRequest[] = [];
  const config: ServeConfig = { ...(readGatewayConfig(env) as ServeConfig), port: 0 };
  // The install's own Anthropic key, as the deployed process reads it (Secrets Manager by ARN), on a fake transport.
  const installKeys = options.anthropicKey === undefined ? {} : {
    agentKeys: createStandaloneKeySource({
      region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), secretArns: { anthropic: ANTHROPIC_SECRET }, now: () => now,
      transport: async () => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ SecretString: options.anthropicKey, VersionId: "ver-1" })) }),
    }),
  };
  const gateway = await startServe(config, {
    db, fetch: jwksAndPrices, now: () => now, listen: false, log: () => undefined, ...installKeys,
    bedrockTransport: async (sent) => { bedrock.push(sent); return { status: 200, body: reply() }; },
    transport: async (sent) => { anthropic.push(sent); return { status: 200, body: reply() }; },
  });
  running.push(gateway);
  const quote = await request(gateway.server, "GET", `/v1/service/companies/${claims.cid}/rate-quote?model=${MODEL}&runPrice=1`, { authorization: `Bearer ${serviceToken(RATE_QUOTE_AUDIENCE)}` });
  const runPrice = (JSON.parse(quote.text()) as { runPrice?: unknown }).runPrice;
  const meter = (tables: typeof ANSWERS) => new DynamoMeter({ db, tables, now: () => now });
  return { gateway, bedrock, anthropic, runPrice, agent: meter(TABLES), answers: meter(ANSWERS), learning: meter(LEARNING) };
}
/** The answers token the broker mints for a Slack "Just answer" (gateway-answers.ts mintAnswersCallToken): the answers step, the company, no person, the one model, a signed run price. */
const answersToken = (runPrice: unknown) => mint({ stp: ANSWERS_STEP, mdl: [MODEL], tid: `answer:a${"0".repeat(31)}`, per: undefined, pay: { kind: "project", project: claims.pid }, runPrice });
const call = (server: RunningGateway["server"], path: string, token: string) =>
  request(server, "POST", path, { "content-type": "application/json", "x-api-key": token, "anthropic-version": "2023-06-01" }, { model: MODEL, max_tokens: 100, system: "Answer briefly.", messages: [{ role: "user", content: "What does this repository build?" }] });

describe("an install's gateway config: answers and learning with no product key store (#1685)", () => {
  it("reads the answers and learning tables on a standalone install, and still refuses them on Cloud's layout with no key store", () => {
    const config = readGatewayConfig(INSTALL_ENV) as ServeConfig;
    expect(config.product).toBeUndefined();
    expect(config.answers).toEqual(ANSWERS);
    expect(config.learning).toEqual(LEARNING);
    let caught: unknown;
    try { readGatewayConfig({ ...INSTALL_ENV, [GATEWAY_ENV.companyTable]: "cloud-companies", [GATEWAY_ENV.anthropicKeySecret]: ANTHROPIC_SECRET, [GATEWAY_STANDALONE_ENV.standaloneProvider]: undefined, [GATEWAY_ENV.rovaraAiModels]: undefined, [GATEWAY_STANDALONE_ENV.defaultCompanyCapMicros]: undefined }); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(GatewayConfigError);
    expect((caught as GatewayConfigError).variable).toBe(GATEWAY_ENV.productKeysTable);
  });
});

describe("an install's gateway serves answers and learning on its own source (#1685)", () => {
  it("serves a Slack \"Just answer\" call (POST /v1/answers/messages, an answers token) on the install's Bedrock for a company with no key, counted in the company cap", async () => {
    const s = await install(INSTALL_ENV);
    expect(s.runPrice).toBeDefined();
    const res = await call(s.gateway.server, ANSWERS_PATH, answersToken(s.runPrice));
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.text()) as typeof ANSWER).content[0]!.text).toBe("It builds a command line tool.");
    expect(s.bedrock).toHaveLength(1);
    expect(s.anthropic).toEqual([]);
    await settleAll();
    const spent = (await s.answers.read(scope)).find((row) => row.item === "company")!.spentMicros;
    expect(spent).toBeGreaterThan(0);
    // One company cap over every route: the answers spend is also on the agent meter's company row.
    expect((await s.agent.read(scope)).find((row) => row.item === "company")!.spentMicros).toBe(spent);
  });

  it("serves the Slack chat's client path (/v1/answers/v1/messages) the same way", async () => {
    const s = await install(INSTALL_ENV);
    expect((await call(s.gateway.server, ANSWERS_CLIENT_PATH, answersToken(s.runPrice))).statusCode).toBe(200);
    expect(s.bedrock).toHaveLength(1);
  });

  it("serves a lessons learning call (POST /v1/learning/messages, a learning token) on the install's Bedrock, on the learning meter", async () => {
    const s = await install(INSTALL_ENV);
    const token = mint({ stp: LEARNING_STEP, mdl: [MODEL], per: undefined, pay: { kind: "project", project: claims.pid }, runPrice: s.runPrice });
    const res = await call(s.gateway.server, LEARNING_PATH, token);
    expect(res.statusCode).toBe(200);
    expect(s.bedrock).toHaveLength(1);
    await settleAll();
    expect((await s.learning.read(scope)).find((row) => row.item === "company")!.spentMicros).toBeGreaterThan(0);
  });

  it("an install whose source is its own Anthropic key answers with that key", async () => {
    const env = { ...INSTALL_ENV, [GATEWAY_STANDALONE_ENV.standaloneProvider]: "anthropic", [GATEWAY_ENV.anthropicKeySecret]: ANTHROPIC_SECRET, [GATEWAY_ENV.rovaraAiModels]: undefined };
    const s = await install(env, { anthropicKey: "install-anthropic-key-0001" });
    const res = await call(s.gateway.server, ANSWERS_PATH, answersToken(s.runPrice));
    expect(res.statusCode).toBe(200);
    expect(s.anthropic.map((sent) => sent.key)).toEqual(["install-anthropic-key-0001"]);
    expect(s.bedrock).toEqual([]);
  });

  it("still refuses an agent token on the answers path (the fixed 401) and sends nothing", async () => {
    const s = await install(INSTALL_ENV);
    expect((await call(s.gateway.server, ANSWERS_PATH, mint({ mdl: [MODEL], runPrice: s.runPrice }))).statusCode).toBe(401);
    expect(s.bedrock).toEqual([]);
  });
});
