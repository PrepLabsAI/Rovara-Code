// R3-5: path a, the repo's own test login. The plan (what is refused before anything runs: a CI secret, a URL that is not the local app, a hosted provider) and, in a real Chromium (skipped where none is installed),
// a whole signed-in check in which the repo's own seed (`npm run db:seed`) is run in the sandbox and the admin and the member sign in through the app's own form with the credentials of that seed; and a Playwright
// setup project's storage state put into a role's context.
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { exec } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SignedInRecipeSchema, type AuthFacts, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import { startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { runSignedInCheck } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import { createRepoLogin, envNamesRead, planRepoLogin, seedCredentialFor, seedCredentialsIn, urlHostsIn, type RepoLoginInput } from "../../packages/verifier/src/executor/signed-in-repo-login.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { signedInAppEnv } from "../../packages/verifier/src/host/signed-in-host-plan.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

const run = promisify(exec);
chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-signup-app");
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});

const auth = (over: Partial<AuthFacts> = {}): AuthFacts => ({ library: "devise", stack: "rails", sessionKind: "cookie-store", env: [], signUp: false, repoLogin: ["seed", "playwright_setup"], confirmed: false, ...over });
const SEED = readFileSync(join(FIXTURE, "seed.mjs"), "utf8");
const PACKAGE = JSON.stringify({ scripts: { "db:seed": "node seed.mjs" } });
const SETUP = `import { test as setup } from "@playwright/test";
const adminFile = "playwright/.auth/admin.json";
setup("sign in as admin", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email").fill("admin@example.test");
  await page.getByLabel("Password").fill("dev-password-admin");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.context().storageState({ path: adminFile });
});`;
const CONFIG = `export default { projects: [{ name: "setup", testMatch: /.*\\.setup\\.ts/ }, { name: "chromium", dependencies: ["setup"] }], use: { baseURL: "http://localhost:3000" } };`;
const input = (over: Partial<RepoLoginInput> = {}): RepoLoginInput => ({ auth: auth(), files: { "package.json": PACKAGE, "seed.mjs": SEED }, runEnv: { PORT: "4317" }, roleRefs: ["admin", "member"], ...over });

describe("reading the repo's login", () => {
  it("names the env a file reads, and the hosts of the URLs it names, never a value", () => {
    expect(envNamesRead('const a = process.env.E2E_PASSWORD; const { E2E_USER, OTHER_ONE: x } = process.env; ENV["SEED_TOKEN"]; os.environ.get("DJANGO_SU")').sort()).toEqual(["DJANGO_SU", "E2E_PASSWORD", "E2E_USER", "OTHER_ONE", "SEED_TOKEN"]);
    expect(urlHostsIn('// see https://docs.example.com/x\nawait page.goto("https://staging.customer.example/login"); const logo = "https://cdn.example.com/a.png"; const ns = "http://www.w3.org/2000/svg"')).toEqual(["staging.customer.example"]);
  });
  it("reads literal email and password pairs of a seed, with the role words of that record only", () => {
    const found = seedCredentialsIn(SEED, ["admin", "member"]);
    expect(found.map((item) => item.email)).toEqual(["admin@example.test", "member@example.test"]);
    expect(found[0]?.hints).toEqual(["admin"]);
    expect(found[1]?.hints).toEqual(["member"]);
    expect(seedCredentialFor(found, "admin")?.password).toBe("dev-password-admin");
    expect(seedCredentialFor(found, "member")?.password).toBe("dev-password-member");
    expect(seedCredentialFor(found, "owner")).toBeUndefined();
  });
  it("reads a Rails seed", () => {
    const rb = `User.create!(email: "root@example.test", password: "changeme123", admin: true)\nUser.create!(email: "guest@example.test", password: "changeme456")`;
    const found = seedCredentialsIn(rb, ["admin", "member"]);
    expect(found).toHaveLength(2);
    expect(found[0]?.hints).toEqual(["admin"]);
  });
});

describe("planning the repo's login", () => {
  it("plans the seed: its own script, and the credentials its file holds", () => {
    const planned = planRepoLogin(input());
    expect(planned).toMatchObject({ ok: true, plan: { kind: "seed", command: "npm run db:seed" } });
  });
  it("plans a Prisma seed and a Rails seed by their commands", () => {
    expect(planRepoLogin(input({ files: { "package.json": JSON.stringify({ prisma: { seed: "ts-node prisma/seed.ts" } }), "prisma/seed.ts": SEED } }))).toMatchObject({ ok: true, plan: { command: "npx prisma db seed" } });
    expect(planRepoLogin(input({ files: { "db/seeds.rb": 'User.create!(email: "admin@example.test", password: "changeme123", admin: true)' } }))).toMatchObject({ ok: true, plan: { command: "bin/rails db:seed" } });
  });
  it("plans a Playwright setup project, with the storage state files it writes", () => {
    const planned = planRepoLogin(input({ files: { "playwright.config.ts": CONFIG.replace('use: { baseURL: "http://localhost:3000" }', "use: {}"), "tests/auth.setup.ts": SETUP.replace('"admin@example.test"', '"admin@example.test"') } }));
    expect(planned).toMatchObject({ ok: true, plan: { kind: "playwright_setup", command: "npx playwright test --project=setup", storageStates: ["playwright/.auth/admin.json"] } });
  });

  it("refuses a login that reads a CI secret from the environment (a Playwright setup with E2E_PASSWORD)", () => {
    const setup = SETUP.replace('"dev-password-admin"', "process.env.E2E_PASSWORD!");
    expect(planRepoLogin(input({ files: { "playwright.config.ts": CONFIG.replace('use: { baseURL: "http://localhost:3000" }', "use: {}"), "tests/auth.setup.ts": setup } }))).toEqual({ ok: false, reason: "ci_secret" });
  });
  it("refuses a seed that reads a token or an API key, but not an env the run itself provides", () => {
    const withSecret = `${SEED}\nconst key = process.env.SEED_ADMIN_TOKEN;`;
    expect(planRepoLogin(input({ files: { "package.json": PACKAGE, "seed.mjs": withSecret } }))).toEqual({ ok: false, reason: "ci_secret" });
    expect(planRepoLogin(input({ files: { "package.json": PACKAGE, "seed.mjs": withSecret }, runEnv: { PORT: "4317", SEED_ADMIN_TOKEN: "made-by-rovara-for-this-run" } }))).toMatchObject({ ok: true });
  });
  it("refuses an env that the profile says belongs to a person", () => {
    const text = `${SEED}\nconst x = process.env.WORKSPACE_HANDLE;`;
    expect(planRepoLogin(input({ auth: auth({ env: [{ name: "WORKSPACE_HANDLE", kind: "person" }] }), files: { "package.json": PACKAGE, "seed.mjs": text } }))).toEqual({ ok: false, reason: "ci_secret" });
  });
  it("refuses a login whose base URL is not the local app (a Playwright config or a setup that opens a staging site)", () => {
    const staging = CONFIG.replace("http://localhost:3000", "https://staging.customer.example");
    expect(planRepoLogin(input({ files: { "playwright.config.ts": staging, "tests/auth.setup.ts": SETUP } }))).toEqual({ ok: false, reason: "non_local_url" });
    expect(planRepoLogin(input({ files: { "package.json": PACKAGE, "seed.mjs": `${SEED}\nawait fetch("https://api.customer.example/users");` } }))).toEqual({ ok: false, reason: "non_local_url" });
  });
  it("refuses a run whose own env points outside the run's network, and allows the loopback and the app", () => {
    expect(planRepoLogin(input({ runEnv: { PORT: "4317", API_URL: "https://api.customer.example" } }))).toEqual({ ok: false, reason: "non_local_url" });
    expect(planRepoLogin(input({ runEnv: { PORT: "4317", API_URL: "http://app:4317", DATABASE_URL: "postgres://db:5432/app" }, serviceHosts: ["db"] }))).toMatchObject({ ok: true });
  });
  it("refuses a hosted sign-in, an app with no repo login of the kind, and a seed with no credentials in it", () => {
    expect(planRepoLogin(input({ auth: auth({ sessionKind: "hosted", provider: "clerk" }) }))).toEqual({ ok: false, reason: "hosted" });
    expect(planRepoLogin(input({ auth: auth({ repoLogin: [] }) }))).toEqual({ ok: false, reason: "no_repo_login" });
    expect(planRepoLogin(input({ auth: undefined }))).toEqual({ ok: false, reason: "no_repo_login" });
    expect(planRepoLogin(input({ files: { "package.json": PACKAGE, "seed.mjs": "await db.insert(users).values(makeUsers());" } }))).toEqual({ ok: false, reason: "no_credentials" });
  });
});

// ---- the whole check in a real Chromium

const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipe: SignedInRecipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a",
  form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" }, roles, network: "internal", egress: "none",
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

async function runOnce(planInput: RepoLoginInput, seedExit = 0) {
  const material = createSignedInRunMaterial(recipe);
  const dir = await mkdtemp(join(tmpdir(), "signed-in-repo-login-"));
  roots.push(dir);
  const port = await freePort();
  const origin = `http://127.0.0.1:${String(port)}`;
  let dataDir = dir;
  const appEnv = { ...signedInAppEnv(recipe, material, port), MAILER: "console", MAIL_OUT: join(dir, "stdout.log") };
  const apps = new Map<string, ProjectApp>();
  const commands: string[] = [];
  const secrets = createSignedInSecrets(material);
  const planResult = planRepoLogin({ ...planInput, runEnv: appEnv });
  const { repoLogin, record } = createRepoLogin({
    planResult, runEnv: appEnv, form: recipe.form!,
    // The sandbox's runner: the repo's `npm run db:seed` is the fixture's own seed script, run with exactly the run's env and the side's data dir.
    run: async ({ command }) => {
      commands.push(command);
      if (seedExit !== 0) return { exitCode: seedExit };
      try { await run("node ../seed.mjs", { cwd: join(FIXTURE, "base"), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", DATA_DIR: dataDir } }); return { exitCode: 0 }; } catch { return { exitCode: 1 }; }
    },
  });
  const driver = createChromiumSignedInDriver({
    browser: browser!, origin, repoLogin, accounts: material.accounts,
    app: {
      async start(side, env) {
        dataDir = join(dir, side);
        await mkdir(dataDir, { recursive: true });
        const started = await startProjectApp({
          command: `exec "${process.execPath}" ../server.mjs > "$MAIL_OUT" 2>&1`, cwd: join(FIXTURE, side === "base" ? "base" : "candidate"), port, readyPath: "/health", timeoutMs: 15_000,
          env: { ...env, DATA_DIR: dataDir, PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        });
        if (started.status === "ready") apps.set(side, started.app);
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
  const result = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv, secrets, driver });
  return { result, record, commands, secrets, planResult };
}

describe.skipIf(skipWithoutChromium)("path a in a real Chromium: the repo's own seed", () => {
  it("runs the seed in the sandbox on each side and proves it with the seed's own admin and member", async () => {
    const { result, record, commands, secrets } = await runOnce(input());
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(result.output.sides?.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(result.output.sides?.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(result.output.sides?.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    // The seed ran once on each side (not once per role), and the record holds its command and its end.
    expect(commands).toEqual(["npm run db:seed", "npm run db:seed"]);
    expect(record.entries()).toEqual([{ side: "base", kind: "seed", command: "npm run db:seed", exitCode: 0 }, { side: "candidate", kind: "seed", command: "npm run db:seed", exitCode: 0 }]);
    // The seed's own password was told to the register before it was typed, so that nothing the run writes can carry it.
    expect(secrets.scan(Buffer.from("dev-password-admin"))).toBe(true);
    expect(Buffer.from(JSON.stringify(result)).includes("dev-password-admin")).toBe(false);
  }, 120_000);

  it("says couldn't check when the seed does not end well", async () => {
    const { result } = await runOnce(input(), 1);
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  }, 120_000);

  it("says couldn't check, and runs nothing, for a login that reads a CI secret", async () => {
    const { result, commands, planResult } = await runOnce(input({ files: { "package.json": PACKAGE, "seed.mjs": `${SEED}\nconst password = process.env.E2E_ADMIN_PASSWORD;` } }));
    expect(planResult).toEqual({ ok: false, reason: "ci_secret" });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
    expect(commands).toEqual([]);
  }, 120_000);

  it("says couldn't check, and runs nothing, for a login whose URL is not the local app", async () => {
    const { result, commands, planResult } = await runOnce(input({ files: { "package.json": PACKAGE, "seed.mjs": `${SEED}\nawait fetch("https://staging.customer.example/api/seed");` } }));
    expect(planResult).toEqual({ ok: false, reason: "non_local_url" });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
    expect(commands).toEqual([]);
  }, 120_000);
});

describe.skipIf(skipWithoutChromium)("path a in a real Chromium: a Playwright storage state", () => {
  it("puts the cookies of the app's own host into the context and drops the rest", async () => {
    const { loadStorageState } = await import("../../packages/verifier/src/executor/signed-in-repo-login.js");
    const context = await browser!.newContext();
    const page = await context.newPage();
    const state = JSON.stringify({ cookies: [
      { name: "sid", value: "value-of-the-app", domain: "localhost", path: "/", httpOnly: true },
      { name: "other", value: "value-of-another-site", domain: "staging.customer.example", path: "/" },
    ], origins: [] });
    expect(await loadStorageState(context, page, "http://127.0.0.1:4317", state)).toBe(true);
    expect((await context.cookies("http://127.0.0.1:4317")).map((cookie) => cookie.name)).toEqual(["sid"]);
    expect(await loadStorageState(context, page, "http://127.0.0.1:4317", JSON.stringify({ cookies: [{ name: "x", value: "y", domain: "staging.customer.example" }], origins: [] }))).toBe(false);
    await context.close();
  });
});

