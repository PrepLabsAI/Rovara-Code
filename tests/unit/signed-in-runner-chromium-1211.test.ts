// R3R: the worker's production signed-in runner, end to end, in a real Chromium (skipped where none is installed; the CI linux-runtime job installs one), against the signed-in fixture app.
//
// What is real: `saveBrowserEvidence` (the worker's own stage) with `createSignedInRunnerFor` (the production runner), the host's `runSignedInOnHost` (the guards, the register, the rule), the fixture app started by the sandbox's runner as a
// separate process on each side's code, the accounts file written by the sandbox's own file operations, the step program's logic (`runSignedInStep`) in a real Chromium, and the strict readings of the step's lines. What stands in for
// Docker is two seams, as in rung 2's worker tests: the sandbox's `runProjectCommand` is a local process runner honouring the same command shape (cwd below the workspace root, env, abort stops the process group), and `docker.execBytes`
// runs the step program's own function in this process with the plan from the arguments and the account from the one environment variable. No docker daemon is used (the executor image is built only by a release).
import { spawn } from "node:child_process";
import { cp, mkdtemp, readdir, rm, stat, writeFile, mkdir, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignedInDispatchSchema, decodeBrowserEvidenceUpload, signedInRequirementProofOf, type SignedInCheck, type SignedInUnitRow } from "@agentx/contracts";
import { defaultWaitReady } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { SIGNED_IN_STEP_SECRET_ENV, decodeSignedInStepPlan, decodeSignedInStepSecret, parseSignedInStepOutput, runSignedInStep } from "../../packages/verifier/src/executor/signed-in-step.js";
import { saveBrowserEvidence, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { signedInRunnerFeatures } from "../../packages/worker/src/implemented-features.js";
import { createSignedInRunnerFor, sandboxRunnerOver, signedInRunnerAvailable, signedInStepArgs } from "../../packages/worker/src/signed-in-runner.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-app");
const SANDBOX = "agentx-task-r3r-abcd1234";
const IMAGE = "rovara-e2e-executor:test";
const BASE_COMMIT = "e".repeat(40);
const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];

const freePort = () => new Promise<number>((resolvePort, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolvePort(port)); });
});

/** The sandbox's runner, as a local process runner: the same command shape (`cwd` below the workspace root, `env`, a timeout), and an abort stops the command's whole process group. */
function localRunners(root: string, spawned: string[]): BrowserEvidenceWorkInput["runners"] {
  return {
    kind: "sandbox",
    runProjectCommand: (command, signal) => new Promise((resolveRun, reject) => {
      const executable = command.executable === "node" ? process.execPath : command.executable;
      spawned.push(`${command.executable} ${command.args[0] ?? ""}`.trim());
      const child = spawn(executable, command.args, { cwd: resolve(root, command.cwd), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...command.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      const stop = () => { try { process.kill(-child.pid!, "SIGTERM"); } catch { /* gone */ } };
      const timer = setTimeout(() => { timedOut = true; stop(); }, command.timeoutSeconds * 1000);
      const onAbort = () => stop();
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("error", reject);
      child.once("close", (code) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); if (signal.aborted) reject(new Error("aborted")); else resolveRun({ exitCode: code, timedOut, stdout, stderr }); });
    }),
  };
}

let browser: Browser | undefined;
const roots: string[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); await Promise.all(roots.map((dir) => rm(dir, { recursive: true, force: true }))); });

type Calls = { docker: Array<{ args: readonly string[]; env: Readonly<Record<string, string>> | undefined }>; spawned: string[]; swaps: string[] };

/** A workspace of one repository `app` holding the candidate's files, a start command that runs the fixture server beside it, the original-code swap (base files in, candidate files back), and the docker seams. */
async function world(candidate: "candidate" | "leak", over: { executorImage?: string | undefined; sandboxName?: string | undefined; auth?: Partial<{ env: Array<{ name: string; kind: "rovara_makes" }> }> } = {}) {
  const root = await mkdtemp(join(tmpdir(), "signed-in-runner-"));
  roots.push(root);
  await cp(join(FIXTURE, "server.mjs"), join(root, "server.mjs"));
  await cp(join(FIXTURE, "session.mjs"), join(root, "session.mjs"));
  const app = join(root, "app");
  await mkdir(app);
  const features = join(app, "features.json");
  const candidateFeatures = await readFile(join(FIXTURE, candidate, "features.json"), "utf8");
  const baseFeatures = await readFile(join(FIXTURE, "base", "features.json"), "utf8");
  await writeFile(features, candidateFeatures);
  const calls: Calls = { docker: [], spawned: [], swaps: [] };
  const originalCode: BrowserEvidenceWorkInput["originalCode"] = (): OriginalCode => ({
    async run(work) { calls.swaps.push("base"); await writeFile(features, baseFeatures); try { return await work(); } finally { await writeFile(features, candidateFeatures); calls.swaps.push("restored"); } },
  });
  const port = await freePort();
  const dispatch = SignedInDispatchSchema.parse({
    schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }],
    app: { start: `"${process.execPath}" ../server.mjs`, port, health: "/health", pages: ["/orders"], services: [], env: [] },
    auth: { library: "custom", stack: "node", sessionKind: "cookie-store", secretEnv: "SESSION_SECRET", env: over.auth?.env ?? [{ name: "ROVARA_ACCOUNTS_FILE", kind: "rovara_makes" }, { name: "SESSION_SECRET", kind: "rovara_makes" }], signUp: false, repoLogin: [], confirmed: false },
  });
  const docker = {
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    execBytes: async (args: readonly string[], options: { env?: Readonly<Record<string, string>> }) => {
      calls.docker.push({ args, env: options.env });
      const plan = decodeSignedInStepPlan(args.at(-1));
      const secret = decodeSignedInStepSecret(options.env?.[SIGNED_IN_STEP_SECRET_ENV]);
      if (plan === undefined || secret === undefined) return { exitCode: 2, stdout: Buffer.alloc(0), stderr: "signed-in step is not valid" };
      // The container's own program, in this process: the executor's Chromium over the sandbox's loopback.
      const lines = await runSignedInStep(plan, secret, { browser: browser!, waitReady: defaultWaitReady });
      return { exitCode: 0, stdout: Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "utf8"), stderr: "" };
    },
  };
  const signal = AbortSignal.timeout(180_000);
  let uploaded: Uint8Array | undefined;
  const input = (extra: Partial<BrowserEvidenceWorkInput> = {}): Parameters<typeof saveBrowserEvidence>[0] => ({
    recipe: { startCommand: "unused", port, routes: [], mask: [] },
    repositories: [{ repositoryId: "web", directory: app, baseCommitSha: BASE_COMMIT }], candidateTrees: new Map([["web", "1".repeat(40)]]), rootPath: root, runners: localRunners(root, calls.spawned),
    sandboxName: "sandboxName" in over ? over.sandboxName : SANDBOX, originalCode, docker: docker as never, executorImage: "executorImage" in over ? over.executorImage : IMAGE, signal, budgetMs: 170_000,
    seccompProfile: () => "/opt/seccomp/executor.json", signedIn: dispatch, signedInRunnerFor: createSignedInRunnerFor({ egressControlled: () => true }),
    sink: async (bytes) => { uploaded = bytes; }, progress: async () => undefined,
    collect: async () => ({ isolation: "sandbox", durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }),
    ...extra,
  });
  const rows = (): SignedInUnitRow[] => (uploaded === undefined ? [] : (decodeBrowserEvidenceUpload(uploaded).signedIn ?? []) as SignedInUnitRow[]);
  return { root, calls, input, rows, bytes: () => uploaded, port };
}
const tmpRunDirs = async (): Promise<string[]> => (await readdir(tmpdir())).filter((name) => name.startsWith("rovara-signed-in-"));

describe.skipIf(skipWithoutChromium)("the worker's signed-in runner, end to end in a real Chromium", () => {
  it("proves that the admin sees the button and the member does not: failed on the base code, passes on the change", async () => {
    const before = await tmpRunDirs();
    const w = await world("candidate");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", signIn: { by: "app" }, sessionPath: "a" });
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(row.sides.base.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    expect(row.sides.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    // The broker's own reading of exactly this row: the requirement is proven by the signed-in browser check.
    expect(signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows: [row] })).toEqual([{ claimId: "1", result: "proven", reason: "proven" }]);
    // The base code was shown for the base side and the agent's files were put back; both apps ran as sandbox commands, one per side, and each stopped.
    expect(w.calls.swaps).toEqual(["base", "restored"]);
    expect(w.calls.spawned.filter((entry) => entry.startsWith("/bin/sh"))).toHaveLength(2);
    // One container per role per side; the run's own folder in the sandbox is gone.
    expect(w.calls.docker).toHaveLength(4);
    expect(await tmpRunDirs()).toEqual(before);
    expect(JSON.parse(await readFile(join(w.root, "app", "features.json"), "utf8"))).toEqual({ exportCsvFor: "admin" });
  }, 240_000);

  it("is not proven when the button shows to the member too (the control)", async () => {
    const w = await world("leak");
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    if (row?.status !== "ran") throw new Error("the unit did not run");
    expect(row.sides.candidate.roles["member"]?.assertions["pc2.2"]).toBe("fail");
    expect(signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows: [row] })[0]).toMatchObject({ result: "failed", reason: "candidate_fails" });
  }, 240_000);

  it("runs Chromium only in the executor container on the sandbox's network, and puts no account or session value in any argument, any line it keeps or the upload", async () => {
    const w = await world("candidate");
    await saveBrowserEvidence(w.input());
    for (const call of w.calls.docker) {
      const args = call.args.join(" ");
      expect(args).toContain(`--network container:${SANDBOX}`);
      expect(args).toContain(`-e ${SIGNED_IN_STEP_SECRET_ENV}`);
      expect(args).toContain("--cap-drop=ALL");
      expect(args).toContain("seccomp=/opt/seccomp/executor.json");
      expect(args).toContain("--read-only");
      expect(args).toContain(IMAGE);
      const secret = decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV]);
      expect(secret).toBeDefined();
      // The account is in the one environment variable, never in an argument.
      expect(args).not.toContain(secret!.account.password);
      expect(args).not.toContain(secret!.account.email);
      expect(Object.keys(call.env ?? {})).toEqual([SIGNED_IN_STEP_SECRET_ENV]);
    }
    const uploaded = Buffer.from(w.bytes()!).toString("utf8");
    for (const call of w.calls.docker) {
      const secret = decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV])!;
      expect(uploaded).not.toContain(secret.account.password);
      expect(uploaded).not.toContain(secret.account.email);
    }
    expect(uploaded).not.toMatch(/app_session|Access denied|Export CSV/u);
  }, 240_000);

  it("never runs on this machine without a sandbox, an executor image or the pinned profile: every unit is a row 'Couldn't check', and nothing is started", async () => {
    for (const over of [{ executorImage: undefined }, { sandboxName: undefined }, { executorImage: "--privileged" }] as const) {
      const w = await world("candidate", over);
      expect(await saveBrowserEvidence(w.input())).toBe(true);
      expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "session_path_not_available" }]);
      expect(w.calls.spawned).toEqual([]);
      expect(w.calls.docker).toEqual([]);
      expect(w.calls.swaps).toEqual([]);
    }
    const w = await world("candidate");
    const noProfile = w.input({ seccompProfile: () => { throw new Error("no profile"); } });
    // The runner takes its profile from its own option, then the run's; a run whose profile cannot be verified is not run.
    expect(await saveBrowserEvidence({ ...noProfile, signedInRunnerFor: createSignedInRunnerFor({ egressControlled: () => true, seccompProfile: () => { throw new Error("no profile"); } }) })).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "session_path_not_available" }]);
    expect(w.calls.spawned).toEqual([]);
  }, 60_000);

  it("is 'Couldn't check' for an app that does not read Rovara's accounts file: path a has no accounts the app knows", async () => {
    const w = await world("candidate", { auth: { env: [{ name: "SESSION_SECRET", kind: "rovara_makes" }] } });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "no_session_path" }]);
    expect(w.calls.docker).toEqual([]);
  }, 60_000);

  it("a container that fails or prints nothing readable is a sign-in that did not work, never a pass", async () => {
    const w = await world("candidate");
    const failing = { ...w.input(), docker: { run: async () => ({ code: 0, stdout: "", stderr: "" }), execBytes: async () => ({ exitCode: 1, stdout: Buffer.from("not json"), stderr: "x" }) } as never };
    expect(await saveBrowserEvidence(failing)).toBe(true);
    const [row] = w.rows();
    // The sides are kept (every role's sign-in "failed"), and the rule reads that as "Couldn't check: sign in failed", never as a pass or a fail.
    expect(row).toMatchObject({ claimId: "1", status: "ran", signIn: { by: "app" } });
    expect(signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows: row === undefined ? [] : [row] })).toEqual([{ claimId: "1", result: "could_not_check", reason: "sign_in_failed" }]);
  }, 120_000);
});

describe("the step's lines are read strictly", () => {
  const ids = ["pc1.1", "pc1.2"];
  const text = (...lines: unknown[]) => Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const ok = { t: "signin", status: "ok" };
  it("takes one sign-in, the verdicts of the assertions asked for, once each, and the blocked count", () => {
    const read = parseSignedInStepOutput(text({ t: "issued", kind: "cookie", name: "app_session", value: "v".repeat(12), httpOnly: true, minted: false }, ok, { t: "verdict", id: "pc1.1", result: "pass" }, { t: "verdict", id: "pc1.2", result: "fail" }, { t: "blocked", count: 3 }), ids);
    expect(read?.signIn).toBe("ok");
    expect([...read!.verdicts]).toEqual([["pc1.1", "pass"], ["pc1.2", "fail"]]);
    expect(read?.blocked).toBe(3);
    expect(read?.issued).toHaveLength(1);
  });
  it("is no answer at all for a second sign-in, a verdict for an assertion nobody asked for or twice, a verdict before or without a sign-in that worked, a line of another shape, or nothing", () => {
    for (const bad of [
      text(ok, ok), text(ok, { t: "verdict", id: "pc9.9", result: "pass" }), text(ok, { t: "verdict", id: "pc1.1", result: "pass" }, { t: "verdict", id: "pc1.1", result: "pass" }),
      text({ t: "verdict", id: "pc1.1", result: "pass" }, ok), text({ t: "signin", status: "failed" }, { t: "verdict", id: "pc1.1", result: "pass" }), text(ok, { t: "page", words: "Export CSV" }), text({ t: "blocked", count: 0 }), Buffer.alloc(0),
    ]) expect(parseSignedInStepOutput(bad, ids)).toBeUndefined();
    expect(parseSignedInStepOutput(Buffer.from("not json\n"), ids)).toBeUndefined();
  });
  it("builds the container arguments with the sandbox's network and nothing else shared, and refuses an option-shaped image or name", () => {
    const args = signedInStepArgs({ image: IMAGE, sandbox: SANDBOX, name: "rovara-si-abc", seccompProfile: "/p.json", plan: "abc" });
    expect(args.slice(0, 9)).toEqual(["run", "--rm", "--pull=never", "--name", "rovara-si-abc", "--label", "rovara.browser-evidence=1", "--network", `container:${SANDBOX}`]);
    expect(args.at(-1)).toBe("abc");
    expect(args.some((arg) => /^(--volume|-v|--mount|--privileged|--pid(=|$)|--ipc|--env-file)/u.test(arg))).toBe(false);
    expect(() => signedInStepArgs({ image: "--privileged", sandbox: SANDBOX, name: "x", seccompProfile: "/p", plan: "abc" })).toThrow();
    expect(() => signedInStepArgs({ image: IMAGE, sandbox: "a b", name: "x", seccompProfile: "/p", plan: "abc" })).toThrow();
  });
});

describe("the sandbox's file and process operations go through the sandbox's runner", () => {
  it("makes a 0600 file once, lists, reads, removes, and maps this process's Node to the sandbox's own", async () => {
    const root = await mkdtemp(join(tmpdir(), "signed-in-sandbox-ops-"));
    roots.push(root);
    await mkdir(join(root, "app"));
    const spawned: string[] = [];
    const runner = sandboxRunnerOver({ runners: localRunners(root, spawned) } as never, "app", AbortSignal.timeout(60_000));
    const dir = join(root, "app", "test", "nested");
    expect(await runner.ensureDir(dir)).toBe(join(root, "app", "test"));
    expect(await runner.ensureDir(dir)).toBeUndefined();
    const file = join(dir, "helper.cjs");
    const content = "x".repeat(8_000);
    await runner.writeFile(file, content);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // Never over a file that is there: the helper is made by the run only.
    await expect(runner.writeFile(file, "y")).rejects.toThrow();
    expect(await runner.readTextIfExists(file)).toBe(content);
    expect(await runner.readTextIfExists(join(dir, "none"))).toBeUndefined();
    expect(await runner.listDir(dir)).toEqual(["helper.cjs"]);
    expect(await runner.listDir(join(dir, "missing"))).toEqual([]);
    await expect(runner.removeEmptyDir(dir)).rejects.toThrow();
    await runner.removeFile(file);
    await runner.removeEmptyDir(dir);
    const ran = await runner.run({ command: process.execPath, args: ["-e", "process.stdout.write(process.env.ROVARA_X)"], cwd: join(root, "app"), env: { ROVARA_X: "hello" }, timeoutMs: 20_000 });
    expect(ran).toMatchObject({ code: 0, timedOut: false, stdout: "hello" });
    // The run's command is a sandbox command named `node`, never this machine's own path.
    expect(spawned.at(-1)).toBe("node -e");
    // A file too large for the command's environment is refused, not cut.
    await expect(runner.writeFile(join(root, "big"), "z".repeat(60_000))).rejects.toThrow();
  }, 120_000);
});

describe("the runner is the same in every environment", () => {
  const IMAGE_ENV = "111122223333.dkr.ecr.us-east-1.amazonaws.com/rovara-executor@sha256:" + "a".repeat(64);
  it("a worker has it exactly when it has the executor image: no per-environment switch", () => {
    expect([signedInRunnerAvailable({}), signedInRunnerAvailable({ EXECUTOR_IMAGE: "" }), signedInRunnerAvailable({ EXECUTOR_IMAGE: "--privileged" }), signedInRunnerAvailable({ EXECUTOR_IMAGE: IMAGE_ENV }), signedInRunnerAvailable({ EXECUTOR_IMAGE: ` ${IMAGE_ENV} ` })]).toEqual([false, false, false, true, true]);
    expect(signedInRunnerFeatures(undefined)).toEqual([]);
    expect(signedInRunnerFeatures(createSignedInRunnerFor())).toEqual(["task.signedInRunner.v1"]);
  });
  it("main.ts builds it from that check alone, and no setting of any environment names it", () => {
    expect(readFileSync(join(process.cwd(), "packages/worker/src/main.ts"), "utf8")).toContain("signedInRunnerAvailable(process.env) ? createSignedInRunnerFor() : undefined");
    for (const file of ["infra/lib/control-plane.ts", "infra/lib/app.ts", "scripts/release-data/control-plane.ts", "scripts/release-data/parity-allowlist.json", "packages/worker/ec2/boot.sh", "packages/contracts/src/session.ts"]) {
      expect(readFileSync(join(process.cwd(), file), "utf8")).not.toMatch(/signed[-_ ]?in[-_ ]?checks/iu);
    }
  });
});
