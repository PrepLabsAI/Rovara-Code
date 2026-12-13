// Signed-in checks on the hosted worker, path 2: an app that keeps its sessions in a database. The task's test services (the mirrored database images, here a fake round) are what the sign-in helper and the app use.
//
// What is real: `saveBrowserEvidence` with the production runner, the host's `runSignedInOnHost` (service derivation, the express-session helper that writes the session row through the app's own `pg`), the fixture app as a separate process
// on each side's code, the step program in a real Chromium (skipped where none is installed; CI installs one). What stands in: the sealed round (`freshServices`, `sealedRound`, `endRound` and the round's connection variables on every command,
// as the sealed exec's env file gives them), and the database (a JSON file behind a stub `pg`).
import { cp, mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SignedInDispatchSchema, decodeBrowserEvidenceUpload, signedInRequirementProofOf, type SignedInCheck, type SignedInUnitRow } from "@agentx/contracts";
import { defaultWaitReady } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { SIGNED_IN_STEP_SECRET_ENV, decodeSignedInStepPlan, decodeSignedInStepSecret, runSignedInStep } from "../../packages/verifier/src/executor/signed-in-step.js";
import { saveBrowserEvidence, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createSignedInRunnerFor } from "../../packages/worker/src/signed-in-runner.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";
import { freePort, localRunners } from "../support/signed-in-world.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-app");
const WORKING_SANDBOX = "agentx-task-svc-abcd1234";
const CHECK_SANDBOX = "agentx-check-svc-abcd1234";
const IMAGE = "rovara-e2e-executor:test";
const BASE_COMMIT = "e".repeat(40);
const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];

let browser: Browser | undefined;
const roots: string[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

type Over = { services?: "none" | "round" | "round-fails"; };
async function world(over: Over = {}) {
  const root = await mkdtemp(join(tmpdir(), "signed-in-services-"));
  roots.push(root);
  await cp(join(FIXTURE, "db-session-server.mjs"), join(root, "db-session-server.mjs"));
  const app = join(root, "app");
  await mkdir(join(app, "node_modules"), { recursive: true });
  await cp(join(FIXTURE, "db-session-modules"), join(app, "node_modules"), { recursive: true });
  const features = join(app, "features.json");
  const candidateFeatures = await readFile(join(FIXTURE, "candidate", "features.json"), "utf8");
  const baseFeatures = await readFile(join(FIXTURE, "base", "features.json"), "utf8");
  await writeFile(features, candidateFeatures);
  const database = join(root, "db.json");
  await writeFile(database, JSON.stringify({ users: [], sessions: [] }));
  const calls = { spawned: [] as string[], steps: [] as Array<readonly string[]>, fresh: 0, ended: 0, open: false, outside: 0 };
  const sandbox = localRunners(root, calls.spawned);
  const withRound = over.services !== "none";
  const runners = {
    kind: withRound ? "sealed" : "sandbox",
    // The sealed exec: a command runs only while the round is open, and the round's variables come last (the repository's own value never wins).
    runProjectCommand: (command: Parameters<typeof sandbox.runProjectCommand>[0], signal: AbortSignal, session?: Parameters<typeof sandbox.runProjectCommand>[2]) => {
      if (withRound && !calls.open) { calls.outside += 1; return Promise.reject(new Error("the sealed check round is not open")); }
      return sandbox.runProjectCommand(withRound ? { ...command, env: { ...command.env, DATABASE_URL: `file://${database}` } } : command, signal, session);
    },
    ...(withRound ? {
      freshServices: async () => { calls.fresh += 1; if (over.services === "round-fails") throw new Error("round did not start"); calls.open = true; },
      sealedRound: () => (calls.open ? { sandboxName: CHECK_SANDBOX, services: [{ name: "postgres", host: "db", env: { DATABASE_URL: `file://${database}` } }] } : undefined),
      endRound: async () => { calls.ended += 1; calls.open = false; },
    } : {}),
  } as BrowserEvidenceWorkInput["runners"];
  const originalCode: BrowserEvidenceWorkInput["originalCode"] = (): OriginalCode => ({
    async run(work) { await writeFile(features, baseFeatures); try { return await work(); } finally { await writeFile(features, candidateFeatures); } },
  });
  const port = await freePort();
  const dispatch = SignedInDispatchSchema.parse({
    schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }],
    app: { start: `"${process.execPath}" ../db-session-server.mjs`, port, health: "/health", pages: ["/orders"], services: ["postgres"], env: [] },
    auth: { library: "express-session", stack: "express", sessionKind: "db", secretEnv: "SESSION_SECRET", env: [{ name: "ROVARA_ACCOUNTS_FILE", kind: "rovara_makes" }, { name: "SESSION_SECRET", kind: "rovara_makes" }, { name: "DATABASE_URL", kind: "safe_fake" }], signUp: false, repoLogin: [], confirmed: false },
  });
  const docker = {
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    execBytes: async (args: readonly string[], options: { env?: Readonly<Record<string, string>> }) => {
      calls.steps.push(args);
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
    sandboxName: WORKING_SANDBOX, originalCode, docker: docker, executorImage: IMAGE, signal: AbortSignal.timeout(180_000), budgetMs: 170_000,
    seccompProfile: () => "/opt/seccomp/executor.json", signedIn: dispatch, signedInRunnerFor: createSignedInRunnerFor(),
    sink: async (bytes) => { uploaded = bytes; }, progress: async () => undefined,
    collect: async () => ({ isolation: "sandbox", durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }),
  });
  const rows = (): SignedInUnitRow[] => (uploaded === undefined ? [] : (decodeBrowserEvidenceUpload(uploaded).signedIn ?? []) as SignedInUnitRow[]);
  return { calls, input, rows, database };
}
const proofOf = (rows: SignedInUnitRow[]) => signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows });

describe.skipIf(skipWithoutChromium)("hosted worker: an app that keeps its sessions in a database runs beside the task's test services", () => {
  it("proves the admin sees the button and the member does not (fails on the base code, holds on the change), in the sealed round's sandbox, and closes the round", async () => {
    const w = await world();
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", signIn: { by: "app" }, sessionPath: "c" });
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    expect(proofOf([row])).toEqual([{ claimId: "1", result: "proven", reason: "proven" }]);
    // The round was opened once for the unit and closed after it; the browser shares the ROUND's sandbox, not the working one; nothing ran outside the round.
    expect(w.calls).toMatchObject({ fresh: 1, ended: 1, open: false, outside: 0 });
    expect(w.calls.steps.length).toBeGreaterThan(0);
    for (const args of w.calls.steps) { expect(args.join(" ")).toContain(`--network container:${CHECK_SANDBOX}`); expect(args.join(" ")).not.toContain(WORKING_SANDBOX); }
    // The helper really wrote the session rows into the database the app reads.
    expect((JSON.parse(await readFile(w.database, "utf8")) as { sessions: unknown[] }).sessions.length).toBeGreaterThan(0);
  }, 240_000);

  it("a task with no test services keeps the database-session app 'couldn't check' (sandbox_services_missing): nothing is started for it", async () => {
    const w = await world({ services: "none" });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "sandbox_services_missing" }]);
    expect(w.calls.steps).toEqual([]);
    expect(w.calls.fresh).toBe(0);
  }, 120_000);

  it("a round that cannot be opened is an app that did not start, never a pass; the round is still closed", async () => {
    const w = await world({ services: "round-fails" });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "app_did_not_start" }]);
    expect(w.calls).toMatchObject({ fresh: 1, ended: 1, outside: 0 });
    expect(w.calls.steps).toEqual([]);
  }, 120_000);
});
