import { beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { denyNetwork } from "./model-gateway-no-network.js";
import { chargeReceipt } from "./model-gateway-charge-receipt-fixture.js";
import { DynamoMeter } from "../../packages/model-gateway/src/dynamo-meter.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
import { openRouterRowParts } from "../../packages/model-gateway/src/source-stop.js";
import { AI_PROVIDERS, LEARNING_KEY_PROVIDERS, LEARNING_OWNER, PRODUCT_COMPANY_OWNER, PROJECT_PROVIDERS, ProductKeyError, type BedrockCheck, type ProductProvider, type VertexCheck } from "../../packages/model-gateway/src/product-keys.js";
import { PRODUCT_NOT_SET_UP } from "../../packages/model-gateway/src/product-route.js";
import { admin, change, cid, geminiKey, iss, maintainer, pid, productCall, productGateway, storeKit } from "./model-gateway-product-fixture.js";
import { audienceOf } from "./model-gateway-vertex-fake.js";
beforeAll(denyNetwork);

// PRODUCT-AI S4: a project's own document holds the six project providers (nothing borrowed from the company), `link` is gone and an old
// link document reads as not set up, and the OpenRouter sentinel row is keyed by the project that owns the source.
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ProductKeyError ? e.code : `threw ${String(e)}`));
const B = `org_${"b".repeat(20)}`;
const WEB = pid; const API = "api";
const vertexOk: VertexCheck = async () => "ok";
const bedrockOk: BedrockCheck = async (_c, c) => ({ result: "ok", models: Object.fromEntries([...Object.values(c.models), ...(c.productModels ?? [])].map((id) => [id, "ready" as const])) });
const roleOf = (n: string) => `arn:aws:iam::${n.repeat(12).slice(0, 12)}:role/RovaraBedrockInvoke-${n}`;
const token = (prefix: string) => `${prefix}-${randomBytes(18).toString("hex")}`;
/** One valid connect text per project provider (built at runtime: no key-shaped literal). */
const secretFor = (provider: ProductProvider, n = "1"): string => {
  if (provider === "vertex") return JSON.stringify({ scheme: "federation", projectId: "acme-tests", location: "us-central1", audience: audienceOf("pool-a") });
  if (provider === "bedrock") return JSON.stringify({ scheme: "assume_role", roleArn: roleOf(n), region: "us-west-2", models: { "claude-sonnet-4-5-20250929": "us.anthropic.claude-sonnet-4-5-20250929-v1:0" }, allowGlobal: false });
  if (provider === "endpoint") return endpointText();
  return provider === "gemini" ? geminiKey() : token(provider === "anthropic" ? "ant" : provider === "openrouter" ? "or" : "oai");
};
/** A connect text for an OpenAI-compatible address (LiteLLM and others): the address, a key and each model priced by the catalog OR a typed price. */
const CATALOG_MODEL = { name: "team-gpt", catalog: { provider: "openai", modelId: "gpt-4.1" } };
const TYPED_MODEL = { name: "team/claude-x", price: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } };
const endpointText = (models: unknown[] = [CATALOG_MODEL, TYPED_MODEL], baseUrl = "https://llm.example.com/v1", key = token("ep")): string => JSON.stringify({ scheme: "openai_compatible", baseUrl, key, models });
const kit = () => storeKit({ vertexCheck: vertexOk, bedrockCheck: bedrockOk });
const sourceId = (provider: string) => `src_${provider}`;
const connect = (k: ReturnType<typeof kit>, owner: string, expectedRevision: number, provider: ProductProvider, key: string, actor = maintainer, company = cid) =>
  k.store.connect({ ...change(owner, expectedRevision, actor), cid: company, sourceId: sourceId(provider), provider, key });

describe("project providers: the project's own document holds each of the seven", () => {
  it("ONE provider list: the project takes all seven (endpoint included); the Coding AI documents split it (Bedrock only in the company document)", () => {
    expect([...AI_PROVIDERS].sort()).toEqual(["anthropic", "bedrock", "endpoint", "gemini", "openai", "openrouter", "vertex"]);
    expect([...PROJECT_PROVIDERS].sort()).toEqual([...AI_PROVIDERS].sort());
    expect([...LEARNING_KEY_PROVIDERS].sort()).toEqual(AI_PROVIDERS.filter((p) => p !== "bedrock").sort());
  });
  for (const provider of ["gemini", "vertex", "bedrock", "openai", "openrouter", "anthropic"] as const) {
    it(`${provider}: a project maintainer connects it; it resolves to the project's own source and opens only for that project`, async () => {
      const k = kit(); const secret = secretFor(provider);
      const view = await connect(k, WEB, 0, provider, secret);
      expect(view.sources).toMatchObject([{ sourceId: sourceId(provider), provider, hasKey: true, available: true }]);
      const resolution = (await k.store.resolve(iss, cid, WEB, provider))!;
      expect(resolution).toMatchObject({ owner: WEB, provider, sourceId: sourceId(provider) });
      const opened = await k.store.useKey(iss, cid, resolution);
      if (provider === "vertex" || provider === "bedrock") expect(opened).toBeDefined(); else expect(opened).toBe(secret);
      // Never in the audit, document or view in the clear.
      if (provider !== "vertex" && provider !== "bedrock") expect(JSON.stringify([...k.table.rows.entries()]) + JSON.stringify(view)).not.toContain(secret);
      // Another project, and the same project of another company, have nothing.
      expect(await k.store.resolve(iss, cid, API, provider)).toBeUndefined();
      expect(await k.store.resolve(iss, B, WEB, provider)).toBeUndefined();
    });
  }
  it("a project holds one source per provider, and all seven together", async () => {
    const k = kit(); let revision = 0;
    for (const provider of PROJECT_PROVIDERS) { await connect(k, WEB, revision++, provider, secretFor(provider), admin); }
    expect((await k.store.view(iss, cid, WEB)).sources.map((s) => s.provider).sort()).toEqual([...PROJECT_PROVIDERS].sort());
    expect(await code(k.store.connect({ ...change(WEB, revision, maintainer), sourceId: "src_second", provider: "openai", key: secretFor("openai") }))).toBe("invalid");
  });
  it("the company document is Bedrock only: no OpenAI, Anthropic, OpenRouter, Gemini, Vertex or endpoint", async () => {
    const k = kit();
    for (const provider of ["openai", "anthropic", "openrouter", "gemini", "vertex", "endpoint"] as const) expect(await code(connect(k, PRODUCT_COMPANY_OWNER, 0, provider, secretFor(provider), admin))).toBe("invalid");
    expect(await code(connect(k, PRODUCT_COMPANY_OWNER, 0, "bedrock", secretFor("bedrock", "2"), admin))).toBe("ok");
  });
  it("two projects and two companies never meet, per new provider; a rotated key serves only its own project", async () => {
    const k = kit();
    const keyA = secretFor("openai"); const keyB = secretFor("openai"); const keyOther = secretFor("openai");
    await connect(k, WEB, 0, "openai", keyA);
    await connect(k, API, 0, "openai", keyB);
    await connect(k, WEB, 0, "openai", keyOther, maintainer, B);
    const [rWeb, rApi, rOther] = [(await k.store.resolve(iss, cid, WEB, "openai"))!, (await k.store.resolve(iss, cid, API, "openai"))!, (await k.store.resolve(iss, B, WEB, "openai"))!];
    expect(await k.store.useKey(iss, cid, rWeb)).toBe(keyA);
    expect(await k.store.useKey(iss, cid, rApi)).toBe(keyB);
    expect(await k.store.useKey(iss, B, rOther)).toBe(keyOther);
    // Another project's or company's resolution never opens here (the seal binds owner, company and source).
    await expect(k.store.useKey(iss, cid, { ...rWeb, owner: API })).resolves.toBeUndefined();
    await expect(k.store.useKey(iss, B, rWeb)).resolves.toBeUndefined();
    // Removing one project's source leaves the other's.
    await k.store.remove({ ...change(WEB, 1, maintainer), sourceId: sourceId("openai") });
    expect(await k.store.resolve(iss, cid, WEB, "openai")).toBeUndefined();
    expect(await k.store.useKey(iss, cid, (await k.store.resolve(iss, cid, API, "openai"))!)).toBe(keyB);
  });
  it("a company's coding keys (learning document) and Bedrock never answer for a project, and resolve never reads them", async () => {
    const k = kit();
    await connect(k, LEARNING_OWNER, 0, "openai", secretFor("openai"), admin);
    await connect(k, PRODUCT_COMPANY_OWNER, 0, "bedrock", secretFor("bedrock", "2"), admin);
    k.table.reads.length = 0;
    expect(await k.store.resolve(iss, cid, WEB, "openai")).toBeUndefined();
    expect(await k.store.resolve(iss, cid, WEB, "bedrock")).toBeUndefined();
    expect(k.table.reads.filter((r) => r.key.includes("#doc#_learning") || r.key.includes("#key#"))).toEqual([]);
  });
});

describe("roles: who may connect, rotate, remove a project's provider", () => {
  it("a project maintainer and a company admin may; a forged owner, a bad actor or the company/learning owner by a maintainer may not", async () => {
    const k = kit();
    expect(await code(connect(k, WEB, 0, "anthropic", secretFor("anthropic"), maintainer))).toBe("ok");
    expect(await code(connect(k, API, 0, "openrouter", secretFor("openrouter"), admin))).toBe("ok");
    expect(await code(k.store.rotate({ ...change(WEB, 1, maintainer), sourceId: sourceId("anthropic"), key: secretFor("anthropic") }))).toBe("ok");
    for (const owner of [PRODUCT_COMPANY_OWNER, LEARNING_OWNER]) expect(await code(connect(k, owner, 0, "gemini", geminiKey(), maintainer))).toBe("forbidden");
    expect(await code(connect(k, "Not A Project!", 0, "openai", secretFor("openai"), admin))).toBe("invalid");
    expect(await code(k.store.connect({ ...change(WEB, 2, { id: "c".repeat(64), role: "root" as never }), sourceId: "src_openai", provider: "openai", key: secretFor("openai") }))).toBe("invalid");
  });
  it("recover brings a removed project provider back inside its window, for the same provider only once", async () => {
    const k = kit();
    await connect(k, WEB, 0, "openai", secretFor("openai"));
    await k.store.remove({ ...change(WEB, 1, maintainer), sourceId: sourceId("openai") });
    await k.store.recover({ ...change(WEB, 2, maintainer), sourceId: sourceId("openai") });
    expect(await k.store.resolve(iss, cid, WEB, "openai")).toMatchObject({ owner: WEB });
  });
});

describe("`link` is gone; an old link document reads as not set up", () => {
  /** What an old Code release wrote: a project source that is a link to the company's Bedrock source (no key of its own). */
  async function withOldLink(provider: "bedrock" | "gemini" = "bedrock", linkId = "src_bdrlink") {
    const k = kit();
    await connect(k, PRODUCT_COMPANY_OWNER, 0, "bedrock", secretFor("bedrock", "2"), admin);
    const company = [...k.table.rows.entries()].find(([key]) => key.endsWith("#doc#_company"))![1].item as { sources: Array<{ connectedAt: number; sourceId: string }> };
    const docKey = `${[...k.table.rows.keys()].find((key) => key.endsWith("#doc#_company"))!.replace("#doc#_company", "")}#doc#${WEB}`;
    k.table.rows.set(docKey, { version: 1, item: { sources: [{ sourceId: linkId, provider, connectedBy: maintainer.id, connectedAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, link: company.sources[0]!.sourceId, linkedAt: company.sources[0]!.connectedAt }], removed: [] } });
    return k;
  }
  it("the store has no link or choices method", () => {
    const store = kit().store as unknown as Record<string, unknown>;
    expect(store.link).toBeUndefined(); expect(store.choices).toBeUndefined();
  });
  for (const provider of ["bedrock", "gemini"] as const) it(`${provider}: the document still parses, and nothing resolves or is available`, async () => {
    const k = await withOldLink(provider);
    k.table.reads.length = 0;
    expect(await k.store.resolve(iss, cid, WEB, provider)).toBeUndefined();
    expect(k.table.reads.filter((r) => r.key.includes("#key#"))).toEqual([]);
    const view = await k.store.view(iss, cid, WEB);
    expect(view.sources).toMatchObject([{ sourceId: "src_bdrlink", provider, hasKey: false, available: false }]);
    expect(view.sources[0]).not.toHaveProperty("linkedTo");
  });
  it("the project can connect its own source of that provider over the old link (the link holds no key and is replaced)", async () => {
    const k = await withOldLink("bedrock");
    const view = await connect(k, WEB, 1, "bedrock", secretFor("bedrock", "3"));
    expect(view.sources).toMatchObject([{ sourceId: "src_bedrock", provider: "bedrock", hasKey: true, available: true }]);
    expect((await k.store.resolve(iss, cid, WEB, "bedrock"))).toMatchObject({ owner: WEB, sourceId: "src_bedrock" });
  });
  it("an old link written with the SAME source id as the project's own connect (old Cloud used src_bedrock for both) is replaced by it", async () => {
    const k = await withOldLink("bedrock", "src_bedrock");
    const view = await connect(k, WEB, 1, "bedrock", secretFor("bedrock", "3"));
    expect(view.sources).toMatchObject([{ sourceId: "src_bedrock", provider: "bedrock", hasKey: true, available: true }]);
    expect(view.sources).toHaveLength(1);
    expect(await k.store.resolve(iss, cid, WEB, "bedrock")).toMatchObject({ owner: WEB, sourceId: "src_bedrock" });
    // A legacy link of ANOTHER provider with that id is not dropped by this one (the id stays taken).
    const g = await withOldLink("gemini", "src_bedrock");
    expect(await code(connect(g, WEB, 1, "bedrock", secretFor("bedrock", "3")))).toBe("invalid");
  });
  it("a project cannot reuse the company's own Bedrock role (it is the agents' role): role_in_use, with words that say so", async () => {
    const k = await withOldLink("bedrock");
    const e = await connect(k, WEB, 1, "bedrock", secretFor("bedrock", "2")).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ProductKeyError);
    expect((e as ProductKeyError).code).toBe("role_in_use");
    expect((e as ProductKeyError).message).toMatch(/another project|agents/);
    expect((e as ProductKeyError).message).toMatch(/separate role for this project/);
  });
  it("an old link can be removed (it holds no key, so nothing is scheduled for deletion)", async () => {
    const k = await withOldLink("bedrock");
    const view = await k.store.remove({ ...change(WEB, 1, maintainer), sourceId: "src_bdrlink" });
    expect(view.sources).toEqual([]); expect(view.removed).toEqual([]);
  });
  it("the product route answers not set up for a project with an old Bedrock link, sending nothing", async () => {
    const k = await withOldLink("bedrock");
    const g = await productGateway({ kit: k, connect: false, bedrock: { sessions: { credentials: async () => { throw new Error("must not be asked"); }, forget: () => undefined }, transport: async () => { throw new Error("must not send"); } } as never });
    const sink = await productCall(g.deps, `/v1/product/bedrock/model/${encodeURIComponent("us.amazon.nova-pro-v1:0")}/converse`, { messages: [{ role: "user", content: [{ text: "hi" }] }], inferenceConfig: { maxTokens: 50 } });
    expect(sink.status).toBe(404);
    expect(sink.text()).toContain(PRODUCT_NOT_SET_UP);
  });
});

describe("the OpenRouter sentinel row is keyed by the project that owns the source", () => {
  it("the product class adds the owner; the agent class adds the project and a trailing class (V3-1: per project)", () => {
    expect(openRouterRowParts("product", "web", "src_openrouter")).toEqual(["task", "", "openrouter", "src_openrouter", "web"]);
    expect(openRouterRowParts("product", "api", "src_openrouter")).not.toEqual(openRouterRowParts("product", "web", "src_openrouter"));
    expect(openRouterRowParts("agent", "web", "src_openrouter")).toEqual(["task", "", "openrouter", "src_openrouter", "web", "agent"]);
    expect(openRouterRowParts(undefined, "web", "src_openrouter")).toEqual(["task", "", "openrouter", "src_openrouter"]);
  });
  it("the deployed meter writes the product hold and the agent hold under the project's own rows", async () => {
    const wire = new WireDynamo(["meter", "ledger", "markers"]);
    const db = new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "TEST", secretAccessKey: "not-real" }), transport: wire.transport });
    const meter = new DynamoMeter({ db, tables: { meter: "meter", ledger: "ledger", markers: "markers" }, now: () => Date.parse("2026-01-31T23:59:00.000Z") });
    const scope = (pid: string, tid: string) => ({ iss: "https://install.example/v1/auth", cid, pid, tid });
    const caps = { task: 1_000_000, projectMonth: 1_000_000, companyMonth: 1_000_000 };
    const hold = (pid: string, tid: string, routeClass: "product" | "agent") => {
      const receipt = chargeReceipt({ issuer: "https://install.example/v1/auth", companyId: cid, project: pid, taskId: tid, callId: randomUUID(), billing: "external_provider", model: { provider: "openrouter", modelId: "vendor/model" }, source: { kind: "company_key", id: "src_openrouter", name: "OpenRouter", provider: "openrouter", connectionRevision: "r1" } });
      const reserved = meter.reserve({ scope: scope(pid, tid), caps, estimateMicros: Number((receipt.amountMicros as { value: number }).value), customerSource: "openrouter", routeClass, fit: "spend-first", charge: { receipt, kind: "chat", requestFingerprint: "a".repeat(64) } });
      // One overrun-capable call in flight per company: settle each before the next.
      return reserved.then(async (r) => { if (r.ok) await meter.settleV2({ reservationId: r.reservation.id, receipt }); return r; });
    };
    const first = await hold("web", "task_1", "product"); expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    const second = await hold("api", "task_2", "agent"); expect(second, JSON.stringify(second)).toMatchObject({ ok: true });
    const sks = wire.items("meter").map((i) => String(i.sk)).filter((sk) => sk.includes("openrouter") && sk.startsWith("ROW#"));
    expect(sks).toContain(`ROW#${JSON.stringify(["task", "", "openrouter", "src_openrouter", "web"])}`);
    expect(sks).toContain(`ROW#${JSON.stringify(["task", "", "openrouter", "src_openrouter", "api", "agent"])}`);
    expect(sks).not.toContain(`ROW#${JSON.stringify(["task", "", "openrouter", "src_openrouter"])}`);
  });
});

describe("AI-STORES V3-3: the Coding AI documents and the project take one list", () => {
  it("the learning document takes every provider except Bedrock (Vertex is new); Bedrock is the company document's alone", async () => {
    const k = kit();
    let revision = 0;
    for (const provider of LEARNING_KEY_PROVIDERS) {
      // The Coding AI endpoint is catalog-priced only (its agent route prices by catalog).
      expect(await code(connect(k, LEARNING_OWNER, revision, provider, provider === "endpoint" ? endpointText([CATALOG_MODEL]) : secretFor(provider), admin))).toBe("ok");
      revision += 1;
    }
    expect(await code(connect(k, LEARNING_OWNER, revision, "bedrock", secretFor("bedrock"), admin))).toBe("invalid");
    expect((await k.store.learningSource(iss, cid, "vertex"))).toMatchObject({ provider: "vertex", owner: LEARNING_OWNER });
    expect(await code(connect(storeKit({ vertexCheck: vertexOk, bedrockCheck: bedrockOk }), PRODUCT_COMPANY_OWNER, 0, "bedrock", secretFor("bedrock", "3"), admin))).toBe("ok");
  });
});

describe("AI-STORES V3-3: a project's OpenAI-compatible address (endpoint)", () => {
  const connectEndpoint = (k: ReturnType<typeof kit>, text: string, actor = admin, owner = WEB, revision = 0) =>
    k.store.connect({ ...change(owner, revision, actor), sourceId: sourceId("endpoint"), provider: "endpoint", key: text });
  it("a company admin connects it; the address, key and prices open only for that project and never show in the view, audit or document", async () => {
    const k = kit(); const key = token("ep");
    const view = await connectEndpoint(k, endpointText([CATALOG_MODEL, TYPED_MODEL], "https://llm.example.com/v1", key));
    expect(view.sources).toMatchObject([{ sourceId: sourceId("endpoint"), provider: "endpoint", hasKey: true, available: true }]);
    const resolution = (await k.store.resolve(iss, cid, WEB, "endpoint"))!;
    expect(resolution).toMatchObject({ owner: WEB, provider: "endpoint" });
    expect(JSON.parse((await k.store.useKey(iss, cid, resolution))!)).toMatchObject({ baseUrl: "https://llm.example.com/v1", key, models: [{ name: "team-gpt", catalog: { provider: "openai", modelId: "gpt-4.1" } }, { name: "team/claude-x", price: { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000 } }] });
    const everything = JSON.stringify([...k.table.rows.entries()]) + JSON.stringify(view);
    for (const secret of [key, "llm.example.com"]) expect(everything).not.toContain(secret);
    expect(await k.store.resolve(iss, cid, API, "endpoint")).toBeUndefined();
    expect(await k.store.resolve(iss, B, WEB, "endpoint")).toBeUndefined();
  });
  it("a project maintainer may NOT connect or rotate an address (it sends the app's prompts to any host); they may remove it", async () => {
    const k = kit();
    expect(await code(connectEndpoint(k, endpointText(), maintainer))).toBe("forbidden");
    await connectEndpoint(k, endpointText());
    expect(await code(k.store.rotate({ ...change(WEB, 1, maintainer), sourceId: sourceId("endpoint"), key: endpointText() }))).toBe("forbidden");
    expect(await code(k.store.rotate({ ...change(WEB, 1, admin), sourceId: sourceId("endpoint"), key: endpointText() }))).toBe("ok");
    expect(await code(k.store.remove({ ...change(WEB, 2, maintainer), sourceId: sourceId("endpoint") }))).toBe("ok");
  });
  it("recover of a removed address needs a company admin too (a maintainer cannot bring back what an admin took off)", async () => {
    const k = kit();
    await connectEndpoint(k, endpointText());
    await k.store.remove({ ...change(WEB, 1, admin), sourceId: sourceId("endpoint") });
    expect(await code(k.store.recover({ ...change(WEB, 2, maintainer), sourceId: sourceId("endpoint") }))).toBe("forbidden");
    expect(await k.store.resolve(iss, cid, WEB, "endpoint")).toBeUndefined();
    expect(await code(k.store.recover({ ...change(WEB, 2, admin), sourceId: sourceId("endpoint") }))).toBe("ok");
    expect(await k.store.resolve(iss, cid, WEB, "endpoint")).toMatchObject({ owner: WEB, provider: "endpoint" });
  });
  it("GATEWAY-PRICING-1: a catalog model of any provider (Bedrock and OpenRouter too) is accepted for a project: its calls are receipted as `endpoint`, the row is only a price", async () => {
    for (const provider of ["bedrock", "openrouter", "openai", "anthropic", "gemini"]) expect(await code(connectEndpoint(kit(), endpointText([{ name: "twin", catalog: { provider, modelId: "some-model" } }])))).toBe("ok");
    // A model by name alone, and one with an admin's confirmations, are accepted; the confirmation must be exactly who and when.
    expect(await code(connectEndpoint(kit(), endpointText([{ name: "bare" }])))).toBe("ok");
    expect(await code(connectEndpoint(kit(), endpointText([{ name: "bare", confirm: { free: { by: "admin-1", at: 1_700_000_000_000 } } }])))).toBe("ok");
    for (const confirm of [{}, { free: true }, { free: { by: "x" } }, { free: { by: "", at: 1 } }, { free: { by: "x", at: 0 } }, { free: { by: "a b", at: 1 } }, { other: { by: "x", at: 1 } }, "yes"]) expect(await code(connectEndpoint(kit(), endpointText([{ name: "bare", confirm }]))), JSON.stringify(confirm)).toBe("invalid");
    expect(await code(connectEndpoint(kit(), endpointText([{ name: "both", price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 }, catalog: { provider: "openai", modelId: "x" } }])))).toBe("invalid");
    expect(await code(connectEndpoint(kit(), endpointText([{ name: "extra", unknown: 1 }])))).toBe("invalid");
    // The Coding AI endpoint keeps what it had: catalog-priced models only (no bare name, no typed price, no confirm).
    expect(await code(connect(kit(), LEARNING_OWNER, 0, "endpoint", endpointText([{ name: "twin", catalog: { provider: "bedrock", modelId: "x.y" } }]), admin))).toBe("ok");
    for (const model of [{ name: "bare" }, { name: "t", price: { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 1_000_000 } }, { name: "c", catalog: { provider: "openai", modelId: "x" }, confirm: { free: { by: "a", at: 1 } } }]) expect(await code(connect(kit(), LEARNING_OWNER, 0, "endpoint", endpointText([model]), admin)), JSON.stringify(model)).toBe("invalid");
  });
  for (const [why, baseUrl] of [["http", "http://llm.example.com/v1"], ["port 4000", "https://llm.example.com:4000/v1"], ["a private IPv4 address", "https://10.0.0.5/v1"], ["the metadata address", "https://169.254.169.254/v1"], ["loopback", "https://127.0.0.1/v1"], ["a local name", "https://litellm.internal/v1"], ["a name with no dot", "https://litellm/v1"], ["a user and password", "https://u:p@llm.example.com/v1"], ["a query", "https://llm.example.com/v1?x=1"], ["a dot segment", "https://llm.example.com/v1/../x"]] as const) {
    it(`refuses an address with ${why}`, async () => {
      expect(await code(connectEndpoint(kit(), endpointText([CATALOG_MODEL], baseUrl)))).toBe("invalid");
    });
  }
  it("a model with both a catalog model and a typed price, or a bad typed price, is refused (a model by name alone is accepted now: GATEWAY-PRICING-1 prices it by the ladder)", async () => {
    for (const models of [
      [{ name: "both", catalog: { provider: "openai", modelId: "gpt-4.1" }, price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 } }],
      [{ name: "zero", price: { inputMicrosPerMTok: 0, outputMicrosPerMTok: 5 } }], [{ name: "neg", price: { inputMicrosPerMTok: -1, outputMicrosPerMTok: 5 } }], [{ name: "frac", price: { inputMicrosPerMTok: 1.5, outputMicrosPerMTok: 5 } }],
      [{ name: "nan", price: { inputMicrosPerMTok: "3", outputMicrosPerMTok: 5 } }], [{ name: "huge", price: { inputMicrosPerMTok: 1_000_000_001, outputMicrosPerMTok: 5 } }], [{ name: "extra", price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 5, cacheRead: 1 } }],
      [{ name: "onlyin", price: { inputMicrosPerMTok: 1 } }], [{ name: "dup", price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 } }, { name: "dup", price: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 } }], [],
    ]) expect(await code(connectEndpoint(kit(), endpointText(models)))).toBe("invalid");
  });
  it("up to 20 models; 21 are refused", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `m${i}`, price: { inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 2_000_000 } }));
    expect(await code(connectEndpoint(kit(), endpointText(many(20))))).toBe("ok");
    expect(await code(connectEndpoint(kit(), endpointText(many(21))))).toBe("invalid");
  });
  it("the Coding AI endpoint (learning document) stays catalog-priced: a typed price there is refused for now", async () => {
    const k = kit();
    expect(await code(connect(k, LEARNING_OWNER, 0, "endpoint", endpointText([TYPED_MODEL]), admin))).toBe("invalid");
    expect(await code(connect(k, LEARNING_OWNER, 0, "endpoint", endpointText([CATALOG_MODEL]), admin))).toBe("ok");
  });
});
