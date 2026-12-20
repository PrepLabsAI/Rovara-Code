// DEC 236: the core engine agents' AI keys live in the model gateway. In company-key mode the agent route (/v1/messages, task
// tokens) sends ONLY the company's own connected key from the sealed company-level store (the one the learning route reads), the
// one combined company cap still applies, and a company with no usable key is refused with "connect an AI key": never Rovara's
// install key, never another company's key.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { GATEWAY_ENV } from "../../packages/model-gateway/src/deploy.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import type { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { GatewayConfigError, readGatewayConfig, startServe, type RunningGateway, type ServeConfig } from "../../packages/model-gateway/src/process.js";
import { NotSentError, type ProviderRequest } from "../../packages/model-gateway/src/provider.js";
import { readFileSync } from "node:fs";
import { AGENT_KEY_MISSING, AGENT_KEY_REFUSED, CHARGED_FAULT_HEADER, PROVIDER_ERROR_HEADER, RELEASED_FAULT_HEADER, providerErrorMark, openAiQuotaSpent, type GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { answer, call, caps, claims, jwk, kid, mint, now, requestBody, scope, setup, sse } from "./model-gateway-fixture.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";

const cidA = claims.cid;
const cidB = `org_${"b".repeat(20)}`;
const keyOf = (cid: string) => `customer-key-${cid}`;

class CompanyKeys implements LearningKeySource {
  readonly connectedTo = new Set<string>([cidA, cidB]);
  reads: string[] = [];
  lose = false;
  fail = false;
  providers: string[] = [];
  async connected(_iss: string, cid: string, provider: string): Promise<boolean> { this.providers.push(provider); if (this.fail) throw new Error("store down"); return this.connectedTo.has(cid); }
  async keyFor(_iss: string, cid: string, provider: string): Promise<string | undefined> { this.providers.push(provider); this.reads.push(cid); if (this.fail) throw new Error("store down"); return this.lose ? undefined : keyOf(cid); }
}

function companyGateway(overrides: Partial<GatewayDependencies> = {}) {
  const companyKeys = new CompanyKeys();
  const installKeyReads: string[] = [];
  const sent: ProviderRequest[] = [];
  const base = setup({
    agentKeys: companyKeys,
    keys: { keyFor: async (c) => { installKeyReads.push(c.cid); return "rovara-install-key"; } },
    transport: async (request) => { sent.push(request); return { status: 200, body: answer() }; },
    ...overrides,
  });
  return { ...base, companyKeys, installKeyReads, sent };
}
const error = (sink: { text(): string }) => (JSON.parse(sink.text()) as { error: { type: string; message: string } }).error;
const committed = async (meter: InMemoryMeter, cid = cidA) => (await meter.read({ ...scope, cid })).reduce((sum, row) => sum + row.committed, 0);

describe("agent route, company-key mode (DEC 236)", () => {
  it("sends the company's own connected key and never reads Rovara's install key", async () => {
    const g = companyGateway();
    const sink = await call(g.deps);
    expect(sink.status).toBe(200);
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]!.key).toBe(keyOf(cidA));
    expect(g.installKeyReads).toEqual([]);
    expect(g.companyKeys.reads).toEqual([cidA]);
    // The agent route speaks Anthropic Messages: only the company's Anthropic source is asked.
    expect(g.companyKeys.providers).toEqual(["anthropic", "anthropic"]);
  });

  it("each company's call goes out on that company's own key only (two companies)", async () => {
    const g = companyGateway();
    expect((await call(g.deps, requestBody, mint({ cid: cidA }))).status).toBe(200);
    expect((await call(g.deps, requestBody, mint({ cid: cidB }))).status).toBe(200);
    expect(g.sent.map((r) => r.key)).toEqual([keyOf(cidA), keyOf(cidB)]);
    // B without a key is refused while A still works: one company's key never serves another.
    g.companyKeys.connectedTo.delete(cidB);
    const refused = await call(g.deps, requestBody, mint({ cid: cidB }));
    expect(refused.status).toBe(403);
    expect(error(refused)).toEqual({ type: AGENT_KEY_MISSING.code, message: AGENT_KEY_MISSING.message });
    expect((await call(g.deps, requestBody, mint({ cid: cidA }))).status).toBe(200);
    expect(g.sent.map((r) => r.key)).toEqual([keyOf(cidA), keyOf(cidB), keyOf(cidA)]);
    expect(g.installKeyReads).toEqual([]);
  });

  it("a company with no key connected is refused with 'connect an AI key' before anything is held or sent", async () => {
    const g = companyGateway();
    g.companyKeys.connectedTo.clear();
    const sink = await call(g.deps);
    expect(sink.status).toBe(403);
    expect(error(sink)).toEqual({ type: "no_ai_key", message: AGENT_KEY_MISSING.message });
    expect(AGENT_KEY_MISSING.message).toMatch(/^Connect an AI key/u);
    expect(g.sent).toEqual([]);
    expect(g.installKeyReads).toEqual([]);
    expect(g.companyKeys.reads).toEqual([]);
    for (const row of await g.meter.read(scope)) expect([row.committed, row.reservedMicros, row.spentMicros]).toEqual([0, 0, 0]);
  });

  it("a key gone between admission and sending is not sent: $0 and the same refusal, never the install key", async () => {
    const g = companyGateway();
    g.companyKeys.lose = true;
    const sink = await call(g.deps);
    expect(sink.status).toBe(403);
    expect(error(sink).type).toBe("no_ai_key");
    expect(g.sent).toEqual([]);
    expect(g.installKeyReads).toEqual([]);
    expect(await committed(g.meter)).toBe(0);
  });

  it("an unreadable key store refuses with the fixed 503 and holds nothing", async () => {
    const g = companyGateway();
    g.companyKeys.fail = true;
    const sink = await call(g.deps);
    expect(sink.status).toBe(503);
    expect(error(sink)).toEqual({ type: "unavailable", message: "model access unavailable" });
    expect(sink.text()).not.toContain("store down");
    expect(g.sent).toEqual([]);
    expect(g.installKeyReads).toEqual([]);
    for (const row of await g.meter.read(scope)) expect([row.committed, row.reservedMicros, row.spentMicros]).toEqual([0, 0, 0]);
  });

  it("a key read that fails after admission is not sent: the fixed 503 at $0", async () => {
    const g = companyGateway();
    let reads = 0;
    g.companyKeys.keyFor = async () => { reads++; throw new Error("store down"); };
    const sink = await call(g.deps);
    expect(reads).toBe(1);
    expect(sink.status).toBe(503);
    expect(sink.text()).not.toContain("store down");
    expect(g.sent).toEqual([]);
    expect(await committed(g.meter)).toBe(0);
  });

  it("a provider answer echoing the company's key is cut, never streamed back", async () => {
    const echoed = keyOf(cidA);
    const g = companyGateway({ transport: async () => ({ status: 200, body: (async function* () { yield Buffer.from(`event: message_start\ndata: {"type":"message_start","text":"${echoed}"}\n\n`); })() }) });
    const sink = await call(g.deps);
    expect(sink.text()).not.toContain(echoed);
  });

  it("the provider refusing the company's key is free and says to connect a working key", async () => {
    for (const status of [401, 403]) {
      const g = companyGateway({ transport: async () => ({ status, body: (async function* () { yield Buffer.from("{}"); })() }) });
      const sink = await call(g.deps);
      expect(sink.status).toBe(403);
      expect(error(sink)).toEqual({ type: "no_ai_key", message: AGENT_KEY_REFUSED.message });
      expect(await committed(g.meter)).toBe(0);
      expect(g.installKeyReads).toEqual([]);
    }
  });

  it("every error answer head is free on the company's own Anthropic key: 4xx (400, 404, 413, 422, 408), 429 and every 5xx release the hold, commit 0 and write no billable line (ANTHROPIC-FREE-ERRORS-1208)", async () => {
    for (const status of [400, 404, 408, 413, 422, 429, 500, 502, 503, 504, 529, 599]) {
      const g = companyGateway({ transport: async () => ({ status, body: (async function* () { yield Buffer.from("{}"); })() }) });
      const reserve = vi.spyOn(g.meter, "reserve");
      const sink = await call(g.deps);
      expect(sink.status, String(status)).toBe(502);
      expect(reserve, String(status)).toHaveBeenCalledTimes(1);
      expect(reserve.mock.calls[0]![0].estimateMicros, String(status)).toBeGreaterThan(0);
      expect(await committed(g.meter), String(status)).toBe(0);
      expect((await g.meter.read(scope)).map((row) => [row.committed, row.reservedMicros, row.spentMicros, row.estimatedMicros]), String(status)).toEqual((await g.meter.read(scope)).map(() => [0, 0, 0, 0]));
      expect(g.meter.billedCalls(claims.iss, cidA), String(status)).toEqual([]);
    }
  });

  it("the install's own Anthropic key (no company key) releases every error head too: a 4xx other than 429 is free, the same rule", async () => {
    for (const status of [400, 401, 403, 404, 413, 422]) {
      const g = setup({ transport: async () => ({ status, body: (async function* () { yield Buffer.from("{}"); })() }) });
      expect((await call(g.deps)).status, String(status)).toBe(502);
      expect(await committed(g.meter), String(status)).toBe(0);
      expect((await g.meter.read(scope)).every((row) => row.spentMicros === 0 && row.estimatedMicros === 0 && row.reservedMicros === 0), String(status)).toBe(true);
    }
  });

  it("the install's own Anthropic key (no company key) releases a 5xx hold too, the same rule", async () => {
    const g = setup({ transport: async () => ({ status: 502, body: (async function* () { yield Buffer.from("{}"); })() }) });
    expect((await call(g.deps)).status).toBe(502);
    expect(await committed(g.meter)).toBe(0);
    expect((await g.meter.read(scope)).every((row) => row.spentMicros === 0 && row.estimatedMicros === 0)).toBe(true);
  });
});

// RETRY-PARITY-1204: the runtime sends a gateway 5xx again on every source. On an own Anthropic key the first send's hold must be GONE when the second arrives, so the run is charged for the one send that answered.
describe("own Anthropic key: a 5xx, a retry, and the money", () => {
  const reply = (usage: { input: number; output: number }) => async function* () {
    yield sse("message_start", { message: { usage: { input_tokens: usage.input, output_tokens: 0 } } });
    yield sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    yield sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
    yield sse("content_block_stop", { index: 0 });
    yield sse("message_delta", { usage: { output_tokens: usage.output } });
    yield sse("message_stop");
  };
  const BODY = { ...requestBody, max_tokens: 4_096 };
  const spentOf = async (meter: InMemoryMeter) => (await meter.read(scope)).map((row) => row.spentMicros);
  /** What one answered call costs on its own: 1000 input tokens at $1 and 20 output tokens at $2 a million. */
  const ONE_ANSWER = 1_000 + 20 * 2;

  it("a 502 with no output, then the retry that answers: both sent, the first holds nothing after it, the run is charged once", async () => {
    let sends = 0;
    const g = companyGateway({ transport: async () => { sends += 1; return sends === 1 ? { status: 502, body: (async function* () { yield Buffer.from("{}"); })() } : { status: 200, body: reply({ input: 1_000, output: 20 })() }; } });
    const first = await call(g.deps, BODY);
    expect(first.status).toBe(502);
    // The failed send is gone from the ledger the moment it answers: nothing held, nothing spent.
    expect(await committed(g.meter)).toBe(0);
    expect(await spentOf(g.meter)).toEqual((await g.meter.read(scope)).map(() => 0));
    const second = await call(g.deps, BODY);
    expect(second.status).toBe(200);
    expect(sends).toBe(2);
    // Every row: committed is exactly what was spent (one answer), and nothing is still reserved.
    expect((await g.meter.read(scope)).map((row) => [row.committed, row.reservedMicros, row.spentMicros])).toEqual((await g.meter.read(scope)).map(() => [ONE_ANSWER, 0, ONE_ANSWER]));
  });

  it("an error AFTER the provider's final usage: that reported usage is charged once, exactly (not the hold), whether the provider said so with an error event or the connection broke", async () => {
    for (const how of ["error event", "connection broke"]) {
      const broken = companyGateway({ transport: async () => ({ status: 200, body: (async function* () {
        yield sse("message_start", { message: { usage: { input_tokens: 1_000, output_tokens: 0 } } });
        yield sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        yield sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } });
        yield sse("message_delta", { usage: { output_tokens: 20 } });
        if (how === "error event") yield sse("error", { error: { type: "overloaded_error", message: "Overloaded" } });
        else throw new Error("socket hang up");
      })() }) });
      const reserve = vi.spyOn(broken.meter, "reserve");
      const sink = await call(broken.deps, BODY);
      expect(sink.destroyed, how).toBe(true);
      const held = reserve.mock.calls[0]![0].estimateMicros;
      expect(held, how).toBeGreaterThan(ONE_ANSWER * 5);
      expect(await spentOf(broken.meter), how).toEqual((await broken.meter.read(scope)).map(() => ONE_ANSWER));
      expect((await broken.meter.read(scope)).map((row) => [row.committed, row.reservedMicros]), how).toEqual((await broken.meter.read(scope)).map(() => [ONE_ANSWER, 0]));
      expect(broken.logs.filter((l) => (l as { event?: string }).event === "settled"), how).toHaveLength(1);
    }
  });

  it("ANTHROPIC-FREE-ERRORS-1208 does not touch a stream that began: a 200 head, output, then an error is still metered by what was used (company key and install key alike)", async () => {
    const broken = () => ({ status: 200, body: (async function* () {
      yield sse("message_start", { message: { usage: { input_tokens: 1_000, output_tokens: 0 } } });
      yield sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      yield sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } });
      yield sse("message_delta", { usage: { output_tokens: 20 } });
      yield sse("error", { error: { type: "overloaded_error", message: "Overloaded" } });
    })() });
    for (const [name, g] of [["company key", companyGateway({ transport: async () => broken() })], ["install key", setup({ transport: async () => broken() })]] as const) {
      await call(g.deps, BODY);
      expect(await spentOf(g.meter), name).toEqual((await g.meter.read(scope)).map(() => ONE_ANSWER));
      expect((await g.meter.read(scope)).map((row) => [row.committed, row.reservedMicros]), name).toEqual((await g.meter.read(scope)).map(() => [ONE_ANSWER, 0]));
    }
  });

  it("an error BEFORE the provider's final usage reports nothing exact: BC-1218, an estimate of use (its 1,000 input tokens + the output seen), never the hold", async () => {
    const g = companyGateway({ transport: async () => ({ status: 200, body: (async function* () {
      yield sse("message_start", { message: { usage: { input_tokens: 1_000, output_tokens: 0 } } });
      yield sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      yield sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } });
      yield sse("error", { error: { type: "overloaded_error", message: "Overloaded" } });
    })() }) });
    const reserve = vi.spyOn(g.meter, "reserve");
    await call(g.deps, BODY);
    const held = reserve.mock.calls[0]![0].estimateMicros;
    const spent = await spentOf(g.meter);
    expect(spent.every((m) => m === spent[0] && m > 0 && m < held)).toBe(true);
    expect((await g.meter.read(scope)).every((r) => r.estimatedMicros === r.spentMicros && r.reservedMicros === 0)).toBe(true);
  });

  it("a connection that broke AFTER the send but BEFORE any head is charged at the hold and is marked, so a 5xx retry never sends it twice (not an error head)", async () => {
    const g = companyGateway({ transport: async () => { throw new Error("socket hang up"); } });
    const sink = await call(g.deps, BODY);
    expect(sink.status).toBe(502);
    expect(sink.headers[CHARGED_FAULT_HEADER]).toBe("1");
    expect(await committed(g.meter)).toBeGreaterThan(0);
    // A provider's own 5xx head is released and is NOT marked: the retry is safe there.
    const head = companyGateway({ transport: async () => ({ status: 500, body: (async function* () { yield Buffer.from("{}"); })() }) });
    const released = await call(head.deps, BODY);
    expect(released.headers[CHARGED_FAULT_HEADER]).toBeUndefined();
    // A call that never left the process (a key that cannot be read) is free and not marked.
    const unsent = companyGateway({ transport: async () => { throw new NotSentError(); } });
    const free = await call(unsent.deps, BODY);
    expect(free.headers[CHARGED_FAULT_HEADER]).toBeUndefined();
    expect(await committed(unsent.meter)).toBe(0);
  });

  it("only a 5xx that left nothing charged says so (released): a 502 after the send does not, so the runtime never sends them again", async () => {
    // The provider's own 5xx head: released, and it says so. The runtime retries ONLY an answer with this mark, so a 5xx from anything between it and the gateway (a load balancer) is one send.
    const head = companyGateway({ transport: async () => ({ status: 503, body: (async function* () { yield Buffer.from("{}"); })() }) });
    const released = await call(head.deps, BODY);
    expect(released.status).toBe(502);
    expect(released.headers[RELEASED_FAULT_HEADER]).toBe("1");
    expect(await committed(head.meter)).toBe(0);
    // An own Anthropic 400 head is free too (ANTHROPIC-FREE-ERRORS-1208), so it is released like every other source's error head: nothing is booked, so a retry books nothing twice.
    const kept = companyGateway({ transport: async () => ({ status: 400, body: (async function* () { yield Buffer.from("{}"); })() }) });
    const freed = await call(kept.deps, BODY);
    expect(freed.status).toBe(502);
    expect(await committed(kept.meter)).toBe(0);
    expect(freed.headers[RELEASED_FAULT_HEADER]).toBe("1");
    // A connection that broke after the send: charged, never released.
    const broke = companyGateway({ transport: async () => { throw new Error("socket hang up"); } });
    expect((await call(broke.deps, BODY)).headers[RELEASED_FAULT_HEADER]).toBeUndefined();
    // A call that never left the process: released.
    const unsent = companyGateway({ transport: async () => { throw new NotSentError(); } });
    const free = await call(unsent.deps, BODY);
    if (free.status >= 500) expect(free.headers[RELEASED_FAULT_HEADER]).toBe("1");
  });

  it("spend limits still hold: failed sends add nothing to the cap, an answered send adds its usage, and the next send past the cap is refused before anything is sent", async () => {
    const probe = companyGateway();
    const probeReserve = vi.spyOn(probe.meter, "reserve");
    await call(probe.deps, BODY);
    const hold = probeReserve.mock.calls[0]![0].estimateMicros;
    // Room for exactly one hold on the company's month.
    let mode: "fail" | "answer" = "fail";
    let sends = 0;
    const g = companyGateway({ caps: new FixedCapsSource({ ...caps, companyMonth: hold + 1 }), transport: async () => { sends += 1; return mode === "fail" ? { status: 503, body: (async function* () { yield Buffer.from("{}"); })() } : { status: 200, body: reply({ input: 1_000, output: 20 })() }; } });
    // Three 5xx in a row (a runtime's first send and its two retries): none of them uses any of the cap.
    for (let i = 0; i < 3; i++) expect((await call(g.deps, BODY)).status).toBe(502);
    expect(await spentOf(g.meter)).toEqual((await g.meter.read(scope)).map(() => 0));
    mode = "answer";
    expect((await call(g.deps, BODY)).status).toBe(200);
    expect(await spentOf(g.meter)).toEqual((await g.meter.read(scope)).map(() => ONE_ANSWER));
    // The cap now has less than a hold left: refused (422 budget_exceeded) and never sent.
    const sendsBefore = sends;
    const refused = await call(g.deps, BODY);
    expect(refused.status).toBe(422);
    expect(error(refused).type).toBe("budget_exceeded");
    expect(sends).toBe(sendsBefore);
  });
});

describe("agent route, company-key mode (DEC 236), continued", () => {
  it("the combined company cap still applies on the company's own key", async () => {
    const g = companyGateway({ caps: new FixedCapsSource({ ...caps, companyMonth: 1 }) });
    const sink = await call(g.deps);
    expect(sink.status).toBe(422);
    expect(error(sink)).toEqual({ type: "budget_exceeded", message: "Budget has been exceeded! Team=company", limit: "company" });
    expect(g.sent).toEqual([]);
  });

  it("without company keys the agent route is the install-key route, as before", async () => {
    const g = setup();
    const sent: ProviderRequest[] = [];
    g.deps.transport = async (request) => { sent.push(request); return { status: 200, body: answer() }; };
    expect((await call(g.deps)).status).toBe(200);
    expect(sent[0]!.key).toBe(g.providerKey);
  });
});

// ---- the process setting -------------------------------------------------------------------------------------------------
const TABLES = { meter: "gw-meter", ledger: "gw-ledger", markers: "gw-markers", prices: "gw-prices", companies: "cloud-companies" };
const ENV = {
  [GATEWAY_ENV.mode]: "serve", AWS_REGION: "us-west-2", [GATEWAY_ENV.port]: "8080",
  [GATEWAY_ENV.installIssuer]: claims.iss, [GATEWAY_ENV.installJwksUrl]: `${claims.iss}/.well-known/jwks.json`, [GATEWAY_ENV.installTaskKids]: kid,
  [GATEWAY_ENV.meterTable]: TABLES.meter, [GATEWAY_ENV.ledgerTable]: TABLES.ledger, [GATEWAY_ENV.markersTable]: TABLES.markers, [GATEWAY_ENV.pricesTable]: TABLES.prices, [GATEWAY_ENV.companyTable]: TABLES.companies,
  [GATEWAY_ENV.anthropicKeySecret]: "arn:aws:secretsmanager:us-west-2:123456789012:secret:rovara-cloud/staging/model-gateway/provider/anthropic-AbCdEf",
};
const PRODUCT_ENV = {
  [GATEWAY_ENV.productKeysTable]: "gwp-keys", [GATEWAY_ENV.productKeysKey]: "arn:aws:kms:us-west-2:123456789012:key/0b5d3f9e-1111-2222-3333-444455556666",
  [GATEWAY_ENV.productMeterTable]: "gwp-meter", [GATEWAY_ENV.productLedgerTable]: "gwp-ledger", [GATEWAY_ENV.productMarkersTable]: "gwp-markers", [GATEWAY_ENV.evalStagesTable]: "gwp-stages",
};

describe("gateway setting GATEWAY_AGENT_KEYS", () => {
  it("absent: the config is exactly as before (install key)", () => {
    const config = readGatewayConfig(ENV) as ServeConfig;
    expect(Object.hasOwn(config, "agentKeys")).toBe(false);
  });
  it("company needs the product key store (the company's key lives there)", () => {
    expect(() => readGatewayConfig({ ...ENV, [GATEWAY_ENV.agentKeys]: "company" })).toThrow(new GatewayConfigError(GATEWAY_ENV.productKeysTable));
    expect((readGatewayConfig({ ...ENV, ...PRODUCT_ENV, [GATEWAY_ENV.agentKeys]: "company" }) as ServeConfig).agentKeys).toBe("company");
    expect((readGatewayConfig({ ...ENV, [GATEWAY_ENV.agentKeys]: "install" }) as ServeConfig).agentKeys).toBe("install");
  });
  it("any other value is refused by name", () => {
    for (const value of ["", "Company", "rovara", "company "]) expect(() => readGatewayConfig({ ...ENV, ...PRODUCT_ENV, [GATEWAY_ENV.agentKeys]: value })).toThrow(new GatewayConfigError(GATEWAY_ENV.agentKeys));
  });
});

class FakeResponse extends EventEmitter {
  statusCode = 0; headers: Record<string, string> = {}; chunks: Buffer[] = []; headersSent = false; destroyed = false;
  writeHead(status: number, headers: Record<string, string>) { this.statusCode = status; this.headers = headers; this.headersSent = true; return this; }
  write(bytes: Uint8Array) { this.chunks.push(Buffer.from(bytes)); return true; }
  end(bytes?: Uint8Array | string) { if (bytes !== undefined) this.chunks.push(Buffer.from(bytes)); this.emit("finish"); this.emit("close"); return this; }
  destroy() { this.destroyed = true; this.emit("close"); return this; }
  text() { return Buffer.concat(this.chunks).toString(); }
}
const running: RunningGateway[] = [];
afterEach(async () => { for (const gateway of running.splice(0)) await gateway.drain(); });

describe("gateway process, company-key mode", () => {
  async function serve(agentKeys: LearningKeySource | undefined) {
    const wire = new WireDynamo(Object.values(TABLES), { namespaceTables: true });
    const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport });
    await db.put(TABLES.companies, { pk: `COMPANY#${cidA}`, sk: "SETTINGS", companyId: cidA, version: 1, settings: { budgets: { companyMonthlyUsdMicros: 500_000_000, memberMonthlyUsdMicros: null, projectMonthlyUsdMicros: null, taskUsdMicros: null } } });
    await db.put(TABLES.companies, { pk: `COMPANY#${cidA}`, sk: "AGENT_AI", companyId: cidA, source: "anthropic_key", version: 1 });
    const sent: ProviderRequest[] = [];
    const installKeyReads: number[] = [];
    // The product route itself is given (no KMS here); company-key mode is set on the config.
    const config: ServeConfig = { ...(readGatewayConfig(ENV) as ServeConfig), port: 0, agentKeys: "company" };
    const gateway = await startServe(config, {
      db, fetch: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }), now: () => now, listen: false, log: () => undefined,
      keys: { keyFor: async () => { installKeyReads.push(1); return "rovara-install-key"; } },
      transport: async (request) => { sent.push(request); return { status: 200, body: answer() }; },
      ...(agentKeys === undefined ? {} : { agentKeys }),
    });
    running.push(gateway);
    return { gateway, sent, installKeyReads };
  }
  function post(server: RunningGateway["server"], token: string): Promise<FakeResponse> {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(requestBody))]), { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": token } });
    const res = new FakeResponse();
    const done = new Promise<FakeResponse>((resolve) => res.once("close", () => resolve(res)));
    server.emit("request", req, res);
    return done;
  }

  it("serves agent calls on the company's key; the install key is not even read when one is given", async () => {
    const keys = new CompanyKeys();
    const s = await serve(keys);
    const res = await post(s.gateway.server, mint());
    expect(res.statusCode).toBe(200);
    expect(s.sent.map((r) => r.key)).toEqual([keyOf(cidA)]);
    expect(s.installKeyReads).toEqual([]);
  });

  it("refuses to start in company-key mode without a company key source (no silent fallback)", async () => {
    await expect(serve(undefined)).rejects.toThrow("company-key mode needs the company key store");
  });
});

// PROVIDER-RETRY-1208: the gateway says, in one fixed header, whether a provider's error answer is worth another try (the runtime reads it: model-runtime PROVIDER_ERROR_HEADER).
// PROVIDER-GRAMMAR-1208 (beta 2026-12-08): the Messages API answers 400 "Schema is too complex for compilation" for strict tools whose compiled grammar is over its internal limit: sent ONCE more without strict.
describe("own Anthropic key: a refused strict-tool grammar is sent once more without strict (PROVIDER-GRAMMAR-1208)", () => {
  const COMPLEX = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Schema is too complex for compilation." } });
  const tool = (strict: boolean) => ({ name: "submit_requirements", description: "d", ...(strict ? { strict: true } : {}), input_schema: { type: "object", properties: { a: { type: "string" } }, required: [], additionalProperties: false } });
  const body = { ...requestBody, max_tokens: 4_096, tools: [tool(true)] };
  const refuse = () => ({ status: 400, body: (async function* () { yield Buffer.from(COMPLEX); })() });
  const toolsOf = (request: ProviderRequest) => (JSON.parse(Buffer.from(request.body).toString("utf8")) as { tools: Array<{ strict?: boolean }> }).tools;

  it("sends again with strict off, once; the answer of the second send is the call's and is charged as a call that never failed", async () => {
    const base = companyGateway();
    expect((await call(base.deps, body)).status).toBe(200);
    const once = await committed(base.meter);
    expect(once).toBeGreaterThan(0);
    let n = 0;
    const g = companyGateway({ transport: async (request) => { g.sent.push(request); return ++n === 1 ? refuse() : { status: 200, body: answer() }; } });
    expect((await call(g.deps, body)).status).toBe(200);
    expect(g.sent).toHaveLength(2);
    expect(toolsOf(g.sent[0]!)[0]!.strict).toBe(true);
    expect(toolsOf(g.sent[1]!)[0]!.strict).toBeUndefined();
    expect(await committed(g.meter)).toBe(once);
  });

  it("never twice: a refusal after the retry is the call's (502 rejected, free)", async () => {
    const g = companyGateway({ transport: async (request) => { g.sent.push(request); return refuse(); } });
    const sink = await call(g.deps, body);
    expect(g.sent).toHaveLength(2);
    expect(sink.status).toBe(502);
    expect(sink.headers[PROVIDER_ERROR_HEADER]).toBe("rejected");
    expect(await committed(g.meter)).toBe(0);
    expect(g.meter.billedCalls(claims.iss, cidA)).toEqual([]);
  });

  it("only for the complexity words, and only with a strict tool to take off", async () => {
    const other = companyGateway({ transport: async (request) => { other.sent.push(request); return { status: 400, body: (async function* () { yield Buffer.from("{}"); })() }; } });
    expect((await call(other.deps, body)).status).toBe(502);
    expect(other.sent).toHaveLength(1);
    const plain = companyGateway({ transport: async (request) => { plain.sent.push(request); return refuse(); } });
    expect((await call(plain.deps, { ...body, tools: [tool(false)] })).status).toBe(502);
    expect(plain.sent).toHaveLength(1);
  });

  it("a request whose strict tools fit the budget goes out as it came, byte for byte, in one send", async () => {
    const g = companyGateway();
    expect((await call(g.deps, body)).status).toBe(200);
    expect(g.sent).toHaveLength(1);
    expect(toolsOf(g.sent[0]!)).toEqual(body.tools);
  });

  it("a strict tool over the grammar budget loses strict before the call, the others keep it", async () => {
    const optional = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`o${index}`, { type: "string" }]));
    const big = { name: "submit_big", description: "d", strict: true, input_schema: { type: "object", properties: optional, required: [], additionalProperties: false } };
    const g = companyGateway();
    expect((await call(g.deps, { ...body, tools: [tool(true), big] })).status).toBe(200);
    expect(g.sent).toHaveLength(1);
    expect(toolsOf(g.sent[0]!).map((entry) => entry.strict)).toEqual([true, undefined]);
  });
});

describe("a provider's error answer is marked transient or rejected (own Anthropic key)", () => {
  const BODY = { ...requestBody, max_tokens: 4_096 };
  const head = (status: number) => ({ status, body: (async function* () { yield Buffer.from("PROVIDER-CANARY"); })() });
  it.each([[500, "transient"], [503, "transient"], [529, "transient"], [502, "transient"], [504, "transient"], [429, "transient"]])("a %i from Anthropic is %s: free, passed on as the gateway's 502, no provider text", async (status, mark) => {
    const g = companyGateway({ transport: async () => head(status) });
    const sink = await call(g.deps, BODY);
    expect(sink.status).toBe(502);
    expect(sink.headers[PROVIDER_ERROR_HEADER]).toBe(mark);
    expect(await committed(g.meter)).toBe(0);
    expect(sink.text()).not.toContain("PROVIDER-CANARY");
  });
  it("a 400 the provider refused is rejected and free (ANTHROPIC-FREE-ERRORS-1208: released, 0 committed): never marked transient", async () => {
    const g = companyGateway({ transport: async () => head(400) });
    const sink = await call(g.deps, BODY);
    expect(sink.status).toBe(502);
    expect(sink.headers[PROVIDER_ERROR_HEADER]).toBe("rejected");
    expect(sink.headers[RELEASED_FAULT_HEADER]).toBe("1");
    expect(await committed(g.meter)).toBe(0);
  });
  it("a refused key and a missing model are rejected", async () => {
    for (const status of [401, 403, 404, 422]) {
      const sink = await call(companyGateway({ transport: async () => head(status) }).deps, BODY);
      expect(sink.headers[PROVIDER_ERROR_HEADER], String(status)).toBe("rejected");
    }
  });
  it("a call that broke after the send, and a call never sent, carry no provider mark (they are not a provider's answer)", async () => {
    expect((await call(companyGateway({ transport: async () => { throw new Error("socket hang up"); } }).deps, BODY)).headers[PROVIDER_ERROR_HEADER]).toBeUndefined();
    expect((await call(companyGateway({ transport: async () => { throw new NotSentError(); } }).deps, BODY)).headers[PROVIDER_ERROR_HEADER]).toBeUndefined();
  });
  it("the header name is the one the runtime reads", () => {
    expect(readFileSync("packages/model-runtime/src/index.ts", "utf8")).toContain(`export const PROVIDER_ERROR_HEADER = "${PROVIDER_ERROR_HEADER}"`);
  });
});

describe("providerErrorMark: which provider statuses are transient", () => {
  const mark = (status: number, charged = false, quotaSpent = false) => providerErrorMark(status, charged, quotaSpent)[PROVIDER_ERROR_HEADER];
  it("every busy or failing head, and a 429 throttle, is transient", () => {
    for (const status of [429, 500, 502, 503, 504, 529]) expect(mark(status), String(status)).toBe("transient");
  });
  it("a 429 that says the quota or billing is used up is rejected (owner 2026-12-08)", () => {
    expect(mark(429, false, true)).toBe("rejected");
  });
  it("a 4xx, a 501 and anything charged are rejected", () => {
    for (const status of [400, 401, 402, 403, 404, 408, 409, 413, 422, 424, 501, 505]) expect(mark(status), String(status)).toBe("rejected");
    for (const status of [429, 500, 503, 529]) expect(mark(status, true), `charged ${status}`).toBe("rejected");
  });
  it("openAiQuotaSpent reads fixed fields only, and only on a 429", () => {
    const body = (error: unknown) => Buffer.from(JSON.stringify({ error }));
    expect(openAiQuotaSpent(429, body({ code: "insufficient_quota", type: "insufficient_quota" }))).toBe(true);
    expect(openAiQuotaSpent(429, body({ code: null, type: "billing_hard_limit_reached" }))).toBe(true);
    expect(openAiQuotaSpent(429, body({ code: "rate_limit_exceeded", type: "tokens", message: "insufficient_quota" }))).toBe(false);
    expect(openAiQuotaSpent(429, Buffer.from("not json"))).toBe(false);
    expect(openAiQuotaSpent(429, undefined)).toBe(false);
    expect(openAiQuotaSpent(429, body("insufficient_quota"))).toBe(false);
    expect(openAiQuotaSpent(400, body({ code: "insufficient_quota" }))).toBe(false);
  });
});
