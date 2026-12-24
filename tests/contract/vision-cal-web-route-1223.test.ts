// BV9 calibration, the web app's way in (12-23): the beta web origin reaches the broker only through the developer routes (never /v1/admin), so the SAME token route is also served as
// `POST /v1/dev/company/vision-cal/token` for the web app's own sign-in client, through the real developer dispatcher. No second mint: both routes run `mintForMember` (aws/vision-cal-token-route.ts).
// Served only where the broker has the wiring (the beta release with the secret's ARN `vc` and the gateway's origin); the web app's client only; a live owner or admin of the beta test company only; that
// company only; the answer is `{ written, expiresAt }` and the token goes into the one secret and nowhere else.
import { createHash, generateKeyPairSync, sign as rsaSign } from "node:crypto";
import type { PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { describe, expect, it, vi } from "vitest";
import { signInClientKey, VISION_CAL_TOKEN_SECRET_ARN_VARIABLE, type RunPrice } from "@agentx/contracts";
import { ROUTES } from "@preplabsai/rovara-code-api";
import { companyRouteHarness, TIME } from "../support/company-route-harness.js";
import { companyMembershipFromDynamo, membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { BETA_TEST_COMPANY_ID, VISION_CAL_WEB_PATH, VISION_CAL_WORDS, visionCalTokenFromEnvironment, type VisionCalTokenWiring } from "../../packages/broker/src/aws/vision-cal-token-route.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";

const NOW = Date.parse(TIME);
const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:rovara/vision-cal/gateway-token-AbCdEf";
const BETA_ENV = { ROVARA_RELEASE_ENVIRONMENT: "beta", [VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]: SECRET_ARN, ROVARA_CORE_MODEL_GATEWAY_URL: "https://gateway.beta.example" } as NodeJS.ProcessEnv;
/** A company that is not the beta test company (a documentation placeholder; the route knows one company only). */
const OTHER_COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const OWNER = "a".repeat(64), ADMIN = "b".repeat(64), MEMBER = "c".repeat(64), OTHER_ADMIN = "e".repeat(64);
type Answer = Record<string, unknown> & { error?: { code: string; message: string } };

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
  const jwk = publicKey.export({ format: "jwk" });
  const base: TokenSigner = { publicJwk: async () => ({ kty: "RSA", n: jwk.n!, e: jwk.e!, kid, alg: "RS256", use: "sig" }), sign: vi.fn(async (input: Buffer) => rsaSign("RSA-SHA256", input, privateKey)) };
  return taskKeySigner(base);
}

function world(options: { env?: NodeJS.ProcessEnv | "none"; putFails?: boolean } = {}) {
  const h = companyRouteHarness();
  const written: Array<{ secretId: string; value: string }> = [];
  const logs: Array<Record<string, unknown>> = [];
  const key = signer();
  const price = (companyId: string, model: string): RunPrice => ({ companyId, model, provider: "anthropic", sourceId: "rovara", connectionRevision: "1", catalogModel: model, snapshotHash: "a".repeat(64), snapshotVersion: 3, expiresAt: NOW + 3_600_000, inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75, cacheReadUsdPerMillion: 0.3 });
  const sent = vi.fn(async (command: PutSecretValueCommand) => {
    if (options.putFails === true) throw new Error(`could not put ${command.input.SecretString}`);
    written.push({ secretId: command.input.SecretId ?? "", value: command.input.SecretString ?? "" });
  });
  const base = visionCalTokenFromEnvironment(options.env === "none" ? {} : options.env ?? BETA_ENV, { taskTokens: () => ({ signer: key, issuer: "https://issuer.beta.example", sourcePin: async () => ["rovara"] }), secrets: { send: sent }, log: (entry) => logs.push(entry) });
  const wiring: VisionCalTokenWiring | undefined = base === undefined ? undefined : { ...base, now: () => NOW, gatewayHealth: async () => ({ ok: true, taskLimit: true }), runPrice: async (companyId, model) => price(companyId, model) };
  h.deps.now = () => NOW;
  h.deps.companies = companyMembershipFromDynamo(h.db, "SignIn");
  if (wiring !== undefined) h.deps.developer.visionCalToken = wiring;
  const member = (personId: string, companyId: string, role: "owner" | "admin" | "member") => {
    h.db.set({ ...membershipKey(personId), entityType: "COMPANY_MEMBERSHIP", personId, companyId, role, joinedAt: TIME });
    h.db.set({ pk: `SESSION#session-${personId}`, sk: "META", developerId: personId, amr: "slack", clientId: "client-web", startedAt: TIME, endsAt: NOW / 1000 + 86_400 });
    h.db.set({ pk: `DEVELOPER#${personId}`, sk: "META", displayName: `Person ${personId.slice(0, 1)}` });
  };
  member(OWNER, BETA_TEST_COMPANY_ID, "owner"); member(ADMIN, BETA_TEST_COMPANY_ID, "admin"); member(MEMBER, BETA_TEST_COMPANY_ID, "member"); member(OTHER_ADMIN, OTHER_COMPANY, "admin");
  h.db.set({ ...signInClientKey("client-web"), entityType: "SIGN_IN_CLIENT", clientId: "client-web", installLevel: true, name: "Cloud", audience: "cloud-app", redirectUris: [], loopback: false, secretHash: "a".repeat(64), fullAccess: true, webApp: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", updatedBy: "operator" });
  h.claims["azp"] = "client-web"; h.claims["scope"] = "tasks:read";
  const as = (personId: string) => { h.claims.sub = personId; h.claims.sid = `session-${personId}`; };
  const call = async (body: unknown, extras: { method?: string; authorization?: string } = {}) => {
    const authorization = extras.authorization ?? `Bearer e30.${Buffer.from(JSON.stringify({ azp: "client-web" })).toString("base64url")}.sig`;
    const answer = await h.read(VISION_CAL_WEB_PATH, { method: extras.method ?? "POST", headers: { authorization }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: answer.statusCode, body: JSON.parse(answer.body) as Answer, raw: answer.body };
  };
  return { h, as, call, written, logs, sent, key };
}
const ask = { companyId: BETA_TEST_COMPANY_ID };

describe("the web route is in the route table, as the web app's own client's full-access row", () => {
  it("is one POST row, full access (the web-app-only check is the handler's, so the contract digest is untouched)", () => {
    expect(ROUTES.filter((route) => route.path === VISION_CAL_WEB_PATH)).toEqual([{ method: "POST", path: VISION_CAL_WEB_PATH, requires: "full" }]);
    expect(VISION_CAL_WEB_PATH).toBe("/v1/dev/company/vision-cal/token");
  });
});

describe("served on the beta release with its secret", () => {
  it.each([["an owner", OWNER], ["an admin", ADMIN]])("%s of the beta test company: writes ONE token into the one secret and answers only { written, expiresAt }", async (_name, person) => {
    const w = world();
    w.as(person);
    const answer = await w.call(ask);
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.body).sort()).toEqual(["expiresAt", "requestId", "written"]);
    expect(answer.body).toMatchObject({ written: true, expiresAt: new Date(NOW + 900_000).toISOString() });
    expect(w.written).toHaveLength(1);
    expect(w.written[0]!.secretId).toBe(SECRET_ARN);
    // The token is a task token of the beta test company with the $5 limit (the shared mint's claims), and it is in the secret only.
    const claims = JSON.parse(Buffer.from(w.written[0]!.value.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ cid: BETA_TEST_COMPANY_ID, tlim: 5_000_000, srcs: ["rovara"] });
    expect(w.logs).toEqual([expect.objectContaining({ event: "vision_cal.token_minted", company: BETA_TEST_COMPANY_ID, actor: person })]);
  });

  it("never puts the token in the answer, the log or an error, on success or when the write fails (even if the failure's own text holds it)", async () => {
    const ok = world();
    ok.as(OWNER);
    const done = await ok.call(ask);
    const token = ok.written[0]!.value;
    for (const text of [done.raw, JSON.stringify(ok.logs)]) { expect(text).not.toContain(token); expect(text).not.toContain(token.split(".")[2]!); }

    const bad = world({ putFails: true });
    bad.as(OWNER);
    const failed = await bad.call(ask);
    expect(failed.status).toBe(503);
    expect(failed.body.error).toMatchObject({ code: "RUNTIME_UNAVAILABLE", message: VISION_CAL_WORDS.notWritten });
    expect(bad.written).toEqual([]);
    // What the signer was asked to sign is the token's payload; nothing of it is in the answer or the log.
    const leaked = vi.mocked(bad.sent).mock.calls[0]![0].input.SecretString ?? "";
    expect(leaked).not.toBe("");
    for (const text of [failed.raw, JSON.stringify(bad.logs)]) { expect(text).not.toContain(leaked); expect(text).not.toContain(leaked.split(".")[2]!); }
  });
});

describe("not served without the beta release's secret", () => {
  it.each([
    ["a production template (no `vc`, no beta stage)", { ...BETA_ENV, ROVARA_RELEASE_ENVIRONMENT: "production", [VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]: undefined }],
    ["production even with a secret variable", { ...BETA_ENV, ROVARA_RELEASE_ENVIRONMENT: "production" }],
    ["the beta stage without `vc`", { ...BETA_ENV, [VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]: undefined }],
    ["no environment at all", "none"],
  ] as Array<[string, NodeJS.ProcessEnv | "none"]>)("%s: the route is unknown (404), before the caller is even authenticated, and nothing is signed or written", async (_name, env) => {
    const w = world({ env });
    w.as(OWNER);
    const answer = await w.call(ask);
    expect(answer.status).toBe(404);
    expect(w.written).toEqual([]);
    expect(w.sent).not.toHaveBeenCalled();
    expect(w.logs).toEqual([]);
  });
});

describe("who may ask and for which company", () => {
  it("a plain member of the beta test company is refused: no token, no write", async () => {
    const w = world();
    w.as(MEMBER);
    const answer = await w.call(ask);
    expect(answer.status).toBe(403);
    expect(answer.body.error).toMatchObject({ code: "FORBIDDEN", message: VISION_CAL_WORDS.notAdminOfCompany });
    expect(w.written).toEqual([]);
    expect(w.logs).toEqual([expect.objectContaining({ event: "vision_cal.token_refused", reason: "not_admin_of_company" })]);
  });

  it("an admin of ANOTHER company is refused, even naming the beta test company", async () => {
    const w = world();
    w.as(OTHER_ADMIN);
    expect((await w.call(ask)).status).toBe(403);
    expect(w.written).toEqual([]);
  });

  it("an owner naming another company (a pilot or any customer) is refused before anything is read: no token, no write", async () => {
    const w = world();
    w.as(OWNER);
    for (const companyId of [OTHER_COMPANY, "org_3k9u7sknqunxqpzydgtc", ""]) {
      const answer = await w.call({ companyId });
      expect(answer.status, companyId).toBe(403);
      expect(answer.body.error?.message, companyId).toBe(VISION_CAL_WORDS.wrongCompany);
    }
    expect(w.written).toEqual([]);
  });

  it("a malformed body (extra keys, no company, not JSON) is refused", async () => {
    const w = world();
    w.as(OWNER);
    for (const body of [{}, { companyId: BETA_TEST_COMPANY_ID, extra: 1 }, { company: BETA_TEST_COMPANY_ID }]) expect((await w.call(body)).status).toBe(400);
    expect((await w.call("{not json")).status).toBe(400);
    expect(w.written).toEqual([]);
  });

  it("only the web app's own client reaches it: the CLI token and a full-access client that is not the web app are refused", async () => {
    const w = world();
    w.as(OWNER);
    // The CLI's own token: no client in the token, none on the session.
    delete w.h.claims["azp"];
    w.h.db.set({ pk: `SESSION#session-${OWNER}`, sk: "META", developerId: OWNER, amr: "slack", startedAt: TIME, endsAt: NOW / 1000 + 86_400 });
    const cli = await w.call(ask, { authorization: `Bearer e30.${Buffer.from(JSON.stringify({})).toString("base64url")}.sig` });
    expect(cli.status).toBe(403);
    // Refused by the web-app-only check itself, not by some earlier step.
    expect(cli.body.error).toMatchObject({ code: "FORBIDDEN", message: "This is done on the Rovara website, not from a tool." });
    w.h.db.set({ ...signInClientKey("client-tool"), entityType: "SIGN_IN_CLIENT", clientId: "client-tool", installLevel: true, name: "Tool", audience: "tool", redirectUris: [], loopback: false, secretHash: "a".repeat(64), fullAccess: true, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", updatedBy: "operator" });
    w.h.db.set({ pk: `SESSION#session-${OWNER}`, sk: "META", developerId: OWNER, amr: "slack", clientId: "client-tool", startedAt: TIME, endsAt: NOW / 1000 + 86_400 });
    w.h.claims["azp"] = "client-tool";
    const tool = await w.call(ask, { authorization: `Bearer e30.${Buffer.from(JSON.stringify({ azp: "client-tool" })).toString("base64url")}.sig` });
    expect(tool.status).toBe(403);
    expect(tool.body.error).toMatchObject({ code: "FORBIDDEN", message: "This is done on the Rovara website, not from a tool." });
    expect(w.sent).not.toHaveBeenCalled();
    expect(w.written).toEqual([]);
  });

  it("only POST: a GET is unknown", async () => {
    const w = world();
    w.as(OWNER);
    expect((await w.call(undefined, { method: "GET" })).status).toBe(404);
    expect(w.written).toEqual([]);
  });
});
