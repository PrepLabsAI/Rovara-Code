// #1690: the broker tells WORKERS the install gateway's worker entrance (its internal load balancer and the authority that issued its certificate, from the two SSM parameters
// the gateway stack writes), and keeps the HTTP API (`CoreModelGatewayHost`) for its own calls. An entrance that is missing, unreadable, malformed or for another gateway
// leaves workers on the HTTP API, as before.
import { describe, expect, it, vi } from "vitest";
import { BROKER_SETTINGS, CORE_AGENT_MODEL_VARIABLE, CORE_MODEL_GATEWAY_URL_VARIABLE, LEGACY_INSTALL_LAYOUT, MODEL_ACCESS_ADDRESS_CA_HEADER, modelGatewayCaCertParameterName, modelGatewayWorkerEntryParameterName } from "../../packages/contracts/src/index.js";
import { mintGatewayTlsCertificate } from "../support/gateway-tls-cert.js";

vi.mock("../../packages/broker/src/core/model-gateway/token.js", async (importOriginal) => ({ ...await importOriginal<object>(), mintTaskToken: vi.fn() }));
vi.mock("../../packages/broker/src/core/model-gateway/records.js", async (importOriginal) => ({ ...await importOriginal<object>(), readTaskTokenRecords: vi.fn(async () => ({})) }));
vi.mock("../../packages/broker/src/core/model-gateway/cx-a/request-scope.js", () => ({ taskTokenScope: vi.fn(() => ({ operationId: "op-1", workspaceId: "ws-1", fence: 1 })) }));

const { handleModelAccess } = await import("../../packages/broker/src/core/model-gateway/route.js");
const { mintTaskToken } = await import("../../packages/broker/src/core/model-gateway/token.js");
const { coreModelGatewayWiring } = await import("../../packages/broker/src/core-host/gateway-model-access.js");
const { WORKER_ENTRY_RETRY_MS, WORKER_ENTRY_TTL_MS, gatewayWorkerEntrySource, parseGatewayWorkerEntry } = await import("../../packages/broker/src/core-host/gateway-worker-entry.js");

const ENV = "demo";
const HTTP_API = "https://gateway-http-api.example";
const HTTP_API_HOST = new URL(HTTP_API).host;
const INTERNAL = "https://internal-gateway.example";
const ENTRY_NAME = modelGatewayWorkerEntryParameterName(ENV);
const CA_NAME = modelGatewayCaCertParameterName(ENV);
const certificate = await mintGatewayTlsCertificate(new URL(INTERNAL).host);
const NOW = Date.now();
const entryText = (over: Record<string, unknown> = {}) => JSON.stringify({ gatewayHost: HTTP_API_HOST, url: INTERNAL, ...over });

/** A reader over fixed values, counting reads. */
function reader(values: Record<string, string>, fail = false) {
  const reads: string[][] = [];
  return { reads, read: async (names: readonly string[]) => { reads.push([...names]); if (fail) throw new Error("ssm down"); return new Map(names.filter((name) => values[name] !== undefined).map((name) => [name, values[name]!])); } };
}

describe("the worker entrance from its two stored values", () => {
  it("is the internal origin and the authority when the entrance names this broker's gateway and the authority is one CA certificate valid now", () => {
    expect(parseGatewayWorkerEntry(entryText(), certificate.ca, HTTP_API, NOW)).toEqual({ baseUrl: INTERNAL, caCertificate: certificate.ca });
    expect(parseGatewayWorkerEntry(entryText({ url: `${INTERNAL}/` }), certificate.ca, HTTP_API, NOW)?.baseUrl).toBe(INTERNAL);
  });

  it("is nothing for another gateway's entrance, an address that is not exactly an https origin, the broker's own address, or anything but one valid CA certificate", () => {
    const cases: Array<[string, string | undefined, string | undefined]> = [
      ["another gateway", entryText({ gatewayHost: "another-gateway.example" }), certificate.ca],
      ["http", entryText({ url: INTERNAL.replace("https:", "http:") }), certificate.ca],
      ["a path", entryText({ url: `${INTERNAL}/v1` }), certificate.ca],
      ["credentials", entryText({ url: INTERNAL.replace("https://", "https://user:pass@") }), certificate.ca],
      ["the broker's own address", entryText({ url: HTTP_API }), certificate.ca],
      ["not JSON", "https://internal", certificate.ca],
      ["no entrance", undefined, certificate.ca],
      ["no authority", entryText(), undefined],
      ["the server certificate, not the authority", entryText(), certificate.cert],
      ["two certificates", entryText(), `${certificate.ca}${certificate.ca}`],
      ["not a certificate", entryText(), "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"],
    ];
    for (const [name, entry, ca] of cases) expect(parseGatewayWorkerEntry(entry, ca, HTTP_API, NOW), name).toBeUndefined();
    // An authority past its end (the install's lasts ten years) is no authority either.
    expect(parseGatewayWorkerEntry(entryText(), certificate.ca, HTTP_API, NOW + 11 * 365 * 24 * 3_600_000)).toBeUndefined();
  });
});

describe("the broker's source of the entrance", () => {
  it("reads both parameters in one read, keeps the answer for its time, and reads again after it", async () => {
    let now = NOW;
    const ssm = reader({ [ENTRY_NAME]: entryText(), [CA_NAME]: certificate.ca });
    const source = gatewayWorkerEntrySource({ environment: ENV, gatewayUrl: HTTP_API, read: ssm.read, now: () => now })!;
    expect(await source()).toEqual({ baseUrl: INTERNAL, caCertificate: certificate.ca });
    expect(await source()).toEqual({ baseUrl: INTERNAL, caCertificate: certificate.ca });
    expect(ssm.reads).toEqual([[ENTRY_NAME, CA_NAME]]);
    now += WORKER_ENTRY_TTL_MS;
    await source();
    expect(ssm.reads).toHaveLength(2);
    // The same reader, environment and gateway share one source (each company's runtime asks for it).
    expect(gatewayWorkerEntrySource({ environment: ENV, gatewayUrl: HTTP_API, read: ssm.read, now: () => now })).toBe(source);
  });

  it("is nothing without the parameters, keeps the last entrance through a failed read and tries again soon, and is no source at all for an install with no environment name", async () => {
    expect(await gatewayWorkerEntrySource({ environment: ENV, gatewayUrl: HTTP_API, read: reader({}).read })!()).toBeUndefined();
    let now = NOW;
    let fail = false;
    const values = { [ENTRY_NAME]: entryText(), [CA_NAME]: certificate.ca };
    const read = async (names: readonly string[]) => { if (fail) throw new Error("ssm down"); return reader(values).read(names); };
    const source = gatewayWorkerEntrySource({ environment: ENV, gatewayUrl: HTTP_API, read, now: () => now })!;
    expect(await source()).toBeDefined();
    fail = true;
    now += WORKER_ENTRY_TTL_MS;
    expect(await source()).toEqual({ baseUrl: INTERNAL, caCertificate: certificate.ca });
    fail = false;
    now += WORKER_ENTRY_RETRY_MS;
    expect(await source()).toBeDefined();
    expect(await gatewayWorkerEntrySource({ environment: ENV, gatewayUrl: HTTP_API, read: reader({}, true).read })!()).toBeUndefined();
    expect(gatewayWorkerEntrySource({ environment: undefined, gatewayUrl: HTTP_API, read: reader({}).read })).toBeUndefined();
    expect(gatewayWorkerEntrySource({ environment: "../x", gatewayUrl: HTTP_API, read: reader({}).read })).toBeUndefined();
  });
});

describe("the broker's addresses", () => {
  const env = { [CORE_MODEL_GATEWAY_URL_VARIABLE]: HTTP_API, [CORE_AGENT_MODEL_VARIABLE]: "claude-sonnet-4-6", AGENTX_ENV: ENV };
  const tokens = () => ({ signer: { sign: async () => Buffer.alloc(0), publicJwk: async () => ({}) as never }, issuer: "https://install.example/v1/auth" });
  const answer = async (gateway: Parameters<typeof handleModelAccess>[2], headers: Record<string, string> = { [MODEL_ACCESS_ADDRESS_CA_HEADER]: "1" }) => {
    vi.mocked(mintTaskToken).mockResolvedValue({ token: "task-token", expiresAt: Date.now() + 900_000, companyId: "org_aaaaaaaaaaaaaaaaaaaa", models: ["claude-sonnet-4-6"] });
    const response = await handleModelAccess({ now: () => new Date(), log: () => undefined } as never, {} as never, gateway, { method: "GET", path: "/v1/internal/model-access", headers });
    expect(response.statusCode).toBe(200);
    return JSON.parse(response.body) as Record<string, unknown>;
  };

  it("answers a worker with the internal entrance and its authority, while the broker's own gateway address stays the HTTP API", async () => {
    const ssm = reader({ [ENTRY_NAME]: entryText(), [CA_NAME]: certificate.ca });
    const gateway = coreModelGatewayWiring(env, tokens, ssm.read)!.callbackGateway({ describe: async () => ({}) as never });
    expect(gateway.gatewayUrl).toBe(HTTP_API);
    const body = await answer(gateway);
    expect(body).toMatchObject({ baseUrl: INTERNAL, caCertificate: certificate.ca, apiKey: "task-token" });
  });

  it("answers a worker that does not say it trusts an address's own authority (an older image during an upgrade) with the HTTP API, as before", async () => {
    const ssm = reader({ [ENTRY_NAME]: entryText(), [CA_NAME]: certificate.ca });
    const gateway = coreModelGatewayWiring(env, tokens, ssm.read)!.callbackGateway({ describe: async () => ({}) as never });
    for (const headers of [{}, { [MODEL_ACCESS_ADDRESS_CA_HEADER]: "yes" }]) {
      const body = await answer(gateway, headers);
      expect(body.baseUrl).toBe(HTTP_API);
      expect(body).not.toHaveProperty("caCertificate");
    }
    expect(ssm.reads).toEqual([]);
  });

  it("reads nothing on the legacy install (its broker says AGENTX_ENV production and layout legacy, and has no install gateway or grant)", async () => {
    const legacy = { ...env, AGENTX_ENV: "production", [BROKER_SETTINGS.installLayout.variable]: LEGACY_INSTALL_LAYOUT };
    const ssm = reader({ [modelGatewayWorkerEntryParameterName("production")]: entryText(), [modelGatewayCaCertParameterName("production")]: certificate.ca });
    const gateway = coreModelGatewayWiring(legacy, tokens, ssm.read)!.callbackGateway({ describe: async () => ({}) as never });
    expect(gateway.workerEntry).toBeUndefined();
    expect((await answer(gateway)).baseUrl).toBe(HTTP_API);
    expect(ssm.reads).toEqual([]);
  });

  it("answers the HTTP API, with no authority, when there is no entrance, the read fails, or no reader is given", async () => {
    for (const read of [reader({}).read, reader({}, true).read]) {
      const body = await answer(coreModelGatewayWiring(env, tokens, read)!.callbackGateway({ describe: async () => ({}) as never }));
      expect(body.baseUrl).toBe(HTTP_API);
      expect(body).not.toHaveProperty("caCertificate");
    }
    const without = await answer(coreModelGatewayWiring(env, tokens)!.callbackGateway({ describe: async () => ({}) as never }));
    expect(without.baseUrl).toBe(HTTP_API);
    const throwing = await answer({ signer: {} as never, issuer: "i", describer: {} as never, gatewayUrl: HTTP_API, workerEntry: async () => { throw new Error("down"); } });
    expect(throwing.baseUrl).toBe(HTTP_API);
  });
});
