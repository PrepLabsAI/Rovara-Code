// R3-2: the host's entry point (`runSignedInOnHost`), from the verified profile's app capability and the approved plan's page checks to a signed-in verdict. One run in a real Chromium (a missing Chromium FAILS on CI) goes
// from the profile's `auth` through the path choice, the sandbox derived from what Rovara started, the minter and the driver to "proven"; every step that cannot be done is "couldn't check" with its own plain reason.
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SIGNED_IN_WORDS, SignedInRunOutputSchema, type AppCapabilityEntry, type AuthFacts, type SignedInPageAssertion, type SignedInRoleCheck } from "@agentx/contracts";
import { startProjectAppOnFreePort, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import type { SandboxRunner } from "../../packages/verifier/src/executor/signed-in-minters.js";
import { runSignedInOnHost, signedInSandboxFor, type SignedInHostRunInput } from "../../packages/verifier/src/host/signed-in-host-run.js";
import { readRepoTextFiles } from "../../packages/verifier/src/host/signed-in-repo-files.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-app");
const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const exportButton = { role: "button", name: "Export CSV" } as const;
const assertions: SignedInPageAssertion[] = [
  { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton },
  { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
  { id: "pc2.1", route: "/orders", kind: "visible", by: { role: "heading", name: "Orders" } },
  { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
];
const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", negative: "pc1.2" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
const CLAIM = 'Admins see an "Export CSV" button on the orders page and members do not.';

const auth = (over: Partial<AuthFacts> = {}): AuthFacts => ({ library: "jsonwebtoken", stack: "express", sessionKind: "jwt", secretEnv: "SESSION_SECRET", env: [], signUp: false, repoLogin: [], confirmed: false, ...over });
const verified = (over: Partial<AuthFacts> = {}): AppCapabilityEntry => ({ state: "verified", source: "run", value: { start: "node server.mjs", port: 4317, health: "/health", pages: ["/orders"], services: [], env: [] }, auth: auth(over) }) as unknown as AppCapabilityEntry;

let browser: Browser | undefined;
const roots: string[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });

/** The sandbox as the minter sees it: the helper is written and removed, and its one good line is the fixture app's own session cookie, signed with the secret the host put in the helper's env. */
const fakeSandbox = (): SandboxRunner => ({
  ensureDir: async () => undefined, writeFile: async () => undefined, removeFile: async () => undefined, removeEmptyDir: async () => undefined, listDir: async () => [], readTextIfExists: async () => undefined,
  run: async ({ env }) => {
    const body = Buffer.from(JSON.stringify({ email: env["ROVARA_MINT_EMAIL"], role: env["ROVARA_MINT_ROLE"] })).toString("base64url");
    const mac = createHmac("sha256", env["SESSION_SECRET"] ?? "").update(body).digest("base64url");
    return { code: 0, timedOut: false, stdout: `ROVARA_MINT_OK ${JSON.stringify({ value: `${body}.${mac}` })}\n`, stderr: "" };
  },
});

async function hostInput(over: Partial<SignedInHostRunInput<unknown>> = {}): Promise<SignedInHostRunInput<unknown>> {
  const dir = await mkdtemp(join(tmpdir(), "signed-in-host-run-"));
  roots.push(dir);
  await writeFile(join(dir, "package.json"), "{}");
  let port = 4317;
  const apps = new Map<string, ProjectApp>();
  return {
    app: verified(), roles, assertions, roleChecks, claimText: CLAIM, checkoutDir: dir, startedServices: [], runner: fakeSandbox(), sessionCookieName: "app_session", port, runId: "run-host-1", signal: AbortSignal.timeout(100_000),
    makeDriver: ({ hooks, material }) => createChromiumSignedInDriver({
      browser: browser!, origin: `http://127.0.0.1:${String(port)}`, originOf: () => `http://127.0.0.1:${String(port)}`, accounts: material.accounts, signingSecret: material.signingSecret, ...hooks,
      app: {
        async start(side, env) {
          const accountsPath = join(dir, "rovara-accounts.json");
          await writeFile(accountsPath, JSON.stringify(material.accountsFile));
          await mkdir(join(dir, side), { recursive: true });
          const started = await startProjectAppOnFreePort({ command: `"${process.execPath}" ../server.mjs`, cwd: join(FIXTURE, side === "base" ? "base" : "candidate"), readyPath: "/health", timeoutMs: 15_000, env: { ...env, ROVARA_ACCOUNTS_FILE: accountsPath, PATH: process.env["PATH"] ?? "/usr/bin:/bin" } });
          if (started.status === "ready") { apps.set(side, started.app); port = started.port; }
          return started.status;
        },
        async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
      },
    }),
    ...over,
  };
}

describe.skipIf(skipWithoutChromium)("from the verified profile to a signed-in verdict", () => {
  it("path c: the profile's auth names a signed-JWT stack, so Rovara mints the session; the admin sees the button on the change and the member does not", async () => {
    const result = await runSignedInOnHost(await hostInput());
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(result.output.sessionPath).toBe("c");
    expect(result.output.record?.grants).toEqual([{ profileId: "admin", label: "admin (role claim)" }, { profileId: "member", label: "member (role claim)" }]);
    expect(SignedInRunOutputSchema.safeParse(result.output).success).toBe(true);
  }, 120_000);
});

describe("every step that cannot be done is couldn't check, with its own reason", () => {
  const never = (): never => { throw new Error("no driver is made for a run that cannot start"); };
  const refusedWith = async (reason: keyof typeof SIGNED_IN_WORDS, over: Partial<SignedInHostRunInput<unknown>>) => {
    const result = await runSignedInOnHost({ ...(await hostInput({ makeDriver: never })), ...over });
    expect(result.proof).toEqual({ status: "couldnt_check", reason, sentence: SIGNED_IN_WORDS[reason] });
    expect(result.proof.sentence.startsWith("Couldn't check")).toBe(true);
  };
  it("an app the profile did not verify", async () => { await refusedWith("app_did_not_start", { app: { ...verified(), state: "missing" } as unknown as AppCapabilityEntry }); });
  it("an app whose sessions are in a database, when Rovara started none for the sandbox", async () => {
    await refusedWith("sandbox_services_missing", { app: verified({ library: "express-session", sessionKind: "db" }), startedServices: [] });
  });
  it("a Django app whose settings module is not in the checkout", async () => {
    await refusedWith("sandbox_services_missing", { app: verified({ library: "django.contrib.auth", stack: "django", sessionKind: "db" }), files: { "manage.py": "print('no settings here')" } });
  });
  it("an app with no way in: memory sessions, no sign-up, no repo login, no accounts file", async () => {
    await refusedWith("no_session_path", { app: verified({ library: "express-session", sessionKind: "memory" }) });
  });
  it("a signed-JWT app whose profile names no secret to sign with", async () => {
    await refusedWith("no_session_path", { app: verified({ secretEnv: undefined }) });
  });
  it("a hosted sign-in with no stand-in runtime, and one with a provider that has none", async () => {
    await refusedWith("stand_in_unavailable", { app: verified({ library: "clerk", sessionKind: "hosted", provider: "clerk", secretEnv: undefined }) });
  });
});

describe("the sandbox of the helper", () => {
  const redis = { name: "redis", host: "redis", env: { REDIS_URL: "redis://redis:6379/0" } };
  const postgres = { name: "postgres", host: "postgres", env: { DATABASE_URL: "postgres://rovara@postgres:5432/app" } };
  it("takes the database and cache Rovara started, and their names as the only hosts the helper may use", () => {
    expect(signedInSandboxFor("express-session-db", [postgres, redis], {})).toEqual({ ok: true, sandbox: { serviceHosts: ["postgres", "redis"], databaseUrl: postgres.env.DATABASE_URL, redisUrl: redis.env.REDIS_URL } });
  });
  it("needs a database for a database session store, and settings for Django, and nothing for a signed token", () => {
    expect(signedInSandboxFor("nextauth-db", [redis], {})).toEqual({ ok: false });
    expect(signedInSandboxFor("django-session", [postgres], {})).toEqual({ ok: false });
    expect(signedInSandboxFor("django-session", [postgres], { "manage.py": "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.settings')" })).toMatchObject({ ok: true, sandbox: { djangoSettingsModule: "shop.settings" } });
    expect(signedInSandboxFor("express-jwt", [], {})).toEqual({ ok: true, sandbox: { serviceHosts: [] } });
  });
  it("reads the checkout's text files, with .env and settings, and not node_modules, a link or a big file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "signed-in-files-"));
    roots.push(dir);
    await mkdir(join(dir, "node_modules/x"), { recursive: true });
    await mkdir(join(dir, "config"), { recursive: true });
    await writeFile(join(dir, ".env"), "DATABASE_URL=postgres://db:5432/app\n");
    await writeFile(join(dir, "config/database.yml"), "host: db\n");
    await writeFile(join(dir, "node_modules/x/index.js"), "module.exports = 1");
    await writeFile(join(dir, "big.json"), "x".repeat(300 * 1024));
    await writeFile(join(dir, "logo.png"), "not text");
    expect(Object.keys(await readRepoTextFiles(dir)).sort()).toEqual([".env", "config/database.yml"]);
  });
});
