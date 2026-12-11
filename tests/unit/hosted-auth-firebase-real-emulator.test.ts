import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAuthEmulator, type EmulatorProcess } from "../../packages/verifier/src/hosted-auth/firebase/firebase-emulator-process.js";
import { seedFirebaseAccounts } from "../../packages/verifier/src/hosted-auth/firebase/firebase-standin.js";
import { createFirebaseProvider } from "../../packages/verifier/src/hosted-auth/firebase/firebase-provider.js";
import { parseStandInServerConfig, startStandInServer, type FirebaseServerConfig, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import type { StandInPlan } from "../../packages/verifier/src/hosted-auth/standin-contract.js";

/**
 * The same sign-in checks against the REAL emulator from `firebase-tools` and the REAL `firebase-admin`, when a directory with both installed is named in `ROVARA_FIREBASE_TOOLS_DIR` (`npm i firebase-tools firebase-admin`
 * there). The emulator needs no Java for Auth. The directory must be installed the way the image installs it: `npm ci --ignore-scripts --omit=dev` from `environments/e2e-executor/firebase-tools` (no install script runs, re2's included), so a pass here is a pass from the image's layout. CI that has no such directory skips this file; the executor image carries `firebase-tools` at `/opt/firebase-tools` for the stand-in container. Run on 2026-12-10 with
 * firebase-tools 15.39.0 and firebase-admin 14.6.0: all of it passed.
 */
const toolsDir = process.env.ROVARA_FIREBASE_TOOLS_DIR;
const accounts = [
  { accountId: "a1", roleRef: "admin", email: "rovara-admin-1a2b@example.test", password: "p-admin-4f3c9a7e1b2d" },
  { accountId: "a2", roleRef: "member", email: "rovara-member-3c4d@example.test", password: "p-member-9e8d7c6b5a43" },
];
const freePort = () => new Promise<number>((done) => { const probe = createServer(); probe.listen(0, "127.0.0.1", () => { const port = (probe.address() as { port: number }).port; probe.close(() => done(port)); }); });

describe.skipIf(toolsDir === undefined)("the real Firebase Auth emulator behind the stand-in's front, read by the real Admin SDK", () => {
  let emulator: EmulatorProcess; let front: RunningStandIn; let plan: StandInPlan; let config: FirebaseServerConfig; let target: string;
  // Created when a test runs, never at collection: `createRequire` refuses a relative path, which is what a skipped suite (no tools directory) would give it.
  const requireTools = (id: string): unknown => createRequire(join(toolsDir!, "package.json"))(id);

  beforeAll(async () => {
    plan = createFirebaseProvider().plan({ runId: "run-1", accounts, envNames: ["FIREBASE_PROJECT_ID", "FIREBASE_API_KEY"], cookieName: "__session", register: () => undefined });
    const parsed = parseStandInServerConfig(JSON.stringify(plan.serverConfig));
    if (parsed.provider !== "firebase") throw new Error("not firebase");
    const emulatorPort = await freePort();
    config = { ...parsed, firebase: { ...parsed.firebase, emulatorPort } };
    emulator = await startAuthEmulator({ cli: join(toolsDir!, "node_modules/firebase-tools/lib/bin/firebase.js"), projectId: config.firebase.projectId, port: emulatorPort, workDir: mkdtempSync(join(tmpdir(), "real-fb-")), timeoutMs: 90_000 });
    await seedFirebaseAccounts(config.firebase);
    front = await startStandInServer(config, { host: "127.0.0.1", port: 0, record: () => undefined });
    target = `127.0.0.1:${front.port}`;
    process.env.FIREBASE_AUTH_EMULATOR_HOST = target;
  }, 120_000);
  afterAll(async () => { delete process.env.FIREBASE_AUTH_EMULATOR_HOST; await front?.close(); await emulator?.stop(); });

  const signIn = async (email: string, password: string): Promise<{ idToken: string; localId: string }> => {
    // The path and body the web SDK sends to `https://identitytoolkit.googleapis.com`, as the browser bridge forwards them.
    const answer = await fetch(`http://${target}/v1/accounts:signInWithPassword?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: true }) });
    expect(answer.status).toBe(200);
    return (await answer.json()) as { idToken: string; localId: string };
  };
  // `firebase-admin` is in no package.json (it lives only in the directory named above), so its types do not exist here: this is the small part of it the test uses.
  type AdminClaims = { role?: unknown; admin?: unknown; email_verified?: unknown; aud?: unknown; email?: unknown };
  type AdminAuth = { verifyIdToken: (token: string, checkRevoked?: boolean) => Promise<AdminClaims>; verifySessionCookie: (cookie: string, checkRevoked?: boolean) => Promise<AdminClaims> };
  const adminAuth = (name: string): AdminAuth => {
    const { initializeApp } = requireTools("firebase-admin/app") as { initializeApp: (options: { projectId: string }, name: string) => unknown };
    const { getAuth } = requireTools("firebase-admin/auth") as { getAuth: (app: unknown) => AdminAuth };
    return getAuth(initializeApp({ projectId: config.firebase.projectId }, name));
  };

  it("signs the admin and the member in, and the Admin SDK's verifyIdToken reads each one's role from the claims", async () => {
    const auth = adminAuth("ids");
    for (const account of accounts) {
      const { idToken } = await signIn(account.email, account.password);
      const claims = await auth.verifyIdToken(idToken, true);
      expect(claims.role).toBe(account.roleRef);
      expect(claims.admin === true).toBe(account.roleRef === "admin");
      expect(claims.email_verified).toBe(true);
      expect(claims.aud).toBe(config.firebase.projectId);
    }
  }, 60_000);

  it("refuses a wrong password, and lets the app's own refresh through the token path", async () => {
    const wrong = await fetch(`http://${target}/v1/accounts:signInWithPassword?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: accounts[0]!.email, password: "no", returnSecureToken: true }) });
    expect(wrong.status).toBe(400);
    const first = await (await fetch(`http://${target}/v1/accounts:signInWithPassword?key=k`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: accounts[1]!.email, password: accounts[1]!.password }) })).json() as { refreshToken: string };
    const refreshed = await fetch(`http://${target}/v1/token?key=k`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.refreshToken }).toString() });
    expect(refreshed.status).toBe(200);
  }, 60_000);

  it("accepts the session cookie Rovara mints (path c) in verifySessionCookie, for the right role, and refuses another run's", async () => {
    const auth = adminAuth("cookies");
    for (const account of accounts) {
      const cookie = plan.mintSignIn(account.roleRef)!.cookies[0]!;
      const claims = await auth.verifySessionCookie(cookie.value, true);
      expect(claims.role).toBe(account.roleRef);
      expect(claims.email).toBe(account.email);
    }
    const other = createFirebaseProvider().plan({ runId: "other", accounts, envNames: [], cookieName: "__session", register: () => undefined });
    await expect(auth.verifySessionCookie(other.mintSignIn("admin")!.cookies[0]!.value, true)).rejects.toThrow();
  }, 60_000);

  it("cannot be reset through the front: the emulator's control routes answer 404 and the accounts stay", async () => {
    const reset = await fetch(`http://${target}/emulator/v1/projects/${config.firebase.projectId}/accounts`, { method: "DELETE" });
    expect(reset.status).toBe(404);
    await signIn(accounts[0]!.email, accounts[0]!.password);
  }, 60_000);
});
