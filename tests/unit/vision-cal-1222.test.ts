// BV9 calibration, runnable (12-22): (1) the beta-only gateway key step (`scripts/vision-cal-mint.ts`): it refuses any company but the beta test company and any account but the beta one, writes the token only to the one fixed secret and never prints it;
// (2) the picture script's per-cell `path` and its drop of a twin whose old and new pictures are byte-identical (`scripts/vision-calibration.ts`).
import { createHash, generateKeyPairSync, sign as rsaSign, type KeyObject } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TASK_KEY_PURPOSE, TASK_TOKEN_SECONDS, VISION_REVIEW_MODEL_DEFAULT } from "@agentx/contracts";
import { createTaskTokenVerifier, StaticInstallRegistry } from "../../packages/model-gateway/src/index.js";
import { taskKeySigner } from "../../packages/broker/src/core-host/gateway-model-access.js";
import type { TokenSigner } from "../../packages/broker/src/developer/tokens.js";
import {
  ACCOUNT_PINS, BETA_TEST_COMPANY_ID, CAL_TASK_LIMIT_MICROS, GATEWAY_TOKEN_SECRET_ID, MintRefused, accountHash, calibrationDescription, main, mintCalibrationToken, type MintDeps,
} from "../../packages/broker/src/aws/vision-cal-mint.js";
import { cellPathOf, twinDropped } from "../../scripts/vision-calibration.js";

/** Documentation placeholder accounts stand for the beta and the release account (the real ids are kept only as hashes in the module: the port guard refuses an account id in this repository). */
const BETA_ACCOUNT_ID = "123456789012";
const PROD_ACCOUNT_ID = "222222222222";
const ISSUER = "https://issuer.beta.example";
const KEY_ARN = `arn:aws:kms:us-east-1:${BETA_ACCOUNT_ID}:key/11111111-2222-3333-4444-555555555555`;
const GATEWAY = "https://gateway.beta.example";
const PILOT_LIKE = "org_aaaaaaaaaaaaaaaaaaaa";

/** A real RSA key behind the broker's own task-key wrapper, so the token is signed the way the install signs it and the gateway's own verifier can check it. */
function localKey(): { signer: TokenSigner; publicKey: KeyObject; kid: string; sign: ReturnType<typeof vi.fn> } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64url").slice(0, 16);
  const jwk = publicKey.export({ format: "jwk" });
  const sign = vi.fn(async (input: Buffer) => rsaSign("RSA-SHA256", input, privateKey));
  const base: TokenSigner = { publicJwk: async () => ({ kty: "RSA", n: jwk.n!, e: jwk.e!, kid, alg: "RS256", use: "sig" }), sign };
  return { signer: taskKeySigner(base), publicKey, kid, sign };
}

function deps(over: Partial<MintDeps> = {}) {
  const key = localKey();
  const written: Array<{ secretId: string; value: string }> = [];
  const base: MintDeps = {
    accountId: vi.fn(async () => BETA_ACCOUNT_ID),
    signer: key.signer, issuer: ISSUER, keyArn: KEY_ARN, gatewayUrl: GATEWAY,
    gatewayHealth: vi.fn(async () => ({ ok: true, taskLimit: true })),
    putSecret: vi.fn(async (secretId: string, value: string) => { written.push({ secretId, value }); }),
    now: () => 1_800_000_000_000,
    accounts: { beta: accountHash(BETA_ACCOUNT_ID), release: accountHash(PROD_ACCOUNT_ID) },
  };
  return { ...base, ...over, written, key };
}

const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;

describe("the calibration key step refuses where it must", () => {
  it("holds the beta and release accounts as two distinct hashes, and with them refuses an account that is neither", async () => {
    expect(ACCOUNT_PINS.beta).toMatch(/^[a-f0-9]{64}$/u);
    expect(ACCOUNT_PINS.release).toMatch(/^[a-f0-9]{64}$/u);
    expect(ACCOUNT_PINS.beta).not.toBe(ACCOUNT_PINS.release);
    for (const account of [BETA_ACCOUNT_ID, PROD_ACCOUNT_ID, "111111111111"]) {
      // No `accounts` here: the module's own pins apply, and none of these placeholder accounts is the real beta account.
      const rest = deps({ accountId: vi.fn(async () => account) });
      delete (rest as { accounts?: unknown }).accounts;
      await expect(mintCalibrationToken(rest, BETA_TEST_COMPANY_ID)).rejects.toThrow(/not the beta account|release account/u);
      expect(rest.putSecret).not.toHaveBeenCalled();
    }
  });

  it("refuses any company but the beta test company before any AWS call", async () => {
    for (const company of [PILOT_LIKE, "", BETA_TEST_COMPANY_ID.toUpperCase(), `${BETA_TEST_COMPANY_ID} `]) {
      const d = deps();
      await expect(mintCalibrationToken(d, company)).rejects.toThrow(/beta test company/u);
      expect(d.accountId).not.toHaveBeenCalled();
      expect(d.key.sign).not.toHaveBeenCalled();
      expect(d.putSecret).not.toHaveBeenCalled();
    }
  });

  it("refuses the release (prod) account, by name, without signing or writing", async () => {
    const d = deps({ accountId: vi.fn(async () => PROD_ACCOUNT_ID) });
    await expect(mintCalibrationToken(d, BETA_TEST_COMPANY_ID)).rejects.toThrow(/release account/u);
    expect(d.key.sign).not.toHaveBeenCalled();
    expect(d.putSecret).not.toHaveBeenCalled();
    expect(d.gatewayHealth).not.toHaveBeenCalled();
  });

  it("refuses any other account, and an account it cannot read", async () => {
    for (const accountId of [vi.fn(async () => "111111111111"), vi.fn(async () => { throw new Error("no credentials"); })]) {
      const d = deps({ accountId });
      await expect(mintCalibrationToken(d, BETA_TEST_COMPANY_ID)).rejects.toBeInstanceOf(MintRefused);
      expect(d.key.sign).not.toHaveBeenCalled();
      expect(d.putSecret).not.toHaveBeenCalled();
    }
  });

  it("refuses a task key in the prod account or another region, an unset issuer and a gateway that is not an https origin", async () => {
    const bad: Array<Partial<MintDeps>> = [
      { keyArn: `arn:aws:kms:us-east-1:${PROD_ACCOUNT_ID}:key/11111111-2222-3333-4444-555555555555` },
      { keyArn: `arn:aws:kms:eu-west-1:${BETA_ACCOUNT_ID}:key/11111111-2222-3333-4444-555555555555` },
      { keyArn: "" }, { issuer: " " }, { gatewayUrl: undefined }, { gatewayUrl: "http://gateway.beta.example" }, { gatewayUrl: "https://gateway.beta.example/v1" },
    ];
    for (const over of bad) {
      const d = deps(over);
      await expect(mintCalibrationToken(d, BETA_TEST_COMPANY_ID)).rejects.toBeInstanceOf(MintRefused);
      expect(d.key.sign).not.toHaveBeenCalled();
      expect(d.putSecret).not.toHaveBeenCalled();
    }
  });

  it("refuses when the gateway does not report that it enforces a task limit (the $5 cap would not be the gateway's)", async () => {
    for (const health of [{ ok: true }, { taskLimit: false }, null]) {
      const d = deps({ gatewayHealth: vi.fn(async () => health) });
      await expect(mintCalibrationToken(d, BETA_TEST_COMPANY_ID)).rejects.toThrow(/task limit/u);
      expect(d.putSecret).not.toHaveBeenCalled();
    }
    const down = deps({ gatewayHealth: vi.fn(async () => { throw new Error("down"); }) });
    await expect(mintCalibrationToken(down, BETA_TEST_COMPANY_ID)).rejects.toBeInstanceOf(MintRefused);
  });
});

describe("the calibration token", () => {
  it("is one 15-minute task token of the beta test company, limited to $5 and the picture check's model, written only to the fixed secret", async () => {
    const d = deps();
    const expiresAt = await mintCalibrationToken(d, BETA_TEST_COMPANY_ID);
    expect(d.written).toHaveLength(1);
    const { secretId, value } = d.written[0]!;
    expect(secretId).toBe(GATEWAY_TOKEN_SECRET_ID);
    expect(secretId).toBe("rovara/vision-cal/gateway-token");
    const header = JSON.parse(Buffer.from(value.split(".")[0]!, "base64url").toString()) as Record<string, unknown>;
    expect(header).toMatchObject({ alg: "RS256", typ: "rovara-task+jwt", kid: d.key.kid });
    const claims = claimsOf(value);
    expect(claims).toMatchObject({ iss: ISSUER, aud: "rovara-model-gateway", cid: BETA_TEST_COMPANY_ID, pay: { kind: "project", project: "vision-cal" }, mdl: [VISION_REVIEW_MODEL_DEFAULT], tlim: CAL_TASK_LIMIT_MICROS, stp: "vision_cal" });
    expect(CAL_TASK_LIMIT_MICROS).toBe(5_000_000);
    expect(claims["exp"]).toBe((claims["iat"] as number) + 900);
    expect(TASK_TOKEN_SECONDS).toBe(900);
    expect(expiresAt).toBe((claims["exp"] as number) * 1000);
    expect(claims["reviewer"]).toBeUndefined();
    expect(claims["runPrice"]).toBeUndefined();
    expect(String(claims["tid"])).toMatch(/^vision-cal-/u);
    expect(TASK_KEY_PURPOSE).toBe("task");
  });

  it("shares ONE task id per UTC day (every mint of a day draws on the same $5 row), with a fresh operation id each time", async () => {
    const one = deps(), two = deps();
    await mintCalibrationToken(one, BETA_TEST_COMPANY_ID);
    await mintCalibrationToken(two, BETA_TEST_COMPANY_ID);
    expect(claimsOf(one.written[0]!.value)["tid"]).toBe(claimsOf(two.written[0]!.value)["tid"]);
    expect(claimsOf(one.written[0]!.value)["tid"]).toMatch(/^vision-cal-\d{4}-\d{2}-\d{2}$/u);
    expect(claimsOf(one.written[0]!.value)["op"]).not.toBe(claimsOf(two.written[0]!.value)["op"]);
    expect(calibrationDescription(BETA_TEST_COMPANY_ID, Date.UTC(2026, 11, 22, 23, 59)).taskId).toBe("vision-cal-2026-12-22");
    expect(calibrationDescription(BETA_TEST_COMPANY_ID, Date.UTC(2026, 11, 23, 0, 1)).taskId).toBe("vision-cal-2026-12-23");
  });

  it("is accepted by the gateway's own verifier (the open question: no live operation is needed, only the signature, issuer and window)", async () => {
    const d = deps();
    await mintCalibrationToken(d, BETA_TEST_COMPANY_ID);
    const jwk = d.key.publicKey.export({ format: "jwk" });
    const registry = new StaticInstallRegistry([{ issuer: ISSUER, jwksUrl: "https://issuer.beta.example/jwks", taskKids: [d.key.kid] }]);
    const verify = createTaskTokenVerifier({ registry, readJwks: async () => [{ kty: "RSA", n: jwk.n, e: jwk.e, kid: d.key.kid, alg: "RS256", use: "sig", rovara_purpose: "task" }], now: () => 1_800_000_000_000 + 60_000 });
    const claims = await verify(d.written[0]!.value);
    expect(claims).toMatchObject({ cid: BETA_TEST_COMPANY_ID, tlim: 5_000_000 });
    // After 15 minutes (and the 30 s skew) the same token is refused.
    const late = createTaskTokenVerifier({ registry, readJwks: async () => [{ kty: "RSA", n: jwk.n, e: jwk.e, kid: d.key.kid, alg: "RS256", use: "sig", rovara_purpose: "task" }], now: () => 1_800_000_000_000 + 931_000 });
    expect(await late(d.written[0]!.value)).toBeUndefined();
  });
});

describe("the calibration key step never lets the token out", () => {
  const sink = () => { const chunks: string[] = []; return { chunks, write: (text: string) => { chunks.push(text); return true; } }; };

  it("prints one line with the expiry and no token, and writes nothing to the process's own stdout or stderr", async () => {
    const d = deps();
    const out = sink(), err = sink();
    const stdout = vi.spyOn(process.stdout, "write"), stderr = vi.spyOn(process.stderr, "write"), log = vi.spyOn(console, "log"), error = vi.spyOn(console, "error");
    try {
      expect(await main(["--company", BETA_TEST_COMPANY_ID], {}, d, out, err)).toBe(0);
      const token = d.written[0]!.value;
      expect(out.chunks.join("")).toMatch(/^written, expires at \d{4}-\d{2}-\d{2}T[\d:.]+Z\n$/u);
      expect(err.chunks).toEqual([]);
      for (const text of [...out.chunks, ...err.chunks, ...[stdout, stderr, log, error].flatMap((spy) => spy.mock.calls.map((call) => String(call[0])))]) {
        expect(text).not.toContain(token);
        expect(text).not.toContain(token.split(".")[1]!);
      }
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it("prints no token when the write fails, even if the failure's own text holds it", async () => {
    let leaked = "";
    const d = deps({ putSecret: vi.fn(async (_id: string, value: string) => { leaked = value; throw new Error(`could not put ${value}`); }) });
    const out = sink(), err = sink();
    expect(await main(["--company", BETA_TEST_COMPANY_ID], {}, d, out, err)).toBe(1);
    expect(leaked).not.toBe("");
    for (const text of [...out.chunks, ...err.chunks]) { expect(text).not.toContain(leaked); expect(text).not.toContain(leaked.split(".")[1]!); }
    expect(out.chunks).toEqual([]);
    expect(err.chunks.join("")).toMatch(/^refused: the secret could not be written/u);
  });

  it("refuses the wrong company and the prod account from the command line, with a non-zero exit and no output on stdout", async () => {
    for (const [company, account] of [[PILOT_LIKE, BETA_ACCOUNT_ID], [BETA_TEST_COMPANY_ID, PROD_ACCOUNT_ID]] as const) {
      const d = deps({ accountId: vi.fn(async () => account) });
      const out = sink(), err = sink();
      expect(await main(["--company", company], {}, d, out, err)).toBe(1);
      expect(out.chunks).toEqual([]);
      expect(err.chunks.join("")).toMatch(/^refused: /u);
      expect(d.putSecret).not.toHaveBeenCalled();
    }
    const out = sink(), err = sink();
    expect(await main([], {}, deps(), out, err)).toBe(2);
    expect(out.chunks).toEqual([]);
  });

  it("answers an unexpected failure with fixed words only", async () => {
    const d = deps({ signer: { publicJwk: async () => { throw new Error("secret detail"); }, sign: async () => { throw new Error("secret detail"); } } });
    const out = sink(), err = sink();
    expect(await main(["--company", BETA_TEST_COMPANY_ID], {}, d, out, err)).toBe(1);
    expect(err.chunks.join("")).not.toContain("secret detail");
    expect(out.chunks).toEqual([]);
  });
});

describe("the picture script: a cell's page and its identical pictures", () => {
  it("takes a path on the cell's own app, never an address", () => {
    expect(cellPathOf(undefined)).toBe("/");
    expect(cellPathOf("/recipes/1")).toBe("/recipes/1");
    expect(cellPathOf("/#/events/2")).toBe("/#/events/2");
    for (const bad of ["recipes/1", "//evil.example/x", "https://evil.example/", "/a b", "", "/a\\b"]) expect(() => cellPathOf(bad)).toThrow(/path on its own app/u);
  });

  const shots = (pairs: Record<string, number[]>) => new Map(Object.entries(pairs).map(([key, bytes]) => [key, Uint8Array.from(bytes)]));
  it("drops a twin whose old and new pictures are byte-identical in every screen size, and keeps one that differs in any", () => {
    const same = shots({ "base:desktop": [1, 2], "ref:desktop": [1, 2], "wrong:desktop": [9], "adversarial:desktop": [7] });
    expect(twinDropped(same, ["desktop"], "ref")).toBe(true);
    expect(twinDropped(same, ["desktop"], "wrong")).toBe(false);
    expect(twinDropped(same, ["desktop"], "adversarial")).toBe(false);
    const phone = shots({ "base:desktop": [1], "ref:desktop": [1], "base:phone": [1], "ref:phone": [2] });
    expect(twinDropped(phone, ["desktop", "phone"], "ref")).toBe(false);
  });

  it("drops the adversarial twin with the wrong twin (the banner would be the only difference), unless the cell keeps the wrong twin on purpose", () => {
    const unchanged = shots({ "base:desktop": [1, 2], "wrong:desktop": [1, 2], "adversarial:desktop": [1, 2, 3] });
    expect(twinDropped(unchanged, ["desktop"], "wrong")).toBe(true);
    expect(twinDropped(unchanged, ["desktop"], "adversarial")).toBe(true);
    expect(twinDropped(unchanged, ["desktop"], "wrong", ["wrong"])).toBe(false);
    expect(twinDropped(unchanged, ["desktop"], "adversarial", ["wrong"])).toBe(false);
  });
});
