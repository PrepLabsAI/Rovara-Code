import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { publicJwk, signRs256, verifyRs256 } from "../rs256.js";
import { bearerOf, BodyTooLarge, configText, escapeHtml, notServed, readFields, sameText, sendAnswer, type StandInAnswer, type StandInHandler, type StandInLedgerLine } from "../standin-http.js";
import { realProviderOfHost } from "../provider-origins.js";
import { issuedValues } from "../standin-issued.js";

// Package-free (node built-ins and sibling package-free files only): this file runs in the stand-in container.

/**
 * Rovara's stand-in for an Auth0 tenant inside the run's sandbox (lane R3-12): a small OpenID Connect issuer. It serves discovery, the key set, the authorization-code flow with PKCE (a sign-in
 * form of its own, over the run's accounts), the token endpoint (code and refresh grants), the userinfo endpoint and logout, and nothing else: no Management API, no sign-up, no social login, no
 * password grant, no client credentials. Every token is RS256 with the RUN's key; a token signed with any other key is refused. It holds only the accounts of this run.
 */
export type Auth0Account = Readonly<{ id: string; email: string; password: string; role: string; name: string }>;
export type Auth0IssuerConfig = Readonly<{
  /** The issuer, with the trailing slash Auth0 uses (`https://tenant.auth0.com/`): the `iss` of every token and the `issuer` of the discovery document. */
  issuer: string;
  /** The origin the endpoints are served from (no trailing slash). */
  origin: string;
  rsa: Readonly<{ privateKeyPem: string; publicKeyPem: string; kid: string }>;
  clientId: string;
  /** The client's secret for a confidential (server-rendered) app; a public (SPA) client uses PKCE and no secret. */
  clientSecret: string;
  /** The claim the app reads the role from, and whether it holds a string or a list. */
  roleClaim: string;
  roleClaimShape: "string" | "array";
  accounts: readonly Auth0Account[];
  /** The app's own origin (`http://app:4317`). When known, a `redirect_uri` (and a logout `returnTo`) must be on it: a code is only ever sent back to the app under test. Without it the weaker rule applies (an http or https address that is not a real hosted service). */
  appOrigin?: string;
  accessTtlSeconds?: number;
  now?: () => number;
  record?: (line: StandInLedgerLine) => void;
  /** Gets each code, token and refresh token the moment it is made, whatever the response mode carries it in (a JSON body, a redirect, an HTML form): the container writes them to `<provider>.issued`. */
  issued?: (value: string) => void;
}>;

const CODE_TTL_SECONDS = 600;
const MAX_FAILED_SIGN_INS = 50;
const MAX_CODES = 1000;
const MAX_REFRESH_TOKENS = 1000;
const SCOPE_DEFAULT = "openid profile email";
const jsonError = (status: number, error: string, description: string): StandInAnswer => ({ status, body: { error, error_description: description } });

type PendingCode = { accountId: string; clientId: string; redirectUri: string; nonce: string | null; challenge: string | null; scope: string; audience: string | null; expiresAt: number };
type AuthorizeRequest = { clientId: string; redirectUri: string; state: string | null; nonce: string | null; challenge: string | null; scope: string; audience: string | null; responseMode: "query" | "form_post" };

/** A redirect target is an http or https URL whose host is not a real hosted service (a sign-in must never be sent out of the sandbox); with the app's origin known it must be exactly that origin. */
function allowedRedirect(value: string, appOrigin: string | undefined): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (appOrigin !== undefined) return url.origin === new URL(appOrigin).origin;
    return realProviderOfHost(url.hostname) === null;
  } catch { return false; }
}
const pkceMatches = (verifier: string, challenge: string): boolean => sameText(createHash("sha256").update(verifier).digest("base64url"), challenge);

export function createAuth0IssuerHandler(config: Auth0IssuerConfig): StandInHandler {
  const now = config.now ?? (() => Date.now());
  const seconds = (): number => Math.floor(now() / 1000);
  const ttl = config.accessTtlSeconds ?? 86_400;
  const codes = new Map<string, PendingCode>();
  const refreshTokens = new Map<string, { accountId: string; clientId: string; scope: string; audience: string | null }>();
  let failedSignIns = 0;
  const userinfoAudience = `${config.origin}/userinfo`;
  const noteIssued = (value: string): string => { if (config.issued !== undefined) { try { for (const part of issuedValues(value)) config.issued(part); } catch { /* noting never changes the answer */ } } return value; };

  const roleClaims = (account: Auth0Account): Record<string, unknown> => ({ [config.roleClaim]: config.roleClaimShape === "array" ? [account.role] : account.role });
  const profileOf = (account: Auth0Account): Record<string, unknown> => ({ sub: account.id, name: account.name, nickname: account.name, email: account.email, email_verified: true, updated_at: new Date(0).toISOString(), ...roleClaims(account) });

  function tokensFor(account: Auth0Account, input: { clientId: string; scope: string; audience: string | null; nonce: string | null; withRefresh: boolean }) {
    const issuedAt = seconds();
    const common = { iss: config.issuer, iat: issuedAt, exp: issuedAt + ttl };
    const accessAudience = input.audience === null ? [userinfoAudience] : [input.audience, userinfoAudience];
    const accessToken = noteIssued(signRs256({ ...common, sub: account.id, aud: accessAudience, azp: input.clientId, scope: input.scope, gty: "authorization_code", ...roleClaims(account) }, config.rsa.privateKeyPem, config.rsa.kid));
    const idToken = noteIssued(signRs256({ ...common, ...profileOf(account), aud: input.clientId, sid: randomBytes(12).toString("base64url"), ...(input.nonce === null ? {} : { nonce: input.nonce }) }, config.rsa.privateKeyPem, config.rsa.kid));
    let refreshToken: string | undefined;
    if (input.withRefresh) {
      if (refreshTokens.size >= MAX_REFRESH_TOKENS) refreshTokens.delete(refreshTokens.keys().next().value as string);
      refreshToken = noteIssued(randomBytes(24).toString("base64url"));
      refreshTokens.set(refreshToken, { accountId: account.id, clientId: input.clientId, scope: input.scope, audience: input.audience });
    }
    return { access_token: accessToken, id_token: idToken, ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }), scope: input.scope, expires_in: ttl, token_type: "Bearer" };
  }

  function discovery(): StandInAnswer {
    const o = config.origin;
    return { status: 200, body: { issuer: config.issuer, authorization_endpoint: `${o}/authorize`, token_endpoint: `${o}/oauth/token`, userinfo_endpoint: `${o}/userinfo`, jwks_uri: `${o}/.well-known/jwks.json`,
      end_session_endpoint: `${o}/oidc/logout`, response_types_supported: ["code"], response_modes_supported: ["query", "form_post"], grant_types_supported: ["authorization_code", "refresh_token"],
      subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
      code_challenge_methods_supported: ["S256"], scopes_supported: ["openid", "profile", "email", "offline_access"], claims_supported: ["sub", "iss", "aud", "exp", "iat", "name", "nickname", "email", "email_verified", "sid", config.roleClaim] } };
  }

  /** The parts of an authorization request this issuer accepts, or the error page's answer. */
  function parseAuthorize(fields: URLSearchParams | Record<string, string>): AuthorizeRequest | StandInAnswer {
    const get = (name: string): string | null => { const value = fields instanceof URLSearchParams ? fields.get(name) : fields[name]; return value === undefined || value === null || value === "" ? null : value; };
    const redirectUri = get("redirect_uri");
    if (get("client_id") !== config.clientId) return jsonError(400, "unauthorized_client", "unknown client");
    if (redirectUri === null || !allowedRedirect(redirectUri, config.appOrigin)) return jsonError(400, "invalid_request", "redirect_uri is not allowed");
    if (get("response_type") !== "code") return jsonError(400, "unsupported_response_type", "only the code flow is served");
    const challenge = get("code_challenge");
    if (challenge !== null && get("code_challenge_method") !== "S256") return jsonError(400, "invalid_request", "only S256 is served");
    return { clientId: config.clientId, redirectUri, state: get("state"), nonce: get("nonce"), challenge, scope: get("scope") ?? SCOPE_DEFAULT, audience: get("audience"), responseMode: get("response_mode") === "form_post" ? "form_post" : "query" };
  }
  const isAnswer = (value: AuthorizeRequest | StandInAnswer): value is StandInAnswer => "status" in value;

  const HIDDEN = ["client_id", "redirect_uri", "response_type", "state", "nonce", "code_challenge", "code_challenge_method", "scope", "audience", "response_mode"] as const;
  function loginPage(fields: URLSearchParams, error: boolean): StandInAnswer {
    const hidden = HIDDEN.flatMap((name) => { const value = fields.get(name); return value === null ? [] : [`<input type="hidden" name="${name}" value="${escapeHtml(value)}">`]; }).join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head><body><h1>Sign in (Rovara sandbox stand-in)</h1>${error ? '<p role="alert">Wrong email or password</p>' : ""}<form method="post" action="/authorize/login">${hidden}<label>Email <input name="email" type="email" autocomplete="username"></label><label>Password <input name="password" type="password" autocomplete="current-password"></label><button type="submit">Log in</button></form></body></html>`;
    return { status: error ? 401 : 200, body: null, html };
  }

  function authorizePage(query: URLSearchParams): StandInAnswer {
    const parsed = parseAuthorize(query);
    return isAnswer(parsed) ? parsed : loginPage(query, false);
  }

  function redirectWithCode(request: AuthorizeRequest, code: string): StandInAnswer {
    const target = new URL(request.redirectUri);
    if (request.responseMode === "form_post") {
      const html = `<!doctype html><html><body onload="document.forms[0].submit()"><form method="post" action="${escapeHtml(target.href)}"><input type="hidden" name="code" value="${escapeHtml(code)}">${request.state === null ? "" : `<input type="hidden" name="state" value="${escapeHtml(request.state)}">`}<noscript><button>Continue</button></noscript></form></body></html>`;
      return { status: 200, body: null, html };
    }
    target.searchParams.set("code", code);
    if (request.state !== null) target.searchParams.set("state", request.state);
    return { status: 302, body: null, headers: { location: target.href } };
  }

  async function loginSubmit(request: IncomingMessage): Promise<StandInAnswer> {
    let fields: Record<string, string>;
    try { fields = await readFields(request); } catch { return jsonError(400, "invalid_request", "could not read the form"); }
    const parsed = parseAuthorize(fields);
    if (isAnswer(parsed)) return parsed;
    const echo = new URLSearchParams(Object.entries(fields).filter(([name]) => (HIDDEN as readonly string[]).includes(name)));
    if (failedSignIns >= MAX_FAILED_SIGN_INS) return jsonError(429, "too_many_attempts", "too many failed sign-ins");
    const account = config.accounts.find((item) => item.email.toLowerCase() === (fields.email ?? "").trim().toLowerCase());
    if (account === undefined || !sameText(fields.password ?? "", account.password)) { failedSignIns += 1; return loginPage(echo, true); }
    if (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value as string);
    const code = noteIssued(randomBytes(24).toString("base64url"));
    codes.set(code, { accountId: account.id, clientId: parsed.clientId, redirectUri: parsed.redirectUri, nonce: parsed.nonce, challenge: parsed.challenge, scope: parsed.scope, audience: parsed.audience, expiresAt: seconds() + CODE_TTL_SECONDS });
    return redirectWithCode(parsed, code);
  }

  /** Client authentication: Basic or body credentials for the confidential client; a public client sends only its id (and must then use PKCE). Returns the client id used, or null. */
  function authenticateClient(request: IncomingMessage, fields: Record<string, string>): { ok: boolean; confidential: boolean } {
    let id = fields.client_id; let secret = fields.client_secret;
    const basic = request.headers.authorization;
    if (typeof basic === "string" && /^Basic /i.test(basic)) {
      const decoded = Buffer.from(basic.slice(6), "base64").toString("utf8"); const at = decoded.indexOf(":");
      if (at > 0) { id = decodeURIComponent(decoded.slice(0, at)); secret = decodeURIComponent(decoded.slice(at + 1)); }
    }
    if (id !== config.clientId) return { ok: false, confidential: false };
    if (secret === undefined || secret === "") return { ok: true, confidential: false };
    return { ok: sameText(secret, config.clientSecret), confidential: true };
  }

  function codeGrant(fields: Record<string, string>, client: { confidential: boolean }): StandInAnswer {
    const held = codes.get(fields.code ?? "");
    codes.delete(fields.code ?? ""); // single use, whether or not the rest checks out
    if (held === undefined || held.expiresAt <= seconds() || held.clientId !== config.clientId || held.redirectUri !== fields.redirect_uri) return jsonError(403, "invalid_grant", "Invalid authorization code");
    if (held.challenge !== null) { if (fields.code_verifier === undefined || !pkceMatches(fields.code_verifier, held.challenge)) return jsonError(403, "invalid_grant", "Invalid code_verifier"); }
    else if (!client.confidential) return jsonError(401, "invalid_client", "a public client must use PKCE");
    const account = config.accounts.find((item) => item.id === held.accountId);
    if (account === undefined) return jsonError(403, "invalid_grant", "Invalid authorization code");
    return { status: 200, body: tokensFor(account, { clientId: held.clientId, scope: held.scope, audience: held.audience, nonce: held.nonce, withRefresh: held.scope.split(" ").includes("offline_access") }) };
  }

  function refreshGrant(fields: Record<string, string>): StandInAnswer {
    const held = refreshTokens.get(fields.refresh_token ?? "");
    const account = held === undefined ? undefined : config.accounts.find((item) => item.id === held.accountId);
    if (held === undefined || account === undefined) return jsonError(403, "invalid_grant", "Unknown or invalid refresh token.");
    return { status: 200, body: tokensFor(account, { clientId: held.clientId, scope: held.scope, audience: held.audience, nonce: null, withRefresh: false }) };
  }

  async function tokenEndpoint(request: IncomingMessage): Promise<StandInAnswer> {
    let fields: Record<string, string>;
    try { fields = await readFields(request); } catch (error) { return error instanceof BodyTooLarge ? jsonError(413, "invalid_request", "request body is too large") : jsonError(400, "invalid_request", "could not read the request"); }
    const client = authenticateClient(request, fields);
    if (!client.ok) return jsonError(401, "access_denied", "Unauthorized");
    if (fields.grant_type === "authorization_code") return codeGrant(fields, client);
    if (fields.grant_type === "refresh_token") return refreshGrant(fields);
    return jsonError(400, "unsupported_grant_type", "Unsupported grant type");
  }

  function userinfo(request: IncomingMessage): StandInAnswer {
    try {
      const claims = verifyRs256(bearerOf(request), config.rsa.publicKeyPem, { nowSeconds: seconds(), audience: userinfoAudience, issuer: config.issuer });
      const account = config.accounts.find((item) => item.id === claims.sub);
      return account === undefined ? jsonError(401, "invalid_token", "unknown user") : { status: 200, body: profileOf(account) };
    } catch { return jsonError(401, "invalid_token", "invalid token"); }
  }

  function logout(query: URLSearchParams): StandInAnswer {
    const returnTo = query.get("returnTo") ?? query.get("post_logout_redirect_uri");
    if (returnTo !== null && allowedRedirect(returnTo, config.appOrigin)) return { status: 302, body: null, headers: { location: returnTo } };
    return { status: 200, body: null, html: "<!doctype html><html><body><p>Signed out</p></body></html>" };
  }

  async function route(request: IncomingMessage, url: URL): Promise<StandInAnswer> {
    switch (`${request.method ?? "GET"} ${url.pathname}`) {
      case "GET /.well-known/openid-configuration": return discovery();
      case "GET /.well-known/jwks.json": return { status: 200, body: { keys: [publicJwk(config.rsa.publicKeyPem, config.rsa.kid)] } };
      case "GET /authorize": return authorizePage(url.searchParams);
      case "POST /authorize/login": return loginSubmit(request);
      case "POST /oauth/token": return tokenEndpoint(request);
      case "GET /userinfo": return userinfo(request);
      case "GET /v2/logout": case "GET /oidc/logout": return logout(url.searchParams);
      case "GET /health": return { status: 200, body: { name: "Auth0", description: "Rovara sandbox stand-in" } };
      default: return notServed();
    }
  }

  return async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://stand-in.invalid");
    let answer: StandInAnswer;
    if (request.method === "OPTIONS") answer = { status: 204, body: null };
    else { try { answer = await route(request, url); } catch { answer = jsonError(500, "server_error", "stand-in failure"); } }
    sendAnswer(request, response, url, answer, { now, ...(config.record === undefined ? {} : { record: config.record }) });
  };
}

/** Parses the `auth0` section of the container's config file (the host wrote it; this is the check that it is whole). */
export function parseAuth0Section(value: unknown): Omit<Auth0IssuerConfig, "record" | "now" | "accessTtlSeconds" | "issued"> {
  const section = value as Record<string, unknown> | null;
  if (typeof section !== "object" || section === null) throw new Error("stand-in config: provider auth0 has no auth0 section");
  const rsa = section.rsa as Record<string, unknown> | null;
  if (typeof rsa !== "object" || rsa === null) throw new Error("stand-in config: auth0 rsa key is missing");
  if (!Array.isArray(section.accounts) || section.accounts.length === 0) throw new Error("stand-in config: no accounts");
  const accounts = section.accounts.map((item: Record<string, unknown>) => ({ id: configText(item.id, "account id"), email: configText(item.email, "account email"), password: configText(item.password, "account password"), role: configText(item.role, "account role"), name: configText(item.name, "account name") }));
  return { issuer: configText(section.issuer, "issuer"), origin: configText(section.origin, "origin"), rsa: { privateKeyPem: configText(rsa.privateKeyPem, "rsa private key"), publicKeyPem: configText(rsa.publicKeyPem, "rsa public key"), kid: configText(rsa.kid, "rsa kid") },
    clientId: configText(section.clientId, "client id"), clientSecret: configText(section.clientSecret, "client secret"), roleClaim: configText(section.roleClaim, "role claim"), roleClaimShape: section.roleClaimShape === "string" ? "string" : "array", accounts,
    ...(typeof section.appOrigin === "string" && section.appOrigin !== "" ? { appOrigin: new URL(section.appOrigin).origin } : {}) };
}
