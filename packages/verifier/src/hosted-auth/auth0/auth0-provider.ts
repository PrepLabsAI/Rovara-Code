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
 *  - An app that builds `https://${AUTH0_DOMAIN}` itself (`@auth0/nextjs-auth0` v4's `AUTH0_DOMAIN`) is served: the plan serves TLS for the stand-in's name with the per-run CA (the slot's `fixedHostnames`),
 *    which the SERVER trusts (`NODE_EXTRA_CA_CERTS`), and the BROWSER bridge answers the same origin by speaking https to the stand-in, trusting that per-run CA alone (see `provider-bridge.ts`).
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

type Auth0Account = { id: string; email: string; password: string; role: string; name: string };
type Auth0Keys = ReturnType<typeof createRunKeyMaker>;

type Auth0EnvValues = { publicOrigin: string; tlsMode: boolean; sessionSecret: string; clientId: string; clientSecret: string; audience: string };

/** Where one env name of the app is set: the issuer and domain names point at the stand-in; secrets are in the run's env and never in a build. */
function setAuth0EnvName(name: string, v: Auth0EnvValues, runEnv: Record<string, string>, buildEnv: Record<string, string>): void {
  if (ISSUER_NAMES.test(name)) { runEnv[name] = v.publicOrigin; if (BROWSER_PREFIX.test(name)) buildEnv[name] = v.publicOrigin; return; }
  if (SERVER_DOMAIN_NAMES.test(name)) { runEnv[name] = AUTH0_STANDIN_ALIAS; return; }
  if (BROWSER_DOMAIN_NAMES.test(name)) { const value = v.tlsMode ? AUTH0_STANDIN_ALIAS : v.publicOrigin; runEnv[name] = value; buildEnv[name] = value; return; }
  if (SECRET_NAMES.test(name)) { runEnv[name] = v.sessionSecret; return; } // never in a build
  if (CLIENT_ID_NAMES.test(name)) { runEnv[name] = v.clientId; if (name !== "AUTH0_CLIENT_ID") buildEnv[name] = v.clientId; return; }
  if (CLIENT_SECRET_NAMES.test(name)) { runEnv[name] = v.clientSecret; return; } // never in a build
  if (AUDIENCE_NAMES.test(name)) { runEnv[name] = v.audience; buildEnv[name] = v.audience; }
}

/** The env the app is given (and the build's). */
function auth0Env(named: readonly string[], v: Auth0EnvValues): { runEnv: Record<string, string>; buildEnv: Record<string, string> } {
  const runEnv: Record<string, string> = {}; const buildEnv: Record<string, string> = {};
  for (const name of named) setAuth0EnvName(name, v, runEnv, buildEnv);
  return { runEnv, buildEnv };
}

/** The signed-in session of a role, in the cookies of each SDK flavor the app uses. Null when no account has the role. */
function mintAuth0Session(c: { roleRef: string; accounts: readonly Auth0Account[]; keys: Auth0Keys; issuer: string; publicOrigin: string; clientId: string; rsa: ReturnType<typeof generateRunRsaKey>; audience: string; roleClaim: string; roleClaimShape: "string" | "array"; flavors: readonly string[]; sessionSecret: string; cookieName: string | undefined; random: StandInPlanInput["random"] }): MintedSignIn | null {
  const { keys, issuer, rsa, audience, roleClaim, sessionSecret } = c;
  const account = c.accounts.find((item) => item.role === c.roleRef);
  if (account === undefined) return null;
  const issuedAt = Math.floor(Date.now() / 1000); const expiresAt = issuedAt + SESSION_TTL_SECONDS;
  const sid = keys.secret(12);
  const claims: AccountClaims & Record<string, unknown> = { sub: account.id, name: account.name, nickname: account.name, email: account.email, email_verified: true, updated_at: new Date(0).toISOString(), sid, [roleClaim]: c.roleClaimShape === "array" ? [account.role] : account.role };
  const idToken = keys.remember(signRs256({ ...claims, iss: issuer, aud: c.clientId, iat: issuedAt, exp: expiresAt }, rsa.privateKeyPem, KID));
  const scope = "openid profile email";
  const accessToken = keys.remember(signRs256({ iss: issuer, sub: account.id, aud: [audience, `${c.publicOrigin}/userinfo`], azp: c.clientId, scope, iat: issuedAt, exp: expiresAt, [roleClaim]: claims[roleClaim] }, rsa.privateKeyPem, KID));
  const cookies: BrowserCookie[] = [];
  if (c.flavors.includes("express-openid-connect") || c.flavors.includes("nextjs-auth0-v3")) {
    const payload = appSessionPayload({ claims, idToken, accessToken, scope, expiresAt, sid });
    const value = keys.remember(encryptSessionCookie(JSON.stringify(payload), sessionSecret, { iat: issuedAt, uat: issuedAt, exp: expiresAt }, c.random));
    cookies.push(...chunked(c.cookieName ?? "appSession", value, "."));
  }
  if (c.flavors.includes("nextjs-auth0-v4")) {
    const payload = v4SessionPayload({ claims, idToken, accessToken, scope, expiresAt, sid, issuedAt });
    const value = keys.remember(encryptSessionCookie(JSON.stringify(payload), sessionSecret, {}, c.random));
    cookies.push(...chunked("__session", value, "__"));
  }
  for (const item of cookies) keys.remember(item.value);
  return { cookies, localStorage: [] };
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

    const { runEnv, buildEnv } = auth0Env(named, { publicOrigin, tlsMode, sessionSecret, clientId, clientSecret, audience });
    if (Object.values(runEnv).some((value) => !SAFE_ENV_VALUE.test(value))) throw new StandInPlanRefused("unsafe-env-value");
    const flavors = flavorsOf(input);

    return {
      provider: "auth0", alias: AUTH0_STANDIN_ALIAS, port: tlsMode ? 443 : AUTH0_STANDIN_PORT, publicOrigin,
      serverConfig: { schema: STANDIN_CONFIG_SCHEMA, provider: "auth0", port: tlsMode ? 443 : AUTH0_STANDIN_PORT, publicOrigin, tls: null,
        auth0: { issuer, origin: publicOrigin, rsa, clientId, clientSecret, roleClaim, roleClaimShape, accounts, ...(input.appOrigin === undefined ? {} : { appOrigin: input.appOrigin }) } },
      runEnv, buildEnv, secrets: keys.values(), bridgeOrigins: [publicOrigin], fixedHostnames: tlsMode ? [AUTH0_STANDIN_ALIAS] : [],
      mintSignIn: (roleRef: string) => mintAuth0Session({ roleRef, accounts, keys, issuer, publicOrigin, clientId, rsa, audience, roleClaim, roleClaimShape, flavors, sessionSecret, cookieName: input.cookieName, random: input.random }),
    };
  },
};

/** How the app reaches the issuer, from the names its profile lists: `tlsMode` when an SDK builds `https://<domain>` itself, `browserSdk` when a browser SDK is configured. */
export function auth0RunMode(envNames: readonly string[]): Readonly<{ tlsMode: boolean; browserSdk: boolean }> {
  return { tlsMode: envNames.some((name) => SERVER_DOMAIN_NAMES.test(name)), browserSdk: envNames.some((name) => BROWSER_PREFIX.test(name) && /AUTH0_(DOMAIN|CLIENT_ID|ISSUER)/.test(name)) };
}

/** The fixed reasons an Auth0 run says "couldn't check", chosen from what the plan and the run show. Words only, never a value. */
export type Auth0CouldntCheck = "spa-needs-secure-origin" | "management-api-not-served";
export function auth0CouldntCheck(input: { mode: Readonly<{ tlsMode: boolean; browserSdk: boolean }>; unservedPaths: readonly string[] }): readonly Auth0CouldntCheck[] {
  const reasons: Auth0CouldntCheck[] = [];
  if (input.mode.browserSdk) reasons.push("spa-needs-secure-origin");
  if (input.unservedPaths.some((path) => path.startsWith("/api/v2/"))) reasons.push("management-api-not-served");
  return reasons;
}
