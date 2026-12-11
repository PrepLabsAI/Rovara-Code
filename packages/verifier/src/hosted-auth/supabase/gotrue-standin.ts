import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { JwtRefused, signHs256, verifyHs256 } from "../jwt-hs256.js";
import { issuedValues } from "../standin-issued.js";

// Package-free (node built-ins and sibling package-free files only): this file runs in the stand-in container, which has a small memory limit.

/**
 * Rovara's stand-in for Supabase Auth (GoTrue) inside the run's sandbox. It serves the few endpoints `supabase-js` and `@supabase/ssr` use for password sign-in, refresh, `getUser`, sign-out and the
 * key set, and nothing else (no sign-up, no admin API, no OAuth: those answer 404). Every token is an HS256 JWT signed with the RUN's secret, the scheme a self-hosted GoTrue uses. It holds only the
 * accounts of this run; a token signed with any other key is refused, and so is a request whose `apikey` is not an anon or service key signed with the run's secret.
 */
export type GoTrueAccount = Readonly<{ id: string; email: string; password: string; role: string; userMetadata?: Readonly<Record<string, unknown>> }>;
export type GoTrueLedgerLine = Readonly<{ method: string; path: string; status: number; at: string }>;
export type GoTrueStandInConfig = Readonly<{
  jwtSecret: string;
  /** The origin the app and the browser know the stand-in by (`http://standin-supabase:54321`): the issuer of every token is `<publicOrigin>/auth/v1`. */
  publicOrigin: string;
  accounts: readonly GoTrueAccount[];
  accessTtlSeconds?: number;
  now?: () => number;
  /** Called once per request with the method, path and status only: never a body, a header or a token. */
  record?: (line: GoTrueLedgerLine) => void;
  /** Gets each access token and refresh token the moment it is made. */
  issued?: (value: string) => void;
}>;
export type GoTrueHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;

const MAX_BODY_BYTES = 64 * 1024;
const MAX_FAILED_SIGN_INS = 50;
const MAX_REFRESH_TOKENS = 1000;
const MAX_REVOKED_SESSIONS = 1000;
const ALLOWED_KEY_ROLES = new Set(["anon", "service_role"]);
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "600",
} as const;
export const GOTRUE_NOT_SERVED_MESSAGE = "not served by the Rovara stand-in";

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
const sameText = (left: string, right: string): boolean => timingSafeEqual(digest(left), digest(right));

class BodyTooLarge extends Error {}
async function readBody(request: IncomingMessage): Promise<string> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const piece = chunk as Buffer; size += piece.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge("request body is too large");
    chunks.push(piece);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The user object GoTrue returns (`/user`, and inside every session). The role the app reads lives in `app_metadata.role`, as an admin sets it. */
export function gotrueUserOf(account: GoTrueAccount) {
  return { id: account.id, aud: "authenticated", role: "authenticated", email: account.email, email_confirmed_at: new Date(0).toISOString(), phone: "",
    app_metadata: { provider: "email", providers: ["email"], role: account.role }, user_metadata: account.userMetadata ?? {}, identities: [], created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), is_anonymous: false };
}
/** The access token of one session: the same claims the stand-in issues at sign-in, so a session Rovara mints (path c) and one the stand-in issues are indistinguishable to the app. */
export function gotrueAccessToken(account: GoTrueAccount, input: { issuer: string; secret: string; sessionId: string; issuedAt: number; ttlSeconds: number }): string {
  return signHs256({ iss: input.issuer, aud: "authenticated", sub: account.id, email: account.email, phone: "", role: "authenticated", aal: "aal1", amr: [{ method: "password", timestamp: input.issuedAt }],
    session_id: input.sessionId, app_metadata: { provider: "email", providers: ["email"], role: account.role }, user_metadata: account.userMetadata ?? {}, is_anonymous: false, iat: input.issuedAt, exp: input.issuedAt + input.ttlSeconds }, input.secret);
}
/** The issuer a token names: `<public origin>/auth/v1`. */
export const gotrueIssuer = (publicOrigin: string): string => `${publicOrigin.replace(/\/$/, "")}/auth/v1`;

type Answer = { status: number; body: unknown };
const BAD_JWT: Answer = { status: 401, body: { code: 401, error_code: "bad_jwt", msg: "invalid JWT" } };
const NOT_SERVED: Answer = { status: 404, body: { msg: GOTRUE_NOT_SERVED_MESSAGE } };
const INVALID_CREDENTIALS: Answer = { status: 400, body: { code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" } };

/** The JSON object a request carries, `{}` for any other JSON; a thrown `BodyTooLarge` or syntax error is the caller's answer. */
async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(await readBody(request));
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export function createGoTrueHandler(config: GoTrueStandInConfig): GoTrueHandler {
  const now = config.now ?? (() => Date.now());
  const ttl = config.accessTtlSeconds ?? 3600;
  const issuer = gotrueIssuer(config.publicOrigin);
  const refreshTokens = new Map<string, { accountId: string; sessionId: string }>();
  const revokedSessions = new Set<string>();
  let failedSignIns = 0;
  const seconds = (): number => Math.floor(now() / 1000);
  const noteIssued = (value: string): string => { if (config.issued !== undefined) { try { for (const part of issuedValues(value)) config.issued(part); } catch { /* noting never changes the answer */ } } return value; };

  function issueSession(account: GoTrueAccount, sessionId: string) {
    const issuedAt = seconds();
    const accessToken = noteIssued(gotrueAccessToken(account, { issuer, secret: config.jwtSecret, sessionId, issuedAt, ttlSeconds: ttl }));
    if (refreshTokens.size >= MAX_REFRESH_TOKENS) refreshTokens.delete(refreshTokens.keys().next().value as string);
    const refreshToken = noteIssued(randomBytes(12).toString("base64url"));
    refreshTokens.set(refreshToken, { accountId: account.id, sessionId });
    return { access_token: accessToken, token_type: "bearer", expires_in: ttl, expires_at: issuedAt + ttl, refresh_token: refreshToken, user: gotrueUserOf(account) };
  }

  /** The `apikey` the client library sends on every call: an anon or service key signed with this run's secret. A missing or foreign key is refused, as the hosted gateway refuses it. */
  function apiKeyRefusal(request: IncomingMessage): Answer | null {
    const key = request.headers.apikey;
    if (typeof key !== "string" || key === "") return { status: 401, body: { message: "No API key found in request", hint: "No `apikey` request header or url param was found." } };
    try {
      const claims = verifyHs256(key, config.jwtSecret, { nowSeconds: seconds() });
      if (typeof claims.role !== "string" || !ALLOWED_KEY_ROLES.has(claims.role)) throw new JwtRefused("audience");
      return null;
    } catch { return { status: 401, body: { message: "Invalid API key", hint: "The key was not made by this run's stand-in." } }; }
  }

  /** The claims of the request's bearer token, or null when it is missing, forged, expired or for another audience. */
  function bearerClaims(request: IncomingMessage): Record<string, unknown> | null {
    try { return verifyHs256(String(request.headers.authorization ?? "").replace(/^Bearer /i, ""), config.jwtSecret, { nowSeconds: seconds(), audience: "authenticated" }); } catch { return null; }
  }

  const accountByLogin = (email: unknown): GoTrueAccount | undefined => (typeof email === "string" ? config.accounts.find((item) => item.email.toLowerCase() === email.trim().toLowerCase()) : undefined);

  function passwordGrant(input: Record<string, unknown>): Answer {
    if (failedSignIns >= MAX_FAILED_SIGN_INS) return { status: 429, body: { code: 429, error_code: "over_request_rate_limit", msg: "Request rate limit reached" } };
    const account = accountByLogin(input.email);
    if (account === undefined || typeof input.password !== "string" || !sameText(input.password, account.password)) { failedSignIns += 1; return INVALID_CREDENTIALS; }
    return { status: 200, body: issueSession(account, randomBytes(16).toString("hex")) };
  }

  function refreshGrant(input: Record<string, unknown>): Answer {
    const token = typeof input.refresh_token === "string" ? input.refresh_token : "";
    const held = refreshTokens.get(token);
    const account = held === undefined ? undefined : config.accounts.find((item) => item.id === held.accountId);
    if (held === undefined || account === undefined || revokedSessions.has(held.sessionId)) return { status: 400, body: { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" } };
    refreshTokens.delete(token);
    return { status: 200, body: issueSession(account, held.sessionId) };
  }

  async function tokenEndpoint(request: IncomingMessage, query: URLSearchParams): Promise<Answer> {
    let input: Record<string, unknown>;
    try { input = await readJsonObject(request); }
    catch (error) { return error instanceof BodyTooLarge ? { status: 413, body: { code: 413, msg: "request body is too large" } } : { status: 400, body: { code: 400, error_code: "validation_failed", msg: "Could not parse request body as JSON" } }; }
    const grant = query.get("grant_type");
    if (grant === "password") return passwordGrant(input);
    if (grant === "refresh_token") return refreshGrant(input);
    return { status: 400, body: { code: 400, error_code: "validation_failed", msg: "unsupported grant type" } };
  }

  function userEndpoint(request: IncomingMessage): Answer {
    const claims = bearerClaims(request);
    if (claims === null) return BAD_JWT;
    const account = config.accounts.find((item) => item.id === claims.sub);
    if (account === undefined) return { status: 403, body: { code: 403, error_code: "user_not_found", msg: "User from sub claim in JWT does not exist" } };
    if (typeof claims.session_id === "string" && revokedSessions.has(claims.session_id)) return { status: 403, body: { code: 403, error_code: "session_not_found", msg: "Session from session_id claim in JWT does not exist" } };
    return { status: 200, body: gotrueUserOf(account) };
  }

  function logoutEndpoint(request: IncomingMessage): Answer {
    const claims = bearerClaims(request);
    if (claims === null) return BAD_JWT;
    if (typeof claims.session_id === "string") {
      if (revokedSessions.size >= MAX_REVOKED_SESSIONS) revokedSessions.delete(revokedSessions.values().next().value as string);
      revokedSessions.add(claims.session_id);
    }
    return { status: 204, body: null };
  }

  async function route(request: IncomingMessage, path: string, query: URLSearchParams): Promise<Answer> {
    const endpoint = `${request.method ?? "GET"} ${path}`;
    if (endpoint === "GET /health" || endpoint === "GET /auth/v1/health") return { status: 200, body: { name: "GoTrue", description: "Rovara sandbox stand-in" } };
    if (endpoint === "GET /auth/v1/.well-known/jwks.json") return { status: 200, body: { keys: [] } };
    if (!path.startsWith("/auth/v1/")) return NOT_SERVED;
    const refusal = apiKeyRefusal(request);
    if (refusal !== null) return refusal;
    switch (endpoint) {
      case "GET /auth/v1/settings": return { status: 200, body: { external: { email: true }, disable_signup: true, mailer_autoconfirm: true } };
      case "POST /auth/v1/token": return tokenEndpoint(request, query);
      case "GET /auth/v1/user": return userEndpoint(request);
      case "POST /auth/v1/logout": return logoutEndpoint(request);
      default: return NOT_SERVED;
    }
  }

  return async (request, response) => {
    const url = new URL(request.url ?? "/", "http://stand-in.invalid");
    let answer: Answer;
    if (request.method === "OPTIONS") answer = { status: 204, body: null };
    else {
      try { answer = await route(request, url.pathname, url.searchParams); }
      catch { answer = { status: 500, body: { code: 500, msg: "stand-in failure" } }; }
    }
    config.record?.({ method: String(request.method ?? "GET").slice(0, 16), path: url.pathname.slice(0, 200), status: answer.status, at: new Date(now()).toISOString() });
    if (answer.body === null) { response.writeHead(answer.status, CORS); response.end(); return; }
    response.writeHead(answer.status, { ...CORS, "content-type": "application/json" });
    response.end(JSON.stringify(answer.body));
  };
}
