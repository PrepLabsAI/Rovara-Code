// Package-free (node built-ins only): shared by the stand-in container (which notes what its server issues) and the host-side bridge (which sees what the browser is given).

/**
 * The credentials a stand-in ISSUES while it runs (ID, access and refresh tokens, authorization codes, session cookies): they do not exist when the run starts, so they cannot be registered up front as the
 * run's keys are. This reads one answer (its JSON body, its `set-cookie` and its `location`) and returns the values to register as session secrets, so the executor's output scans refuse an output that holds
 * one. A JWT is returned whole and as its payload and signature parts, because a part printed alone is still the credential's own bytes.
 */
export const MIN_ISSUED_LENGTH = 8;
const MAX_ISSUED_LENGTH = 8192;
const MAX_ISSUED_PER_ANSWER = 64;
const MAX_DEPTH = 6;
const MAX_BODY_CHARS = 1024 * 1024;
/** Names whose value is a credential. A field named `id`, `email` or `expires_in` is not. */
const CREDENTIAL_NAME = /token|secret|code$|jwt|session|assertion|password|cookie|apikey|api_key/i;
const JWT = /^[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}$/;

function addValue(found: Set<string>, value: string): void {
  if (value.length < MIN_ISSUED_LENGTH || value.length > MAX_ISSUED_LENGTH || found.size >= MAX_ISSUED_PER_ANSWER) return;
  found.add(value);
  if (JWT.test(value)) for (const part of value.split(".").slice(1)) if (part.length >= 16) found.add(part);
}
function walk(found: Set<string>, value: unknown, name: string, depth: number): void {
  if (depth > MAX_DEPTH) return;
  if (typeof value === "string") { if (CREDENTIAL_NAME.test(name) || JWT.test(value)) addValue(found, value); return; }
  if (Array.isArray(value)) { for (const item of value.slice(0, 32)) walk(found, item, name, depth + 1); return; }
  if (typeof value === "object" && value !== null) for (const [key, item] of Object.entries(value).slice(0, 64)) walk(found, item, key, depth + 1);
}
function fromParams(found: Set<string>, params: URLSearchParams): void { for (const [key, value] of params) if (CREDENTIAL_NAME.test(key)) addValue(found, value); }

export type IssuedAnswer = Readonly<{ body?: string | undefined; setCookie?: string | readonly string[] | undefined; location?: string | undefined }>;
function fromBody(found: Set<string>, text: string | undefined): void {
  const body = text?.slice(0, MAX_BODY_CHARS).trimStart();
  if (body !== undefined && (body.startsWith("{") || body.startsWith("["))) { try { walk(found, JSON.parse(body), "", 0); } catch { /* not JSON: nothing to read */ } }
}
function fromCookies(found: Set<string>, setCookie: IssuedAnswer["setCookie"]): void {
  const cookies = setCookie === undefined ? [] : typeof setCookie === "string" ? [setCookie] : setCookie;
  for (const line of cookies) { const pair = line.split(";")[0] ?? ""; const at = pair.indexOf("="); if (at > 0) addValue(found, pair.slice(at + 1)); }
}
function fromLocation(found: Set<string>, location: string | undefined): void {
  if (location === undefined) return;
  try { const url = new URL(location, "http://x.invalid"); fromParams(found, url.searchParams); if (url.hash.length > 1) fromParams(found, new URLSearchParams(url.hash.slice(1))); } catch { /* not a URL */ }
}
export function issuedCredentials(answer: IssuedAnswer): string[] {
  const found = new Set<string>();
  fromBody(found, answer.body);
  fromCookies(found, answer.setCookie);
  fromLocation(found, answer.location);
  return [...found];
}
