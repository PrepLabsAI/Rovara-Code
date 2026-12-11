import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProviderBridge } from "../../packages/verifier/src/hosted-auth/provider-bridge.js";
import { findRealProviderAddresses } from "../../packages/verifier/src/hosted-auth/provider-origins.js";
import { createFirebaseProvider, emulatorToken } from "../../packages/verifier/src/hosted-auth/firebase/firebase-provider.js";
import { signedInVerdict, type BridgeRoute, type MintedSignIn, type SideObservation, type StandInObservations, type StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { decodeUnsignedToken, startFirebaseCustomerApp, startFirebasePlanStandIn, type FirebaseCustomerApp } from "../support/hosted-auth-firebase-world.js";
import { sandboxFetch, testBrowser, type CustomerVariant, type EgressWitness } from "../support/hosted-auth-world.js";

/**
 * Admin and member sign-in against Rovara's Firebase stand-in, base versus candidate, with the customer's own sign-in code (the Auth REST calls the web SDK and the Admin SDK make) and environment only; then the three hard
 * rules of lane R3-11: no call leaves the sandbox (a real googleapis call is blocked and the check reads "couldn't check"), every per-run key is registered as a session secret, and nothing is written to the customer's files.
 * The emulator is a stand-in for the official one here; `hosted-auth-firebase-real-emulator.test.ts` runs the same checks against the real `firebase-tools` emulator and the real `firebase-admin` when they are installed.
 */
const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ENV_NAMES = ["FIREBASE_PROJECT_ID", "FIREBASE_API_KEY", "NEXT_PUBLIC_FIREBASE_API_KEY", "NEXT_PUBLIC_FIREBASE_PROJECT_ID", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY"];
// One real RSA key for the file: a fresh one per plan would only slow the tests.
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const provider = createFirebaseProvider({ generateKeyPair: () => ({ privateKeyPem: KEY }) });
const COOKIE = "__session";

type Mode = "form" | "mint" | "otherrun" | "ghost" | "realcall";
type Shared = { registered: string[]; contact: Set<string>; blocked: string[]; emulatorCalls: string[] };
type Run = { sides: { base: SideObservation; candidate: SideObservation }; observations: StandInObservations; blocked: string[]; calls: string[]; registered: string[]; output: string };

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });

const planFor = (registered: string[]): StandInPlan => provider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, cookieName: COOKIE, register: (value) => registered.push(value) });

/** One side (base or candidate) of one run: a fresh stand-in, the app under test with only the sandbox env, both roles signed in. */
async function side(variant: CustomerVariant, mode: Mode, shared: Shared): Promise<SideObservation> {
  const plan = planFor(shared.registered);
  const world = await startFirebasePlanStandIn(plan);
  closers.push(() => world.running.close(), () => world.emulator.close());
  const witness: EgressWitness = { blocked: [] };
  const fetchImpl = sandboxFetch({ [new URL(plan.publicOrigin).host]: world.target }, witness);
  const session = mode === "mint" || mode === "otherrun" || mode === "ghost";
  const app: FirebaseCustomerApp = await startFirebaseCustomerApp({ variant, env: plan.runEnv, fetchImpl, ...(session ? { sessionCookie: COOKIE } : {}), ...(mode === "realcall" ? { realCallName: "identitytoolkit.googleapis.com" } : {}) });
  closers.push(() => app.close());
  const observed = {} as Record<"admin" | "member", { signedIn: boolean; assertionHolds: boolean }>;
  for (const account of accounts) {
    const browser = testBrowser(app.origin);
    if (mode === "form" || mode === "realcall") await browser.signIn(account.email, account.password);
    else {
      let minted: MintedSignIn | null;
      if (mode === "mint") minted = plan.mintSignIn(account.roleRef);
      else if (mode === "otherrun") minted = provider.plan({ runId: "other", accounts, envNames: ENV_NAMES, cookieName: COOKIE, register: () => undefined }).mintSignIn(account.roleRef);
      else {
        // The right project and claims for a user the emulator has never heard of.
        const config = plan.serverConfig as { firebase: { projectId: string } };
        const value = emulatorToken({ issuer: `https://session.firebase.google.com/${config.firebase.projectId}`, projectId: config.firebase.projectId, account: { localId: "0".repeat(28), email: account.email, password: "x", claims: { role: account.roleRef } }, issuedAt: Math.floor(Date.now() / 1000), ttlSeconds: 3600 });
        minted = { cookies: [{ name: COOKIE, value, path: "/", httpOnly: true, secure: false, sameSite: "Lax" }], localStorage: [] };
      }
      for (const cookie of minted!.cookies) browser.jar.set(cookie.name, cookie.value);
    }
    const page = await browser.ordersPage();
    observed[account.roleRef as "admin" | "member"] = { signedIn: page.signedIn, assertionHolds: page.exportVisible };
  }
  for (const host of witness.blocked) { shared.blocked.push(host); shared.contact.add(host); }
  shared.emulatorCalls.push(...new Set(world.ledger.map((line) => `${line.method} ${line.path}`)));
  return observed;
}

async function run(candidateVariant: CustomerVariant, mode: Mode, baseVariant: CustomerVariant = "base"): Promise<Run> {
  const shared: Shared = { registered: [], contact: new Set(), blocked: [], emulatorCalls: [] };
  const base = await side(baseVariant, mode, shared);
  const candidate = await side(candidateVariant, mode, shared);
  const observations: StandInObservations = { providerContact: [...shared.contact], unservedPaths: 0 };
  const verdict = signedInVerdict({ provider: "firebase", base, candidate, observations });
  return { sides: { base, candidate }, observations, blocked: shared.blocked, calls: shared.emulatorCalls, registered: shared.registered, output: JSON.stringify({ mode, base, candidate, verdict, observations, calls: shared.emulatorCalls }) };
}
const verdictOf = (result: Run) => signedInVerdict({ provider: "firebase", base: result.sides.base, candidate: result.sides.candidate, observations: result.observations });

describe("signed in as a test admin and a test member through Rovara's Firebase stand-in", () => {
  it("proves the change by the app's own sign-in form: the export button is absent on base and shown to the admin only on the candidate", async () => {
    const result = await run("candidate", "form");
    expect(result.sides.base).toEqual({ admin: { signedIn: true, assertionHolds: false }, member: { signedIn: true, assertionHolds: false } });
    expect(result.sides.candidate).toEqual({ admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } });
    expect(verdictOf(result)).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "firebase" } });
    expect(result.blocked).toEqual([]);
    expect(result.calls).toContain("POST /identitytoolkit.googleapis.com/v1/accounts:signInWithPassword");
    expect(result.calls.some((call) => /^POST \/identitytoolkit\.googleapis\.com\/v1\/projects\/demo-rovara-[0-9a-f]{6}\/accounts:lookup$/.test(call))).toBe(true);
  });

  it("proves it the same way with a session cookie Rovara mints (path c): no form, no sign-in call", async () => {
    const result = await run("candidate", "mint");
    expect(verdictOf(result)).toEqual({ verdict: "proven", signIn: { by: "standin", provider: "firebase" } });
    expect(result.calls.some((call) => call.includes("signInWithPassword"))).toBe(false);
    expect(result.calls.some((call) => call.endsWith("accounts:lookup"))).toBe(true);
  });

  it("control A: a candidate that shows the button to everyone is not proven (the member sees it)", async () => {
    const result = await run("leak", "form");
    expect(result.sides.candidate.member.assertionHolds).toBe(true);
    expect(verdictOf(result)).toEqual({ verdict: "not_proven", why: "member-also-passes" });
  });

  it("control B: a change that is already true on base is checked, not proven", async () => {
    expect(verdictOf(await run("leak", "form", "leak"))).toEqual({ verdict: "not_proven", why: "already-true-on-base" });
  });

  it("a candidate that does not show the button to the admin is not proven", async () => {
    expect(verdictOf(await run("base", "form"))).toEqual({ verdict: "not_proven", why: "not-true-on-candidate" });
  });

  // otherrun: a session minted by another run (another project); ghost: a token for this project and an account the emulator does not hold.
  it.each([["otherrun"], ["ghost"]] as const)("refuses %s: nobody signs in and the check reads 'couldn't check', not a pass", async (mode) => {
    const result = await run("candidate", mode);
    for (const role of ["admin", "member"] as const) { expect(result.sides.base[role].signedIn).toBe(false); expect(result.sides.candidate[role].signedIn).toBe(false); }
    expect(verdictOf(result)).toEqual({ verdict: "couldnt_check", why: "sign-in-failed" });
  });

  it("a wrong password signs nobody in", async () => {
    const plan = planFor([]);
    const world = await startFirebasePlanStandIn(plan);
    closers.push(() => world.running.close(), () => world.emulator.close());
    const app = await startFirebaseCustomerApp({ variant: "candidate", env: plan.runEnv, fetchImpl: sandboxFetch({ [new URL(plan.publicOrigin).host]: world.target }, { blocked: [] }) });
    closers.push(() => app.close());
    const browser = testBrowser(app.origin);
    await browser.signIn(accounts[0]!.email, "not-the-password");
    expect((await browser.ordersPage()).signedIn).toBe(false);
  });
});

// ---- the browser side -------------------------------------------------------------------------------------------------------------------------------------------------------------------

function fakeContext() {
  let handler: ((route: BridgeRoute) => void | Promise<void>) | null = null;
  const context = { async route(_pattern: string, next: (route: BridgeRoute) => void | Promise<void>) { handler = next; } };
  async function request(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ event: string; status?: number; headers?: Record<string, string>; body?: string; detail?: string }> {
    let outcome: { event: string; status?: number; headers?: Record<string, string>; body?: string; detail?: string } = { event: "none" };
    const route: BridgeRoute = {
      request: () => ({ url: () => url, method: () => init.method ?? "GET", headers: () => init.headers ?? {}, postDataBuffer: () => (init.body === undefined ? null : Buffer.from(init.body)) }),
      continue: async () => { outcome = { event: "continue" }; },
      abort: async (reason) => { outcome = { event: "abort", ...(reason === undefined ? {} : { detail: reason }) }; },
      fulfill: async (response) => { outcome = { event: "fulfill", status: response.status, headers: response.headers, body: response.body.toString("utf8") }; },
    };
    await handler!(route);
    return outcome;
  }
  return { context, request };
}

describe("the browser bridge for the Google auth origins", () => {
  const APP = "http://app:4317";
  async function bridged() {
    const plan = planFor([]);
    const world = await startFirebasePlanStandIn(plan);
    closers.push(() => world.running.close(), () => world.emulator.close());
    const destinations: string[] = [];
    const headersSent: Record<string, string>[] = [];
    const bridge = createProviderBridge({ origins: plan.bridgeOrigins.map((origin) => ({ origin, target: () => world.target })), fetchImpl: async (url, init) => { destinations.push(url); headersSent.push(init.headers); return fetch(url, init); } });
    const { context, request } = fakeContext();
    await bridge.install(context, APP);
    return { plan, world, bridge, request, destinations, headersSent };
  }
  const signInBody = (account: (typeof accounts)[number]) => JSON.stringify({ email: account.email, password: account.password, returnSecureToken: true });

  it("signs the admin and the member in through the web SDK's own request, answered from the stand-in, with the claims the app reads", async () => {
    const { plan, request } = await bridged();
    const key = plan.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY;
    for (const account of accounts) {
      const answer = await request(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`, { method: "POST", headers: { "content-type": "application/json", "x-client-version": "Chrome/JsCore/13.5.0" }, body: signInBody(account) });
      expect(answer).toMatchObject({ event: "fulfill", status: 200, headers: { "access-control-allow-origin": APP } });
      const claims = decodeUnsignedToken((JSON.parse(answer.body!) as { idToken: string }).idToken);
      expect(claims).toMatchObject({ role: account.roleRef, aud: plan.runEnv.GCLOUD_PROJECT, email: account.email });
      expect(claims.admin === true).toBe(account.roleRef === "admin");
    }
  });

  it("answers the token refresh, the pre-flight, and an app that calls connectAuthEmulator (its own emulator address and its env's)", async () => {
    const { request } = await bridged();
    const first = await request("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=k", { method: "POST", headers: { "content-type": "application/json" }, body: signInBody(accounts[0]!) });
    const { refreshToken } = JSON.parse(first.body!) as { refreshToken: string };
    const refreshed = await request("https://securetoken.googleapis.com/v1/token?key=k", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `grant_type=refresh_token&refresh_token=${refreshToken}` });
    expect(refreshed).toMatchObject({ event: "fulfill", status: 200 });
    expect(await request("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword", { method: "OPTIONS" })).toMatchObject({ event: "fulfill", status: 204 });
    for (const origin of ["http://localhost:9099", "http://127.0.0.1:9099", "http://standin-firebase:9099"]) {
      const viaEmulatorAddress = await request(`${origin}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: signInBody(accounts[1]!) });
      expect(viaEmulatorAddress).toMatchObject({ event: "fulfill", status: 200 });
    }
  });

  it("never connects to anything but the stand-in: every forwarded request goes to its address, whatever the path", async () => {
    const { world, request, destinations } = await bridged();
    await request("https://identitytoolkit.googleapis.com//evil.example/v1/x", { method: "POST", body: "{}" });
    await request("https://securetoken.googleapis.com/v1/token?redirect=https://evil.example", { method: "POST", body: "{}" });
    await request("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword", { method: "POST", body: signInBody(accounts[0]!) });
    expect(destinations.length).toBeGreaterThanOrEqual(2);
    for (const destination of destinations) expect(new URL(destination).origin).toBe(new URL(world.target).origin);
  });

  it("does not pass the page's cookies or any other page header on to the stand-in", async () => {
    const { request, headersSent } = await bridged();
    const answer = await request("https://identitytoolkit.googleapis.com/v1/accounts:lookup", { method: "POST", headers: { cookie: "session=abc", authorization: "Bearer owner", "content-type": "application/json", "x-secret-page-header": "leak" }, body: "{}" });
    expect(answer.event).toBe("fulfill");
    expect(headersSent).toEqual([{ authorization: "Bearer owner", "content-type": "application/json" }]);
  });

  it("blocks a real Firestore, Storage or Installations call, records the host, and so the run reads 'couldn't check'", async () => {
    const { request, bridge } = await bridged();
    for (const url of ["https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel", "https://firebaseinstallations.googleapis.com/v1/projects/x/installations", "https://acme-default-rtdb.firebaseio.com/.json", "https://acme.firebaseapp.com/__/auth/handler"]) {
      expect(await request(url, { method: "POST", body: "{}" })).toEqual({ event: "abort", detail: "blockedbyclient" });
    }
    expect(bridge.blockedProviderHosts()).toEqual(["acme-default-rtdb.firebaseio.com", "acme.firebaseapp.com", "firebaseinstallations.googleapis.com", "firestore.googleapis.com"]);
    const ok: SideObservation = { admin: { signedIn: true, assertionHolds: true }, member: { signedIn: true, assertionHolds: false } };
    expect(signedInVerdict({ provider: "firebase", base: ok, candidate: ok, observations: { providerContact: bridge.blockedProviderHosts(), unservedPaths: 0 } })).toEqual({ verdict: "couldnt_check", why: "provider-address-blocked" });
  });

  it("aborts every other origin, including the cloud metadata address and Google's other hosts", async () => {
    const { request, bridge } = await bridged();
    for (const url of ["https://evil.example/x", "http://169.254.169.254/latest/meta-data", "https://oauth2.googleapis.com/token", "https://apis.google.com/js/api.js", "http://localhost:9199/emulator/v1/projects/p/accounts", "http://app:4318/other"]) {
      expect(await request(url)).toEqual({ event: "abort", detail: "blockedbyclient" });
    }
    expect(bridge.blockedProviderHosts()).toEqual([]);
    expect(await request(`${APP}/orders`)).toEqual({ event: "continue" });
  });
});

// ---- the hard rules ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("rule 1: no call leaves the sandbox", () => {
  it("a server call to a real googleapis name is blocked by the sandbox, counted, and the check reads 'couldn't check', never a pass", async () => {
    const result = await run("candidate", "realcall");
    // Sign-in worked through the stand-in on every side, and the app also tried the real Google name on every page view; every attempt was refused.
    expect(result.blocked.length).toBeGreaterThanOrEqual(4);
    expect(new Set(result.blocked)).toEqual(new Set(["identitytoolkit.googleapis.com"]));
    expect(result.sides.candidate.admin).toEqual({ signedIn: true, assertionHolds: true });
    expect(verdictOf(result)).toEqual({ verdict: "couldnt_check", why: "provider-address-blocked" });
  });

  it("the slot refuses a final environment that names any real Google or Firebase service address, whole or inside a longer value", () => {
    for (const [name, value] of [["NEXT_PUBLIC_FIREBASE_DATABASE_URL", "https://acme-default-rtdb.firebaseio.com"], ["IDENTITY_URL", "https://identitytoolkit.googleapis.com/v1"], ["FIRESTORE_URL", "https://firestore.googleapis.com"], ["LIST", "http://x.test,https://securetoken.googleapis.com/v1/token"], ["AUTH", "https://acme.firebaseapp.com/__/auth"]] as const) {
      expect(findRealProviderAddresses({ [name]: value }).map((item) => ({ name: item.name, provider: item.provider }))).toEqual([{ name, provider: "firebase" }]);
    }
    expect(findRealProviderAddresses(planFor([]).runEnv)).toEqual([]);
    expect(findRealProviderAddresses(planFor([]).buildEnv)).toEqual([]);
  });

  it("starts the stand-in on the run's internal network alone, with nothing published and every capability dropped", async () => {
    const setup = slotSetup();
    const prepared = await prepareStandIn(setup.input);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    await prepared.standIn.start(new AbortController().signal);
    const dockerRun = setup.calls.find((args) => args[0] === "run")!;
    expect(dockerRun.filter((arg) => arg === "--network")).toHaveLength(1);
    expect(dockerRun).toEqual(expect.arrayContaining(["--network", "rvi-run-1", "--network-alias", "standin-firebase", "--cap-drop=ALL", "--read-only", "--user", "node", "--memory", "384m", "--pids-limit", "128", "--cpus", "1"]));
    for (const forbidden of ["-p", "--publish", "-P", "--privileged", "--network=host", "--cap-add", "--volumes-from", "--dns", "--add-host"]) expect(dockerRun).not.toContain(forbidden);
    // The app is told the stand-in's address by name, and nothing about any real Google service.
    const appArgs = prepared.standIn.appDockerArgs();
    expect(appArgs).toEqual(["--env-file", join(setup.runDir, "standin", "app.env"), "--add-host", "standin-firebase:172.30.0.9"]);
    expect(prepared.standIn.checkEnvironment({ NEXT_PUBLIC_FIREBASE_DATABASE_URL: "https://acme-default-rtdb.firebaseio.com" })).toBe("real-provider-address");
    expect(prepared.standIn.checkEnvironment({ FIREBASE_AUTH_EMULATOR_HOST: "standin-firebase:9099" })).toBeNull();
  });

  it("turns the app's attempt on a real Google name, as the sandbox's sinkhole saw it, into an observation that ends the check", async () => {
    const setup = slotSetup();
    const prepared = await prepareStandIn(setup.input);
    if (!prepared.ok) throw new Error("not prepared");
    for (const host of ["firestore.googleapis.com", "identitytoolkit.googleapis.com", "example.com", "standin-firebase"]) prepared.standIn.recordAppEgress(host);
    expect(prepared.standIn.observations().providerContact).toEqual(["firestore.googleapis.com", "identitytoolkit.googleapis.com"]);
  });
});

describe("rule 2: every per-run key is registered as a session secret", () => {
  it("tells the register about each key before any file or container exists, and none of them is in an output or a docker argument", async () => {
    const order: string[] = [];
    const setup = slotSetup((value) => { order.push(existsAlready(join(setup.runDir, "standin")) ? "after-files" : "before-files"); void value; });
    const result = await prepareStandIn(setup.input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(order.length).toBeGreaterThan(8);
    expect(new Set(order)).toEqual(new Set(["before-files"]));
    await result.standIn.start(new AbortController().signal);
    const argv = JSON.stringify([...setup.calls, result.standIn.appDockerArgs(), result.standIn.buildDockerArgs]);
    for (const value of setup.registered) expect(argv).not.toContain(value);
    for (const account of accounts) expect(setup.registered).toContain(account.password);
  });

  it("keeps every value made for the run out of the check's output, including the minted session", async () => {
    const result = await run("candidate", "mint");
    expect(result.registered.length).toBeGreaterThan(20);
    for (const value of result.registered) expect(result.output).not.toContain(value);
    // The leak scan itself works: a value that did reach an output would be found.
    expect(`${result.output}${result.registered[0]}`.includes(result.registered[0]!)).toBe(true);
    for (const account of accounts) { expect(result.registered).toContain(account.password); expect(result.output).not.toContain(account.password); }
  });

  it("registers the service-account key in every form the app's env can hold it", () => {
    const registered: string[] = [];
    const plan = provider.plan({ runId: "run-1", accounts, envNames: ["FIREBASE_SERVICE_ACCOUNT_KEY", "FIREBASE_PRIVATE_KEY"], register: (value) => registered.push(value) });
    expect(registered).toEqual(expect.arrayContaining([plan.runEnv.FIREBASE_SERVICE_ACCOUNT_KEY!, plan.runEnv.FIREBASE_PRIVATE_KEY!]));
    expect(plan.runEnv.FIREBASE_PRIVATE_KEY).toMatch(/^-----BEGIN PRIVATE KEY-----\\n/);
  });
});

describe("rule 3: nothing is written to the customer's repo files", () => {
  it("leaves the customer's tree byte for byte as it was, and writes only under the run's own directory", async () => {
    const setup = slotSetup();
    const before = hashTree(setup.customer);
    const result = await prepareStandIn(setup.input);
    if (!result.ok) throw new Error("not prepared");
    await result.standIn.start(new AbortController().signal);
    expect(hashTree(setup.customer)).toBe(before);
    expect(listTree(setup.customer)).toEqual(["package.json", "src/index.js"]);
    const written = listTree(setup.runDir);
    expect(written.length).toBeGreaterThan(0);
    expect(written.every((path) => path.startsWith("standin/"))).toBe(true);
    // Environment only: the app is given an env file in the run's directory, and a build env file; no `.env`, no config file, no service-account file lands anywhere else.
    expect(written.filter((path) => /(^|\/)(\.env|firebase\.json|\.firebaserc|firestore\.rules|serviceAccount.*\.json)$/.test(path))).toEqual([]);
    expect(readFileSync(join(setup.runDir, "standin", "app.env"), "utf8")).toContain("FIREBASE_AUTH_EMULATOR_HOST=standin-firebase:9099\n");
    await result.standIn.stop(new AbortController().signal);
    expect(hashTree(setup.customer)).toBe(before);
  });

  it("sets no credential file for the app: the credential variable that names a path is left unset, and the plan puts no secret in a build", () => {
    const plan = provider.plan({ runId: "run-1", accounts, envNames: ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_SERVICE_ACCOUNT_KEY", "NEXT_PUBLIC_FIREBASE_API_KEY"], register: () => undefined });
    expect(plan.runEnv).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
    expect(Object.keys(plan.buildEnv)).toEqual(["NEXT_PUBLIC_FIREBASE_API_KEY"]);
  });
});

// ---- helpers ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------

function existsAlready(path: string): boolean { try { statSync(path); return true; } catch { return false; } }
function listTree(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string) => { for (const name of readdirSync(dir).sort()) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`); else found.push(`${prefix}${name}`); } };
  walk(root, "");
  return found;
}
function hashTree(root: string): string {
  const hash = createHash("sha256");
  for (const path of listTree(root)) hash.update(path).update(readFileSync(join(root, path)));
  return hash.digest("hex");
}

/** The slot with a docker that only answers: it writes the container's `.ready` file when asked to run, as the container would. */
function slotSetup(register?: (value: string) => void) {
  const runDir = mkdtempSync(join(tmpdir(), "fb-slot-run-"));
  const customer = mkdtempSync(join(tmpdir(), "fb-slot-customer-"));
  writeFileSync(join(customer, "package.json"), "{\"name\":\"customer\"}");
  mkdirSync(join(customer, "src")); writeFileSync(join(customer, "src", "index.js"), "console.log('app')");
  const calls: string[][] = [];
  const registered: string[] = [];
  const docker = {
    async run(args: string[]) {
      calls.push(args);
      if (args[0] === "run") { writeFileSync(join(runDir, "standin", "out", "firebase.ready"), "ready\n"); return { code: 0, stdout: "id\n", stderr: "" }; }
      if (args[0] === "inspect" && args[2] === "{{.State.Status}}") return { code: 0, stdout: "running\n", stderr: "" };
      if (args[0] === "inspect") return { code: 0, stdout: "running 172.30.0.9\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const input = { provider, planInput: { runId: "run-1", accounts, envNames: ENV_NAMES }, docker, runDir, executorImage: "rovara-executor:test", network: "rvi-run-1", labelArgs: ["--label", "rovara.run=run-1"],
    register: (value: string) => { registered.push(value); register?.(value); }, sleep: async () => undefined };
  return { input, calls, runDir, customer, registered };
}
