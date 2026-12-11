// R3-2 in a real Chromium (skipped where none is installed). The fixture app signs its own sessions with SESSION_SECRET, reads its users from the run's accounts file, and shows "Export CSV" by side:
// base (nobody), candidate (admins only), leak (everyone, the control). The run signs in as an admin and as a member on each side, by path a (the app's own form) and by path c (a session Rovara mints with the run's
// secret), and the browser may load nothing but the app.
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SignedInRecipeSchema, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import { startProjectAppOnFreePort, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { runSignedInCheck } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createChromiumSignedInDriver, type SignedInMinter } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import { createSignedInRunMaterial, createSignedInSecrets, type SignedInRunMaterial } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { signedInAppEnv } from "../../packages/verifier/src/host/signed-in-host-plan.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

/** The fixture app's own session format (`tests/fixtures/signed-in-app/session.mjs`): `<base64url JSON>.<HMAC-SHA256 keyed by SESSION_SECRET>`. */
const COOKIE_NAME = "app_session";
const signSession = (secret: string, session: { email: string; role: string }) => {
  const body = Buffer.from(JSON.stringify(session)).toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};
chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-app");

const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipeOf = (sessionPath: "a" | "c"): SignedInRecipe => SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath, secretEnv: "SESSION_SECRET",
  ...(sessionPath === "a" ? { form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" } } : { sessionCookieName: COOKIE_NAME }), roles, network: "internal", egress: "none",
});
const exportButton = { role: "button", name: "Export CSV" } as const;
const assertions: SignedInPageAssertion[] = [
  { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton },
  { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
  { id: "pc2.1", route: "/orders", kind: "visible", by: { role: "heading", name: "Orders" } },
  { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
];
const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", negative: "pc1.2" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
const CLAIM = 'Admins see an "Export CSV" button on the orders page and members do not.';

let browser: Browser | undefined;
const roots: string[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });

/** The app of one side: the project's own start command in the side's directory, with exactly the host's env (the accounts file at a temp path). */
async function runOnce(input: { sessionPath: "a" | "c"; candidateDir: "candidate" | "leak"; minter?: SignedInMinter; wrongPassword?: boolean; mintWithWrongSecret?: boolean; extraEnv?: Record<string, string>; marker?: { path?: string; by: { text: string } } }) {
  const recipe = input.marker === undefined ? recipeOf(input.sessionPath) : SignedInRecipeSchema.parse({ ...recipeOf(input.sessionPath), signedInMarker: input.marker });
  const material: SignedInRunMaterial = createSignedInRunMaterial(recipe);
  const dir = await mkdtemp(join(tmpdir(), "signed-in-"));
  roots.push(dir);
  const accountsPath = join(dir, "rovara-accounts.json");
  await writeFile(accountsPath, JSON.stringify(material.accountsFile));
  let port = 4317; // only the first guess: the app listens on a port the OS chose when it starts
  const origin = `http://127.0.0.1:${String(port)}`;
  const appEnv = { ...signedInAppEnv(recipe, material, port), ROVARA_ACCOUNTS_FILE: accountsPath };
  const apps = new Map<string, ProjectApp>();
  const secrets = createSignedInSecrets(material);
  const driver = createChromiumSignedInDriver({
    browser: browser!, origin, originOf: () => `http://127.0.0.1:${String(port)}`,
    app: {
      async start(side, env) {
        const started = await startProjectAppOnFreePort({ command: `"${process.execPath}" ../server.mjs`, cwd: join(FIXTURE, side === "base" ? "base" : input.candidateDir), readyPath: "/health", timeoutMs: 15_000, env: { ...env, ...input.extraEnv, PATH: process.env["PATH"] ?? "/usr/bin:/bin" } });
        if (started.status === "ready") { apps.set(side, started.app); port = started.port; }
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
    // A wrong password for the admin: the sign-in does not work.
    accounts: material.accounts.map((account) => (input.wrongPassword === true && account.profileId === "admin" ? { ...account, password: "not-the-password-0123456789abcdef" } : account)),
    signingSecret: material.signingSecret,
    ...(input.minter === undefined ? {} : { minter: input.minter }),
  });
  const result = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv, secrets, driver });
  return { result, material, secrets };
}

/** Path c's helper: the fixture app's own session library, signed with the run's secret (what a helper in a real app's test folder does with that app's library). */
const mintWith = (secretOf: (signingSecret: string | undefined) => string): SignedInMinter => async ({ role, account, signingSecret }) =>
  ({ name: COOKIE_NAME, value: signSession(secretOf(signingSecret), { email: account.email, role: role.roleRef }) });

describe.skipIf(skipWithoutChromium)("signed-in page checks in a real Chromium", () => {
  it("path a: proves that the admin sees the button and the member does not, on the base and on the change", async () => {
    const { result, material, secrets } = await runOnce({ sessionPath: "a", candidateDir: "candidate" });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(result.output.sides?.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(result.output.sides?.base.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    expect(result.output.sides?.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(result.output.sides?.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    // The browser was refused the logo of another origin, on every page of every role and side; nothing leaves the app's origin.
    expect(result.output.blockedBrowserRequests).toBeGreaterThanOrEqual(8);
    expect(result.output.egressAttempts).toBe(0);
    // No account and no session value is in what the run put out.
    const bytes = Buffer.from(JSON.stringify(result));
    expect(secrets.scan(bytes)).toBe(false);
    for (const account of material.accounts) { expect(bytes.includes(account.password)).toBe(false); expect(bytes.includes(account.email)).toBe(false); }
    expect(bytes.includes(material.signingSecret!)).toBe(false);
  }, 120_000);

  it("path a: is not proven when the button shows to the member too (control A)", async () => {
    const { result } = await runOnce({ sessionPath: "a", candidateDir: "leak" });
    expect(result.proof).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
    expect(result.output.sides?.candidate.roles["member"]?.assertions["pc2.2"]).toBe("fail");
  }, 120_000);

  it("path a: is couldn't check, not a pass or a fail, when the sign-in does not work", async () => {
    const { result } = await runOnce({ sessionPath: "a", candidateDir: "candidate", wrongPassword: true });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
    expect(result.output.sides).toEqual({ base: expect.anything() as unknown, candidate: expect.anything() as unknown });
    expect(result.output.sides?.base.roles["admin"]).toEqual({ signIn: "failed", assertions: {} });
  }, 120_000);

  it("path c: proves with a session Rovara minted with the run's secret, and registers the minted cookie as a session secret", async () => {
    const minted: string[] = [];
    const base = mintWith((secret) => secret!);
    const { result, secrets } = await runOnce({ sessionPath: "c", candidateDir: "candidate", minter: async (input) => { const cookie = await base(input); minted.push(cookie.value); return cookie; } });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(minted).toHaveLength(4);
    for (const value of minted) expect(secrets.scan(Buffer.from(value))).toBe(true);
    expect(Buffer.from(JSON.stringify(result)).includes(minted[0]!)).toBe(false);
  }, 120_000);

  it("path c: a session signed with another key is not accepted by the app, so the check says couldn't check", async () => {
    const { result } = await runOnce({ sessionPath: "c", candidateDir: "candidate", minter: mintWith(() => "a-key-that-is-not-the-runs-key-0123456789") });
    // The app took the cookie for no session: the marker of a signed-in person is not shown, so the sign-in itself did not work.
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  }, 120_000);

  it("path a: a form that moves the person off /login without a session is NOT a sign-in: couldn't check, even though a signed-out member would pass every \"does not see it\" (FF rung 3)", async () => {
    const { result } = await runOnce({ sessionPath: "a", candidateDir: "candidate", extraEnv: { FIXTURE_FAKE_LOGIN: "1" } });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
    expect(result.output.sides?.candidate.roles["member"]).toEqual({ signIn: "failed", assertions: {} });
    expect(result.output.sides?.candidate.roles["admin"]).toEqual({ signIn: "failed", assertions: {} });
  }, 120_000);

  it("path a: the recipe's own marker decides what a signed-in person sees, and one the page does not show is couldn't check", async () => {
    // The fixture's orders page says "Signed in as admin" only to a person who is signed in.
    const shown = await runOnce({ sessionPath: "a", candidateDir: "candidate", marker: { path: "/orders", by: { text: "Signed in as" } } });
    expect(shown.result.proof).toMatchObject({ status: "proven", reason: "proven" });
    const missing = await runOnce({ sessionPath: "a", candidateDir: "candidate", marker: { path: "/orders", by: { text: "Welcome back, Dr. Nobody" } } });
    expect(missing.result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  }, 120_000);

  it("path c without a minter is couldn't check, not a failure of the change", async () => {
    const { result } = await runOnce({ sessionPath: "c", candidateDir: "candidate" });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
  }, 120_000);
});
