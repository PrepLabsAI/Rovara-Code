// Model system slice 6: "Test this model" on the broker (POST /v1/dev/company/test-model), the gateway test route's only caller, through the real developer dispatcher, the real membership reader and
// the SDK double. Who may ask is the caller's LIVE role (a member is refused before anything is read or asked); a preview is free and keeps one confirm row; a confirm is single use and audited before
// the one call; the token the broker signs is one the gateway's own verifier accepts for its test route and no other.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { orgModelTestConfirmKey, TASK_KEY_PURPOSE, type OrgId } from "@agentx/contracts";
import { eventsOf } from "../support/staged-events.js";
import { companyRouteHarness, PERSON, TIME } from "../support/company-route-harness.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { TEST_MODEL_ADMIN_ONLY, TEST_MODEL_BODY_INVALID, TEST_MODEL_CONFIRM_MS, TEST_MODEL_UNAVAILABLE } from "../../packages/broker/src/aws/company-test-model-routes.js";
import { TEST_MODEL_AUDIENCE, companyModelGatewaysFromEnvironment, gatewayTestModel, type TestModelAsk } from "../../packages/broker/src/core-host/test-model-http.js";
import { CORE_MODEL_GATEWAY_URL_VARIABLE } from "../../packages/broker/src/core-host/gateway-model-access.js";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { TEST_MODEL_AUDIENCE as GATEWAY_TEST_MODEL_AUDIENCE, TEST_MODEL_TOKEN_KIND } from "../../packages/model-gateway/src/test-model-route.js";
import { SERVICE_TOKEN_KIND } from "../../packages/model-gateway/src/offered-models.js";
import { COMPANY_A_ID as A, COMPANY_B_ID as B } from "../../packages/testing/src/isolation/two-company.js";

const PATH = "/v1/dev/company/test-model";
const ADMIN_A = "a".repeat(64);
const MEMBER_A = "b".repeat(64);
const ADMIN_B = "c".repeat(64);
type Answer = Record<string, unknown> & { error: { code: string; message: string } };
type GatewayReply = { status: number; body: unknown };
const PREVIEW: GatewayReply = { status: 200, body: { state: "preview", provider: "openai", model: "gpt-6.1-terra", maxCostMicros: 1_200, maxCostUsd: 0.0012, needsConfirm: true, note: "gateway words" } };
const DONE: GatewayReply = { status: 200, body: { state: "done", provider: "openai", model: "gpt-6.1-terra", passed: true, result: "passed", costMicros: 300, costUsd: 0.0003 } };

function world(options: { replies?: (ask: TestModelAsk) => GatewayReply | Promise<GatewayReply> } = {}) {
  const h = companyRouteHarness();
  let clock = Date.parse(TIME);
  h.deps.now = () => clock;
  const asks: Array<{ companyId: string; ask: TestModelAsk }> = [];
  const gateway = vi.fn(async (companyId: string, ask: TestModelAsk) => { asks.push({ companyId, ask }); return await (options.replies ?? ((a: TestModelAsk) => (a.confirm === true ? DONE : PREVIEW)))(ask); });
  const logs: Array<Record<string, unknown>> = [];
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  h.deps.developer.companyTestModel = { gateway, log: (entry) => logs.push(entry) };
  const member = (personId: string, companyId: string, role: "owner" | "admin" | "member") => {
    h.db.set({ ...membershipKey(personId), entityType: "COMPANY_MEMBERSHIP", personId, companyId, role, joinedAt: TIME });
    h.db.set({ pk: `SESSION#session-${personId}`, sk: "META", developerId: personId, amr: "slack", startedAt: TIME, endsAt: Date.parse(TIME) / 1000 + 86_400 });
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", displayName: `Person ${personId.slice(0, 1)}` });
  };
  member(PERSON, A, "owner"); member(ADMIN_A, A, "admin"); member(MEMBER_A, A, "member"); member(ADMIN_B, B, "admin");
  const as = (personId: string) => { h.claims.sub = personId; h.claims.sid = `session-${personId}`; };
  const call = async (body: unknown, method = "POST") => {
    const answer = await h.read(PATH, { method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Answer, raw: answer.body };
  };
  const audits = () => eventsOf(h.db).filter((event) => event.action === "company.model_test_confirmed");
  const confirmRow = (companyId: OrgId, personId: string) => { const key = orgModelTestConfirmKey(companyId, personId); return h.db.get(key.pk, key.sk); };
  return { h, as, call, gateway, asks, logs, audits, confirmRow, tick: (ms: number) => { clock += ms; } };
}
const ask = { provider: "openai", model: "gpt-6.1-terra" };

describe("who may test a model: an owner or admin, read live", () => {
  it("a member is refused before anything is read or asked: no gateway call, no confirm row, no audit", async () => {
    const w = world();
    w.as(MEMBER_A);
    const refused = await w.call(ask);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: "FORBIDDEN", message: TEST_MODEL_ADMIN_ONLY });
    expect(w.gateway).not.toHaveBeenCalled();
    expect(w.confirmRow(A, MEMBER_A)).toBeUndefined();
    expect(w.audits()).toEqual([]);
    // A confirm is refused the same way (the role is read first, the body after).
    expect((await w.call({ confirm: "00000000-0000-4000-8000-000000000000" })).status).toBe(403);
    expect(w.gateway).not.toHaveBeenCalled();
  });

  it("an admin who was demoted between the preview and the confirm is refused at the confirm: no call", async () => {
    const w = world();
    w.as(ADMIN_A);
    const preview = await w.call(ask);
    expect(preview.body.state).toBe("preview");
    w.h.db.set({ ...membershipKey(ADMIN_A), entityType: "COMPANY_MEMBERSHIP", personId: ADMIN_A, companyId: A, role: "member", joinedAt: TIME });
    expect((await w.call({ confirm: preview.body.confirmId })).status).toBe(403);
    expect(w.asks.filter((a) => a.ask.confirm === true)).toEqual([]);
    expect(w.audits()).toEqual([]);
  });

  it("an admin is allowed: the preview is the gateway's cost, asked for the caller's own company with no confirm (no key opened, nothing spent), and one confirm row is kept", async () => {
    const w = world();
    w.as(ADMIN_A);
    const preview = await w.call(ask);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ state: "preview", provider: "openai", model: "gpt-6.1-terra", maxCostMicros: 1_200, maxCostUsd: 0.0012 });
    expect(preview.body.confirmId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(w.asks).toEqual([{ companyId: A, ask: { provider: "openai", model: "gpt-6.1-terra" } }]);
    expect(w.confirmRow(A, ADMIN_A)).toMatchObject({ confirmId: preview.body.confirmId, provider: "openai", model: "gpt-6.1-terra", costMicros: 1_200, personId: ADMIN_A, orgId: A });
    expect(w.audits()).toEqual([]);
    // The gateway's own words are not passed on (the broker's fixed note is).
    expect(preview.raw).not.toContain("gateway words");
  });
});

describe("the confirm: single use, audited before the one call", () => {
  it("runs the call once with the cost that was shown, after writing the audit event; a second confirm of the same preview is refused and calls nothing", async () => {
    const w = world();
    w.as(ADMIN_A);
    const preview = await w.call(ask);
    const done = await w.call({ confirm: preview.body.confirmId });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ state: "done", provider: "openai", model: "gpt-6.1-terra", passed: true, result: "passed", costMicros: 300, costUsd: 0.0003 });
    expect(w.asks[1]).toEqual({ companyId: A, ask: { provider: "openai", model: "gpt-6.1-terra", confirm: true, costMicros: 1_200 } });
    expect(w.audits()).toHaveLength(1);
    expect(w.audits()[0]).toMatchObject({ action: "company.model_test_confirmed", actor: { type: "person", id: ADMIN_A } });
    expect(JSON.stringify(w.audits()[0]!.changes)).toContain("gpt-6.1-terra");
    expect(w.confirmRow(A, ADMIN_A)).toBeUndefined();

    const again = await w.call({ confirm: preview.body.confirmId });
    expect(again.body).toMatchObject({ state: "refused", reason: "confirm_used_or_expired" });
    expect(w.asks.filter((a) => a.ask.confirm === true)).toHaveLength(1);
    expect(w.audits()).toHaveLength(1);
  });

  it("two confirms of one preview at the same moment: exactly one call", async () => {
    const w = world();
    w.as(ADMIN_A);
    const preview = await w.call(ask);
    const both = await Promise.all([w.call({ confirm: preview.body.confirmId }), w.call({ confirm: preview.body.confirmId })]);
    expect(both.map((r) => r.body.state).sort()).toEqual(["done", "refused"]);
    expect(w.asks.filter((a) => a.ask.confirm === true)).toHaveLength(1);
    expect(w.audits()).toHaveLength(1);
  });

  it("an expired preview, an older preview replaced by a newer one, and a made-up id are refused: no call, no audit", async () => {
    const w = world();
    w.as(ADMIN_A);
    const first = await w.call(ask);
    const second = await w.call(ask);
    expect((await w.call({ confirm: first.body.confirmId })).body).toMatchObject({ state: "refused", reason: "confirm_used_or_expired" });
    expect((await w.call({ confirm: "00000000-0000-4000-8000-000000000000" })).body).toMatchObject({ state: "refused", reason: "confirm_used_or_expired" });
    w.tick(TEST_MODEL_CONFIRM_MS);
    expect((await w.call({ confirm: second.body.confirmId })).body).toMatchObject({ state: "refused", reason: "confirm_used_or_expired" });
    expect(w.asks.filter((a) => a.ask.confirm === true)).toEqual([]);
    expect(w.audits()).toEqual([]);
  });

  it("a preview is one person's: another admin of the same company, or an admin of another company, cannot confirm it", async () => {
    const w = world();
    w.as(ADMIN_A);
    const preview = await w.call(ask);
    w.as(PERSON);
    expect((await w.call({ confirm: preview.body.confirmId })).body).toMatchObject({ state: "refused", reason: "confirm_used_or_expired" });
    w.as(ADMIN_B);
    expect((await w.call({ confirm: preview.body.confirmId })).body).toMatchObject({ state: "refused", reason: "confirm_used_or_expired" });
    expect(w.asks.filter((a) => a.ask.confirm === true)).toEqual([]);
    // Company B's admin previews on company B, never A.
    await w.call(ask);
    expect(w.asks.at(-1)).toEqual({ companyId: B, ask: { provider: "openai", model: "gpt-6.1-terra" } });
  });

  it("a price that moved since the preview is the gateway's price_changed, never a charge; the person previews again", async () => {
    const w = world({ replies: (a) => (a.confirm === true ? { status: 409, body: { state: "price_changed", maxCostMicros: 2_400, maxCostUsd: 0.0024 } } : PREVIEW) });
    w.as(ADMIN_A);
    const preview = await w.call(ask);
    expect((await w.call({ confirm: preview.body.confirmId })).body).toEqual({ state: "price_changed", maxCostMicros: 2_400, maxCostUsd: 0.0024, requestId: expect.any(String) as unknown });
  });
});

describe("fixed words", () => {
  it("a body that is neither a preview nor a confirm is refused with the fixed words; another method is not served", async () => {
    const w = world();
    w.as(ADMIN_A);
    for (const body of [{}, { provider: "gemini", model: "x" }, { provider: "openai", model: "bad model" }, { ...ask, extra: 1 }, { confirm: "not-a-uuid" }, "not json"]) {
      const refused = await w.call(body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.body.error.message).toBe(TEST_MODEL_BODY_INVALID);
    }
    expect((await w.call(undefined, "GET")).status).toBe(404);
    expect(w.gateway).not.toHaveBeenCalled();
  });

  it("passes on the gateway's refusals from its closed list only; anything else (an unknown reason, a 5xx, a failed call) is the fixed unavailable words", async () => {
    for (const reason of ["no_key", "unpriced", "not_offered", "not_testable"]) {
      const w = world({ replies: () => ({ status: 422, body: { state: "refused", reason } }) });
      w.as(ADMIN_A);
      expect((await w.call(ask)).body, reason).toMatchObject({ state: "refused", reason });
    }
    const dear = world({ replies: () => ({ status: 422, body: { state: "refused", reason: "too_dear", maxCostMicros: 2_000_000 } }) });
    dear.as(ADMIN_A);
    expect((await dear.call(ask)).body).toMatchObject({ state: "refused", reason: "too_dear", maxCostMicros: 2_000_000, maxCostUsd: 2 });
    for (const reply of [() => ({ status: 422, body: { state: "refused", reason: "SECRET provider text" } }), () => ({ status: 503, body: { state: "refused", reason: "unavailable" } }), () => { throw new Error("https://gateway.internal refused"); }]) {
      const w = world({ replies: reply });
      w.as(ADMIN_A);
      const answer = await w.call(ask);
      expect(answer.status).toBe(503);
      expect(answer.body.error.message).toBe(TEST_MODEL_UNAVAILABLE);
      expect(answer.raw).not.toMatch(/SECRET|gateway\.internal/u);
      expect(w.confirmRow(A, ADMIN_A)).toBeUndefined();
    }
  });
});

describe("the broker's call to the gateway", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exported = pair.publicKey.export({ format: "jwk" }) as { n: string; e: string };
  const KID = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
  const signer: TokenSigner = {
    publicJwk: async () => ({ kty: "RSA", n: exported.n, e: exported.e, kid: KID, alg: "RS256", use: "sig", rovara_purpose: TASK_KEY_PURPOSE }) as never,
    sign: async (input) => sign("sha256", input, pair.privateKey),
  };
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;

  it("signs a fresh token for the company with the test route's audience, which the gateway's verifier takes for that route and its offered-models verifier does not", async () => {
    expect(TEST_MODEL_AUDIENCE).toBe(GATEWAY_TEST_MODEL_AUDIENCE);
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => { seen.push({ url: String(url), init: init ?? {} }); return new Response(JSON.stringify(DONE.body), { status: 200 }); }) as typeof fetch;
    const call = gatewayTestModel({ gatewayUrl: "https://gateway.example/", issuer: "https://api.example/v1/auth", signer, fetch: fetchImpl, now: () => Date.parse(TIME) });
    expect(await call(A, { provider: "openai", model: "gpt-6.1-terra", confirm: true, costMicros: 1_200 })).toEqual({ status: 200, body: DONE.body });
    await call(A, { provider: "openai", model: "gpt-6.1-terra" });
    expect(seen.map((s) => s.url)).toEqual([`https://gateway.example/v1/service/companies/${A}/test-model`, `https://gateway.example/v1/service/companies/${A}/test-model`]);
    expect(seen.map((s) => JSON.parse(s.init.body as string) as unknown)).toEqual([{ provider: "openai", model: "gpt-6.1-terra", confirm: true, costMicros: 1_200 }, { provider: "openai", model: "gpt-6.1-terra" }]);
    const tokens = seen.map((s) => String((s.init.headers as Record<string, string>).authorization).replace(/^Bearer /u, ""));
    const claims = tokens.map((t) => decode(t.split(".")[1]!));
    expect(claims[0]).toMatchObject({ aud: TEST_MODEL_AUDIENCE, cid: A });
    expect(claims[0]!.jti).not.toBe(claims[1]!.jti);
    expect(TEST_MODEL_TOKEN_KIND.parse(claims[0])).toBeDefined();
    expect(SERVICE_TOKEN_KIND.parse(claims[0])).toBeUndefined();
    expect(seen[0]!.init.redirect).toBe("error");
  });

  it("never names another company: an unchecked id is refused before anything is signed or sent; an answer too large or too slow is the fixed failure", async () => {
    const fetchImpl = vi.fn(async () => new Response("x".repeat(10_000), { status: 200 })) as unknown as typeof fetch;
    const call = gatewayTestModel({ gatewayUrl: "https://gateway.example", issuer: "https://api.example/v1/auth", signer, fetch: fetchImpl, timeoutMs: 50 });
    await expect(call("org_../other", { provider: "openai", model: "m" })).rejects.toThrow("the model test could not be run just now");
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(call(A, { provider: "openai", model: "m" })).rejects.toThrow("the model test could not be run just now");
    const slow = gatewayTestModel({ gatewayUrl: "https://gateway.example", issuer: "https://api.example/v1/auth", signer, fetch: async () => await new Promise<Response>(() => undefined), timeoutMs: 50 });
    await expect(slow(A, { provider: "openai", model: "m" })).rejects.toThrow("the model test could not be run just now");
  });
  it("the offered list and the test call come from one read of the install's settings: both absent without the gateway's origin, both present with it, and neither signs until it is called", () => {
    const taskTokens = vi.fn(() => ({ signer, issuer: "https://api.example/v1/auth" }));
    expect(companyModelGatewaysFromEnvironment({}, taskTokens)).toEqual({ offered: undefined, testModel: undefined });
    const both = companyModelGatewaysFromEnvironment({ [CORE_MODEL_GATEWAY_URL_VARIABLE]: "https://gateway.example" }, taskTokens);
    expect(typeof both.offered).toBe("function");
    expect(typeof both.testModel).toBe("function");
    expect(taskTokens).not.toHaveBeenCalled();
  });
});
