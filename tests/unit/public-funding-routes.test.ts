import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { answer, MemorySink, mint, now, sse } from "./model-gateway-fixture.js";
import { geminiBody, productCall, productGateway, storeKit, streamPath } from "./model-gateway-product-fixture.js";
import { openRouterRows } from "./model-gateway-openrouter-rows.js";
import { type ProductKeySource } from "../../packages/model-gateway/src/product-route.js";
import { LEARNING_PATH, LEARNING_STEP, createLearningRoutes, type LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { FixedCapsSource } from "../../packages/model-gateway/src/caps.js";
import { InMemoryMeter } from "../../packages/model-gateway/src/meter.js";
import { handleGateway } from "../../packages/model-gateway/src/server.js";
import { publicFunding } from "../../packages/model-gateway/src/public-funding.js";
import type { Item } from "../../packages/model-gateway/src/dynamo.js";
import type { ProductProvider } from "../../packages/model-gateway/src/product-keys.js";
import type { ProviderRequest, ProviderTransport } from "../../packages/model-gateway/src/provider.js";
import { caps as agentCaps, setup } from "./model-gateway-fixture.js";
beforeAll(denyNetwork);

// S2-2: a public company that chose its own key (Anthropic, OpenAI, OpenRouter) must be served by the product and
// learning routes on that key, and on no other: the route names the real payer, and an unknown payer still refuses.
const cid = "org_inv1aaaaaaaaaaaaaaaa";
const at = "2026-12-24T00:00:00.000Z";
const KEY = `sk-${randomUUID().replaceAll("-", "")}`;
const hex = "a".repeat(64);
const chat = { model: "gpt-5-mini", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 100 };
const OPENAI = "/v1/product/openai/v1/chat/completions";
const OPENROUTER = "/v1/product/openrouter/api/v1/chat/completions";
const ANTHROPIC = "/v1/product/anthropic/v1/messages";
const caps = { taskMicros: 2_000_000, projectMonthMicros: 50_000_000 };

function funding(source: string | undefined) {
  const rows = new Map<string, Item>([
    ["PUBLIC_ACCESS", { companyId: cid, version: 1, githubUserId: 24, installationId: 52, state: "byok", at }],
    ["V1", { version: 1, runs: true }],
    ...(source === undefined ? [] : [["AGENT_AI", { companyId: cid, source, version: 1, updatedBy: hex, updatedAt: at }] as [string, Item]]),
  ]);
  return publicFunding({ async get(_table, key) { return rows.get(String(key.sk)); } }, "table", "meter");
}
const chatAnswer = (): AsyncIterable<Uint8Array> => (async function* () { yield Buffer.from(JSON.stringify({ id: "x", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })); })();
const anthropicAnswer = (): AsyncIterable<Uint8Array> => (async function* () {
  yield sse("message_start", { message: { usage: { input_tokens: 10, output_tokens: 0 } } });
  yield sse("message_delta", { usage: { output_tokens: 5 } });
  yield sse("message_stop");
})();

function productKeys(base: ProductKeySource, wired: ProductProvider[]): ProductKeySource {
  return {
    capsFor: (i, c, p) => base.capsFor(i, c, p),
    async resolve(i, c, p, provider) {
      return wired.includes(provider) ? { sourceId: `src_${provider}`, owner: p, provider, caps, versionId: "11111111-1111-4111-8111-111111111111" } : base.resolve(i, c, p, provider);
    },
    async useKey(i, c, resolution) { return wired.includes(resolution.provider) ? KEY : base.useKey(i, c, resolution); },
    async recordWarning() { /* nothing */ },
  };
}

async function product(source: string | undefined, wired: ProductProvider[] = ["openai", "openrouter", "anthropic"]) {
  const calls: ProviderRequest[] = [];
  const via = (body: () => AsyncIterable<Uint8Array>): ProviderTransport => async (request) => { calls.push(request); return { status: 200, body: body() }; };
  const transport = via(chatAnswer);
  const kit = storeKit();
  const openRouter = await openRouterRows([{ id: "openai/gpt-5-mini" }], { now });
  const g = await productGateway({
    kit, keys: productKeys(kit.store, wired), connect: false, modelLimits: { maxOutputTokens: () => 8192 },
    chatTransports: { openai: transport, openrouter: transport, anthropic: via(anthropicAnswer) }, openRouter,
    overrides: { publicFunding: funding(source), openRouter, chargeReceipts: { source: (_c: unknown, _m: unknown, resolved: unknown) => resolved as never } },
  });
  const send = (path: string, body: unknown) => productCall(g.deps, path, body, mint({ cid }));
  return { calls, send };
}
const claude = { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }], max_tokens: 50, stream: true };
const openrouterChat = { ...chat, model: "openai/gpt-5-mini" };
const refused = (sink: MemorySink) => { expect(sink.status).toBe(503); };

describe("a public company on its own key: product routes", () => {
  it.each([
    ["openai_key", OPENAI, chat],
    ["openrouter_key", OPENROUTER, openrouterChat],
    ["anthropic_key", ANTHROPIC, claude],
  ])("%s serves the matching wire and nothing is sent without it", async (source, path, body) => {
    const g = await product(source);
    const sink = await g.send(path, body);
    expect(sink.status, sink.text()).toBe(200);
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]!.key).toBe(KEY);
  });
  it("never moves a company from its chosen key to another provider's saved key", async () => {
    const g = await product("anthropic_key");
    refused(await g.send(OPENAI, chat));
    refused(await g.send(OPENROUTER, openrouterChat));
    expect(g.calls).toHaveLength(0);
  });
  it("refuses when no choice is on record, when the choice is Rovara's money, and when funding is absent", async () => {
    for (const source of [undefined, "rovara"]) {
      const g = await product(source);
      refused(await g.send(OPENAI, chat));
      expect(g.calls).toHaveLength(0);
    }
  });
  it("refuses a Gemini call: its payer is not one of the sources a company can choose", async () => {
    const calls: ProviderRequest[] = [];
    const kit = storeKit();
    const g = await productGateway({ kit, keys: productKeys(kit.store, ["gemini"]), connect: false, transport: async (request) => { calls.push(request); return { status: 200, body: chatAnswer() }; }, overrides: { publicFunding: funding("anthropic_key") } });
    refused(await productCall(g.deps, streamPath, geminiBody, mint({ cid })));
    expect(calls).toHaveLength(0);
  });
});

// The learning route: the company's own account of the provider.
class OwnKeys implements LearningKeySource {
  async connected(): Promise<boolean> { return true; }
  async keyFor(): Promise<string> { return KEY; }
}
let logs: unknown[] = [];
function learning(source: string | undefined) {
  const calls: ProviderRequest[] = [];
  const agentMeter = new InMemoryMeter(() => now);
  const meter = new InMemoryMeter(() => now, undefined, undefined, { combineCompanyWith: agentMeter });
  const companyCaps = new FixedCapsSource({ ...agentCaps, companyMonth: 1_000_000_000 });
  const lessons = { isOn: async () => true };
  const routes = createLearningRoutes({
    keys: new OwnKeys(), meter, companyCaps, lessons, modelLimits: { maxOutputTokens: () => 128_000 },
    transport: async (request) => { calls.push(request); return { status: 200, body: answer() }; },
  });
  const base = setup({ meter: agentMeter, caps: companyCaps, learning: routes, publicFunding: funding(source) });
  logs = base.logs;
  const send = async () => {
    const sink = new MemorySink();
    const bytes = Buffer.from(JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }], max_tokens: 10, stream: true }));
    await handleGateway(base.deps, { method: "POST", url: LEARNING_PATH, headers: { "content-type": "application/json", "x-api-key": mint({ stp: LEARNING_STEP, cid }) }, body: (async function* () { yield bytes; })() }, sink);
    return sink;
  };
  return { calls, send };
}

describe("a public company on its own key: learning route", () => {
  it("serves the company's own Anthropic key and only when that is its choice", async () => {
    const own = learning("anthropic_key");
    const sink = await own.send();
    expect(sink.status, sink.text() + JSON.stringify(logs)).toBe(200);
    expect(own.calls).toHaveLength(1);
    for (const other of [undefined, "rovara", "openai_key"]) {
      const g = learning(other);
      refused(await g.send());
      expect(g.calls).toHaveLength(0);
    }
  });
});
