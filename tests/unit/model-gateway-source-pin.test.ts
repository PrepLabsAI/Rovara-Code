// SOURCE-PIN: a company's "Use AI from" choice holds for every call and every model. Code signs the sources the choice allows into the task token (`srcs`); the gateway considers only those sources, never falls
// back to another one, and answers `source_not_allowed` in plain words when none of them can serve the model. A token without `srcs` behaves exactly as before (the legacy line); a forged, widened or malformed list is
// refused; the offered list and the quote read the same list.
import { denyNetwork } from "./model-gateway-no-network.js";
beforeAll(denyNetwork);
import { createHash, randomUUID, sign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { AGENT_AI_SOURCES, type AgentAiSource, type AgentAiSourceReader, type RovaraAi } from "../../packages/model-gateway/src/agent-ai.js";
import type { CredentialSource } from "../../packages/model-gateway/src/aws.js";
import type { BedrockConnection } from "../../packages/model-gateway/src/bedrock-byo.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { StaticInstallRegistry } from "../../packages/model-gateway/src/installs.js";
import { createLearningRoutes, LEARNING_PATH, LEARNING_STEP, type LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { parseTaskClaims, AGENT_SOURCE_NAMES } from "../../packages/model-gateway/src/model-gateway-token.js";
import { answerOfferedModels, parseServiceClaimsFor, SERVICE_TOKEN_AUDIENCE, SERVICE_TOKEN_KIND, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE, ANTHROPIC_KEY_AGENT_MODELS, type OfferedModelsHandlerOptions } from "../../packages/model-gateway/src/offered-models.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
import { RATE_QUOTE_TOKEN_KIND } from "../../packages/model-gateway/src/rate-quote.js";
import { AGENT_KEY_MISSING, BYO_BEDROCK_NOT_CONNECTED, handleGateway, type GatewayDependencies } from "../../packages/model-gateway/src/server.js";
import { pinnedOrder, SOURCE_NOT_ALLOWED, sourceNotAllowed } from "../../packages/model-gateway/src/source-pin.js";
import { createSignedTokenVerifier } from "../../packages/model-gateway/src/token.js";
import { GATEWAY_AGENT_SOURCES, TaskTokenClaimsSchema, allowedAgentSources, parseTaskTokenClaims, DEFAULT_MODEL_RULES } from "@agentx/contracts";
import { answer, call, caps as baseCaps, claims, jwk, keys, kid, MemorySink, mint, now, requestBody, setup } from "./model-gateway-fixture.js";

const cidA = claims.cid;
const CLAUDE = "claude-sonnet-5-5";
const CLAUDE_BEDROCK_ID = "us.anthropic.claude-sonnet-5-5-v1:0";
// A model Rovara's AI serves through Bedrock that no company key and no own-Bedrock model list carries.
const NOVA = "us.amazon.nova-pro-v1:0";
const keyOf = (cid: string) => `customer-key-${cid}`;
const error = (sink: { text(): string }) => (JSON.parse(sink.text()) as { error: { type: string; message: string } }).error;
const body = (model = CLAUDE) => ({ ...requestBody, model });
const tokenFor = (srcs: unknown, changes: Record<string, unknown> = {}, model = CLAUDE) => mint({ mdl: [model], ...(srcs === undefined ? {} : { srcs }), ...changes });

class CompanyKeys implements LearningKeySource {
  connectedTo = new Set<string>();
  reads: string[] = [];
  fail = false;
  async connected(_iss: string, cid: string): Promise<boolean> { if (this.fail) throw new Error("store down"); return this.connectedTo.has(cid); }
  async keyFor(_iss: string, cid: string): Promise<string | undefined> { this.reads.push(cid); return keyOf(cid); }
  async resolveForCharge(iss: string, cid: string) {
    if (!this.connectedTo.has(cid)) return undefined;
    return { source: { kind: "company_key" as const, id: "src_own_anthropic", name: "Company key", provider: "anthropic", connectionRevision: "11111111-1111-4111-8111-111111111111" }, key: () => this.keyFor(iss, cid) };
  }
}
/** The company's saved order (Cloud's AGENT_AI row): its first choice and the sources after it. */
class Choices implements AgentAiSourceReader {
  readonly saved = new Map<string, { source: AgentAiSource; fallback: AgentAiSource[] }>();
  async sourceFor(cid: string): Promise<AgentAiSource | undefined> { return this.saved.get(cid)?.source; }
  async orderFor(cid: string) { return this.saved.get(cid); }
  set(cid: string, source: AgentAiSource, ...fallback: AgentAiSource[]): void { this.saved.set(cid, { source, fallback }); }
}
const conn = (cid: string): BedrockConnection => ({ scheme: "assume_role", roleArn: `arn:aws:iam::111111111111:role/RovaraBedrockInvoke-${cid}`, region: "us-west-2", models: { [CLAUDE]: CLAUDE_BEDROCK_ID }, allowGlobal: false });

function gateway(options: { install?: boolean } = {}) {
  const companyKeys = new CompanyKeys();
  const choices = new Choices();
  const bedrockConnected = new Set<string>();
  const rovaraSent: ProviderRequest[] = []; const keySent: ProviderRequest[] = []; const byoSent: ProviderRequest[] = []; const installKeyReads: string[] = []; const byoReads: string[] = [];
  const rovara: RovaraAi = { models: new Map([[CLAUDE, CLAUDE_BEDROCK_ID], [NOVA, NOVA]]), exempt: new Set(), transport: async (request) => { rovaraSent.push(request); return { status: 200, body: answer() }; } };
  const byo = {
    async connection(iss: string, cid: string) { byoReads.push(cid); return bedrockConnected.has(cid) ? { row: { iss, cid, owner: "_company", sourceId: "src_bedrock", versionId: "11111111-1111-4111-8111-111111111111" }, connection: conn(cid) } : undefined; },
    sessions: { credentials: async () => ({ ok: true as const, credentials: { accessKeyId: "ASIAEXAMPLE", secretAccessKey: "s", sessionToken: "t", expiresAt: Date.now() + 3_600_000 } }), forget: () => undefined },
    transport: (_region: string, credentials: CredentialSource): ProviderTransport => async (request) => { await credentials(); byoSent.push(request); return { status: 200, body: answer() }; },
  };
  const transport: ProviderTransport = async (request) => { keySent.push(request); return { status: 200, body: answer() }; };
  const base = setup({
    ...(options.install === true ? {} : { agentKeys: companyKeys, agentAi: { sources: choices, rovara, byo } }),
    keys: { keyFor: async (c) => { installKeyReads.push(c.cid); return "rovara-install-key"; } },
    transport,
    prices: { priceFor: () => ({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 }) },
  });
  return { ...base, companyKeys, choices, bedrockConnected, rovara, rovaraSent, keySent, byoSent, installKeyReads, byoReads };
}
type G = ReturnType<typeof gateway>;
const sources = (g: G) => g.logs.filter((e) => (e as { event?: string }).event === "agent_source");
const nothingSent = (g: G) => { expect(g.rovaraSent).toEqual([]); expect(g.keySent).toEqual([]); expect(g.byoSent).toEqual([]); expect(g.installKeyReads).toEqual([]); };
const run = (g: G, srcs: unknown, model = CLAUDE, changes: Record<string, unknown> = {}) => call(g.deps, body(model), tokenFor(srcs, changes, model));
const refusedAs = (sink: MemorySink, model: string) => { expect(sink.status).toBe(403); expect(error(sink)).toEqual({ type: SOURCE_NOT_ALLOWED, message: `This company's AI settings don't allow a source that serves ${model}.` }); };

describe("the shared word lists agree (the gateway client, Code's contracts and the gateway's own sources)", () => {
  it("names the same six sources everywhere", () => {
    expect([...AGENT_SOURCE_NAMES]).toEqual([...AGENT_AI_SOURCES]);
    expect([...GATEWAY_AGENT_SOURCES]).toEqual([...AGENT_AI_SOURCES]);
  });
  it("the claim is read the same by the gateway and by Code's schema, and an unknown, repeated or non-list `srcs` is refused by both", () => {
    const base = { ...claims, mdl: [CLAUDE] };
    for (const good of [[], ["anthropic_key"], ["rovara", "bedrock_byo"], [...AGENT_AI_SOURCES]]) {
      expect(parseTaskClaims({ ...base, srcs: good })?.srcs, JSON.stringify(good)).toEqual(good);
      expect(parseTaskTokenClaims({ ...base, srcs: good })?.srcs, JSON.stringify(good)).toEqual(good);
    }
    for (const bad of [["evil"], ["rovara", "rovara"], "rovara", { rovara: true }, [1], ["Rovara"], [...AGENT_AI_SOURCES, "rovara"], null]) {
      expect(parseTaskClaims({ ...base, srcs: bad }), JSON.stringify(bad)).toBeUndefined();
      expect(parseTaskTokenClaims({ ...base, srcs: bad }), JSON.stringify(bad)).toBeUndefined();
    }
    expect(parseTaskClaims(base)?.srcs).toBeUndefined();
    expect(Object.keys(TaskTokenClaimsSchema.shape)).toContain("srcs");
  });
  it("a reviewer grant may carry the list too", () => {
    const grant = { ...claims, mdl: [CLAUDE], stp: "second_review", exp: claims.iat + 120, reviewer: { kind: "second_review", slot: "second_review", ceilingUsd: 1 }, srcs: ["anthropic_key"] };
    expect(parseTaskClaims(grant)).toMatchObject({ srcs: ["anthropic_key"], reviewer: { kind: "second_review" } });
    expect(parseTaskTokenClaims(grant)).toMatchObject({ srcs: ["anthropic_key"] });
  });
});

describe("Code derives the list from the rules (one derivation)", () => {
  const setupOf = (sources: "all" | string[]) => ({ rules: { ...DEFAULT_MODEL_RULES, sources }, setup: {} as never });
  it("no saved setup: no list, the legacy behaviour; 'everything connected': no list; 'only <source>': exactly that source", () => {
    expect(allowedAgentSources({ ...DEFAULT_MODEL_RULES, sources: ["anthropic_key"] }, undefined)).toBeUndefined();
    expect(allowedAgentSources(setupOf("all").rules, setupOf("all").setup)).toBeUndefined();
    expect(allowedAgentSources(setupOf(["anthropic_key"]).rules, setupOf([]).setup)).toEqual(["anthropic_key"]);
    expect(allowedAgentSources(setupOf(["rovara", "bedrock_byo"]).rules, setupOf([]).setup)).toEqual(["rovara", "bedrock_byo"]);
  });
  it("a name the gateway has no source for is dropped, so a list of only such names allows none (it fails closed)", () => {
    expect(allowedAgentSources(setupOf(["gemini", "anthropic_key", "anthropic_key"]).rules, setupOf([]).setup)).toEqual(["anthropic_key"]);
    expect(allowedAgentSources(setupOf(["gemini"]).rules, setupOf([]).setup)).toEqual([]);
    expect(allowedAgentSources(setupOf([]).rules, setupOf([]).setup)).toEqual([]);
  });
});

describe("pinnedOrder", () => {
  it("no pin: the saved order as it is; a pin: the saved order cut to the allowed sources, else the allowed sources as signed; never anything else", () => {
    const saved = { source: "rovara" as const, via: "chosen" as const, fallback: ["anthropic_key" as const, "bedrock_byo" as const] };
    expect(pinnedOrder(saved, undefined)).toEqual(["rovara", "anthropic_key", "bedrock_byo"]);
    expect(pinnedOrder(saved, ["bedrock_byo", "anthropic_key"])).toEqual(["anthropic_key", "bedrock_byo"]);
    expect(pinnedOrder(saved, ["openai_key"])).toEqual(["openai_key"]);
    expect(pinnedOrder({ source: "rovara", via: "default" }, ["anthropic_key"])).toEqual(["anthropic_key"]);
    expect(pinnedOrder({ source: "anthropic_key", via: "own_key" }, ["bedrock_byo", "openai_key"])).toEqual(["bedrock_byo", "openai_key"]);
    expect(pinnedOrder(saved, [])).toEqual([]);
  });
});

describe("only the company's Anthropic key", () => {
  it("never reaches Rovara's AI, for a Claude model Rovara's AI also serves: the key serves it, whatever the saved order says first", async () => {
    for (const order of [["rovara"], ["rovara", "anthropic_key"], ["anthropic_key", "rovara"], ["bedrock_byo", "rovara"]] as const) {
      const g = gateway(); g.companyKeys.connectedTo.add(cidA); g.bedrockConnected.add(cidA);
      g.choices.set(cidA, order[0], ...order.slice(1));
      const sink = await run(g, ["anthropic_key"]);
      expect(sink.status, order.join()).toBe(200);
      expect(g.keySent.map((r) => r.key)).toEqual([keyOf(cidA)]);
      expect(g.rovaraSent).toEqual([]); expect(g.byoSent).toEqual([]); expect(g.byoReads).toEqual([]);
      expect(sources(g)).toEqual([{ event: "agent_source", company: cidA, source: "company_key", via: "chosen", pinned: true }]);
    }
  });
  it("before this, the same company with its key gone went to Rovara's AI on the default (the gap): pinned, it is refused with 'connect an AI key' and Rovara's AI is not touched", async () => {
    const open = gateway(); // no srcs: the legacy behaviour, exactly as before
    expect((await run(open, undefined)).status).toBe(200);
    expect(open.rovaraSent).toHaveLength(1);
    const g = gateway();
    const sink = await run(g, ["anthropic_key"]);
    expect(sink.status).toBe(AGENT_KEY_MISSING.status);
    expect(error(sink)).toEqual({ type: AGENT_KEY_MISSING.code, message: AGENT_KEY_MISSING.message });
    nothingSent(g);
  });
  it("a saved fallback to Rovara's AI is not taken when the key is not connected: no silent fallback", async () => {
    const g = gateway(); g.choices.set(cidA, "anthropic_key", "rovara");
    const sink = await run(g, ["anthropic_key"]);
    expect(error(sink).type).toBe(AGENT_KEY_MISSING.code);
    nothingSent(g);
    // Without the pin the saved fallback does move the call to Rovara's AI, as the company's order says (unchanged).
    const open = gateway(); open.choices.set(cidA, "anthropic_key", "rovara");
    expect((await run(open, undefined)).status).toBe(200);
    expect(open.rovaraSent).toHaveLength(1);
  });
  it("a model the key does not serve (a Bedrock id Rovara's AI serves) is refused as source_not_allowed, in plain words, and nothing is held or sent", async () => {
    const g = gateway(); g.companyKeys.connectedTo.add(cidA); g.choices.set(cidA, "rovara", "anthropic_key");
    const sink = await run(g, ["anthropic_key"], NOVA);
    refusedAs(sink, NOVA);
    nothingSent(g); expect(g.companyKeys.reads).toEqual([]);
    expect((await g.meter.read({ iss: claims.iss, cid: cidA, pid: claims.pid, tid: claims.tid, per: claims.per })).every((row) => row.committed === 0)).toBe(true);
    // The same call with no pin goes to Rovara's AI, which serves that model (the gap this closes).
    const open = gateway(); open.choices.set(cidA, "rovara", "anthropic_key");
    expect((await run(open, undefined, NOVA)).status).not.toBe(403);
    expect(open.rovaraSent).toHaveLength(1);
  });
  it("an allowed source that fails after the call was sent is not retried on another one", async () => {
    const g = gateway(); g.companyKeys.connectedTo.add(cidA); g.choices.set(cidA, "anthropic_key", "rovara");
    g.deps.transport = async (request) => { g.keySent.push(request); return { status: 500, body: (async function* () { yield Buffer.from("{}"); })() }; };
    const sink = await run(g, ["anthropic_key", "rovara"]);
    expect(sink.status).toBeGreaterThanOrEqual(500);
    expect(g.keySent).toHaveLength(1); expect(g.rovaraSent).toEqual([]);
  });
  it("a read that fails while an allowed source is looked up refuses the call (503), never moved to the next source", async () => {
    const g = gateway(); g.companyKeys.fail = true; g.choices.set(cidA, "anthropic_key", "rovara");
    const sink = await run(g, ["anthropic_key", "rovara"]);
    expect(sink.status).toBe(503);
    nothingSent(g);
  });
});

describe("only the company's own Bedrock", () => {
  it("never reaches a key: the Bedrock role serves the call whatever the saved order says, and no key is read", async () => {
    for (const order of [["anthropic_key"], ["anthropic_key", "rovara"], ["rovara", "bedrock_byo"]] as const) {
      const g = gateway(); g.companyKeys.connectedTo.add(cidA); g.bedrockConnected.add(cidA);
      g.choices.set(cidA, order[0], ...order.slice(1));
      const sink = await run(g, ["bedrock_byo"]);
      expect(sink.status, order.join()).toBe(200);
      expect(g.byoSent).toHaveLength(1);
      expect(g.keySent).toEqual([]); expect(g.rovaraSent).toEqual([]); expect(g.companyKeys.reads).toEqual([]); expect(g.installKeyReads).toEqual([]);
    }
  });
  it("with no Bedrock connected the call is refused (connect your Bedrock): the connected key and Rovara's AI are left alone", async () => {
    const g = gateway(); g.companyKeys.connectedTo.add(cidA); g.choices.set(cidA, "anthropic_key", "rovara");
    const sink = await run(g, ["bedrock_byo"]);
    expect(error(sink)).toEqual({ type: BYO_BEDROCK_NOT_CONNECTED.code, message: BYO_BEDROCK_NOT_CONNECTED.message });
    nothingSent(g); expect(g.companyKeys.reads).toEqual([]);
  });
  it("a model its connection does not name is source_not_allowed, not another source", async () => {
    const g = gateway(); g.bedrockConnected.add(cidA); g.choices.set(cidA, "rovara");
    refusedAs(await run(g, ["bedrock_byo"], NOVA), NOVA);
    nothingSent(g);
  });
});

describe("everything connected behaves as today", () => {
  it("a token with no list is admitted exactly as before: the saved order, then the default", async () => {
    const g = gateway(); g.companyKeys.connectedTo.add(cidA); g.choices.set(cidA, "anthropic_key", "rovara");
    expect((await run(g, undefined)).status).toBe(200);
    expect(g.keySent).toHaveLength(1);
    expect(sources(g)).toEqual([{ event: "agent_source", company: cidA, source: "company_key", via: "chosen" }]);
    const none = gateway();
    expect((await run(none, undefined)).status).toBe(200);
    expect(sources(none)).toEqual([{ event: "agent_source", company: cidA, source: "rovara", via: "default" }]);
  });
  it("a list naming every source keeps the saved order, fallbacks included", async () => {
    const g = gateway(); g.choices.set(cidA, "anthropic_key", "rovara");
    expect((await run(g, [...AGENT_AI_SOURCES])).status).toBe(200);
    expect(g.rovaraSent).toHaveLength(1); expect(g.keySent).toEqual([]);
    expect(sources(g)).toEqual([{ event: "agent_source", company: cidA, source: "rovara", via: "fallback", pinned: true }]);
  });
});

describe("a list that allows nothing, or only sources that cannot serve", () => {
  it("an empty list refuses every call: source_not_allowed", async () => {
    const g = gateway(); g.companyKeys.connectedTo.add(cidA);
    refusedAs(await run(g, []), CLAUDE);
    nothingSent(g); expect(g.companyKeys.reads).toEqual([]);
  });
  it("a list of sources this gateway has not switched on: the call is refused, never sent to Anthropic's key or Rovara's AI", async () => {
    const g = gateway(); g.choices.set(cidA, "rovara", "anthropic_key"); g.companyKeys.connectedTo.add(cidA);
    const sink = await run(g, ["openai_key", "openrouter_key"]);
    expect(sink.status).toBeGreaterThanOrEqual(400);
    expect(error(sink).type).not.toBe("");
    nothingSent(g);
  });
  it("two allowed sources: the first that serves the model takes it, the others stay unread", async () => {
    const g = gateway(); g.companyKeys.connectedTo.add(cidA);
    expect((await run(g, ["openai_key", "anthropic_key"])).status).toBe(200);
    expect(g.keySent.map((r) => r.key)).toEqual([keyOf(cidA)]); expect(g.rovaraSent).toEqual([]);
  });
});

describe("a forged, widened or malformed list is refused", () => {
  const forge = (change: (claims: Record<string, unknown>) => Record<string, unknown>, srcs: unknown = ["anthropic_key"]) => {
    const [header, payload, signature] = tokenFor(srcs).split(".");
    const edited = Buffer.from(JSON.stringify(change(JSON.parse(Buffer.from(payload!, "base64url").toString()) as Record<string, unknown>))).toString("base64url");
    return `${header}.${edited}.${signature}`;
  };
  it("a payload widened after signing (Rovara's AI added, or the list removed) fails its signature: nothing is sent", async () => {
    for (const change of [(c: Record<string, unknown>) => ({ ...c, srcs: ["anthropic_key", "rovara"] }), (c: Record<string, unknown>) => { const rest = { ...c }; delete rest.srcs; return rest; }]) {
      const g = gateway(); g.choices.set(cidA, "rovara");
      const sink = await call(g.deps, body(), forge(change));
      expect(sink.status).toBe(401);
      nothingSent(g);
    }
  });
  it("a list signed by a key the install does not publish is refused", async () => {
    const g = gateway();
    const input = [JSON.stringify({ alg: "RS256", typ: "rovara-task+jwt", kid: "unknown-key-id-xx" }), JSON.stringify({ ...claims, mdl: [CLAUDE], srcs: ["rovara"] })].map((v) => Buffer.from(v).toString("base64url")).join(".");
    const sink = await call(g.deps, body(), `${input}.${sign("RSA-SHA256", Buffer.from(input), keys.privateKey).toString("base64url")}`);
    expect(sink.status).toBe(401);
    nothingSent(g);
  });
  it.each([[["evil"]], [["rovara", "rovara"]], [["Rovara"]], ["rovara"], [{ rovara: true }], [null], [[...AGENT_AI_SOURCES, "rovara"]]])("a signed but malformed list (%j) is not a token: refused, nothing sent", async (srcs) => {
    const g = gateway(); g.choices.set(cidA, "rovara");
    const sink = await run(g, srcs === null ? undefined : srcs, CLAUDE, srcs === null ? { srcs: null } : {});
    expect(sink.status).toBe(401);
    nothingSent(g);
  });
});

describe("the install's own key (no company sources on this gateway)", () => {
  it("serves a call whose list allows an Anthropic key, and refuses one whose list leaves it out", async () => {
    const open = gateway({ install: true });
    expect((await run(open, ["anthropic_key"])).status).toBe(200);
    expect(open.keySent).toHaveLength(1);
    const shut = gateway({ install: true });
    refusedAs(await run(shut, ["rovara", "bedrock_byo"]), CLAUDE);
    expect(shut.keySent).toEqual([]); expect(shut.installKeyReads).toEqual([]);
    const legacy = gateway({ install: true });
    expect((await run(legacy, undefined)).status).toBe(200);
  });
});

describe("the refusal's words", () => {
  it("names the model in plain words and keeps a fixed code", () => {
    expect(sourceNotAllowed(["claude-sonnet-5-5"])).toEqual({ ok: false, status: 403, code: "source_not_allowed", message: "This company's AI settings don't allow a source that serves claude-sonnet-5-5." });
    expect(sourceNotAllowed(["a", "b"]).message).toBe("This company's AI settings don't allow a source that serves a, b.");
    expect(sourceNotAllowed(["x".repeat(400)]).message.length).toBeLessThan(220);
  });
});

// ---- the learning and answers routes (the same pin) ----
const BEDROCK_ID = CLAUDE_BEDROCK_ID;
function learningGateway() {
  const customer = new CompanyKeys(); const choices = new Choices();
  const ownSent: ProviderRequest[] = []; const rovaraSent: ProviderRequest[] = [];
  const agentMeter = new InMemoryMeter(() => now);
  const meter = new InMemoryMeter(() => now, undefined, undefined, { combineCompanyWith: agentMeter });
  const companyCaps = new FixedCapsSource({ ...baseCaps, companyMonth: 1_000_000_000 });
  const rovara: RovaraAi = { sourceId: "operator-source", models: new Map([[CLAUDE, BEDROCK_ID]]), exempt: new Set(), transport: async (request) => { rovaraSent.push(request); return { status: 200, body: answer() }; } };
  const transport: ProviderTransport = async (request) => { ownSent.push(request); return { status: 200, body: answer() }; };
  const routes = createLearningRoutes({ keys: customer, meter, companyCaps, modelLimits: { maxOutputTokens: () => 128_000 }, transport, transports: { openai: transport }, rovaraDefault: { ai: rovara, sources: choices }, lessons: { isOn: async () => true } });
  const price = { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000, cacheReadMicrosPerMTok: 1_000_000, cacheWrite5mMicrosPerMTok: 1_000_000, cacheWrite1hMicrosPerMTok: 1_000_000, priceVersion: 1, estimated: false };
  const base = setup({ meter: agentMeter, caps: companyCaps, learning: routes, prices: { priceFor: () => price, effectiveFor: () => price, quoteBasis: (provider: string) => ({ version: 1, hash: "a".repeat(64), model: provider === "anthropic" ? CLAUDE : BEDROCK_ID, fetchedAt: now }) }, chargeReceipts: { source: (_c, _m, resolved) => resolved } });
  return { ...base, customer, choices, ownSent, rovaraSent };
}
async function learn(deps: GatewayDependencies, srcs: unknown) {
  const sink = new MemorySink();
  const runPrice = { companyId: cidA, model: CLAUDE, provider: "bedrock", sourceId: "operator-source", connectionRevision: createHash("sha256").update(JSON.stringify([[CLAUDE, BEDROCK_ID]])).digest("hex"), catalogModel: BEDROCK_ID,
    snapshotHash: "a".repeat(64), snapshotVersion: 1, expiresAt: now + 60_000, inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 1 };
  await handleGateway(deps, { method: "POST", url: LEARNING_PATH, headers: { "content-type": "application/json", "x-api-key": mint({ stp: LEARNING_STEP, mdl: [CLAUDE], runPrice, ...(srcs === undefined ? {} : { srcs }) }) }, body: (async function* () { yield Buffer.from(JSON.stringify({ ...requestBody, model: CLAUDE })); })() }, sink);
  return sink;
}
describe("the learning route reads the same list", () => {
  it("no list: a company with no key defaults to Rovara's AI as today; the list leaves Rovara's AI out: the call is paused (no provider), nothing is sent", async () => {
    const open = learningGateway();
    expect((await learn(open.deps, undefined)).status).toBe(200);
    expect(open.rovaraSent).toHaveLength(1);
    const g = learningGateway();
    const sink = await learn(g.deps, ["anthropic_key"]);
    expect(sink.headers["x-rovara-lessons-pause"]).toBe("no_provider");
    expect(g.rovaraSent).toEqual([]); expect(g.ownSent).toEqual([]); expect(g.customer.reads).toEqual([]);
  });
  it("a list that allows Rovara's AI lets it serve; a saved order naming only a source the list leaves out does not move the call onto it", async () => {
    const g = learningGateway(); g.choices.set(cidA, "anthropic_key");
    expect((await learn(g.deps, ["rovara"])).status).toBe(200);
    expect(g.rovaraSent).toHaveLength(1);
    const own = learningGateway(); own.choices.set(cidA, "rovara"); own.customer.connectedTo.add(cidA);
    const sink = await learn(own.deps, ["anthropic_key"]);
    expect(own.rovaraSent).toEqual([]);
    expect(sink.headers["x-rovara-lessons-pause"]).toBeUndefined();
  });
});

// ---- the offered list (and so the reachable-model listing it feeds) ----
const secs = now / 1000;
function mintService(changes: Record<string, unknown> = {}, signWith = keys.privateKey): string {
  const claimsBody = { iss: claims.iss, aud: SERVICE_TOKEN_AUDIENCE, jti: randomUUID(), iat: secs, nbf: secs - 30, exp: secs + SERVICE_TOKEN_SECONDS, cid: cidA, ...changes };
  const input = [JSON.stringify({ alg: "RS256", typ: SERVICE_TOKEN_TYPE, kid }), JSON.stringify(claimsBody)].map((v) => Buffer.from(v).toString("base64url")).join(".");
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), signWith).toString("base64url")}`;
}
const verify = () => createSignedTokenVerifier({ registry: new StaticInstallRegistry([{ issuer: claims.iss, jwksUrl: `${claims.iss}/.well-known/jwks.json`, taskKids: [kid] }]), readJwks: async () => [jwk], now: () => now }, SERVICE_TOKEN_KIND);
function offeredOptions(order: { source: AgentAiSource; fallback: AgentAiSource[] } | undefined): OfferedModelsHandlerOptions {
  const choices = new Choices(); if (order !== undefined) choices.set(cidA, order.source, ...order.fallback);
  return { verify: verify(), sources: choices, rovara: { models: new Map([["claude-haiku-5-5", "us.anthropic.claude-haiku-5-5-v1:0"], [NOVA, NOVA]]) }, disabled: new Set(), now: () => now };
}
const get = (opts: OfferedModelsHandlerOptions, token: string) => answerOfferedModels(opts, { method: "GET", url: `/v1/service/companies/${cidA}/offered-models`, headers: { authorization: `Bearer ${token}` } });
const names = (answerBody: unknown) => (answerBody as { models: Array<{ model: string }> }).models.map((m) => m.model);

describe("the offered list lists only the allowed sources", () => {
  it("a company saved on Rovara's AI that allows only its Anthropic key is offered the key's models, none of Rovara's", async () => {
    const opts = offeredOptions({ source: "rovara", fallback: [] });
    const open = await get(opts, mintService());
    expect(names(open.body)).toEqual(["claude-haiku-5-5", NOVA]);
    const pinned = await get(opts, mintService({ srcs: ["anthropic_key"] }));
    expect(pinned.status).toBe(200);
    expect(names(pinned.body)).toEqual([...ANTHROPIC_KEY_AGENT_MODELS]);
    expect(names(pinned.body)).not.toContain(NOVA);
  });
  it("with no saved order the list is the allowed sources', not the default's (Rovara's AI)", async () => {
    const opts = offeredOptions(undefined);
    expect(names((await get(opts, mintService())).body)).toContain(NOVA);
    const pinned = await get(opts, mintService({ srcs: ["anthropic_key"] }));
    expect(names(pinned.body)).toEqual([...ANTHROPIC_KEY_AGENT_MODELS]);
  });
  it("a list naming Rovara's AI shows Rovara's models; an empty list shows nothing and says why", async () => {
    const opts = offeredOptions({ source: "anthropic_key", fallback: [] });
    expect(names((await get(opts, mintService({ srcs: ["rovara"] }))).body)).toEqual(["claude-haiku-5-5", NOVA]);
    const none = await get(opts, mintService({ srcs: [] }));
    expect(none.status).toBe(403);
    expect(none.body).toEqual({ error: { type: SOURCE_NOT_ALLOWED, message: "This company's AI settings don't allow any AI source." } });
  });
  it("a malformed, repeated or unsigned list is an unsigned call", async () => {
    const opts = offeredOptions({ source: "rovara", fallback: [] });
    for (const srcs of [["evil"], ["rovara", "rovara"], "rovara", null]) expect((await get(opts, mintService({ srcs }))).status, JSON.stringify(srcs)).toBe(401);
    const other = (await import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect((await get(opts, mintService({ srcs: ["rovara"] }, other.privateKey))).status).toBe(401);
  });
  it("only the two calls that pick a source may carry a list: every other service audience still takes exactly seven claims", () => {
    const seven = { iss: claims.iss, aud: "x", jti: randomUUID(), iat: secs, nbf: secs, exp: secs + 60, cid: cidA };
    expect(parseServiceClaimsFor(seven, "x")).toBeDefined();
    expect(parseServiceClaimsFor({ ...seven, srcs: ["rovara"] }, "x")).toBeUndefined();
    expect(parseServiceClaimsFor({ ...seven, srcs: ["rovara"] }, "x", { sources: true })).toBeDefined();
    expect(parseServiceClaimsFor({ ...seven, srcs: ["nope"] }, "x", { sources: true })).toBeUndefined();
    expect(parseServiceClaimsFor({ ...seven, extra: 1 }, "x", { sources: true })).toBeUndefined();
  });
  it("the rate quote's token reads the list the same way (and refuses a bad one)", () => {
    const quote = { iss: claims.iss, aud: "rovara-model-gateway-rate-quote", jti: randomUUID(), iat: secs, nbf: secs, exp: secs + 60, cid: cidA };
    expect(RATE_QUOTE_TOKEN_KIND.parse(quote)).toBeDefined();
    expect(RATE_QUOTE_TOKEN_KIND.parse({ ...quote, srcs: ["bedrock_byo"] })).toMatchObject({ srcs: ["bedrock_byo"] });
    expect(RATE_QUOTE_TOKEN_KIND.parse({ ...quote, srcs: ["evil"] })).toBeUndefined();
    expect(RATE_QUOTE_TOKEN_KIND.parse({ ...quote, srcs: ["rovara", "rovara"] })).toBeUndefined();
    expect(RATE_QUOTE_TOKEN_KIND.parse({ ...quote, extra: 1 })).toBeUndefined();
  });
});

describe("the gateway says it reads the list", () => {
  it("/healthz carries sourcePin: true beside taskLimit (Code signs the claim only where every gateway task says so)", async () => {
    const g = gateway();
    const sink = new MemorySink();
    await handleGateway(g.deps, { method: "GET", url: "/healthz", headers: {}, body: (async function* () {})() }, sink);
    expect(JSON.parse(sink.text())).toMatchObject({ ok: true, taskLimit: true, sourcePin: true });
  });
});
