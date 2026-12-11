import { randomBytes } from "node:crypto";
import { encryptSessionCookie } from "../jwe-dir.js";
import { REAL_PROVIDER_HOSTS } from "../provider-origins.js";
import { generateRunRsaKey, pemBodyLines, signRs256 } from "../rs256.js";
import { createRunKeyMaker } from "../standin-secrets.js";
import { STANDIN_CONFIG_SCHEMA } from "../standin-server.js";
import { StandInPlanRefused, type BrowserCookie, type MintedSignIn, type StandInPlan, type StandInPlanInput, type StandInProvider } from "../standin-contract.js";

/**
 * Lane R3-12: Auth0. Two things, both with environment and run-owned files only (never a change to the customer's repo):
 *
 *  1. SERVER-RENDERED apps (`express-openid-connect`, `@auth0/nextjs-auth0` v3 and v4): path (c), a minted session. Rovara picks `AUTH0_SECRET` for the run and writes the session cookie the SDK would have
 *     written (a JWE, `dir` + `A256GCM`, key from HKDF of the secret), holding an id token and access token signed by the run's RSA key. A normal page load reads only the cookie, so the issuer is not
 *     called. Checked on 2026-12-10 against express-openid-connect 2.20.2, @auth0/nextjs-auth0 3.8.0 and 4.34.0 (installed in scratch, never in the repo): see the tests, which decrypt with the same
 *     derivation and the SDKs' own code was read for the format.
 *  2. A minimal local OpenID Connect ISSUER (`auth0-issuer-standin.ts`) in the stand-in container, for apps that run a real login (the SDKs' /login and /callback) and for SPA plus API apps whose API
 *     checks bearer tokens against the issuer's key set (`express-oauth2-jwt-bearer`). `AUTH0_ISSUER_BASE_URL` (and the other address names) point at it over plain http on the run's internal network.
 *
 * What stays "couldn't check" (a fixed, honest list; see `auth0CouldntCheck`):
 *  - An app that builds `https://${AUTH0_DOMAIN}` itself (`@auth0/nextjs-auth0` v4's `AUTH0_DOMAIN`): the plan serves TLS for the stand-in's name with the per-run CA (the slot's `fixedHostnames`), which the
 *    SERVER can use; the BROWSER bridge cannot yet reach a TLS-mode stand-in (the slot's bridge speaks http to it), so a login started in the browser in that mode is "couldn't check".
 *  - A single-page app's browser sign-in needs a secure context (`crypto.subtle`) in the page; an app served at `http://app:4317` is not one. Such a flow is "couldn't check" until the e2e host serves the
 *    app from a secure origin.
 *  - Roles that live only in the Auth0 dashboard (an Action adds the claim). The claim is named by the profile (`roleClaim`), read from the code that reads it; with none, `roles` (a list) is used.
 *  - Data and the Management API (`/api/v2/*`): not served, so such calls answer 404 and show in the ledger.
 */
export const AUTH0_STANDIN_ALIAS = "standin-auth0";
export const AUTH0_STANDIN_PORT = 8080;
export const AUTH0_DEFAULT_ROLE_CLAIM = "roles";
export const AUTH0_DEFAULT_AUDIENCE = "https://rovara-standin.invalid/api";
const SESSION_TTL_SECONDS = 24 * 3600;
const KID = "rovara-standin-auth0";
const COOKIE_CHUNK_SIZE = 3800;

export const AUTH0_FLAVORS = ["express-openid-connect", "nextjs-auth0-v3", "nextjs-auth0-v4"] as const;
export type Auth0Flavor = (typeof AUTH0_FLAVORS)[number];

const PREFIX = "(NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|GATSBY_)?";
/** Names that hold a full issuer URL (an SDK can use an http address). */
const ISSUER_NAMES = new RegExp(`^(${PREFIX}AUTH0_(ISSUER_BASE_URL|ISSUER|ISSUER_URL)|ISSUER_BASE_URL)$`);
/** Names that hold a bare domain: a server SDK builds `https://<value>` from it, so the stand-in serves TLS for that name. */
const SERVER_DOMAIN_NAMES = /^AUTH0_DOMAIN$/;
/** A browser SDK's domain name: `@auth0/auth0-spa-js` accepts a value with a scheme, so it can be given the http address. */
const BROWSER_DOMAIN_NAMES = new RegExp(`^${PREFIX.replace("?", "")}AUTH0_DOMAIN$`);
const BROWSER_PREFIX = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|GATSBY_)/;
const SECRET_NAMES = /^AUTH0_SECRET$/;
const CLIENT_ID_NAMES = new RegExp(`^${PREFIX}AUTH0_CLIENT_ID$`);
const CLIENT_SECRET_NAMES = /^AUTH0_CLIENT_SECRET$/;
const AUDIENCE_NAMES = new RegExp(`^(${PREFIX}AUTH0_AUDIENCE|AUDIENCE)$`);
const SAFE_ENV_VALUE = /^[A-Za-z0-9:/._~+=-]{1,4096}$/;

const flavorsOf = (input: StandInPlanInput): readonly Auth0Flavor[] => {
  const named = (input.authFlavors ?? []).filter((flavor): flavor is Auth0Flavor => (AUTH0_FLAVORS as readonly string[]).includes(flavor));
  return named.length > 0 ? named : AUTH0_FLAVORS;
};

const cookie = (name: string, value: string): BrowserCookie => ({ name, value, path: "/", httpOnly: true, secure: false, sameSite: "Lax" });
const chunked = (name: string, value: string, separator: "." | "__"): readonly BrowserCookie[] => {
  if (value.length <= COOKIE_CHUNK_SIZE) return [cookie(name, value)];
  const out: BrowserCookie[] = [];
  for (let at = 0, index = 0; at < value.length; at += COOKIE_CHUNK_SIZE, index += 1) out.push(cookie(`${name}${separator}${index}`, value.slice(at, at + COOKIE_CHUNK_SIZE)));
  return out;
};

type AccountClaims = Readonly<{ sub: string; email: string; name: string }>;
/** The session payload each SDK reads: one object that holds the fields of express-openid-connect and of nextjs-auth0 v3 side by side (each reads its own and ignores the rest). */
function appSessionPayload(input: { claims: Record<string, unknown>; idToken: string; accessToken: string; scope: string; expiresAt: number; sid: string }): Record<string, unknown> {
  return { id_token: input.idToken, access_token: input.accessToken, token_type: "Bearer", expires_at: input.expiresAt, sid: input.sid,
    user: input.claims, idToken: input.idToken, accessToken: input.accessToken, accessTokenScope: input.scope, accessTokenExpiresAt: input.expiresAt };
}
/** nextjs-auth0 v4's own session: the user, the token set and the internal ids; the JWE's payload also carries the `exp` the SDK checks. */
function v4SessionPayload(input: { claims: Record<string, unknown>; idToken: string; accessToken: string; scope: string; expiresAt: number; sid: string; issuedAt: number }): Record<string, unknown> {
  return { user: input.claims, tokenSet: { accessToken: input.accessToken, idToken: input.idToken, scope: input.scope, expiresAt: input.expiresAt }, internal: { sid: input.sid, createdAt: input.issuedAt }, exp: input.expiresAt };
}

export const auth0Provider: StandInProvider = {
  id: "auth0",
  realHosts: REAL_PROVIDER_HOSTS.auth0,
  plan(input: StandInPlanInput): StandInPlan {
    if (input.accounts.length === 0) throw new StandInPlanRefused("no-accounts");
    const names = new Set(input.envNames);
    const named = [...names];
    const addressNames = named.filter((name) => ISSUER_NAMES.test(name) || SERVER_DOMAIN_NAMES.test(name) || BROWSER_DOMAIN_NAMES.test(name));
    if (addressNames.length === 0) throw new StandInPlanRefused("no-address-env");
    const keys = createRunKeyMaker(input.random, input.register);
    const tlsMode = named.some((name) => SERVER_DOMAIN_NAMES.test(name));
    const publicOrigin = tlsMode ? `https://${AUTH0_STANDIN_ALIAS}` : `http://${AUTH0_STANDIN_ALIAS}:${AUTH0_STANDIN_PORT}`;
    const issuer = `${publicOrigin}/`;
    const sessionSecret = keys.secret(32);
    const clientId = `rovara-${keys.secret(8)}`; keys.remember(clientId);
    const clientSecret = keys.secret(32);
    const rsa = generateRunRsaKey(KID);
    keys.remember(rsa.privateKeyPem); for (const line of pemBodyLines(rsa.privateKeyPem)) keys.remember(line);
    const roleClaim = input.roleClaim ?? AUTH0_DEFAULT_ROLE_CLAIM;
    const roleClaimShape = input.roleClaimShape ?? "array";
    const accounts = input.accounts.map((account) => ({ id: `auth0|${(input.random ?? randomBytes)(12).toString("hex")}`, email: account.email, password: keys.remember(account.password), role: account.roleRef, name: account.email.split("@")[0] ?? "user" }));
    const audience = AUTH0_DEFAULT_AUDIENCE;

    const runEnv: Record<string, string> = {}; const buildEnv: Record<string, string> = {};
    for (const name of named) {
      if (ISSUER_NAMES.test(name)) { runEnv[name] = publicOrigin; if (BROWSER_PREFIX.test(name)) buildEnv[name] = publicOrigin; }
      else if (SERVER_DOMAIN_NAMES.test(name)) runEnv[name] = AUTH0_STANDIN_ALIAS;
      else if (BROWSER_DOMAIN_NAMES.test(name)) { const value = tlsMode ? AUTH0_STANDIN_ALIAS : publicOrigin; runEnv[name] = value; buildEnv[name] = value; }
      else if (SECRET_NAMES.test(name)) runEnv[name] = sessionSecret; // never in a build
      else if (CLIENT_ID_NAMES.test(name)) { runEnv[name] = clientId; if (name !== "AUTH0_CLIENT_ID") buildEnv[name] = clientId; }
      else if (CLIENT_SECRET_NAMES.test(name)) runEnv[name] = clientSecret; // never in a build
      else if (AUDIENCE_NAMES.test(name)) { runEnv[name] = audience; buildEnv[name] = audience; }
    }
    if (Object.values(runEnv).some((value) => !SAFE_ENV_VALUE.test(value))) throw new StandInPlanRefused("unsafe-env-value");
    const flavors = flavorsOf(input);

    return {
      provider: "auth0", alias: AUTH0_STANDIN_ALIAS, port: tlsMode ? 443 : AUTH0_STANDIN_PORT, publicOrigin,
      serverConfig: { schema: STANDIN_CONFIG_SCHEMA, provider: "auth0", port: tlsMode ? 443 : AUTH0_STANDIN_PORT, publicOrigin, tls: null,
        auth0: { issuer, origin: publicOrigin, rsa, clientId, clientSecret, roleClaim, roleClaimShape, accounts } },
      runEnv, buildEnv, secrets: keys.values(), bridgeOrigins: tlsMode ? [] : [publicOrigin], fixedHostnames: tlsMode ? [AUTH0_STANDIN_ALIAS] : [],
      mintSignIn(roleRef: string): MintedSignIn | null {
        const account = accounts.find((item) => item.role === roleRef);
        if (account === undefined) return null;
        const issuedAt = Math.floor(Date.now() / 1000); const expiresAt = issuedAt + SESSION_TTL_SECONDS;
        const sid = keys.secret(12);
        const claims: AccountClaims & Record<string, unknown> = { sub: account.id, name: account.name, nickname: account.name, email: account.email, email_verified: true, updated_at: new Date(0).toISOString(), sid, [roleClaim]: roleClaimShape === "array" ? [account.role] : account.role };
        const idToken = keys.remember(signRs256({ ...claims, iss: issuer, aud: clientId, iat: issuedAt, exp: expiresAt }, rsa.privateKeyPem, KID));
        const scope = "openid profile email";
        const accessToken = keys.remember(signRs256({ iss: issuer, sub: account.id, aud: [audience, `${publicOrigin}/userinfo`], azp: clientId, scope, iat: issuedAt, exp: expiresAt, [roleClaim]: claims[roleClaim] }, rsa.privateKeyPem, KID));
        const cookies: BrowserCookie[] = [];
        if (flavors.includes("express-openid-connect") || flavors.includes("nextjs-auth0-v3")) {
          const payload = appSessionPayload({ claims, idToken, accessToken, scope, expiresAt, sid });
          const value = keys.remember(encryptSessionCookie(JSON.stringify(payload), sessionSecret, { iat: issuedAt, uat: issuedAt, exp: expiresAt }, input.random));
          cookies.push(...chunked(input.cookieName ?? "appSession", value, "."));
        }
        if (flavors.includes("nextjs-auth0-v4")) {
          const payload = v4SessionPayload({ claims, idToken, accessToken, scope, expiresAt, sid, issuedAt });
          const value = keys.remember(encryptSessionCookie(JSON.stringify(payload), sessionSecret, {}, input.random));
          cookies.push(...chunked("__session", value, "__"));
        }
        for (const item of cookies) keys.remember(item.value);
        return { cookies, localStorage: [] };
      },
    };
  },
};

/** How the app reaches the issuer, from the names its profile lists: `tlsMode` when an SDK builds `https://<domain>` itself, `browserSdk` when a browser SDK is configured. */
export function auth0RunMode(envNames: readonly string[]): Readonly<{ tlsMode: boolean; browserSdk: boolean }> {
  return { tlsMode: envNames.some((name) => SERVER_DOMAIN_NAMES.test(name)), browserSdk: envNames.some((name) => BROWSER_PREFIX.test(name) && /AUTH0_(DOMAIN|CLIENT_ID|ISSUER)/.test(name)) };
}

/** The fixed reasons an Auth0 run says "couldn't check", chosen from what the plan and the run show. Words only, never a value. */
export type Auth0CouldntCheck = "browser-sign-in-needs-tls-bridge" | "spa-needs-secure-origin" | "management-api-not-served";
export function auth0CouldntCheck(input: { mode: Readonly<{ tlsMode: boolean; browserSdk: boolean }>; unservedPaths: readonly string[] }): readonly Auth0CouldntCheck[] {
  const reasons: Auth0CouldntCheck[] = [];
  if (input.mode.tlsMode && input.mode.browserSdk) reasons.push("browser-sign-in-needs-tls-bridge");
  if (input.mode.browserSdk) reasons.push("spa-needs-secure-origin");
  if (input.unservedPaths.some((path) => path.startsWith("/api/v2/"))) reasons.push("management-api-not-served");
  return reasons;
}
