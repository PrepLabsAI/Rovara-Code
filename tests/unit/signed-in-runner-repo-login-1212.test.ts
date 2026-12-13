// Signed-in checks on the hosted worker, path 4: the repo's own login script. Its command runs in the sandbox (once per side, while the app is up); the step's browser then signs the role in with what it left: the credential a seed holds, or the
// browser state a Playwright setup project saved.
//
// What is real: `saveBrowserEvidence` with the production runner, the host's `runSignedInOnHost` (the plan of the repo's login, its refusals, the register), the repo's seed run by `npm run db:seed` in the sandbox's runner, the fixture app as a
// separate process on each side's code, the step program in a real Chromium (skipped where none is installed; CI installs one). What stands in: Docker (the step runs in this process) and Playwright's own run (a command of the setup project writes
// the saved states, as it would).
import { createHmac } from "node:crypto";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SIGNED_IN_NETWORK_NOTE, SignedInDispatchSchema, decodeBrowserEvidenceUpload, signedInRequirementProofOf, type PlanDocument, type SignedInCheck, type SignedInUnitRow } from "@agentx/contracts";
import { defaultWaitReady } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { SIGNED_IN_STEP_SECRET_ENV, decodeSignedInStepPlan, decodeSignedInStepSecret, runSignedInStep } from "../../packages/verifier/src/executor/signed-in-step.js";
import { buildProofTable, signedInInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { saveBrowserEvidence, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createSignedInRunnerFor } from "../../packages/worker/src/signed-in-runner.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";
import { planDocument } from "../support/plan-documents.js";
import { freePort, localRunners } from "../support/signed-in-world.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-app");
const SANDBOX = "agentx-task-login-abcd1234";
const IMAGE = "rovara-e2e-executor:test";
const BASE_COMMIT = "e".repeat(40);
const APP_SECRET = "repo-login-fixture-secret";
const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];
const SEED_PASSWORDS = ["seedpass-admin-1", "seedpass-member-1"];

let browser: Browser | undefined;
const roots: string[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const sessionCookie = (role: string): string => { const body = Buffer.from(JSON.stringify({ email: `${role}@state.test`, role })).toString("base64url"); return `${body}.${createHmac("sha256", APP_SECRET).update(body).digest("base64url")}`; };

type Variant = "seed" | "seed-ci-secret" | "state";
type Over = { start?: string; seedFails?: true };
async function world(variant: Variant, over: Over = {}) {
  const root = await mkdtemp(join(tmpdir(), "signed-in-login-"));
  roots.push(root);
  for (const file of ["repo-login-server.mjs", "session.mjs"]) await cp(join(FIXTURE, file), join(root, file));
  const app = join(root, "app");
  await mkdir(app);
  if (variant === "state") {
    // The repo's Playwright files are kept as `.fixture` so that no typecheck reads them as this repository's own code.
    for (const file of ["auth.setup.ts", "playwright.config.ts", "package.json"]) await cp(join(FIXTURE, "repo-login-state", file === "package.json" ? file : `${file}.fixture`), join(app, file));
  } else {
    await cp(join(FIXTURE, "repo-login-seed", "package.json"), join(app, "package.json"));
    await cp(join(FIXTURE, "repo-login-seed", variant === "seed" ? "seed.js" : "seed-ci-secret.js"), join(app, "seed.js"));
  }
  const features = join(app, "features.json");
  const candidateFeatures = await readFile(join(FIXTURE, "candidate", "features.json"), "utf8");
  const baseFeatures = await readFile(join(FIXTURE, "base", "features.json"), "utf8");
  await writeFile(features, candidateFeatures);
  const calls = { spawned: [] as string[], commands: [] as string[], steps: [] as Array<{ args: readonly string[]; env: Readonly<Record<string, string>> | undefined }> };
  const sandbox = localRunners(root, calls.spawned);
  const runners: BrowserEvidenceWorkInput["runners"] = {
    kind: "sandbox",
    runProjectCommand: async (command, signal, session) => {
      if (command.executable === "/bin/sh") calls.commands.push(command.args[1] ?? "");
      if (command.executable === "/bin/sh" && /playwright test/u.test(command.args[1] ?? "")) {
        // Playwright's own run of the repo's setup project: each role's saved browser state.
        await mkdir(join(app, ".auth"), { recursive: true });
        for (const role of ["admin", "member"]) await writeFile(join(app, ".auth", `${role}.json`), JSON.stringify({ cookies: [{ name: "app_session", value: sessionCookie(role), domain: "127.0.0.1", path: "/", httpOnly: true, secure: false, sameSite: "Lax", expires: -1 }], origins: [] }));
        return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
      }
      if (over.seedFails === true && /db:seed/u.test(command.args[1] ?? "")) return { exitCode: 1, timedOut: false, stdout: "", stderr: "" };
      return sandbox.runProjectCommand(command, signal, session);
    },
  };
  const originalCode: BrowserEvidenceWorkInput["originalCode"] = (): OriginalCode => ({
    async run(work) { await writeFile(features, baseFeatures); try { return await work(); } finally { await writeFile(features, candidateFeatures); } },
  });
  const port = await freePort();
  const dispatch = SignedInDispatchSchema.parse({
    schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }],
    app: { start: over.start ?? `"${process.execPath}" ../repo-login-server.mjs`, port, health: "/health", pages: ["/orders"], services: [], env: [] },
    auth: { library: "custom", stack: "node", sessionKind: "cookie-store", env: [], signUp: false, repoLogin: [variant === "state" ? "playwright_setup" : "seed"], confirmed: false },
  });
  const docker = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    execBytes: async (args: readonly string[], options: { env?: Readonly<Record<string, string>> }) => {
      calls.steps.push({ args, env: options.env });
      const plan = decodeSignedInStepPlan(args.at(-1));
      const secret = decodeSignedInStepSecret(options.env?.[SIGNED_IN_STEP_SECRET_ENV]);
      if (plan === undefined || secret === undefined) return { exitCode: 2, stdout: Buffer.alloc(0), stderr: "signed-in step is not valid" };
      const lines = await runSignedInStep(plan, secret, { browser: browser!, waitReady: defaultWaitReady });
      return { exitCode: 0, stdout: Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8"), stderr: "" };
    },
  };
  let uploaded: Uint8Array | undefined;
  const input = (): Parameters<typeof saveBrowserEvidence>[0] => ({
    recipe: { startCommand: "unused", port, routes: [], mask: [] },
    repositories: [{ repositoryId: "web", directory: app, baseCommitSha: BASE_COMMIT }], candidateTrees: new Map([["web", "1".repeat(40)]]), rootPath: root, runners,
    sandboxName: SANDBOX, originalCode, docker, executorImage: IMAGE, signal: AbortSignal.timeout(180_000), budgetMs: 170_000,
    seccompProfile: () => "/opt/seccomp/executor.json", signedIn: dispatch, signedInRunnerFor: createSignedInRunnerFor(),
    sink: async (bytes) => { uploaded = bytes; }, progress: async () => undefined,
    collect: async () => ({ isolation: "sandbox", durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }),
  });
  const rows = (): SignedInUnitRow[] => (uploaded === undefined ? [] : (decodeBrowserEvidenceUpload(uploaded).signedIn ?? []) as SignedInUnitRow[]);
  return { calls, input, rows, bytes: () => uploaded };
}
const proofOf = (rows: SignedInUnitRow[]) => signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows });
const planOf = (): PlanDocument => planDocument({ claims: [{ id: "1", text: CLAIM_TEXT }], signedInChecks: CHECKS });

describe.skipIf(skipWithoutChromium)("hosted worker: the repo's own login script signs the roles in", () => {
  it("a seed: its command runs once per side, each role signs in with the seed's own user, and the change is proven (fails on the base code, holds on the change)", async () => {
    const w = await world("seed");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", signIn: { by: "app" }, sessionPath: "a" });
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    expect(proofOf([row])).toEqual([{ claimId: "1", result: "proven", reason: "proven" }]);
    const table = buildProofTable({ plan: planOf(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(planOf(), [row]) });
    expect(JSON.stringify(table.rows.find((item) => item.claimId === "1")?.evidence)).toContain(SIGNED_IN_NETWORK_NOTE);
    expect(w.calls.commands.filter((command) => command === "npm run db:seed")).toHaveLength(2);
    // The seed's passwords are in the step's one secret variable (and the register), never in an argument or the upload.
    const uploaded = Buffer.from(w.bytes()!).toString("utf8");
    for (const call of w.calls.steps) { for (const password of SEED_PASSWORDS) expect(call.args.join(" ")).not.toContain(password); }
    for (const password of SEED_PASSWORDS) expect(uploaded).not.toContain(password);
    expect(w.calls.steps.map((call) => decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV])?.login?.email).sort()).toEqual(["admin@seed.test", "admin@seed.test", "member@seed.test", "member@seed.test"]);
  }, 240_000);

  it("a Playwright setup project: its command runs per side, the saved state it wrote is loaded into each role's browser, and the change is proven", async () => {
    const w = await world("state");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", sessionPath: "a" });
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.base.roles["admin"]?.assertions["pc1.1"]).toBe("fail");
    expect(row.sides.candidate.roles["admin"]?.assertions["pc1.1"]).toBe("pass");
    expect(row.sides.candidate.roles["member"]?.assertions["pc2.2"]).toBe("pass");
    expect(proofOf([row])[0]).toMatchObject({ result: "proven" });
    expect(w.calls.commands.filter((command) => /playwright test --project=setup/u.test(command))).toHaveLength(2);
    // The saved cookie rides in the step's secret variable only.
    for (const call of w.calls.steps) {
      const secret = decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV])!;
      expect(secret.storageState).toContain("app_session");
      expect(call.args.join(" ")).not.toContain("app_session");
    }
  }, 240_000);

  it("a login that reads a CI secret is refused and never run: no way to sign in here, never a pass", async () => {
    const w = await world("seed-ci-secret");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "no_session_path" }]);
    expect(w.calls.commands).toEqual([]);
    expect(w.calls.steps).toEqual([]);
  }, 120_000);

  it("a login command that fails is a sign-in that did not work, never a pass", async () => {
    const w = await world("seed", { seedFails: true });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(proofOf(row === undefined ? [] : [row])[0]).toMatchObject({ result: "could_not_check", reason: "sign_in_failed" });
  }, 240_000);

  it("an app that does not start is couldn't check, and the login command is not run for it", async () => {
    const w = await world("seed", { start: `"${process.execPath}" -e "process.exit(1)"` });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(proofOf(row === undefined ? [] : [row])[0]).toMatchObject({ result: "could_not_check", reason: "app_did_not_start" });
    expect(w.calls.commands.filter((command) => command === "npm run db:seed")).toEqual([]);
  }, 240_000);
});
