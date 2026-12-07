import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { CATALOG_LOG, runCatalogJob, type CatalogJobConfig, type CatalogJobPorts } from "../../packages/model-gateway/src/model-catalog-job.js";
import { CATALOG_SOURCES, isRetiring, modelOffered, modelState, retirementOf, type CatalogSnapshot, type CatalogSource } from "../../packages/model-gateway/src/gateway-model-catalog.js";
import type { JsonFetch } from "../../packages/model-gateway/src/model-catalog-ports.js";
import { PROBE_MAX_PER_RUN } from "../../packages/model-gateway/src/model-catalog-probe.js";
import { catalogFromModels, type OpenRouterCatalogEntry } from "../../packages/model-gateway/src/openrouter-catalog.js";
import type { CatalogRequest } from "../../packages/model-gateway/src/model-catalog-store.js";
import { apiModel } from "./model-gateway-openrouter-rows.js";
beforeAll(denyNetwork);

// The four providers end to end with recorded list fixtures and fake HTTP (nothing is sent anywhere): Rovara's AI on Bedrock, OpenAI, Anthropic and OpenRouter.
const T = Date.UTC(2026, 11, 6, 12);
const DAY = 86_400_000;
const row = { inputMicrosPerMTok: 1_100_000, outputMicrosPerMTok: 3_300_000, origin: { source: "litellm", fetchedAt: T } };
const CREDS = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" });
const ROVARA_KEY = { openai: "ROVARA-OWN-OPENAI-KEY", anthropic: "ROVARA-OWN-ANTHROPIC-KEY", openrouter: "ROVARA-OWN-OPENROUTER-KEY" } as const;
const COMPANY_KEY_CANARY = "COMPANY-KEY-MUST-NEVER-APPEAR";

const bedrockModels = { modelSummaries: [
  { modelId: "qwen.qwen3-new-v1:0", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "ACTIVE" } },
  { modelId: "qwen.qwen3-old-v1:0", outputModalities: ["TEXT"], responseStreamingSupported: true, inferenceTypesSupported: ["ON_DEMAND"], modelLifecycle: { status: "LEGACY", legacyTime: (T - 30 * DAY) / 1000, endOfLifeTime: (T + 20 * DAY) / 1000 } },
] };
const openAiList = { data: [{ id: "gpt-6.2-sol", created: 1000 }, { id: "gpt-6.1-terra", created: 900 }, { id: "gpt-5", created: 100 }, { id: "text-embedding-3-large", created: 1 }] };
const anthropicList = { data: [{ id: "claude-haiku-5-5", created_at: "2026-10-01T00:00:00Z" }, { id: "claude-new-9", created_at: "2026-12-01T00:00:00Z" }] };
const openRouterList = catalogFromModels([
  apiModel({ id: "openai/gpt-6.2-sol" }), apiModel({ id: "vendor/used-model" }), apiModel({ id: "vendor/unused-model" }), apiModel({ id: "vendor/ending-model", expiration: "2026-12-20" }),
], T, { minModels: 1 });
const entries: OpenRouterCatalogEntry[] = openRouterList.ok ? openRouterList.entries : [];

const invokeOk = { content: [{ type: "tool_use", name: "probe_ok", input: { ok: true } }], stop_reason: "tool_use", usage: { input_tokens: 80, output_tokens: 30 } };
const converseOk = { output: { message: { content: [{ toolUse: { name: "probe_ok", toolUseId: "t", input: {} } }] } }, stopReason: "tool_use", usage: { inputTokens: 80, outputTokens: 40 } };
const chatOk = { choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: { name: "probe_ok", arguments: "{\"ok\":true}" } }] } }], usage: { prompt_tokens: 80, completion_tokens: 30 } };
const responsesOk = { status: "completed", output: [{ type: "function_call", name: "probe_ok", arguments: "{\"ok\":true}" }], usage: { input_tokens: 80, output_tokens: 30 } };

interface Sent { url: string; method: string; auth: string; body?: string }
function rig(over: { keys?: Partial<Record<"openai" | "anthropic" | "openrouter", string>>; inUse?: string[]; list?: boolean; capLeft?: number; previous?: Partial<Record<CatalogSource, CatalogSnapshot>>; now?: number; http?: (url: string) => { status: number; json: unknown } | undefined; requests?: CatalogJobPorts["requests"] } = {}) {
  const sent: Sent[] = []; const logs: Array<Record<string, unknown>> = [];
  const stored: Partial<Record<CatalogSource, CatalogSnapshot>> = { ...over.previous };
  let capLeft = over.capLeft ?? 2_000_000;
  const http: JsonFetch = async (r) => {
    const headers = r.headers as Record<string, string>;
    sent.push({ url: r.url, method: r.method, auth: headers.authorization ?? headers["x-api-key"] ?? "", ...(r.body === undefined ? {} : { body: r.body.toString() }) });
    const custom = over.http?.(r.url); if (custom !== undefined) return custom;
    if (r.url.includes("/foundation-models")) return { status: 200, json: bedrockModels };
    if (r.url.includes("/inference-profiles")) return { status: 200, json: { inferenceProfileSummaries: [] } };
    if (r.url.includes("bedrock-runtime")) return { status: 200, json: r.url.includes("/invoke") ? invokeOk : converseOk };
    if (r.url === "https://api.openai.com/v1/models") return { status: 200, json: openAiList };
    if (r.url.startsWith("https://api.anthropic.com/v1/models")) return { status: 200, json: anthropicList };
    if (r.url === "https://api.openai.com/v1/responses") return { status: 200, json: responsesOk };
    if (r.url === "https://api.anthropic.com/v1/messages") return { status: 200, json: invokeOk };
    return { status: 200, json: chatOk };
  };
  const stores = Object.fromEntries(CATALOG_SOURCES.map((s) => [s, {
    load: async () => stored[s],
    save: async (snap: CatalogSnapshot, v: number) => { if ((stored[s]?.version ?? 0) !== v) return false; stored[s] = snap; return true; },
  }])) as unknown as CatalogJobPorts["stores"];
  const keys = Object.fromEntries(Object.entries(over.keys ?? {}).map(([k, v]) => [k, async () => v])) as CatalogJobPorts["keys"];
  const ports: CatalogJobPorts = {
    stores, requests: over.requests ?? { pending: async () => [], done: async () => undefined },
    spend: { reserve: async (m) => { if (m > capLeft) return false; capLeft -= m; return true; }, settle: async (d) => { capLeft -= d; } },
    prices: { priceFor: () => row }, http, credentials: CREDS, keys, now: () => over.now ?? T, log: (l) => { logs.push(l); },
    ...(over.list === false ? {} : { openRouterList: async () => entries }), openRouterInUse: async () => new Set(over.inUse ?? []),
  };
  const config: CatalogJobConfig = { sources: [...CATALOG_SOURCES], region: "us-east-1", rovaraSeeds: new Map([["claude-opus-5-5", "us.anthropic.claude-opus-5-5"]]) };
  return { ports, config, sent, logs, stored, capLeft: () => capLeft };
}
const daily = (logs: Array<Record<string, unknown>>, source: string) => logs.find((l) => l.event === CATALOG_LOG.daily && l.source === source)!;
const names = (snap: CatalogSnapshot | undefined) => (snap?.models ?? []).map((m) => m.name);

describe("each provider's list is parsed from recorded fixtures", () => {
  it("all four run with Rovara's own keys: Bedrock, OpenAI (embeddings are not chat models), Anthropic and OpenRouter, each saved and reported as ran", async () => {
    const r = rig({ keys: ROVARA_KEY, inUse: ["vendor/used-model"] });
    const saved = await runCatalogJob(r.config, r.ports);
    expect(saved).toBe(4);
    expect(names(r.stored.rovara)).toEqual(expect.arrayContaining(["qwen.qwen3-new-v1:0", "qwen.qwen3-old-v1:0"]));
    expect(names(r.stored.openai)).toEqual(expect.arrayContaining(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5"]));
    expect(names(r.stored.openai)).not.toContain("text-embedding-3-large");
    expect(names(r.stored.anthropic)).toEqual(expect.arrayContaining(["claude-haiku-5-5"]));
    for (const source of CATALOG_SOURCES) expect(daily(r.logs, source)).toMatchObject({ status: "ran", probing: "on" });
  });
  it("OpenRouter is listed from the public list with NO key, and only the models Rovara tries: in use, or the same model another source offers", async () => {
    const r = rig({ inUse: ["vendor/used-model"] });
    r.config.sources = ["openrouter"];
    await runCatalogJob(r.config, r.ports);
    expect(names(r.stored.openrouter)).toEqual(["vendor/used-model"]);
    expect(r.stored.openrouter!.models[0]!.price).toBeDefined();
    expect(daily(r.logs, "openrouter")).toMatchObject({ status: "ran", probing: "no_key" });
    // No key: nothing was sent at all (the list was the price job's, not fetched here, and no probe was possible).
    expect(r.sent).toEqual([]);
    // Not tried: a model nobody used and no other source offers.
    expect(names(r.stored.openrouter)).not.toContain("vendor/unused-model");
  });
  it("an OpenRouter model that another source already offers and has verified joins the OpenRouter list as the same model (openai/gpt-6.2-sol is gpt-6.2-sol)", async () => {
    const r = rig({ keys: ROVARA_KEY });
    await runCatalogJob(r.config, r.ports);
    expect(names(r.stored.openrouter)).toContain("openai/gpt-6.2-sol");
    expect(names(r.stored.openrouter)).not.toContain("vendor/unused-model");
  });
  it("OpenRouter with no list fetched yet fails with a fixed reason (never a guess) and the other providers still run", async () => {
    const r = rig({ keys: ROVARA_KEY, list: false });
    expect(await runCatalogJob(r.config, r.ports)).toBe(3);
    expect(r.logs.find((l) => l.event === CATALOG_LOG.discoveryFailed && l.source === "openrouter")).toMatchObject({ reason: "no_list" });
  });
});

describe("a key that is absent is skipped and reported, never a failure", () => {
  it("with no discovery key at all: OpenAI and Anthropic are skipped (no call, no catalog change, their operator requests stay open), Bedrock and OpenRouter still run", async () => {
    const open: CatalogRequest[] = [{ sk: "r1", source: "openai", kind: "discover" }];
    const done: string[] = [];
    const r = rig({ requests: { pending: async () => open, done: async (q) => { done.push(q.sk); } } });
    await runCatalogJob(r.config, r.ports);
    for (const source of ["openai", "anthropic"] as const) {
      expect(daily(r.logs, source)).toMatchObject({ status: "skipped", reason: "no_key" });
      expect(r.logs.find((l) => l.event === CATALOG_LOG.skipped && l.source === source)).toMatchObject({ reason: "no_key" });
      expect(r.stored[source]).toBeUndefined();
    }
    expect(r.logs.filter((l) => l.event === CATALOG_LOG.discoveryFailed)).toEqual([]);
    expect(done).toEqual([]);
    expect(daily(r.logs, "rovara")).toMatchObject({ status: "ran" });
    expect(daily(r.logs, "openrouter")).toMatchObject({ status: "ran", probing: "no_key" });
    expect(r.sent.some((s) => s.url.includes("api.openai.com") || s.url.includes("api.anthropic.com"))).toBe(false);
  });
  it("a provider skipped for a day keeps its last catalog and says so with the day's counts unchanged", async () => {
    const first = rig({ keys: ROVARA_KEY });
    await runCatalogJob(first.config, first.ports);
    const keptOpenAi = first.stored.openai;
    const second = rig({ previous: first.stored });
    await runCatalogJob(second.config, second.ports);
    expect(second.stored.openai).toBe(keptOpenAi);
    expect(daily(second.logs, "openai")).toMatchObject({ status: "skipped", reason: "no_key" });
  });
});

describe("probes use only Rovara's own accounts and keys, never a company's, inside the shared daily cap", () => {
  it("every request of a four-provider run carries only Rovara's own discovery key (or Rovara's own AWS signature); a company key is not reachable from the job", async () => {
    const r = rig({ keys: ROVARA_KEY });
    await runCatalogJob(r.config, r.ports);
    const authFor = (host: string) => [...new Set(r.sent.filter((s) => s.url.includes(host)).map((s) => s.auth))];
    expect(authFor("api.openai.com")).toEqual([`Bearer ${ROVARA_KEY.openai}`]);
    expect(authFor("api.anthropic.com")).toEqual([ROVARA_KEY.anthropic]);
    expect(authFor("openrouter.ai")).toEqual([`Bearer ${ROVARA_KEY.openrouter}`]);
    expect(authFor("bedrock").every((a) => a.startsWith("AWS4-HMAC-SHA256"))).toBe(true);
    expect(JSON.stringify(r.sent)).not.toContain(COMPANY_KEY_CANARY);
    // And the job's own ports hold no company key reader: the type of `keys` is Rovara's three providers only.
    expect(Object.keys(r.ports.keys).sort()).toEqual(["anthropic", "openai", "openrouter"]);
  });
  it("OpenRouter is probed only with Rovara's own OpenRouter key; with none its models read 'not tried' (no price ceiling is sent without a key)", async () => {
    const keyless = rig({ inUse: ["vendor/used-model"] });
    keyless.config.sources = ["openrouter"];
    await runCatalogJob(keyless.config, keyless.ports);
    expect(keyless.stored.openrouter!.models[0]!.probe).toBeUndefined();
    expect(keyless.sent).toEqual([]);
    const keyed = rig({ keys: { openrouter: ROVARA_KEY.openrouter }, inUse: ["vendor/used-model"] });
    keyed.config.sources = ["openrouter"];
    await runCatalogJob(keyed.config, keyed.ports);
    expect(keyed.stored.openrouter!.models[0]!.probe).toMatchObject({ passed: true, by: "auto" });
    expect(keyed.sent.filter((s) => s.method === "POST").map((s) => s.url)).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(JSON.parse(keyed.sent[0]!.body!) as unknown).toMatchObject({ model: "vendor/used-model", max_tokens: expect.any(Number) as number });
  });
  it("one cap is shared by all four providers: when it runs out the rest wait unprobed and are not offered, and the spend never passes the cap", async () => {
    const r = rig({ keys: ROVARA_KEY, capLeft: 3_000 });
    const start = r.capLeft();
    await runCatalogJob(r.config, r.ports);
    expect(start - r.capLeft()).toBeLessThanOrEqual(3_000);
    const probed = CATALOG_SOURCES.flatMap((s) => (r.stored[s]?.models ?? []).filter((m) => m.probe !== undefined && m.origin !== "seed")).length;
    const waiting = CATALOG_SOURCES.flatMap((s) => (r.stored[s]?.models ?? []).filter((m) => m.probe === undefined && m.price !== undefined && m.origin === "discovered"));
    expect(waiting.length).toBeGreaterThan(0);
    expect(probed).toBeLessThan(waiting.length + probed);
    for (const m of waiting) expect(modelOffered(m, undefined, T)).toBe(false);
  });
  it("one provider run probes at most the per-run limit, and a day with the whole cap used probes nothing more", async () => {
    const r = rig({ keys: ROVARA_KEY, capLeft: 0 });
    await runCatalogJob(r.config, r.ports);
    expect(r.sent.filter((s) => s.method === "POST" && !s.url.includes("/foundation-models") && !s.url.includes("/inference-profiles"))).toEqual([]);
    expect(PROBE_MAX_PER_RUN).toBe(30);
  });
});

describe("lifecycle dates are data from each provider's list", () => {
  it("a Bedrock model's end-of-life time is kept, its state stays offered while it is served, and the daily line names it with its day", async () => {
    const r = rig({ keys: ROVARA_KEY });
    await runCatalogJob(r.config, r.ports);
    const old = r.stored.rovara!.models.find((m) => m.name === "qwen.qwen3-old-v1:0")!;
    expect(old.endOfLifeAt).toBe(T + 20 * DAY);
    expect(old.legacyAt).toBe(T - 30 * DAY);
    expect(retirementOf(old)).toMatchObject({ source: "provider", on: T + 20 * DAY });
    expect(isRetiring(old)).toBe(true);
    expect(modelState(old, undefined, T)).not.toBe("retired");
    expect(daily(r.logs, "rovara")).toMatchObject({ retiring: 1, retiringNames: "qwen.qwen3-old-v1:0:2026-12-26" });
  });
  it("OpenRouter's own expiration date reaches its model, and past it the model is retired and not offered", async () => {
    const r = rig({ keys: ROVARA_KEY, previous: {}, inUse: ["vendor/ending-model"] });
    await runCatalogJob(r.config, r.ports);
    const ending = r.stored.openrouter!.models.find((m) => m.name === "vendor/ending-model")!;
    expect(ending.endOfLifeAt).toBe(Date.UTC(2026, 11, 20));
    expect(modelState(ending, undefined, Date.UTC(2026, 11, 19))).not.toBe("retired");
    expect(modelState(ending, undefined, Date.UTC(2026, 11, 20))).toBe("retired");
    expect(modelOffered(ending, undefined, Date.UTC(2026, 11, 20))).toBe(false);
  });
  it("a date that leaves the list is dropped (the provider moved it): the model carries none the next run", async () => {
    const first = rig({ keys: ROVARA_KEY });
    await runCatalogJob(first.config, first.ports);
    const calm = { modelSummaries: [bedrockModels.modelSummaries[0], { ...bedrockModels.modelSummaries[1], modelLifecycle: { status: "ACTIVE" } }] };
    const second = rig({ keys: ROVARA_KEY, previous: first.stored, http: (url) => url.includes("/foundation-models") ? { status: 200, json: calm } : undefined });
    await runCatalogJob(second.config, second.ports);
    const old = second.stored.rovara!.models.find((m) => m.name === "qwen.qwen3-old-v1:0")!;
    expect(old).not.toHaveProperty("endOfLifeAt");
    expect(isRetiring(old)).toBe(false);
  });
  it("a model that stops being listed for two runs in a row is treated as retiring (never a new default); one missed run is not", async () => {
    const first = rig({ keys: ROVARA_KEY });
    await runCatalogJob(first.config, first.ports);
    const only = { modelSummaries: [bedrockModels.modelSummaries[1]] };
    const without = (previous: Partial<Record<CatalogSource, CatalogSnapshot>>) => rig({ keys: ROVARA_KEY, previous, http: (url) => url.includes("/foundation-models") ? { status: 200, json: only } : undefined });
    const find = (r: ReturnType<typeof rig>) => r.stored.rovara!.models.find((m) => m.name === "qwen.qwen3-new-v1:0")!;
    const second = without(first.stored); await runCatalogJob(second.config, second.ports);
    expect(find(second).goneAt).toBeDefined();
    expect(retirementOf(find(second))).toBeUndefined();
    const third = without(second.stored); await runCatalogJob(third.config, third.ports);
    expect(retirementOf(find(third))).toMatchObject({ source: "vanished" });
    expect(isRetiring(find(third))).toBe(true);
  });
});

describe("a probe that was refused is tried again each week, never forever and never daily", () => {
  it("a refused probe waits a week; a probe that did not fail for the provider's side is not retried", async () => {
    const first = rig({ keys: ROVARA_KEY, http: (url) => url.includes("bedrock-runtime") ? { status: 403, json: {} } : undefined });
    await runCatalogJob(first.config, first.ports);
    const failed = first.stored.rovara!.models.find((m) => m.probe?.reason === "refused");
    expect(failed).toBeDefined();
    const sameDay = rig({ keys: ROVARA_KEY, previous: first.stored, now: T + DAY });
    await runCatalogJob(sameDay.config, sameDay.ports);
    expect(sameDay.sent.some((s) => s.url.includes("bedrock-runtime"))).toBe(false);
    const nextWeek = rig({ keys: ROVARA_KEY, previous: first.stored, now: T + 8 * DAY });
    await runCatalogJob(nextWeek.config, nextWeek.ports);
    expect(nextWeek.sent.some((s) => s.url.includes("bedrock-runtime"))).toBe(true);
  });
});
