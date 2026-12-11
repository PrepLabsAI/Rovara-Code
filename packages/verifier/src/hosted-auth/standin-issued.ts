// Package-free (node built-ins only): shared by the stand-in container (which notes what its server issues) and the host-side bridge (which sees what the browser is given).

/**
 * The credentials a stand-in ISSUES while it runs (ID, access and refresh tokens, authorization codes, session cookies): they do not exist when the run starts, so they cannot be registered up front as the
 * run's keys are. This reads one answer (its JSON body, an HTML form's inputs, a URL-encoded form body, its `set-cookie` and its `location`) and returns the values to register as session secrets, so the executor's output scans refuse an output that holds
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

/** The values to register for one credential a stand-in has just made (the whole value, and a JWT's payload and signature parts), whatever shape the answer that carries it takes. */
export function issuedValues(value: string): string[] { const found = new Set<string>(); addValue(found, value); return [...found]; }

const HTML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", "#39": "'", "#x27": "'" };
const decodeEntities = (text: string): string => text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
  const lower = name.toLowerCase();
  if (Object.hasOwn(HTML_ENTITIES, lower)) return HTML_ENTITIES[lower] as string;
  const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : lower.startsWith("#") ? Number.parseInt(lower.slice(1), 10) : Number.NaN;
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
});
const HTML_TAG = /<(input|form)\b([^>]*)>/gi;
const HTML_ATTRIBUTE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
function attributesOf(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(HTML_ATTRIBUTE)) { const name = (match[1] ?? "").toLowerCase(); if (!attributes.has(name)) attributes.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? "")); }
  return attributes;
}
/** An HTML page (a `response_mode=form_post` hand-back): every input whose name looks like a credential, and the query of a form's action. */
function fromHtml(found: Set<string>, html: string): void {
  let tags = 0;
  for (const match of html.matchAll(HTML_TAG)) {
    if (++tags > 256) return;
    const attributes = attributesOf(match[2] ?? "");
    if ((match[1] ?? "").toLowerCase() === "form") { const action = attributes.get("action"); if (action !== undefined) fromLocation(found, action); continue; }
    const name = attributes.get("name"); const value = attributes.get("value");
    if (name !== undefined && value !== undefined && CREDENTIAL_NAME.test(name)) addValue(found, value);
  }
}
function fromLocation(found: Set<string>, location: string): void {
  try { const url = new URL(location, "http://x.invalid"); fromParams(found, url.searchParams); if (url.hash.length > 1) fromParams(found, new URLSearchParams(url.hash.slice(1))); } catch { /* not a URL */ }
}

/** One answer body: JSON, an HTML page's inputs, or a URL-encoded form. */
function fromBody(found: Set<string>, body: string): void {
  if (body.startsWith("{") || body.startsWith("[")) { try { walk(found, JSON.parse(body), "", 0); } catch { /* not JSON: nothing to read */ } }
  else if (body.includes("<")) fromHtml(found, body);
  else if (/^[^\s=&]+=/.test(body)) fromParams(found, new URLSearchParams(body.trimEnd()));
}
function fromCookies(found: Set<string>, setCookie: IssuedAnswer["setCookie"]): void {
  const cookies = setCookie === undefined ? [] : typeof setCookie === "string" ? [setCookie] : setCookie;
  for (const line of cookies) { const pair = line.split(";")[0] ?? ""; const at = pair.indexOf("="); if (at > 0) addValue(found, pair.slice(at + 1)); }
}

export type IssuedAnswer = Readonly<{ body?: string | undefined; setCookie?: string | readonly string[] | undefined; location?: string | undefined }>;
export function issuedCredentials(answer: IssuedAnswer): string[] {
  const found = new Set<string>();
  if (answer.body !== undefined) fromBody(found, answer.body.slice(0, MAX_BODY_CHARS).trimStart());
  fromCookies(found, answer.setCookie);
  if (answer.location !== undefined) fromLocation(found, answer.location);
  return [...found];
}
