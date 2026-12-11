import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * The session cookie of Auth0's server SDKs (`express-openid-connect`, `nextjs-auth0`): a compact JWE with `alg: dir` and `enc: A256GCM`, whose key is derived from the app's `AUTH0_SECRET` with
 * HKDF-SHA256 (empty salt, info `JWE CEK`, 32 bytes). Checked on 2026-12-10 against express-openid-connect 2.20.2 (`lib/crypto.js`, `lib/appSession.js`), @auth0/nextjs-auth0 3.8.0 and 4.34.0
 * (`dist/server/cookies.js`). Node built-ins only, so the stand-in needs no JOSE package; the tests decrypt with the real libraries' own code path in scratch, not here.
 */
export const COOKIE_KEY_INFO = "JWE CEK";
export const COOKIE_KEY_BYTES = 32;

export const deriveSessionKey = (secret: string): Buffer => Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), COOKIE_KEY_INFO, COOKIE_KEY_BYTES));

const b64 = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/** Compact JWE: `protected..iv.ciphertext.tag`. The protected header (base64url, as written) is the associated data. `random` is a test seam for the 96-bit nonce. */
export function encryptSessionCookie(plaintext: string, secret: string, header: Readonly<Record<string, unknown>>, random: (bytes: number) => Buffer = randomBytes): string {
  const protectedHeader = b64(JSON.stringify({ alg: "dir", enc: "A256GCM", ...header }));
  const iv = random(12);
  const cipher = createCipheriv("aes-256-gcm", deriveSessionKey(secret), iv);
  cipher.setAAD(Buffer.from(protectedHeader, "ascii"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${protectedHeader}..${b64(iv)}.${b64(ciphertext)}.${b64(cipher.getAuthTag())}`;
}

export type DecryptedSessionCookie = Readonly<{ header: Record<string, unknown>; plaintext: string }>;
/** Opens a cookie made with `secret`, or returns null (wrong key, changed bytes, wrong algorithm). A test helper and the check that the stand-in's own cookies are the library's format. */
export function decryptSessionCookie(compact: string, secret: string): DecryptedSessionCookie | null {
  const parts = compact.split(".");
  if (parts.length !== 5 || parts[1] !== "") return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (header.alg !== "dir" || header.enc !== "A256GCM") return null;
    const decipher = createDecipheriv("aes-256-gcm", deriveSessionKey(secret), Buffer.from(parts[2]!, "base64url"), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(parts[0]!, "ascii"));
    decipher.setAuthTag(Buffer.from(parts[4]!, "base64url"));
    return { header, plaintext: Buffer.concat([decipher.update(Buffer.from(parts[3]!, "base64url")), decipher.final()]).toString("utf8") };
  } catch { return null; }
}
