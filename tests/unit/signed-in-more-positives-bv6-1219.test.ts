// BV6 (DEEP-DIVE-BROWSER-VERIFICATION section 8): more than one positive per role in a signed-in check. A role may now show it sees up to four things (the thing the requirement names, and what proves its sign-in worked), with
// exactly one thing it must not see. Every positive is read on both sides, every one must pass on the change, and the proof rule is otherwise rung 3's: a naming positive that failed on the base, and another role's negative on the
// same element. The run's seams are fakes (no Chromium): the plan's units, the rule, the e2e host's order and the worker's step plans.
import { describe, expect, it } from "vitest";
import {
  E2E_ACCOUNTS_FILE_SEED_PROFILE, SIGNED_IN_ROLE_POSITIVES_MAX, SignedInDispatchSchema, SignedInRecipeSchema, SignedInRoleCheckSchema, signedInProofOf, signedInRequirementProofOf, signedInRoleAssertionIdsOf, signedInRoleCheckIssues,
  signedInUnitsOf, type SignedInAssertionResult, type SignedInCheck, type SignedInPageAssertion, type SignedInRoleCheck, type SignedInSide,
} from "@agentx/contracts";
import { verifiedAppOf, type SignedInUnitRunner } from "@agentx/verifier";
import { runSignedInCheck, type SignedInDriver } from "../../packages/verifier/src/executor/signed-in-check.js";
import { createSignedInSecrets } from "../../packages/verifier/src/executor/signed-in-secrets.js";
import { decodeSignedInStepPlan } from "../../packages/verifier/src/executor/signed-in-step.js";
import type { BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { createSignedInRunnerFor } from "../../packages/worker/src/signed-in-runner.js";

const exportButton = { role: "button", name: "Export CSV" } as const;
const heading = { role: "heading", name: "Orders" } as const;
const CLAIM = "Admins see an Export CSV button on the orders page and members do not.";
const roles = [{ profileId: "admin", roleRef: "admin", tenantRef: "rovara" }, { profileId: "member", roleRef: "member", tenantRef: "rovara" }];
const recipe = SignedInRecipeSchema.parse({
  schemaVersion: "signed-in-recipe/v1", origin: "project-profile", seedProfileId: E2E_ACCOUNTS_FILE_SEED_PROFILE, sessionPath: "a",
  form: { path: "/login", emailLabel: "Email", passwordLabel: "Password", submitName: "Sign in" }, roles, network: "internal", egress: "none",
});

/** The admin sees the button AND the page's heading (its sign-in worked); the member sees the heading and not the button. */
const checks = (claim = "1"): SignedInCheck[] => [
  { id: "sc1", proves: [claim], role: "admin", route: "/orders", expect: [{ kind: "visible", by: exportButton }, { kind: "visible", by: heading }, { kind: "hidden", by: { text: "Access denied" } }] },
  { id: "sc2", proves: [claim], role: "member", route: "/orders", expect: [{ kind: "visible", by: heading }, { kind: "hidden", by: exportButton }] },
];
const claims = [{ claimId: "1", text: CLAIM }];

const assertions: SignedInPageAssertion[] = [
  { id: "pc1.1", route: "/orders", kind: "visible", by: exportButton },
  { id: "pc1.2", route: "/orders", kind: "visible", by: heading },
  { id: "pc1.3", route: "/orders", kind: "hidden", by: { text: "Access denied" } },
  { id: "pc2.1", route: "/orders", kind: "visible", by: heading },
  { id: "pc2.2", route: "/orders", kind: "hidden", by: exportButton },
];
const roleChecks: SignedInRoleCheck[] = [{ profileId: "admin", positive: "pc1.1", morePositives: ["pc1.2"], negative: "pc1.3" }, { profileId: "member", positive: "pc2.1", negative: "pc2.2" }];
const side = (admin: SignedInAssertionResult[], member: SignedInAssertionResult[]): SignedInSide => ({
  app: "ready", egressAttempts: 0, roles: {
    admin: { signIn: "ok", assertions: { "pc1.1": admin[0]!, "pc1.2": admin[1]!, "pc1.3": admin[2]! } },
    member: { signIn: "ok", assertions: { "pc2.1": member[0]!, "pc2.2": member[1]! } },
  },
});
const BASE = side(["fail", "pass", "pass"], ["pass", "pass"]);
const CANDIDATE = side(["pass", "pass", "pass"], ["pass", "pass"]);
const proofOf = (over: Partial<Parameters<typeof signedInProofOf>[0]> = {}) => signedInProofOf({ claimText: CLAIM, recipe, assertions, roleChecks, base: BASE, candidate: CANDIDATE, ...over });

describe("a role may have more than one positive", () => {
  it("the plan's unit keeps every positive of a role (one unit, not 'check shape')", () => {
    const [entry] = signedInUnitsOf(checks(), claims);
    expect(entry?.unit).toBeDefined();
    expect(entry!.unit!.roleChecks).toEqual(roleChecks);
    expect(entry!.unit!.assertions.map((assertion) => assertion.id)).toEqual(["pc1.1", "pc1.2", "pc1.3", "pc2.1", "pc2.2"]);
  });
  it("a role check names its first positive, the rest in morePositives, and one negative; the shape is strict", () => {
    expect(SignedInRoleCheckSchema.safeParse(roleChecks[0]).success).toBe(true);
    expect(signedInRoleAssertionIdsOf(roleChecks[0]!)).toEqual(["pc1.1", "pc1.2", "pc1.3"]);
    expect(SignedInRoleCheckSchema.safeParse({ ...roleChecks[0], morePositives: [] }).success).toBe(false);
    expect(SignedInRoleCheckSchema.safeParse({ ...roleChecks[0], morePositives: ["pc1.2", "pc1.4", "pc1.5", "pc1.6"] }).success).toBe(false);
    expect(SignedInRoleCheckSchema.safeParse({ ...roleChecks[0], negatives: ["pc1.3"] }).success).toBe(false);
  });
  it("still needs exactly one negative per role, and at most four positives", () => {
    const twoHidden: SignedInCheck[] = [{ ...checks()[0]!, expect: [{ kind: "visible", by: exportButton }, { kind: "hidden", by: { text: "Access denied" } }, { kind: "hidden", by: { text: "Error" } }] }, checks()[1]!];
    expect(signedInUnitsOf(twoHidden, claims)[0]?.unit).toBeUndefined();
    const five: SignedInCheck[] = [{ ...checks()[0]!, expect: [{ kind: "visible", by: exportButton }, ...["A", "B", "C", "D"].map((text) => ({ kind: "visible" as const, by: { text } })), { kind: "hidden", by: { text: "Access denied" } }] }, checks()[1]!];
    expect(SIGNED_IN_ROLE_POSITIVES_MAX).toBe(4);
    expect(signedInUnitsOf(five, claims)[0]?.unit).toBeUndefined();
    expect(signedInRequirementProofOf({ checks: five, claims, rows: undefined })).toEqual([{ claimId: "1", result: "could_not_check", reason: "check_shape" }]);
  });
  it("refuses a 'positive' that is a hidden assertion, and an id used by two roles", () => {
    expect(signedInRoleCheckIssues(recipe, [{ ...roleChecks[0]!, morePositives: ["pc1.3"] }, roleChecks[1]!], assertions).join(" ")).toContain("the positive assertion pc1.3 is a visible or text assertion");
    expect(signedInRoleCheckIssues(recipe, [{ ...roleChecks[0]!, morePositives: ["pc2.1"] }, roleChecks[1]!], assertions).join(" ")).toContain("assertion pc2.1 belongs to one role");
    expect(signedInRoleCheckIssues(recipe, roleChecks, assertions)).toEqual([]);
  });
});

describe("the rule reads every positive", () => {
  it("is proven when the naming positive fails on the base, every positive passes on the change, and the member's negative is the same element", () => {
    expect(proofOf()).toMatchObject({ status: "proven", reason: "proven" });
  });
  it("is NOT proven when a second positive fails on the change (the admin's heading went missing): every positive must pass", () => {
    expect(proofOf({ candidate: side(["pass", "fail", "pass"], ["pass", "pass"]) })).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
  });
  it("is couldn't check when a second positive has no verdict on either side", () => {
    expect(proofOf({ candidate: side(["pass", "not_run", "pass"], ["pass", "pass"]) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
    expect(proofOf({ base: side(["fail", "not_run", "pass"], ["pass", "pass"]) })).toMatchObject({ status: "couldnt_check", reason: "assertion_not_run" });
  });
  it("a second positive that fails on the base but does not name the requirement does not carry the proof", () => {
    expect(proofOf({ base: side(["pass", "fail", "pass"], ["pass", "pass"]) })).toMatchObject({ status: "not_proven", reason: "test_does_not_name_it" });
  });
  it("a second positive that is the proving one still needs another role's negative on its element", () => {
    const billing = assertions.map((assertion) => (assertion.id === "pc1.2" ? { ...assertion, by: { text: "Billing summary" } } : assertion));
    const named = "Admins see a Billing summary panel on the orders page.";
    expect(proofOf({ claimText: named, assertions: billing, base: side(["pass", "fail", "pass"], ["pass", "pass"]) })).toMatchObject({ status: "not_proven", reason: "no_role_contrast" });
  });
});

/** A host driver that records the ids each role was asked for. */
function recordingDriver(results: (side: string, id: string) => SignedInAssertionResult) {
  const asked: string[] = [];
  const driver: SignedInDriver<{ side: string }> = {
    startApp: async () => "ready", stopApp: async () => undefined, egressAttempts: () => 0, blockedBrowserRequests: () => 0,
    signIn: async ({ side }) => ({ status: "ok", session: { side }, issued: [] }),
    evaluate: async (session, assertion) => { asked.push(`${session.side}:${assertion.id}`); return results(session.side, assertion.id); },
    closeSession: async () => undefined,
  };
  return { driver, asked };
}

describe("the e2e host reads every positive of every role, on both sides", () => {
  it("evaluates the second positive, and a failure of it on the change is 'not proven'", async () => {
    const { driver, asked } = recordingDriver((side, id) => (id === "pc1.1" && side === "base" ? "fail" : side === "candidate" && id === "pc1.2" ? "fail" : "pass"));
    const result = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv: {}, serviceHosts: [], secrets: createSignedInSecrets({ accounts: [], signingSecret: undefined }), driver });
    expect(asked).toEqual(expect.arrayContaining(["base:pc1.2", "candidate:pc1.2"]));
    expect(result.proof).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
  });
  it("is proven when every positive holds on the change", async () => {
    const { driver } = recordingDriver((side, id) => (id === "pc1.1" && side === "base" ? "fail" : "pass"));
    const result = await runSignedInCheck({ recipe, assertions, roleChecks, claimText: CLAIM, appEnv: {}, serviceHosts: [], secrets: createSignedInSecrets({ accounts: [], signingSecret: undefined }), driver });
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
  });
});

// ---- the worker's real runner, with a fake sandbox and step container (as signed-in-runner-guards-1211)

const dispatch = SignedInDispatchSchema.parse({
  schemaVersion: "signed-in-dispatch/v1", checks: checks(), claims: [{ claimId: "1", text: CLAIM }],
  app: { start: "node server.mjs", port: 4311, health: "/health", pages: ["/orders"], services: [], env: [] },
  auth: { library: "custom", stack: "node", sessionKind: "cookie-store", secretEnv: "SESSION_SECRET", env: [{ name: "ROVARA_ACCOUNTS_FILE", kind: "rovara_makes" }, { name: "SESSION_SECRET", kind: "rovara_makes" }], signUp: false, repoLogin: [], confirmed: false },
});
const app = verifiedAppOf(dispatch);

function world(result: (side: string, id: string) => "pass" | "fail") {
  const stepAssertions: string[][] = [];
  const work = {
    recipe: { startCommand: "unused", port: 4311, routes: [], mask: [] },
    repositories: [{ repositoryId: "web", directory: "/ws/app", baseCommitSha: "e".repeat(40) }], candidateTrees: new Map(), rootPath: "/ws",
    runners: {
      kind: "sandbox",
      runProjectCommand: (command: { executable: string }, signal: AbortSignal) => new Promise((resolveRun) => {
        if (command.executable === "/bin/sh") {
          const done = () => resolveRun({ exitCode: null, timedOut: false, stdout: "", stderr: "" });
          if (signal.aborted) { done(); return; }
          signal.addEventListener("abort", done, { once: true });
          return;
        }
        resolveRun({ exitCode: 0, timedOut: false, stdout: "", stderr: "" });
      }),
    },
    sandboxName: "agentx-task-bv6-abcd1234", executorImage: "rovara-e2e-executor:test", seccompProfile: () => "/opt/seccomp/executor.json",
    originalCode: () => ({ async run<T>(callback: () => Promise<T>) { return callback(); } }),
    docker: {
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
      execBytes: async (args: readonly string[]) => {
        const plan = decodeSignedInStepPlan(args.at(-1));
        stepAssertions.push((plan?.assertions ?? []).map((assertion) => `${plan?.side ?? ""}:${plan?.roleProfileId ?? ""}:${assertion.id}`));
        const lines = [{ t: "signin", status: "ok" }, ...(plan?.assertions ?? []).map((assertion) => ({ t: "verdict", id: assertion.id, result: result(plan?.side ?? "", assertion.id) })), { t: "blocked", count: 0 }];
        return { exitCode: 0, stdout: Buffer.from(lines.map((line) => `${JSON.stringify(line)}\n`).join("")), stderr: "" };
      },
    },
    signal: new AbortController().signal, budgetMs: 600_000,
  } as unknown as BrowserEvidenceWorkInput;
  return { work, stepAssertions };
}

describe("the worker's signed-in runner sends every positive to the role's step", () => {
  const unit = signedInUnitsOf(dispatch.checks, dispatch.claims)[0]?.unit;
  const run = (runner: SignedInUnitRunner) => runner({ unit: unit!, app, signal: new AbortController().signal });

  it("the admin's step reads three assertions (two positives and the negative) on each side", async () => {
    const { work, stepAssertions } = world((side, id) => (side === "base" && id === "pc1.1" ? "fail" : "pass"));
    const result = await run(createSignedInRunnerFor()(work, () => undefined));
    expect(stepAssertions).toContainEqual(["base:admin:pc1.1", "base:admin:pc1.2", "base:admin:pc1.3"]);
    expect(stepAssertions).toContainEqual(["candidate:admin:pc1.1", "candidate:admin:pc1.2", "candidate:admin:pc1.3"]);
    expect(result.proof).toMatchObject({ status: "proven", reason: "proven" });
  });
  it("a second positive that fails on the change makes the unit 'not proven'", async () => {
    const { work } = world((side, id) => (side === "base" && id === "pc1.1" ? "fail" : side === "candidate" && id === "pc1.2" ? "fail" : "pass"));
    const result = await run(createSignedInRunnerFor()(work, () => undefined));
    expect(result.proof).toMatchObject({ status: "not_proven", reason: "candidate_fails" });
  });
});
