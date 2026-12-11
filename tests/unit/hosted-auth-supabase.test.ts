import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { JwtRefused, signHs256, verifyHs256 } from "../../packages/verifier/src/hosted-auth/jwt-hs256.js";
import { GOTRUE_NOT_SERVED_MESSAGE } from "../../packages/verifier/src/hosted-auth/supabase/gotrue-standin.js";
import { SUPABASE_COOKIE_CHUNK_SIZE, SUPABASE_STANDIN_ALIAS, supabaseCookieName, supabaseProvider, supabaseSessionCookies } from "../../packages/verifier/src/hosted-auth/supabase/supabase-provider.js";
import { parseStandInServerConfig } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { StandInPlanRefused, type StandInPlan, type StandInPlanInput } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { startPlanStandIn } from "../support/hosted-auth-world.js";

const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ENV_NAMES = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_JWT_SECRET", "DATABASE_URL"];
const planOf = (overrides: Partial<StandInPlanInput> = {}, registered: string[] = []): StandInPlan =>
  supabaseProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: (value) => registered.push(value), ...overrides });

describe("HS256 tokens", () => {
  const secret = "run-secret-0123456789abcdef";
  const now = 1_800_000_000;
  const good = signHs256({ sub: "u1", aud: "authenticated", exp: now + 60 }, secret);

  it("accepts a token signed with the run's secret", () => {
    expect(verifyHs256(good, secret, { nowSeconds: now, audience: "authenticated" }).sub).toBe("u1");
  });

  it.each([
    ["a token signed with another key", signHs256({ aud: "authenticated", exp: now + 60 }, "another-secret-0123456789"), "signature"],
    ["an expired token", signHs256({ aud: "authenticated", exp: now - 1 }, secret), "expired"],
    ["a token with no expiry", signHs256({ aud: "authenticated" }, secret), "expired"],
    ["a token for another audience", signHs256({ aud: "service", exp: now + 60 }, secret), "audience"],
    ["garbage", "not-a-token", "malformed"],
    ["an empty signature", `${good.split(".").slice(0, 2).join(".")}.`, "signature"],
  ])("refuses %s", (_label, token, reason) => {
    expect(() => verifyHs256(token, secret, { nowSeconds: now, audience: "authenticated" })).toThrowError(new JwtRefused(reason as "signature"));
  });

  it("refuses alg none and every algorithm but HS256, even with a valid-looking signature", () => {
    const head = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ aud: "authenticated", exp: now + 60 })).toString("base64url");
    expect(() => verifyHs256(`${head}.${body}.`, secret, { nowSeconds: now })).toThrowError(new JwtRefused("algorithm"));
    expect(() => verifyHs256(`${head}.${body}.abc`, secret, { nowSeconds: now })).toThrowError(new JwtRefused("algorithm"));
    const rs = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    expect(() => verifyHs256(`${rs}.${body}.abc`, secret, { nowSeconds: now })).toThrowError(new JwtRefused("algorithm"));
  });

  it("refuses a token whose body was changed after signing", () => {
    const [head, , signature] = good.split(".");
    const forgedBody = Buffer.from(JSON.stringify({ sub: "admin", aud: "authenticated", exp: now + 60 })).toString("base64url");
    expect(() => verifyHs256(`${head}.${forgedBody}.${signature}`, secret, { nowSeconds: now })).toThrowError(new JwtRefused("signature"));
  });
});

describe("the Supabase cookie name and chunks", () => {
  // Checked on 2026-12-10 against @supabase/supabase-js 2.120.0 (`SupabaseClient.ts`: `sb-${baseUrl.hostname.split('.')[0]}-auth-token`) and @supabase/ssr 0.12.7 (`base64-` + base64url, chunks of 3180 as `name.0`, `name.1`).
  it.each([
    ["http://standin-supabase:54321", "sb-standin-supabase-auth-token"],
    ["https://abcdefghijklmnop.supabase.co", "sb-abcdefghijklmnop-auth-token"],
    ["http://127.0.0.1:54321", "sb-127-auth-token"],
    ["http://localhost:54321", "sb-localhost-auth-token"],
  ])("derives the name from the host's first label: %s", (url, name) => {
    expect(supabaseCookieName(url)).toBe(name);
  });

  it("names the cookie of a plan from the stand-in's own address, or the app's own cookie name when its code sets one", () => {
    const plan = planOf();
    expect(plan.mintSignIn("admin")?.cookies.map((cookie) => cookie.name)).toEqual(["sb-standin-supabase-auth-token"]);
    expect(planOf({ cookieName: "my-app-auth" }).mintSignIn("admin")?.cookies.map((cookie) => cookie.name)).toEqual(["my-app-auth"]);
  });

  it("keeps one cookie below the chunk size and splits a long session into numbered chunks that join back", () => {
    const short = supabaseSessionCookies("sb-x-auth-token", { access_token: "a" });
    expect(short).toHaveLength(1);
    const session = { access_token: "t".repeat(9000), refresh_token: "r", user: { id: "u" } };
    const chunks = supabaseSessionCookies("sb-x-auth-token", session);
    expect(chunks.map((chunk) => chunk.name)).toEqual(["sb-x-auth-token.0", "sb-x-auth-token.1", "sb-x-auth-token.2", "sb-x-auth-token.3"]);
    expect(chunks.every((chunk) => chunk.value.length <= SUPABASE_COOKIE_CHUNK_SIZE)).toBe(true);
    const joined = chunks.map((chunk) => chunk.value).join("");
    expect(joined.startsWith("base64-")).toBe(true);
    expect(JSON.parse(Buffer.from(joined.slice(7), "base64url").toString("utf8"))).toEqual(session);
  });
});

describe("the Supabase plan", () => {
  it("points only the names the app reads at the stand-in, with environment alone", () => {
    const plan = planOf();
    expect(plan.runEnv.SUPABASE_URL).toBe(`http://${SUPABASE_STANDIN_ALIAS}:54321`);
    expect(plan.runEnv.NEXT_PUBLIC_SUPABASE_URL).toBe(plan.runEnv.SUPABASE_URL);
    expect(plan.runEnv.SUPABASE_ANON_KEY).toBe(plan.runEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY);
    expect(Object.keys(plan.runEnv)).not.toContain("DATABASE_URL");
    expect(plan.fixedHostnames).toEqual([]);
    expect(plan.bridgeOrigins).toEqual([plan.publicOrigin]);
  });

  it("puts the NEXT_PUBLIC family and the public key in the build, never the service key or the signing secret", () => {
    const plan = planOf();
    expect(Object.keys(plan.buildEnv).sort()).toEqual(["NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_URL"]);
    expect(Object.keys(plan.runEnv)).toEqual(expect.arrayContaining(["SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_JWT_SECRET"]));
    for (const secret of [plan.runEnv.SUPABASE_SERVICE_ROLE_KEY!, plan.runEnv.SUPABASE_JWT_SECRET!]) expect(Object.values(plan.buildEnv)).not.toContain(secret);
  });

  it("sets nothing for a name it does not know, and refuses an app with no environment name for the address (the check is then 'couldn't check')", () => {
    expect(() => planOf({ envNames: ["DATABASE_URL", "SUPABASE_ANON_KEY"] })).toThrowError(new StandInPlanRefused("no-address-env"));
    expect(() => planOf({ accounts: [] })).toThrowError(new StandInPlanRefused("no-accounts"));
  });

  it("makes every key fresh per run and tells the register about each before the plan is returned", () => {
    const first: string[] = []; const second: string[] = [];
    const a = planOf({}, first); const b = planOf({}, second);
    expect(a.runEnv.SUPABASE_JWT_SECRET).not.toBe(b.runEnv.SUPABASE_JWT_SECRET);
    expect(a.runEnv.SUPABASE_ANON_KEY).not.toBe(b.runEnv.SUPABASE_ANON_KEY);
    for (const value of [a.runEnv.SUPABASE_JWT_SECRET, a.runEnv.SUPABASE_ANON_KEY, a.runEnv.SUPABASE_SERVICE_ROLE_KEY, ...accounts.map((account) => account.password)]) expect(first).toContain(value);
    expect(a.secrets.every((value) => first.includes(value))).toBe(true);
  });

  it("registers a minted session's token and cookie values the moment they exist", () => {
    const registered: string[] = [];
    const plan = planOf({}, registered);
    const before = registered.length;
    const minted = plan.mintSignIn("admin")!;
    expect(registered.length).toBeGreaterThan(before);
    for (const cookie of minted.cookies) expect(registered).toContain(cookie.value);
    expect(plan.mintSignIn("nobody")).toBeNull();
  });

  it("is repeatable with a fixed random source and nothing else", () => {
    let counter = 0;
    const random = (bytes: number) => Buffer.alloc(bytes, ++counter);
    const issued = (): string => { counter = 0; return planOf({ random }).runEnv.SUPABASE_JWT_SECRET!; };
    expect(issued()).toBe(issued());
  });

  it("writes a container config the container's own parser accepts, with the accounts' roles", () => {
    const plan = planOf();
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    expect(config.provider === "supabase" ? config.supabase.accounts.map((account) => account.role) : null).toEqual(["admin", "member"]);
    expect(() => parseStandInServerConfig(JSON.stringify({ ...plan.serverConfig, schema: "other" }))).toThrow(/schema/);
    expect(() => parseStandInServerConfig(JSON.stringify({ ...plan.serverConfig, provider: "clerk" }))).toThrow(/provider/);
  });
});

describe("the GoTrue stand-in", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

  async function started(registered: string[] = []) {
    const plan = planOf({}, registered);
    const world = await startPlanStandIn(plan);
    closers.push(() => world.running.close());
    const key = plan.runEnv.SUPABASE_ANON_KEY!;
    const call = (path: string, init: RequestInit & { key?: string | null } = {}) => {
      const { key: apikey = key, ...rest } = init;
      return fetch(`${world.target}${path}`, { ...rest, headers: { ...(apikey === null ? {} : { apikey }), "content-type": "application/json", ...(rest.headers as Record<string, string> | undefined) } });
    };
    const signIn = async (index: number) => (await call("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email: accounts[index]!.email, password: accounts[index]!.password }) })).json() as Promise<{ access_token: string; refresh_token: string; user: { app_metadata: { role: string } } }>;
    return { plan, world, call, signIn, key };
  }

  it("signs both roles in and tells the app each one's role", async () => {
    const { signIn } = await started();
    expect((await signIn(0)).user.app_metadata.role).toBe("admin");
    expect((await signIn(1)).user.app_metadata.role).toBe("member");
  });

  it("refuses a wrong password, an unknown email and a missing body with the same error as the hosted service", async () => {
    const { call } = await started();
    for (const body of [{ email: accounts[0]!.email, password: "wrong" }, { email: "nobody@example.test", password: accounts[0]!.password }]) {
      const answer = await call("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify(body) });
      expect(answer.status).toBe(400);
      expect(await answer.json()).toMatchObject({ error_code: "invalid_credentials" });
    }
    expect((await call("/auth/v1/token?grant_type=password", { method: "POST", body: "not json" })).status).toBe(400);
  });

  it("answers getUser for a signed-in token and refuses a token signed with a key that is not the run's", async () => {
    const { call, signIn, plan } = await started();
    const session = await signIn(0);
    const ok = await call("/auth/v1/user", { headers: { authorization: `Bearer ${session.access_token}` } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ email: accounts[0]!.email, app_metadata: { role: "admin" } });
    const forged = signHs256({ aud: "authenticated", sub: "11111111-1111-4111-a111-111111111111", role: "authenticated", exp: Math.floor(Date.now() / 1000) + 600, app_metadata: { role: "admin" } }, randomBytes(32).toString("hex"));
    expect((await call("/auth/v1/user", { headers: { authorization: `Bearer ${forged}` } })).status).toBe(401);
    // Even signed with the right key, a token for a user the run never made is refused.
    const stranger = signHs256({ aud: "authenticated", sub: "11111111-1111-4111-a111-111111111111", exp: Math.floor(Date.now() / 1000) + 600 }, plan.runEnv.SUPABASE_JWT_SECRET!);
    expect((await call("/auth/v1/user", { headers: { authorization: `Bearer ${stranger}` } })).status).toBe(403);
  });

  it("refuses a request whose apikey is missing, forged, or not an anon or service key", async () => {
    const { call, plan } = await started();
    const body = JSON.stringify({ email: accounts[0]!.email, password: accounts[0]!.password });
    const login = (key: string | null) => call("/auth/v1/token?grant_type=password", { method: "POST", body, key });
    expect((await login(null)).status).toBe(401);
    const foreign = signHs256({ role: "anon", exp: Math.floor(Date.now() / 1000) + 600 }, randomBytes(32).toString("hex"));
    expect((await login(foreign)).status).toBe(401);
    const userToken = signHs256({ role: "authenticated", exp: Math.floor(Date.now() / 1000) + 600 }, plan.runEnv.SUPABASE_JWT_SECRET!);
    expect((await login(userToken)).status).toBe(401);
    expect((await login(plan.runEnv.SUPABASE_SERVICE_ROLE_KEY!)).status).toBe(200);
  });

  it("rotates a refresh token once, and sign-out ends the session", async () => {
    const { call, signIn } = await started();
    const session = await signIn(1);
    const refreshed = await call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token: session.refresh_token }) });
    expect(refreshed.status).toBe(200);
    const again = await call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: JSON.stringify({ refresh_token: session.refresh_token }) });
    expect(again.status).toBe(400);
    const next = (await refreshed.json()) as { access_token: string };
    expect((await call("/auth/v1/logout", { method: "POST", headers: { authorization: `Bearer ${next.access_token}` } })).status).toBe(204);
    expect((await call("/auth/v1/user", { headers: { authorization: `Bearer ${next.access_token}` } })).status).toBe(403);
  });

  it("serves no sign-up, no admin API and no other path", async () => {
    const { call, key } = await started();
    for (const [method, path] of [["POST", "/auth/v1/signup"], ["GET", "/auth/v1/admin/users"], ["POST", "/auth/v1/admin/users"], ["GET", "/rest/v1/profiles"], ["POST", "/auth/v1/recover"], ["GET", "/auth/v1/authorize?provider=github"]]) {
      const answer = await call(path!, { method: method!, ...(method === "POST" ? { body: "{}" } : {}), key });
      expect([404], `${method} ${path}`).toContain(answer.status);
      expect(await answer.json()).toMatchObject({ msg: GOTRUE_NOT_SERVED_MESSAGE });
    }
  });

  it("serves the empty key set for HS256, health, and the browser's pre-flight", async () => {
    const { call, world } = await started();
    expect(await (await call("/auth/v1/.well-known/jwks.json", { key: null })).json()).toEqual({ keys: [] });
    expect((await call("/auth/v1/health", { key: null })).status).toBe(200);
    const preflight = await fetch(`${world.target}/auth/v1/token`, { method: "OPTIONS", headers: { origin: "http://app.test", "access-control-request-method": "POST" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("apikey");
  });

  it("refuses a body over the limit and stops counting sign-ins after too many failures", async () => {
    const { call } = await started();
    expect((await call("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email: "x@example.test", password: "x".repeat(70_000) }) })).status).toBe(413);
    let last = 0;
    for (let index = 0; index < 52; index += 1) last = (await call("/auth/v1/token?grant_type=password", { method: "POST", body: JSON.stringify({ email: accounts[0]!.email, password: `wrong-${index}` }) })).status;
    expect(last).toBe(429);
  });

  it("records the method, path and status of each request and nothing a request carried", async () => {
    const registered: string[] = [];
    const { call, signIn, world } = await started(registered);
    const session = await signIn(0);
    await call("/auth/v1/user", { headers: { authorization: `Bearer ${session.access_token}` } });
    await call("/auth/v1/signup", { method: "POST", body: "{}" });
    expect(world.ledger.map((line) => `${line.method} ${line.path} ${line.status}`)).toEqual(["POST /auth/v1/token 200", "GET /auth/v1/user 200", "POST /auth/v1/signup 404"]);
    const text = JSON.stringify(world.ledger);
    for (const value of [...registered, session.access_token, session.refresh_token]) expect(text).not.toContain(value);
  });
});
