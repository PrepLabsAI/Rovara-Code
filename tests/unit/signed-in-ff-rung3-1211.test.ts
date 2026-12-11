// FF rung 3 (FABLE-E2E-REVIEW-1211 2.7 and 3.10): the signed-in security and correctness fixes, without a browser. The browser-only ones (the signed-in marker, rung 2's guards, the sign-up link) are in
// signed-in-ff-rung3-chromium-1211.test.ts.
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_SIGN_IN, E2E_ACCOUNTS_FILE_SEED_PROFILE, HOSTED_SIGN_IN_PROVIDERS, SIGNED_IN_WORDS, SignedInRecipeSchema, SignedInRunOutputSchema, signedInProvenBy, signedInSentenceOf,
  type SignedInAssertionResult, type SignedInPageAssertion, type SignedInRecipe, type SignedInRoleCheck, type AuthFacts,
} from "@agentx/contracts";
import { runSignedInCheck, type SignedInDriver } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { createNodeSandboxRunner, createSignedInMinter, signedInMinterFor, sweepStaleSignedInHelpers, type SandboxRunner } from "../../packages/verifier/src/executor/signed-in-minters.js";
import { createRepoLogin, readCheckoutFile, type RepoLoginPlanResult } from "../../packages/verifier/src/executor/signed-in-repo-login.js";
import { buildSignedInHooks } from "../../packages/verifier/src/host/signed-in-host-hooks.js";
import { buildSignedInRecipe, runSignedInOnHost, STAND_IN_SESSION_PROVIDERS } from "../../packages/verifier/src/host/signed-in-host-run.js";
import { runHostedSignedInCheck } from "../../packages/verifier/src/host/signed-in-hosted-auth.js";
import { prepareStandIn } from "../../packages/verifier/src/hosted-auth/standin-slot.js";
import { HOSTED_PROVIDER_IDS } from "../../packages/verifier/src/hosted-auth/standin-contract.js";
import { standInProviderFor } from "../../packages/verifier/src/hosted-auth/standin-registry.js";
import type { DockerCli } from "../../packages/verifier/src/host/docker-application-host.js";

const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipeOf = (over: Record<string, unknown> = {}): SignedInRecipe => SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a", form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" },
  roles, network: "internal", egress: "none", ...over,
});
const exportButton = { role: "button", name: "Export CSV" } as const;
const assertions: SignedInPageAssertion[] = [
  { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton }, { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
  { id: "pc2.1", route: "/orders", kind: "visible", by: { role: "heading", name: "Orders" } }, { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
];
const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", negative: "pc1.2" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
const CLAIM = 'Admins see an "Export CSV" button on the orders page and members do not.';
const auth = (over: Partial<AuthFacts> = {}): AuthFacts => ({ library: "jsonwebtoken", stack: "express", sessionKind: "jwt", secretEnv: "SESSION_SECRET", env: [], signUp: false, repoLogin: [], confirmed: false, ...over });

const roots: string[] = [];
const tmp = async (): Promise<string> => { const dir = await mkdtemp(join(tmpdir(), "ff-rung3-")); roots.push(dir); return dir; };
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

/** A runner that fails the test if anything at all is asked of it. */
const forbiddenRunner = (): SandboxRunner => {
  const no = () => { throw new Error("the sandbox runner must not be used"); };
  return { ensureDir: no, writeFile: no, removeFile: no, removeEmptyDir: no, listDir: no, readTextIfExists: no, run: no };
};

describe("1. the minted-session helper runs only in the sandbox the caller gives", () => {
  it("has no default runner: the minter, the factory and the sweep all need one", async () => {
    const secrets = createSignedInSecrets({ signingSecret: "s".repeat(32), accounts: [] });
    // @ts-expect-error the runner is a required argument
    expect(() => createSignedInMinter({ stack: "express-jwt", cwd: "/x", secrets, appEnv: {} })).toThrow(/sandbox runner/u);
    // @ts-expect-error the runner is a required argument
    expect(() => signedInMinterFor({ library: "jsonwebtoken", stack: "express", sessionKind: "jwt" }, { cwd: "/x", secrets, appEnv: {} })).toThrow(/sandbox runner/u);
    // @ts-expect-error the runner is a required argument
    await expect(sweepStaleSignedInHelpers({ cwd: "/x" })).rejects.toThrow();
  });

  it("without a runner the host builds no minter and sweeps nothing, so path c reads as unavailable", async () => {
    const recipe = recipeOf({ sessionPath: "c", form: undefined, secretEnv: "SESSION_SECRET", sessionCookieName: "app_session" });
    const material = createSignedInRunMaterial(recipe);
    const hooks = buildSignedInHooks({ recipe, auth: auth(), secrets: createSignedInSecrets(material), appEnv: {}, cwd: await tmp() });
    expect(hooks.minter).toBeUndefined();
    await expect(hooks.housekeeping()).resolves.toBeUndefined();
  });

  it("runSignedInOnHost ends path c as couldn't check when the caller gives no runner, before any driver is made, and runs nothing on this machine", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "package.json"), "{}");
    const execFileSpy = vi.fn();
    const result = await runSignedInOnHost({
      app: { state: "verified", source: "run", value: { start: "node server.mjs", port: 4317, health: "/health", pages: ["/orders"], services: [], env: [] }, auth: auth() } as never,
      roles, assertions, roleChecks, claimText: CLAIM, checkoutDir: dir, startedServices: [], sessionCookieName: "app_session", port: 4317, runId: "run-1", signal: new AbortController().signal,
      makeDriver: () => { execFileSpy(); throw new Error("no driver is made without a sandbox runner"); },
    });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(createNodeSandboxRunner).toBeTypeOf("function"); // still exported, for code that already runs inside the sandbox; nothing defaults to it
  });
});

describe("5. an abort still sweeps the helpers", () => {
  const driver = (over: Partial<SignedInDriver<string>> = {}): SignedInDriver<string> => ({
    startApp: async () => "ready", stopApp: async () => undefined, egressAttempts: () => 0, blockedBrowserRequests: () => 0,
    signIn: async () => ({ status: "ok", session: "s", issued: [] }), evaluate: async () => "pass" as SignedInAssertionResult, closeSession: async () => undefined, ...over,
  });
  const input = (over: Record<string, unknown>) => {
    const recipe = recipeOf();
    const material = createSignedInRunMaterial(recipe);
    return { recipe, assertions, roleChecks, claimText: CLAIM, appEnv: {}, secrets: createSignedInSecrets(material), driver: driver(), ...over } as Parameters<typeof runSignedInCheck<string>>[0];
  };

  it("sweeps again when the run is aborted between sign-ins, and the abort still reaches the caller", async () => {
    const controller = new AbortController();
    const housekeeping = vi.fn(async () => undefined);
    const run = runSignedInCheck(input({ signal: controller.signal, housekeeping, driver: driver({ signIn: async () => { controller.abort(); return { status: "ok", session: "s", issued: [] }; } }) }));
    await expect(run).rejects.toThrow();
    // Once before anything starts, once after the abort.
    expect(housekeeping).toHaveBeenCalledTimes(2);
  });

  it("a sweep that fails during an abort does not hide the abort", async () => {
    const controller = new AbortController();
    let calls = 0;
    const housekeeping = async () => { calls += 1; if (calls > 1) throw new Error("cannot remove"); };
    await expect(runSignedInCheck(input({ signal: controller.signal, housekeeping, driver: driver({ signIn: async () => { controller.abort(); return { status: "failed" }; } }) }))).rejects.toThrow();
  });

  it("sweeps exactly twice on a normal run, and a failing final sweep is couldn't check", async () => {
    const ok = vi.fn(async () => undefined);
    await runSignedInCheck(input({ housekeeping: ok }));
    expect(ok).toHaveBeenCalledTimes(2);
    let n = 0;
    const result = await runSignedInCheck(input({ housekeeping: async () => { n += 1; if (n === 2) throw new Error("stuck"); } }));
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
  });
});

describe("4. the stand-in mark is data", () => {
  it("every result of a run carries signIn, and the stand-in's words come from it", async () => {
    const recipe = recipeOf();
    const material = createSignedInRunMaterial(recipe);
    const refused = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv: { DATABASE_URL: "postgres://db.example.com/app" }, secrets: createSignedInSecrets(material),
      driver: {} as SignedInDriver<string>, signIn: { by: "standin", provider: "auth0" } });
    expect(refused.output.signIn).toEqual({ by: "standin", provider: "auth0" });
    expect(SignedInRunOutputSchema.safeParse(refused.output).success).toBe(true);
    expect(SignedInRunOutputSchema.safeParse({ ...refused.output, signIn: { by: "standin" } }).success).toBe(false);
    expect(SignedInRunOutputSchema.safeParse({ ...refused.output, signIn: undefined }).success).toBe(false);
  });

  it("the sentence of a proven result names the stand-in only when the mark says so", () => {
    expect(signedInSentenceOf("proven", APP_SIGN_IN)).toBe(SIGNED_IN_WORDS.proven);
    for (const provider of HOSTED_SIGN_IN_PROVIDERS) {
      const words = signedInSentenceOf("proven", { by: "standin", provider });
      expect(words).toContain("Rovara sandbox stand-in");
      expect(words).toContain("not the real");
      expect(words).not.toContain("Signed in with accounts Rovara made");
    }
    expect(signedInSentenceOf("sign_in_failed", { by: "standin", provider: "clerk" })).toBe(SIGNED_IN_WORDS.sign_in_failed);
    expect(signedInProvenBy({ by: "standin", provider: "clerk" })).toBe("browser-signed-in-standin");
    expect(signedInProvenBy(APP_SIGN_IN)).toBe("browser-signed-in");
    expect([...HOSTED_PROVIDER_IDS]).toEqual([...HOSTED_SIGN_IN_PROVIDERS]);
  });
});

describe("6 and 7. the slot's files, and a failure to register issued tokens", () => {
  /** A docker that "starts" the stand-in: it writes the ready file and records the modes the run's files have at that moment. */
  function slotDocker(options: { issuedAsDirectory?: boolean } = {}) {
    const seen: { files: Record<string, number>; dirs: Record<string, number> } = { files: {}, dirs: {} };
    const docker: DockerCli = {
      async run(args) {
        if (args[0] === "run") {
          const mount = (suffix: string) => args.find((value) => value.endsWith(suffix))!.slice(0, -suffix.length);
          const config = mount(":/standin/config.json:ro");
          const dir = join(config, "..");
          seen.dirs["standin"] = statSync(dir).mode & 0o777; seen.dirs["out"] = statSync(join(dir, "out")).mode & 0o777;
          for (const name of ["config.json", "app.env", "build.env", "ca.pem"]) if (existsSync(join(dir, name))) seen.files[name] = statSync(join(dir, name)).mode & 0o777;
          if (existsSync(join(dir, "tls"))) { seen.dirs["tls"] = statSync(join(dir, "tls")).mode & 0o777; for (const name of ["leaf.pem", "leaf.key"]) seen.files[`tls/${name}`] = statSync(join(dir, "tls", name)).mode & 0o777; }
          writeFileSync(join(dir, "out", "supabase.ready"), "");
          if (options.issuedAsDirectory === true) await mkdir(join(dir, "out", "supabase.issued"));
          return { code: 0, stdout: "id", stderr: "" };
        }
        return { code: 0, stdout: args.includes("{{.State.Status}}") ? "running" : "running 127.0.0.1", stderr: "" };
      },
    };
    return { docker, seen };
  }
  const slotInput = async (docker: DockerCli) => ({ provider: standInProviderFor("supabase")!, planInput: { runId: "run-s", accounts: [{ accountId: "admin", roleRef: "admin", email: "a@example.test", password: "pw-aaaaaaaaaaaaaaaa" }], envNames: ["SUPABASE_URL", "SUPABASE_ANON_KEY"], appOrigin: "http://app:4317" },
    docker, runDir: await tmp(), executorImage: "x", network: "n", labelArgs: [], register: () => undefined });

  it("writes the config, the env files and the folders owner-only: 0600 in 0700", async () => {
    const { docker, seen } = slotDocker();
    const prepared = await prepareStandIn(await slotInput(docker));
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    expect(seen.files["config.json"]).toBe(0o600);
    expect(seen.files["app.env"]).toBe(0o600);
    expect(seen.files["build.env"]).toBe(0o600);
    for (const mode of [...Object.values(seen.files), ...Object.values(seen.dirs)]) expect(mode & 0o077, "no group or other access").toBe(0);
    expect(seen.dirs["standin"]).toBe(0o700);
    expect(seen.dirs["out"]).toBe(0o700);
    await prepared.standIn.stop(new AbortController().signal);
  });

  it("the container user is the image's `node` unless the host names its own", async () => {
    const calls: string[][] = [];
    const { docker } = slotDocker();
    const spy: DockerCli = { run: async (args, options) => { calls.push(args); return docker.run(args, options); } };
    const base = await slotInput(spy);
    const prepared = await prepareStandIn({ ...base, runAsUser: "1234:1234" });
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    const run = calls.find((args) => args[0] === "run")!;
    expect(run[run.indexOf("--user") + 1]).toBe("1234:1234");
    await prepared.standIn.stop(new AbortController().signal);
  });

  it("an issued-credentials file that cannot be read rejects registerIssued and is reported by stop; no file is nothing issued", async () => {
    const bad = slotDocker({ issuedAsDirectory: true });
    const prepared = await prepareStandIn(await slotInput(bad.docker));
    if (!prepared.ok) throw new Error("not prepared");
    await prepared.standIn.start(new AbortController().signal);
    await expect(prepared.standIn.registerIssued()).rejects.toThrow();
    expect(await prepared.standIn.stop(new AbortController().signal)).toMatchObject({ issuedRegistered: false });

    const good = slotDocker();
    const fine = await prepareStandIn(await slotInput(good.docker));
    if (!fine.ok) throw new Error("not prepared");
    await fine.standIn.start(new AbortController().signal);
    await expect(fine.standIn.registerIssued()).resolves.toBe(0);
    expect(await fine.standIn.stop(new AbortController().signal)).toMatchObject({ issuedRegistered: true });
  });

  it("a hosted run whose issued credentials cannot be registered is couldn't check, never swallowed", async () => {
    const { docker } = slotDocker({ issuedAsDirectory: true });
    const recipe = recipeOf();
    const material = createSignedInRunMaterial(recipe);
    const runDir = await tmp();
    const result = await runHostedSignedInCheck({
      hosted: { provider: "supabase", envNames: ["SUPABASE_URL", "SUPABASE_ANON_KEY"] }, recipe, assertions, roleChecks, claimText: CLAIM, material, secrets: createSignedInSecrets(material),
      appEnv: { PORT: "4317" }, slot: { docker, runDir, executorImage: "x", network: "n", labelArgs: [] }, runId: "run-h", appOrigin: "http://app:4317", signal: AbortSignal.timeout(20_000),
      makeDriver: () => ({
        startApp: async () => "ready", stopApp: async () => undefined, egressAttempts: () => 0, blockedBrowserRequests: () => 0, signIn: async () => ({ status: "failed" }), evaluate: async () => "pass", closeSession: async () => undefined,
      }),
    });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "issued_not_registered" });
    // The mark says the sign-in was a stand-in's, on a "couldn't check" too.
    expect(result.output.signIn).toEqual({ by: "standin", provider: "supabase" });
    expect(existsSync(join(runDir, "standin"))).toBe(false);
  });
});

describe("9. path a reads the saved browser state from the checkout, and refuses paths outside it", () => {
  const state = JSON.stringify({ cookies: [{ name: "sid", value: "session-value-0123456789", domain: "127.0.0.1", path: "/", httpOnly: true }], origins: [] });

  it("readCheckoutFile reads inside the checkout and refuses `..`, absolute paths outside it, and links out of it", async () => {
    const checkout = await tmp();
    const outside = await tmp();
    await mkdir(join(checkout, "playwright/.auth"), { recursive: true });
    await writeFile(join(checkout, "playwright/.auth/admin.json"), state);
    await writeFile(join(outside, "host-secret.json"), "host file");
    await symlink(outside, join(checkout, "linked"));
    await symlink(join(outside, "host-secret.json"), join(checkout, "playwright/.auth/member.json"));
    expect(await readCheckoutFile(checkout, "playwright/.auth/admin.json")).toBe(state);
    expect(await readCheckoutFile(checkout, "./playwright/.auth/admin.json")).toBe(state);
    expect(await readCheckoutFile(checkout, "../" + outside.split("/").at(-1)! + "/host-secret.json")).toBeUndefined();
    expect(await readCheckoutFile(checkout, join(outside, "host-secret.json"))).toBeUndefined();
    expect(await readCheckoutFile(checkout, "linked/host-secret.json")).toBeUndefined();
    expect(await readCheckoutFile(checkout, "playwright/.auth/member.json")).toBeUndefined();
    expect(await readCheckoutFile(checkout, "playwright/.auth")).toBeUndefined();
    expect(await readCheckoutFile(checkout, "playwright/.auth/none.json")).toBeUndefined();
  });

  const planFor = (path: string): RepoLoginPlanResult => ({ ok: true, plan: { kind: "playwright_setup", command: "npx playwright test --project=setup", storageStates: [path] } });
  const loginFor = async (checkoutDir: string, path: string, role: string) => {
    const addCookies = vi.fn(async () => undefined);
    const { repoLogin } = createRepoLogin({ checkoutDir, planResult: planFor(path), runEnv: {}, run: async () => ({ exitCode: 0 }), form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" } });
    const done = await repoLogin({ side: "base", context: { addCookies } as never, page: {} as never, origin: "http://127.0.0.1:4317", recipe: recipeOf(), role: { profileId: role, roleRef: role, tenantRef: "tenant-a" } });
    return { done, addCookies };
  };

  it("loads the state the repo names from the checkout, not from the folder the process runs in", async () => {
    const checkout = await tmp();
    await mkdir(join(checkout, "auth"), { recursive: true });
    await writeFile(join(checkout, "auth/admin.json"), state);
    const { done, addCookies } = await loginFor(checkout, "auth/admin.json", "admin");
    expect(done.status).toBe("ok");
    expect(addCookies).toHaveBeenCalledTimes(1);
    expect(done.issued?.map((value) => value.value)).toContain("session-value-0123456789");
  });

  it("a state path that leaves the checkout reads nothing: the login did not work", async () => {
    const checkout = await tmp();
    const outside = await tmp();
    await writeFile(join(outside, "admin.json"), state);
    for (const path of [join(outside, "admin.json"), `../${outside.split("/").at(-1)!}/admin.json`]) {
      const { done, addCookies } = await loginFor(checkout, path, "admin");
      expect(done.status).toBe("failed");
      expect(addCookies).not.toHaveBeenCalled();
    }
    // And a path relative to the process folder is NOT found there: only the checkout counts.
    const here = await readdir(process.cwd());
    expect(here).toContain("package.json");
    const { done } = await loginFor(checkout, "package.json", "package");
    expect(done.status).toBe("failed");
    expect((await stat(checkout)).isDirectory()).toBe(true);
  });
});

describe("10. Auth0 and Clerk are reached through the stand-in's own session (path c)", () => {
  it("builds a path c recipe with no signing secret for a hosted session, and none for any other path", () => {
    const hosted = buildSignedInRecipe({ path: "c", auth: auth({ sessionKind: "hosted", provider: "auth0", secretEnv: undefined }), roles, hostedSession: true });
    expect(hosted).toMatchObject({ sessionPath: "c", hostedSession: true });
    expect(hosted?.secretEnv).toBeUndefined();
    expect(SignedInRecipeSchema.safeParse({ ...recipeOf(), hostedSession: true }).success).toBe(false);
    expect(SignedInRecipeSchema.safeParse({ ...recipeOf({ sessionPath: "c", form: undefined, hostedSession: true }) }).success).toBe(true);
    expect([...STAND_IN_SESSION_PROVIDERS]).toEqual(["auth0", "clerk"]);
  });

  it("the hosted run takes path c for Auth0 and Clerk and path a (the app's own form) for Supabase and Firebase", async () => {
    for (const [provider, path] of [["auth0", "c"], ["clerk", "c"], ["supabase", "a"], ["firebase", "a"]] as const) {
      const seen: string[] = [];
      const result = await runSignedInOnHost({
        app: { state: "verified", source: "run", value: { start: "node server.mjs", port: 4317, health: "/health", pages: ["/orders"], services: [], env: [] }, auth: auth({ library: provider, sessionKind: "hosted", provider, secretEnv: undefined }) } as never,
        roles, assertions, roleChecks, claimText: CLAIM, checkoutDir: await tmp(), startedServices: [], port: 4317, runId: "run-p", signal: AbortSignal.timeout(5_000), makeDriver: () => { throw new Error("hosted run builds its own driver"); },
        hosted: { slot: { docker: { run: async (args: readonly string[]) => { seen.push(args[0]!); return { code: 125, stdout: "", stderr: "no" }; } } as never, runDir: await tmp(), executorImage: "x", network: "n", labelArgs: [] }, appOrigin: "http://app:4317", makeDriver: () => { throw new Error("never started"); } },
      });
      // Nothing is proven; the run names the stand-in it asked for, and the recipe it built is the path's own.
      // (This profile names no address env, so a provider may also refuse the plan itself: either way nothing is proven.)
      expect(result.proof.status).toBe("couldnt_check");
      expect(["stand_in_failed", "recipe_refused"]).toContain(result.proof.reason);
      expect(result.output.sessionPath).toBe(path);
      expect(result.output.signIn).toEqual({ by: "standin", provider });
    }
  });
});

describe("the stand-in container's provider list is the contracts' (the mark of a result)", () => {
  it("is the same four services in the same order", () => {
    expect([...HOSTED_PROVIDER_IDS]).toEqual([...HOSTED_SIGN_IN_PROVIDERS]);
  });
});
