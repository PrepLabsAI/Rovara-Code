// Signed-in checks on the hosted worker, path 1: an app that signs in through a hosted provider (Supabase, Clerk), served by Rovara's stand-in on the task sandbox's own loopback.
//
// What is real: `saveBrowserEvidence` with the production runner `createSignedInRunnerFor`, the host's `runHostedSignedInCheck` (the egress rule, the register, the verdict), the stand-in slot and the provider plans, the stand-in's own server
// (started in this process from the container's config file), the fixture app as a separate process on each side's code, the step program in a real Chromium (skipped where none is installed; CI installs one). What stands in for
// Docker is the seam: `run` answers the stand-in's container and `execBytes` runs the step program's function in this process.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SIGNED_IN_NETWORK_NOTE, SignedInDispatchSchema, decodeBrowserEvidenceUpload, signedInRequirementProofOf, type PlanDocument, type SignedInCheck, type SignedInUnitRow } from "@agentx/contracts";
import { defaultWaitReady } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { SIGNED_IN_STEP_SECRET_ENV, decodeSignedInStepPlan, decodeSignedInStepSecret, runSignedInStep } from "../../packages/verifier/src/executor/signed-in-step.js";
import { parseStandInServerConfig, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import { buildProofTable, signedInInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { saveBrowserEvidence, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createSignedInRunnerFor } from "../../packages/worker/src/signed-in-runner.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";
import { planDocument } from "../support/plan-documents.js";
import { freePort, localRunners, startStandInWhenFree } from "../support/signed-in-world.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-app");
const SANDBOX = "agentx-task-hosted-abcd1234";
const IMAGE = "rovara-e2e-executor:test";
const BASE_COMMIT = "e".repeat(40);
const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];
const AUTH = {
  supabase: { library: "supabase", stack: "nextjs", sessionKind: "hosted", provider: "supabase", env: [{ name: "SUPABASE_URL", kind: "safe_fake" }, { name: "SUPABASE_ANON_KEY", kind: "safe_fake" }], signUp: false, repoLogin: [], confirmed: true },
  clerk: { library: "clerk", stack: "nextjs", sessionKind: "hosted", provider: "clerk", env: [{ name: "CLERK_SECRET_KEY", kind: "person" }, { name: "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", kind: "safe_fake" }], signUp: false, repoLogin: [], confirmed: true },
  auth0Domain: { library: "auth0", stack: "nextjs", sessionKind: "hosted", provider: "auth0", env: [{ name: "AUTH0_DOMAIN", kind: "safe_fake" }, { name: "AUTH0_SECRET", kind: "rovara_makes" }], signUp: false, repoLogin: [], confirmed: true },
} as const;

let browser: Browser | undefined;
const roots: string[] = [];
const servers: RunningStandIn[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Calls = { standIn: string[][]; steps: Array<{ args: readonly string[]; env: Readonly<Record<string, string>> | undefined }>; appEnvs: Array<Readonly<Record<string, string>>>; spawned: string[] };

/** The stand-in's container, as the executor image runs it: the server of `standin-main.js` from the mounted config, writing its issued-credentials file and `.ready` last. */
async function startContainer(args: readonly string[]): Promise<void> {
  const mount = (suffix: string): string => args.find((value) => value.endsWith(suffix))!.slice(0, -suffix.length);
  const config = parseStandInServerConfig(readFileSync(mount(":/standin/config.json:ro"), "utf8"));
  const out = mount(":/out/standin");
  servers.push(await startStandInWhenFree(config, { host: "127.0.0.1", record: (line) => appendFileSync(join(out, `${config.provider}.jsonl`), `${JSON.stringify(line)}\n`), issued: (value) => appendFileSync(join(out, `${config.provider}.issued`), `${JSON.stringify(value)}\n`) }));
  writeFileSync(join(out, `${config.provider}.ready`), "ready\n");
}

type Over = { sandboxName?: string; start?: string; failStandIn?: true; noRunDir?: true };
async function world(auth: keyof typeof AUTH, features: "candidate" | "real-contact", over: Over = {}) {
  const root = await mkdtemp(join(tmpdir(), "signed-in-hosted-"));
  const runParent = await mkdtemp(join(tmpdir(), "signed-in-hosted-run-"));
  roots.push(root, runParent);
  await cp(join(FIXTURE, "hosted-server.mjs"), join(root, "hosted-server.mjs"));
  const app = join(root, "app");
  await mkdir(app);
  const features_ = join(app, "features.json");
  const candidateFeatures = await readFile(join(FIXTURE, features, "features.json"), "utf8");
  const baseFeatures = await readFile(join(FIXTURE, "base", "features.json"), "utf8");
  await writeFile(features_, candidateFeatures);
  const calls: Calls = { standIn: [], steps: [], appEnvs: [], spawned: [] };
  const originalCode: BrowserEvidenceWorkInput["originalCode"] = (): OriginalCode => ({
    async run(work) { await writeFile(features_, baseFeatures); try { return await work(); } finally { await writeFile(features_, candidateFeatures); } },
  });
  const port = await freePort();
  const dispatch = SignedInDispatchSchema.parse({
    schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }],
    app: { start: over.start ?? `"${process.execPath}" ../hosted-server.mjs`, port, health: "/health", pages: ["/orders"], services: [], env: [] }, auth: AUTH[auth],
  });
  const sandbox = localRunners(root, calls.spawned);
  const runners: BrowserEvidenceWorkInput["runners"] = { kind: "sandbox", runProjectCommand: (command, signal, session) => { if (command.executable === "/bin/sh") calls.appEnvs.push({ ...command.env }); return sandbox.runProjectCommand(command, signal, session); } };
  const docker = {
    run: async (args: readonly string[]) => {
      if (args[0] === "run") {
        calls.standIn.push([...args]);
        if (over.failStandIn === true) return { exitCode: 125, stdout: "", stderr: "no", signal: undefined };
        await startContainer(args);
        return { exitCode: 0, stdout: "container-id", stderr: "" };
      }
      if (args[0] === "inspect") return { exitCode: 0, stdout: args.includes("{{.State.Status}}") ? "running" : "running ", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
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
    sandboxName: "sandboxName" in over ? over.sandboxName : SANDBOX, originalCode, docker: docker as never, executorImage: IMAGE, signal: AbortSignal.timeout(180_000), budgetMs: 170_000,
    seccompProfile: () => "/opt/seccomp/executor.json", signedIn: dispatch,
    signedInRunnerFor: createSignedInRunnerFor({ environment: over.noRunDir === true ? {} : { AGENTX_TEST_SERVICES_RUN_DIR: runParent } }),
    sink: async (bytes) => { uploaded = bytes; }, progress: async () => undefined,
    collect: async () => ({ isolation: "sandbox", durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }),
  });
  const rows = (): SignedInUnitRow[] => (uploaded === undefined ? [] : (decodeBrowserEvidenceUpload(uploaded).signedIn ?? []) as SignedInUnitRow[]);
  const leftovers = async (): Promise<string[]> => readdir(runParent);
  return { calls, input, rows, bytes: () => uploaded, leftovers };
}
const proofOf = (rows: SignedInUnitRow[]) => signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows });
const planOf = (): PlanDocument => planDocument({ claims: [{ id: "1", text: CLAIM_TEXT }], signedInChecks: CHECKS });

describe.skipIf(skipWithoutChromium)("hosted worker: a hosted sign-in served by Rovara's stand-in on the sandbox's loopback", () => {
  it("Supabase: proves that the admin sees the button and the member does not: fails on the base code, holds on the change, signed in through the stand-in", async () => {
    const w = await world("supabase", "candidate");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", signIn: { by: "standin", provider: "supabase" }, sessionPath: "a" });
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    expect(proofOf([row])).toEqual([{ claimId: "1", result: "proven", reason: "proven", signIn: { by: "standin", provider: "supabase" } }]);
    // The proof still says the network is limited by the allow-list, not blocked.
    const table = buildProofTable({ plan: planOf(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(planOf(), [row]) });
    expect(JSON.stringify(table.rows.find((item) => item.claimId === "1")?.evidence)).toContain(SIGNED_IN_NETWORK_NOTE);
    // Both sides' apps were pointed at the stand-in on the sandbox's loopback by env; the stand-in is one container on the sandbox's own namespace, and its files are gone.
    expect(w.calls.appEnvs).toHaveLength(2);
    for (const env of w.calls.appEnvs) expect(env).toMatchObject({ SUPABASE_URL: "http://127.0.0.1:54321" });
    expect(w.calls.standIn).toHaveLength(1);
    const args = w.calls.standIn[0]!.join(" ");
    expect(args).toContain(`--network container:${SANDBOX}`);
    expect(args).toContain("ROVARA_STANDIN_HOST=127.0.0.1");
    expect(args).not.toMatch(/--network-alias|--sysctl|--privileged|--add-host/u);
    expect(args).toContain("--cap-drop=ALL");
    // It goes as it exits, and it ends itself after 15 minutes if the worker never removed it.
    expect(w.calls.standIn[0]).toContain("--rm");
    expect(args).toContain("ROVARA_STANDIN_LIFETIME_MS=900000");
    expect(args).toMatch(/--read-only .*--security-opt no-new-privileges|--security-opt no-new-privileges .*--read-only/u);
    expect(await w.leftovers()).toEqual([]);
    // No key of the run is in any docker argument or in the upload.
    const keys = w.calls.appEnvs.map((env) => env["SUPABASE_ANON_KEY"]!);
    const uploaded = Buffer.from(w.bytes()!).toString("utf8");
    for (const key of keys) { expect(args).not.toContain(key); expect(uploaded).not.toContain(key); for (const call of w.calls.steps) expect(call.args.join(" ")).not.toContain(key); }
    // The proof does not hold the run's sign-in credentials either.
    for (const call of w.calls.steps) {
      const secret = decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV])!;
      expect(uploaded).not.toContain(secret.account.password);
    }
  }, 240_000);

  it("Clerk: path c with the session the stand-in made for the role: proven", async () => {
    const w = await world("clerk", "candidate");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", signIn: { by: "standin", provider: "clerk" }, sessionPath: "c" });
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.base.roles["admin"]?.assertions["pc1.1"]).toBe("fail");
    expect(row.sides.candidate.roles["admin"]?.assertions["pc1.1"]).toBe("pass");
    expect(proofOf([row])[0]).toMatchObject({ result: "proven", signIn: { by: "standin", provider: "clerk" } });
    // The session cookies ride in the step's one secret variable, never in an argument.
    for (const call of w.calls.steps) {
      const secret = decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV])!;
      expect(secret.standInSession?.cookies.length).toBeGreaterThan(0);
      for (const cookie of secret.standInSession!.cookies) expect(call.args.join(" ")).not.toContain(cookie.value);
    }
  }, 240_000);

  it("a page that asks a real provider's host is a real provider contact: couldn't check (egress_attempted), never a pass", async () => {
    const w = await world("supabase", "real-contact");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "egress_attempted" }]);
    expect(proofOf(w.rows())[0]).toMatchObject({ result: "could_not_check", reason: "egress_attempted" });
    expect(await w.leftovers()).toEqual([]);
  }, 240_000);

  it("a stand-in that does not start is couldn't check (stand_in_failed), and no app was started", async () => {
    const w = await world("supabase", "candidate", { failStandIn: true });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "stand_in_failed" }]);
    expect(w.calls.appEnvs).toEqual([]);
    expect(w.calls.steps).toEqual([]);
    expect(await w.leftovers()).toEqual([]);
  }, 120_000);

  it("an app that does not start is couldn't check, never a pass", async () => {
    const w = await world("supabase", "candidate", { start: `"${process.execPath}" -e "process.exit(1)"` });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(proofOf(row === undefined ? [] : [row])[0]).toMatchObject({ result: "could_not_check", reason: "app_did_not_start" });
  }, 240_000);

  it("a flavour the sandbox's loopback cannot serve (Auth0's domain over TLS) and a worker with no run directory are couldn't check (stand_in_unavailable), with nothing started", async () => {
    const tls = await world("auth0Domain", "candidate");
    expect(await saveBrowserEvidence(tls.input())).toBe(true);
    expect(tls.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "stand_in_unavailable" }]);
    expect(tls.calls.standIn).toEqual([]);
    expect(tls.calls.appEnvs).toEqual([]);
    const none = await world("supabase", "candidate", { noRunDir: true });
    expect(await saveBrowserEvidence(none.input())).toBe(true);
    expect(none.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "stand_in_unavailable" }]);
    expect(none.calls.standIn).toEqual([]);
    expect(none.calls.appEnvs).toEqual([]);
  }, 120_000);
});
