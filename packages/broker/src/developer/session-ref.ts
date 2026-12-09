// AUTH-SESSIONS: the two values derived from a session id that may leave the sign-in server, so the id itself (the browser's login cookie) never does. Both are domain-separated sha256 digests of the id, and
// neither can be turned back into it: the list's per-session handle (`sessionRefOf`) and the session's CSRF value (`csrfOf`). The row families that hold the person's session index live under one key per person.
import { createHash, timingSafeEqual } from "node:crypto";

/** The partition of one person's security rows: their session index (sort key `SESSION#<ref>`) and their sign-in alerts (`ALERT#<id>`). */
export const personSecurityKey = (developerId: string): string => `PERSON_SECURITY#${developerId}`;

/** The handle of a session in its owner's list: 32 lower-case hex characters. */
export function sessionRefOf(sessionId: string): string {
  return createHash("sha256").update(`rovara:session-ref:v1:${sessionId}`, "utf8").digest("hex").slice(0, 32);
}

/** The CSRF value of a session: 64 lower-case hex characters, the same for the same session. A write on a person's sessions or alerts must carry it. */
export function csrfOf(sessionId: string): string {
  return createHash("sha256").update(`rovara:person-csrf:v1:${sessionId}`, "utf8").digest("hex");
}

/** Whether `presented` is the session's CSRF value, in constant time. Anything that is not 64 hex characters (a missing header, a guess) is no match. */
export function sameCsrf(sessionId: string, presented: unknown): boolean {
  if (typeof presented !== "string" || !/^[a-f0-9]{64}$/.test(presented)) return false;
  return timingSafeEqual(Buffer.from(csrfOf(sessionId), "hex"), Buffer.from(presented, "hex"));
}
