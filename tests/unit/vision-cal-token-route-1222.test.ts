// BV9 calibration, the key step inside the broker (12-22, owner choice (c)): `POST /v1/admin/vision-cal/token` (packages/broker/src/aws/vision-cal-token-route.ts).
// It refuses outside the beta release, for a non-administrator, for any company but the beta test company (never a pilot), and for a caller who is not an owner or admin of that company; it makes the token with the
// broker's own `mintTaskToken` (so `srcs` and `runPrice` are signed as for a real task), writes it only to the one secret, answers `{ written, expiresAt }` and never lets the token into a response, a log or an error.
import { createHash, generateKeyPairSync, sign as rsaSign, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TASK_KEY_PURPOSE, TASK_TOKEN_SECONDS, VISION_CAL_SECRET_NAME, VISION_CAL_TOKEN_SECRET_ARN_VARIABLE, VISION_REVIEW_MODEL_DEFAULT, type RunPrice } from "@agentx/contracts";
import { createTaskTokenVerifier, StaticInstallRegistry } from "../../packages/model-gateway/src/index.js";
import type { AuthenticatedIdentity } from "../../packages/broker/src/auth.js";
import { hydrateBrokerSettings } from "../../packages/broker/src/aws/broker-environment.js";
import { dispatchAdminHttpRoute } from "../../packages/broker/src/aws/broker-router.js";
import type { AwsBrokerDependencies } from "../../packages/broker/src/aws/broker-types.js";
import type { AdaptedHttpRequest } from "../../packages/broker/src/aws/lambda.js";
import type { CompanyMembershipReader } from "../../packages/broker/src/aws/company-check.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import { runPriceMiss } from "../../packages/broker/src/core/model-gateway/cx-a/run-price.js";
import {
  BETA_TEST_COMPANY_ID, CAL_TASK_LIMIT_MICROS, VISION_CAL_TOKEN_PATH, calibrationDescription, routeVisionCalToken, visionCalEnabled,
  visionCalTokenFromEnvironment, type VisionCalTokenWiring,
} from "../../packages/broker/src/aws/vision-cal-token-route.js";

/** A documentation placeholder for "another company" (a pilot or any customer): the route knows one company only, so no other id is ever special. */
const OTHER_COMPANY = "org_aaaaaaaaaaaaaaaaaaaa";
const ISSUER = "https://issuer.beta.example";
const GATEWAY = "https://gateway.beta.example";
const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:rovara/vision-cal/gateway-token-AbCdEf";
const NOW = 1_800_000_000_000;
const BETA_ENV = { ROVARA_RELEASE_ENVIRONMENT: "beta", [VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]: SECRET_ARN, ROVARA_CORE_MODEL_GATEWAY_URL: GATEWAY } as NodeJS.ProcessEnv;
const ADMIN: AuthenticatedIdentity = { issuer: "https://admin.example", subject: "owner-1", ownerKey: "owner-key-1", isAdministrator: true, claims: {} };

/** A real RSA key behind the broker's own task-key wrapper, so the token is signed as the install signs it and the gateway's own verifier can check it. */
function localKey(): { signer: TokenSigner; publicKey: KeyObject; kid: string; sign: ReturnType<typeof vi.fn> } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
  const jwk = publicKey.export({ format: "jwk" });
  const sign = vi.fn(async (input: Buffer) => rsaSign("RSA-SHA256", input, privateKey));
  const base: TokenSigner = { publicJwk: async () => ({ kty: "RSA", n: jwk.n!, e: jwk.e!, kid, alg: "RS256", use: "sig" }), sign };
  return { signer: taskKeySigner(base), publicKey, kid, sign };
}

const PRICE: RunPrice = { companyId: BETA_TEST_COMPANY_ID, model: VISION_REVIEW_MODEL_DEFAULT, provider: "anthropic", sourceId: "rovara", connectionRevision: "1", catalogModel: VISION_REVIEW_MODEL_DEFAULT, snapshotHash: "a".repeat(64), snapshotVersion: 3, expiresAt: NOW + 3_600_000, inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75, cacheReadUsdPerMillion: 0.3 };

const memberOf = (companyId: string, role: string) => ({ companyOf: async () => companyId, membershipOf: vi.fn(async () => ({ companyId, role: role as "owner" })) }) satisfies CompanyMembershipReader;
/** The error a refused call throws, as a code and words. */
const refusal = async (call: Promise<unknown>): Promise<{ code: string; message: string }> => {
  const error = await call.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  return error as { code: string; message: string };
};

function world(over: { wiring?: Partial<VisionCalTokenWiring>; pin?: readonly string[] | undefined; pinFails?: boolean } = {}) {
  const key = localKey();
  const written: Array<{ secretId: string; value: string }> = [];
  const logs: Array<Record<string, unknown>> = [];
  const pin = vi.fn<(companyId: string) => Promise<readonly string[] | undefined>>(async () => { if (over.pinFails === true) throw new Error("pin unreadable"); return "pin" in over ? over.pin : ["rovara"]; });
  const runPrice = vi.fn(async (companyId: string, model: string): Promise<RunPrice> => ({ ...PRICE, companyId, model }));
  const put = vi.fn(async (secretId: string, value: string) => { written.push({ secretId, value }); });
  const wiring: VisionCalTokenWiring = {
    env: BETA_ENV, now: () => NOW, log: (entry) => { logs.push(entry); },
    taskTokens: () => ({ signer: key.signer, issuer: ISSUER, sourcePin: pin }),
    gatewayHealth: vi.fn(async () => ({ ok: true, taskLimit: true })),
    runPrice,
    putSecret: put,
    ...over.wiring,
  };
  return { key, written, logs, wiring, pin, runPrice, put };
}
const ask = (w: ReturnType<typeof world>, over: { identity?: AuthenticatedIdentity; companies?: CompanyMembershipReader | undefined; method?: string; body?: unknown } = {}) =>
  routeVisionCalToken(w.wiring, over.identity ?? ADMIN, "companies" in over ? over.companies : memberOf(BETA_TEST_COMPANY_ID, "owner"), over.method ?? "POST", "body" in over ? over.body : { companyId: BETA_TEST_COMPANY_ID });
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
const untouched = (w: ReturnType<typeof world>) => { expect(w.key.sign).not.toHaveBeenCalled(); expect(w.put).not.toHaveBeenCalled(); expect(w.runPrice).not.toHaveBeenCalled(); };

describe("the calibration token route reads its secret through the declared setting", () => {
  it("is served when the packed `vc` and the packed gateway reach the broker's environment as the row says, and not when `vc` is absent (a template that is not the beta release's)", () => {
    const packed = (list: string): Record<string, string | undefined> => {
      const env: Record<string, string | undefined> = { ROVARA_RELEASE_ENVIRONMENT: "beta", AGENTX_SETTINGS: list };
      hydrateBrokerSettings(env);
      return env;
    };
    const beta = packed(`gw=gateway.beta.example,vc=${SECRET_ARN}`);
    expect(beta[VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]).toBe(SECRET_ARN);
    expect(SECRET_ARN.length).toBeLessThanOrEqual(127);
    expect(visionCalEnabled(beta as NodeJS.ProcessEnv)).toBe(true);
    const unset = packed("gw=gateway.beta.example,ml=3");
    expect(unset[VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]).toBeUndefined();
    expect(visionCalEnabled(unset as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("the calibration token route refuses where it must", () => {
  it("is not served outside the beta release with its secret and the gateway's origin (a production template carries none of them)", async () => {
    const cases: Array<[string, NodeJS.ProcessEnv]> = [
      ["production", { ...BETA_ENV, ROVARA_RELEASE_ENVIRONMENT: "production" }],
      ["no release environment (a self-hosted install)", { ...BETA_ENV, ROVARA_RELEASE_ENVIRONMENT: undefined }],
      ["an unknown release environment", { ...BETA_ENV, ROVARA_RELEASE_ENVIRONMENT: "Beta" }],
      ["no secret", { ...BETA_ENV, [VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]: undefined }],
      ["an empty secret", { ...BETA_ENV, [VISION_CAL_TOKEN_SECRET_ARN_VARIABLE]: "  " }],
      ["no gateway origin", { ...BETA_ENV, ROVARA_CORE_MODEL_GATEWAY_URL: undefined }],
      ["a gateway address that is not an https origin", { ...BETA_ENV, ROVARA_CORE_MODEL_GATEWAY_URL: "http://gateway.beta.example" }],
    ];
    for (const [name, env] of cases) {
      const w = world({ wiring: { env } });
      expect(visionCalEnabled(env), name).toBe(false);
      await expect(ask(w), name).rejects.toMatchObject({ code: "NOT_FOUND" });
      untouched(w);
      expect(w.wiring.gatewayHealth).not.toHaveBeenCalled();
      expect(visionCalTokenFromEnvironment(env, { taskTokens: w.wiring.taskTokens, secrets: { send: vi.fn() }, log: () => undefined }), name).toBeUndefined();
    }
    await expect(routeVisionCalToken(undefined, ADMIN, memberOf(BETA_TEST_COMPANY_ID, "owner"), "POST", { companyId: BETA_TEST_COMPANY_ID })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const w = world();
    for (const method of ["GET", "PUT", "DELETE"]) await expect(ask(w, { method })).rejects.toMatchObject({ code: "NOT_FOUND" });
    untouched(w);
  });

  it("refuses a caller without the administrator claim, before the body or the membership is read", async () => {
    const w = world();
    const companies = memberOf(BETA_TEST_COMPANY_ID, "owner");
    const refused = await refusal(ask(w, { identity: { ...ADMIN, isAdministrator: false }, companies, body: { companyId: OTHER_COMPANY } }));
    expect(refused.code).toBe("FORBIDDEN");
    expect(refused.message).toMatch(/administrator claim/u);
    expect(companies.membershipOf).not.toHaveBeenCalled();
    untouched(w);
  });

  it("refuses any company but the beta test company, however the body is shaped, without reading the caller's membership or touching a key", async () => {
    for (const body of [{ companyId: OTHER_COMPANY }, { companyId: "" }, { companyId: BETA_TEST_COMPANY_ID.toUpperCase() }, { companyId: `${BETA_TEST_COMPANY_ID} ` }, { companyId: [BETA_TEST_COMPANY_ID] }, { companyId: null }, {}, undefined, null, "x", [], { companyId: BETA_TEST_COMPANY_ID, extra: 1 }]) {
      const w = world();
      const companies = memberOf(BETA_TEST_COMPANY_ID, "owner");
      expect((await refusal(ask(w, { companies, body }))).code, JSON.stringify(body)).toMatch(/^(FORBIDDEN|CONFIG_INVALID)$/u);
      expect(companies.membershipOf).not.toHaveBeenCalled();
      untouched(w);
      expect(w.wiring.gatewayHealth).not.toHaveBeenCalled();
    }
  });

  it("refuses a pilot or customer company's administrator even when they name the beta test company, and a plain member of it", async () => {
    for (const companies of [memberOf(OTHER_COMPANY, "owner"), memberOf(OTHER_COMPANY, "admin"), memberOf(BETA_TEST_COMPANY_ID, "member"), memberOf(BETA_TEST_COMPANY_ID, "viewer"), memberOf(BETA_TEST_COMPANY_ID, "nonsense"), memberOf(BETA_TEST_COMPANY_ID, ""),
      { companyOf: async () => undefined, membershipOf: async () => undefined }, { companyOf: async () => BETA_TEST_COMPANY_ID }, undefined]) {
      const w = world();
      const refused = await refusal(ask(w, { companies }));
      expect(refused.code).toBe("FORBIDDEN");
      expect(refused.message).toMatch(/owner or admin of the beta test company/u);
      untouched(w);
      expect(w.wiring.gatewayHealth).not.toHaveBeenCalled();
      expect(w.logs.map((entry) => entry["event"])).toEqual(["vision_cal.token_refused"]);
    }
  });

  it("accepts an owner and an admin of the beta test company, and reads the caller's own key", async () => {
    for (const role of ["owner", "admin"]) {
      const w = world();
      const companies = memberOf(BETA_TEST_COMPANY_ID, role);
      await expect(ask(w, { companies })).resolves.toMatchObject({ written: true });
      expect(companies.membershipOf).toHaveBeenCalledWith(ADMIN.ownerKey);
    }
  });

  it("answers a membership read that fails as unavailable (never as admin), and mints nothing", async () => {
    const w = world();
    const companies: CompanyMembershipReader = { companyOf: async () => BETA_TEST_COMPANY_ID, membershipOf: async () => { throw new Error("ddb secret detail"); } };
    const error = await ask(w, { companies }).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(String((error as Error).message)).not.toContain("secret detail");
    untouched(w);
  });

  it("refuses, and writes nothing, when the gateway does not report that it enforces a task limit, when the source pin cannot be read, and when there is no run price", async () => {
    for (const health of [{ ok: true }, { taskLimit: false }, null]) {
      const w = world({ wiring: { gatewayHealth: vi.fn(async () => health) } });
      await expect(ask(w)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
      untouched(w);
    }
    const down = world({ wiring: { gatewayHealth: vi.fn(async () => { throw new Error("down"); }) } });
    await expect(ask(down)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    untouched(down);
    const pinned = world({ pinFails: true });
    await expect(ask(pinned)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(pinned.written).toEqual([]);
    expect(pinned.logs.at(-1)).toMatchObject({ event: "vision_cal.token_refused", reason: "not_made" });
    const unpriced = world({ wiring: { runPrice: vi.fn(async () => runPriceMiss("not_priced")) } });
    await expect(ask(unpriced)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(unpriced.written).toEqual([]);
    expect(unpriced.logs.at(-1)).toMatchObject({ event: "vision_cal.token_refused", reason: "not_priced" });
    const noSigner = world({ wiring: { taskTokens: () => undefined } });
    await expect(ask(noSigner)).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(noSigner.written).toEqual([]);
  });
});

describe("the calibration token", () => {
  it("is one 15-minute task token of the beta test company, limited to $5, written only to the beta stack's one secret, with the source pin and the run price a real task's carries", async () => {
    const w = world();
    const answer = await ask(w);
    expect(w.written).toHaveLength(1);
    const { secretId, value } = w.written[0]!;
    // The route writes to the ARN infra gave (the secret's name is the one infra creates).
    expect(secretId).toBe(SECRET_ARN);
    expect(SECRET_ARN).toContain(VISION_CAL_SECRET_NAME);
    expect(JSON.parse(Buffer.from(value.split(".")[0]!, "base64url").toString())).toMatchObject({ alg: "RS256", typ: "rovara-task+jwt", kid: w.key.kid });
    const claims = claimsOf(value);
    expect(claims).toMatchObject({ iss: ISSUER, aud: "rovara-model-gateway", cid: BETA_TEST_COMPANY_ID, pid: "vision-cal", pay: { kind: "project", project: "vision-cal" }, mdl: [VISION_REVIEW_MODEL_DEFAULT], tlim: CAL_TASK_LIMIT_MICROS, stp: "vision_cal" });
    expect(CAL_TASK_LIMIT_MICROS).toBe(5_000_000);
    // exp is 900 s after iat.
    expect(TASK_TOKEN_SECONDS).toBe(900);
    expect(claims["exp"]).toBe((claims["iat"] as number) + 900);
    expect(claims["iat"]).toBe(NOW / 1000);
    // srcs (the company's "Use AI from" choice) and runPrice are signed in, the same code path as a real task's token (mintTaskToken).
    expect(claims["srcs"]).toEqual(["rovara"]);
    expect(w.pin).toHaveBeenCalledWith(BETA_TEST_COMPANY_ID);
    expect(claims["runPrice"]).toEqual(PRICE);
    expect(w.runPrice).toHaveBeenCalledWith(BETA_TEST_COMPANY_ID, VISION_REVIEW_MODEL_DEFAULT);
    expect(claims["reviewer"]).toBeUndefined();
    expect(TASK_KEY_PURPOSE).toBe("task");
    expect(answer).toEqual({ written: true, expiresAt: new Date((claims["exp"] as number) * 1000).toISOString() });
  });

  it("signs a pin of 'no source' as an empty list, and no pin at all as no claim (the legacy behaviour), exactly as a real task's token does", async () => {
    const none = world({ pin: [] });
    await ask(none);
    expect(claimsOf(none.written[0]!.value)["srcs"]).toEqual([]);
    const all = world({ pin: undefined });
    await ask(all);
    expect(claimsOf(all.written[0]!.value)).not.toHaveProperty("srcs");
  });

  it("shares ONE task id per UTC day (every mint of a day draws on the same $5 row), with fresh operation ids each time", async () => {
    const one = world(), two = world();
    await ask(one); await ask(two);
    const a = claimsOf(one.written[0]!.value), b = claimsOf(two.written[0]!.value);
    expect(a["tid"]).toBe(b["tid"]);
    expect(a["tid"]).toMatch(/^vision-cal-\d{4}-\d{2}-\d{2}$/u);
    expect(a["op"]).not.toBe(b["op"]);
    expect(a["ws"]).not.toBe(b["ws"]);
    expect(calibrationDescription(Date.UTC(2026, 11, 22, 23, 59)).taskId).toBe("vision-cal-2026-12-22");
    expect(calibrationDescription(Date.UTC(2026, 11, 23, 0, 1)).taskId).toBe("vision-cal-2026-12-23");
    expect(calibrationDescription(NOW)).toMatchObject({ companyId: BETA_TEST_COMPANY_ID, taskLimitMicros: 5_000_000, models: [VISION_REVIEW_MODEL_DEFAULT] });
  });

  it("is accepted by the gateway's own verifier, and refused after 15 minutes (no live operation is needed, only the signature, issuer and window)", async () => {
    const w = world();
    await ask(w);
    const jwk = w.key.publicKey.export({ format: "jwk" });
    const registry = new StaticInstallRegistry([{ issuer: ISSUER, jwksUrl: "https://issuer.beta.example/jwks", taskKids: [w.key.kid] }]);
    const readJwks = async () => [{ kty: "RSA", n: jwk.n, e: jwk.e, kid: w.key.kid, alg: "RS256", use: "sig", rovara_purpose: "task" }];
    const verify = createTaskTokenVerifier({ registry, readJwks, now: () => NOW + 60_000 });
    expect(await verify(w.written[0]!.value)).toMatchObject({ cid: BETA_TEST_COMPANY_ID, tlim: 5_000_000, srcs: ["rovara"], runPrice: PRICE });
    // 15 minutes and the 30 s skew later, the same token is refused.
    const late = createTaskTokenVerifier({ registry, readJwks, now: () => NOW + 931_000 });
    expect(await late(w.written[0]!.value)).toBeUndefined();
    // Just inside the window it still passes.
    const edge = createTaskTokenVerifier({ registry, readJwks, now: () => NOW + 899_000 });
    expect(await edge(w.written[0]!.value)).toBeDefined();
  });

  it("logs who made it and when, with no token", async () => {
    const w = world();
    await ask(w);
    expect(w.logs).toEqual([{ event: "vision_cal.token_minted", company: BETA_TEST_COMPANY_ID, actor: ADMIN.ownerKey, taskId: `vision-cal-${new Date(NOW).toISOString().slice(0, 10)}`, at: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 900_000).toISOString() }]);
  });
});

describe("the calibration token never leaves the route except into its secret", () => {
  const everything = (w: ReturnType<typeof world>, answer: unknown, seen: readonly string[]): string[] => [JSON.stringify(answer ?? null), JSON.stringify(w.logs), ...seen];
  const noToken = (texts: readonly string[], token: string) => { for (const text of texts) { expect(text).not.toContain(token); expect(text).not.toContain(token.split(".")[1]!); expect(text).not.toContain(token.split(".")[2]!); } };

  it("holds the token out of the answer, the log, the console and the process output on success", async () => {
    const w = world();
    const seen: string[] = [];
    const capture = (...args: unknown[]): boolean => { seen.push(args.map(String).join(" ")); return true; };
    vi.spyOn(process.stdout, "write").mockImplementation(capture);
    vi.spyOn(process.stderr, "write").mockImplementation(capture);
    for (const method of ["log", "error", "warn", "info"] as const) vi.spyOn(console, method).mockImplementation(capture);
    try {
      const answer = await ask(w);
      expect(Object.keys(answer).sort()).toEqual(["expiresAt", "written"]);
      noToken(everything(w, answer, seen), w.written[0]!.value);
    } finally { vi.restoreAllMocks(); }
  });

  it("holds the token out of the error and the log when the write fails, even if the failure's own text holds it", async () => {
    let leaked = "";
    const w = world({ wiring: { putSecret: vi.fn(async (_id: string, value: string) => { leaked = value; throw new Error(`could not put ${value}`); }) } });
    const error = await ask(w).catch((caught: unknown) => caught as Error);
    expect(leaked).not.toBe("");
    expect(error).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    noToken([String((error as Error).message), String((error as Error).stack ?? ""), JSON.stringify(error), JSON.stringify(w.logs)], leaked);
    expect(w.logs.at(-1)).toMatchObject({ event: "vision_cal.token_refused", reason: "not_written" });
  });

  it("answers a signer or price failure with fixed words only", async () => {
    const boom = { publicJwk: async () => { throw new Error("secret detail"); }, sign: async () => { throw new Error("secret detail"); } } as TokenSigner;
    for (const wiring of [{ taskTokens: () => ({ signer: boom, issuer: ISSUER }) }, { runPrice: async () => { throw new Error("secret detail"); } }, { gatewayHealth: async () => { throw new Error("secret detail"); } }] as Array<Partial<VisionCalTokenWiring>>) {
      const w = world({ wiring });
      const error = await ask(w).catch((caught: unknown) => caught as Error);
      expect(error).toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
      for (const text of [String((error as Error).message), JSON.stringify(w.logs)]) expect(text).not.toContain("secret detail");
      expect(w.written).toEqual([]);
    }
  });

  it("is wired for the broker with the secret write as one PutSecretValue on the secret's ARN, and only in the beta release", async () => {
    const sent: Array<{ input: Record<string, unknown> }> = [];
    const w = world();
    const wiring = visionCalTokenFromEnvironment(BETA_ENV, { taskTokens: w.wiring.taskTokens, secrets: { send: async (command) => { sent.push(command as unknown as { input: Record<string, unknown> }); return {}; } }, log: () => undefined });
    expect(wiring).toBeDefined();
    await wiring!.putSecret(SECRET_ARN, "a-value");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input).toEqual({ SecretId: SECRET_ARN, SecretString: "a-value" });
    expect(visionCalTokenFromEnvironment({ ...BETA_ENV, ROVARA_RELEASE_ENVIRONMENT: "production" }, { taskTokens: w.wiring.taskTokens, secrets: { send: vi.fn() }, log: () => undefined })).toBeUndefined();
  });
});

describe("the route is reached through the admin routes", () => {
  const dispatch = (dependencies: Partial<AwsBrokerDependencies>, body: unknown) => {
    const request: AdaptedHttpRequest = { method: "POST", path: VISION_CAL_TOKEN_PATH, headers: {}, requestId: "req-1", body: JSON.stringify(body) };
    return dispatchAdminHttpRoute(dependencies as AwsBrokerDependencies, ADMIN, request, new URL(VISION_CAL_TOKEN_PATH, "https://agentx.invalid"), { adminChanges: undefined, adminReads: {} } as never);
  };

  it("answers { written, expiresAt } (and the broker's requestId) for the beta administrator, and 'not served' where the wiring is absent", async () => {
    const w = world();
    const companies = memberOf(BETA_TEST_COMPANY_ID, "owner");
    const served = await dispatch({ visionCalToken: w.wiring, developer: { companies } as never }, { companyId: BETA_TEST_COMPANY_ID });
    expect(served.statusCode).toBe(200);
    expect(JSON.parse(served.body)).toEqual({ written: true, expiresAt: new Date(NOW + 900_000).toISOString(), requestId: "req-1" });
    expect(served.body).not.toContain(w.written[0]!.value);
    await expect(dispatch({ developer: { companies } as never }, { companyId: BETA_TEST_COMPANY_ID })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // The legacy deployment's sign-in (linking) carries the same membership reader.
    const legacy = world();
    expect(JSON.parse((await dispatch({ visionCalToken: legacy.wiring, linking: { companies } as never }, { companyId: BETA_TEST_COMPANY_ID })).body)).toMatchObject({ written: true });
  });
});
