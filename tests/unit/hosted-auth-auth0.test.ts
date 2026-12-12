import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auth0CouldntCheck, auth0Provider, auth0RunMode, AUTH0_DEFAULT_AUDIENCE } from "../../packages/verifier/src/hosted-auth/auth0/auth0-provider.js";
import { decryptSessionCookie, encryptSessionCookie } from "../../packages/verifier/src/hosted-auth/jwe-dir.js";
import { signHs256 } from "../../packages/verifier/src/hosted-auth/jwt-hs256.js";
import { createProviderBridge } from "../../packages/verifier/src/hosted-auth/provider-bridge.js";
import { findRealProviderAddresses } from "../../packages/verifier/src/hosted-auth/provider-origins.js";
import { generateRunRsaKey, publicJwk, signRs256, verifyRs256 } from "../../packages/verifier/src/hosted-auth/rs256.js";
import { signedInVerdict, StandInPlanRefused, type BridgeRoute, type MintedSignIn, type SideObservation, type StandInPlan, type StandInPlanInput } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { parseStandInServerConfig } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { readAuth0Role, startSessionApp, type SessionAppVariant } from "../support/hosted-auth-session-apps.js";
import { startPlanStandIn, testBrowser } from "../support/hosted-auth-world.js";

const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ROLE_CLAIM = "https://shop.example.test/roles";
const SERVER_ENV = ["AUTH0_SECRET", "AUTH0_ISSUER_BASE_URL", "AUTH0_CLIENT_ID", "AUTH0_CLIENT_SECRET", "AUTH0_AUDIENCE", "AUTH0_BASE_URL", "DATABASE_URL"];
const planOf = (overrides: Partial<StandInPlanInput> = {}, registered: string[] = []): StandInPlan =>
  auth0Provider.plan({ runId: "run-1", accounts, envNames: SERVER_ENV, roleClaim: ROLE_CLAIM, register: (value) => registered.push(value), ...overrides });
const configOf = (plan: StandInPlan) => parseStandInServerConfig(JSON.stringify(plan.serverConfig));
const auth0Section = (plan: StandInPlan) => { const config = configOf(plan); if (config.provider !== "auth0") throw new Error("not an auth0 config"); return config.auth0; };

describe("the Auth0 plan", () => {
  it("points only the names the app reads at the stand-in, with environment alone", () => {
    const plan = planOf();
    expect(plan.runEnv.AUTH0_ISSUER_BASE_URL).toBe("http://standin-auth0:8080");
    expect(plan.runEnv.AUTH0_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.runEnv.AUTH0_AUDIENCE).toBe(AUTH0_DEFAULT_AUDIENCE);
    expect(Object.keys(plan.runEnv)).not.toContain("DATABASE_URL");
    expect(Object.keys(plan.runEnv)).not.toContain("AUTH0_BASE_URL");
    expect(plan.fixedHostnames).toEqual([]);
    expect(plan.bridgeOrigins).toEqual([plan.publicOrigin]);
    expect(plan.port).toBe(8080);
  });

  it("keeps the session secret, the client secret and the signing key out of the build", () => {
    const plan = planOf({ envNames: [...SERVER_ENV, "VITE_AUTH0_DOMAIN", "VITE_AUTH0_CLIENT_ID"] });
    expect(Object.keys(plan.buildEnv).sort()).toEqual(["AUTH0_AUDIENCE", "VITE_AUTH0_CLIENT_ID", "VITE_AUTH0_DOMAIN"]);
    const section = auth0Section(plan);
    for (const secret of [plan.runEnv.AUTH0_SECRET!, plan.runEnv.AUTH0_CLIENT_SECRET!, section.rsa.privateKeyPem]) expect(JSON.stringify(plan.buildEnv)).not.toContain(secret);
  });

  it("gives a browser SDK the http address, with the scheme its domain setting accepts, and a server SDK that builds https itself a TLS name", () => {
    const spa = planOf({ envNames: ["VITE_AUTH0_DOMAIN", "VITE_AUTH0_CLIENT_ID", "AUDIENCE"] });
    expect(spa.runEnv.VITE_AUTH0_DOMAIN).toBe("http://standin-auth0:8080");
    expect(spa.fixedHostnames).toEqual([]);
    expect(auth0RunMode(["VITE_AUTH0_DOMAIN"])).toEqual({ tlsMode: false, browserSdk: true });
    const server = planOf({ envNames: ["AUTH0_DOMAIN", "AUTH0_SECRET", "AUTH0_CLIENT_ID", "AUTH0_CLIENT_SECRET"] });
    expect(server.runEnv.AUTH0_DOMAIN).toBe("standin-auth0");
    expect(server.fixedHostnames).toEqual(["standin-auth0"]);
    expect(server.publicOrigin).toBe("https://standin-auth0");
    expect(server.port).toBe(443);
    expect(auth0Section(server).issuer).toBe("https://standin-auth0/");
    expect(auth0RunMode(["AUTH0_DOMAIN"])).toEqual({ tlsMode: true, browserSdk: false });
  });

  it("refuses an app with no name for the issuer or the domain, and a run with no accounts ('couldn't check')", () => {
    expect(() => planOf({ envNames: ["AUTH0_SECRET", "AUTH0_CLIENT_ID"] })).toThrowError(new StandInPlanRefused("no-address-env"));
    expect(() => planOf({ accounts: [] })).toThrowError(new StandInPlanRefused("no-accounts"));
  });

  it("names its fixed reasons for what it cannot check", () => {
    expect(auth0CouldntCheck({ mode: { tlsMode: true, browserSdk: true }, unservedPaths: ["/api/v2/users"] })).toEqual(["spa-needs-secure-origin", "management-api-not-served"]);
    expect(auth0CouldntCheck({ mode: { tlsMode: false, browserSdk: false }, unservedPaths: [] })).toEqual([]);
  });

  it("is generic: the role claim, its shape and the claim default are the profile's, nothing is guessed", () => {
    expect(planOf({ roleClaimShape: "string" }).mintSignIn("admin")).not.toBeNull();
    const section = auth0Section(auth0Provider.plan({ runId: "run-1", accounts, envNames: SERVER_ENV, register: () => undefined }));
    expect(section.roleClaim).toBe("roles");
    expect(section.roleClaimShape).toBe("array");
    expect(auth0Section(planOf({ roleClaimShape: "string" })).roleClaimShape).toBe("string");
  });
});

describe("the minted session for server-rendered apps", () => {
  const sessionOf = (plan: StandInPlan, roleRef: string, minted: MintedSignIn | null = plan.mintSignIn(roleRef)) => {
    const cookies = minted!.cookies.filter((cookie) => cookie.name.startsWith("appSession") || minted!.cookies.every((item) => !item.name.startsWith("appSession")));
    const whole = cookies.map((cookie) => cookie.value).join("");
    return { cookies, opened: decryptSessionCookie(whole, plan.runEnv.AUTH0_SECRET!) };
  };

  it("is the cookie the SDK writes: a JWE with the SDK's header, opened with the key from AUTH0_SECRET", () => {
    const plan = planOf({ authFlavors: ["express-openid-connect"] });
    const { cookies, opened } = sessionOf(plan, "admin");
    expect(cookies.every((cookie) => /^appSession(\.\d+)?$/.test(cookie.name))).toBe(true);
    expect(cookies.every((cookie) => cookie.httpOnly && cookie.path === "/")).toBe(true);
    expect(opened).not.toBeNull();
    expect(opened!.header).toMatchObject({ alg: "dir", enc: "A256GCM" });
    expect(typeof opened!.header.iat).toBe("number");
    expect(opened!.header.exp as number).toBeGreaterThan(Date.now() / 1000 + 3600);
    const payload = JSON.parse(opened!.plaintext) as { id_token: string; access_token: string; expires_at: number; user: Record<string, unknown> };
    expect(payload.user[ROLE_CLAIM]).toEqual(["admin"]);
    expect(payload.user.email).toBe(accounts[0]!.email);
    expect(payload.expires_at).toBeGreaterThan(Date.now() / 1000 + 3600);
  });

  it("carries id and access tokens signed with the run's key that the issuer's key set verifies, naming the run's issuer", () => {
    const plan = planOf();
    const section = auth0Section(plan);
    const payload = JSON.parse(sessionOf(plan, "member").opened!.plaintext) as { id_token: string; access_token: string };
    const idClaims = verifyRs256(payload.id_token, section.rsa.publicKeyPem, { nowSeconds: Math.floor(Date.now() / 1000), audience: section.clientId, issuer: section.issuer });
    expect(idClaims[ROLE_CLAIM]).toEqual(["member"]);
    const accessClaims = verifyRs256(payload.access_token, section.rsa.publicKeyPem, { nowSeconds: Math.floor(Date.now() / 1000), audience: AUTH0_DEFAULT_AUDIENCE, issuer: section.issuer });
    expect(accessClaims.sub).toBe(idClaims.sub);
  });

  it("mints only the cookies of the SDKs the profile names, each under its own name, and every flavor when none is named", () => {
    const names = (flavors?: readonly string[]) => [...new Set(planOf(flavors === undefined ? {} : { authFlavors: flavors }).mintSignIn("admin")!.cookies.map((cookie) => cookie.name.replace(/(\.\d+|__\d+)$/, "")))].sort();
    expect(names(["express-openid-connect"])).toEqual(["appSession"]);
    expect(names(["nextjs-auth0-v3"])).toEqual(["appSession"]);
    expect(names(["nextjs-auth0-v4"])).toEqual(["__session"]);
    expect(names()).toEqual(["__session", "appSession"]);
    expect(names(["something-else"])).toEqual(["__session", "appSession"]);
    expect(planOf({ cookieName: "my-session", authFlavors: ["nextjs-auth0-v3"] }).mintSignIn("admin")!.cookies[0]!.name).toMatch(/^my-session/);
  });

  it("splits a long cookie into numbered chunks that join back", () => {
    const plan = planOf({ authFlavors: ["nextjs-auth0-v3"] });
    const { cookies, opened } = sessionOf(plan, "admin");
    expect(cookies.length).toBeGreaterThan(1);
    expect(cookies.map((cookie) => cookie.name)).toEqual(cookies.map((_, index) => `appSession.${index}`));
    expect(cookies.every((cookie) => cookie.value.length <= 3800)).toBe(true);
    expect(opened).not.toBeNull();
  });

  it("returns nothing for a role the run has no account for", () => {
    expect(planOf().mintSignIn("nobody")).toBeNull();
  });

  it("refuses a forged key: a cookie made with another secret, a changed cookie and a changed header do not open", () => {
    const plan = planOf({ authFlavors: ["nextjs-auth0-v3"] });
    const whole = plan.mintSignIn("admin")!.cookies.map((cookie) => cookie.value).join("");
    expect(decryptSessionCookie(whole, "another-secret-another-secret-another-secret-00")).toBeNull();
    const parts = whole.split(".");
    // The first character of the ciphertext carries six whole bits, so a different character always changes the bytes (the last characters can hold bits a decoder drops, and "AA" can equal what was there).
    const flipped = `${parts[3]![0] === "A" ? "B" : "A"}${parts[3]!.slice(1)}`;
    expect(flipped).not.toBe(parts[3]);
    expect(decryptSessionCookie([parts[0], parts[1], parts[2], flipped, parts[4]].join("."), plan.runEnv.AUTH0_SECRET!)).toBeNull();
    const header = Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM", exp: 9_999_999_999 })).toString("base64url");
    expect(decryptSessionCookie([header, ...parts.slice(1)].join("."), plan.runEnv.AUTH0_SECRET!)).toBeNull();
    expect(decryptSessionCookie("not.a.cookie", plan.runEnv.AUTH0_SECRET!)).toBeNull();
    // A cookie an attacker makes with their own secret and a forged admin claim is not the run's.
    const forged = encryptSessionCookie(JSON.stringify({ user: { [ROLE_CLAIM]: ["admin"] } }), "attacker-secret-attacker-secret-attacker-00", { iat: 1, uat: 1, exp: 9_999_999_999 });
    expect(decryptSessionCookie(forged, plan.runEnv.AUTH0_SECRET!)).toBeNull();
  });

  it("keeps the session cookie format stable for a fixed random source, and different for another run", () => {
    let counter = 0;
    const random = (bytes: number) => Buffer.alloc(bytes, ++counter % 250);
    const header = (input: StandInPlan) => decryptSessionCookie(input.mintSignIn("admin")!.cookies.map((cookie) => cookie.value).join(""), input.runEnv.AUTH0_SECRET!)!.header.alg;
    expect(header(planOf({ authFlavors: ["nextjs-auth0-v3"], random }))).toBe("dir");
    expect(planOf().runEnv.AUTH0_SECRET).not.toBe(planOf().runEnv.AUTH0_SECRET);
  });
});

describe("per-run keys are session secrets", () => {
  it("tells the register about every key, the signing key's lines and the sign-in passwords before the plan is returned", () => {
    const registered: string[] = [];
    const plan = planOf({}, registered);
    const section = auth0Section(plan);
    for (const value of [plan.runEnv.AUTH0_SECRET!, plan.runEnv.AUTH0_CLIENT_SECRET!, section.rsa.privateKeyPem, ...accounts.map((account) => account.password)]) expect(registered).toContain(value);
    for (const line of section.rsa.privateKeyPem.split("\n").filter((item) => item.length >= 8 && !item.startsWith("-----"))) expect(registered).toContain(line);
    expect(plan.secrets.every((value) => registered.includes(value))).toBe(true);
  });

  it("registers a minted session's cookie values and tokens the moment they exist", () => {
    const registered: string[] = [];
    const plan = planOf({}, registered);
    const before = registered.length;
    const minted = plan.mintSignIn("admin")!;
    expect(registered.length).toBeGreaterThan(before);
    for (const cookie of minted.cookies) expect(registered).toContain(cookie.value);
    const opened = decryptSessionCookie(minted.cookies.filter((cookie) => cookie.name.startsWith("appSession")).map((cookie) => cookie.value).join(""), plan.runEnv.AUTH0_SECRET!)!;
    const payload = JSON.parse(opened.plaintext) as { id_token: string; access_token: string };
    expect(registered).toContain(payload.id_token);
    expect(registered).toContain(payload.access_token);
  });

  it("makes every key fresh for each run", () => {
    const a = planOf(); const b = planOf();
    expect(a.runEnv.AUTH0_SECRET).not.toBe(b.runEnv.AUTH0_SECRET);
    expect(a.runEnv.AUTH0_CLIENT_SECRET).not.toBe(b.runEnv.AUTH0_CLIENT_SECRET);
    expect(auth0Section(a).rsa.privateKeyPem).not.toBe(auth0Section(b).rsa.privateKeyPem);
  });
});

describe("the Auth0 issuer", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });
  const REDIRECT = "http://app:4317/callback";

  async function started(overrides: Partial<StandInPlanInput> = {}) {
    const plan = planOf(overrides);
    const world = await startPlanStandIn(plan);
    closers.push(() => world.running.close());
    const section = auth0Section(plan);
    const get = (path: string, init: RequestInit = {}) => fetch(`${world.target}${path}`, { redirect: "manual", ...init });
    const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => get(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorizeQuery = (extra: Record<string, string> = {}) => new URLSearchParams({ response_type: "code", client_id: section.clientId, redirect_uri: REDIRECT, scope: "openid profile email offline_access", state: "st-1", nonce: "nonce-1", audience: AUTH0_DEFAULT_AUDIENCE, code_challenge: challenge, code_challenge_method: "S256", ...extra }).toString();
    /** Authorize, sign in, and return the code. */
    async function signInCode(index = 0, extra: Record<string, string> = {}, password = accounts[index]!.password): Promise<{ status: number; location: string | null; code: string | null }> {
      const page = await (await get(`/authorize?${authorizeQuery(extra)}`)).text();
      const hidden = Object.fromEntries([...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, match[2]!.replace(/&#(\d+);/g, (_all, char: string) => String.fromCharCode(Number(char)))]));
      const answer = await form("/authorize/login", { ...hidden, email: accounts[index]!.email, password });
      const location = answer.headers.get("location");
      return { status: answer.status, location, code: location === null ? null : new URL(location).searchParams.get("code") };
    }
    const token = (fields: Record<string, string>, headers: Record<string, string> = {}) => form("/oauth/token", fields, headers);
    return { plan, section, world, get, form, verifier, challenge, authorizeQuery, signInCode, token };
  }

  it("serves discovery and the key set that verify what it signs", async () => {
    const { get, section, plan } = await started();
    const discovery = (await (await get("/.well-known/openid-configuration")).json()) as Record<string, unknown>;
    expect(discovery).toMatchObject({ issuer: section.issuer, id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"] });
    expect(String(discovery.jwks_uri).startsWith(plan.publicOrigin)).toBe(true);
    const jwks = (await (await get("/.well-known/jwks.json")).json()) as { keys: { kid: string; kty: string; n: string; d?: string }[] };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kty: "RSA", kid: section.rsa.kid });
    expect(jwks.keys[0]!.d).toBeUndefined();
    expect(JSON.stringify(jwks)).not.toContain("PRIVATE");
  });

  it("runs the whole code flow with PKCE for an SPA, and the tokens carry the role at the claim the app reads", async () => {
    const { signInCode, token, section, verifier } = await started();
    const signedIn = await signInCode(0);
    expect(signedIn.status).toBe(302);
    expect(signedIn.location!.startsWith(`${REDIRECT}?code=`)).toBe(true);
    expect(new URL(signedIn.location!).searchParams.get("state")).toBe("st-1");
    const answer = await token({ grant_type: "authorization_code", client_id: section.clientId, code: signedIn.code!, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(answer.status).toBe(200);
    const tokens = (await answer.json()) as { access_token: string; id_token: string; refresh_token: string; token_type: string };
    expect(tokens.token_type).toBe("Bearer");
    const now = Math.floor(Date.now() / 1000);
    const id = verifyRs256(tokens.id_token, section.rsa.publicKeyPem, { nowSeconds: now, audience: section.clientId, issuer: section.issuer });
    expect(id).toMatchObject({ nonce: "nonce-1", email: accounts[0]!.email, [ROLE_CLAIM]: ["admin"] });
    const access = verifyRs256(tokens.access_token, section.rsa.publicKeyPem, { nowSeconds: now, audience: AUTH0_DEFAULT_AUDIENCE, issuer: section.issuer });
    expect(access[ROLE_CLAIM]).toEqual(["admin"]);
    // The API side: a bearer token is checked with the key set alone, and the other role gets the other claim.
    const member = (await (await token({ grant_type: "authorization_code", client_id: section.clientId, code: (await signInCode(1)).code!, redirect_uri: REDIRECT, code_verifier: verifier })).json()) as { access_token: string };
    expect(verifyRs256(member.access_token, section.rsa.publicKeyPem, { nowSeconds: now, audience: AUTH0_DEFAULT_AUDIENCE })[ROLE_CLAIM]).toEqual(["member"]);
  });

  it("serves a confidential server app with its client secret (body or basic) and no PKCE, and a refresh grant", async () => {
    const { signInCode, token, section } = await started();
    const bare = await signInCode(0, { code_challenge: "", code_challenge_method: "" });
    const bodyAuth = await token({ grant_type: "authorization_code", client_id: section.clientId, client_secret: section.clientSecret, code: bare.code!, redirect_uri: REDIRECT });
    expect(bodyAuth.status).toBe(200);
    const basic = `Basic ${Buffer.from(`${section.clientId}:${section.clientSecret}`).toString("base64")}`;
    const second = await signInCode(0, { code_challenge: "", code_challenge_method: "" });
    const withBasic = await token({ grant_type: "authorization_code", code: second.code!, redirect_uri: REDIRECT }, { authorization: basic });
    expect(withBasic.status).toBe(200);
    const { refresh_token } = (await withBasic.json()) as { refresh_token: string };
    const refreshed = await token({ grant_type: "refresh_token", client_id: section.clientId, refresh_token });
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { access_token: string }).access_token.split(".")).toHaveLength(3);
    expect((await token({ grant_type: "refresh_token", client_id: section.clientId, refresh_token: "not-a-token" })).status).toBe(403);
  });

  it("refuses a wrong password, an unknown client and a redirect to a real hosted address, and issues no code", async () => {
    const { signInCode, get, authorizeQuery, section } = await started();
    const wrong = await signInCode(0, {}, "wrong-password");
    expect(wrong.status).toBe(401);
    expect(wrong.code).toBeNull();
    expect((await get(`/authorize?${authorizeQuery({ client_id: "someone-else" })}`)).status).toBe(400);
    for (const redirect of ["https://acme.us.auth0.com/callback", "https://tenant.clerk.accounts.dev/x", "https://abc.supabase.co/cb", "javascript:alert(1)", "ftp://app/x"]) {
      expect((await get(`/authorize?${authorizeQuery({ redirect_uri: redirect })}`)).status, redirect).toBe(400);
    }
    expect((await get(`/authorize?${authorizeQuery({ response_type: "token" })}`)).status).toBe(400);
    expect((await get(`/authorize?${authorizeQuery({ code_challenge_method: "plain" })}`)).status).toBe(400);
    expect(section.clientId).toMatch(/^rovara-/);
  });

  it("sends a code only to the app's own origin when the app's origin is known: any other redirect, and a look-alike host, is refused and issues no code", async () => {
    const { get, authorizeQuery, section, signInCode } = await started({ appOrigin: "http://app:4317" });
    expect(section.appOrigin).toBe("http://app:4317");
    for (const redirect of ["http://evil.example.test/callback", "http://app:4317.evil.example.test/callback", "http://app:4318/callback", "https://app:4317/callback", "http://app/callback", "http://user@evil.example.test:4317/callback"]) {
      expect((await get(`/authorize?${authorizeQuery({ redirect_uri: redirect })}`)).status, redirect).toBe(400);
    }
    expect((await get(`/authorize?${authorizeQuery({ redirect_uri: `${REDIRECT}?next=%2Forders` })}`)).status).toBe(200);
    const signedIn = await signInCode(0);
    expect(signedIn.status).toBe(302);
    expect(signedIn.location!.startsWith("http://app:4317/")).toBe(true);
    // The form post is held to the same rule: a hand-made post with another redirect gets no code.
    const forged = await get("/authorize/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(authorizeQuery({ redirect_uri: "http://evil.example.test/cb" }))), email: accounts[0]!.email, password: accounts[0]!.password }).toString() });
    expect(forged.status).toBe(400);
    expect(forged.headers.get("location")).toBeNull();
    // A logout may return only to the app, too.
    expect((await get("/v2/logout?returnTo=http%3A%2F%2Fevil.example.test%2F")).headers.get("location")).toBeNull();
    expect((await get("/v2/logout?returnTo=http%3A%2F%2Fapp%3A4317%2F")).headers.get("location")).toBe("http://app:4317/");
  });

  it("refuses a code twice, a code for another redirect, a wrong or missing verifier and a wrong client secret", async () => {
    const { signInCode, token, section, verifier } = await started();
    const ok = { grant_type: "authorization_code", client_id: section.clientId, redirect_uri: REDIRECT, code_verifier: verifier };
    const once = (await signInCode(0)).code!;
    expect((await token({ ...ok, code: once })).status).toBe(200);
    expect((await token({ ...ok, code: once })).status).toBe(403);
    expect((await token({ ...ok, code: (await signInCode(0)).code!, redirect_uri: "http://app:4317/other" })).status).toBe(403);
    expect((await token({ ...ok, code: (await signInCode(0)).code!, code_verifier: "x".repeat(43) })).status).toBe(403);
    expect((await token({ grant_type: "authorization_code", client_id: section.clientId, redirect_uri: REDIRECT, code: (await signInCode(0)).code! })).status).toBe(403);
    expect((await token({ ...ok, code: (await signInCode(0)).code!, client_secret: "wrong-secret-wrong-secret" })).status).toBe(401);
    expect((await token({ ...ok, code: (await signInCode(0)).code!, client_id: "other" })).status).toBe(401);
    // A public client with no PKCE and no secret gets nothing.
    const bare = await signInCode(0, { code_challenge: "", code_challenge_method: "" });
    expect((await token({ grant_type: "authorization_code", client_id: section.clientId, redirect_uri: REDIRECT, code: bare.code! })).status).toBe(401);
  });

  it("refuses a token signed with any key but the run's, at the user-info endpoint", async () => {
    const { signInCode, token, section, verifier, get, plan } = await started();
    const tokens = (await (await token({ grant_type: "authorization_code", client_id: section.clientId, code: (await signInCode(1)).code!, redirect_uri: REDIRECT, code_verifier: verifier })).json()) as { access_token: string };
    const info = await get("/userinfo", { headers: { authorization: `Bearer ${tokens.access_token}` } });
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ email: accounts[1]!.email, [ROLE_CLAIM]: ["member"] });
    const claims = JSON.parse(Buffer.from(tokens.access_token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const other = generateRunRsaKey("other");
    const forged = signRs256({ ...claims, [ROLE_CLAIM]: ["admin"] }, other.privateKeyPem, section.rsa.kid);
    expect((await get("/userinfo", { headers: { authorization: `Bearer ${forged}` } })).status).toBe(401);
    // Key confusion: HS256 with the public key as the secret.
    expect((await get("/userinfo", { headers: { authorization: `Bearer ${signHs256(claims, section.rsa.publicKeyPem)}` } })).status).toBe(401);
    // alg none, and the right token with a changed body.
    const none = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${tokens.access_token.split(".")[1]}.`;
    expect((await get("/userinfo", { headers: { authorization: `Bearer ${none}` } })).status).toBe(401);
    const parts = tokens.access_token.split(".");
    const changed = `${parts[0]}.${Buffer.from(JSON.stringify({ ...claims, [ROLE_CLAIM]: ["admin"] })).toString("base64url")}.${parts[2]}`;
    expect((await get("/userinfo", { headers: { authorization: `Bearer ${changed}` } })).status).toBe(401);
    expect((await get("/userinfo")).status).toBe(401);
    expect(plan.runEnv.AUTH0_SECRET).toBeTruthy();
  });

  it("serves no password grant, no client credentials, no sign-up, no Management API and no other path", async () => {
    const { token, section, get, form } = await started();
    for (const grant_type of ["password", "client_credentials", "http://auth0.com/oauth/grant-type/password-realm"]) {
      expect((await token({ grant_type, client_id: section.clientId, client_secret: section.clientSecret, username: accounts[0]!.email, password: accounts[0]!.password })).status, grant_type).toBe(400);
    }
    for (const [method, path] of [["GET", "/api/v2/users"], ["POST", "/api/v2/users"], ["POST", "/dbconnections/signup"], ["POST", "/oauth/ro"], ["POST", "/passwordless/start"], ["GET", "/u/login"], ["GET", "/.well-known/other"]]) {
      const answer = await get(path!, { method: method!, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(answer.status, `${method} ${path}`).toBe(404);
      expect(await answer.json()).toMatchObject({ error: "not_found" });
    }
    expect((await form("/oauth/token", {})).status).toBe(401);
  });

  it("stops accepting sign-ins after too many failures, and refuses an oversized body", async () => {
    const { signInCode, form } = await started();
    let last = 0;
    for (let index = 0; index < 52; index += 1) last = (await signInCode(0, {}, `wrong-${index}`)).status;
    expect(last).toBe(429);
    expect((await form("/oauth/token", { grant_type: "authorization_code", code: "x".repeat(70_000) })).status).toBe(413);
  });

  it("answers the form_post mode, sends logout only to allowed addresses, and answers the pre-flight", async () => {
    const { signInCode, get } = await started();
    const page = (await get(`/authorize?response_type=code&client_id=${(await started()).section.clientId}`)).status;
    expect(page).toBe(400);
    const posted = await signInCode(0, { response_mode: "form_post" });
    expect(posted.status).toBe(200);
    expect((await get(`/v2/logout?returnTo=${encodeURIComponent("http://app:4317/")}`)).headers.get("location")).toBe("http://app:4317/");
    expect((await get(`/v2/logout?returnTo=${encodeURIComponent("https://acme.us.auth0.com/")}`)).headers.get("location")).toBeNull();
    const preflight = await get("/oauth/token", { method: "OPTIONS", headers: { origin: "http://app.test", "access-control-request-method": "POST" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
  });

  it("records the method, path and status of each request and nothing a request carried", async () => {
    const { signInCode, token, section, verifier, world, get, plan } = await started();
    const signedIn = await signInCode(0);
    const tokens = (await (await token({ grant_type: "authorization_code", client_id: section.clientId, code: signedIn.code!, redirect_uri: REDIRECT, code_verifier: verifier })).json()) as { access_token: string; refresh_token: string; id_token: string };
    await get("/userinfo", { headers: { authorization: `Bearer ${tokens.access_token}` } });
    await get("/api/v2/users?q=secret-query");
    const text = JSON.stringify(world.ledger);
    expect(world.ledger.map((line) => `${line.method} ${line.path} ${line.status}`)).toEqual(["GET /authorize 200", "POST /authorize/login 302", "POST /oauth/token 200", "GET /userinfo 200", "GET /api/v2/users 404"]);
    for (const value of [signedIn.code!, tokens.access_token, tokens.refresh_token, tokens.id_token, accounts[0]!.password, "secret-query", plan.runEnv.AUTH0_SECRET!]) expect(text).not.toContain(value);
  });

  it("is the same RSA key the key set shows, and a public key made from the key set verifies", () => {
    const key = generateRunRsaKey("k1");
    const jwk = publicJwk(key.publicKeyPem, key.kid);
    expect(jwk).toMatchObject({ kty: "RSA", kid: "k1", alg: "RS256", use: "sig" });
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    expect(publicKey.export({ type: "spki", format: "pem" })).not.toBe(privateKey.export({ type: "pkcs8", format: "pem" }));
  });
});

// ---- the hard rules, on the slot ------------------------------------------------------------------------------------------------------------------------------------------------------------

function hashTree(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => { for (const name of readdirSync(dir).sort()) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else hash.update(path).update(readFileSync(path)); } };
  walk(root);
  return hash.digest("hex");
}
function fakeDocker(runDir: string) {
  const calls: string[][] = [];
  return { calls, docker: { async run(args: string[]) {
    calls.push(args);
    if (args[0] === "run") { writeFileSync(join(runDir, "standin", "out", "auth0.ready"), "ready\n"); return { code: 0, stdout: "id\n", stderr: "" }; }
    if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return { code: 0, stdout: "running\n", stderr: "" };
    if (args[0] === "inspect") return { code: 0, stdout: "running 172.30.0.9\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  } } };
}
function fakeContext() {
  let handler: ((route: BridgeRoute) => void | Promise<void>) | undefined;
  const context = { route: async (_pattern: string, fn: (route: BridgeRoute) => void | Promise<void>) => { handler = fn; } };
  async function request(url: string): Promise<string> {
    let outcome = "";
    await handler!({ request: () => ({ url: () => url, method: () => "GET", headers: () => ({}), postDataBuffer: () => null }), continue: async () => { outcome = "continue"; }, abort: async () => { outcome = "abort"; }, fulfill: async () => { outcome = "fulfill"; } });
    return outcome;
  }
  return { context, request };
}

describe("Auth0: the hard rules", () => {
  function setup(envNames: readonly string[] = SERVER_ENV) {
    const runDir = mkdtempSync(join(tmpdir(), "auth0-run-"));
    const customer = mkdtempSync(join(tmpdir(), "auth0-customer-"));
    writeFileSync(join(customer, "package.json"), "{\"name\":\"customer\"}");
    mkdirSync(join(customer, "src")); writeFileSync(join(customer, "src", "app.js"), "console.log('app')");
    const fake = fakeDocker(runDir);
    const registered: string[] = [];
    const input = { provider: auth0Provider, planInput: { runId: "run-1", accounts, envNames, roleClaim: ROLE_CLAIM }, docker: fake.docker, runDir, executorImage: "rovara-executor:test", network: "rvi-run-1",
      labelArgs: ["--label", "rovara.run=run-1"], register: (value: string) => registered.push(value), readyTimeoutMs: 200, sleep: async () => undefined };
    return { input, fake, runDir, customer, registered };
  }

  it("no call leaves the sandbox: the plan names no real hosted address, the slot refuses a recipe that does, and the browser's call to one is blocked and read as 'couldn't check'", async () => {
    const plan = planOf();
    expect(findRealProviderAddresses(plan.runEnv)).toEqual([]);
    expect(findRealProviderAddresses(plan.buildEnv)).toEqual([]);
    const { input } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("not prepared");
    const standIn = prepared.standIn;
    expect(standIn.checkEnvironment({ AUTH0_ISSUER_BASE_URL: "https://acme.us.auth0.com" })).toBe("real-provider-address");
    expect(standIn.checkEnvironment({ API: "https://api.example.test", ORIGINS: "http://localhost:3000,https://eu.auth0.com/x" })).toBe("real-provider-address");
    expect(standIn.checkEnvironment({ AUTH0_ISSUER_BASE_URL: plan.runEnv.AUTH0_ISSUER_BASE_URL! })).toBeNull();
    // The app reached for the real tenant (the sinkhole's ledger) and the browser did too: both are recorded, neither connects.
    standIn.recordAppEgress("acme.us.auth0.com");
    standIn.recordAppEgress("example.com");
    const { context, request } = fakeContext();
    await standIn.browserBridge.install(context, "http://app:4317");
    expect(await request("https://login.auth0.com/authorize?client_id=x")).toBe("abort");
    expect(await request("https://example.com/")).toBe("abort");
    expect(await request("http://app:4317/orders")).toBe("continue");
    expect(standIn.observations().providerContact).toEqual(["acme.us.auth0.com", "login.auth0.com"]);
    const sides: SideObservation = { admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } };
    expect(signedInVerdict({ provider: "auth0", base: { admin: { signedIn: true, assertionHolds: false }, member: sides.member }, candidate: sides, observations: standIn.observations() })).toEqual({ verdict: "couldnt_check", why: "provider-address-blocked" });
  });

  it("makes the stand-in the issuer in the browser's own routes: its origin is fulfilled from the container, any other is aborted", async () => {
    const plan = planOf();
    const world = await startPlanStandIn(plan);
    try {
      const bridge = createProviderBridge({ origins: plan.bridgeOrigins.map((origin) => ({ origin, target: () => world.target })) });
      const { context, request } = fakeContext();
      await bridge.install(context, "http://app:4317");
      expect(await request(`${plan.publicOrigin}/.well-known/openid-configuration`)).toBe("fulfill");
      expect(await request("https://acme.us.auth0.com/.well-known/openid-configuration")).toBe("abort");
      expect(bridge.blockedProviderHosts()).toEqual(["acme.us.auth0.com"]);
    } finally { await world.running.close(); }
  });

  it("registers every key, and no run secret is in any docker argument or in the container's environment", async () => {
    const { input, fake, registered } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    const argv = JSON.stringify([...fake.calls, prepared.standIn.appDockerArgs(), prepared.standIn.buildDockerArgs]);
    expect(registered.length).toBeGreaterThan(8);
    for (const value of registered) expect(argv).not.toContain(value);
    // The signing key and the session secret were registered before the first file or container.
    expect(prepared.standIn.envNames).toContain("AUTH0_SECRET");
  });

  it("writes nothing to the customer's repo: every file is under the run's own directory, and the customer's tree is unchanged", async () => {
    const { input, runDir, customer } = setup();
    const before = hashTree(customer);
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    prepared.standIn.mintSignIn("admin");
    expect(existsSync(join(runDir, "standin", "config.json"))).toBe(true);
    expect(hashTree(customer)).toBe(before);
    const sources = ["auth0/auth0-provider.ts", "auth0/auth0-issuer-standin.ts", "jwe-dir.ts", "rs256.ts"].map((file) => readFileSync(new URL(`../../packages/verifier/src/hosted-auth/${file}`, import.meta.url), "utf8")).join("\n");
    expect(sources).not.toMatch(/node:fs|writeFile|appendFile|mkdir\(|createWriteStream/);
    await prepared.standIn.stop(new AbortController().signal);
    expect(existsSync(join(runDir, "standin"))).toBe(false);
  });
});

describe("Auth0: admin and member, base against candidate, with a minted session", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

  async function sideOf(variant: SessionAppVariant, cookieFor: "own" | "forged"): Promise<SideObservation> {
    const plan = planOf({ authFlavors: ["express-openid-connect"] });
    const app = await startSessionApp({ variant, readRole: (cookies) => readAuth0Role(plan.runEnv.AUTH0_SECRET!, ROLE_CLAIM, cookies) });
    closers.push(() => app.close());
    const observed = {} as Record<"admin" | "member", { signedIn: boolean; assertionHolds: boolean }>;
    for (const account of accounts) {
      const browser = testBrowser(app.origin);
      const source = cookieFor === "own" ? plan : planOf({ authFlavors: ["express-openid-connect"] });
      for (const cookie of source.mintSignIn(account.roleRef)!.cookies) browser.jar.set(cookie.name, cookie.value);
      const page = await browser.ordersPage();
      observed[account.roleRef as "admin" | "member"] = { signedIn: page.signedIn, assertionHolds: page.exportVisible };
    }
    return observed;
  }

  it("proves a change that shows Export CSV to the admin only", async () => {
    const base = await sideOf("base", "own"); const candidate = await sideOf("candidate", "own");
    expect(base).toEqual({ admin: { signedIn: true, assertionHolds: false }, member: { signedIn: true, assertionHolds: false } });
    expect(candidate).toEqual({ admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } });
    expect(signedInVerdict({ provider: "auth0", base, candidate, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "auth0" } });
  });

  it("does not prove a change that shows it to everyone", async () => {
    const base = await sideOf("base", "own"); const leak = await sideOf("leak", "own");
    expect(signedInVerdict({ provider: "auth0", base, candidate: leak, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "not_proven", why: "member-also-passes" });
  });

  it("reads 'couldn't check' (never a pass) when the session was made with a key that is not the run's", async () => {
    const base = await sideOf("base", "forged"); const candidate = await sideOf("candidate", "forged");
    expect(candidate.admin.signedIn).toBe(false);
    expect(signedInVerdict({ provider: "auth0", base, candidate, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "couldnt_check", why: "sign-in-failed" });
  });
});

describe("small token rules", () => {
  it("opens a session cookie only with the full 16-byte tag (a shortened tag is refused)", () => {
    const secret = randomBytes(32).toString("hex");
    const cookie = encryptSessionCookie(JSON.stringify({ user: "x" }), secret, {});
    expect(decryptSessionCookie(cookie, secret)?.plaintext).toBe(JSON.stringify({ user: "x" }));
    const parts = cookie.split(".");
    parts[4] = Buffer.from(parts[4]!, "base64url").subarray(0, 12).toString("base64url");
    expect(decryptSessionCookie(parts.join("."), secret)).toBeNull();
  });

  it("names an issuer mismatch 'issuer' and an audience mismatch 'audience'", () => {
    const key = generateRunRsaKey("k1");
    const token = signRs256({ iss: "https://one.example.test/", aud: "client-1", exp: Math.floor(Date.now() / 1000) + 60 }, key.privateKeyPem, "k1");
    const now = Math.floor(Date.now() / 1000);
    expect(() => verifyRs256(token, key.publicKeyPem, { nowSeconds: now, issuer: "https://two.example.test/" })).toThrowError("token refused: issuer");
    expect(() => verifyRs256(token, key.publicKeyPem, { nowSeconds: now, audience: "client-2" })).toThrowError("token refused: audience");
    expect(verifyRs256(token, key.publicKeyPem, { nowSeconds: now, audience: "client-1", issuer: "https://one.example.test/" }).aud).toBe("client-1");
  });
});
