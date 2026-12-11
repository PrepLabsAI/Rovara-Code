import { generateKeyPairSync, createPrivateKey } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emulatorConfigText, emulatorEnvironment, startAuthEmulator } from "../../packages/verifier/src/hosted-auth/firebase/firebase-emulator-process.js";
import { emulatorPathOf, seedFirebaseAccounts } from "../../packages/verifier/src/hosted-auth/firebase/firebase-standin.js";
import { FIREBASE_STANDIN_ALIAS, FIREBASE_STANDIN_PORT, createFirebaseProvider, emulatorToken } from "../../packages/verifier/src/hosted-auth/firebase/firebase-provider.js";
import { findRealProviderAddresses } from "../../packages/verifier/src/hosted-auth/provider-origins.js";
import { StandInPlanRefused, type StandInPlan, type StandInPlanInput } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { registeredStandInProviders, standInProviderFor } from "../../packages/verifier/src/hosted-auth/standin-registry.js";
import { parseStandInServerConfig } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { runtimeOf } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { decodeUnsignedToken, startFirebasePlanStandIn } from "../support/hosted-auth-firebase-world.js";

const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const ENV_NAMES = [
  "FIREBASE_PROJECT_ID", "NEXT_PUBLIC_FIREBASE_PROJECT_ID", "NEXT_PUBLIC_FIREBASE_API_KEY", "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN", "NEXT_PUBLIC_FIREBASE_APP_ID", "NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID",
  "NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET", "NEXT_PUBLIC_USE_FIREBASE_EMULATOR", "FIREBASE_SERVICE_ACCOUNT_KEY", "FIREBASE_SERVICE_ACCOUNT_BASE64", "FIREBASE_PRIVATE_KEY", "FIREBASE_CLIENT_EMAIL", "FIREBASE_PRIVATE_KEY_ID", "DATABASE_URL", "STRIPE_SECRET_KEY",
];
// One real RSA key for the whole file: making one per plan would only slow the tests.
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const provider = createFirebaseProvider({ generateKeyPair: () => ({ privateKeyPem: KEY }) });
const planOf = (overrides: Partial<StandInPlanInput> = {}, registered: string[] = []): StandInPlan =>
  provider.plan({ runId: "run-1", accounts, envNames: ENV_NAMES, register: (value) => registered.push(value), ...overrides });

describe("the Firebase plan: environment only", () => {
  it("points the server SDK at the emulator by name, with a demo project, and sets only the names the app reads", () => {
    const plan = planOf();
    expect(plan.runEnv.FIREBASE_AUTH_EMULATOR_HOST).toBe(`${FIREBASE_STANDIN_ALIAS}:${FIREBASE_STANDIN_PORT}`);
    expect(plan.runEnv.GCLOUD_PROJECT).toMatch(/^demo-rovara-[0-9a-f]{6}$/);
    for (const name of ["FIREBASE_PROJECT_ID", "NEXT_PUBLIC_FIREBASE_PROJECT_ID"]) expect(plan.runEnv[name]).toBe(plan.runEnv.GCLOUD_PROJECT);
    expect(plan.runEnv.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN).toBe(FIREBASE_STANDIN_ALIAS);
    expect(plan.runEnv.NEXT_PUBLIC_USE_FIREBASE_EMULATOR).toBe("true");
    expect(plan.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY).toMatch(/^demo-[0-9a-f]{32}$/);
    // Names the provider does not know are left alone.
    expect(plan.runEnv).not.toHaveProperty("DATABASE_URL");
    expect(plan.runEnv).not.toHaveProperty("STRIPE_SECRET_KEY");
    expect(plan.publicOrigin).toBe(`http://${FIREBASE_STANDIN_ALIAS}:${FIREBASE_STANDIN_PORT}`);
  });

  it("puts only the public values in the sandbox build: nothing server-only, no service account, no emulator switch", () => {
    const plan = planOf();
    expect(Object.keys(plan.buildEnv).sort()).toEqual(["NEXT_PUBLIC_FIREBASE_API_KEY", "NEXT_PUBLIC_FIREBASE_APP_ID", "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN", "NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID", "NEXT_PUBLIC_FIREBASE_PROJECT_ID", "NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET", "NEXT_PUBLIC_USE_FIREBASE_EMULATOR"]);
    const built = JSON.stringify(plan.buildEnv);
    for (const secret of [KEY.trim(), accounts[0]!.password, accounts[1]!.password, plan.runEnv.FIREBASE_SERVICE_ACCOUNT_KEY!, plan.runEnv.FIREBASE_PRIVATE_KEY!]) expect(built).not.toContain(secret);
  });

  it("gives a per-run service account where the app builds a credential: a real key, in every form the env can carry it", () => {
    const plan = planOf();
    const json = JSON.parse(plan.runEnv.FIREBASE_SERVICE_ACCOUNT_KEY!) as Record<string, string>;
    expect(json).toMatchObject({ type: "service_account", project_id: plan.runEnv.GCLOUD_PROJECT, client_email: `firebase-adminsdk-rovara@${plan.runEnv.GCLOUD_PROJECT}.iam.gserviceaccount.com` });
    expect(createPrivateKey(json.private_key!).asymmetricKeyType).toBe("rsa");
    // The `\n` form most hosts' dashboards hold.
    expect(plan.runEnv.FIREBASE_PRIVATE_KEY).not.toContain("\n");
    expect(plan.runEnv.FIREBASE_PRIVATE_KEY!.replaceAll("\\n", "\n")).toBe(json.private_key!.trim());
    expect(JSON.parse(Buffer.from(plan.runEnv.FIREBASE_SERVICE_ACCOUNT_BASE64!, "base64").toString("utf8"))).toEqual(json);
    expect(plan.runEnv.FIREBASE_CLIENT_EMAIL).toBe(json.client_email);
    // Nothing names a real Google address, so the slot's own refusal check finds nothing.
    expect(findRealProviderAddresses(plan.runEnv)).toEqual([]);
    expect(findRealProviderAddresses(plan.buildEnv)).toEqual([]);
    // No service-account work at all when the app names no credential.
    expect(planOf({ envNames: ["FIREBASE_PROJECT_ID"] }).runEnv).not.toHaveProperty("FIREBASE_SERVICE_ACCOUNT_KEY");
  });

  it("makes every key for the run and registers each one: the key pair in all its forms, the api key, the passwords, and later the tokens it mints", () => {
    const registered: string[] = [];
    const plan = planOf({ cookieName: "session" }, registered);
    const json = plan.runEnv.FIREBASE_SERVICE_ACCOUNT_KEY!;
    const pem = (JSON.parse(json) as { private_key: string }).private_key;
    for (const secret of [pem, json, plan.runEnv.FIREBASE_SERVICE_ACCOUNT_BASE64!, plan.runEnv.FIREBASE_PRIVATE_KEY!, plan.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY!, plan.runEnv.FIREBASE_PRIVATE_KEY_ID!, accounts[0]!.password, accounts[1]!.password]) expect(registered).toContain(secret);
    for (const line of pem.split("\n").filter((item) => item.length >= 8 && !item.startsWith("-----"))) expect(registered).toContain(line);
    expect(plan.secrets.every((value) => value.length >= 8)).toBe(true);
    expect(new Set(plan.secrets).size).toBe(plan.secrets.length);
    const before = registered.length;
    const minted = plan.mintSignIn("admin")!;
    expect(registered).toContain(minted.cookies[0]!.value);
    expect(registered.length).toBeGreaterThan(before);
  });

  it("makes different keys and a different project in every run", () => {
    const one = planOf(); const two = planOf();
    expect(one.runEnv.GCLOUD_PROJECT).not.toBe(two.runEnv.GCLOUD_PROJECT);
    expect(one.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY).not.toBe(two.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY);
    expect(one.runEnv.FIREBASE_PRIVATE_KEY_ID).not.toBe(two.runEnv.FIREBASE_PRIVATE_KEY_ID);
    const ids = (plan: StandInPlan) => (plan.serverConfig as { firebase: { accounts: { localId: string }[] } }).firebase.accounts.map((account) => account.localId);
    expect(ids(one).some((id) => ids(two).includes(id))).toBe(false);
    expect(ids(one).every((id) => /^[0-9a-f]{28}$/.test(id))).toBe(true);
  });

  it("answers the Google service origins, the emulator's own default address and the address it gives the app, from the stand-in", () => {
    expect(planOf().bridgeOrigins).toEqual(["https://identitytoolkit.googleapis.com", "https://securetoken.googleapis.com", "https://www.googleapis.com", "http://localhost:9099", "http://127.0.0.1:9099", `http://${FIREBASE_STANDIN_ALIAS}:${FIREBASE_STANDIN_PORT}`]);
    // No hosted name is served over TLS to a server SDK: nothing here needs a certificate authority.
    expect(planOf().fixedHostnames).toEqual([]);
  });

  it("asks the slot for an emulator's room, and the slot caps what any provider may ask for", () => {
    const plan = planOf();
    expect(runtimeOf(plan)).toEqual({ memoryMb: 384, pids: 128, cpus: 1, readyTimeoutMs: 60_000 });
    expect(runtimeOf({})).toEqual({ memoryMb: 128, pids: 64, cpus: 0.5, readyTimeoutMs: 15_000 });
    expect(runtimeOf({ runtime: { memoryMb: 64_000, pids: 1e9, cpus: 64, readyTimeoutMs: 1e9 } })).toEqual({ memoryMb: 512, pids: 256, cpus: 1, readyTimeoutMs: 90_000 });
    expect(runtimeOf({ runtime: { memoryMb: -1, pids: Number.NaN, cpus: 0, readyTimeoutMs: 0 } })).toEqual({ memoryMb: 128, pids: 64, cpus: 0.5, readyTimeoutMs: 15_000 });
  });

  it("refuses a run with no accounts and an account whose role is not a plain word", () => {
    expect(() => planOf({ accounts: [] })).toThrowError(new StandInPlanRefused("no-accounts"));
    expect(() => planOf({ accounts: [{ ...accounts[0]!, roleRef: "admin\nINJECT=1" }] })).toThrowError(new StandInPlanRefused("unknown-account-role"));
    expect(() => planOf({ accounts: [{ ...accounts[0]!, roleRef: "a b" }] })).toThrowError(new StandInPlanRefused("unknown-account-role"));
  });

  it("is registered for the firebase id, beside supabase", () => {
    expect(registeredStandInProviders()).toEqual(expect.arrayContaining(["firebase", "supabase"]));
    expect(standInProviderFor("firebase")?.id).toBe("firebase");
    expect(standInProviderFor("firebase")?.realHosts.some((pattern) => pattern.test("identitytoolkit.googleapis.com"))).toBe(true);
  });
});

describe("what the emulator keeps for each account", () => {
  it("holds the role as a custom claim, so a check on `role` and one on `admin` both read it", () => {
    const config = parseStandInServerConfig(JSON.stringify(planOf().serverConfig));
    expect(config.provider).toBe("firebase");
    if (config.provider !== "firebase") return;
    const byEmail = Object.fromEntries(config.firebase.accounts.map((account) => [account.email, account.claims]));
    expect(byEmail[accounts[0]!.email]).toEqual({ role: "admin", admin: true });
    expect(byEmail[accounts[1]!.email]).toEqual({ role: "member", member: true });
  });

  it("shapes a session cookie as the emulator does and as the Admin SDK checks it: unsigned, this project, this account, the claims, an hour", () => {
    const plan = planOf({ cookieName: "__session" });
    const cookie = plan.mintSignIn("admin")!.cookies[0]!;
    expect(cookie).toMatchObject({ name: "__session", path: "/", httpOnly: true, secure: false, sameSite: "Lax" });
    expect(JSON.parse(Buffer.from(cookie.value.split(".")[0]!, "base64url").toString("utf8"))).toEqual({ alg: "none", typ: "JWT" });
    expect(cookie.value.endsWith(".")).toBe(true);
    const claims = decodeUnsignedToken(cookie.value);
    const config = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    const admin = config.provider === "firebase" ? config.firebase.accounts.find((account) => account.claims.role === "admin")! : null;
    expect(claims).toMatchObject({ iss: `https://session.firebase.google.com/${plan.runEnv.GCLOUD_PROJECT}`, aud: plan.runEnv.GCLOUD_PROJECT, sub: admin!.localId, user_id: admin!.localId, role: "admin", admin: true, email: accounts[0]!.email, email_verified: true });
    expect((claims.exp as number) - (claims.iat as number)).toBe(3600);
    expect(decodeUnsignedToken(plan.mintSignIn("member")!.cookies[0]!.value)).toMatchObject({ role: "member" });
    expect(decodeUnsignedToken(plan.mintSignIn("member")!.cookies[0]!.value)).not.toHaveProperty("admin");
  });

  it("mints nothing when the app's cookie name is not known or the role is not one of the run's: the app's own form is the way in", () => {
    expect(planOf().mintSignIn("admin")).toBeNull();
    expect(planOf({ cookieName: "s" }).mintSignIn("nobody")).toBeNull();
  });

  it("lets a role name never overwrite a claim that names the token's issuer, audience or subject", () => {
    const plan = provider.plan({ runId: "run-1", accounts: [{ accountId: "x", roleRef: "iss", email: "a@example.test", password: "iss-account-password" }], envNames: [], register: () => undefined, cookieName: "s" });
    const claims = decodeUnsignedToken(plan.mintSignIn("iss")!.cookies[0]!.value);
    expect(String(claims.iss)).toMatch(/^https:\/\/session\.firebase\.google\.com\/demo-rovara-/);
    const token = emulatorToken({ issuer: "https://securetoken.google.com/p", projectId: "p", account: { localId: "u", email: "a@example.test", password: "x", claims: { role: "r", aud: "elsewhere", sub: "other" } }, issuedAt: 100, ttlSeconds: 10 });
    expect(decodeUnsignedToken(token)).toMatchObject({ aud: "p", sub: "u", exp: 110 });
  });
});

describe("the paths the stand-in's front serves", () => {
  it.each([
    ["/v1/accounts:signInWithPassword", "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword"],
    ["/v1/accounts:lookup", "/identitytoolkit.googleapis.com/v1/accounts:lookup"],
    ["/v1/accounts:signUp", "/identitytoolkit.googleapis.com/v1/accounts:signUp"],
    ["/v2/recaptchaConfig", "/identitytoolkit.googleapis.com/v2/recaptchaConfig"],
    ["/v1/token", "/securetoken.googleapis.com/v1/token"],
    ["/identitytoolkit/v3/relyingparty/verifyPassword", "/www.googleapis.com/identitytoolkit/v3/relyingparty/verifyPassword"],
    ["/identitytoolkit.googleapis.com/v1/projects/demo-x/accounts:lookup", "/identitytoolkit.googleapis.com/v1/projects/demo-x/accounts:lookup"],
    ["/securetoken.googleapis.com/v1/token", "/securetoken.googleapis.com/v1/token"],
  ])("maps %s to %s", (path, expected) => { expect(emulatorPathOf(path)).toBe(expected); });

  it.each([["/emulator/v1/projects/demo-x/accounts"], ["/emulator/v1/projects/demo-x/config"], ["/emulator/openapi.json"], ["/"], ["/admin"], ["//evil.example/v1/token"], ["/v1/../emulator/v1/projects/p/accounts"], ["/identitytoolkit.googleapis.com/../emulator/x"], ["/v1\\..\\x"], ["/other.googleapis.com/v1/x"]])("does not serve %s", (path) => {
    expect(emulatorPathOf(path)).toBeNull();
  });
});

describe("the stand-in's front, in front of an emulator", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => { while (closers.length > 0) await closers.pop()!(); });
  async function world(registered: string[] = []) {
    const plan = planOf({}, registered);
    const standIn = await startFirebasePlanStandIn(plan);
    closers.push(() => standIn.running.close(), () => standIn.emulator.close());
    return { plan, ...standIn };
  }
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("creates the run's accounts in the emulator before it is ready, with the owner credential, and signs each in with the run's own password", async () => {
    const { target, emulator, plan } = await world();
    expect(emulator.users.map((user) => user.email).sort()).toEqual(accounts.map((account) => account.email).sort());
    for (const account of accounts) {
      const answer = await post(`${target}/v1/accounts:signInWithPassword?key=${plan.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY}`, { email: account.email, password: account.password, returnSecureToken: true });
      expect(answer.status).toBe(200);
      expect(decodeUnsignedToken(((await answer.json()) as { idToken: string }).idToken)).toMatchObject({ role: account.roleRef, aud: plan.runEnv.GCLOUD_PROJECT, email_verified: true });
    }
    const wrong = await post(`${target}/v1/accounts:signInWithPassword`, { email: accounts[0]!.email, password: "not-the-password" });
    expect(wrong.status).toBe(400);
  });

  it("serves the sign-in and token paths under both spellings, and the readiness question the web SDK asks of an emulator", async () => {
    const { target } = await world();
    const prefixed = await post(`${target}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword`, { email: accounts[1]!.email, password: accounts[1]!.password });
    const signedIn = (await prefixed.json()) as { idToken: string; refreshToken: string };
    expect(decodeUnsignedToken(signedIn.idToken)).toMatchObject({ role: "member" });
    const refreshed = await fetch(`${target}/v1/token?key=k`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: signedIn.refreshToken }).toString() });
    expect(refreshed.status).toBe(200);
    expect(await (await fetch(`${target}/`)).json()).toEqual({ authEmulator: { ready: true } });
  });

  it("never lets a request reach the emulator's control routes: the run's accounts cannot be cleared, nor the project changed", async () => {
    const { target, emulator, ledger } = await world();
    for (const path of ["/emulator/v1/projects/demo-x/accounts", "/v1/../emulator/v1/projects/demo-x/accounts", "//emulator/v1/projects/demo-x/accounts"]) {
      for (const method of ["DELETE", "POST", "PATCH"]) expect((await fetch(`${target}${path}`, { method })).status).toBe(404);
    }
    expect((await fetch(`${target}/emulator/v1/projects/demo-x/config`)).status).toBe(404);
    expect(emulator.users).toHaveLength(2);
    expect(emulator.requests.filter((line) => line.includes("/emulator/"))).toEqual([]);
    expect(ledger.every((line) => line.status === 404)).toBe(true);
  });

  it("only ever talks to the emulator: a request naming another host in its target reaches the emulator's own path or nothing", async () => {
    const { target, emulator } = await world();
    const { hostname, port } = new URL(target);
    const net = await import("node:net");
    const answer = await new Promise<string>((done, fail) => {
      const socket = net.connect(Number(port), hostname, () => socket.write("GET http://evil.example/v1/accounts:lookup HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n"));
      let text = ""; socket.on("data", (chunk) => { text += chunk.toString(); }); socket.on("end", () => done(text)); socket.on("error", fail);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 /);
    // The host in the request line is dropped: the emulator saw only its own prefixed path.
    expect(emulator.requests.filter((line) => !line.includes("batchCreate"))).toEqual(["GET /identitytoolkit.googleapis.com/v1/accounts:lookup"]);
  });

  it("writes a ledger of method, path and status only: no query, no body, no header, no token", async () => {
    const { target, ledger, plan } = await world();
    const key = plan.runEnv.NEXT_PUBLIC_FIREBASE_API_KEY!;
    await post(`${target}/v1/accounts:signInWithPassword?key=${key}`, { email: accounts[0]!.email, password: accounts[0]!.password }, { authorization: "Bearer tokenvalue123456" });
    await fetch(`${target}/unknown/path`);
    expect(ledger.map((line) => `${line.method} ${line.path} ${line.status}`)).toEqual(["POST /v1/accounts:signInWithPassword 200", "GET /unknown/path 404"]);
    const text = JSON.stringify(ledger);
    for (const secret of [key, accounts[0]!.password, accounts[0]!.email, "tokenvalue123456"]) expect(text).not.toContain(secret);
  });

  it("refuses a body past its cap and answers an emulator that is gone with a 502, never a crash", async () => {
    const { target, emulator } = await world();
    const big = await fetch(`${target}/v1/accounts:signInWithPassword`, { method: "POST", body: "x".repeat(300 * 1024) });
    expect(big.status).toBe(413);
    await emulator.close();
    expect((await post(`${target}/v1/accounts:signInWithPassword`, { email: "a", password: "b" })).status).toBe(502);
  });

  it("does not start when the emulator will not take the run's accounts", async () => {
    const free = await new Promise<number>((done) => { const probe = createServer(); probe.listen(0, "127.0.0.1", () => { const port = (probe.address() as { port: number }).port; probe.close(() => done(port)); }); });
    const config = parseStandInServerConfig(JSON.stringify(planOf().serverConfig));
    if (config.provider !== "firebase") throw new Error("not firebase");
    await expect(seedFirebaseAccounts({ ...config.firebase, emulatorPort: free })).rejects.toThrow();
  });
});

type FirebaseServerConfig = { port: number; provider: string; firebase: { accounts: unknown[]; emulatorPort: number; projectId: string } };

describe("the stand-in's config", () => {
  const valid = () => JSON.parse(JSON.stringify(planOf().serverConfig)) as FirebaseServerConfig;
  it("round-trips through the container's parser, which keeps the firebase block and the port apart from the emulator's", () => {
    const parsed = parseStandInServerConfig(JSON.stringify(valid()));
    expect(parsed).toMatchObject({ provider: "firebase", port: FIREBASE_STANDIN_PORT, tls: null });
    if (parsed.provider === "firebase") expect(parsed.firebase.emulatorPort).toBe(9199);
  });
  it.each([
    ["no accounts", (config: FirebaseServerConfig) => { config.firebase.accounts = []; }],
    ["the emulator on the stand-in's own port", (config: FirebaseServerConfig) => { config.firebase.emulatorPort = config.port; }],
    ["a port that is not a port", (config: FirebaseServerConfig) => { config.firebase.emulatorPort = 70_000; }],
    ["no project", (config: FirebaseServerConfig) => { config.firebase.projectId = ""; }],
    ["a provider this image does not serve", (config: FirebaseServerConfig) => { config.provider = "auth0"; }],
  ])("refuses %s", (_label, change) => {
    const config = valid(); change(config);
    expect(() => parseStandInServerConfig(JSON.stringify(config))).toThrow();
  });
});

describe("the official emulator as a child of the stand-in", () => {
  const freePort = () => new Promise<number>((done) => { const probe = createServer(); probe.listen(0, "127.0.0.1", () => { const port = (probe.address() as { port: number }).port; probe.close(() => done(port)); }); });
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => { while (stops.length > 0) await stops.pop()!(); });
  /** A stand-in for the `firebase` command: it reads the `firebase.json` in its working directory, records what it was given, and serves the emulator's readiness answer. */
  function fakeCli(body: string): { cli: string; work: string } {
    const dir = mkdtempSync(join(tmpdir(), "fake-fb-"));
    const cli = join(dir, "firebase.js");
    writeFileSync(cli, body);
    return { cli, work: join(dir, "work") };
  }
  const serving = `const fs = require("fs"), http = require("http"); const cfg = JSON.parse(fs.readFileSync("firebase.json", "utf8"));
    fs.writeFileSync(process.env.TMPDIR + "/seen.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
    setTimeout(() => http.createServer((q, r) => { r.setHeader("content-type", "application/json"); r.end(JSON.stringify({ authEmulator: { ready: true } })); }).listen(cfg.emulators.auth.port, cfg.emulators.auth.host), 150);`;

  it("starts it with the auth emulator only, a demo project, loopback addresses, and a home, temp and config under the run's work directory", async () => {
    const { cli, work } = fakeCli(serving);
    const port = await freePort();
    process.env.ROVARA_TEST_DECOY_SECRET = "decoy-secret-value";
    const child = await startAuthEmulator({ cli, projectId: "demo-rovara-abc123", port, workDir: work, timeoutMs: 10_000 });
    stops.push(child.stop);
    delete process.env.ROVARA_TEST_DECOY_SECRET;
    const seen = JSON.parse(readFileSync(join(work, "tmp", "seen.json"), "utf8")) as { argv: string[]; env: Record<string, string>; cwd: string };
    expect(seen.argv).toEqual(["emulators:start", "--only", "auth", "--project", "demo-rovara-abc123", "--config", "firebase.json"]);
    expect(seen.cwd.endsWith(join("work", "project"))).toBe(true);
    expect(JSON.parse(readFileSync(join(work, "project", "firebase.json"), "utf8"))).toEqual(JSON.parse(emulatorConfigText(port)));
    expect((JSON.parse(emulatorConfigText(port)) as { emulators: { auth: unknown } }).emulators.auth).toEqual({ host: "127.0.0.1", port });
    // macOS adds one variable of its own to every child; nothing else is in the environment but what the stand-in set.
    expect(Object.keys(seen.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort()).toEqual(Object.keys(emulatorEnvironment(work, process.env)).sort());
    expect(JSON.stringify(seen.env)).not.toContain("decoy-secret-value");
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR"]) expect(seen.env[name]!.startsWith(work)).toBe(true);
    expect(child.exited()).toBe(false);
    await child.stop();
    expect(child.exited()).toBe(true);
  });

  it("refuses to be ready when the tool exits first, and when it never answers", async () => {
    const dead = fakeCli("process.exit(3);");
    await expect(startAuthEmulator({ cli: dead.cli, projectId: "demo-x", port: await freePort(), workDir: dead.work, timeoutMs: 5000 })).rejects.toThrow(/exited before it was ready/);
    const silent = fakeCli("setInterval(() => {}, 1000);");
    await expect(startAuthEmulator({ cli: silent.cli, projectId: "demo-x", port: await freePort(), workDir: silent.work, timeoutMs: 400 })).rejects.toThrow(/not ready in time/);
  });

  it("keeps its working files out of everything but the work directory it was given", () => {
    const environment = emulatorEnvironment("/out/standin/firebase", { PATH: "/usr/bin", AWS_SECRET_ACCESS_KEY: "x", ROVARA_STANDIN_CONFIG: "/standin/config.json" });
    expect(environment).toMatchObject({ PATH: "/usr/bin", HOME: "/out/standin/firebase/home", TMPDIR: "/out/standin/firebase/tmp", CI: "1" });
    expect(JSON.stringify(environment)).not.toContain("AWS_SECRET_ACCESS_KEY");
    expect(JSON.stringify(environment)).not.toContain("ROVARA_STANDIN_CONFIG");
  });
});
