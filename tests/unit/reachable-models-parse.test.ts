// C-DISCOVER: what each source's own list says a company can reach, read from realistic answers (fakes: no key, no network). A model is offered only as the company's own account allows it, with the words that tell a person what to do.
import { describe, expect, it } from "vitest";
import { anthropicReachable, bedrockAccessOf, bedrockCandidates, bedrockReachable, connectionNameFits, endpointReachable, makerKey, openAiReachable, openRouterEndpointFacts, openRouterReachable } from "../../packages/model-gateway/src/reachable-models-parse.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");

describe("makers", () => {
  it("two lists' spellings of one maker are one key", () => {
    expect(["Anthropic", "anthropic", "Meta", "meta-llama", "Mistral AI", "mistralai", "OpenAI", "x-ai", "xAI"].map(makerKey)).toEqual(["anthropic", "anthropic", "meta", "meta", "mistral", "mistral", "openai", "xai", "xai"]);
    expect(makerKey(undefined)).toBeUndefined();
    expect(makerKey("   ")).toBeUndefined();
  });
});

describe("key providers", () => {
  it("OpenAI: the agent families this key lists, nothing for audio, images, embeddings or dated snapshots", () => {
    const rows = openAiReachable({ data: [{ id: "gpt-5.1", created: 1 }, { id: "gpt-5.1-mini" }, { id: "gpt-4o-audio-preview" }, { id: "text-embedding-3-large" }, { id: "gpt-5.1-2026-01-01" }, { id: "o4-mini" }] });
    expect(rows.map((r) => r.id)).toEqual(["gpt-5.1", "gpt-5.1-mini", "o4-mini"]);
    expect(rows.every((r) => r.source === "openai" && r.availability.state === "ready" && r.toolUse === "unchecked" && r.structuredOutput === "unchecked" && r.maker === "openai")).toBe(true);
  });
  it("Anthropic: the claude models this key lists, with the key's own names", () => {
    const rows = anthropicReachable({ data: [{ id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", created_at: "2026-03-01T00:00:00Z" }, { id: "not-claude" }] });
    expect(rows.map((r) => [r.id, r.displayName, r.maker])).toEqual([["claude-sonnet-5-5", "Claude Sonnet 5.5", "anthropic"]]);
  });
  it("an answer that is not a list is no models, never an error", () => {
    expect(openAiReachable(null)).toEqual([]);
    expect(anthropicReachable({ data: "x" })).toEqual([]);
  });
});

const orRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, context_length: 400_000, pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" }, top_provider: { max_completion_tokens: 64_000 },
  architecture: { output_modalities: ["text"] }, supported_parameters: ["tools", "structured_outputs"], ...over,
});
describe("OpenRouter", () => {
  it("the per-key list: priced text models with the list's own prices, the maker from the id, and the facts the list gives (tools, structured output)", () => {
    const { models } = openRouterReachable({ data: [orRow("anthropic/claude-sonnet-5.5"), orRow("qwen/qwen3-coder", { supported_parameters: ["tools"] }), orRow("acme/no-tools", { supported_parameters: ["max_tokens"] }), orRow("acme/images", { architecture: { output_modalities: ["image"] } }), orRow("acme/free", { pricing: { prompt: "0", completion: "0" } }), orRow("acme/model:free")] }, NOW);
    expect(models.map((m) => m.id)).toEqual(["anthropic/claude-sonnet-5.5", "qwen/qwen3-coder"]);
    const sonnet = models[0]!;
    expect(sonnet).toMatchObject({ source: "openrouter", maker: "anthropic", contextTokens: 400_000, maxOutputTokens: 64_000, structuredOutput: "strict", toolUse: "unchecked", prices: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, cacheReadMicrosPerMTok: 300_000, basis: "list" } });
    // A model whose list entry names no tools is never offered (the catalog's own rule), and one that names tools is still to be checked.
    expect(models[1]).toMatchObject({ toolUse: "unchecked", structuredOutput: "unchecked" });
  });
  it("endpoints: the dearest provider's price of each class, whether a provider lists tools, and how many providers there are", () => {
    const facts = openRouterEndpointFacts({ data: { endpoints: [
      { pricing: { prompt: "0.000003", completion: "0.000015" }, supported_parameters: ["tools"] },
      { pricing: { prompt: "0.000004", completion: "0.000012", input_cache_read: "0.0000004" }, supported_parameters: [] },
    ] } });
    expect(facts).toMatchObject({ tools: true, endpoints: 2, prices: { inputMicrosPerMTok: 4_000_000, outputMicrosPerMTok: 15_000_000, cacheReadMicrosPerMTok: 400_000, basis: "endpoint_dearest" } });
    expect(openRouterEndpointFacts({ data: { endpoints: [] } })).toEqual({ tools: false, endpoints: 0 });
    expect(openRouterEndpointFacts({ data: {} })).toBeUndefined();
  });
});

const summary = (modelId: string, over: Record<string, unknown> = {}) => ({ modelId, providerName: modelId.split(".")[0], modelName: modelId, outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" }, ...over });
const profile = (id: string) => ({ inferenceProfileId: id, status: "ACTIVE", type: "SYSTEM_DEFINED", inferenceProfileName: `US ${id}` });
const MODELS = { modelSummaries: [
  summary("anthropic.claude-sonnet-5-5", { providerName: "Anthropic", modelName: "Claude Sonnet 5.5", inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
  summary("qwen.qwen3-coder-480b-a35b-v1:0", { providerName: "Qwen", modelName: "Qwen3 Coder 480B" }),
  summary("amazon.nova-pro-v1:0", { providerName: "Amazon", inferenceTypesSupported: ["ON_DEMAND", "INFERENCE_PROFILE"] }),
  summary("openai.gpt-oss-120b-1:0", { providerName: "OpenAI", modelLifecycle: { status: "LEGACY", endOfLifeTime: "2027-02-01T00:00:00Z" } }),
  summary("amazon.titan-embed-text-v2:0", { outputModalities: ["EMBEDDING"] }),
  summary("amazon.nova-canvas-v1:0", { outputModalities: ["IMAGE"] }),
  summary("meta.llama-global-only-v1:0", { providerName: "Meta", inferenceTypesSupported: ["INFERENCE_PROFILE"] }),
  summary("old.retired-v1:0", { modelLifecycle: { status: "EOL" } }),
] };
const PROFILES = { inferenceProfileSummaries: [profile("us.anthropic.claude-sonnet-5-5"), profile("us.amazon.nova-pro-v1:0"), profile("global.meta.llama-global-only-v1:0"), { ...profile("us.amazon.nova-lite-v1:0"), status: "INACTIVE" }] };

describe("Amazon Bedrock", () => {
  it("lists every maker's text model the account has, not only Claude, with the id a call uses in the company's Region", () => {
    const found = bedrockCandidates(MODELS, PROFILES, "us-west-2", false);
    expect(found.map((c) => [c.foundationId, c.routes, c.globalOnly])).toEqual([
      ["amazon.nova-pro-v1:0", ["us.amazon.nova-pro-v1:0", "amazon.nova-pro-v1:0"], false],
      ["anthropic.claude-sonnet-5-5", ["us.anthropic.claude-sonnet-5-5"], false],
      ["meta.llama-global-only-v1:0", [], true],
      ["openai.gpt-oss-120b-1:0", ["openai.gpt-oss-120b-1:0"], false],
      ["qwen.qwen3-coder-480b-a35b-v1:0", ["qwen.qwen3-coder-480b-a35b-v1:0"], false],
    ]);
    expect(found.find((c) => c.foundationId.startsWith("openai"))).toMatchObject({ retiring: true, shutsDownAt: Date.parse("2027-02-01T00:00:00Z"), maker: "openai" });
  });
  it("a model reached only through a global profile is offered only when the connection allows global routing", () => {
    const allowed = bedrockCandidates(MODELS, PROFILES, "us-west-2", true).find((c) => c.foundationId.startsWith("meta"));
    expect(allowed).toMatchObject({ routes: ["global.meta.llama-global-only-v1:0"], globalOnly: false });
  });
  it("reads GetFoundationModelAvailability's words and nothing else", () => {
    const ok = { agreementAvailability: { status: "AVAILABLE" }, authorizationStatus: "AUTHORIZED", entitlementAvailability: "AVAILABLE", regionAvailability: "AVAILABLE" };
    expect(bedrockAccessOf(ok)).toEqual({ ready: true });
    expect(bedrockAccessOf({ ...ok, regionAvailability: "NOT_AVAILABLE" })).toEqual({ ready: false, reason: "not_in_region" });
    expect(bedrockAccessOf({ ...ok, authorizationStatus: "NOT_AUTHORIZED" })).toEqual({ ready: false, reason: "blocked_by_account" });
    expect(bedrockAccessOf({ ...ok, entitlementAvailability: "NOT_AVAILABLE" })).toEqual({ ready: false, reason: "limited_access" });
    expect(bedrockAccessOf({ ...ok, agreementAvailability: { status: "PENDING", errorMessage: "secret provider words" } })).toEqual({ ready: false, reason: "not_switched_on" });
    expect(bedrockAccessOf({ ...ok, agreementAvailability: { status: "ERROR" } })).toEqual({ ready: false, reason: "needs_account_setting" });
    expect(bedrockAccessOf({})).toEqual({ unknown: true });
    expect(bedrockAccessOf("x")).toEqual({ unknown: true });
  });
  it("a model is ready only when the account has it AND the role allows it; the rest say why, in words a person can act on", () => {
    const candidates = bedrockCandidates(MODELS, PROFILES, "us-west-2", false);
    const access = new Map([
      ["anthropic.claude-sonnet-5-5", { ready: true } as const],
      ["qwen.qwen3-coder-480b-a35b-v1:0", { ready: false, reason: "not_switched_on" } as const],
      ["amazon.nova-pro-v1:0", { ready: true } as const],
    ]);
    // The role allows Claude (under the connection's own name) and Nova Pro, not the others.
    const roleIds = new Map([["us.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5"], ["us.amazon.nova-pro-v1:0", "us.amazon.nova-pro-v1:0"]]);
    const rows = bedrockReachable({ candidates, access, roleIds, region: "us-west-2" });
    const byId = Object.fromEntries(rows.map((r) => [r.identity, r]));
    expect(rows.find((r) => r.id === "us.anthropic.claude-sonnet-5-5")).toMatchObject({ name: "claude-sonnet-5-5", availability: { state: "ready" }, routing: "us", maker: "anthropic" });
    expect(rows.find((r) => r.id === "us.amazon.nova-pro-v1:0")).toMatchObject({ name: "us.amazon.nova-pro-v1:0", availability: { state: "ready" } });
    const qwen = rows.find((r) => r.id === "qwen.qwen3-coder-480b-a35b-v1:0")!;
    // Not switched on in the account beats "the role does not allow it": the admin's first step is the catalog.
    expect(qwen.availability).toMatchObject({ state: "unavailable", reason: "not_switched_on" });
    expect(qwen.availability.message).toMatch(/Amazon Bedrock model catalog/u);
    expect(rows.find((r) => r.id === "openai.gpt-oss-120b-1:0")!.availability).toMatchObject({ state: "unavailable", reason: "not_in_role" });
    expect(Object.values(byId).find((r) => r.id.includes("llama"))!.availability).toMatchObject({ state: "unavailable", reason: "not_in_region" });
  });
  it("with no role list known, access that was checked stands and an unchecked one stays unchecked (never ready by guess)", () => {
    const candidates = bedrockCandidates(MODELS, PROFILES, "us-west-2", false);
    const rows = bedrockReachable({ candidates, access: new Map([["anthropic.claude-sonnet-5-5", { ready: true }]]), roleIds: undefined, region: "us-west-2" });
    expect(rows.find((r) => r.id === "us.anthropic.claude-sonnet-5-5")!.availability.state).toBe("ready");
    expect(rows.find((r) => r.id === "qwen.qwen3-coder-480b-a35b-v1:0")!.availability.state).toBe("unchecked");
  });
  it("the connection's own name for an id is one the route accepts: a Claude name for the same model, any other maker's by its id", () => {
    expect(connectionNameFits("claude-sonnet-5-5", "us.anthropic.claude-sonnet-5-5")).toBe(true);
    expect(connectionNameFits("claude-haiku-4-5", "us.anthropic.claude-sonnet-5-5")).toBe(false);
    expect(connectionNameFits("us.amazon.nova-pro-v1:0", "us.amazon.nova-pro-v1:0")).toBe(true);
    expect(connectionNameFits("nova", "us.amazon.nova-pro-v1:0")).toBe(false);
  });
});

describe("a company's own endpoint", () => {
  const price = { inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 2_000_000, basis: "typed" as const };
  it("registered models the endpoint lists are ready; ones its list leaves out are unavailable; no readable list leaves them unchecked", () => {
    const registered = [{ name: "house-coder", prices: price }, { name: "gone-model" }];
    expect(endpointReachable({ registered, listed: new Set(["house-coder"]) }).map((r) => [r.name, r.availability.state, r.availability.reason])).toEqual([["house-coder", "ready", undefined], ["gone-model", "unavailable", "key_cannot_use"]]);
    expect(endpointReachable({ registered, listed: undefined }).map((r) => r.availability.state)).toEqual(["unchecked", "unchecked"]);
    expect(endpointReachable({ registered, listed: new Set(["house-coder"]) })[0]).toMatchObject({ source: "endpoint", prices: price, toolUse: "unchecked" });
  });
});
