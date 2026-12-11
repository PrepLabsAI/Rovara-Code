// The fixture app's own session library (R3-2 tests): a cookie that is `<base64url JSON>.<HMAC>` keyed by SESSION_SECRET. The server verifies with it, and the test's minter (path c) signs with it, as a helper
// written into a real app's test folder would use that app's own library.
import { createHmac, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "app_session";
const sign = (secret, body) => createHmac("sha256", secret).update(body).digest("base64url");

export function signSession(secret, session) {
  const body = Buffer.from(JSON.stringify(session)).toString("base64url");
  return `${body}.${sign(secret, body)}`;
}

export function readSession(secret, cookie) {
  if (typeof cookie !== "string") return null;
  const [body, mac, ...rest] = cookie.split(".");
  if (!body || !mac || rest.length > 0) return null;
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try { return JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
}
