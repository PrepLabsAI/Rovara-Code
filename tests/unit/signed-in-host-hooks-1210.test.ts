// R3-2: the e2e host's wiring of the three session paths into `runSignedInCheck`, one run per path, in a real Chromium (a missing Chromium FAILS on CI): c through the host-built minter (R3-3), b through the host-built
// sign-up with the agent's role command and the mail source (R3-4), a through the host-built repo login, a seed (R3-5). Each run proves the change for the admin and not for the member, and the PROOF RECORD (`output.record`)
// holds what the sandbox ran. The path choice (c, then b, then a) and the cases where a path has no hook ("couldn't check") are checked without a browser.
import { createHmac } from "node:crypto";
import { exec } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_WORDS, SignedInRecipeSchema, SignedInRunOutputSchema, type AuthFacts, type SessionPath, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck } from "@agentx/contracts";
import { startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { runSignedInCheck } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createChromiumSignedInDriver } from "../../packages/verifier/src/executor/signed-in-chromium.js";
import type { SandboxRunner } from "../../packages/verifier/src/executor/signed-in-minters.js";
import { planRepoLogin } from "../../packages/verifier/src/executor/signed-in-repo-login.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { buildSignedInHooks, chooseSignedInPath, signUpCanSetRoles, type SignedInHookInput } from "../../packages/verifier/src/host/signed-in-host-hooks.js";
import { signedInAppEnv } from "../../packages/verifier/src/host/signed-in-host-plan.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

const run = promisify(exec);
chromiumMustBeInstalledOnCi();
const SIGNUP_APP = join(process.cwd(), "tests/fixtures/signed-in-signup-app");
const SESSION_APP = join(process.cwd(), "tests/fixtures/signed-in-app");
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});

const auth = (over: Partial<AuthFacts> = {}): AuthFacts => ({ library: "express-session", stack: "express", sessionKind: "memory", env: [], signUp: false, repoLogin: [], confirmed: false, ...over });
const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipeOf = (sessionPath: SessionPath): SignedInRecipe => SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath, roles, network: "internal", egress: "none",
  ...(sessionPath === "c" ? { secretEnv: "SESSION_SECRET", sessionCookieName: "app_session" } : { form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" } }),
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
const ROLE_COMMAND = "node ../set-role.mjs {{email}} {{role}}";

describe("which session path the host uses: c, then b, then a", () => {
  const recipe = recipeOf("b");
  const signUp = { roleCommands: { admin: ROLE_COMMAND }, runCommand: async () => ({ exitCode: 0 }) };
  it("takes c when the app's stack has a helper, even when it also has a sign-up and a repo login", () => {
    expect(chooseSignedInPath({ auth: auth({ sessionKind: "jwt", signUp: true }), recipe, signUp, repoLoginOk: true, seededAccounts: true })).toBe("c");
  });
  it("takes b when there is no helper, the app has its own sign-up and the roles can be set", () => {
    expect(chooseSignedInPath({ auth: auth({ signUp: true }), recipe, signUp, repoLoginOk: true, seededAccounts: true })).toBe("b");
  });
  it("falls to a when the sign-up cannot set the roles (no command and no runner), and has no path at all when nothing is left", () => {
    expect(chooseSignedInPath({ auth: auth({ signUp: true }), recipe, repoLoginOk: true, seededAccounts: false })).toBe("a");
    expect(chooseSignedInPath({ auth: auth({ signUp: true }), recipe, repoLoginOk: false, seededAccounts: false })).toBeUndefined();
    expect(chooseSignedInPath({ auth: undefined, recipe, repoLoginOk: false, seededAccounts: false })).toBeUndefined();
  });
  it("never takes a path for a hosted provider (its stand-in is a separate run)", () => {
    expect(chooseSignedInPath({ auth: auth({ sessionKind: "hosted", provider: "supabase", signUp: true }), recipe, signUp, repoLoginOk: true, seededAccounts: true })).toBeUndefined();
  });
  it("lets at most one role keep the app's default role, and needs the sandbox runner for any command", () => {
    expect(signUpCanSetRoles(recipe, signUp)).toBe(true);
    expect(signUpCanSetRoles(recipe, { roleCommands: { admin: ROLE_COMMAND } })).toBe(false);
    expect(signUpCanSetRoles(recipe, undefined)).toBe(false);
    expect(signUpCanSetRoles(recipe, { roleCommands: { admin: ROLE_COMMAND, member: "node ../set-role.mjs {{email}} member" }, runCommand: async () => ({ exitCode: 0 }) })).toBe(true);
  });
});

describe("a path with no hook is couldn't check, never a pass", () => {
  const fakeBrowser = { newContext: async () => { throw new Error("no browser is opened for a path with no hook"); } } as unknown as Browser;
  const unavailable = async (sessionPath: SessionPath, hooksOver: Partial<SignedInHookInput>) => {
    const recipe = recipeOf(sessionPath);
    const material = createSignedInRunMaterial(recipe);
    const secrets = createSignedInSecrets(material);
    const appEnv = signedInAppEnv(recipe, material, 4317);
    const hooks = buildSignedInHooks({ recipe, auth: auth({ signUp: true }), secrets, appEnv, cwd: tmpdir(), ...hooksOver });
    const driver = createChromiumSignedInDriver({ browser: fakeBrowser, origin: "http://app:4317", app: { start: async () => "ready", stop: async () => undefined }, accounts: material.accounts, signingSecret: material.signingSecret, ...hooks });
    return runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv, secrets, driver, record: hooks.record, housekeeping: hooks.housekeeping });
  };
  it("path b when the roles cannot be told apart (the host has no role command or runner for them)", async () => {
    const result = await unavailable("b", {});
    expect(result.proof).toEqual({ status: "couldnt_check", reason: "session_path_not_available", sentence: SIGNED_IN_WORDS.session_path_not_available });
  });
  it("path c for a stack with no helper", async () => {
    const result = await unavailable("c", { auth: auth({ sessionKind: "memory" }) });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
  });
  it("path a with a refused repo login", async () => {
    const planResult = planRepoLogin({ auth: auth({ repoLogin: ["seed"] }), files: {}, runEnv: {}, roleRefs: ["admin", "member"] });
    const result = await unavailable("a", { repoLogin: { planResult, run: async () => ({ exitCode: 0 }) } });
    expect(result.proof).toMatchObject({ status: "couldnt_check" });
  });
  it("path b and the hook's record is empty, and the output has none", async () => {
    const result = await unavailable("b", {});
    expect(result.output.record).toBeUndefined();
    expect(SignedInRunOutputSchema.safeParse(result.output).success).toBe(true);
  });
});

// ---- one run per path, in a real Chromium

let browser: Browser | undefined;
const roots: string[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });

type Wired = Readonly<{ app: string; recipe: SignedInRecipe; env?: (dir: string, secretsFile: string) => Record<string, string>; hooks: (input: { dir: string; port: number; side: () => string; material: ReturnType<typeof createSignedInRunMaterial>; secrets: ReturnType<typeof createSignedInSecrets>; appEnv: Record<string, string> }) => Partial<SignedInHookInput> & Pick<SignedInHookInput, "auth"> }>;

/** A free port can be taken between the probe and the app's bind on a busy machine: a run whose app did not start is tried once more on a fresh port, and no other result is retried. */
async function runWired(wired: Wired) {
  const first = await runWiredOnce(wired);
  return first.result.proof.reason === "app_did_not_start" ? runWiredOnce(wired) : first;
}

async function runWiredOnce(wired: Wired) {
  const material = createSignedInRunMaterial(wired.recipe);
  const secrets = createSignedInSecrets(material);
  const dir = await mkdtemp(join(tmpdir(), "signed-in-hooks-"));
  roots.push(dir);
  const accountsPath = join(dir, "rovara-accounts.json");
  await writeFile(accountsPath, JSON.stringify(material.accountsFile));
  const port = await freePort();
  const appEnv = { ...signedInAppEnv(wired.recipe, material, port), ROVARA_ACCOUNTS_FILE: accountsPath, MAILER: "console", MAIL_OUT: join(dir, "stdout.log") };
  let current = "base";
  const hooks = buildSignedInHooks({ recipe: wired.recipe, secrets, appEnv, cwd: dir, ...wired.hooks({ dir, port, side: () => current, material, secrets, appEnv }) });
  const apps = new Map<string, ProjectApp>();
  const driver = createChromiumSignedInDriver({
    browser: browser!, origin: `http://127.0.0.1:${String(port)}`, accounts: material.accounts, signingSecret: material.signingSecret, ...hooks,
    app: {
      async start(side, env) {
        current = side;
        await mkdir(join(dir, side), { recursive: true });
        const started = await startProjectApp({ command: `exec "${process.execPath}" ../server.mjs > "$MAIL_OUT" 2>&1`, cwd: join(wired.app, side === "base" ? "base" : "candidate"), port, readyPath: "/health", timeoutMs: 15_000, env: { ...env, DATA_DIR: join(dir, side), PATH: process.env["PATH"] ?? "/usr/bin:/bin" } });
        if (started.status === "ready") apps.set(side, started.app);
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
  const result = await runSignedInCheck({ recipe: wired.recipe, assertions, roleChecks, claimText: CLAIM, appEnv, secrets, driver, record: hooks.record, housekeeping: hooks.housekeeping });
  return { result, material, secrets };
}

const provenFor = (result: Awaited<ReturnType<typeof runWired>>["result"]) => {
  expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
  expect(result.output.sides?.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
  expect(result.output.sides?.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
  expect(result.output.sides?.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
  expect(SignedInRunOutputSchema.safeParse(result.output).success).toBe(true);
};

describe.skipIf(skipWithoutChromium)("each session path, wired by the host, through runSignedInCheck", () => {
  it("path c: the host-built minter signs the session in the sandbox; the cookie is registered and in no output", async () => {
    const written: string[] = [];
    // The sandbox, as the minter sees it: the helper's file is written and removed, and its one good line is the fixture app's own session cookie, signed with the secret the host put in the helper's env.
    const runner: SandboxRunner = {
      ensureDir: async () => undefined, writeFile: async (path) => { written.push(path); }, removeFile: async () => undefined, removeEmptyDir: async () => undefined, listDir: async () => [], readTextIfExists: async () => undefined,
      run: async ({ env }) => {
        const body = Buffer.from(JSON.stringify({ email: env["ROVARA_MINT_EMAIL"], role: env["ROVARA_MINT_ROLE"] })).toString("base64url");
        const mac = createHmac("sha256", env["SESSION_SECRET"] ?? "").update(body).digest("base64url");
        return { code: 0, timedOut: false, stdout: `ROVARA_MINT_OK ${JSON.stringify({ value: `${body}.${mac}` })}\n`, stderr: "" };
      },
    };
    const { result, secrets } = await runWired({ app: SESSION_APP, recipe: recipeOf("c"), hooks: () => ({ auth: auth({ library: "jsonwebtoken", sessionKind: "jwt" }), runner }) });
    provenFor(result);
    expect(written).toHaveLength(4);
    // The record says what each role was signed in as.
    expect(result.output.record?.grants).toEqual([{ profileId: "admin", label: "admin (role claim)" }, { profileId: "member", label: "member (role claim)" }]);
    expect(secrets.scan(Buffer.from(JSON.stringify(result)))).toBe(false);
  }, 120_000);

  it("path b: the host-built sign-up signs the roles up, sets the admin with the agent's command, reads the mail, and the record shows both", async () => {
    const { result, material, secrets } = await runWired({
      app: SIGNUP_APP, recipe: recipeOf("b"),
      hooks: ({ dir, side }) => ({
        auth: auth({ signUp: true }),
        signUp: {
          roleCommands: { admin: ROLE_COMMAND }, mail: { kind: "stdout", read: async () => readFile(join(dir, "stdout.log"), "utf8").catch(() => "") },
          runCommand: async (command) => { try { await run(command, { cwd: join(SIGNUP_APP, "base"), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", DATA_DIR: join(dir, side()) } }); return { exitCode: 0 }; } catch { return { exitCode: 1 }; } },
        },
      }),
    });
    provenFor(result);
    expect(result.output.record?.roleCommands).toEqual([
      { profileId: "admin", roleRef: "admin", text: ROLE_COMMAND, exitCode: 0 }, { profileId: "admin", roleRef: "admin", text: ROLE_COMMAND, exitCode: 0 },
    ]);
    expect(result.output.record?.mail).toHaveLength(4);
    expect(result.output.record?.mail.every((entry) => entry.kind === "stdout" && entry.confirmed)).toBe(true);
    const bytes = Buffer.from(JSON.stringify(result));
    expect(secrets.scan(bytes)).toBe(false);
    for (const account of material.accounts) { expect(bytes.includes(account.email)).toBe(false); expect(bytes.includes(account.password)).toBe(false); }
  }, 120_000);

  it("path a: the host-built repo login runs the repo's seed once per side, and the record shows its command and exit code", async () => {
    const seed = await readFile(join(SIGNUP_APP, "seed.mjs"), "utf8");
    const commands: string[] = [];
    const { result, secrets } = await runWired({
      app: SIGNUP_APP, recipe: recipeOf("a"),
      hooks: ({ dir, side, appEnv }) => {
        const planResult = planRepoLogin({ auth: auth({ repoLogin: ["seed"] }), files: { "package.json": JSON.stringify({ scripts: { "db:seed": "node seed.mjs" } }), "seed.mjs": seed }, runEnv: appEnv, roleRefs: ["admin", "member"] });
        return {
          auth: auth({ repoLogin: ["seed"] }),
          repoLogin: { planResult, run: async ({ command }) => { commands.push(command); try { await run("node ../seed.mjs", { cwd: join(SIGNUP_APP, "base"), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", DATA_DIR: join(dir, side()) } }); return { exitCode: 0 }; } catch { return { exitCode: 1 }; } } },
        };
      },
    });
    provenFor(result);
    expect(commands).toEqual(["npm run db:seed", "npm run db:seed"]);
    expect(result.output.record).toEqual({ roleCommands: [], mail: [], grants: [], repoLogin: [{ side: "base", kind: "seed", command: "npm run db:seed", exitCode: 0 }, { side: "candidate", kind: "seed", command: "npm run db:seed", exitCode: 0 }] });
    expect(secrets.scan(Buffer.from("dev-password-admin"))).toBe(true);
    expect(Buffer.from(JSON.stringify(result)).includes("dev-password-admin")).toBe(false);
  }, 120_000);
});
