import { createPrivateKey, createPublicKey, createSign, createVerify, generateKeyPairSync } from "node:crypto";
import { JwtRefused, parseToken } from "./jwt-hs256.js";

// Package-free on purpose (see `jwt-hs256.ts`). RS256 tokens, as Auth0 and Clerk sign them: the stand-in's per-run RSA key signs, and the public half is served as a key set or given to the app.

const b64 = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

export type RunRsaKey = Readonly<{ privateKeyPem: string; publicKeyPem: string; kid: string }>;

/** A fresh 2048-bit RSA pair for one run. The private half only goes to the stand-in's run-owned config file. */
export function generateRunRsaKey(kid: string): RunRsaKey {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(), kid };
}

/** The base64 lines of a PEM (no armor): each line is a value that must never be printed, so each is registered as a session secret as well as the whole PEM. */
export const pemBodyLines = (pem: string): string[] => pem.split("\n").map((line) => line.trim()).filter((line) => line.length >= 8 && !line.startsWith("-----"));

export function signRs256(payload: Readonly<Record<string, unknown>>, privateKeyPem: string, kid: string, extraHeader: Readonly<Record<string, unknown>> = {}): string {
  const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT", kid, ...extraHeader }));
  const body = b64(JSON.stringify(payload));
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(createPrivateKey(privateKeyPem));
  return `${head}.${body}.${b64(signature)}`;
}

export type VerifyRs256Options = Readonly<{ nowSeconds: number; audience?: string; issuer?: string }>;
/**
 * Checks the token against the run's public key and returns its claims, or throws `JwtRefused` naming why. The only algorithm is RS256: `none`, `HS256` and every other name is refused, so a
 * token cannot choose its own check (the classic key-confusion forgery signs with HS256 using the public key as the secret). `audience` passes when the token's `aud` equals it or lists it.
 */
export function verifyRs256(token: string, publicKeyPem: string, options: VerifyRs256Options): Record<string, unknown> {
  const { head, body, signature, header, payload } = parseToken(token);
  if (header.alg !== "RS256") throw new JwtRefused("algorithm");
  const valid = createVerify("RSA-SHA256").update(`${head}.${body}`).verify(createPublicKey(publicKeyPem), Buffer.from(signature, "base64url"));
  if (!valid) throw new JwtRefused("signature");
  if (typeof payload.exp !== "number" || payload.exp <= options.nowSeconds) throw new JwtRefused("expired");
  if (typeof payload.nbf === "number" && payload.nbf > options.nowSeconds) throw new JwtRefused("not-yet-valid");
  if (options.audience !== undefined) {
    const aud = payload.aud;
    if (!(aud === options.audience || (Array.isArray(aud) && aud.includes(options.audience)))) throw new JwtRefused("audience");
  }
  if (options.issuer !== undefined && payload.iss !== options.issuer) throw new JwtRefused("audience");
  return payload;
}

/** The public key as a JSON web key for `/.well-known/jwks.json` and the Backend API's key set. */
export function publicJwk(publicKeyPem: string, kid: string): Record<string, unknown> {
  return { ...createPublicKey(publicKeyPem).export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
}
