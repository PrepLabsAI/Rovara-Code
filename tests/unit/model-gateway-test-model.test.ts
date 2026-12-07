import { beforeAll, describe, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { answerTestModel, TEST_MODEL_MAX_COST_MICROS, TEST_MODEL_TOKEN_KIND, type TestModelAudit, type TestModelOptions } from "../../packages/model-gateway/src/test-model-route.js";
import { probeWorstCaseMicros } from "../../packages/model-gateway/src/model-catalog-probe.js";
import { Dynamo } from "../../packages/model-gateway/src/dynamo.js";
import { DynamoModelTestAudit, DynamoModelUse } from "../../packages/model-gateway/src/model-catalog-store.js";
import { catalogFromModels, OpenRouterCatalogSource } from "../../packages/model-gateway/src/openrouter-catalog.js";
import { apiModel } from "./model-gateway-openrouter-rows.js";
import { WireDynamo } from "./model-gateway-wire-dynamo.js";
beforeAll(denyNetwork);

// "Test this model": cost shown first, confirm required, audited, refused without confirm. The provider is a fake; nothing leaves the process.
const CID = `org_${"a".repeat(20)}`; const OTHER = `org_${"b".repeat(20)}`;
const COMPANY_KEY = "COMPANY-OWN-KEY-sk-test-not-real";
const T = 1_800_000_000_000;
const priceRow = { inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 10_000_000, origin: { source: "litellm", fetchedAt: T } };
const COST = probeWorstCaseMicros(priceRow);
const chatOk = { choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: { name: "probe_ok", arguments: "{\"ok\":true}" } }] } }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
const responsesOk = { status: "completed", output: [{ type: "function_call", name: "probe_ok", arguments: "{\"ok\":true}" }], usage: { input_tokens: 100, output_tokens: 20 } };
const claims = { iss: "install", cid: CID, aud: "rovara-model-gateway-test-model", jti: "j", iat: 1, nbf: 1, exp: 2 };

interface Seen { url: string; auth: string; body: string }
function rig(over: Partial<TestModelOptions> & { answer?: { status: number; json: unknown }; price?: unknown; connected?: boolean } = {}) {
  const seen: Seen[] = []; const used = new Set<string>(); const audits: TestModelAudit[] = []; const refused: string[] = []; const keyReads: string[] = [];
  const options: TestModelOptions = {
    verify: async (t) => (t === "good" ? claims as never : undefined),
    keys: { connected: async () => over.connected ?? true, keyFor: async (_i, _c, provider) => { keyReads.push(provider); return COMPANY_KEY; }, refused: async (_i, _c, provider) => { refused.push(provider); } },
    prices: { priceFor: () => (Object.hasOwn(over, "price") ? over.price : priceRow) },
    http: async (r) => { seen.push({ url: r.url, auth: (r.headers as Record<string, string>).authorization ?? (r.headers as Record<string, string>)["x-api-key"] ?? "", body: r.body?.toString() ?? "" }); return over.answer ?? { status: 200, json: r.url.endsWith("/v1/responses") ? responsesOk : chatOk }; },
    audit: async (row) => { audits.push(row); }, consume: async (jti) => { if (used.has(jti)) return false; used.add(jti); return true; }, now: () => T, ...over,
  };
  const call = (body: unknown, extra: { token?: string; cid?: string; method?: string; raw?: string } = {}) => answerTestModel(options, {
    method: extra.method ?? "POST", url: `/v1/service/companies/${extra.cid ?? CID}/test-model`,
    headers: extra.token === "none" ? {} : { authorization: `Bearer ${extra.token ?? "good"}` }, body: Buffer.from(extra.raw ?? JSON.stringify(body)),
  });
  return { options, call, seen, audits, refused, keyReads };
}
const ask = { provider: "openai", model: "gpt-6.2-sol" };

describe("the cost is shown before anything is sent", () => {
  it("a request without confirm gets the most the call can cost and sends nothing: no key opened, no audit row, no spend", async () => {
    const r = rig();
    const answer = await r.call(ask);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ state: "preview", provider: "openai", model: "gpt-6.2-sol", maxCostMicros: COST, needsConfirm: true });
    expect((answer.body as { maxCostUsd: number }).maxCostUsd).toBeCloseTo(COST / 1_000_000, 9);
    expect(r.seen).toEqual([]); expect(r.keyReads).toEqual([]); expect(r.audits).toEqual([]);
  });
  it("`confirm: false` is a preview too", async () => {
    const r = rig();
    expect((await r.call({ ...ask, confirm: false })).body).toMatchObject({ state: "preview" });
    expect(r.seen).toEqual([]);
  });
});

describe("a confirmed test is refused unless it names the cost it was shown", () => {
  it("confirm without the previewed cost, or with a different one, is refused with the real cost and nothing is sent", async () => {
    for (const costMicros of [undefined, 1, COST + 1, COST - 1]) {
      const r = rig();
      const answer = await r.call({ ...ask, confirm: true, ...(costMicros === undefined ? {} : { costMicros }) });
      expect(answer.status, String(costMicros)).toBe(409);
      expect(answer.body).toMatchObject({ state: "price_changed", maxCostMicros: COST });
      expect(r.seen).toEqual([]); expect(r.keyReads).toEqual([]); expect(r.audits).toEqual([]);
    }
  });
  it("a price that moved between the preview and the confirm is refused with the new cost, never charged", async () => {
    const r = rig({ price: { ...priceRow, outputMicrosPerMTok: 20_000_000 } });
    const answer = await r.call({ ...ask, confirm: true, costMicros: COST });
    expect(answer.status).toBe(409);
    expect(r.seen).toEqual([]);
  });
});

describe("a confirmed test makes one call on the company's own key, audited before and after", () => {
  it("opens the company's key only now, sends the one tiny tool-call request to the provider, and answers whether it worked and what it cost", async () => {
    const r = rig();
    const answer = await r.call({ ...ask, confirm: true, costMicros: COST });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ state: "done", provider: "openai", model: "gpt-6.2-sol", passed: true, result: "passed" });
    const spent = (answer.body as { costMicros: number }).costMicros;
    expect(spent).toBeGreaterThan(0); expect(spent).toBeLessThanOrEqual(COST);
    expect(r.seen).toHaveLength(1);
    expect(r.seen[0]!.url.startsWith("https://api.openai.com/")).toBe(true);
    expect(r.seen[0]!.auth).toBe(`Bearer ${COMPANY_KEY}`);
    expect(JSON.parse(r.seen[0]!.body)).toMatchObject({ model: "gpt-6.2-sol" });
    expect(r.keyReads).toEqual(["openai"]);
  });
  it("is audited twice, the request BEFORE the call and the result after, with fixed fields only: never the key, a prompt or provider text", async () => {
    const order: string[] = [];
    const r = rig({ audit: async (row) => { order.push(`audit:${row.step}`); }, http: async () => { order.push("call"); return { status: 200, json: responsesOk }; } });
    await r.call({ ...ask, confirm: true, costMicros: COST });
    expect(order).toEqual(["audit:requested", "call", "audit:result"]);
    const kept = rig();
    await kept.call({ ...ask, confirm: true, costMicros: COST });
    expect(kept.audits.map((a) => a.step)).toEqual(["requested", "result"]);
    expect(kept.audits[0]).toEqual({ step: "requested", companyId: CID, provider: "openai", model: "gpt-6.2-sol", costMicros: COST });
    expect(kept.audits[1]).toMatchObject({ step: "result", outcome: "passed", companyId: CID });
    expect(JSON.stringify(kept.audits)).not.toContain(COMPANY_KEY);
    expect(JSON.stringify(kept.audits)).not.toMatch(/probe_ok|prompt|tool/u);
  });
  it("a confirm cannot be replayed: the signed call's one use is spent first, so the same confirm sent again is refused and nothing more is spent", async () => {
    const r = rig();
    expect((await r.call({ ...ask, confirm: true, costMicros: COST })).body).toMatchObject({ state: "done", passed: true });
    const again = await r.call({ ...ask, confirm: true, costMicros: COST });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ state: "refused", reason: "already_used" });
    expect(r.seen).toHaveLength(1); expect(r.keyReads).toEqual(["openai"]); expect(r.audits.map((a) => a.step)).toEqual(["requested", "result"]);
    // A preview spends nothing of it: the same signed call may preview and then confirm once.
    const p = rig();
    await p.call(ask); await p.call(ask);
    expect((await p.call({ ...ask, confirm: true, costMicros: COST })).body).toMatchObject({ state: "done" });
  });
  it("a use that cannot be recorded means no call at all, and nothing is audited or opened", async () => {
    const r = rig({ consume: async () => { throw new Error("table down"); } });
    const answer = await r.call({ ...ask, confirm: true, costMicros: COST });
    expect(answer.status).toBe(503);
    expect(r.seen).toEqual([]); expect(r.keyReads).toEqual([]); expect(r.audits).toEqual([]);
  });
  it("a token for another company, an unsigned call, or a token of another kind is refused before anything else (no preview, no key, no audit)", async () => {
    const r = rig();
    for (const extra of [{ cid: OTHER }, { token: "none" }, { token: "bad" }]) {
      const answer = await r.call({ ...ask, confirm: true, costMicros: COST }, extra);
      expect(answer.status, JSON.stringify(extra)).toBe(401);
    }
    expect(r.seen).toEqual([]); expect(r.keyReads).toEqual([]); expect(r.audits).toEqual([]);
  });
  it("a request audit that cannot be written means no call at all", async () => {
    const r = rig({ audit: async () => { throw new Error("table down"); } });
    const answer = await r.call({ ...ask, confirm: true, costMicros: COST });
    expect(answer.status).toBe(503);
    expect(r.seen).toEqual([]);
  });
  it("a failed tool call is reported with its fixed reason; a refused key is marked refused and costs nothing", async () => {
    const noTool = rig({ answer: { status: 200, json: { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }], usage: { input_tokens: 10, output_tokens: 2 } } } });
    expect((await noTool.call({ ...ask, confirm: true, costMicros: COST })).body).toMatchObject({ state: "done", passed: false, result: "no_tool_call" });
    const bad = rig({ answer: { status: 401, json: { error: "PROVIDER-CANARY" } } });
    const answer = await bad.call({ ...ask, confirm: true, costMicros: COST });
    expect(answer.body).toMatchObject({ state: "done", passed: false, result: "key_refused", costMicros: 0 });
    expect(JSON.stringify(answer.body)).not.toContain("PROVIDER-CANARY");
    expect(bad.refused).toEqual(["openai"]);
    const down = rig({ http: async () => { throw new Error("network down"); } });
    expect((await down.call({ ...ask, confirm: true, costMicros: COST })).body).toMatchObject({ state: "done", passed: false, result: "no_answer", costMicros: 0 });
  });
  it("Anthropic's own key goes to Anthropic, and OpenRouter's to OpenRouter with the model's own price ceiling", async () => {
    const anth = rig({ answer: { status: 200, json: { content: [{ type: "tool_use", name: "probe_ok", input: { ok: true } }], stop_reason: "tool_use", usage: { input_tokens: 50, output_tokens: 20 } } } });
    expect((await anth.call({ provider: "anthropic", model: "claude-haiku-5-5", confirm: true, costMicros: COST })).body).toMatchObject({ passed: true });
    expect(anth.seen[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(anth.seen[0]!.auth).toBe(COMPANY_KEY);
    const list = catalogFromModels([apiModel({ id: "vendor/some-model", prompt: "0.000002", completion: "0.00001" })], T, { minModels: 1 });
    const rows = new OpenRouterCatalogSource({ load: async () => ({ version: 1, fetchedAt: T - 1000, count: 1, entries: list.ok ? list.entries : [] }) }, { now: () => T });
    await rows.reload();
    const router = rig({ openRouter: rows });
    expect((await router.call({ provider: "openrouter", model: "vendor/some-model", confirm: true, costMicros: COST })).body).toMatchObject({ state: "done", passed: true });
    expect(router.seen[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(router.seen[0]!.auth).toBe(`Bearer ${COMPANY_KEY}`);
    expect(JSON.parse(router.seen[0]!.body)).toHaveProperty("provider");
    // OpenRouter without a model in its list: nothing is previewed or sent.
    const unknown = rig({ openRouter: rows });
    expect((await unknown.call({ provider: "openrouter", model: "vendor/not-listed" })).body).toMatchObject({ state: "refused", reason: "not_offered" });
  });
});

describe("what is refused before any cost is shown or key is opened", () => {
  it("an unsigned, wrong-audience, wrong-company or non-POST request", async () => {
    const r = rig();
    expect((await r.call(ask, { token: "none" })).status).toBe(401);
    expect((await r.call(ask, { token: "bad" })).status).toBe(401);
    expect((await r.call(ask, { cid: OTHER })).status).toBe(401);
    expect((await r.call(ask, { method: "GET" })).status).toBe(405);
    expect(r.seen).toEqual([]); expect(r.keyReads).toEqual([]); expect(r.audits).toEqual([]);
  });
  it("the token kind accepts only the test-model audience and the exact claim set", () => {
    expect(TEST_MODEL_TOKEN_KIND.parse(claims)).toMatchObject({ aud: "rovara-model-gateway-test-model" });
    expect(TEST_MODEL_TOKEN_KIND.parse({ ...claims, aud: "rovara-model-gateway-rate-quote" })).toBeUndefined();
    expect(TEST_MODEL_TOKEN_KIND.parse({ ...claims, extra: 1 })).toBeUndefined();
  });
  it("a company with no key connected for the provider, a model with no exact price, a bad body, an unknown field and a too-dear model", async () => {
    expect((await rig({ connected: false }).call(ask)).body).toMatchObject({ reason: "no_key" });
    for (const price of [undefined, { ...priceRow, estimated: true }, { ...priceRow, operatorReview: true }]) {
      const r = rig({ price }); const answer = await r.call({ ...ask, confirm: true, costMicros: COST });
      expect(answer.body, JSON.stringify(price)).toMatchObject({ reason: "unpriced" }); expect(r.seen).toEqual([]);
    }
    const r = rig();
    for (const body of [{ provider: "gemini", model: "x" }, { provider: "openai" }, { provider: "openai", model: "bad model" }, { ...ask, extra: 1 }, { ...ask, confirm: "yes" }, { ...ask, costMicros: -1 }]) {
      expect((await r.call(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await r.call(null, { raw: "not json" })).status).toBe(400);
    const dear = rig({ price: { ...priceRow, inputMicrosPerMTok: 2_000_000_000, outputMicrosPerMTok: 2_000_000_000 } });
    const answer = await dear.call({ ...ask, confirm: true, costMicros: 1 });
    expect(answer.status).toBe(422);
    expect(answer.body).toMatchObject({ reason: "too_dear" });
    expect(TEST_MODEL_MAX_COST_MICROS).toBe(1_000_000);
    expect(dear.seen).toEqual([]);
  });
});

describe("the audit and the use feed are plain items in the prices table", () => {
  const dynamo = () => { const wire = new WireDynamo(["gw-prices"]); return { wire, db: new Dynamo({ region: "us-west-2", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "test-secret-not-real" }), transport: wire.transport }) }; };
  it("DynamoModelTestAudit writes one row a step, with the fixed fields", async () => {
    const { wire, db } = dynamo();
    const audit = new DynamoModelTestAudit(db, "gw-prices", () => T);
    await audit.record({ step: "requested", companyId: CID, provider: "openai", model: "gpt-6.2-sol", costMicros: COST });
    await audit.record({ step: "result", companyId: CID, provider: "openai", model: "gpt-6.2-sol", costMicros: 500, outcome: "passed" });
    const rows = wire.items("gw-prices");
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => String(row.sk).startsWith("CATALOG#TEST#"))).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/key|secret/iu);
  });
  it("DynamoModelTestAudit spends a signed call's one use once, durably: the first token id is accepted, a replay (even from another task) is not, and a malformed id never is", async () => {
    const { wire, db } = dynamo();
    const first = new DynamoModelTestAudit(db, "gw-prices", () => T);
    const otherTask = new DynamoModelTestAudit(db, "gw-prices", () => T + 1000);
    expect(await first.consume("3f2b8c1e-aaaa-4bbb-8ccc-0123456789ab")).toBe(true);
    expect(await first.consume("3f2b8c1e-aaaa-4bbb-8ccc-0123456789ab")).toBe(false);
    expect(await otherTask.consume("3f2b8c1e-aaaa-4bbb-8ccc-0123456789ab")).toBe(false);
    expect(await otherTask.consume("another-token-id")).toBe(true);
    expect(await first.consume("../x#y")).toBe(false);
    expect(wire.items("gw-prices").map((row) => String(row.sk)).sort()).toEqual(["CATALOG#TESTUSED#3f2b8c1e-aaaa-4bbb-8ccc-0123456789ab", "CATALOG#TESTUSED#another-token-id"]);
  });
  it("DynamoModelUse notes a model at most once a day and answers the models used in the last 30 days", async () => {
    const { db } = dynamo();
    let now = T;
    const use = new DynamoModelUse(db, "gw-prices", () => now);
    expect(await use.note("openrouter", "vendor/used-model")).toBe(true);
    expect(await use.note("openrouter", "vendor/used-model")).toBe(false);
    now = T + 2 * 86_400_000;
    expect(await use.note("openrouter", "vendor/used-model")).toBe(true);
    expect(await use.note("openrouter", "bad name")).toBe(false);
    await use.note("openrouter", "vendor/other");
    expect([...await use.recent("openrouter", 30)].sort()).toEqual(["vendor/other", "vendor/used-model"]);
    now = T + 40 * 86_400_000;
    expect([...await use.recent("openrouter", 30)]).toEqual([]);
    expect([...await use.recent("openai", 30)]).toEqual([]);
  });
  it("a use note that cannot be written never throws (best effort)", async () => {
    const broken = new DynamoModelUse({ put: async () => { throw new Error("denied"); } } as never, "gw-prices", () => T);
    expect(await broken.note("openrouter", "vendor/used-model")).toBe(false);
  });
});
