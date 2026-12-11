import { createHmac, timingSafeEqual } from "node:crypto";

// Package-free on purpose: the stand-in container runs this file with a small memory limit and loads nothing but node built-ins (the same rule as `executor/mock-server.ts`).

/** HS256 JSON web tokens, as a self-hosted GoTrue signs and checks them. The only algorithm is HS256: `none`, RS256 and every other name is refused, so a token cannot choose its own check. */
const b64 = (value: Buffer | string): string => Buffer.from(value).toString("base64url");
const MAX_TOKEN_CHARS = 8192;

export type JwtRefusal = "malformed" | "algorithm" | "signature" | "expired" | "not-yet-valid" | "audience" | "issuer";

export class JwtRefused extends Error {
  constructor(readonly reason: JwtRefusal) { super(`token refused: ${reason}`); this.name = "JwtRefused"; }
}

export function signHs256(payload: Readonly<Record<string, unknown>>, secret: string): string {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify(payload));
  return `${head}.${body}.${b64(createHmac("sha256", secret).update(`${head}.${body}`).digest())}`;
}

/** The three parts of a token, its header and its claims, or `malformed`. */
export function parseToken(token: string): { head: string; body: string; signature: string; header: Record<string, unknown>; payload: Record<string, unknown> } {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) throw new JwtRefused("malformed");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]*$/.test(part)) || parts[0] === "" || parts[1] === "") throw new JwtRefused("malformed");
  const [head, body, signature] = parts as [string, string, string];
  let header: unknown; let payload: unknown;
  try { header = JSON.parse(Buffer.from(head, "base64url").toString("utf8")); payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { throw new JwtRefused("malformed"); }
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(header) || !isObject(payload)) throw new JwtRefused("malformed");
  return { head, body, signature, header, payload };
}

/**
 * Checks the token against the run's secret and returns its claims, or throws `JwtRefused` naming why. The signature is compared in constant time. `audience`, when given, must equal the
 * token's `aud`. The clock is the caller's, so a test can move it.
 */
export function verifyHs256(token: string, secret: string, options: { nowSeconds: number; audience?: string }): Record<string, unknown> {
  const { head, body, signature, header, payload } = parseToken(token);
  if (header.alg !== "HS256") throw new JwtRefused("algorithm");
  const expected = createHmac("sha256", secret).update(`${head}.${body}`).digest();
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new JwtRefused("signature");
  if (typeof payload.exp !== "number" || payload.exp <= options.nowSeconds) throw new JwtRefused("expired");
  if (typeof payload.nbf === "number" && payload.nbf > options.nowSeconds) throw new JwtRefused("not-yet-valid");
  if (options.audience !== undefined && payload.aud !== options.audience) throw new JwtRefused("audience");
  return payload;
}
