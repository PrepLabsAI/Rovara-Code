import { beforeAll, describe, expect, it, vi } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { call, caps as defaultCaps, claims, mint, now, scope, setup, sse, type MemorySink } from "./model-gateway-fixture.js";
import { InMemoryReviewerGrants } from "../../packages/model-gateway/src/reviewer-grants.js";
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
  // LIMIT-001 (controller decision, 2026-12-03): the TASK's row is the one exception to "checked after": a call on the customer's own key reserves its whole worst case against the task limit before it runs, like a call
  // Rovara pays for, and the unused part is released when it settles. Every other row (person, project, company month) is still checked after.
  it("reserves a call's worst case against the task limit before it is sent: one that does not fit is refused up front and nothing is sent or spent", async () => {
    const w = await world(source, durable);
    const refused = await call(w.deps, BODY(w.model), w.token());
    expect(refused.status).toBe(422);
    expect(errorOf(refused)).toMatchObject({ type: "budget_exceeded", limit: "task" });
    expect(errorOf(refused)).not.toHaveProperty("afterSpend");
    expect(w.sent).toHaveLength(0);
    expect((await taskRow(w)).spentMicros).toBe(0);
  });

  it("sends a call whose worst case fits, settles it at what it cost without latching the row, and releases the rest of the hold", async () => {
    const w = await world(source, durable);
    w.limits.current.task = 1_000_000;
    const first = await call(w.deps, BODY(w.model), w.token());
    expect(first.status, first.text()).toBe(200);
    expect(w.sent).toHaveLength(1);
    const row = await taskRow(w);
    expect(row.spentMicros).toBeGreaterThan(TASK_CAP);
    expect(row.overrun).toBe(false);
    expect(row.reservedMicros).toBe(0);
  });

  // LIMIT-001 follow-up: the hold counted input at one token per byte, about 3x the worker's own bound, so an own-key task with a big context was refused far below its limit. It now counts the size at the worker's rate (3 per token, rounded up).
  // (An OpenRouter key keeps its own hold, which is priced from the run's signed price and the byte ceiling: that rule is unchanged.)
  it.skipIf(source === "openrouter_key")("holds a big context at the size-based count, not one token per byte: a task with room for that is not stopped early, and one without is still refused up front", async () => {
    const w = await world(source, durable);
    const big = { ...BODY(w.model), messages: [{ role: "user", content: "x".repeat(30_000) }] };
    const bytes = Buffer.byteLength(JSON.stringify(big));
    const holds = vi.spyOn(w.meter, "reserve");
    w.limits.current.task = 1_000_000;
    expect((await call(w.deps, big, w.token())).status).toBe(200);
    const hold = holds.mock.calls[0]![0].estimateMicros;
    expect(hold).toBeGreaterThanOrEqual(Math.ceil(bytes / 3));
    expect(hold).toBeLessThan(Math.ceil(bytes / 2));
    const fresh = await world(source, durable);
    fresh.limits.current.task = hold;
    const fits = await call(fresh.deps, big, fresh.token());
    expect(fits.status, fits.text()).toBe(200);
    const tight = await world(source, durable);
    tight.limits.current.task = hold - 1;
    const refused = await call(tight.deps, big, tight.token());
    expect(refused.status).toBe(422);
    expect(tight.sent).toHaveLength(0);
  });

  it("refuses the NEXT call when what was spent plus its worst case would pass the limit, with the task's own figures; raising the limit lets it through at once", async () => {
    const w = await world(source, durable);
    const holds = vi.spyOn(w.meter, "reserve");
    w.limits.current.task = 1_000_000;
    await call(w.deps, BODY(w.model), w.token());
    const spent = (await taskRow(w)).spentMicros, hold = holds.mock.calls[0]![0].estimateMicros;
    w.limits.current.task = spent + hold - 1;
    const refused = await call(w.deps, BODY(w.model), w.token());
    expect(refused.status).toBe(422);
    expect(errorOf(refused)).toMatchObject({ type: "budget_exceeded", limit: "task", spentMicros: spent, limitMicros: spent + hold - 1 });
    expect(w.sent).toHaveLength(1);
    w.limits.current.task = spent + hold;
    const allowed = await call(w.deps, BODY(w.model), w.token());
    expect(allowed.status, allowed.text()).toBe(200);
    expect(w.sent).toHaveLength(2);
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
  it("a call Rovara pays for keeps the one-token-per-byte input count in its hold (the size-based count is for own-key agent calls only)", async () => {
    const w = control(1_000_000_000);
    const big = { ...BODY(model), messages: [{ role: "user", content: "x".repeat(30_000) }] };
    const bytes = Buffer.byteLength(JSON.stringify(big));
    const holds = vi.spyOn(w.meter, "reserve");
    expect((await call(w.deps, big, mint())).status).toBe(200);
    expect(holds.mock.calls[0]![0].estimateMicros).toBeGreaterThanOrEqual(bytes);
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

describe("the size-based input count is for own-key agent calls only", () => {
  it("a forged Rovara AI receipt source keeps the byte count", async () => {
    const w = await world("anthropic_key", false);
    w.deps.chargeReceipts = { source: () => ({ source: { kind: "rovara_ai" as const, id: "rovara-ai", name: "Rovara AI", provider: "bedrock", connectionRevision: "r1" }, billing: "external_provider" as const }) };
    w.limits.current.task = 1_000_000_000;
    const big = { ...BODY(w.model), messages: [{ role: "user", content: "x".repeat(30_000) }] };
    const holds = vi.spyOn(w.meter, "reserve");
    await call(w.deps, big, w.token());
    expect(holds.mock.calls[0]![0].estimateMicros).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify(big)));
  });
});

describe("the words of a refusal after spend are never 'this call costs too much' (review P11)", () => {
  it("the upkeep row, asked with the one micro a spend-first call must fit, says the month is used, not that the call is too dear; asked with a hold bigger than the month, it still says too dear", () => {
    expect(upkeepRefusal({ task: 1, projectMonth: 1, upkeepMonth: 50 }, 1).message).not.toContain("cannot fit");
    expect(upkeepRefusal({ task: 1, projectMonth: 1, upkeepMonth: 50 }, 5_000).message).toContain("cannot fit");
  });
});

// F8 (Opus review): Rovara's own account on the COMPANY-KEY route (the company chose "rovara") is reserved first, end to end. A bedrock id the company-key route is allowed to call for it.
describe.each([false, true])("a company that chose Rovara's AI is reserved first, like the install key (durable=%s)", (durable) => {
  const alias = "claude-haiku-4-5", id = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
  function chosenRovara(taskCap: number, tokens: number) {
    const sent: unknown[] = [];
    const limits = { task: taskCap };
    const transport: ProviderTransport = async () => { sent.push(1); return { status: 200, body: (async function* () { yield sse("message_start", { message: { usage: { input_tokens: tokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }); yield sse("message_delta", { usage: { output_tokens: 1 } }); yield sse("message_stop"); })() }; };
    const f = setup({ prices: { priceFor: () => PRICE }, caps: { capsFor: async () => ({ ...defaultCaps, ...limits }) }, agentKeys: { connected: async () => false, keyFor: async () => undefined }, chargeReceipts: { source: (_c, _m, resolved) => resolved } });
    f.deps.agentAi = { sources: { sourceFor: async () => "rovara" }, rovara: { models: new Map([[alias, id]]), exempt: new Set([claims.cid]), transport } };
    let meter: InMemoryMeter | DynamoMeter = f.meter;
    if (durable) {
      const tables = { meter: "meter", ledger: "ledger", markers: "markers" };
      meter = new DynamoMeter({ db: new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "fixture", secretAccessKey: "fixture" }), transport: new WireDynamo(Object.values(tables)).transport }), tables, now: () => now });
      f.deps.meter = meter;
    }
    return { ...f, meter, sent, limits };
  }
  const chosen = BODY("claude-haiku-4-5");
  it("refuses a call whose worst case does not fit before anything is sent, with no afterSpend", async () => {
    const w = chosenRovara(TASK_CAP, 150);
    const refused = await call(w.deps, { ...chosen, stream: true }, mint({ mdl: [alias] }));
    expect(refused.status).toBe(422);
    expect(errorOf(refused)).toMatchObject({ type: "budget_exceeded", limit: "task" });
    expect(errorOf(refused)).not.toHaveProperty("afterSpend");
    expect(w.sent).toHaveLength(0);
  });
  it("a call that fits and then costs more latches the row, and raising the limit does not free it", async () => {
    const w = chosenRovara(300, 400);
    expect((await call(w.deps, { ...chosen, stream: true }, mint({ mdl: [alias] }))).status).toBe(200);
    expect((await w.meter.read(scope)).find((r) => r.item === "task")!.overrun).toBe(true);
    w.limits.task = 1_000_000_000;
    const next = await call(w.deps, { ...chosen, stream: true }, mint({ mdl: [alias] }));
    expect(next.status).toBe(422);
    expect(errorOf(next)).not.toHaveProperty("afterSpend");
  });
});

// F1 (owner decision, ONE flow): a review on ANY customer-owned credential is per call and spend-first; the grant's ceiling is only "is any room left" before it and its real cost is charged after it.
describe.each(["anthropic_key", "openai_key", "custom_endpoint", "bedrock_byo"] as const)("a review on %s is checked after its call", (source) => {
  const review = { kind: "second_review", slot: "second_review", ceilingUsd: 0.00005 }; // 50 micro-dollars: below the call's hold and below its real bill (152)
  it("is sent although its worst case passes the grant's ceiling, charges its real cost to the session, and the next review call is refused in the reviewer's words", async () => {
    const w = await world(source, false);
    w.limits.current.task = 1_000_000; // the task's own row holds the call's worst case too (LIMIT-001): room for it, so only the reviewer's ceiling is under test
    const grants = new InMemoryReviewerGrants(); w.deps.reviewerGrants = grants;
    const holds = vi.spyOn(w.meter, "reserve");
    const token = w.token({ stp: "second_review", exp: now / 1000 + 120, reviewer: review });
    const first = await call(w.deps, BODY(w.model), token);
    expect(first.status, first.text()).toBe(200);
    expect(holds.mock.calls[0]![0]).toMatchObject({ fit: "spend-first" });
    expect(holds.mock.calls[0]![0].review).toBeUndefined(); // no whole-ceiling session hold
    expect([...grants.sessions.values()][0]).toMatchObject({ ceilingMicros: 50, debitedMicros: 152, roomMicros: 0 });
    const next = await call(w.deps, BODY(w.model), token);
    expect(next.status).toBe(422);
    expect(JSON.parse(next.text())).toMatchObject({ error: { type: "budget_exceeded", message: "Budget has been exceeded! Key=reviewer", limit: "reviewer" } });
    expect(w.sent).toHaveLength(1);
  });
});

// LIMIT-001: workers in parallel on the company's own key cannot jointly pass the task's limit: each call's worst case is held against it before the call runs, so a second call waits (429 budget_held) while the first holds.
describe.each([false, true])("parallel calls on the company's own key reserve against the task limit (durable=%s)", (durable) => {
  it("three calls started together: one is held and sent, the others are held off, and the task is never over its limit", async () => {
    const w = await world("anthropic_key", durable);
    const holds = vi.spyOn(w.meter, "reserve");
    w.limits.current.task = 1_000_000;
    await call(w.deps, BODY(w.model), w.token());
    const hold = holds.mock.calls[0]![0].estimateMicros, spent = (await taskRow(w)).spentMicros;
    const cap = spent + hold + Math.floor(hold / 2); // room for one more call's worst case, not two
    w.limits.current.task = cap;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const open = w.deps.transport;
    w.deps.transport = async (request) => { await gate; return open(request); };
    const calls = [1, 2, 3].map(() => call(w.deps, BODY(w.model), w.token()));
    await vi.waitFor(async () => { expect((await taskRow(w)).reservedMicros).toBe(hold); });
    release();
    const sinks = await Promise.all(calls);
    expect(sinks.map((sink) => sink.status).sort()).toEqual([200, 429, 429]);
    expect(w.sent).toHaveLength(2); // the first call, then the one that held
    const row = await taskRow(w);
    expect(row.spentMicros).toBeLessThanOrEqual(cap);
    expect(row.reservedMicros).toBe(0);
  });
});
