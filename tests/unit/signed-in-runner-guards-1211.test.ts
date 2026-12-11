// Review findings R1, R3, R4 and R5 of the signed-in runner (12-11), with the runner's own seams and no Chromium: the sandbox's runner and the step container are fakes that record what they were asked.
import { describe, expect, it } from "vitest";
import { SignedInDispatchSchema, signedInUnitsOf, type SignedInCheck } from "@agentx/contracts";
import { verifiedAppOf, type SignedInUnitRunner } from "@agentx/verifier";
import { decodeSignedInStepPlan } from "../../packages/verifier/src/executor/signed-in-step.js";
import type { BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createSignedInRunnerFor } from "../../packages/worker/src/signed-in-runner.js";
import { AgentFilesRestoreError } from "../../packages/worker/src/verification/original-code.js";

const SANDBOX = "agentx-task-guard-abcd1234";
const IMAGE = "rovara-e2e-executor:test";
const exportButton = { role: "button", name: "Export CSV" } as const;
const checksOf = (claim: string, first: number): SignedInCheck[] => [
  { id: `sc${String(first)}`, proves: [claim], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: `sc${String(first + 1)}`, proves: [claim], role: "member", route: "/orders", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }, { kind: "hidden", by: exportButton }] },
];
const dispatch = SignedInDispatchSchema.parse({
  schemaVersion: "signed-in-dispatch/v1", checks: [...checksOf("1", 1), ...checksOf("2", 3)],
  claims: [{ claimId: "1", text: "Admins see an Export CSV button." }, { claimId: "2", text: "Members do not see an Export CSV button." }],
  app: { start: "node server.mjs", port: 4311, health: "/health", pages: ["/orders"], services: [], env: [] },
  auth: { library: "custom", stack: "node", sessionKind: "cookie-store", secretEnv: "SESSION_SECRET", env: [{ name: "ROVARA_ACCOUNTS_FILE", kind: "rovara_makes" }, { name: "SESSION_SECRET", kind: "rovara_makes" }], signUp: false, repoLogin: [], confirmed: false },
});
const units = signedInUnitsOf(dispatch.checks, dispatch.claims).flatMap((entry) => (entry.unit === undefined ? [] : [entry.unit]));
const app = verifiedAppOf(dispatch);

type Spy = { started: number; steps: number; removals: Array<{ aborted: boolean }>; removalDone: number; clock: { t: number } };

/** A work input whose sandbox runner and step container answer like a healthy run (the app stays up until it is aborted), and record what they saw. */
function world(over: { onBase?: () => Promise<void>; abortOnStep?: AbortController } = {}) {
  const spy: Spy = { started: 0, steps: 0, removals: [], removalDone: 0, clock: { t: 1_000_000 } };
  const work = {
    recipe: { startCommand: "unused", port: 4311, routes: [], mask: [] },
    repositories: [{ repositoryId: "web", directory: "/ws/app", baseCommitSha: "e".repeat(40) }], candidateTrees: new Map(), rootPath: "/ws",
    runners: {
      kind: "sandbox",
      runProjectCommand: (command: { executable: string; args: string[]; env?: Record<string, string> }, signal: AbortSignal) => new Promise((resolveRun, reject) => {
        if (command.executable === "/bin/sh") {
          spy.started += 1;
          const done = () => resolveRun({ exitCode: null, timedOut: false, stdout: "", stderr: "" });
          if (signal.aborted) { done(); return; }
          signal.addEventListener("abort", done, { once: true });
          return;
        }
        const script = command.args[1] ?? "";
        if (script.includes("rmSync")) {
          // The real runner refuses a command whose signal is already aborted.
          spy.removals.push({ aborted: signal.aborted });
          if (signal.aborted) { reject(new Error("aborted")); return; }
          spy.removalDone += 1;
        }
        // The port probe, the folder and the accounts file: all succeed.
        resolveRun({ exitCode: 0, timedOut: false, stdout: "", stderr: "" });
      }),
    },
    sandboxName: SANDBOX, executorImage: IMAGE, seccompProfile: () => "/opt/seccomp/executor.json",
    originalCode: () => ({ async run<T>(callback: () => Promise<T>) { const result = await callback(); await over.onBase?.(); return result; } }),
    docker: {
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      execBytes: async (args: readonly string[]) => {
        spy.steps += 1;
        over.abortOnStep?.abort();
        const plan = decodeSignedInStepPlan(args.at(-1));
        const lines = [{ t: "signin", status: "ok" }, ...(plan?.assertions ?? []).map((assertion) => ({ t: "verdict", id: assertion.id, result: "pass" })), { t: "blocked", count: 0 }];
        return { exitCode: 0, stdout: Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join("")), stderr: "" };
      },
    },
    signal: new AbortController().signal, budgetMs: 600_000,
  } as unknown as BrowserEvidenceWorkInput;
  return { work, spy };
}
const run = (runner: SignedInUnitRunner, unit: (typeof units)[number], signal: AbortSignal = new AbortController().signal) => runner({ unit, app, signal });

describe("R1: without a real control of the app's egress a unit is never proven", () => {
  it("the production runner (no egress control) ends the unit 'Couldn't check: egress_unverified' and starts nothing", async () => {
    const { work, spy } = world();
    const result = await run(createSignedInRunnerFor()(work, () => undefined), units[0]!);
    expect(result.proof).toMatchObject({ status: "couldnt_check", reason: "egress_unverified" });
    expect(result.output.sides).toBeUndefined();
    expect([spy.started, spy.steps]).toEqual([0, 0]);
  });
  it("a runner told the app has nowhere to go runs both sides", async () => {
    const { work, spy } = world();
    const result = await run(createSignedInRunnerFor({ egressControlled: () => true })(work, () => undefined), units[0]!);
    expect(result.output.sides).toBeDefined();
    expect(spy.started).toBe(2);
  });
});

describe("R3: the side's folder is removed even when the unit is cancelled", () => {
  it("removes it with a signal of its own, not the unit's", async () => {
    const cancel = new AbortController();
    const { work, spy } = world({ abortOnStep: cancel });
    await run(createSignedInRunnerFor({ egressControlled: () => true })(work, () => undefined), units[0]!, cancel.signal).catch(() => undefined);
    expect(spy.removals.length).toBeGreaterThan(0);
    expect(spy.removals.every((removal) => !removal.aborted)).toBe(true);
    expect(spy.removalDone).toBe(spy.removals.length);
  });
});

describe("R4: each unit has its own time window", () => {
  it("a second unit that starts long after the first still runs", async () => {
    const { work, spy } = world();
    const runner = createSignedInRunnerFor({ egressControlled: () => true, now: () => spy.clock.t })(work, () => undefined);
    const first = await run(runner, units[0]!);
    expect(first.output.sides).toBeDefined();
    spy.clock.t += 10 * 60_000;
    const second = await run(runner, units[1]!);
    expect(second.output.sides?.base.app).toBe("ready");
    expect(second.output.sides?.candidate.app).toBe("ready");
  });
});

describe("R5: a workspace fault on the base side ends the unit at once", () => {
  it("does not start the candidate side, and tells the fault", async () => {
    const fault = new AgentFilesRestoreError("not restored");
    const faults: Error[] = [];
    const { work, spy } = world({ onBase: async () => { throw fault; } });
    await run(createSignedInRunnerFor({ egressControlled: () => true })(work, (error) => faults.push(error)), units[0]!);
    expect(faults).toEqual([fault]);
    expect(spy.started).toBe(1);
  });
});
