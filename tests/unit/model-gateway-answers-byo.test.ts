// The answers purpose on a company's OWN Bedrock ("bedrock_byo"): hosted answers, the Slack chat and the message router run through the same
// connection, role session, call shape and spend records as the agent route (agent route: model-gateway-bedrock-byo-route.test.ts). The customer
// pays AWS; the meter counts the call at list price under the answers month and the one company cap, and no billable line is written.
// A model the connection did not pick, a refused role, an unconnected Bedrock and a source answers cannot serve each pause with their own fixed reason.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentAiSource, AgentAiSourceReader, ByoBedrock, RovaraAi } from "../../packages/model-gateway/src/agent-ai.js";
import { ANSWERS_PAUSE_HEADER, ANSWERS_PAUSE_MESSAGES, ANSWERS_STEP, createAnswersRoutes } from "../../packages/model-gateway/src/answers-route.js";
import type { AwsCredentials, CredentialSource } from "../../packages/model-gateway/src/aws.js";
import type { BedrockConnection } from "../../packages/model-gateway/src/bedrock-byo.js";
import type { AssumeResult, BedrockSessionSource } from "../../packages/model-gateway/src/bedrock-byo-sessions.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import type { ChargeReceiptV1 } from "../../packages/model-gateway/src/charge-receipt.js";
import { LEARNING_PAUSE_HEADER, createLearningRoutes, type LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import type { RunPrice } from "../../packages/model-gateway/src/model-gateway-token.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import type { ProductKeyRow } from "../../packages/model-gateway/src/product-seal.js";
import type { ProviderRequest } from "../../packages/model-gateway/src/provider.js";
import { answerRateQuote, RATE_QUOTE_AUDIENCE, RATE_QUOTE_PURPOSE_HEADER } from "../../packages/model-gateway/src/rate-quote.js";
import { BEDROCK_ANTHROPIC_VERSION } from "../../packages/model-gateway/src/rovara-ai-call.js";
import { handleGateway } from "../../packages/model-gateway/src/server.js";
import { answer, call, caps, claims, MemorySink, mint, now, requestBody, setup } from "./model-gateway-fixture.js";

const cid = claims.cid;
const model = claims.mdl[0]!;
const BEDROCK_ID = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
const NOVA_ID = "eu.amazon.nova-micro-v1:0";
const HAIKU = "claude-haiku-5-5", SONNET = "claude-sonnet-5-5", OPUS = "claude-opus-5-5";
const HAIKU_ID = "eu.anthropic.claude-haiku-5-5-v1:0", SONNET_ID = "eu.anthropic.claude-sonnet-5-5-v1:0", OPUS_ID = "eu.anthropic.claude-opus-5-5-v1:0";
const swapped = (event: unknown): boolean => (event as { event?: string }).event === "answers_model_swapped";
const ROLE = "arn:aws:iam::111111111111:role/RovaraBedrockInvoke";
const ROW: ProductKeyRow = { iss: claims.iss, cid, owner: "_company", sourceId: "src_bedrock", versionId: "11111111-1111-4111-8111-111111111111" };
const connection = (models: Record<string, string> = { [model]: BEDROCK_ID }): BedrockConnection => ({ scheme: "assume_role", roleArn: ROLE, region: "eu-west-1", models, allowGlobal: false });
const ANSWERS_PATHS = ["/v1/answers/messages", "/v1/answers/v1/messages"] as const;
const scope = { iss: claims.iss, cid, pid: claims.pid, tid: claims.tid };

/** A price row of the fixture's snapshot (micro-dollars per million tokens). */
type Row = { provider: string; id: string; input: number; output: number };
async function prices(extra: readonly Row[] = []) {
  const entry = (provider: string, id: string, input = 1_000_000, output = 2_000_000) => ({ provider, model: id, kind: "chat" as const, inputMicrosPerMTok: input, outputMicrosPerMTok: output, cacheReadMicrosPerMTok: Math.round(input / 2), cacheWrite5mMicrosPerMTok: input, cacheWrite1hMicrosPerMTok: input * 2 });
  const entries = [entry("bedrock", BEDROCK_ID), entry("anthropic", model), ...extra.map((row) => entry(row.provider, row.id, row.input, row.output))];
  const source = new SnapshotPriceSource({ load: async () => ({ version: 7, sources: { litellm: { fetchedAt: now - 100, count: entries.length, entries } } }), save: async () => false }, { now: () => now, overrides: [] });
  await source.reload();
  return source;
}

/** One company's world: its saved source, its Bedrock connection (or none), the fake Bedrock behind it, the answers route and the agent route on the same ports. */
async function world(options: { rovaraId?: string; limits?: (provider: string, model: string) => number; rows?: readonly Row[]; byCompany?: Record<string, BedrockConnection | undefined>; connection?: BedrockConnection | undefined; saved?: AgentAiSource | undefined; switchedOn?: ReadonlySet<string>; rovara?: boolean; assume?: AssumeResult; bedrockStatus?: number; bedrockBody?: string } = {}) {
  const snapshot = await prices(options.rows);
  let selected: AgentAiSource | undefined = "saved" in options ? options.saved : "bedrock_byo";
  const sources: AgentAiSourceReader = { sourceFor: async () => selected };
  let chosen = "connection" in options ? options.connection : connection();
  const connectionReads: string[] = [];
  const asked: Array<{ row: ProductKeyRow; roleArn: string }> = [];
  const forgotten: ProductKeyRow[] = [];
  const refused: string[] = [];
  const sent: Array<{ region: string; request: ProviderRequest; credentials: AwsCredentials }> = [];
  const sessions: BedrockSessionSource = {
    async credentials(row, conn): Promise<AssumeResult> { asked.push({ row, roleArn: conn.roleArn }); return options.assume ?? { ok: true, credentials: { accessKeyId: "ASIAFIXTURE", secretAccessKey: "s", sessionToken: "t", expiresAt: now + 3_600_000 } }; },
    forget(row) { forgotten.push(row); },
  };
  const byo: ByoBedrock = {
    async connection(iss, who) { connectionReads.push(who); const own = options.byCompany !== undefined && who in options.byCompany ? options.byCompany[who] : chosen; return own === undefined ? undefined : { row: { ...ROW, iss, cid: who }, connection: own }; },
    sessions,
    transport: (region: string, credentials: CredentialSource) => async (request) => {
      sent.push({ region, request, credentials: await credentials() });
      return options.bedrockStatus === undefined ? { status: 200, body: answer() } : { status: options.bedrockStatus, body: (async function* () { yield Buffer.from(options.bedrockBody ?? "{}"); })() };
    },
    async refused(_iss, who) { refused.push(who); },
  };
  const ownKeyReads: string[] = [];
  const keys: LearningKeySource & { identityFor(): Promise<{ sourceId: string; versionId: string }> } = {
    identityFor: async () => ({ sourceId: "src_own_anthropic", versionId: "22222222-2222-4222-8222-222222222222" }),
    connected: async () => true,
    resolveForCharge: async () => ({ source: { kind: "company_key" as const, id: "src_own_anthropic", name: "Company key", provider: "anthropic", connectionRevision: "22222222-2222-4222-8222-222222222222" }, key: async () => { ownKeyReads.push(cid); return "fixture-own-key"; } }),
    keyFor: async () => { throw new Error("must open the revision-bound credential"); },
  };
  const rovaraSent: ProviderRequest[] = [];
  const ai: RovaraAi = { sourceId: "operator-serving-role", models: new Map([[model, options.rovaraId ?? BEDROCK_ID]]), exempt: new Set(), transport: async (request) => { rovaraSent.push(request); return { status: 200, body: answer() }; } };
  const switchedOn = options.switchedOn ?? new Set<string>();
  const agentMeter = new InMemoryMeter(() => now);
  const meter = new InMemoryMeter(() => now, undefined, undefined, { combineCompanyWith: agentMeter });
  const receipts: ChargeReceiptV1[] = [];
  const agentReceipts: ChargeReceiptV1[] = [];
  const settle = meter.settleV2.bind(meter);
  meter.settleV2 = async (input) => { await settle(input); receipts.push(input.receipt); };
  const settleAgent = agentMeter.settleV2.bind(agentMeter);
  agentMeter.settleV2 = async (input) => { await settleAgent(input); agentReceipts.push(input.receipt); };
  const companyCaps = new FixedCapsSource({ ...caps, companyMonth: 1_000_000_000 });
  const anthropicSent: ProviderRequest[] = [];
  const common = { keys, meter, companyCaps, modelLimits: { maxOutputTokens: options.limits ?? (() => 128_000) }, transport: async (request: ProviderRequest) => { anthropicSent.push(request); return { status: 200, body: answer() }; },
    ...(options.rovara === true ? { rovaraDefault: { ai, sources, disabled: new Set<string>(), switchedOn } } : {}), byoSource: { byo, sources, switchedOn, prices: snapshot } };
  const { deps, logs } = setup({ prices: snapshot, meter: agentMeter, chargeReceipts: { source: (_c, _m, resolved) => resolved },
    answers: createAnswersRoutes({ ...common, limits: { limitFor: async () => undefined } }),
    learning: createLearningRoutes({ ...common, lessons: { isOn: async () => true } }),
    agentKeys: keys, agentAi: { sources, byo, switchedOn }, keys: { keyFor: async () => "rovara-install-key" } });
  const quote = async (purpose: string | null = "answers") => (await answerRateQuote({ prices: snapshot, verify: async () => ({ ...claims, aud: RATE_QUOTE_AUDIENCE }), now: () => now, sources, keys, byo, ...(options.rovara === true ? { rovara: ai } : {}),
    disabled: new Set<string>(), region: "us-west-2", switchedOn, offeredProviders: new Set(["bedrock", "anthropic"]) },
  { method: "GET", url: `/v1/service/companies/${cid}/rate-quote?model=${model}&runPrice=1`, headers: { authorization: "Bearer fixture", ...(purpose === null ? {} : { [RATE_QUOTE_PURPOSE_HEADER]: purpose }) } })).body as { state: string; runPrice?: RunPrice };
  const grant = (await quote()).runPrice;
  const send = async (changes: Record<string, unknown> = {}, path: string = ANSWERS_PATHS[0], withPrice = true, body: unknown = requestBody) => {
    const sink = new MemorySink();
    await handleGateway(deps, { method: "POST", url: path, headers: { "content-type": "application/json", "x-api-key": mint({ stp: ANSWERS_STEP, pay: { kind: "project", project: claims.pid }, ...(withPrice && grant !== undefined ? { runPrice: grant } : {}), ...changes }) }, body: (async function* () { yield Buffer.from(JSON.stringify(body)); })() }, sink);
    return sink;
  };
  return { rewire: (value: BedrockConnection | undefined) => { chosen = value; }, deps, logs, meter, agentMeter, receipts, agentReceipts, grant, quote, send, sent, asked, forgotten, refused, connectionReads, ownKeyReads, anthropicSent, rovaraSent, choose: (value: AgentAiSource | undefined) => { selected = value; } };
}
const error = (sink: MemorySink) => (JSON.parse(sink.text()) as { error: { type: string; message: string } }).error;
const expectPaused = (sink: MemorySink, reason: keyof typeof ANSWERS_PAUSE_MESSAGES) => {
  expect(sink.headers[ANSWERS_PAUSE_HEADER]).toBe(reason);
  expect(error(sink)).toEqual({ type: "answers_paused", message: ANSWERS_PAUSE_MESSAGES[reason] });
};
type World = Awaited<ReturnType<typeof world>>;
const nothingSent = async (g: World) => {
  expect(g.sent).toEqual([]); expect(g.anthropicSent).toEqual([]); expect(g.rovaraSent).toEqual([]); expect(g.receipts).toEqual([]);
  expect((await g.meter.read(scope)).every((r) => r.committed === 0)).toBe(true);
};

for (const path of ANSWERS_PATHS) {
  describe(`${path}: a company that chose its own Bedrock`, () => {
    it("goes through the company's connection: its Region, the picked model's id, its role's session; never its Anthropic key, never Rovara's account", async () => {
      const g = await world();
      expect(g.grant).toMatchObject({ provider: "bedrock", sourceId: ROW.sourceId, connectionRevision: ROW.versionId, catalogModel: BEDROCK_ID });
      const sink = await g.send({}, path);
      expect(sink.status).toBe(200);
      expect(g.sent).toHaveLength(1);
      const { region, request, credentials } = g.sent[0]!;
      expect(region).toBe("eu-west-1");
      expect(credentials.accessKeyId).toBe("ASIAFIXTURE");
      expect(request.path).toBe(`/model/${encodeURIComponent(BEDROCK_ID)}/invoke-with-response-stream`);
      expect(request.headers).toEqual({ "content-type": "application/json" });
      expect(request.key).toMatch(/^byo-bedrock-[0-9a-f-]{36}$/u);
      expect(JSON.parse(Buffer.from(request.body).toString("utf8"))).toEqual({ anthropic_version: BEDROCK_ANTHROPIC_VERSION, messages: requestBody.messages, max_tokens: requestBody.max_tokens });
      // The session is the verified company's own row, assumed for its own role.
      expect(g.asked).toEqual([{ row: ROW, roleArn: ROLE }]);
      // One read for the quote and one for the call: only ever the token's own company.
      expect(g.connectionReads).toEqual([cid, cid]);
      expect(g.ownKeyReads).toEqual([]); expect(g.anthropicSent).toEqual([]); expect(g.rovaraSent).toEqual([]);
      expect(g.logs).toContainEqual(expect.objectContaining({ event: "settled", route: "answers" }));
    });

    it("the customer pays AWS: a company-key receipt on its Bedrock source, no billable line, and the meter counts the answers month and the one company cap", async () => {
      const g = await world();
      expect((await g.send({}, path)).status).toBe(200);
      expect(g.receipts).toMatchObject([{ billing: "external_provider", source: { kind: "company_key", id: ROW.sourceId, provider: "bedrock", connectionRevision: ROW.versionId }, billableMicros: { value: 0 } }]);
      expect(g.meter.billedCalls(claims.iss, cid)).toEqual([]);
      const own = (await g.meter.read(scope)).find((r) => r.item === "company")!;
      expect(own.committed).toBeGreaterThan(0);
      // The same spend is in the one company total the agent route's cap reads.
      expect((await g.agentMeter.read(scope)).find((r) => r.item === "company")!.committed).toBe(own.committed);
    });

    it("the answers call names its step to the meter, so the month's split lists it as `answer` and not as `other`", async () => {
      const g = await world();
      const steps: Array<string | undefined> = [];
      const reserve = g.meter.reserve.bind(g.meter);
      g.meter.reserve = async (input) => { steps.push(input.step); return reserve(input); };
      expect((await g.send({}, path)).status).toBe(200);
      expect(steps).toEqual(["answer"]);
    });

    it("money and receipt match the agent route's own-Bedrock call for the same request, price and usage", async () => {
      const a = await world();
      const g = await world();
      expect((await a.send({}, path)).status).toBe(200);
      // The agent route on the same ports: the same signed quote, source, connection and usage.
      const sink = new MemorySink();
      await handleGateway(g.deps, { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": mint({ pay: { kind: "project", project: claims.pid }, runPrice: g.grant! }) }, body: (async function* () { yield Buffer.from(JSON.stringify(requestBody)); })() }, sink);
      expect(sink.status).toBe(200);
      expect(a.receipts).toHaveLength(1); expect(g.agentReceipts).toHaveLength(1);
      const pick = (r: ChargeReceiptV1) => ({ billing: r.billing, status: r.status, source: r.source, amountMicros: r.amountMicros, billableMicros: r.billableMicros, usageComplete: r.usageComplete });
      expect(pick(a.receipts[0]!)).toEqual(pick(g.agentReceipts[0]!));
      const committed = async (meter: InMemoryMeter) => (await meter.read(scope)).find((r) => r.item === "company")!.committed;
      expect(await committed(a.meter)).toBe(await committed(g.agentMeter));
      expect(a.sent[0]!.request.path).toBe(g.sent[0]!.request.path);
      expect(a.sent[0]!.request.body).toEqual(g.sent[0]!.request.body);
      expect(a.asked).toEqual(g.asked);
    });

    it("without a signed quote (the Slack chat's token can lack one) the same call is admitted on exact, bounded input, and counted the same", async () => {
      const g = await world();
      expect((await g.send({}, path, false)).status).toBe(200);
      expect(g.sent).toHaveLength(1);
      expect(g.receipts).toMatchObject([{ billing: "external_provider", source: { provider: "bedrock" } }]);
    });
  });
}

describe("answers on its own Bedrock: the model", () => {
  it("a connection with no Claude model to answer with pauses as byo_model before any hold, role session or send", async () => {
    const g = await world({ connection: connection({ "nova-micro": NOVA_ID }), rows: [{ provider: "bedrock", id: NOVA_ID, input: 1, output: 1 }] });
    const sink = await g.send({}, ANSWERS_PATHS[0], false);
    expect(sink.status).toBe(403);
    expectPaused(sink, "byo_model");
    expect(g.asked).toEqual([]);
    expect(g.logs.filter(swapped)).toEqual([]);
    await nothingSent(g);
  });
  it("a picked model that cannot be sent (an id that is no Claude or Converse model) pauses as byo_model too", async () => {
    const g = await world({ connection: connection({ [model]: "not-a-bedrock-model-id" }) });
    expectPaused(await g.send({}, ANSWERS_PATHS[0], false), "byo_model");
    await nothingSent(g);
  });
  it("AWS saying the model is not enabled yet is byo_model, free, and the role session is kept", async () => {
    const g = await world({ bedrockStatus: 403, bedrockBody: JSON.stringify({ message: "You don't have access to the model with the specified model ID." }) });
    const sink = await g.send();
    expectPaused(sink, "byo_model");
    expect(g.forgotten).toEqual([]); expect(g.refused).toEqual([]);
    expect(g.receipts).toMatchObject([{ billableMicros: { value: 0 } }]);
    expect((await g.meter.read(scope)).every((r) => r.committed === 0)).toBe(true);
  });
});

// The install's answers model (`claims.mdl`, claude-sonnet-4-5 here) is one install-wide value: a company whose Bedrock connection lacks it is answered by the cheapest Claude model the connection allows.
describe("answers on its own Bedrock: the substitute model", () => {
  /** Haiku cheapest, then Sonnet, then Opus; a non-Claude model cheaper than all; the install's own answers model priced very low (it must not be the price the call is held at). */
  const rows: Row[] = [
    { provider: "bedrock", id: HAIKU_ID, input: 1_000_000, output: 5_000_000 }, { provider: "bedrock", id: SONNET_ID, input: 3_000_000, output: 15_000_000 }, { provider: "bedrock", id: OPUS_ID, input: 5_000_000, output: 25_000_000 },
    { provider: "bedrock", id: NOVA_ID, input: 1_000, output: 1_000 },
    { provider: "anthropic", id: HAIKU, input: 1_000_000, output: 5_000_000 }, { provider: "anthropic", id: SONNET, input: 3_000_000, output: 15_000_000 }, { provider: "anthropic", id: OPUS, input: 5_000_000, output: 25_000_000 },
  ];
  const models = { [OPUS]: OPUS_ID, "nova-micro": NOVA_ID, [SONNET]: SONNET_ID, [HAIKU]: HAIKU_ID };
  const modelOf = (g: World, at = 0) => decodeURIComponent(/^\/model\/(.+)\/invoke/u.exec(g.sent[at]!.request.path ?? "")![1]!);

  for (const path of ANSWERS_PATHS) {
    it(`${path}: the cheapest Claude model of the connection answers, and non-Claude models are ignored (the Slack chat's token, no signed price)`, async () => {
      const g = await world({ connection: connection(models), rows });
      const sink = await g.send({}, path, false);
      expect(sink.status).toBe(200);
      expect(g.sent).toHaveLength(1);
      expect(modelOf(g)).toBe(HAIKU_ID);
      expect(g.sent[0]!.region).toBe("eu-west-1");
      expect(g.asked).toEqual([{ row: ROW, roleArn: ROLE }]);
      // One fixed-word line: the two model names, the company's opaque id; no request or company text.
      expect(g.logs.filter(swapped)).toEqual([{ event: "answers_model_swapped", company: cid, from: model, to: HAIKU }]);
      expect(g.ownKeyReads).toEqual([]); expect(g.anthropicSent).toEqual([]); expect(g.rovaraSent).toEqual([]);
    });

    it(`${path}: the hosted web path works too: the rate quote names the same substitute, and its signed price is accepted`, async () => {
      const g = await world({ connection: connection(models), rows });
      expect(g.grant).toMatchObject({ provider: "bedrock", model, catalogModel: HAIKU_ID, sourceId: ROW.sourceId, connectionRevision: ROW.versionId });
      const sink = await g.send({}, path);
      expect(sink.status).toBe(200);
      expect(modelOf(g)).toBe(HAIKU_ID);
      expect(g.receipts).toMatchObject([{ billing: "external_provider", source: { kind: "company_key", provider: "bedrock" } }]);
    });
  }

  it("the quote names the substitute only for the answers purpose header: without it the agent and learning readers still get no price for a model the connection lacks", async () => {
    const g = await world({ connection: connection(models), rows });
    expect(await g.quote(null)).toMatchObject({ state: "unavailable" });
    expect((await g.quote(null)).runPrice).toBeUndefined();
    expect((await g.quote("learning")).runPrice).toBeUndefined();
  });

  it("an answers-purpose quote put into an agent token never sends the substitute on the agent route (model_mismatch or byo_model, nothing held or sent)", async () => {
    for (const picked of [models, { [model]: "not-a-bedrock-model-id", ...models }]) {
      const g = await world({ connection: connection(picked), rows });
      expect(g.grant).toMatchObject({ model, catalogModel: HAIKU_ID });
      expect((await call(g.deps, requestBody, mint({ runPrice: g.grant }))).status).not.toBe(200);
      expect(g.sent).toEqual([]); expect(g.agentReceipts).toEqual([]);
      expect(g.logs.filter(swapped)).toEqual([]);
      expect((await g.agentMeter.read(scope)).every((r) => r.committed === 0)).toBe(true);
    }
  });

  for (const maxTokens of [undefined, 64_000]) {
    it(`max_tokens bounded for the install's model (${String(maxTokens ?? "unset")}) is held to the substitute's own output limit before the hold`, async () => {
      const g = await world({ connection: connection(models), rows, limits: (_provider, name) => (name === HAIKU ? 4_096 : 128_000) });
      const body: Record<string, unknown> = { ...requestBody, max_tokens: maxTokens };
      const sink = new MemorySink();
      await handleGateway(g.deps, { method: "POST", url: ANSWERS_PATHS[0], headers: { "content-type": "application/json", "x-api-key": mint({ stp: ANSWERS_STEP, pay: { kind: "project", project: claims.pid } }) }, body: (async function* () { yield Buffer.from(JSON.stringify(body)); })() }, sink);
      expect(sink.status).toBe(200);
      expect(modelOf(g)).toBe(HAIKU_ID);
      expect((JSON.parse(Buffer.from(g.sent[0]!.request.body).toString("utf8")) as { max_tokens: number }).max_tokens).toBe(4_096);
      expect(g.logs.filter((e) => (e as { event?: string }).event === "settled")).toMatchObject([{ appliedMaxOutputTokens: 4_096 }]);
    });
  }
  it("a model in the connection keeps its own max_tokens bound (no substitute, no clamp)", async () => {
    const g = await world({ connection: connection({ [model]: BEDROCK_ID, ...models }), rows, limits: (_provider, name) => (name === HAIKU ? 4_096 : 128_000) });
    const sink = new MemorySink();
    await handleGateway(g.deps, { method: "POST", url: ANSWERS_PATHS[0], headers: { "content-type": "application/json", "x-api-key": mint({ stp: ANSWERS_STEP, pay: { kind: "project", project: claims.pid } }) }, body: (async function* () { yield Buffer.from(JSON.stringify({ ...requestBody, max_tokens: 64_000 })); })() }, sink);
    expect(sink.status).toBe(200);
    expect((JSON.parse(Buffer.from(g.sent[0]!.request.body).toString("utf8")) as { max_tokens: number }).max_tokens).toBe(64_000);
  });

  it("the choice does not depend on the order the connection lists its models, and a tie goes to the lowest name", async () => {
    const same = [{ provider: "bedrock", id: HAIKU_ID, input: 2_000_000, output: 2_000_000 }, { provider: "bedrock", id: SONNET_ID, input: 2_000_000, output: 2_000_000 }, { provider: "bedrock", id: OPUS_ID, input: 2_000_000, output: 2_000_000 }];
    for (const order of [[OPUS, SONNET, HAIKU], [HAIKU, OPUS, SONNET], [SONNET, HAIKU, OPUS]]) {
      const listed = Object.fromEntries(order.map((name) => [name, name === HAIKU ? HAIKU_ID : name === SONNET ? SONNET_ID : OPUS_ID]));
      const g = await world({ connection: connection(listed), rows: same });
      expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
      expect(modelOf(g)).toBe(HAIKU_ID);
    }
  });

  it("cheapest means input plus output per million, so a model with the cheaper input but the dearer output can lose", async () => {
    const g = await world({ connection: connection({ [SONNET]: SONNET_ID, [HAIKU]: HAIKU_ID }), rows: [{ provider: "bedrock", id: HAIKU_ID, input: 1_000_000, output: 40_000_000 }, { provider: "bedrock", id: SONNET_ID, input: 3_000_000, output: 15_000_000 }] });
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    expect(modelOf(g)).toBe(SONNET_ID);
  });

  it("with only non-Claude models, or a Claude model whose id cannot be sent, the reason stays byo_model and nothing is held or sent", async () => {
    for (const picked of [{ "nova-micro": NOVA_ID }, { [HAIKU]: "not-a-bedrock-model-id" }]) {
      const g = await world({ connection: connection(picked), rows });
      expectPaused(await g.send({}, ANSWERS_PATHS[0], false), "byo_model");
      expect(g.asked).toEqual([]);
      expect(g.logs.filter(swapped)).toEqual([]);
      await nothingSent(g);
    }
  });

  it("money and receipt are the substitute's: the same as a call that names that model, dearer than the install's own cheap row, and never above the hold", async () => {
    const swappedWorld = await world({ connection: connection(models), rows });
    expect((await swappedWorld.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    // The same company and connection, the token naming the substitute itself: nothing is swapped.
    const direct = await world({ connection: connection(models), rows });
    const named = new MemorySink();
    await handleGateway(direct.deps, { method: "POST", url: ANSWERS_PATHS[0], headers: { "content-type": "application/json", "x-api-key": mint({ stp: ANSWERS_STEP, pay: { kind: "project", project: claims.pid }, mdl: [HAIKU] }) }, body: (async function* () { yield Buffer.from(JSON.stringify({ ...requestBody, model: HAIKU })); })() }, named);
    expect(named.status).toBe(200);
    expect(direct.logs.filter(swapped)).toEqual([]);
    const pick = (r: ChargeReceiptV1) => ({ billing: r.billing, status: r.status, source: r.source, amountMicros: r.amountMicros, billableMicros: r.billableMicros, usageComplete: r.usageComplete });
    expect(pick(swappedWorld.receipts[0]!)).toEqual(pick(direct.receipts[0]!));
    const committed = async (g: World) => (await g.meter.read(scope)).find((r) => r.item === "company")!.committed;
    expect(await committed(swappedWorld)).toBe(await committed(direct));
    // Haiku 5.5's rows (1 and 5 dollars per million), not the install's answers model's own row (1 and 2): the settled amount is above what that row would give (17.5 micros for this usage).
    expect(await committed(swappedWorld)).toBeGreaterThan(20);
    // No hold smaller than what was spent: the over-reservation line never appears.
    expect(swappedWorld.logs.filter((e) => (e as { event?: string }).event === "customer_source_over_reservation")).toEqual([]);
    expect(swappedWorld.meter.billedCalls(claims.iss, cid)).toEqual([]);
    // A dearer substitute costs more: the same call on Sonnet 5.5 alone settles higher than on Haiku 5.5.
    const dearer = await world({ connection: connection({ [SONNET]: SONNET_ID }), rows });
    expect((await dearer.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    expect(await committed(dearer)).toBeGreaterThan(await committed(swappedWorld));
  });

  it("a model that is in the connection is used as it is: no substitution, no line", async () => {
    const g = await world({ connection: connection({ [model]: BEDROCK_ID, ...models }), rows });
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    expect(modelOf(g)).toBe(BEDROCK_ID);
    expect(g.logs.filter(swapped)).toEqual([]);
  });

  it("a signed price quoted for one substitute is refused, free, when the connection then changes so another model is the cheapest (the hold would not cover it)", async () => {
    const g = await world({ connection: connection({ [HAIKU]: HAIKU_ID, [SONNET]: SONNET_ID }), rows });
    expect(g.grant).toMatchObject({ catalogModel: HAIKU_ID });
    g.rewire(connection({ [SONNET]: SONNET_ID, [OPUS]: OPUS_ID }));
    const sink = await g.send({}, ANSWERS_PATHS[0], true);
    expect(sink.status).toBe(409);
    expect(error(sink).type).toBe("run_price_authorization_required");
    await nothingSent(g);
  });

  it("another company's connection is never read or used: each company is answered from its own, and a company with no Claude model still pauses", async () => {
    const cidB = `org_${"b".repeat(20)}`;
    const g = await world({ connection: connection(models), rows, byCompany: { [cidB]: connection({ [OPUS]: OPUS_ID, "nova-micro": NOVA_ID }) } });
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    expect(modelOf(g)).toBe(HAIKU_ID);
    expect(g.connectionReads.filter((who) => who !== cid)).toEqual([]);
    const other = await g.send({ cid: cidB }, ANSWERS_PATHS[0], false);
    expect(other.status).toBe(200);
    expect(modelOf(g, 1)).toBe(OPUS_ID);
    expect(g.logs.filter(swapped)).toEqual([{ event: "answers_model_swapped", company: cid, from: model, to: HAIKU }, { event: "answers_model_swapped", company: cidB, from: model, to: OPUS }]);
    const none = await world({ connection: connection(models), rows, byCompany: { [cidB]: connection({ "nova-micro": NOVA_ID }) } });
    expectPaused(await none.send({ cid: cidB }, ANSWERS_PATHS[0], false), "byo_model");
    expect(none.sent).toEqual([]);
  });

  it("the learning purpose is unchanged: it never reaches the company's Bedrock, with or without the substitute", async () => {
    const g = await world({ connection: connection(models), rows, rovara: true });
    const sink = new MemorySink();
    await handleGateway(g.deps, { method: "POST", url: "/v1/learning/messages", headers: { "content-type": "application/json", "x-api-key": mint({ stp: "rovara-lessons-learning-call" }) }, body: (async function* () { yield Buffer.from(JSON.stringify(requestBody)); })() }, sink);
    expect(sink.status).toBe(403);
    expect(sink.headers[LEARNING_PAUSE_HEADER]).toBe("no_provider");
    expect(g.sent).toEqual([]);
    expect(g.logs.filter(swapped)).toEqual([]);
  });
});

describe("answers on its own Bedrock: the connection and the role", () => {
  it("no Bedrock connected pauses as no_provider (the fixed not-set-up reason), nothing held or sent", async () => {
    const g = await world({ connection: undefined });
    expectPaused(await g.send({}, ANSWERS_PATHS[0], false), "no_provider");
    await nothingSent(g);
  });
  it("AWS refusing the role at assume time pauses as byo_refused, free, and marks the connection", async () => {
    const g = await world({ assume: { ok: false, reason: "refused" } });
    const sink = await g.send();
    expect(sink.status).toBe(403);
    expectPaused(sink, "byo_refused");
    expect(g.refused).toEqual([cid]);
    expect(g.sent).toEqual([]);
    expect((await g.meter.read(scope)).every((r) => r.committed === 0)).toBe(true);
  });
  it("AWS refusing the call (401/403, not a model-access message) pauses as byo_refused, forgets the session and marks the connection", async () => {
    for (const status of [401, 403]) {
      const g = await world({ bedrockStatus: status });
      expectPaused(await g.send(), "byo_refused");
      expect(g.forgotten).toEqual([ROW]); expect(g.refused).toEqual([cid]);
      expect((await g.meter.read(scope)).every((r) => r.committed === 0)).toBe(true);
    }
  });
  it("a throttled or failed Bedrock answer is a plain provider error, free", async () => {
    for (const status of [429, 500]) {
      const g = await world({ bedrockStatus: status });
      const sink = await g.send();
      expect(sink.status).toBe(502);
      expect(error(sink).type).toBe("provider_error");
      expect((await g.meter.read(scope)).every((r) => r.committed === 0)).toBe(true);
    }
  });
  it("the install's switched-on kinds apply: naming kinds without bedrock leaves own Bedrock unserved (source_unsupported)", async () => {
    const g = await world({ switchedOn: new Set(["anthropic"]) });
    expectPaused(await g.send({}, ANSWERS_PATHS[0], false), "source_unsupported");
    await nothingSent(g);
  });
});

// A Claude model that refuses `temperature`, `top_p` and `top_k` (Haiku 5.5 here: Bedrock answers `temperature is deprecated for this model` with a 400) is sent none, whoever built the body and whichever model the
// token named: the Slack answers call (a classifier asking for temperature 0) on a company's own Bedrock was answered by the Haiku 5.5 substitute and refused. An older model keeps its temperature.
describe("sampling controls a model refuses are never sent (answers, agent and own-key calls)", () => {
  const rows: Row[] = [
    { provider: "bedrock", id: HAIKU_ID, input: 1_000_000, output: 5_000_000 }, { provider: "anthropic", id: HAIKU, input: 1_000_000, output: 5_000_000 },
  ];
  const withTemperature = { ...requestBody, temperature: 0 };
  const forHaiku = { ...requestBody, model: HAIKU, temperature: 0 };
  const sentBody = (g: World, at = 0) => JSON.parse(Buffer.from(g.sent[at]!.request.body).toString("utf8")) as Record<string, unknown>;
  const own = (g: World) => JSON.parse(Buffer.from(g.anthropicSent[0]!.body).toString("utf8")) as Record<string, unknown>;

  it("the answers substitute (the install's model is not the company's pick, so Haiku 5.5 answers): the temperature built for the token's model is dropped", async () => {
    const g = await world({ connection: connection({ [HAIKU]: HAIKU_ID }), rows });
    expect((await g.send({}, ANSWERS_PATHS[0], false, withTemperature)).status).toBe(200);
    expect(g.logs.filter(swapped)).toEqual([{ event: "answers_model_swapped", company: cid, from: model, to: HAIKU }]);
    expect(decodeURIComponent(/^\/model\/(.+)\/invoke/u.exec(g.sent[0]!.request.path ?? "")![1]!)).toBe(HAIKU_ID);
    expect(sentBody(g)).toEqual({ anthropic_version: BEDROCK_ANTHROPIC_VERSION, messages: requestBody.messages, max_tokens: requestBody.max_tokens });
  });
  it("a company's own pick of Haiku 5.5 (no substitute) is sent no temperature either", async () => {
    const g = await world({ connection: connection({ [HAIKU]: HAIKU_ID }), rows });
    expect((await g.send({ mdl: [HAIKU] }, ANSWERS_PATHS[0], false, forHaiku)).status).toBe(200);
    expect(g.logs.filter(swapped)).toEqual([]);
    expect(sentBody(g)).not.toHaveProperty("temperature");
  });
  it("an older model keeps its temperature: the company's own pick of the install's model (Sonnet 4.5) is sent as it was", async () => {
    const g = await world();
    expect((await g.send({}, ANSWERS_PATHS[0], true, withTemperature)).status).toBe(200);
    expect(sentBody(g)).toMatchObject({ temperature: 0 });
  });
  it("the agent route on the company's own Bedrock: a pick that is Haiku 5.5 is sent no temperature, Sonnet 4.5 keeps it", async () => {
    const send = async (g: World, body: unknown) => {
      const sink = new MemorySink();
      await handleGateway(g.deps, { method: "POST", url: "/v1/messages", headers: { "content-type": "application/json", "x-api-key": mint({ pay: { kind: "project", project: claims.pid }, runPrice: g.grant! }) }, body: (async function* () { yield Buffer.from(JSON.stringify(body)); })() }, sink);
      return sink;
    };
    const haiku = await world({ connection: connection({ [model]: HAIKU_ID }), rows });
    expect((await send(haiku, withTemperature)).status).toBe(200);
    expect(sentBody(haiku)).not.toHaveProperty("temperature");
    const sonnet = await world();
    expect((await send(sonnet, withTemperature)).status).toBe(200);
    expect(sentBody(sonnet)).toMatchObject({ temperature: 0 });
  });
  it("Rovara's AI (Bedrock in Rovara's account): a model that is Haiku 5.5 there is sent no temperature, Sonnet 4.5 keeps it", async () => {
    const haiku = await world({ saved: "rovara", rovara: true, rovaraId: HAIKU_ID, rows });
    expect((await haiku.send({ srcs: ["rovara"] }, ANSWERS_PATHS[0], true, withTemperature)).status).toBe(200);
    expect(haiku.rovaraSent).toHaveLength(1);
    expect(JSON.parse(Buffer.from(haiku.rovaraSent[0]!.body).toString("utf8"))).not.toHaveProperty("temperature");
    const sonnet = await world({ saved: "rovara", rovara: true });
    expect((await sonnet.send({ srcs: ["rovara"] }, ANSWERS_PATHS[0], true, withTemperature)).status).toBe(200);
    expect(JSON.parse(Buffer.from(sonnet.rovaraSent[0]!.body).toString("utf8"))).toMatchObject({ temperature: 0 });
  });
  it("the company's own Anthropic key: Haiku 5.5 is sent no temperature, Sonnet 4.5 keeps it", async () => {
    const g = await world({ saved: "anthropic_key", rows: [...rows, { provider: "anthropic", id: model, input: 1_000_000, output: 2_000_000 }] });
    expect((await g.send({ mdl: [HAIKU], srcs: ["anthropic_key"] }, ANSWERS_PATHS[0], false, forHaiku)).status).toBe(200);
    expect(own(g)).not.toHaveProperty("temperature");
    expect(own(g)).toMatchObject({ model: HAIKU });
    expect((await g.send({ srcs: ["anthropic_key"] }, ANSWERS_PATHS[0], false, withTemperature)).status).toBe(200);
    expect(JSON.parse(Buffer.from(g.anthropicSent[1]!.body).toString("utf8"))).toMatchObject({ temperature: 0 });
  });
});

// The same substitute decides the `thinking` setting: a classifier body built for the install's Sonnet 4.5 with `enabled` + `budget_tokens` (a 400 on Haiku 5.5) is sent adaptive; an older model keeps it.
describe("thinking settings a model refuses are rewritten for the model that answers (answers substitute)", () => {
  const rows: Row[] = [
    { provider: "bedrock", id: HAIKU_ID, input: 1_000_000, output: 5_000_000 }, { provider: "anthropic", id: HAIKU, input: 1_000_000, output: 5_000_000 },
  ];
  const budget = { type: "enabled", budget_tokens: 1024 };
  const sentBody = (g: World) => JSON.parse(Buffer.from(g.sent[0]!.request.body).toString("utf8")) as Record<string, unknown>;
  it("a body built for the token's model with budget thinking, answered by the Haiku 5.5 substitute, is sent adaptive with no budget", async () => {
    const g = await world({ connection: connection({ [HAIKU]: HAIKU_ID }), rows });
    expect((await g.send({}, ANSWERS_PATHS[0], false, { ...requestBody, thinking: budget })).status).toBe(200);
    expect(g.logs.filter(swapped)).toEqual([{ event: "answers_model_swapped", company: cid, from: model, to: HAIKU }]);
    expect(sentBody(g)).toEqual({ anthropic_version: BEDROCK_ANTHROPIC_VERSION, messages: requestBody.messages, max_tokens: requestBody.max_tokens, thinking: { type: "adaptive" } });
  });
  it("the company's own Anthropic key (learning route): Haiku 5.5 is sent adaptive, disabled is left out on Opus 5.5, and an older Sonnet keeps what it was sent", async () => {
    const g = await world({ saved: "anthropic_key", rows: [...rows, { provider: "anthropic", id: model, input: 1_000_000, output: 2_000_000 }, { provider: "anthropic", id: OPUS, input: 1_000_000, output: 5_000_000 }] });
    const own = (at: number) => JSON.parse(Buffer.from(g.anthropicSent[at]!.body).toString("utf8")) as Record<string, unknown>;
    expect((await g.send({ mdl: [HAIKU], srcs: ["anthropic_key"] }, ANSWERS_PATHS[0], false, { ...requestBody, model: HAIKU, thinking: budget })).status).toBe(200);
    expect(own(0)).toMatchObject({ model: HAIKU, thinking: { type: "adaptive" } });
    expect((await g.send({ mdl: [OPUS], srcs: ["anthropic_key"] }, ANSWERS_PATHS[0], false, { ...requestBody, model: OPUS, thinking: { type: "disabled" } })).status).toBe(200);
    expect(own(1)).not.toHaveProperty("thinking");
    expect((await g.send({ srcs: ["anthropic_key"] }, ANSWERS_PATHS[0], false, { ...requestBody, thinking: budget })).status).toBe(200);
    expect(own(2)).toMatchObject({ thinking: budget });
  });
  it("the company's own pick of the install's model (an older Sonnet) keeps the budget thinking it was sent", async () => {
    const g = await world();
    expect((await g.send({}, ANSWERS_PATHS[0], true, { ...requestBody, thinking: budget })).status).toBe(200);
    expect(sentBody(g)).toMatchObject({ thinking: budget });
  });
});

describe("answers on its own Bedrock: the Use AI from pin", () => {
  it("a pin that names only bedrock_byo serves it whatever the saved order says", async () => {
    const g = await world({ saved: "anthropic_key" });
    // No signed quote: the quote above is for the unpinned order (Code quotes with the same pin it signs).
    expect((await g.send({ srcs: ["bedrock_byo"] }, ANSWERS_PATHS[0], false)).status).toBe(200);
    expect(g.sent).toHaveLength(1); expect(g.ownKeyReads).toEqual([]);
  });
  it("a pin that leaves bedrock_byo out never reaches it, even when the company's saved choice is it", async () => {
    const g = await world({ saved: "bedrock_byo" });
    const sink = await g.send({ srcs: ["anthropic_key"] }, ANSWERS_PATHS[0], false);
    // Served only by a source in the list: the company's own Anthropic key, never its Bedrock.
    expect(sink.status).toBe(200);
    expect(g.sent).toEqual([]); expect(g.asked).toEqual([]);
    expect(g.anthropicSent).toHaveLength(1);
  });
  it("a pin with Rovara's AI alone does not use the company's Bedrock either", async () => {
    const g = await world({ saved: "bedrock_byo", rovara: true });
    await g.send({ srcs: ["rovara"] }, ANSWERS_PATHS[0], false);
    expect(g.sent).toEqual([]); expect(g.asked).toEqual([]);
  });
  it("a pin that names no source serves nothing", async () => {
    const g = await world({ saved: "bedrock_byo" });
    expectPaused(await g.send({ srcs: [] }, ANSWERS_PATHS[0], false), "no_provider");
    await nothingSent(g);
  });
});

describe("answers on a source it cannot serve", () => {
  it.each(["openai_key", "openrouter_key", "custom_endpoint"] as const)("%s as the first source pauses as source_unsupported: no key read, no call, no move to another source", async (saved) => {
    const g = await world({ saved, rovara: true });
    const sink = await g.send({}, ANSWERS_PATHS[0], false);
    expect(sink.status).toBe(403);
    expectPaused(sink, "source_unsupported");
    expect(g.ownKeyReads).toEqual([]); expect(g.connectionReads).toEqual([]);
    await nothingSent(g);
  });
  it("the company's own Anthropic key and Rovara's AI still serve answers, as before", async () => {
    const own = await world({ saved: "anthropic_key", rovara: true });
    expect((await own.send()).status).toBe(200);
    expect(own.anthropicSent).toHaveLength(1); expect(own.sent).toEqual([]);
    const rovara = await world({ saved: "rovara", rovara: true });
    expect((await rovara.send()).status).toBe(200);
    expect(rovara.rovaraSent).toHaveLength(1); expect(rovara.sent).toEqual([]);
  });
  it("the learning purpose does not gain own Bedrock: its pause stays no_provider on lessons_paused", async () => {
    const g = await world({ saved: "bedrock_byo", rovara: true });
    const sink = new MemorySink();
    await handleGateway(g.deps, { method: "POST", url: "/v1/learning/messages", headers: { "content-type": "application/json", "x-api-key": mint({ stp: "rovara-lessons-learning-call" }) }, body: (async function* () { yield Buffer.from(JSON.stringify(requestBody)); })() }, sink);
    expect(sink.status).toBe(403);
    expect(error(sink).type).toBe("lessons_paused");
    expect(sink.headers[LEARNING_PAUSE_HEADER]).toBe("no_provider");
    await nothingSent(g);
  });
  it("answers on the agent route is unchanged: a token with the answers step is still refused there", async () => {
    const g = await world();
    expect((await call(g.deps, requestBody, mint({ stp: ANSWERS_STEP }))).status).toBe(401);
    await nothingSent(g);
  });
});

// GATEWAY-LIMIT-1215: a Slack answer on the company's own Bedrock is its own class of call. Its hold slots on, and its stop latches, the project's `answers` row,
// never the `agent` row every task of the project reads; a stop of its own pauses answers in their own words, not as the company's monthly limit.
describe("GATEWAY-LIMIT-1215: answers on own Bedrock are their own source-stop class", () => {
  const overage = async (g: World, routeClass: "answers" | "agent") => {
    const h = await g.meter.reserve({ scope, caps: { ...caps, combinedCompanyMonth: caps.companyMonth }, estimateMicros: 2019, customerSource: "bedrock_byo", routeClass });
    if (!h.ok) throw new Error("hold refused");
    const at = new Date(now).toISOString();
    const receipt = { ...g.receipts[0]!, taskId: scope.tid, callId: h.reservation.id, originalReservationMicros: { state: "available" as const, value: 2019 }, amountMicros: { state: "available" as const, value: 60_000 }, providerCostMicros: { state: "available" as const, value: 60_000 }, status: "final" as const, reason: "reported_cost" as const, revision: 1, occurredAt: at, recordedAt: at };
    await g.meter.settleV2({ reservationId: h.reservation.id, receipt });
  };
  it("an answers call holds as class answers: its slot is on the answers row and the agent row is never written", async () => {
    const g = await world();
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    expect(await g.agentMeter.sourceStop(claims.iss, cid, "bedrock_byo", "answers", claims.pid)).toMatchObject({ routeClass: "answers", stopped: false, slots: 0 });
    expect(await g.agentMeter.sourceStop(claims.iss, cid, "bedrock_byo", "agent", claims.pid)).toBeUndefined();
  });
  it("an answers stop pauses answers in their own words (source_stopped), and the project's agent tasks still run", async () => {
    const g = await world();
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    await overage(g, "answers");
    const paused = await g.send({}, ANSWERS_PATHS[0], false);
    expectPaused(paused, "source_stopped");
    expect(paused.status).toBe(422);
    expect(ANSWERS_PAUSE_MESSAGES.source_stopped).not.toMatch(/monthly|limit is used up/iu);
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "source_stop_refused", iss: claims.iss, cid, pid: claims.pid, routeClass: "answers", stopClass: "answers", overageMicros: 60_000 - 2019 }));
    expect(g.logs).toContainEqual(expect.objectContaining({ event: "refused", code: "answers_paused", cap: "customer_source", route: "answers" }));
    // The agent route of the same project on the same own Bedrock is not stopped by it.
    expect((await call(g.deps, requestBody, mint())).status).toBe(200);
  });
  it("an old company-wide stop (operator clear only) pauses answers as source_held: no time is promised", async () => {
    const g = await world();
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    const held = { ok: false as const, reason: "overrun" as const, item: "customer_source_held" as const, held: false, stop: { source: "bedrock_byo" as const, routeClass: "answers" as const, stopId: "s:1", stoppedAt: now, cause: "unexpected_write" as const } };
    vi.spyOn(g.meter, "reserve").mockResolvedValueOnce(held);
    vi.spyOn(g.agentMeter, "reserve").mockResolvedValueOnce(held);
    const paused = await g.send({}, ANSWERS_PATHS[0], false);
    expectPaused(paused, "source_held");
    expect(ANSWERS_PAUSE_MESSAGES.source_held).not.toMatch(/24 hours|monthly/iu);
    expect(ANSWERS_PAUSE_MESSAGES.source_held).toMatch(/until Rovara's team clears it/u);
    // B5-HOLDS: a project's stop promises no time either; it names who ends it.
    expect(ANSWERS_PAUSE_MESSAGES.source_stopped).not.toMatch(/24 hours/u);
    expect(ANSWERS_PAUSE_MESSAGES.source_stopped).toMatch(/until a company owner or admin chooses Continue/u);
  });
  it("a live agent stop of the project still pauses its answers (as strict as before)", async () => {
    const g = await world();
    expect((await g.send({}, ANSWERS_PATHS[0], false)).status).toBe(200);
    await overage(g, "agent");
    expectPaused(await g.send({}, ANSWERS_PATHS[0], false), "source_stopped");
  });
});
