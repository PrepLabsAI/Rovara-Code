// C-DISCOVER: the five source adapters and the wiring of one company's own credentials. The promise is about WHOSE credential is used and what it may do: only the company in the call, only the fixed hosts, read-only
// Bedrock actions, never a key in a snapshot, and a role made before the lists existed still works (its own list stands in, with the words to update it). Fakes only: no key, no network.
import { describe, expect, it } from "vitest";
import { anthropicAdapter, bedrockAdapter, endpointAdapter, openAiAdapter, openRouterAdapter, type BedrockPortsForCompany } from "../../packages/model-gateway/src/reachable-models-sources.js";
import { reachableAdapters } from "../../packages/model-gateway/src/reachable-models-wiring.js";
import { refreshReachable } from "../../packages/model-gateway/src/reachable-models-refresh.js";
import { MemoryReachableStore } from "../../packages/model-gateway/src/reachable-models-store.js";
import { CatalogCallError, bedrockAvailability, bedrockControl, jsonFetcher, openRouterModelEndpoints, openRouterUserModels, type JsonFetch } from "../../packages/model-gateway/src/model-catalog-ports.js";
import type { LearningKeySource } from "../../packages/model-gateway/src/learning-route.js";
import { proposalInput } from "../../packages/gateway-client/src/reachable-models.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const A = `org_${"a".repeat(20)}`, B = `org_${"b".repeat(20)}`;
const ISS = "https://install.example/v1/auth";
// Keys are built at run time, so no key-shaped text sits in the source.
const KEY_A = ["sk", "abcdef", "123456"].join("-");
const KEY_B = ["sk", "uvwxyz", "654321"].join("-");
const GOOD = { ok: true, count: 3, label: "beta" };
const openaiTool = { status: 200, json: { choices: [{ message: { tool_calls: [{ function: { name: "probe_record", arguments: JSON.stringify(GOOD) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
const signal = new AbortController().signal;
// What Bedrock answers a probe, in the shape of the call (InvokeModel: Claude's own; Converse: any other maker's).
const answerFor = (path: string) => (path.endsWith("/invoke")
  ? { status: 200, json: { content: [{ type: "tool_use", name: "probe_record", input: GOOD }], usage: { input_tokens: 100, output_tokens: 20 } } }
  : { status: 200, json: { output: { message: { content: [{ toolUse: { name: "probe_record", input: GOOD } }] } }, usage: { inputTokens: 100, outputTokens: 20 } } });
const prices = { priceFor: (provider: string, model: string) => (model.startsWith("gpt") || model.includes("claude") || model.includes("nova") ? { inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000, cacheReadMicrosPerMTok: 200_000, cacheWrite5mMicrosPerMTok: 2_500_000 } : undefined) };

describe("key providers", () => {
  it("OpenAI: the key's models, each with the gateway's own list price, then checked with the same key", async () => {
    const sent: string[] = [];
    const adapter = openAiAdapter({ list: async () => ({ data: [{ id: "gpt-5.1" }, { id: "gpt-5.1-mini" }] }), chat: async (body) => { sent.push(body.toString("utf8")); return openaiTool; } }, prices);
    const read = await adapter.read(NOW, signal);
    expect(read).toMatchObject({ state: "ok" });
    expect(read.models[0]!.prices).toEqual({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 8_000_000, cacheReadMicrosPerMTok: 200_000, cacheWriteMicrosPerMTok: 2_500_000, basis: "list" });
    const request = adapter.probe!.request(read.models[0]!)!;
    expect((await adapter.probe!.send(read.models[0]!, request)).status).toBe(200);
    expect(sent[0]).toContain("probe_record");
  });
  it("a key that lists nothing usable says so in words; a model the price source does not know has no price (and is then never proposed)", async () => {
    expect(await openAiAdapter({ list: async () => ({ data: [] }), chat: async () => openaiTool }, prices).read(NOW, signal)).toMatchObject({ state: "needs_attention", reason: "no_models" });
    const read = await anthropicAdapter({ list: async () => ({ data: [{ id: "claude-new-5" }, { id: "claude-sonnet-5-5" }] }), messages: async () => openaiTool }, { priceFor: (_p, model) => (model === "claude-sonnet-5-5" ? { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } : undefined) }).read(NOW, signal);
    expect(read.models.find((m) => m.id === "claude-new-5")!.prices).toBeUndefined();
    expect(read.models.find((m) => m.id === "claude-sonnet-5-5")!.prices).toMatchObject({ inputMicrosPerMTok: 3_000_000 });
    expect(proposalInput({ models: read.models.map((m) => ({ ...m, toolUse: "passed", structuredOutput: "tool" })) }, NOW).dropped).toEqual([{ source: "anthropic", name: "claude-new-5", why: "no_price" }]);
  });
  it("a price the price source marks for operator review is not a price", async () => {
    const read = await openAiAdapter({ list: async () => ({ data: [{ id: "gpt-5.1" }] }), chat: async () => openaiTool }, { priceFor: () => ({ inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, operatorReview: true }) }).read(NOW, signal);
    expect(read.models[0]!.prices).toBeUndefined();
  });
});

describe("OpenRouter", () => {
  const row = (id: string, prompt: string) => ({ id, name: id, context_length: 300_000, pricing: { prompt, completion: "0.000015" }, architecture: { output_modalities: ["text"] }, supported_parameters: ["tools"] });
  it("takes the dearest provider's price from the endpoints, drops a model the key's settings leave no provider for, and reads only the first 24 dearest", async () => {
    const asked: string[] = [];
    const adapter = openRouterAdapter({
      user: async () => ({ data: [row("vend/dear", "0.000003"), row("vend/none", "0.000002"), row("vend/plain", "0.000001")] }),
      endpoints: async (id) => { asked.push(id); return id === "vend/none" ? { data: { endpoints: [] } } : { data: { endpoints: [{ pricing: { prompt: id === "vend/dear" ? "0.000005" : "0.000001", completion: "0.000015" }, supported_parameters: ["tools"] }] } }; },
      chat: async () => openaiTool,
    });
    const read = await adapter.read(NOW, signal);
    const byId = Object.fromEntries(read.models.map((m) => [m.id, m]));
    expect(byId["vend/dear"]!.prices).toMatchObject({ inputMicrosPerMTok: 5_000_000, basis: "endpoint_dearest" });
    expect(byId["vend/none"]!.availability).toMatchObject({ state: "unavailable", reason: "provider_settings" });
    expect(byId["vend/plain"]!.prices!.basis).toBe("endpoint_dearest");
    expect(asked.sort()).toEqual(["vend/dear", "vend/none", "vend/plain"]);
    const many = await openRouterAdapter({ user: async () => ({ data: Array.from({ length: 40 }, (_, i) => row(`vend/m${String(i)}`, "0.000003")) }), endpoints: async () => ({ data: { endpoints: [{ pricing: { prompt: "0.000003", completion: "0.000015" } }] } }), chat: async () => openaiTool }).read(NOW, signal);
    expect(many.models).toHaveLength(40);
  });
  it("an endpoint read that fails leaves the list price (never no price)", async () => {
    const read = await openRouterAdapter({ user: async () => ({ data: [row("vend/x", "0.000003")] }), endpoints: async () => { throw new Error("down"); }, chat: async () => openaiTool }).read(NOW, signal);
    expect(read.models[0]!.prices).toMatchObject({ inputMicrosPerMTok: 3_000_000, basis: "list" });
  });
  it("the per-key list and the endpoints go to openrouter.ai with the key as a bearer, and the model id cannot change the path", async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const http: JsonFetch = async (request) => { seen.push({ url: request.url, auth: request.headers.authorization }); return { status: 200, json: { data: [] } }; };
    await openRouterUserModels({ http, key: async () => KEY_A })();
    await openRouterModelEndpoints({ http, key: async () => KEY_A })("vend/model-1");
    expect(seen).toEqual([{ url: "https://openrouter.ai/api/v1/models/user", auth: `Bearer ${KEY_A}` }, { url: "https://openrouter.ai/api/v1/models/vend/model-1/endpoints", auth: `Bearer ${KEY_A}` }]);
    for (const bad of ["../../keys", "vend/model/extra", "vend/model?x=1", "vend", "/vend/model", "vend/mod el"]) await expect(openRouterModelEndpoints({ http, key: async () => KEY_A })(bad)).rejects.toThrow();
  });
});

describe("Amazon Bedrock with the company's own role", () => {
  const summary = (modelId: string, providerName: string, over: Record<string, unknown> = {}) => ({ modelId, providerName, modelName: modelId, outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" }, ...over });
  const ok = { agreementAvailability: { status: "AVAILABLE" }, authorizationStatus: "AUTHORIZED", entitlementAvailability: "AVAILABLE", regionAvailability: "AVAILABLE" };
  const ports = (over: Partial<BedrockPortsForCompany> = {}): BedrockPortsForCompany => ({
    region: "us-west-2", allowGlobal: false, roleIds: new Map([["us.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"], ["qwen.qwen3-coder-480b-a35b-v1:0", "qwen.qwen3-coder-480b-a35b-v1:0"]]),
    control: {
      models: async () => ({ modelSummaries: [summary("anthropic.claude-sonnet-5-5", "Anthropic", { inferenceTypesSupported: ["INFERENCE_PROFILE"] }), summary("qwen.qwen3-coder-480b-a35b-v1:0", "Qwen"), summary("amazon.nova-pro-v1:0", "Amazon")] }),
      profiles: async () => ({ inferenceProfileSummaries: [{ inferenceProfileId: "us.anthropic.claude-sonnet-5-5", status: "ACTIVE", type: "SYSTEM_DEFINED" }] }),
    },
    availability: async () => ok, invoke: async (path) => answerFor(path), ...over,
  });
  it("lists every maker's models the account has, says which the role allows, and prices them from the model's own list", async () => {
    const read = await bedrockAdapter(ports(), prices).read(NOW, signal);
    expect(read).toMatchObject({ state: "ok", region: "us-west-2" });
    const byId = Object.fromEntries(read.models.map((m) => [m.id, m]));
    expect(byId["us.anthropic.claude-sonnet-5-5"]).toMatchObject({ name: "claude-sonnet-5-5", availability: { state: "ready" }, prices: { basis: "list" } });
    expect(byId["qwen.qwen3-coder-480b-a35b-v1:0"]).toMatchObject({ availability: { state: "ready" } });
    expect(byId["amazon.nova-pro-v1:0"]!.availability).toMatchObject({ state: "unavailable", reason: "not_in_role" });
  });
  it("a model AWS says is not switched on carries the model-catalog words, never AWS's own text", async () => {
    const read = await bedrockAdapter(ports({ availability: async (id) => (id.startsWith("qwen") ? { ...ok, agreementAvailability: { status: "NOT_AVAILABLE", errorMessage: "AWS PRIVATE WORDS" } } : ok) }), prices).read(NOW, signal);
    const qwen = read.models.find((m) => m.id.startsWith("qwen"))!;
    expect(qwen.availability).toMatchObject({ state: "unavailable", reason: "not_switched_on" });
    expect(JSON.stringify(read)).not.toContain("AWS PRIVATE WORDS");
  });
  it("a role made before the lists existed keeps working: its own list stands in, the source says to update the role, and a real call settles each model", async () => {
    const denied = async () => { throw new CatalogCallError("access_denied", "http 403"); };
    const adapter = bedrockAdapter(ports({ control: { models: denied, profiles: denied } }), prices);
    const read = await adapter.read(NOW, signal);
    expect(read).toMatchObject({ state: "needs_attention", reason: "role_needs_update" });
    expect(read.models.map((m) => [m.name, m.availability.state])).toEqual([["claude-sonnet-5-5", "unchecked"], ["qwen.qwen3-coder-480b-a35b-v1:0", "unchecked"]]);
    // A real call through the role works: the model becomes ready (and proposable) without any list.
    const store = new MemoryReachableStore();
    const snap = await refreshReachable({ store, now: () => NOW, adapters: async () => [adapter] }, ISS, A);
    expect(snap.sources[0]).toMatchObject({ state: "needs_attention", reason: "role_needs_update" });
    expect(snap.sources[0]!.message).toContain("bedrock:ListFoundationModels");
    expect(snap.models.find((m) => m.name === "claude-sonnet-5-5")).toMatchObject({ availability: { state: "ready" }, toolUse: "passed" });
  });
  it("a role that lists but cannot check access is told to update, and its models stay unchecked until a call settles them", async () => {
    const read = await bedrockAdapter(ports({ availability: async () => { throw new CatalogCallError("access_denied", "http 403"); } }), prices).read(NOW, signal);
    expect(read).toMatchObject({ state: "needs_attention", reason: "role_needs_update" });
    expect(read.models.find((m) => m.id.startsWith("qwen"))!.availability.state).toBe("unchecked");
  });
  it("a model switched off in the account is marked by the real call too, with the model catalog words", async () => {
    const accessWords = { status: 403, json: { message: "You don't have access to the model with the specified model ID." } };
    const adapter = bedrockAdapter(ports({ invoke: async () => accessWords }), prices);
    const snap = await refreshReachable({ store: new MemoryReachableStore(), now: () => NOW, adapters: async () => [adapter] }, ISS, A);
    expect(snap.models.find((m) => m.name === "claude-sonnet-5-5")!.availability).toMatchObject({ state: "unavailable", reason: "not_switched_on" });
  });
  it("the control-plane calls are read-only GETs to the company's Region, signed with the company's session, and the model id cannot change the path", async () => {
    const seen: Array<{ method: string; url: string; auth: string }> = [];
    const http: JsonFetch = async (request) => { seen.push({ method: request.method, url: request.url, auth: request.headers.authorization ?? "" }); return { status: 200, json: { modelSummaries: [], inferenceProfileSummaries: [] } }; };
    const credentials = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real", sessionToken: "test-session" });
    const control = bedrockControl({ region: "eu-west-1", credentials, http, now: () => NOW });
    await control.models(); await control.profiles();
    await bedrockAvailability({ region: "eu-west-1", credentials, http, now: () => NOW })("amazon.nova-pro-v1:0");
    expect(seen.map((s) => [s.method, new URL(s.url).host, new URL(s.url).pathname])).toEqual([["GET", "bedrock.eu-west-1.amazonaws.com", "/foundation-models"], ["GET", "bedrock.eu-west-1.amazonaws.com", "/inference-profiles"], ["GET", "bedrock.eu-west-1.amazonaws.com", "/foundation-model-availability/amazon.nova-pro-v1%3A0"]]);
    expect(seen.every((s) => /^AWS4-HMAC-SHA256 /u.test(s.auth) && /bedrock\/aws4_request/u.test(s.auth))).toBe(true);
    for (const bad of ["../x", "amazon.nova/../x", "amazon.nova pro", "nodot", ""]) await expect(bedrockAvailability({ region: "eu-west-1", credentials, http })(bad)).rejects.toThrow();
  });
});

describe("a company's own endpoint", () => {
  it("prices each registered model by the endpoint ladder (its typed price first) and never offers a price nothing knew", async () => {
    const read = await endpointAdapter({
      models: [{ name: "typed", price: { inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 2_000_000 } }, { name: "mystery" }, { name: "listed" }],
      list: async () => new Map([["typed", {}], ["mystery", {}], ["listed", { input: 700_000, output: 2_800_000, maxOutputTokens: 32_000 }]]),
    }).read(NOW, signal);
    const byName = Object.fromEntries(read.models.map((m) => [m.name, m]));
    // An address with a typed price and no cache prices is held at the cautious cache rates (read at the input rate, write at twice it): never less than a call can cost.
    expect(byName.typed!.prices).toEqual({ inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 2_000_000, cacheReadMicrosPerMTok: 500_000, cacheWriteMicrosPerMTok: 1_000_000, basis: "typed" });
    expect(byName.mystery!.prices).toBeUndefined();
    expect(byName.listed).toMatchObject({ prices: { inputMicrosPerMTok: 700_000, outputMicrosPerMTok: 2_800_000, basis: "gateway" }, maxOutputTokens: 32_000 });
    expect(read.models.every((m) => m.availability.state === "ready")).toBe(true);
  });
  it("an endpoint whose list cannot be read leaves its models unchecked, not gone", async () => {
    const read = await endpointAdapter({ models: [{ name: "typed", price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 2 } }], list: async () => { throw new Error("down"); } }).read(NOW, signal);
    expect(read.models[0]!.availability.state).toBe("unchecked");
  });
});

describe("whose credential is used", () => {
  function keysFor(connected: Record<string, string[]>, opened: Array<[string, string]>): LearningKeySource {
    return {
      connected: async (_iss: string, cid: string, provider: string) => (connected[cid] ?? []).includes(provider),
      keyFor: async (_iss: string, cid: string, provider: string) => { opened.push([cid, provider]); return cid === A ? KEY_A : cid === B ? KEY_B : undefined; },
    };
  }
  it("builds adapters only for the sources THIS company connected, and opens only this company's keys", async () => {
    const opened: Array<[string, string]> = [];
    const seen: Array<{ url: string; auth: string | undefined; key: string | undefined }> = [];
    const http: JsonFetch = async (request) => { seen.push({ url: request.url, auth: request.headers.authorization, key: request.headers["x-api-key"] }); return { status: 200, json: { data: [{ id: "gpt-5.1" }] } }; };
    const adapters = await reachableAdapters({ keys: keysFor({ [A]: ["openai", "anthropic"], [B]: ["openrouter"] }, opened), http })(ISS, A);
    expect(adapters.map((a) => a.source)).toEqual(["openai", "anthropic"]);
    await adapters[0]!.read(NOW, signal); await adapters[1]!.read(NOW, signal);
    expect(opened.every(([cid]) => cid === A)).toBe(true);
    expect(seen.map((s) => new URL(s.url).host)).toEqual(["api.openai.com", "api.anthropic.com"]);
    expect(seen[0]!.auth).toBe(`Bearer ${KEY_A}`);
    expect(seen[1]!.key).toBe(KEY_A);
    expect(JSON.stringify(seen)).not.toContain(KEY_B);
  });
  it("a key that is gone between the connected check and the read is a refused key (the source reaches nothing), never another company's", async () => {
    const opened: Array<[string, string]> = [];
    const adapters = await reachableAdapters({ keys: { ...keysFor({ [A]: ["openai"] }, opened), keyFor: async () => undefined }, http: async () => ({ status: 200, json: {} }) })(ISS, A);
    const store = new MemoryReachableStore();
    const snap = await refreshReachable({ store, now: () => NOW, adapters: async () => adapters }, ISS, A);
    expect(snap.sources[0]).toMatchObject({ source: "openai", state: "failed", reason: "key_refused" });
  });
  it("the fixed hosts only: a key is never sent anywhere else", async () => {
    const fetched: string[] = [];
    const http = jsonFetcher((async (url: URL) => { fetched.push(String(url)); return new Response("{}"); }) as unknown as typeof fetch);
    await expect(http({ url: "https://evil.example/v1/models", method: "GET", headers: { authorization: `Bearer ${KEY_A}` } })).rejects.toThrow();
    await expect(http({ url: "http://api.openai.com/v1/models", method: "GET", headers: {} })).rejects.toThrow();
    expect(fetched).toEqual([]);
  });
});
