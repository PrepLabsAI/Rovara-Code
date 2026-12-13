import { createHash, randomBytes } from "node:crypto";
import { CLERK_SANDBOX_FRONTEND_HOST, REAL_PROVIDER_HOSTS } from "../provider-origins.js";
import { generateRunRsaKey, pemBodyLines, signRs256 } from "../rs256.js";
import { createRunKeyMaker } from "../standin-secrets.js";
import { STANDIN_CONFIG_SCHEMA } from "../standin-server.js";
import { StandInPlanRefused, type BrowserCookie, type MintedSignIn, type StandInObservations, type StandInPlan, type StandInPlanInput, type StandInProvider } from "../standin-contract.js";

/**
 * Lane R3-13: Clerk, server-side gating. Environment and run-owned files only (never a change to the customer's repo):
 *
 *  - A per-run RSA pair. `CLERK_JWT_KEY` is the public half, so `@clerk/backend` checks the session token with no network call.
 *  - A minted `pk_live_` publishable key that names a sandbox frontend-API host (`clerk.sandbox.test`), so the SDK needs no real instance and takes its production branch (no development browser handshake).
 *  - A minted `sk_live_` secret key, accepted only by the Backend API stand-in (`clerk-backend-standin.ts`), which `CLERK_API_URL` points at.
 *  - Path (c): the `__session` token (RS256, run-long `exp`, `sub`, `sid`, the role at the claim the code reads) and the `__client_uat` cookie, each also under the suffixed name the SDK reads first.
 *
 * Checked on 2026-12-10 against @clerk/backend 3.38.0 and @clerk/shared (installed in scratch, never in the repo): `authenticateRequest` with the minted key and cookies reports a signed-in session; a
 * token signed by any other key is refused; `getUser` through `CLERK_API_URL` answers from the stand-in.
 *
 * CLIENT-SIDE GATING IS "COULDN'T CHECK", on purpose (the plan, section 5.3): `ClerkProvider` loads clerk-js from the frontend-API host and calls its undocumented, version-bound API (`/v1/environment`,
 * `/v1/client`, token refresh). The browser bridge answers that host from the stand-in, which does not serve it: each request is a 404 in the ledger and `observations().unservedPaths` counts it.
 * `clerkClientSideCouldntCheck` turns that into the reason a run ends with when the assertion fails; a page whose gate runs in the server is unaffected. A client-gated page keeps rung 1 (a component test) as its proof.
 */
export const CLERK_STANDIN_ALIAS = "standin-clerk";
export const CLERK_STANDIN_PORT = 8081;
export { CLERK_SANDBOX_FRONTEND_HOST };
export const CLERK_DEFAULT_ROLE_PATH = "metadata.role";
const SESSION_TTL_SECONDS = 24 * 3600;
const KID = "ins_rovara_standin";
/** The header `cat` that marks a session token for `@clerk/backend` 3.x (`JWT_CATEGORY_SESSION_TOKEN`); a token without it is refused as "not a session token". Older versions ignore it. */
export const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";

const PREFIX = "(NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_|EXPO_PUBLIC_|NUXT_PUBLIC_|GATSBY_)?";
const PUBLISHABLE_NAMES = new RegExp(`^${PREFIX}CLERK_PUBLISHABLE_KEY$`);
const CLERK_NAME = /CLERK_/;
const SAFE_ENV_VALUE = /^[A-Za-z0-9:/._~+=-]{1,4096}$/;

/** The minted publishable key: `pk_live_` plus base64 of `<host>$`, the shape `@clerk/shared` `parsePublishableKey` reads. */
export const mintPublishableKey = (host: string): string => `pk_live_${Buffer.from(`${host}$`).toString("base64")}`;
/** The suffix the SDK adds to cookie names, from the publishable key (`@clerk/shared` `getCookieSuffix`: SHA-1, base64, URL-safe, first 8). */
export const cookieSuffixOf = (publishableKey: string): string => createHash("sha1").update(publishableKey).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").slice(0, 8);

/** `a.b.c` as nested objects: `metadata.role` is `{ metadata: { role } }`. */
function nested(path: string, value: string): Record<string, unknown> {
  const parts = path.split(".").filter((part) => part !== "");
  return parts.reduceRight<unknown>((inner, part) => ({ [part]: inner }), value) as Record<string, unknown>;
}
const SAFE_CLAIM_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

const cookie = (name: string, value: string, httpOnly: boolean): BrowserCookie => ({ name, value, path: "/", httpOnly, secure: false, sameSite: "Lax" });

export const clerkProvider: StandInProvider = {
  id: "clerk",
  realHosts: REAL_PROVIDER_HOSTS.clerk,
  plan(input: StandInPlanInput): StandInPlan {
    if (input.accounts.length === 0) throw new StandInPlanRefused("no-accounts");
    if (!input.envNames.some((name) => CLERK_NAME.test(name))) throw new StandInPlanRefused("no-address-env");
    const rolePath = input.roleClaim ?? CLERK_DEFAULT_ROLE_PATH;
    if (!SAFE_CLAIM_PATH.test(rolePath)) throw new StandInPlanRefused("unsafe-env-value");
    const keys = createRunKeyMaker(input.random, input.register);
    const publicOrigin = `http://${input.host ?? CLERK_STANDIN_ALIAS}:${CLERK_STANDIN_PORT}`;
    const rsa = generateRunRsaKey(KID);
    keys.remember(rsa.privateKeyPem); for (const line of pemBodyLines(rsa.privateKeyPem)) keys.remember(line);
    const publishableKey = mintPublishableKey(CLERK_SANDBOX_FRONTEND_HOST);
    const secretKey = keys.remember(`sk_live_${keys.secret(24)}`);
    // The public half as one line: the SDK strips the armor and the white space, so the single-line form is read the same and fits an env file.
    const jwtKey = rsa.publicKeyPem.split("\n").filter((line) => line !== "" && !line.startsWith("-----")).join("");
    const accounts = input.accounts.map((account) => {
      const tag = (input.random ?? randomBytes)(12).toString("hex");
      return { id: `user_${tag}`, sessionId: `sess_${(input.random ?? randomBytes)(12).toString("hex")}`, email: account.email, firstName: account.email.split("@")[0] ?? "user", role: account.roleRef, password: keys.remember(account.password) };
    });

    const runEnv: Record<string, string> = { CLERK_JWT_KEY: jwtKey, CLERK_SECRET_KEY: secretKey, CLERK_PUBLISHABLE_KEY: publishableKey, CLERK_API_URL: publicOrigin };
    const buildEnv: Record<string, string> = { CLERK_PUBLISHABLE_KEY: publishableKey, CLERK_API_URL: publicOrigin };
    for (const name of input.envNames) if (PUBLISHABLE_NAMES.test(name)) { runEnv[name] = publishableKey; buildEnv[name] = publishableKey; }
    if (Object.values(runEnv).some((value) => !SAFE_ENV_VALUE.test(value))) throw new StandInPlanRefused("unsafe-env-value");
    const suffix = cookieSuffixOf(publishableKey);

    return {
      provider: "clerk", alias: CLERK_STANDIN_ALIAS, port: CLERK_STANDIN_PORT, publicOrigin,
      serverConfig: { schema: STANDIN_CONFIG_SCHEMA, provider: "clerk", port: CLERK_STANDIN_PORT, publicOrigin, tls: null,
        clerk: { secretKey, rsa: { publicKeyPem: rsa.publicKeyPem, kid: KID }, accounts: accounts.map((account) => { const { password, ...rest } = account; void password; return rest; }) } },
      runEnv, buildEnv, secrets: keys.values(),
      // The browser reaches the sandbox frontend-API host through the bridge, which answers from the stand-in (404, counted), so clerk-js never loads and nothing leaves.
      bridgeOrigins: [`https://${CLERK_SANDBOX_FRONTEND_HOST}`], fixedHostnames: [],
      mintSignIn(roleRef: string): MintedSignIn | null {
        const account = accounts.find((item) => item.role === roleRef);
        if (account === undefined) return null;
        const issuedAt = Math.floor(Date.now() / 1000);
        const claims = { ...(input.appOrigin === undefined ? {} : { azp: input.appOrigin }), exp: issuedAt + SESSION_TTL_SECONDS, iat: issuedAt, iss: `https://${CLERK_SANDBOX_FRONTEND_HOST}`, nbf: issuedAt - 5, sid: account.sessionId, sub: account.id, v: 2, ...nested(rolePath, account.role) };
        const token = keys.remember(signRs256(claims, rsa.privateKeyPem, KID, { cat: SESSION_TOKEN_CATEGORY }));
        const uat = String(issuedAt);
        const cookies = [cookie("__session", token, false), cookie(`__session_${suffix}`, token, false), cookie("__client_uat", uat, false), cookie(`__client_uat_${suffix}`, uat, false)];
        for (const item of cookies) keys.remember(item.value);
        return { cookies, localStorage: [] };
      },
    };
  },
};

/** The one reason a Clerk run gives when the browser asked for the frontend API (clerk-js, `/v1/environment`, `/v1/client`) and the assertion did not hold: the gate runs in the browser. Never a pass. */
export type ClerkCouldntCheck = "client-side-gating-not-served";
export function clerkClientSideCouldntCheck(observations: Pick<StandInObservations, "unservedPaths">): ClerkCouldntCheck | null {
  return observations.unservedPaths > 0 ? "client-side-gating-not-served" : null;
}
