// R3-2: signed-in page checks on the e2e host with no repo contract. The rule, the recipe, the run's secrets, the egress guard, the order of the run and the host's builders, with a fake driver (no browser). The real
// browser is in signed-in-check-chromium-1210.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_WORDS, SignedInExecutorPlanSchema, SignedInRecipeSchema, signedInProofOf, signedInRoleCheckIssues, signedInSessionPathFor,
  type SignedInAssertionResult, type SignedInPageAssertion, type SignedInProofInput, type SignedInRecipe, type SignedInRoleCheck, type SignedInSide,
} from "@agentx/contracts";
import { runSignedInCheck, type SignedInDriver, type SignedInSideName, type SignedInSignInResult } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createEgressGuard, externalEnvNames } from "../../packages/verifier/src/executor/signed-in-egress.js";
import { createSignedInRunMaterial, createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { buildSignedInExecutorPlan, signedInAppEnv } from "../../packages/verifier/src/host/signed-in-host-plan.js";

const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" }, { profileId: "member", roleRef: "member", tenantRef: "tenant-a" }];
const recipe = (over: Partial<SignedInRecipe> = {}): SignedInRecipe => SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a", secretEnv: "SESSION_SECRET",
  form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" }, roles, network: "internal", egress: "none", ...over,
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

const side = (admin: SignedInAssertionResult[], member: SignedInAssertionResult[], over: Partial<SignedInSide> = {}): SignedInSide => ({
  app: "ready", egressAttempts: 0, roles: {
    admin: { signIn: "ok", assertions: { "pc1.1": admin[0]!, "pc1.2": admin[1]! } }, member: { signIn: "ok", assertions: { "pc2.1": member[0]!, "pc2.2": member[1]! } } }, ...over,
});
/** Base: no button for anyone. Candidate: the button for the admin only. */
const BASE = side(["fail", "pass"], ["pass", "pass"]);
const CANDIDATE = side(["pass", "pass"], ["pass", "pass"]);
const proofOf = (over: Partial<SignedInProofInput> = {}) => signedInProofOf({ claimText: CLAIM, recipe: recipe(), assertions, roleChecks, base: BASE, candidate: CANDIDATE, ...over });

describe("signed-in recipe", () => {
  it("is derived from the profile and names no file of the customer's repo", () => {
    expect(recipe().origin).toBe("project-profile");
    for (const key of ["contractPath", "loginScript", "envFile", "repoContract", "storageState"]) expect(SignedInRecipeSchema.safeParse({ ...recipe(), [key]: "x" }).success, key).toBe(false);
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), origin: "repo" }).success).toBe(false);
  });
  it("keeps the internal network and no egress, as literals", () => {
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), network: "bridge" }).success).toBe(false);
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), egress: "gateway" }).success).toBe(false);
  });
  it("needs the form for a and b, and the secret env and cookie for c; refuses a secret env that is a process env", () => {
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), form: undefined }).success).toBe(false);
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), sessionPath: "c", form: undefined }).success).toBe(false);
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), sessionPath: "c", sessionCookieName: "app_session" }).success).toBe(true);
    for (const name of ["PATH", "NODE_OPTIONS", "HTTPS_PROXY", "LD_PRELOAD", "PORT"]) expect(SignedInRecipeSchema.safeParse({ ...recipe(), secretEnv: name }).success, name).toBe(false);
  });
  it("has two to four roles, each with its own account profile", () => {
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), roles: [roles[0]] }).success).toBe(false);
    expect(SignedInRecipeSchema.safeParse({ ...recipe(), roles: [roles[0], roles[0]] }).success).toBe(false);
  });
  it("maps what the auth scan found to a session path, and none for a hosted provider", () => {
    const facts = { hasSecretEnv: true, hasSignUp: true, hasSeededAccounts: true };
    expect(signedInSessionPathFor({ sessionKind: "jwt", ...facts })).toBe("c");
    expect(signedInSessionPathFor({ sessionKind: "memory", ...facts })).toBe("a");
    expect(signedInSessionPathFor({ sessionKind: "cookie-store", ...facts, hasSeededAccounts: false })).toBe("b");
    expect(signedInSessionPathFor({ sessionKind: "hosted", ...facts })).toBeNull();
    expect(signedInSessionPathFor({ sessionKind: "memory", hasSecretEnv: false, hasSignUp: false, hasSeededAccounts: false })).toBeNull();
  });
});

describe("one positive and one negative assertion per role", () => {
  it("accepts the shape and names each problem otherwise", () => {
    expect(signedInRoleCheckIssues(recipe(), roleChecks, assertions)).toEqual([]);
    expect(signedInRoleCheckIssues(recipe(), roleChecks.slice(0, 1), assertions).join(" ")).toContain("role member has exactly one positive and one negative");
    expect(signedInRoleCheckIssues(recipe(), [{ profileId: "admin", positive: "pc1.2", negative: "pc1.1" }, roleChecks[1]!], assertions).join(" ")).toContain("the positive assertion is a visible or text assertion");
    expect(signedInRoleCheckIssues(recipe(), [{ profileId: "admin", positive: "pc1.1", negative: "pc1.1" }, roleChecks[1]!], assertions).join(" ")).toContain("the negative assertion is a hidden assertion");
    expect(signedInRoleCheckIssues(recipe(), roleChecks, [...assertions, { id: "pc3.1", route: "/", kind: "visible", by: { text: "Extra" } }]).join(" ")).toContain("pc3.1 is not a role's");
  });
});

describe("the proof rule: admin sees it, member does not, base against change", () => {
  it("is proven when the positive fails on the base and every assertion passes on the change", () => {
    const proof = proofOf();
    expect(proof).toEqual({ status: "proven", reason: "proven", sentence: SIGNED_IN_WORDS.proven });
    expect(proof.sentence).toContain("Not your live site");
  });
  it("is not proven when the button also shows to the member on the change (control A: leak to everyone)", () => {
    const proof = proofOf({ candidate: side(["pass", "pass"], ["pass", "fail"]) });
    expect(proof).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
  });
  it("is not proven when the base already passes (control B: already true)", () => {
    const proof = proofOf({ base: side(["pass", "pass"], ["pass", "fail"]) });
    expect(proof).toMatchObject({ status: "not_proven", reason: "passes_without_the_change" });
  });
  it("never proves from a negative alone", () => {
    const proof = proofOf({ base: side(["pass", "pass"], ["pass", "pass"]) });
    expect(proof.status).toBe("not_proven");
  });
  it("reads a sign-in that failed, on the base or the change, as couldn't check and never a failed positive that proves", () => {
    const failedBase = proofOf({ base: side(["fail", "pass"], ["pass", "pass"], { roles: { admin: { signIn: "failed", assertions: {} }, member: BASE.roles["member"]! } }) });
    expect(failedBase).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
    const failedCandidate = proofOf({ candidate: side(["pass", "pass"], ["pass", "pass"], { roles: { admin: CANDIDATE.roles["admin"]!, member: { signIn: "failed", assertions: {} } } }) });
    expect(failedCandidate).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
    expect(proofOf({ base: side(["fail", "pass"], ["pass", "pass"], { roles: {} }) })).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
  });
  it("is couldn't check for an app that did not start, an assertion with no verdict and an attempted egress", () => {
    expect(proofOf({ base: { ...BASE, app: "app_did_not_start" } })).toMatchObject({ status: "couldnt_check", reason: "app_did_not_start" });
    expect(proofOf({ candidate: { ...CANDIDATE, app: "time_limit" } })).toMatchObject({ status: "couldnt_check", reason: "app_did_not_start" });
    expect(proofOf({ candidate: side(["pass", "pass"], ["not_run", "pass"]) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
    expect(proofOf({ base: side(["not_run", "pass"], ["pass", "pass"]) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
    expect(proofOf({ candidate: { ...CANDIDATE, egressAttempts: 1 } })).toMatchObject({ status: "couldnt_check", reason: "egress_attempted" });
  });
  it("needs the failing positive to name what the requirement names, and a role that must not see it", () => {
    expect(proofOf({ claimText: "Admins can download orders." })).toMatchObject({ status: "not_proven", reason: "test_does_not_name_it" });
    expect(proofOf({ claimText: 'Admins see an "Export PDF" button.' })).toMatchObject({ status: "not_proven", reason: "test_does_not_name_it" });
    const noContrast = assertions.map((assertion) => (assertion.id === "pc2.2" ? { ...assertion, by: { text: "Billing" } } : assertion));
    expect(proofOf({ assertions: noContrast })).toMatchObject({ status: "not_proven", reason: "no_role_contrast" });
  });
  it("refuses a malformed set of role checks before it reads a verdict", () => {
    expect(proofOf({ roleChecks: roleChecks.slice(0, 1) })).toMatchObject({ status: "couldnt_check", reason: "recipe_refused" });
  });
});

describe("the run's secrets", () => {
  it("makes accounts with random passwords and one signing secret per run, and registers them", () => {
    const one = createSignedInRunMaterial(recipe());
    const two = createSignedInRunMaterial(recipe());
    expect(one.accounts).toHaveLength(2);
    expect(one.accounts[0]!.email).toMatch(/^rovara-admin-[0-9a-f]{6}@example\.test$/u);
    expect(one.accounts[0]!.password).toMatch(/^[A-Za-z0-9_-]{32}$/u);
    expect(one.accounts[0]!.password).not.toBe(two.accounts[0]!.password);
    expect(one.signingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(one.signingSecret).not.toBe(two.signingSecret);
    expect(one.accountsFile.accounts[0]).toMatchObject({ profileId: "admin", roleRef: "admin", tenantRef: "tenant-a" });
    const secrets = createSignedInSecrets(one);
    for (const value of [one.signingSecret!, one.accounts[0]!.password, one.accounts[1]!.email]) {
      expect(secrets.scan(Buffer.from(value))).toBe(true);
      expect(secrets.scan(Buffer.from(Buffer.from(value).toString("base64")))).toBe(true);
      expect(secrets.scan(Buffer.from(encodeURIComponent(value)))).toBe(true);
    }
    expect(secrets.scan(Buffer.from("an ordinary line with Export CSV in it"))).toBe(false);
  });
  it("tells the register every value a session path issues or mints", () => {
    const material = createSignedInRunMaterial(recipe());
    const secrets = createSignedInSecrets(material);
    const minted = "minted-cookie-value-0123456789abcdef";
    const appCookie = "AppCookie_ZyXwVuTsRqPoNmLk_0123456789";
    secrets.registerIssued([{ kind: "cookie", name: "app_session", value: minted, httpOnly: true, minted: true }, { kind: "cookie", name: "sid", value: appCookie, httpOnly: true, minted: false },
      { kind: "storage", name: "access_token", value: "opaque_storage_token_Qw9ErTyUiOp_0123456789" }]);
    expect(secrets.scan(Buffer.from(`row ${minted}`))).toBe(true);
    expect(secrets.scan(Buffer.from(appCookie))).toBe(true);
    expect(secrets.redact(`cookie=${minted}`)).not.toContain(minted);
    expect(secrets.scan(Buffer.from("opaque_storage_token_Qw9ErTyUiOp_0123456789"))).toBe(true);
  });
});

describe("no egress during the signed-in run", () => {
  it("lets the browser load only the app's own origin, and counts and blocks the rest", () => {
    const guard = createEgressGuard("http://app:4317");
    expect(guard.allows("http://app:4317/orders?x=1")).toBe(true);
    expect(guard.allows("data:text/plain,hello")).toBe(true);
    expect(guard.allows("about:blank")).toBe(true);
    expect(guard.blocked()).toBe(0);
    for (const url of ["https://abc.supabase.co/auth/v1/user", "http://app:4318/", "http://app.evil.test:4317/", "https://app:4317/", "http://169.254.169.254/latest/meta-data/", "ws://app:4317/socket", "not a url"]) expect(guard.allows(url), url).toBe(false);
    expect(guard.blocked()).toBe(7);
    expect(() => createEgressGuard("ftp://app")).toThrow();
  });
  it("names the env entries that point outside the run's network, never their values", () => {
    const env = { PORT: "4317", ROVARA_ACCOUNTS_FILE: "/app/.owned/rovara-accounts.json", SESSION_SECRET: "abc", DATABASE_URL: "postgres://db:5432/app", SUPABASE_URL: "https://abc.supabase.co", AUTH0_ISSUER_BASE_URL: "https://tenant.auth0.com/",
      LOCAL_API: "http://127.0.0.1:9000/x", SELF: "http://app:4317", HOST_PORT: "mailer.example.com:587" };
    expect(externalEnvNames(env)).toEqual(["AUTH0_ISSUER_BASE_URL", "DATABASE_URL", "HOST_PORT", "SUPABASE_URL"]);
    expect(externalEnvNames(env, ["db"])).toEqual(["AUTH0_ISSUER_BASE_URL", "HOST_PORT", "SUPABASE_URL"]);
  });
});

// ---- the order of the run, with a fake app

type FakeOptions = {
  /** What each role sees, per side. */
  sees?: Record<SignedInSideName, Record<string, string[]>>;
  signIn?: (side: SignedInSideName, profileId: string) => SignedInSignInResult<string> | Promise<SignedInSignInResult<string>>;
  start?: (side: SignedInSideName) => "ready" | "app_did_not_start" | "time_limit";
  egress?: Record<SignedInSideName, number>;
  blocked?: number;
};
function fakeDriver(options: FakeOptions = {}) {
  const sees = options.sees ?? { base: { admin: ["Orders"], member: ["Orders"] }, candidate: { admin: ["Orders", "Export CSV"], member: ["Orders"] } };
  const calls: string[] = [];
  const driver: SignedInDriver<string> = {
    async startApp(next, env) { calls.push(`start:${next}:${Object.keys(env).sort().join(",")}`); return options.start?.(next) ?? "ready"; },
    async stopApp(next) { calls.push(`stop:${next}`); },
    egressAttempts: (next) => options.egress?.[next] ?? 0,
    blockedBrowserRequests: () => options.blocked ?? 0,
    async signIn({ side: signSide, roleProfileId }) {
      calls.push(`signin:${signSide}:${roleProfileId}`);
      return options.signIn?.(signSide, roleProfileId) ?? { status: "ok", session: `${signSide}/${roleProfileId}`, issued: [{ kind: "cookie", name: "app_session", value: `minted-${signSide}-${roleProfileId}-0123456789abcdef`, httpOnly: true, minted: true }] };
    },
    async evaluate(session, assertion) {
      const [forSide, profileId] = session.split("/") as [SignedInSideName, string];
      const seen = (sees[forSide][profileId] ?? []).includes("name" in assertion.by ? assertion.by.name : assertion.by.text);
      return assertion.kind === "hidden" ? (seen ? "fail" : "pass") : seen ? "pass" : "fail";
    },
    async closeSession(session) { calls.push(`close:${session}`); },
  };
  return { driver, calls };
}
const material = () => createSignedInRunMaterial(recipe());
const run = (fake: ReturnType<typeof fakeDriver>, over: Partial<Parameters<typeof runSignedInCheck<string>>[0]> = {}) => {
  const m = material();
  const secrets = createSignedInSecrets(m);
  return runSignedInCheck<string>({ recipe: recipe(), assertions, roleChecks, claimText: CLAIM, appEnv: signedInAppEnv(recipe(), m, 4317), secrets, driver: fake.driver, ...over });
};

describe("runSignedInCheck", () => {
  it("proves: admin sees it and member does not, on the base and on the change", async () => {
    const fake = fakeDriver();
    const result = await run(fake);
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    expect(result.output).toMatchObject({ schemaVersion: "signed-in-run/v1", status: "proven", sessionPath: "a", blockedBrowserRequests: 0, egressAttempts: 0 });
    expect(result.output.sides?.candidate.roles["admin"]?.assertions).toEqual({ "pc1.1": "pass", "pc1.2": "pass" });
    expect(result.output.sides?.base.roles["admin"]?.assertions["pc1.1"]).toBe("fail");
    // The order: the base first, then the change; every session is closed and every app stopped.
    expect(fake.calls).toEqual(["start:base:PORT,ROVARA_ACCOUNTS_FILE,ROVARA_DATA_DIR,SESSION_SECRET", "signin:base:admin", "close:base/admin", "signin:base:member", "close:base/member", "stop:base",
      "start:candidate:PORT,ROVARA_ACCOUNTS_FILE,ROVARA_DATA_DIR,SESSION_SECRET", "signin:candidate:admin", "close:candidate/admin", "signin:candidate:member", "close:candidate/member", "stop:candidate"]);
  });
  it("is not proven when the button shows to the member too, and when it was already there", async () => {
    const leak = await run(fakeDriver({ sees: { base: { admin: ["Orders"], member: ["Orders"] }, candidate: { admin: ["Orders", "Export CSV"], member: ["Orders", "Export CSV"] } } }));
    expect(leak.proof).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
    const already = await run(fakeDriver({ sees: { base: { admin: ["Orders", "Export CSV"], member: ["Orders"] }, candidate: { admin: ["Orders", "Export CSV"], member: ["Orders"] } } }));
    expect(already.proof).toMatchObject({ status: "not_proven", reason: "passes_without_the_change" });
  });
  it("reports a sign-in failure, whether it fails or throws, as couldn't check, and still stops the app", async () => {
    for (const signIn of [() => ({ status: "failed" as const }), () => { throw new Error("the page said: wrong password"); }]) {
      const fake = fakeDriver({ signIn: (signSide, profileId) => (signSide === "base" && profileId === "admin" ? signIn() : { status: "ok", session: `${signSide}/${profileId}`, issued: [] }) });
      const result = await run(fake);
      expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "sign_in_failed" });
      expect(result.proof.sentence).toBe(SIGNED_IN_WORDS.sign_in_failed);
      expect(fake.calls).toContain("stop:base");
      expect(fake.calls).toContain("stop:candidate");
      expect(JSON.stringify(result)).not.toContain("wrong password");
    }
  });
  it("reports a path no driver can sign in by as couldn't check, not a failure of the change", async () => {
    const result = await run(fakeDriver({ signIn: () => ({ status: "unavailable" }) }));
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "session_path_not_available" });
  });
  it("reports an app that did not start, or whose start threw, as couldn't check", async () => {
    expect((await run(fakeDriver({ start: (side) => (side === "candidate" ? "time_limit" : "ready") }))).proof).toMatchObject({ reason: "app_did_not_start" });
    const fake = fakeDriver();
    const throwing = { ...fake.driver, startApp: async () => { throw new Error("boom"); } };
    expect((await run({ ...fake, driver: throwing })).proof).toMatchObject({ status: "couldnt_check", reason: "app_did_not_start" });
  });
  it("tells the register a minted value before the session is used, so the output never carries it", async () => {
    const m = material();
    const secrets = createSignedInSecrets(m);
    const fake = fakeDriver();
    const result = await runSignedInCheck<string>({ recipe: recipe(), assertions, roleChecks, claimText: CLAIM, appEnv: signedInAppEnv(recipe(), m, 4317), secrets, driver: fake.driver });
    expect(secrets.scan(Buffer.from("minted-base-admin-0123456789abcdef"))).toBe(true);
    expect(secrets.scan(Buffer.from(JSON.stringify(result)))).toBe(false);
  });
  it("catches a value of the run in the output: a diagnostic that shows the password, a cookie, or the signing secret ends the run", async () => {
    const m = material();
    const probes = [m.accounts[0]!.password, "minted-base-admin-0123456789abcdef", m.signingSecret!, Buffer.from(m.accounts[1]!.password).toString("base64"), encodeURIComponent(m.accounts[1]!.password), m.accounts[0]!.email];
    for (const probe of probes) {
      const secrets = createSignedInSecrets(m);
      const fake = fakeDriver({ signIn: (signSide, profileId) => ({ status: "ok", session: `${signSide}/${profileId}`, detail: `sign-in response: ${probe}`,
        issued: [{ kind: "cookie", name: "app_session", value: `minted-${signSide}-${profileId}-0123456789abcdef`, httpOnly: true, minted: true }] }) });
      const result = await runSignedInCheck<string>({ recipe: recipe(), assertions, roleChecks, claimText: CLAIM, appEnv: signedInAppEnv(recipe(), m, 4317), secrets, driver: fake.driver });
      expect(result.proof, probe).toMatchObject({ status: "couldnt_check", reason: "output_leak" });
      expect(result.diagnostics, probe).toEqual([]);
      expect(result.output.sides).toBeUndefined();
      expect(JSON.stringify(result), probe).not.toContain(probe);
    }
  });
  it("keeps a clean diagnostic, and says nothing a reader could not read", async () => {
    const fake = fakeDriver({ signIn: (signSide, profileId) => ({ status: "ok", session: `${signSide}/${profileId}`, detail: `signed in ${profileId}`, issued: [] }) });
    const result = await run(fake);
    expect(result.proof.status).toBe("proven");
    expect(result.diagnostics).toContain("signed in admin");
  });
  it("blocks an attempted egress: the app's own connection out ends the check, and the browser's refused requests are counted", async () => {
    const result = await run(fakeDriver({ egress: { base: 0, candidate: 2 }, blocked: 3 }));
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "egress_attempted" });
    expect(result.output).toMatchObject({ egressAttempts: 2, blockedBrowserRequests: 3 });
    const refused = await run(fakeDriver({ blocked: 3 }));
    expect(refused.proof.status).toBe("proven");
    expect(refused.output.blockedBrowserRequests).toBe(3);
  });
  it("never starts an app whose env points outside the run's network", async () => {
    const fake = fakeDriver();
    const m = material();
    const result = await runSignedInCheck<string>({ recipe: recipe(), assertions, roleChecks, claimText: CLAIM, appEnv: { ...signedInAppEnv(recipe(), m, 4317), SUPABASE_URL: "https://abc.supabase.co" }, secrets: createSignedInSecrets(m), driver: fake.driver });
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "recipe_refused" });
    expect(fake.calls).toEqual([]);
  });
  it("never starts a run whose role checks are malformed", async () => {
    const fake = fakeDriver();
    const result = await run(fake, { roleChecks: roleChecks.slice(0, 1) });
    expect(result.proof).toMatchObject({ reason: "recipe_refused" });
    expect(fake.calls).toEqual([]);
  });
  it("stops at an aborted signal", async () => {
    const fake = fakeDriver();
    const controller = new AbortController();
    controller.abort();
    await expect(run(fake, { signal: controller.signal })).rejects.toThrow();
    expect(fake.calls).toContain("stop:base");
  });
});

describe("the host's builders", () => {
  it("starts the app with exactly the port, the accounts file, the data directory and the signing secret", () => {
    const m = material();
    const env = signedInAppEnv(recipe(), m, 4317);
    expect(env).toEqual({ PORT: "4317", ROVARA_ACCOUNTS_FILE: "/app/.owned/rovara-accounts.json", ROVARA_DATA_DIR: "/data", SESSION_SECRET: m.signingSecret });
    expect(Object.keys(signedInAppEnv(recipe({ secretEnv: undefined }), { signingSecret: undefined }, 4317)).sort()).toEqual(["PORT", "ROVARA_ACCOUNTS_FILE", "ROVARA_DATA_DIR"]);
    expect(() => signedInAppEnv(recipe(), { signingSecret: undefined }, 4317)).toThrow("the run has none");
    expect(() => signedInAppEnv(recipe(), m, 80)).toThrow("port");
  });
  it("mounts a plan whose accounts are the roles' and whose signing secret goes with the recipe's secret env", () => {
    const m = material();
    const input = { runId: "3f2b8c1e-5d4a-4b6c-9e7f-0a1b2c3d4e5f", recipe: recipe(), assertions, roleChecks, claimText: CLAIM, material: m, deadlineAt: Date.now() + 60_000 };
    const plan = buildSignedInExecutorPlan(input);
    expect(plan.accounts.map((account) => account.profileId)).toEqual(["admin", "member"]);
    expect(plan.app.origin).toBe("http://app:4317");
    expect(() => buildSignedInExecutorPlan({ ...input, material: { ...m, signingSecret: undefined } })).toThrow();
    expect(() => buildSignedInExecutorPlan({ ...input, material: { ...m, accounts: m.accounts.slice(0, 1) } })).toThrow();
    expect(() => buildSignedInExecutorPlan({ ...input, roleChecks: roleChecks.slice(0, 1) })).toThrow();
    expect(SignedInExecutorPlanSchema.safeParse({ ...plan, extra: 1 }).success).toBe(false);
    expect(SignedInExecutorPlanSchema.safeParse({ ...plan, recipe: { ...plan.recipe, contractPath: "package.json" } }).success).toBe(false);
  });
});

describe("nothing is written to the customer's repo", () => {
  it("is in the shape of the code: no file, no process, no network module in any file of the lane", () => {
    const root = join(import.meta.dirname, "../..");
    const files = ["packages/contracts/src/signed-in-check.ts", "packages/contracts/src/signed-in-check-reconcile.ts", "packages/verifier/src/executor/signed-in-check.ts", "packages/verifier/src/executor/signed-in-egress.ts",
      "packages/verifier/src/executor/signed-in-secrets.ts", "packages/verifier/src/executor/signed-in-chromium.ts", "packages/verifier/src/host/signed-in-host-plan.ts"];
    for (const file of files) {
      const text = readFileSync(join(root, file), "utf8");
      expect(text, file).not.toMatch(/from "node:(?:fs|child_process|net|http|https|dgram|dns|tls|os|path)(?:\/promises)?"/u);
      expect(text, file).not.toMatch(/\b(?:writeFile|appendFile|mkdir|createWriteStream|execFile|spawn|fetch)\s*\(/u);
    }
  });
  it("does not call anything on a driver but the driver's own browser and app", async () => {
    const fake = fakeDriver();
    const spy = vi.spyOn(fake.driver, "evaluate");
    await run(fake);
    expect(spy).toHaveBeenCalledTimes(8);
  });
});
