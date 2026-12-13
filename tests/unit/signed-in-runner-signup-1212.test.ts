// SIGNEDIN-SIGNUP: signed-in checks on the hosted worker, path b: an app whose sign-in is its own sign-up form, with the per-role setup the plan carried (and the person approved).
//
// What is real: `saveBrowserEvidence` with the production runner `createSignedInRunnerFor`, the host's `runSignedInOnHost` (path choice, the register, the verdict), the fixture app as a separate process on each side's code, the app's own commands
// (`set-role.mjs`, `make-user.mjs`) run through the sandbox's runner, the fake inbox (its real SMTP server and read API, started in this process from the container's arguments), and the step program in a real Chromium (skipped where none
// is installed; CI installs one). What stands in for Docker is the seam: `run` answers the inbox's container and `execBytes` runs the step program's function in this process.
import { mkdtemp, mkdir, cp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SIGNED_IN_NETWORK_NOTE, SignedInDispatchSchema, shellCommandText, decodeBrowserEvidenceUpload, signedInRequirementProofOf, type PlanDocument, type SignedInCheck, type SignedInUnitRow, type SignUpSetup } from "@agentx/contracts";
import { defaultWaitReady } from "../../packages/verifier/src/executor/browser-evidence-entry.js";
import { SIGNED_IN_INBOX_ENTRY, startInbox, type RunningInbox } from "../../packages/verifier/src/executor/signed-in-inbox.js";
import { SIGNED_IN_STEP_SECRET_ENV, decodeSignedInStepPlan, decodeSignedInStepSecret, runSignedInStep } from "../../packages/verifier/src/executor/signed-in-step.js";
import { buildProofTable, signedInInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { saveBrowserEvidence, type BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createSignedInRunnerFor, inboxArgs } from "../../packages/worker/src/signed-in-runner.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";
import { chromiumMustBeInstalledOnCi, skipWithoutChromium } from "../support/chromium-required.js";
import { planDocument } from "../support/plan-documents.js";
import { freePort, localRunners } from "../support/signed-in-world.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/signed-in-signup-app");
const SANDBOX = "agentx-task-signup-abcd1234";
const IMAGE = "rovara-e2e-executor:test";
const BASE_COMMIT = "e".repeat(40);
const CLAIM_TEXT = 'Admins see an "Export CSV" button on the orders page and members do not.';
const exportButton = { role: "button", name: "Export CSV" } as const;
const CHECKS: SignedInCheck[] = [
  { id: "sc1", proves: ["1"], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: ["1"], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];
const AUTH = { library: "custom", stack: "node", sessionKind: "memory", env: [], signUp: true, repoLogin: [], confirmed: true } as const;
const MAIL = { hostEnv: "SMTP_HOST", portEnv: "SMTP_PORT" } as const;
const SET_ADMIN = { executable: "node", args: ["set-role.mjs", "{{email}}", "admin"] };

/** Admin and member both sign up through the form, and both confirm by email; the admin is given its role by the app's own command. */
const FORM_SETUP: SignUpSetup = { roles: [
  { role: "admin", how: "form", path: "/signup", confirmByEmail: true, setRole: SET_ADMIN },
  { role: "member", how: "form", path: "/signup", confirmByEmail: true },
], mail: MAIL };

let browser: Browser | undefined;
const roots: string[] = [];
const inboxes: RunningInbox[] = [];
beforeAll(async () => { if (!skipWithoutChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
afterEach(async () => {
  while (inboxes.length > 0) await inboxes.pop()!.close();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Calls = { docker: string[][]; steps: Array<{ args: readonly string[]; env: Readonly<Record<string, string>> | undefined; plan: ReturnType<typeof decodeSignedInStepPlan> }>; appEnvs: Array<Readonly<Record<string, string>>>; shell: string[]; viaShell: string[]; mails: string[] };
type Over = { setup?: SignUpSetup | undefined; start?: string; failInbox?: true };

async function world(over: Over = {}) {
  const root = await mkdtemp(join(tmpdir(), "signed-in-signup-"));
  roots.push(root);
  await cp(join(FIXTURE, "server.mjs"), join(root, "server.mjs"));
  const app = join(root, "app");
  await mkdir(app);
  for (const name of ["set-role.mjs", "make-user.mjs"]) await cp(join(FIXTURE, name), join(app, name));
  const features = join(app, "features.json");
  const candidateFeatures = await readFile(join(FIXTURE, "candidate", "features.json"), "utf8");
  const baseFeatures = await readFile(join(FIXTURE, "base", "features.json"), "utf8");
  await writeFile(features, candidateFeatures);
  const calls: Calls = { docker: [], steps: [], appEnvs: [], shell: [], viaShell: [], mails: [] };
  const originalCode: BrowserEvidenceWorkInput["originalCode"] = (): OriginalCode => ({
    async run(work) { await writeFile(features, baseFeatures); try { return await work(); } finally { await writeFile(features, candidateFeatures); } },
  });
  const port = await freePort();
  const setup = "setup" in over ? over.setup : FORM_SETUP;
  const confirms = setup?.roles.some((role) => role.how === "form" && role.confirmByEmail) === true;
  const start = over.start ?? `MAILER=${confirms ? "smtp" : "console"} ${confirms ? "" : "CONFIRM=off "}DATA_DIR="$ROVARA_DATA_DIR" "${process.execPath}" ../server.mjs`;
  const dispatch = SignedInDispatchSchema.parse({
    schemaVersion: "signed-in-dispatch/v1", checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }],
    app: { start, port, health: "/health", pages: ["/orders"], services: [], env: [] }, auth: AUTH, ...(setup === undefined ? {} : { signUp: setup }),
  });
  const sandbox = localRunners(root, []);
  const runners: BrowserEvidenceWorkInput["runners"] = { kind: "sandbox", runProjectCommand: (command, signal, session) => { if (command.executable === "/bin/sh") {
        const line = command.args[1] ?? "";
        if (line.startsWith("MAILER")) calls.appEnvs.push({ ...command.env }); else calls.viaShell.push(line);
      } else if (command.executable === "node" && command.args[0] !== "-e") calls.shell.push(shellCommandText(command));
      return sandbox.runProjectCommand(command, signal, session); } };
  const running = new Map<string, RunningInbox>();
  const docker = {
    run: async (args: readonly string[]) => {
      if (args[0] === "run") {
        calls.docker.push([...args]);
        if (over.failInbox === true) return { exitCode: 125, stdout: "", stderr: "no", signal: undefined };
        const ports = args.slice(-2).map(Number);
        const inbox = await startInbox({ smtpPort: ports[0]!, httpPort: ports[1]! });
        inboxes.push(inbox);
        running.set(args[args.indexOf("--name") + 1]!, inbox);
        return { exitCode: 0, stdout: "container-id", stderr: "" };
      }
      if (args[0] === "rm") { const inbox = running.get(args.at(-1)!); if (inbox !== undefined) { calls.mails.push(...inbox.mails().map((mail) => mail.raw)); await inbox.close(); running.delete(args.at(-1)!); } }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    execBytes: async (args: readonly string[], options: { env?: Readonly<Record<string, string>> }) => {
      const plan = decodeSignedInStepPlan(args.at(-1));
      calls.steps.push({ args, env: options.env, plan });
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
    sandboxName: SANDBOX, originalCode, docker: docker as never, executorImage: IMAGE, signal: AbortSignal.timeout(220_000), budgetMs: 210_000,
    seccompProfile: () => "/opt/seccomp/executor.json", signedIn: dispatch, signedInRunnerFor: createSignedInRunnerFor({}),
    sink: async (bytes) => { uploaded = bytes; }, progress: async () => undefined,
    collect: async () => ({ isolation: "sandbox", durationMs: 5, routes: [], notShown: [], moreNotShown: 0, notRun: "no_changed_page" }),
  });
  const rows = (): SignedInUnitRow[] => (uploaded === undefined ? [] : (decodeBrowserEvidenceUpload(uploaded).signedIn ?? []) as SignedInUnitRow[]);
  return { calls, input, rows, bytes: () => uploaded, root };
}
const proofOf = (rows: SignedInUnitRow[]) => signedInRequirementProofOf({ checks: CHECKS, claims: [{ claimId: "1", text: CLAIM_TEXT }], rows });
const planOf = (): PlanDocument => planDocument({ claims: [{ id: "1", text: CLAIM_TEXT }], signedInChecks: CHECKS, signUpSetup: FORM_SETUP });

describe("the fake inbox's container", () => {
  it("is the executor image on the task sandbox's own namespace, with nothing added and a self-expiry", () => {
    const args = inboxArgs({ image: IMAGE, sandbox: SANDBOX, name: "rovara-si-inbox-abc", smtpPort: 41_000, httpPort: 46_000 });
    const text = args.join(" ");
    expect(text).toContain(`--network container:${SANDBOX}`);
    expect(text).toContain("--cap-drop=ALL");
    expect(text).toContain("--read-only");
    expect(text).toContain("ROVARA_INBOX_LIFETIME_MS=900000");
    expect(text).toContain(`${SIGNED_IN_INBOX_ENTRY} 41000 46000`);
    expect(text).not.toMatch(/--privileged|--add-host|--publish|-p /u);
    expect(() => inboxArgs({ image: IMAGE, sandbox: SANDBOX, name: "rovara-si-inbox-abc", smtpPort: 80, httpPort: 46_000 })).toThrow();
  });
});

describe.skipIf(skipWithoutChromium)("hosted worker, path b: the plan's sign-up setup runs in the sandbox", () => {
  it("two roles that sign up through the form and confirm by mail: Proven (fails on base, holds on the change), through the fake inbox, with no credential in the record", async () => {
    const w = await world();
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(row).toMatchObject({ claimId: "1", status: "ran", sessionPath: "b" });
    if (row?.status !== "ran") throw new Error(`the unit did not run: ${JSON.stringify(w.rows())}`);
    expect(row.sides.base.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "fail", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["admin"]).toEqual({ signIn: "ok", assertions: { "pc1.1": "pass", "pc1.2": "pass" } });
    expect(row.sides.candidate.roles["member"]).toEqual({ signIn: "ok", assertions: { "pc2.1": "pass", "pc2.2": "pass" } });
    expect(proofOf([row])).toEqual([{ claimId: "1", result: "proven", reason: "proven" }]);
    // The proof still says the network is limited by the allow-list, not blocked.
    const table = buildProofTable({ plan: planOf(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(planOf(), [row]) });
    expect(JSON.stringify(table.rows.find((item) => item.claimId === "1")?.evidence)).toContain(SIGNED_IN_NETWORK_NOTE);
    // The role command ran in the sandbox's runner (the admin's, once per side), with the run's own address and nothing of the plan changed.
    expect(w.calls.shell.filter((line) => line.startsWith("node set-role.mjs"))).toHaveLength(2);
    // ...run directly as its program and arguments: no plan command ever goes through a shell.
    expect(w.calls.viaShell).toEqual([]);
    // The app was pointed at the inbox by the settings the plan named; the inbox is one container per side on the sandbox's namespace.
    expect(w.calls.appEnvs).toHaveLength(2);
    for (const env of w.calls.appEnvs) { expect(env["SMTP_HOST"]).toBe("127.0.0.1"); expect(Number(env["SMTP_PORT"])).toBeGreaterThanOrEqual(41_000); }
    expect(w.calls.docker).toHaveLength(2);
    for (const run of w.calls.docker) expect(run.join(" ")).toContain(`--network container:${SANDBOX}`);
    // Each role is two steps (sign up, sign in), and the sign-up steps follow the mail.
    expect(w.calls.steps.map((step) => `${step.plan?.signUp?.stage ?? "?"}:${step.plan?.roleProfileId ?? "?"}`)).toEqual(["sign_up:admin", "sign_in:admin", "sign_up:member", "sign_in:member", "sign_up:admin", "sign_in:admin", "sign_up:member", "sign_in:member"]);
    for (const step of w.calls.steps.filter((item) => item.plan?.signUp?.stage === "sign_up")) expect(step.plan?.signUp?.mail?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    // Nothing of the run is in the upload or in any docker argument: not an account, not a password, not the confirmation link or its token.
    const uploaded = Buffer.from(w.bytes()!).toString("utf8");
    const tokens = w.calls.mails.flatMap((raw) => [...raw.matchAll(/token=([a-f0-9]{24})/gu)].map((found) => found[1]!));
    expect(tokens.length).toBeGreaterThan(0);
    for (const token of tokens) { expect(uploaded).not.toContain(token); for (const call of w.calls.steps) expect(call.args.join(" ")).not.toContain(token); for (const run of w.calls.docker) expect(run.join(" ")).not.toContain(token); }
    for (const call of w.calls.steps) {
      const secret = decodeSignedInStepSecret(call.env?.[SIGNED_IN_STEP_SECRET_ENV])!;
      for (const value of [secret.account.password, secret.account.email]) { expect(uploaded).not.toContain(value); expect(call.args.join(" ")).not.toContain(value); }
    }
  }, 280_000);

  it("a role whose account the app's own command makes (a seed), with a form sign-up for the other: Proven, and the password rides only in the command's environment of the sandbox", async () => {
    const setup: SignUpSetup = { roles: [
      { role: "admin", how: "command", command: { executable: "node", args: ["make-user.mjs", "{{email}}", "{{password}}", "{{role}}"] } },
      { role: "member", how: "form", path: "/signup", confirmByEmail: false },
    ] };
    const w = await world({ setup });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    if (row?.status !== "ran") throw new Error(`the unit did not run: ${JSON.stringify(w.rows())}`);
    expect(row).toMatchObject({ sessionPath: "b" });
    expect(proofOf([row])).toEqual([{ claimId: "1", result: "proven", reason: "proven" }]);
    // No mail was asked for, so no inbox was started and the app was given no mail setting.
    expect(w.calls.docker).toEqual([]);
    for (const env of w.calls.appEnvs) expect(env["SMTP_HOST"]).toBeUndefined();
    // The admin is never signed up through the form: its steps are the sign-in only.
    expect(w.calls.steps.filter((step) => step.plan?.roleProfileId === "admin").map((step) => step.plan?.signUp?.stage)).toEqual(["sign_in", "sign_in"]);
    // The command ran with the run's own address and password in the sandbox's runner; the upload holds neither.
    const seed = w.calls.shell.filter((line) => line.startsWith("node make-user.mjs"));
    expect(seed).toHaveLength(2);
    expect(w.calls.viaShell).toEqual([]);
    const uploaded = Buffer.from(w.bytes()!).toString("utf8");
    for (const line of seed) { const password = line.split(" ")[3]!.replaceAll("'", ""); expect(password.length).toBeGreaterThanOrEqual(16); expect(uploaded).not.toContain(password); }
  }, 280_000);

  it("a plan with no approved sign-up setup runs nothing: no command, no inbox, no sign-up (no_session_path)", async () => {
    const w = await world({ setup: undefined });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "no_session_path" }]);
    expect(w.calls.shell).toEqual([]);
    expect(w.calls.docker).toEqual([]);
    expect(w.calls.steps).toEqual([]);
    expect(w.calls.appEnvs).toEqual([]);
    expect(proofOf(w.rows())[0]).toMatchObject({ result: "could_not_check", reason: "no_session_path" });
  }, 120_000);

  it("a setup that cannot tell the roles apart, or that confirms by mail without naming the mail settings, runs nothing (no_session_path)", async () => {
    const same: SignUpSetup = { roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: false }, { role: "member", how: "form", path: "/signup", confirmByEmail: false }] };
    const noMail: SignUpSetup = { roles: [{ role: "admin", how: "form", path: "/signup", confirmByEmail: true, setRole: SET_ADMIN }, { role: "member", how: "form", path: "/signup", confirmByEmail: true }] };
    for (const setup of [same, noMail]) {
      const w = await world({ setup });
      expect(await saveBrowserEvidence(w.input())).toBe(true);
      expect(w.rows()).toEqual([{ claimId: "1", status: "not_run", reason: "no_session_path" }]);
      expect(w.calls.shell).toEqual([]);
      expect(w.calls.docker).toEqual([]);
      expect(w.calls.steps).toEqual([]);
    }
  }, 120_000);

  it("a sign-up the app refuses (the page is not there) is couldn't check (sign_in_failed), never a pass", async () => {
    const setup: SignUpSetup = { roles: [{ role: "admin", how: "form", path: "/no-such-page", confirmByEmail: false, setRole: SET_ADMIN }, { role: "member", how: "form", path: "/signup", confirmByEmail: false }] };
    const w = await world({ setup });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(proofOf(row === undefined ? [] : [row])[0]).toMatchObject({ result: "could_not_check", reason: "sign_in_failed" });
    // The role command is run only after a sign-up that worked.
    expect(w.calls.shell.filter((line) => line.startsWith("node set-role.mjs"))).toEqual([]);
  }, 240_000);

  it("an app that does not read the mail settings the plan named never gets its mail: couldn't check (sign_in_failed)", async () => {
    const w = await world({ start: `MAILER=console DATA_DIR="$ROVARA_DATA_DIR" "${process.execPath}" ../server.mjs` });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    const [row] = w.rows();
    expect(proofOf(row === undefined ? [] : [row])[0]).toMatchObject({ result: "could_not_check", reason: "sign_in_failed" });
  }, 280_000);

  it("a fake inbox that does not start ends the side before the app starts (app_did_not_start), and nothing was run", async () => {
    const w = await world({ failInbox: true });
    expect(await saveBrowserEvidence(w.input())).toBe(true);
    expect(proofOf(w.rows())[0]).toMatchObject({ result: "could_not_check", reason: "app_did_not_start" });
    expect(w.calls.appEnvs).toEqual([]);
    expect(w.calls.steps).toEqual([]);
    expect(w.calls.shell).toEqual([]);
  }, 120_000);
});
