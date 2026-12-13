import { randomBytes } from "node:crypto";
import { gotrueAccessToken, gotrueIssuer, type GoTrueAccount } from "./gotrue-standin.js";
import { REAL_PROVIDER_HOSTS } from "../provider-origins.js";
import { signHs256 } from "../jwt-hs256.js";
import { createRunKeyMaker } from "../standin-secrets.js";
import { STANDIN_CONFIG_SCHEMA } from "../standin-server.js";
import { StandInPlanRefused, type BrowserCookie, type MintedSignIn, type StandInPlan, type StandInPlanInput, type StandInProvider } from "../standin-contract.js";

/**
 * Lane R3-10: Supabase. The app is pointed at Rovara's GoTrue stand-in with environment only (never a code or file change in the customer's repo), the browser reaches it through the bridge, and a
 * signed-in session can be minted the way `@supabase/ssr` stores one. Checked on 2026-12-10 against the real `@supabase/supabase-js` 2.120.0 and `@supabase/ssr` 0.12.7 (installed in scratch, run against this
 * stand-in): `signInWithPassword`, `getUser`, `refreshSession`, `getClaims`, and `createServerClient` reading a minted cookie all answer as they do from the hosted service.
 *
 * Not here, on purpose (follow-ups, noted for the plan):
 *  - The LOCAL DATA STACK (about +8 h): roles that live in a `profiles` table behind row-level security, read through PostgREST, need local Postgres, PostgREST and GoTrue built from the repo's
 *    `supabase/migrations`. Until it exists such an app reads "couldn't check" (the stand-in serves no `/rest/v1`: it answers 404 and the app's own error shows).
 *  - A hosted name written into the app's code (`https://<ref>.supabase.co` in a source file): the slot can serve it (`fixedHostnames` over TLS with the per-run CA, plus the browser bridge), but
 *    detecting it is lane R3-1's scan, so this provider asks for none.
 *  - A minted session's refresh token is not known to the stand-in, so `refreshSession` on a minted session fails; the access token lasts an hour, longer than any run.
 */
export const SUPABASE_STANDIN_ALIAS = "standin-supabase";
export const SUPABASE_STANDIN_PORT = 54321;
const KEY_TTL_SECONDS = 24 * 3600;
const SESSION_TTL_SECONDS = 3600;
/** `@supabase/ssr` writes the session as `base64-` plus base64url of its JSON, cut into chunks of at most this many characters of the URI-encoded value (`MAX_CHUNK_SIZE`). */
export const SUPABASE_COOKIE_CHUNK_SIZE = 3180;
export const SUPABASE_COOKIE_VALUE_PREFIX = "base64-";

/** Names whose value is the project URL, the public (anon or publishable) key, the service key and the JWT secret, in the spellings the Supabase docs and the framework starters use. */
const URL_NAMES = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|EXPO_PUBLIC_|NUXT_PUBLIC_|REACT_APP_|GATSBY_)?SUPABASE_(URL|PROJECT_URL|API_URL)$/;
const PUBLIC_KEY_NAMES = /^(NEXT_PUBLIC_|VITE_|PUBLIC_|EXPO_PUBLIC_|NUXT_PUBLIC_|REACT_APP_|GATSBY_)?SUPABASE_(ANON_KEY|KEY|PUBLISHABLE_KEY|PUBLISHABLE_DEFAULT_KEY|ANON_PUBLIC_KEY)$/;
const SERVICE_KEY_NAMES = /^SUPABASE_(SERVICE_ROLE_KEY|SERVICE_KEY|SECRET_KEY)$/;
const JWT_SECRET_NAMES = /^SUPABASE_JWT_SECRET$/;

/**
 * The cookie name the Supabase client derives (`SupabaseClient.ts`: `sb-${new URL(url).hostname.split('.')[0]}-auth-token`). For `http://standin-supabase:54321` that is `sb-standin-supabase-auth-token`.
 * An app that sets `cookieOptions.name` itself passes that name instead (`StandInPlanInput.cookieName`).
 */
export function supabaseCookieName(url: string): string {
  return `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
}

/**
 * The cookies `@supabase/ssr` would have written for this session: one cookie, or `<name>.0`, `<name>.1`, ... when the value passes the chunk size. The value is base64url, so every character is
 * already URI-safe and the chunk size counts characters.
 */
export function supabaseSessionCookies(name: string, session: Readonly<Record<string, unknown>>): readonly BrowserCookie[] {
  const value = `${SUPABASE_COOKIE_VALUE_PREFIX}${Buffer.from(JSON.stringify(session), "utf8").toString("base64url")}`;
  const cookie = (cookieName: string, part: string): BrowserCookie => ({ name: cookieName, value: part, path: "/", httpOnly: false, secure: false, sameSite: "Lax" });
  if (value.length <= SUPABASE_COOKIE_CHUNK_SIZE) return [cookie(name, value)];
  const chunks: BrowserCookie[] = [];
  for (let at = 0, index = 0; at < value.length; at += SUPABASE_COOKIE_CHUNK_SIZE, index += 1) chunks.push(cookie(`${name}.${index}`, value.slice(at, at + SUPABASE_COOKIE_CHUNK_SIZE)));
  return chunks;
}

/** A version-4-shaped id for an account (an id is not a secret). */
const uuidFrom = (bytes: Buffer): string => {
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
/** An env value a container can carry as one `NAME=value` line. */
const SAFE_ENV_VALUE = /^[A-Za-z0-9:/._~+=-]{1,4096}$/;

export const supabaseProvider: StandInProvider = {
  id: "supabase",
  realHosts: REAL_PROVIDER_HOSTS.supabase,
  plan(input: StandInPlanInput): StandInPlan {
    if (input.accounts.length === 0) throw new StandInPlanRefused("no-accounts");
    const keys = createRunKeyMaker(input.random, input.register);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const publicOrigin = `http://${input.host ?? SUPABASE_STANDIN_ALIAS}:${SUPABASE_STANDIN_PORT}`;
    const jwtSecret = keys.secret(32);
    const keyClaims = (role: string) => ({ iss: "supabase-rovara-standin", ref: "standin", role, iat: nowSeconds, exp: nowSeconds + KEY_TTL_SECONDS });
    const anonKey = keys.remember(signHs256(keyClaims("anon"), jwtSecret));
    const serviceKey = keys.remember(signHs256(keyClaims("service_role"), jwtSecret));
    const accounts: GoTrueAccount[] = input.accounts.map((account) => ({ id: uuidFrom((input.random ?? randomBytes)(16)), email: account.email, password: keys.remember(account.password), role: account.roleRef }));

    const names = new Set(input.envNames);
    const runEnv: Record<string, string> = {}; const buildEnv: Record<string, string> = {};
    for (const name of names) {
      if (URL_NAMES.test(name)) { runEnv[name] = publicOrigin; buildEnv[name] = publicOrigin; }
      else if (PUBLIC_KEY_NAMES.test(name)) { runEnv[name] = anonKey; buildEnv[name] = anonKey; }
      else if (SERVICE_KEY_NAMES.test(name)) runEnv[name] = serviceKey; // never in a build: a bundle must not carry it
      else if (JWT_SECRET_NAMES.test(name)) runEnv[name] = jwtSecret; // the app may verify tokens itself; never in a build
    }
    if (!Object.keys(runEnv).some((name) => URL_NAMES.test(name))) throw new StandInPlanRefused("no-address-env");
    if (Object.values(runEnv).some((value) => !SAFE_ENV_VALUE.test(value))) throw new StandInPlanRefused("unsafe-env-value");

    const cookieName = input.cookieName ?? supabaseCookieName(publicOrigin);
    const issuer = gotrueIssuer(publicOrigin);
    return {
      provider: "supabase", alias: SUPABASE_STANDIN_ALIAS, port: SUPABASE_STANDIN_PORT, publicOrigin,
      serverConfig: { schema: STANDIN_CONFIG_SCHEMA, provider: "supabase", port: SUPABASE_STANDIN_PORT, publicOrigin, tls: null, supabase: { jwtSecret, accounts } },
      runEnv, buildEnv, secrets: keys.values(), bridgeOrigins: [publicOrigin], fixedHostnames: [],
      mintSignIn(roleRef: string): MintedSignIn | null {
        const account = accounts.find((item) => item.role === roleRef);
        if (account === undefined) return null;
        const issuedAt = Math.floor(Date.now() / 1000);
        const accessToken = keys.remember(gotrueAccessToken(account, { issuer, secret: jwtSecret, sessionId: keys.secret(16), issuedAt, ttlSeconds: SESSION_TTL_SECONDS }));
        const refreshToken = keys.secret(12);
        const session = { access_token: accessToken, token_type: "bearer", expires_in: SESSION_TTL_SECONDS, expires_at: issuedAt + SESSION_TTL_SECONDS, refresh_token: refreshToken,
          user: { id: account.id, aud: "authenticated", role: "authenticated", email: account.email, app_metadata: { provider: "email", providers: ["email"], role: account.role }, user_metadata: {} } };
        const cookies = supabaseSessionCookies(cookieName, session);
        for (const cookie of cookies) keys.remember(cookie.value);
        // `supabase-js` without `@supabase/ssr` keeps the session in local storage under the same name.
        return { cookies, localStorage: [{ name: cookieName, value: keys.remember(JSON.stringify(session)) }] };
      },
    };
  },
};
