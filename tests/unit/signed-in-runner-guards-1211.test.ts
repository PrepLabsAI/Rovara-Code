// Review findings R1, R3, R4 and R5 of the signed-in runner (12-11), with the runner's own seams and no Chromium: the sandbox's runner and the step container are fakes that record what they were asked.
import { describe, expect, it } from "vitest";
import { SIGNED_IN_NETWORK_NOTE, SIGNED_IN_REASONS, SIGNED_IN_ROW_NOT_RUN_REASONS, SignedInDispatchSchema, SignedInUnitRowSchema, signedInRequirementProofOf, signedInUnitsOf, type PlanDocument, type SignedInCheck, type SignedInUnitRow } from "@agentx/contracts";
import { planDocument } from "../support/plan-documents.js";
import { buildProofTable, signedInInputOf } from "../../packages/broker/src/core/proof/proof-table.js";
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
const planOf = (): PlanDocument => planDocument({ claims: [{ id: "1", text: "Admins see an Export CSV button." }], signedInChecks: checksOf("1", 1) });

type Spy = { started: number; steps: number; removals: Array<{ aborted: boolean }>; removalDone: number; clock: { t: number } };

/** A work input whose sandbox runner and step container answer like a healthy run (the app stays up until it is aborted), and record what they saw. */
function world(over: { onBase?: () => Promise<void>; abortOnStep?: AbortController; failOnBase?: (id: string) => boolean } = {}) {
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
        const lines = [{ t: "signin", status: "ok" }, ...(plan?.assertions ?? []).map((assertion) => ({ t: "verdict", id: assertion.id, result: plan?.side === "base" && over.failOnBase?.(assertion.id) === true ? "fail" : "pass" })), { t: "blocked", count: 0 }];
        return { exitCode: 0, stdout: Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join("")), stderr: "" };
      },
    },
    signal: new AbortController().signal, budgetMs: 600_000,
  } as unknown as BrowserEvidenceWorkInput;
  return { work, spy };
}
const run = (runner: SignedInUnitRunner, unit: (typeof units)[number], signal: AbortSignal = new AbortController().signal) => runner({ unit, app, signal });

describe("option A (owner 2026-12-12): a signed-in unit runs without shutting the app off from the network", () => {
  it("the production runner (no options at all) starts both sides and is not ended by an egress check", async () => {
    const { work, spy } = world();
    const result = await run(createSignedInRunnerFor()(work, () => undefined), units[0]!);
    expect(result.output.sides).toBeDefined();
    expect(result.proof.reason).not.toBe("egress_unverified");
    expect(spy.started).toBe(2);
    expect(spy.steps).toBeGreaterThan(0);
  });
  it("can end Proven when the admin's positive fails on the base and holds on the change, and the record says the network was limited, not blocked", async () => {
    const { work } = world({ failOnBase: (id) => id === units[0]!.roleChecks[0]!.positive });
    const result = await run(createSignedInRunnerFor()(work, () => undefined), units[0]!);
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
    const { sides, signIn } = result.output;
    const row: SignedInUnitRow = { claimId: "1", status: "ran", sessionPath: result.output.sessionPath, signIn, sides: sides! };
    const verdict = signedInRequirementProofOf({ checks: dispatch.checks, claims: dispatch.claims, rows: [row] }).find((item) => item.claimId === "1");
    expect(verdict).toMatchObject({ result: "proven", reason: "proven" });
    const table = buildProofTable({ plan: planOf(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(planOf(), [row]) });
    const evidence = table.rows.find((item) => item.claimId === "1")?.evidence ?? [];
    expect(evidence).toEqual([{ kind: "signed_in", label: `Proven: signed-in browser check; ${SIGNED_IN_NETWORK_NOTE}`, state: "proven" }]);
    expect(SIGNED_IN_NETWORK_NOTE).toBe("network limited by allow-list, not blocked");
  });
  it("a unit that did not run says nothing about the network (no verdict was reached)", () => {
    const table = buildProofTable({ plan: planOf(), checkResults: [], scenarioRows: [], testProof: undefined, candidateDigest: undefined, ...signedInInputOf(planOf(), [{ claimId: "1", status: "not_run", reason: "sign_in_failed" }]) });
    expect((table.rows.find((item) => item.claimId === "1")?.evidence ?? []).map((item) => item.label).join(" ")).not.toContain(SIGNED_IN_NETWORK_NOTE);
  });
  it("a 'ran' row with no sign-in mark is refused (an older executor's stand-in run would otherwise read as the app's real sign-in)", () => {
    const sides = { app: "ready" as const, egressAttempts: 0, roles: {} };
    expect(SignedInUnitRowSchema.safeParse({ claimId: "1", status: "ran", sessionPath: "c", sides: { base: sides, candidate: sides } }).success).toBe(false);
    expect(SignedInUnitRowSchema.safeParse({ claimId: "1", status: "ran", sessionPath: "c", signIn: { by: "app" }, sides: { base: sides, candidate: sides } }).success).toBe(true);
  });
  it("the reason `egress_unverified` no longer exists anywhere a row or a result can name it", () => {
    expect((SIGNED_IN_REASONS as readonly string[]).includes("egress_unverified")).toBe(false);
    expect((SIGNED_IN_ROW_NOT_RUN_REASONS as readonly string[]).includes("egress_unverified")).toBe(false);
    expect(SignedInUnitRowSchema.safeParse({ claimId: "1", status: "not_run", reason: "egress_unverified" }).success).toBe(false);
  });
});

describe("R3: the side's folder is removed even when the unit is cancelled", () => {
  it("removes it with a signal of its own, not the unit's", async () => {
    const cancel = new AbortController();
    const { work, spy } = world({ abortOnStep: cancel });
    await run(createSignedInRunnerFor()(work, () => undefined), units[0]!, cancel.signal).catch(() => undefined);
    expect(spy.removals.length).toBeGreaterThan(0);
    expect(spy.removals.every((removal) => !removal.aborted)).toBe(true);
    expect(spy.removalDone).toBe(spy.removals.length);
  });
});

describe("R4: each unit has its own time window", () => {
  it("a second unit that starts long after the first still runs", async () => {
    const { work, spy } = world();
    const runner = createSignedInRunnerFor({ now: () => spy.clock.t })(work, () => undefined);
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
    await run(createSignedInRunnerFor()(work, (error) => faults.push(error)), units[0]!);
    expect(faults).toEqual([fault]);
    expect(spy.started).toBe(1);
  });
});
