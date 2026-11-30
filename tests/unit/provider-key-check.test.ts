// Rovara-cloud#308 and PRODUCT-AI S1: a key is tested with one free call to its provider before it is sealed, on connect and on rotate,
// for a company's coding key and a project's product key alike, so a wrong key is refused on the settings page rather than at the
// first call. Nothing is saved unless the test says ok, and the key never appears in an answer, an error or a stored row other than
// its sealed copy.
import { denyNetwork } from "./model-gateway-no-network.js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KEY_CHECKS, providerKeyCheck, type KeyCheckProvider, type ProviderKeyCheck } from "../../packages/model-gateway/src/provider-key-check.js";
import { LEARNING_OWNER, PRODUCT_COMPANY_OWNER, ProductKeyError } from "../../packages/model-gateway/src/product-keys.js";
import { change, geminiKey, pid, storeKit } from "./model-gateway-product-fixture.js";
import { audienceOf } from "./model-gateway-vertex-fake.js";
beforeAll(denyNetwork);

const KEY = `sk-proj-${"A1b2".repeat(12)}`;
const answering = (status: number, body = "{}") => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
const calls = (send: typeof fetch) => (send as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls;
const failure = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ProductKeyError ? e.code : `other:${String(e)}`));
const PROVIDERS: KeyCheckProvider[] = ["openai", "openrouter", "anthropic", "gemini"];

describe("the provider key test", () => {
  it.each([
    ["openai", "https://api.openai.com/v1/models", { authorization: `Bearer ${KEY}` }],
    ["openrouter", "https://openrouter.ai/api/v1/key", { authorization: `Bearer ${KEY}` }],
    ["anthropic", "https://api.anthropic.com/v1/models", { "x-api-key": KEY, "anthropic-version": "2023-06-01" }],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta/models", { "x-goog-api-key": KEY }],
  ] as const)("%s is one GET to its fixed address with the key in its own header, following no redirect", async (provider, url, headers) => {
    const send = answering(200);
    expect(await providerKeyCheck({ fetch: send })(provider, KEY)).toBe("ok");
    expect(calls(send)).toHaveLength(1);
    const [sent, init] = calls(send)[0]!;
    expect(sent).toBe(url);
    expect(init).toMatchObject({ method: "GET", redirect: "error", headers });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // The key is in a header only, never in the address.
    expect(sent).not.toContain(KEY);
  });

  it.each([
    ["openai", [[200, "ok"], [403, "ok"], [401, "refused"], [400, "unavailable"], [429, "unavailable"], [500, "unavailable"], [302, "unavailable"], [404, "unavailable"]]],
    ["openrouter", [[200, "ok"], [401, "refused"], [403, "unavailable"], [429, "unavailable"], [500, "unavailable"], [404, "unavailable"]]],
    ["anthropic", [[200, "ok"], [401, "refused"], [403, "unavailable"], [429, "unavailable"], [529, "unavailable"], [500, "unavailable"]]],
    ["gemini", [[200, "ok"], [403, "refused"], [429, "unavailable"], [500, "unavailable"], [404, "unavailable"]]],
  ] as const)("%s answers ok, refused or unavailable from the status", async (provider, cases) => {
    for (const [status, expected] of cases) expect(await providerKeyCheck({ fetch: answering(status) })(provider, KEY), `${provider} ${status}`).toBe(expected);
  });

  it("gemini refuses a 400 only when Google says the key is invalid (AI Studio does not answer 401), else unavailable", async () => {
    const invalid = JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] } });
    expect(await providerKeyCheck({ fetch: answering(400, invalid) })("gemini", KEY)).toBe("refused");
    expect(await providerKeyCheck({ fetch: answering(400, JSON.stringify({ error: { message: "API key expired. Please renew the API key." } })) })("gemini", KEY)).toBe("refused");
    expect(await providerKeyCheck({ fetch: answering(400, JSON.stringify({ error: { message: "Bad request" } })) })("gemini", KEY)).toBe("unavailable");
    expect(await providerKeyCheck({ fetch: answering(400, "") })("gemini", KEY)).toBe("unavailable");
  });

  it("answers unavailable when the call fails or times out, and never puts the key in the answer", async () => {
    for (const provider of PROVIDERS) {
      const broken = vi.fn(async () => { throw new Error(`network down for ${KEY}`); }) as unknown as typeof fetch;
      expect(await providerKeyCheck({ fetch: broken })(provider, KEY)).toBe("unavailable");
      const slow = vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
      expect(await providerKeyCheck({ fetch: slow, timeoutMs: 5 })(provider, KEY)).toBe("unavailable");
    }
  });

  it("tests only the providers it knows", async () => {
    const send = answering(200);
    expect(await providerKeyCheck({ fetch: send })("endpoint" as KeyCheckProvider, KEY)).toBe("unavailable");
    expect(calls(send)).toHaveLength(0);
    expect(Object.keys(KEY_CHECKS).sort()).toEqual([...PROVIDERS].sort());
  });
});

const keyFor = (provider: KeyCheckProvider, tail = "A1b2") => provider === "openai" ? `sk-proj-${tail.repeat(12)}` : provider === "anthropic" ? `sk-ant-${tail.repeat(12)}` : provider === "openrouter" ? `sk-or-${tail.repeat(12)}` : `AIza${tail.repeat(9)}`;
const connect = (kit: ReturnType<typeof storeKit>, provider: KeyCheckProvider, owner: string, key = keyFor(provider)) => kit.store.connect({ ...change(owner, 0), sourceId: `src_${provider}`, provider, key });
// A company's coding keys live in its learning document; a project's product keys in the project's own (openrouter, openai and anthropic
// are coding-only until S4 lets a project hold them, so the project case runs for the one provider a project may hold today).
const COMPANY_CASES = PROVIDERS.map((provider) => [provider, LEARNING_OWNER] as const);

describe.each(COMPANY_CASES)("the key store runs the test before sealing a %s key for the company's coding keys", (provider, owner) => {
  const check = (result: "ok" | "refused" | "unavailable" | "throws") => vi.fn<ProviderKeyCheck>(async () => { if (result === "throws") throw new Error(keyFor(provider)); return result; });

  it("saves the key when the test says ok, and tests exactly the key that is sealed", async () => {
    const keyCheck = check("ok");
    const kit = storeKit({ keyCheck });
    expect(await failure(connect(kit, provider, owner))).toBe("ok");
    expect(keyCheck).toHaveBeenCalledWith(provider, keyFor(provider));
    expect(await kit.store.learningSource(change(owner, 0).iss, change(owner, 0).cid, provider)).toBeDefined();
  });

  it("refuses a key the test refuses, and saves nothing; a failed or unavailable test saves nothing either", async () => {
    for (const [result, code] of [["refused", "refused"], ["unavailable", "unavailable"], ["throws", "unavailable"]] as const) {
      const kit = storeKit({ keyCheck: check(result) });
      const error = await connect(kit, provider, owner).then(() => undefined, (e: unknown) => e);
      expect(error, result).toBeInstanceOf(ProductKeyError);
      expect((error as ProductKeyError).code, result).toBe(code);
      expect(String((error as Error).message)).not.toContain(keyFor(provider));
      expect([...kit.table.rows.keys()].filter((k) => k.includes("#key#")), result).toEqual([]);
      expect(JSON.stringify([...kit.table.rows.entries()])).not.toContain(keyFor(provider));
    }
  });

  it("tests a replacement key on rotate, and keeps the old key when the new one is refused", async () => {
    const results: Array<"ok" | "refused"> = ["ok", "refused", "ok"];
    const keyCheck = vi.fn<ProviderKeyCheck>(async () => results.shift()!);
    const kit = storeKit({ keyCheck });
    const first = await connect(kit, provider, owner);
    const replacement = keyFor(provider, "Z9y8");
    const rotate = () => kit.store.rotate({ ...change(owner, first.revision), sourceId: `src_${provider}`, key: replacement });
    expect(await failure(rotate())).toBe("refused");
    expect(keyCheck).toHaveBeenLastCalledWith(provider, replacement);
    const resolved = await kit.store.learningSource(change(owner, 0).iss, change(owner, 0).cid, provider);
    expect(resolved).toBeDefined();
    expect(await kit.store.useKey(change(owner, 0).iss, change(owner, 0).cid, resolved!)).toBe(keyFor(provider));
    expect(await failure(rotate())).toBe("ok");
    expect(keyCheck).toHaveBeenCalledTimes(3);
  });
});

describe("the key store's test, in general", () => {
  it("tests a project's product key the same way (gemini, the one key provider a project holds today)", async () => {
    const keyCheck = vi.fn<ProviderKeyCheck>(async () => "refused");
    const kit = storeKit({ keyCheck });
    const attempt = () => kit.store.connect({ ...change(pid, 0), sourceId: "src_gemini", provider: "gemini", key: geminiKey() });
    expect(await failure(attempt())).toBe("refused");
    expect(keyCheck).toHaveBeenCalledWith("gemini", expect.any(String));
    expect([...kit.table.rows.keys()].filter((k) => k.includes("#key#"))).toEqual([]);
  });

  it("never runs it for a provider that has its own test or none: Vertex, Bedrock and an endpoint connect without it", async () => {
    const keyCheck = vi.fn<ProviderKeyCheck>(async () => "refused");
    const kit = storeKit({ keyCheck, vertexCheck: async () => "ok", bedrockCheck: async () => ({ result: "ok" }) });
    const vertex = JSON.stringify({ scheme: "federation", projectId: "acme-tests", location: "us-central1", audience: audienceOf("pool-a") });
    const bedrock = JSON.stringify({ scheme: "assume_role", roleArn: "arn:aws:iam::111111111111:role/RovaraBedrockInvoke-org_aaaaaaaaaaaaaaaaaaaa", region: "us-west-2", models: { "claude-sonnet-5-5": "us.anthropic.claude-sonnet-5-5" }, allowGlobal: false });
    const endpoint = JSON.stringify({ scheme: "openai_compatible", baseUrl: "https://llm.example.com/v1", key: "k".repeat(16), models: [{ name: "gpt-oss", catalog: { provider: "openai", modelId: "gpt-oss" } }] });
    const connects: Array<[string, string, string]> = [[pid, "vertex", vertex], [PRODUCT_COMPANY_OWNER, "bedrock", bedrock], [LEARNING_OWNER, "endpoint", endpoint]];
    for (const [owner, provider, key] of connects) {
      // Each connect SUCCEEDS (a payload the store refused would never reach a check, and the test would prove nothing).
      expect(await failure(kit.store.connect({ ...change(owner, 0), sourceId: `src_${provider}`, provider: provider as never, key })), provider).toBe("ok");
    }
    expect(keyCheck).not.toHaveBeenCalled();
  });

  it("saves a key untested where no test is configured (as before)", async () => {
    expect(await failure(connect(storeKit(), "openai", LEARNING_OWNER))).toBe("ok");
  });
});
