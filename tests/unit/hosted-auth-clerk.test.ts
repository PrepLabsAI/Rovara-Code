import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLERK_SANDBOX_FRONTEND_HOST, clerkClientSideCouldntCheck, clerkProvider, cookieSuffixOf, mintPublishableKey, SESSION_TOKEN_CATEGORY } from "../../packages/verifier/src/hosted-auth/clerk/clerk-provider.js";
import { signHs256 } from "../../packages/verifier/src/hosted-auth/jwt-hs256.js";
import { createProviderBridge } from "../../packages/verifier/src/hosted-auth/provider-bridge.js";
import { findRealProviderAddresses, realClerkHostOfKey } from "../../packages/verifier/src/hosted-auth/provider-origins.js";
import { generateRunRsaKey, signRs256, verifyRs256 } from "../../packages/verifier/src/hosted-auth/rs256.js";
import { signedInVerdict, StandInPlanRefused, type BridgeRoute, type SideObservation, type StandInPlan, type StandInPlanInput } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { parseStandInServerConfig } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { readClerkRole, startSessionApp, type SessionAppVariant } from "../support/hosted-auth-session-apps.js";
import { startPlanStandIn, testBrowser } from "../support/hosted-auth-world.js";

const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ENV_NAMES = ["NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "CLERK_SECRET_KEY", "NEXT_PUBLIC_CLERK_SIGN_IN_URL", "DATABASE_URL"];
const APP = "http://app:4317";
const planOf = (overrides: Partial<StandInPlanInput> = {}, registered: string[] = []): StandInPlan =>
  clerkProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, appOrigin: APP, register: (value) => registered.push(value), ...overrides });
const clerkSection = (plan: StandInPlan) => { const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig)); if (config.provider !== "clerk") throw new Error("not a clerk config"); return config.clerk; };
const pemOf = (jwtKey: string): string => `-----BEGIN PUBLIC KEY-----\n${jwtKey.replace(/(.{64})/g, "$1\n")}\n-----END PUBLIC KEY-----\n`;
const now = (): number => Math.floor(Date.now() / 1000);
const claimsOf = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
const tokenOf = (plan: StandInPlan, roleRef: string): string => plan.mintSignIn(roleRef)!.cookies.find((cookie) => cookie.name === "__session")!.value;

describe("the Clerk plan", () => {
  it("gives the app the key the SDK checks with, a minted publishable key and secret key, and the stand-in's address, with environment alone", () => {
    const plan = planOf();
    expect(plan.runEnv.CLERK_JWT_KEY).toBe(clerkSection(plan).rsa.publicKeyPem.split("\n").filter((line) => line !== "" && !line.startsWith("-----")).join(""));
    expect(plan.runEnv.CLERK_API_URL).toBe("http://standin-clerk:8081");
    expect(plan.runEnv.CLERK_SECRET_KEY).toMatch(/^sk_live_[0-9a-f]{48}$/);
    expect(plan.runEnv.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY).toBe(plan.runEnv.CLERK_PUBLISHABLE_KEY);
    expect(Object.keys(plan.runEnv)).not.toContain("DATABASE_URL");
    expect(Object.keys(plan.runEnv)).not.toContain("NEXT_PUBLIC_CLERK_SIGN_IN_URL");
    expect(plan.fixedHostnames).toEqual([]);
    expect(plan.bridgeOrigins).toEqual([`https://${CLERK_SANDBOX_FRONTEND_HOST}`]);
  });

  it("mints a pk_live_ key that names the sandbox host, in the shape the SDK parses", () => {
    const key = planOf().runEnv.CLERK_PUBLISHABLE_KEY!;
    expect(key.startsWith("pk_live_")).toBe(true);
    expect(Buffer.from(key.split("_")[2]!, "base64").toString("utf8")).toBe(`${CLERK_SANDBOX_FRONTEND_HOST}$`);
    expect(mintPublishableKey("clerk.sandbox.test")).toBe(key);
    expect(realClerkHostOfKey(key)).toBeNull();
  });

  it("keeps the secret key out of the build, and the signing key out of every environment", () => {
    const plan = planOf();
    expect(Object.keys(plan.buildEnv).sort()).toEqual(["CLERK_API_URL", "CLERK_PUBLISHABLE_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"]);
    expect(JSON.stringify(plan.buildEnv)).not.toContain(plan.runEnv.CLERK_SECRET_KEY!);
    expect(JSON.stringify([plan.runEnv, plan.buildEnv])).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(plan.buildEnv)).not.toContain(plan.runEnv.CLERK_JWT_KEY!);
  });

  it("refuses an app that names no Clerk variable, and a run with no accounts or an unsafe role path ('couldn't check')", () => {
    expect(() => planOf({ envNames: ["DATABASE_URL"] })).toThrowError(new StandInPlanRefused("no-address-env"));
    expect(() => planOf({ accounts: [] })).toThrowError(new StandInPlanRefused("no-accounts"));
    expect(() => planOf({ roleClaim: "metadata.role;drop" })).toThrowError(new StandInPlanRefused("unsafe-env-value"));
  });

  it("derives the cookie suffix the SDK reads first, from the publishable key", () => {
    const key = planOf().runEnv.CLERK_PUBLISHABLE_KEY!;
    const expected = createHash("sha1").update(key).digest("base64").replace(/\+/g, "-").replace(/\//g, "_").slice(0, 8);
    expect(cookieSuffixOf(key)).toBe(expected);
    expect(planOf().mintSignIn("admin")!.cookies.map((cookie) => cookie.name).sort()).toEqual(["__client_uat", `__client_uat_${expected}`, "__session", `__session_${expected}`].sort());
  });
});

describe("the minted session", () => {
  it("is a session token the key checks: RS256, the header category, a run-long expiry, sub, sid, azp and the role at the path the code reads", () => {
    const plan = planOf();
    const token = tokenOf(plan, "admin");
    const header = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(header).toMatchObject({ alg: "RS256", typ: "JWT", cat: SESSION_TOKEN_CATEGORY });
    const claims = verifyRs256(token, pemOf(plan.runEnv.CLERK_JWT_KEY!), { nowSeconds: now() });
    expect(claims).toMatchObject({ azp: APP, iss: `https://${CLERK_SANDBOX_FRONTEND_HOST}`, metadata: { role: "admin" }, v: 2 });
    expect(String(claims.sub)).toMatch(/^user_/); expect(String(claims.sid)).toMatch(/^sess_/);
    expect((claims.exp as number) - (claims.iat as number)).toBeGreaterThanOrEqual(3600);
    expect(verifyRs256(tokenOf(plan, "member"), pemOf(plan.runEnv.CLERK_JWT_KEY!), { nowSeconds: now() }).metadata).toEqual({ role: "member" });
  });

  it("puts the role where the code reads it, and leaves azp out when the app's origin is unknown", () => {
    const plan = clerkProvider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, roleClaim: "o.rol", register: () => undefined });
    const claims = claimsOf(tokenOf(plan, "admin"));
    expect(claims.o).toEqual({ rol: "admin" });
    expect(claims.metadata).toBeUndefined();
    expect(claims.azp).toBeUndefined();
  });

  it("sets __client_uat to the token's issue time, so the SDK sees no newer client than the token", () => {
    const plan = planOf();
    const cookies = plan.mintSignIn("admin")!.cookies;
    const uat = cookies.find((cookie) => cookie.name === "__client_uat")!.value;
    expect(Number(uat)).toBeLessThanOrEqual(now());
    const token = cookies.find((cookie) => cookie.name === "__session")!.value;
    expect(claimsOf(token).iat).toBe(Number(uat));
    expect(cookies.every((cookie) => cookie.path === "/" && !cookie.secure)).toBe(true);
  });

  it("returns nothing for a role the run has no account for", () => {
    expect(planOf().mintSignIn("nobody")).toBeNull();
  });

  it("refuses a forged key: a token signed by another key, with a changed body, as alg none, or with HS256 over the public key is not accepted", () => {
    const plan = planOf();
    const pem = pemOf(plan.runEnv.CLERK_JWT_KEY!);
    const token = tokenOf(plan, "member");
    const claims = claimsOf(token);
    const check = (candidate: string): string => { try { verifyRs256(candidate, pem, { nowSeconds: now() }); return "accepted"; } catch (error) { return (error as Error).message; } };
    expect(check(token)).toBe("accepted");
    const other = generateRunRsaKey("other");
    expect(check(signRs256({ ...claims, metadata: { role: "admin" } }, other.privateKeyPem, "ins_rovara_standin"))).toMatch(/signature/);
    const parts = token.split(".");
    expect(check(`${parts[0]}.${Buffer.from(JSON.stringify({ ...claims, metadata: { role: "admin" } })).toString("base64url")}.${parts[2]}`)).toMatch(/signature/);
    expect(check(`${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${parts[1]}.`)).toMatch(/algorithm/);
    expect(check(signHs256(claims, plan.runEnv.CLERK_JWT_KEY!))).toMatch(/algorithm/);
  });
});

describe("per-run keys are session secrets", () => {
  it("tells the register about the signing key and its lines, the secret key and the sign-in passwords before the plan is returned", () => {
    const registered: string[] = [];
    const plan = planOf({}, registered);
    for (const value of [plan.runEnv.CLERK_SECRET_KEY!, ...accounts.map((account) => account.password)]) expect(registered).toContain(value);
    expect(registered.some((value) => value.includes("BEGIN PRIVATE KEY"))).toBe(true);
    expect(registered.filter((value) => /^[A-Za-z0-9+/]{60,}$/.test(value)).length).toBeGreaterThan(5);
    expect(plan.secrets.every((value) => registered.includes(value))).toBe(true);
  });

  it("registers a minted session's token and cookie values the moment they exist", () => {
    const registered: string[] = [];
    const plan = planOf({}, registered);
    const before = registered.length;
    const minted = plan.mintSignIn("admin")!;
    expect(registered.length).toBeGreaterThan(before);
    for (const cookie of minted.cookies) expect(registered).toContain(cookie.value);
  });

  it("makes every key fresh for each run", () => {
    const a = planOf(); const b = planOf();
    expect(a.runEnv.CLERK_SECRET_KEY).not.toBe(b.runEnv.CLERK_SECRET_KEY);
    expect(a.runEnv.CLERK_JWT_KEY).not.toBe(b.runEnv.CLERK_JWT_KEY);
  });
});

describe("the Clerk Backend API stand-in", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

  async function started() {
    const plan = planOf();
    const world = await startPlanStandIn(plan);
    closers.push(() => world.running.close());
    const section = clerkSection(plan);
    const call = (path: string, init: RequestInit & { key?: string | null } = {}) => {
      const { key = plan.runEnv.CLERK_SECRET_KEY!, ...rest } = init;
      return fetch(`${world.target}${path}`, { ...rest, headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), "content-type": "application/json", ...(rest.headers as Record<string, string> | undefined) } });
    };
    return { plan, world, section, call };
  }

  it("answers a user, a user list, a count, a session and the key set for the run's accounts", async () => {
    const { call, section, plan } = await started();
    const list = (await (await call("/v1/users")).json()) as { data: { id: string; public_metadata: { role: string }; email_addresses: { email_address: string }[] }[]; total_count: number };
    expect(list.total_count).toBe(2);
    expect(list.data.map((user) => user.public_metadata.role)).toEqual(["admin", "member"]);
    const admin = section.accounts.find((account) => account.role === "admin")!;
    const user = (await (await call(`/v1/users/${admin.id}`)).json()) as { id: string; email_addresses: { email_address: string }[] };
    expect(user.id).toBe(admin.id);
    expect(user.email_addresses[0]!.email_address).toBe(accounts[0]!.email);
    expect((await (await call(`/v1/users?email_address=${encodeURIComponent(accounts[1]!.email)}`)).json() as { total_count: number }).total_count).toBe(1);
    expect(await (await call("/v1/users/count")).json()).toMatchObject({ total_count: 2 });
    expect(await (await call(`/v1/sessions/${admin.sessionId}`)).json()).toMatchObject({ id: admin.sessionId, user_id: admin.id, status: "active" });
    const jwks = (await (await call("/v1/jwks")).json()) as { keys: { kid: string; kty: string; d?: string }[] };
    expect(jwks.keys[0]).toMatchObject({ kty: "RSA", kid: "ins_rovara_standin" });
    expect(jwks.keys[0]!.d).toBeUndefined();
    expect((await call("/v1/users/user_unknown")).status).toBe(404);
    expect((await call("/v1/sessions/sess_unknown")).status).toBe(404);
    expect(plan.runEnv.CLERK_API_URL).toBeTruthy();
  });

  it("refuses a missing, wrong or forged secret key", async () => {
    const { call, plan, section } = await started();
    const id = section.accounts[0]!.id;
    expect((await call(`/v1/users/${id}`, { key: null })).status).toBe(401);
    expect((await call(`/v1/users/${id}`, { key: "sk_live_wrong" })).status).toBe(401);
    expect((await call(`/v1/users/${id}`, { key: `${plan.runEnv.CLERK_SECRET_KEY}x` })).status).toBe(401);
    expect((await call(`/v1/users/${id}`, { key: plan.runEnv.CLERK_PUBLISHABLE_KEY! })).status).toBe(401);
    const answer = await call(`/v1/users/${id}`, { key: "sk_live_wrong" });
    expect(await answer.json()).toMatchObject({ errors: [{ code: "authorization_invalid" }] });
    expect((await call("/v1/jwks", { key: "sk_test_other" })).status).toBe(401);
  });

  it("serves nothing that changes anything, no Frontend API and no other path: each answers 404 and is counted", async () => {
    const { call, world } = await started();
    for (const [method, path] of [["POST", "/v1/users"], ["DELETE", "/v1/users/user_x"], ["PATCH", "/v1/users/user_x"], ["POST", "/v1/sessions/sess_x/revoke"], ["GET", "/v1/organizations"], ["POST", "/v1/sign_ins"], ["GET", "/v1/environment"], ["GET", "/v1/client"], ["POST", "/v1/client/sessions/x/tokens"], ["GET", "/npm/@clerk/clerk-js@5/dist/clerk.browser.js"], ["GET", "/v1/m2m_tokens"], ["GET", "/other"]]) {
      const answer = await call(path!, { method: method!, ...(method === "GET" ? {} : { body: "{}" }) });
      expect(answer.status, `${method} ${path}`).toBe(404);
    }
    expect(world.ledger.every((line) => line.status === 404)).toBe(true);
    expect(world.ledger).toHaveLength(12);
  });

  it("stops cleanly on a bad request and answers the pre-flight", async () => {
    const { world } = await started();
    const preflight = await fetch(`${world.target}/v1/users`, { method: "OPTIONS", headers: { origin: APP, "access-control-request-method": "GET" } });
    expect(preflight.status).toBe(204);
    expect((await fetch(`${world.target}/v1/users`)).status).toBe(401);
  });

  it("records the method, path and status of each request and nothing a request carried", async () => {
    const { call, world, plan, section } = await started();
    await call(`/v1/users/${section.accounts[0]!.id}?secret_query=hush`);
    await call("/v1/environment");
    const text = JSON.stringify(world.ledger);
    expect(world.ledger.map((line) => `${line.method} ${line.path} ${line.status}`)).toEqual([`GET /v1/users/${section.accounts[0]!.id} 200`, "GET /v1/environment 404"]);
    for (const value of [plan.runEnv.CLERK_SECRET_KEY!, "hush", accounts[0]!.password]) expect(text).not.toContain(value);
  });
});

// ---- client-side gating ----------------------------------------------------------------------------------------------------------------------------------------------------------------

function fakeContext() {
  let handler: ((route: BridgeRoute) => void | Promise<void>) | undefined;
  const context = { route: async (_pattern: string, fn: (route: BridgeRoute) => void | Promise<void>) => { handler = fn; } };
  async function request(url: string): Promise<{ outcome: string; status?: number }> {
    let result: { outcome: string; status?: number } = { outcome: "" };
    await handler!({ request: () => ({ url: () => url, method: () => "GET", headers: () => ({}), postDataBuffer: () => null }), continue: async () => { result = { outcome: "continue" }; },
      abort: async () => { result = { outcome: "abort" }; }, fulfill: async (response) => { result = { outcome: "fulfill", status: response.status }; } });
    return result;
  }
  return { context, request };
}

describe("Clerk client-side gating stays 'couldn't check'", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

  it("answers clerk-js's own calls from the stand-in with 'not served', counts them, and gives the fixed reason", async () => {
    const plan = planOf();
    const world = await startPlanStandIn(plan);
    closers.push(() => world.running.close());
    const bridge = createProviderBridge({ origins: plan.bridgeOrigins.map((origin) => ({ origin, target: () => world.target })) });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    expect(await request(`https://${CLERK_SANDBOX_FRONTEND_HOST}/v1/environment`)).toEqual({ outcome: "fulfill", status: 404 });
    expect(await request(`https://${CLERK_SANDBOX_FRONTEND_HOST}/v1/client`)).toEqual({ outcome: "fulfill", status: 404 });
    const unserved = world.ledger.filter((line) => line.status === 404).length;
    expect(unserved).toBe(2);
    expect(clerkClientSideCouldntCheck({ unservedPaths: unserved })).toBe("client-side-gating-not-served");
    expect(clerkClientSideCouldntCheck({ unservedPaths: 0 })).toBeNull();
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
    if (args[0] === "run") { writeFileSync(join(runDir, "standin", "out", "clerk.ready"), "ready\n"); return { code: 0, stdout: "id\n", stderr: "" }; }
    if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return { code: 0, stdout: "running\n", stderr: "" };
    if (args[0] === "inspect") return { code: 0, stdout: "running 172.30.0.9\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  } } };
}

describe("Clerk: the hard rules", () => {
  function setup() {
    const runDir = mkdtempSync(join(tmpdir(), "clerk-run-"));
    const customer = mkdtempSync(join(tmpdir(), "clerk-customer-"));
    writeFileSync(join(customer, "package.json"), "{\"name\":\"customer\"}");
    mkdirSync(join(customer, "src")); writeFileSync(join(customer, "src", "app.js"), "console.log('app')");
    const fake = fakeDocker(runDir);
    const registered: string[] = [];
    const input = { provider: clerkProvider, planInput: { runId: "run-1", accounts, envNames: ENV_NAMES, appOrigin: APP }, docker: fake.docker, runDir, executorImage: "rovara-executor:test", network: "rvi-run-1",
      labelArgs: ["--label", "rovara.run=run-1"], register: (value: string) => registered.push(value), readyTimeoutMs: 200, sleep: async () => undefined };
    return { input, fake, runDir, customer, registered };
  }

  it("no call leaves the sandbox: the plan names no real instance, the slot refuses a recipe that does, and a call to a real Clerk host is blocked and read as 'couldn't check'", async () => {
    const plan = planOf();
    expect(findRealProviderAddresses(plan.runEnv)).toEqual([]);
    expect(findRealProviderAddresses(plan.buildEnv)).toEqual([]);
    const { input } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("not prepared");
    const standIn = prepared.standIn;
    const realKey = `pk_live_${Buffer.from("clerk.acme-shop.example$").toString("base64")}`;
    expect(realClerkHostOfKey(realKey)).toBe("clerk.acme-shop.example");
    expect(standIn.checkEnvironment({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: realKey })).toBe("real-provider-address");
    expect(standIn.checkEnvironment({ CLERK_API_URL: "https://api.clerk.com" })).toBe("real-provider-address");
    expect(standIn.checkEnvironment({ CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("fun-cat-12.clerk.accounts.dev$").toString("base64")}` })).toBe("real-provider-address");
    expect(standIn.checkEnvironment({ CLERK_PUBLISHABLE_KEY: plan.runEnv.CLERK_PUBLISHABLE_KEY!, CLERK_API_URL: plan.runEnv.CLERK_API_URL! })).toBeNull();
    standIn.recordAppEgress("api.clerk.com");
    standIn.recordAppEgress("example.com");
    const { context, request } = fakeContext();
    await standIn.browserBridge.install(context, APP);
    expect((await request("https://fun-cat-12.clerk.accounts.dev/v1/client")).outcome).toBe("abort");
    expect((await request("https://example.com/")).outcome).toBe("abort");
    expect((await request(`${APP}/orders`)).outcome).toBe("continue");
    expect(standIn.observations().providerContact).toEqual(["api.clerk.com", "fun-cat-12.clerk.accounts.dev"]);
    const holds: SideObservation = { admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } };
    const none: SideObservation = { admin: { signedIn: true, assertionHolds: false }, member: { signedIn: true, assertionHolds: false } };
    expect(signedInVerdict({ provider: "clerk", base: none, candidate: holds, observations: standIn.observations() })).toEqual({ verdict: "couldnt_check", why: "provider-address-blocked" });
  });

  it("registers every key, and no run secret is in any docker argument or in the container's environment", async () => {
    const { input, fake, registered } = setup();
    const prepared = await prepareStandIn(input);
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    const argv = JSON.stringify([...fake.calls, prepared.standIn.appDockerArgs(), prepared.standIn.buildDockerArgs]);
    expect(registered.length).toBeGreaterThan(8);
    for (const value of registered) expect(argv).not.toContain(value);
    expect(prepared.standIn.envNames).toEqual(expect.arrayContaining(["CLERK_JWT_KEY", "CLERK_SECRET_KEY", "CLERK_PUBLISHABLE_KEY"]));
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
    const sources = ["clerk/clerk-provider.ts", "clerk/clerk-backend-standin.ts", "rs256.ts"].map((file) => readFileSync(new URL(`../../packages/verifier/src/hosted-auth/${file}`, import.meta.url), "utf8")).join("\n");
    expect(sources).not.toMatch(/node:fs|writeFile|appendFile|mkdir\(|createWriteStream/);
    await prepared.standIn.stop(new AbortController().signal);
    expect(existsSync(join(runDir, "standin"))).toBe(false);
  });
});

describe("Clerk: admin and member, base against candidate, with a minted session", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

  async function sideOf(variant: SessionAppVariant, cookieFrom: "own" | "forged"): Promise<SideObservation> {
    const plan = planOf();
    const app = await startSessionApp({ variant, readRole: (cookies) => readClerkRole(plan.runEnv.CLERK_JWT_KEY!, "metadata.role", cookies) });
    closers.push(() => app.close());
    const observed = {} as Record<"admin" | "member", { signedIn: boolean; assertionHolds: boolean }>;
    for (const account of accounts) {
      const browser = testBrowser(app.origin);
      const source = cookieFrom === "own" ? plan : planOf();
      for (const cookie of source.mintSignIn(account.roleRef)!.cookies) browser.jar.set(cookie.name, cookie.value);
      const page = await browser.ordersPage();
      observed[account.roleRef as "admin" | "member"] = { signedIn: page.signedIn, assertionHolds: page.exportVisible };
    }
    return observed;
  }

  it("proves a change that shows Export CSV to the admin only", async () => {
    const base = await sideOf("base", "own"); const candidate = await sideOf("candidate", "own");
    expect(candidate).toEqual({ admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } });
    expect(signedInVerdict({ provider: "clerk", base, candidate, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "clerk" } });
  });

  it("does not prove a change that shows it to everyone", async () => {
    const base = await sideOf("base", "own"); const leak = await sideOf("leak", "own");
    expect(signedInVerdict({ provider: "clerk", base, candidate: leak, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "not_proven", why: "member-also-passes" });
  });

  it("reads 'couldn't check' (never a pass) when the session was made with a key that is not the run's", async () => {
    const base = await sideOf("base", "forged"); const candidate = await sideOf("candidate", "forged");
    expect(candidate.admin.signedIn).toBe(false);
    expect(signedInVerdict({ provider: "clerk", base, candidate, observations: { providerContact: [], unservedPaths: 0 } })).toEqual({ verdict: "couldnt_check", why: "sign-in-failed" });
  });
});
