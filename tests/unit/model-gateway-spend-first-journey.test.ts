import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, caps as defaultCaps, claims, mint, now, scope, setup, type MemorySink } from "./model-gateway-fixture.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import type { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE } from "../../packages/model-gateway/src/rate-quote.js";
import { translatedAnswer } from "../../packages/model-gateway/src/agent-openai.js";
import { serializeEndpointConnection } from "../../packages/model-gateway/src/endpoint-source.js";
import type { RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
import { upkeepRefusal } from "../../packages/model-gateway/src/upkeep-cap.js";
import type { GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { openRouterRows } from "./model-gateway-openrouter-rows.js";
beforeAll(denyNetwork);

// OPENROUTER-LIVE PR3, plan section 6 / review P14: the source-class rule through the gateway, once per source and per meter. Every source that runs on the customer's OWN credential is checked AFTER its call
// (spend-first); Rovara's own account (the install key) is reserved first. The SAME five things are asserted for each: (a) a call whose worst case does not fit the task limit is sent, and settles at what it
// really cost above the limit; (b) the row is over its limit but NOT latched; (c) the next call is refused 422 budget_exceeded with `error.limit`, `afterSpend: true` and `overMicros` = spent - cap;
// (d) raising the limit lets the next call through at once; (e) the same overshoot on Rovara's own account is refused up front, and one that fits then overshoots latches (unchanged).
const TASK_CAP = 100; // micro-dollars: below every source's hold (about 230), so a reserve-first call is refused and a spend-first one is not
const PRICE = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 };
const BODY = (model: string) => ({ model, messages: [{ role: "user", content: "hello" }], max_tokens: 64, stream: false });
// What a call really costs: more than the task limit (100) and within the hold (about 230), as a listed price with a price cap behaves; the over-hold stop of a customer source stays for the other case.
const CHAT_USAGE = { prompt_tokens: 150, completion_tokens: 1, cost: 0.000152 };
type Source = "anthropic_key" | "openai_key" | "openrouter_key" | "bedrock_byo" | "custom_endpoint";
const SOURCES: readonly Source[] = ["anthropic_key", "openai_key", "openrouter_key", "bedrock_byo", "custom_endpoint"];
const company = (provider: string) => ({ kind: "company_key" as const, id: `saved_${provider}`, name: "Company AI", provider, connectionRevision: "r1" });

interface World { deps: GatewayDependencies; meter: InMemoryMeter | DynamoMeter; model: string; token: (extra?: Record<string, unknown>) => string; sent: ProviderRequest[]; limits: { current: { task: number } } }
async function world(source: Source, durable: boolean): Promise<World> {
  const sent: ProviderRequest[] = [];
  const limits = { current: { task: TASK_CAP } };
  const model = source === "anthropic_key" ? "claude-haiku-4-5" : source === "openai_key" ? "gpt-5-mini" : source === "openrouter_key" ? "vendor/model" : source === "bedrock_byo" ? "claude-haiku-4-5" : "our-coder";
  const provider = source === "openrouter_key" ? "openrouter" : source === "bedrock_byo" ? "bedrock" : source === "custom_endpoint" ? "openai" : source === "openai_key" ? "openai" : "anthropic";
  const rows = source === "openrouter_key" ? await openRouterRows([{ id: "vendor/model", prompt: "0.000001", completion: "0.000002" }], { now }) : undefined;
  const prices = new SnapshotPriceSource({ load: async () => undefined, save: async () => false }, { now: () => now, ...(rows === undefined ? {} : { openRouter: rows }) });
  await prices.reload();
  const priced = source === "openrouter_key" ? prices : { priceFor: () => PRICE };
  const saved = company(provider === "bedrock" ? "bedrock" : provider);
  const endpoint = { scheme: "openai_compatible" as const, baseUrl: "https://llm.example.com/v1", key: "fixture-endpoint-key-123456789", models: [{ name: "our-coder", catalog: { provider: "openai", modelId: "gpt-5-mini" } }] };
  const text = source === "custom_endpoint" ? serializeEndpointConnection(endpoint) : "fixture-key";
  const keys = { connected: async () => true, keyFor: async () => text, resolveForCharge: async () => ({ source: saved, key: async () => text }), identityFor: async () => ({ sourceId: saved.id, versionId: saved.connectionRevision }),
    endpointMetadata: async () => ({ sourceId: saved.id, versionId: saved.connectionRevision, models: endpoint.models }) };
  const chat: ProviderTransport = async (request) => {
    sent.push(request);
    return translatedAnswer(source === "openrouter_key" ? "openrouter" : source === "custom_endpoint" ? "endpoint" : "openai", { model, streaming: false }, 200, (async function* () { yield Buffer.from(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: CHAT_USAGE })); })(), () => undefined);
  };
  const anthropic: ProviderTransport = async (request) => {
    sent.push(request);
    return { status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 150, output_tokens: 1 } })); })() };
  };
  const kind = source === "custom_endpoint" ? "custom_endpoint" : source;
  const f = setup({ prices: priced, agentKeys: keys, chargeReceipts: { source: (_c, _m, resolved) => resolved }, caps: { capsFor: async () => ({ ...defaultCaps, ...limits.current }) },
    ...(rows === undefined ? {} : { openRouter: rows }), transport: anthropic,
    agentAi: { sources: { sourceFor: async () => kind }, switchedOn: new Set([{ anthropic_key: "anthropic", openai_key: "openai", openrouter_key: "openrouter", bedrock_byo: "bedrock", custom_endpoint: "endpoint" }[source]]),
      ...(source === "openai_key" ? { openai: { transport: chat } } : source === "openrouter_key" ? { openrouter: { transport: chat } } : source === "custom_endpoint" ? { endpoint: { transport: () => chat } } : {}),
      ...(source === "bedrock_byo" ? { byo: { connection: async (iss: string, cid: string) => ({ row: { iss, cid, owner: "_company", sourceId: "own", versionId: "r1" }, connection: { scheme: "assume_role" as const, roleArn: "arn:aws:iam::111111111111:role/RovaraBedrockInvoke-fixture", region: "us-west-2", models: { "claude-haiku-4-5": "us.anthropic.claude-haiku-4-5-20251001-v1:0" }, allowGlobal: false } }),
        sessions: { credentials: async () => ({ ok: true as const, credentials: { accessKeyId: "fixture", secretAccessKey: "fixture", sessionToken: "fixture" } }), forget: () => undefined }, transport: () => anthropic } } : {}) } });
  let meter: InMemoryMeter | DynamoMeter = f.meter;
  if (durable) {
    const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
    meter = new DynamoMeter({ db: new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "fixture", secretAccessKey: "fixture" }), transport: new WireDynamo(Object.values(tables)).transport }), tables, now: () => now });
    f.deps.meter = meter;
  }
  let runPrice: RunPrice | undefined;
  if (source === "openrouter_key") {
    const quote = await answerRateQuote({ prices, keys, sources: { sourceFor: async () => "openrouter_key" as const }, now: () => now, region: "us-west-2", switchedOn: new Set(["openrouter"]), offeredProviders: new Set(["openrouter"]), openRouter: rows!, verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }) },
      { method: "GET", url: `/v1/service/companies/${claims.cid}/rate-quote?model=${model}&runPrice=1`, headers: { authorization: "Bearer fixture" } });
    runPrice = (quote.body as { runPrice: RunPrice }).runPrice;
    expect(runPrice).toBeDefined();
  }
  return { deps: f.deps, meter, model, sent, limits, token: (extra = {}) => mint({ mdl: [model], ...(runPrice === undefined ? {} : { runPrice }), ...extra }) };
}
const errorOf = (sink: MemorySink) => (JSON.parse(sink.text()) as { error: Record<string, unknown> }).error;
const taskRow = async (w: World) => (await w.meter.read(scope)).find((r) => r.item === "task")!;

describe.each(SOURCES.flatMap((source) => [false, true].map((durable) => ({ source, durable }))))("$source on the $durable meter (durable = deployed Dynamo meter)", ({ source, durable }) => {
  it("sends a call whose worst case does not fit, settles it above the limit, and does not latch the row", async () => {
    const w = await world(source, durable);
    const first = await call(w.deps, BODY(w.model), w.token());
    expect(first.status, first.text()).toBe(200);
    expect(w.sent).toHaveLength(1);
    const row = await taskRow(w);
    expect(row.spentMicros).toBeGreaterThan(TASK_CAP);
    expect(row.overrun).toBe(false);
    expect(row.reservedMicros).toBe(0);
  });

  it("refuses the NEXT call, saying the limit was passed by what was spent; raising the limit lets the next one through at once", async () => {
    const w = await world(source, durable);
    await call(w.deps, BODY(w.model), w.token());
    const spent = (await taskRow(w)).spentMicros;
    const refused = await call(w.deps, BODY(w.model), w.token());
    expect(refused.status).toBe(422);
    expect(errorOf(refused)).toMatchObject({ type: "budget_exceeded", limit: "task", afterSpend: true, overMicros: spent - TASK_CAP });
    expect(w.sent).toHaveLength(1);
    w.limits.current.task = 1_000_000_000;
    const allowed = await call(w.deps, BODY(w.model), w.token());
    expect(allowed.status, allowed.text()).toBe(200);
    expect(w.sent).toHaveLength(2);
  });

  it("a limit of exactly what was spent stops the next call; a limit one micro above lets it through", async () => {
    const w = await world(source, durable);
    await call(w.deps, BODY(w.model), w.token());
    const spent = (await taskRow(w)).spentMicros;
    w.limits.current.task = spent;
    expect((await call(w.deps, BODY(w.model), w.token())).status).toBe(422);
    w.limits.current.task = spent + 1;
    expect((await call(w.deps, BODY(w.model), w.token())).status).toBe(200);
  });

  it("a $0 limit (no AI) is refused with the old words, never 'went $0 over'", async () => {
    const w = await world(source, durable);
    w.limits.current.task = 0;
    const refused = await call(w.deps, BODY(w.model), w.token());
    expect(refused.status).toBe(422);
    expect(errorOf(refused)).toMatchObject({ type: "budget_exceeded", limit: "task" });
    expect(errorOf(refused)).not.toHaveProperty("afterSpend");
    expect(errorOf(refused)).not.toHaveProperty("overMicros");
    expect(w.sent).toHaveLength(0);
  });
});

describe.each([false, true])("Rovara's own account (the install key) is reserved first (durable=%s)", (durable) => {
  // 400 tokens (a call that costs more than the 300 it fitted under: possible on Rovara's own account only for an estimate, here forced) answered as a plain message.
  const sendBig = (sent: unknown[]): ProviderTransport => async () => {
    sent.push(1);
    return { status: 200, body: (async function* () { yield Buffer.from(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 400, output_tokens: 1 } })); })() };
  };
  function control(taskCap: number) {
    const sent: unknown[] = [];
    const limits = { task: taskCap };
    const f = setup({ prices: { priceFor: () => PRICE }, caps: { capsFor: async () => ({ ...defaultCaps, ...limits }) }, transport: sendBig(sent) });
    let meter: InMemoryMeter | DynamoMeter = f.meter;
    if (durable) {
      const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
      meter = new DynamoMeter({ db: new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "fixture", secretAccessKey: "fixture" }), transport: new WireDynamo(Object.values(tables)).transport }), tables, now: () => now });
      f.deps.meter = meter;
    }
    return { ...f, meter, sent, limits };
  }
  const model = claims.mdl[0]!;
  it("refuses a call whose worst case does not fit, before anything is sent", async () => {
    const w = control(TASK_CAP);
    const refused = await call(w.deps, BODY(model), mint());
    expect(refused.status).toBe(422);
    expect(errorOf(refused)).toMatchObject({ type: "budget_exceeded", limit: "task" });
    expect(errorOf(refused)).not.toHaveProperty("afterSpend");
    expect(w.sent).toHaveLength(0);
  });
  it("a call that fits but then costs more latches the row, and raising the limit does not free it", async () => {
    const w = control(300);
    expect((await call(w.deps, BODY(model), mint())).status).toBe(200);
    expect((await w.meter.read(scope)).find((r) => r.item === "task")!.overrun).toBe(true);
    w.limits.task = 1_000_000_000;
    const next = await call(w.deps, BODY(model), mint());
    expect(next.status).toBe(422);
    expect(errorOf(next)).not.toHaveProperty("afterSpend");
  });
});

describe("the second lock: a Rovara AI source can never be spend-first", () => {
  it("a Rovara AI receipt source whose billing was forced to external_provider is still reserved first", async () => {
    const w = await world("anthropic_key", false);
    const forged = { source: { kind: "rovara_ai" as const, id: "rovara-ai", name: "Rovara AI", provider: "bedrock", connectionRevision: "r1" }, billing: "external_provider" as const };
    w.deps.chargeReceipts = { source: () => forged };
    const refused = await call(w.deps, BODY(w.model), w.token());
    expect(refused.status).toBe(422);
    expect(w.sent).toHaveLength(0);
  });
});

describe("the words of a refusal after spend are never 'this call costs too much' (review P11)", () => {
  it("the upkeep row, asked with the one micro a spend-first call must fit, says the month is used, not that the call is too dear; asked with a hold bigger than the month, it still says too dear", () => {
    expect(upkeepRefusal({ task: 1, projectMonth: 1, upkeepMonth: 50 }, 1).message).not.toContain("cannot fit");
    expect(upkeepRefusal({ task: 1, projectMonth: 1, upkeepMonth: 50 }, 5_000).message).toContain("cannot fit");
  });
});
