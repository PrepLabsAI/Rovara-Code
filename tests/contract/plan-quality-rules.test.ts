// T2 PLANRULES: the pure plan self-check rules, the built-in file checks, and the contract members they read.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PlanQualityFindingSchema, builtinFileCheckCommand, builtinFileCheckOf, canonicalPlanJson, parsePlanDocument, readCanonicalPlan, revisablePlanQualityFindings,
  type PlanDocument, type PlanQualityFinding, type WorkflowCheck, type WorkflowFeatureE2EIntent,
} from "@agentx/contracts";
import { e2eFeatureIntentDigest } from "../../packages/broker/src/e2e/feature-plan-intent.js";
import type { FeatureE2EPlanningContext } from "../../packages/broker/src/e2e/feature-plan-planning-context.js";
import { autoRevisableFindings } from "../../packages/broker/src/developer/plan-self-check.js";
import { isStaticReaderCommand, planQualityFindings, type PlanQualityContext } from "../../packages/broker/src/developer/plan-quality.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const FOLDER = "workspace/orders";
const SHA = "a".repeat(64);
const codingInput = { kind: "plan" as const, checks: { repositoryPaths: [FOLDER], required: [] as WorkflowCheck[] } };

const step = (kind: string, extra: Record<string, unknown> = {}) => ({ kind, ...extra });
function scenario(scenarioId: string, requestedTargetIds: string[], steps: unknown[], assertions: unknown[] = [{ kind: "http-status", path: "/api/orders.csv", method: "GET", equals: 403 }]) {
  return { scenarioId, requirementId: "r1", requestedTargetIds, required: true, accountProfileId: "viewer", minimumEvidence: "runtime", requiredRealComponentIds: [], steps, assertions };
}
const mockRef = (requestedTargetId: string) => ({ componentId: "inventory-v1", requestedTargetId, operationId: "getStock", sourcePath: "e2e/mocks/inventory-v1.json", sourceSha256: SHA });
function intentOf(parts: { scenarios: unknown[]; targets: string[]; mocks?: string[]; unavailable?: Array<{ targetId: string }> }): WorkflowFeatureE2EIntent {
  return {
    schemaVersion: 2, requestedTargetIds: parts.targets, mockFixtureRefs: (parts.mocks ?? []).map(mockRef), accountContextRefs: [], scenarios: parts.scenarios, semanticExportDeltas: [],
    applicationRuntimeRefs: [], runtimeAccountRefs: [],
    ...(parts.unavailable === undefined ? {} : { unavailableTargetRefs: parts.unavailable.map((item) => ({ targetId: item.targetId, applicationId: "orders", accountProfileId: "viewer", sourceRefs: [{ path: "package.json", sha256: SHA }] })) }),
  } as unknown as WorkflowFeatureE2EIntent;
}
const check = (id: string, label: string, executable: string, args: string[]): WorkflowCheck => ({ id, label, command: { cwd: FOLDER, executable, args, timeoutSeconds: 60 } });
function codingPlan(overrides: Partial<PlanDocument> = {}): PlanDocument {
  return planDocument({ checks: { proposed: [], proves: {} }, ...overrides });
}
const withChecks = (checks: WorkflowCheck[], proves: Record<string, string[]>, overrides: Partial<PlanDocument> = {}) => codingPlan({ checks: { proposed: checks, proves }, ...overrides });
const codesOf = (findings: PlanQualityFinding[]) => findings.map((finding) => finding.code);

const TARGETS = [{ targetId: "orders-owner-web", kind: "web" }, { targetId: "orders-viewer-web", kind: "web" }, { targetId: "orders-viewer-api", kind: "api" }];
const MOCKS = [{ componentId: "inventory-v1", requestedTargetIds: TARGETS.map((target) => target.targetId) }];
const webSteps = ["navigate", "fill", "click", "request"];
const KINDS_WITH_AGENT = [{ kind: "web", steps: [...webSteps, "agent"], assertions: ["text", "visible", "csv", "http-status"] }, { kind: "api", steps: ["request"], assertions: ["http-status", "json"] }];
type QualityInput = Omit<Parameters<typeof planQualityFindings>[1], "kind">;
const quality = (plan: PlanDocument, input: QualityInput = {}) => planQualityFindings(plan, { kind: "plan", ...input });
const context = (overrides: Partial<PlanQualityContext> = {}): PlanQualityContext => ({ targets: TARGETS, mockFixtures: MOCKS, executableKinds: KINDS_WITH_AGENT, unavailableReasons: [], ...overrides });

describe("built-in file checks have fixed meanings", () => {
  const folder = mkdtempSync(join(tmpdir(), "plan-quality-"));
  writeFileSync(join(folder, "app.js"), "export function exportCsv() {}\nconst flag = -1;\n");
  const run = (kind: "file-contains" | "file-not-contains", path: string, text: string): number => {
    const { executable, args } = builtinFileCheckCommand({ kind, cwd: ".", path, text });
    try {
      execFileSync(executable, args, { cwd: folder, stdio: "pipe" });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };

  it("file-contains passes only when the text is in the file", () => {
    expect(run("file-contains", "app.js", "exportCsv")).toBe(0);
    expect(run("file-contains", "app.js", "export-csv")).not.toBe(0);
    expect(run("file-contains", "missing.js", "exportCsv")).not.toBe(0);
  });

  it("file-not-contains passes only when the file is readable and the text is not in it; a missing file fails (it proves nothing)", () => {
    expect(run("file-not-contains", "app.js", "export-csv")).toBe(0);
    expect(run("file-not-contains", "app.js", "exportCsv")).not.toBe(0);
    expect(run("file-not-contains", "missing.js", "export-csv")).not.toBe(0);
  });

  it("treats text that starts with a dash, or holds shell and regex characters, as a plain literal", () => {
    expect(run("file-contains", "app.js", "-1")).toBe(0);
    expect(run("file-not-contains", "app.js", "-2")).toBe(0);
    expect(run("file-contains", "app.js", "export.*Csv")).not.toBe(0);
    expect(run("file-contains", "app.js", "$(touch pwned)")).not.toBe(0);
  });

  it("recognises only the commands it wrote", () => {
    const command = builtinFileCheckCommand({ kind: "file-not-contains", cwd: FOLDER, path: "src/a.ts", text: "TODO" });
    expect(builtinFileCheckOf(command)).toEqual({ kind: "file-not-contains", path: "src/a.ts", text: "TODO" });
    expect(builtinFileCheckOf({ executable: "sh", args: ["-c", "grep -q x y", "sh", "TODO", "src/a.ts"] })).toBeUndefined();
    expect(builtinFileCheckOf({ executable: "bash", args: command.args })).toBeUndefined();
    expect(builtinFileCheckOf({ executable: "sh", args: [...command.args, "extra"] })).toBeUndefined();
  });

  it("is read from a plan's checks member into an ordinary stored check, with what it proves and its expected result on the unchanged code", () => {
    const raw = { checks: [
      { label: "CSV route gone from the viewer page", kind: "file-not-contains", cwd: FOLDER, path: "public/app.js", text: "export-csv", proves: ["1"], expectOnBase: "fail" },
      { label: "Server keeps the route", kind: "file-contains", cwd: FOLDER, path: "server.js", text: "/api/orders.csv", proves: ["nc1"], expectOnBase: "pass" },
    ] };
    const result = parsePlanDocument(planAnswer(planDocument(), { checks: raw as never }), codingInput);
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.plan.checks?.proposed.map((item) => builtinFileCheckOf(item.command))).toEqual([
      { kind: "file-not-contains", path: "public/app.js", text: "export-csv" }, { kind: "file-contains", path: "server.js", text: "/api/orders.csv" },
    ]);
    expect(result.plan.checks?.proves).toEqual({ "proposed-1": ["1"], "proposed-2": ["nc1"] });
    expect(result.plan.checks?.expectOnBase).toEqual({ "proposed-1": "fail", "proposed-2": "pass" });
    expect(result.proposal).toEqual({ proposed: result.plan.checks?.proposed });
    expect(readCanonicalPlan(canonicalPlanJson(result.plan))).toEqual(result.plan);
  });

  it("leaves expectOnBase out of a plan that predicted nothing, so its canonical bytes are what they were", () => {
    const raw = { checks: [{ label: "Retry tests", cwd: FOLDER, executable: "npx", args: ["vitest", "run"], proves: ["1"] }] };
    const result = parsePlanDocument(planAnswer(planDocument(), { checks: raw }), codingInput);
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(Object.keys(result.plan.checks ?? {}).sort()).toEqual(["proposed", "proves"]);
    expect(canonicalPlanJson(result.plan)).not.toContain("expectOnBase");
  });

  it("marks the checks unreadable (keeping the plan) for a file check with a line break in its text, an over-long text, an unknown kind or an unknown prediction", () => {
    const base = { label: "L", kind: "file-contains", cwd: FOLDER, path: "a.ts", text: "x", proves: ["1"] };
    for (const bad of [{ text: "a\nb" }, { text: "x".repeat(301) }, { text: "" }, { kind: "file-matches" }, { expectOnBase: "maybe" }, { path: "../outside" }, { executable: "grep" }, { cwd: "elsewhere" }]) {
      const result = parsePlanDocument(planAnswer(planDocument(), { checks: { checks: [{ ...base, ...bad }] } as never }), codingInput);
      expect(result.ok && result.proposal, JSON.stringify(bad)).toEqual({ proposed: [], proposalNote: "Rovara could not read the proposed checks" });
    }
  });

  it("drops a duplicate file check and keeps the first prediction", () => {
    const one = { label: "A", kind: "file-contains", cwd: FOLDER, path: "a.ts", text: "x", proves: ["1"] };
    const raw = { checks: [one, { ...one, label: "B", proves: ["2"], expectOnBase: "fail" }] };
    const result = parsePlanDocument(planAnswer(planDocument(), { checks: raw as never }), codingInput);
    expect(result.ok && result.plan.checks?.proposed).toHaveLength(1);
    expect(result.ok && result.plan.checks?.proves).toEqual({ "proposed-1": ["1", "2"] });
    expect(result.ok && result.plan.checks?.expectOnBase).toEqual({ "proposed-1": "fail" });
  });
});

describe("scenarioProves", () => {
  // The portable (version 1) intent parses without accounts and runtime references, which is all these tests need of an intent.
  const intent = { schemaVersion: 1, requestedTargetIds: ["orders-owner-web"], accountContextRefs: [], semanticExportDeltas: [],
    scenarios: [scenario("owner-csv", ["orders-owner-web"], [step("navigate", { path: "/" })])] } as unknown as WorkflowFeatureE2EIntent;

  it("is read on a coding plan, kept outside the E2E intent, and does not move the E2E intent digest", () => {
    const plain = codingPlan({ e2e: intent });
    const proving = codingPlan({ e2e: intent, scenarioProves: { "owner-csv": ["1", "nc1"] } });
    const result = parsePlanDocument(planAnswer(proving), codingInput);
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.plan.scenarioProves).toEqual({ "owner-csv": ["1", "nc1"] });
    expect(e2eFeatureIntentDigest(proving.e2e as never)).toBe(e2eFeatureIntentDigest(plain.e2e as never));
    // The version 2 intent is digested from `plan.e2e` alone as well, and `scenarioProves` is not part of it.
    expect(JSON.stringify(Object.keys(JSON.parse(canonicalPlanJson(proving)) as object))).toContain("scenarioProves");
    expect(JSON.stringify(Object.keys((JSON.parse(canonicalPlanJson(proving)) as { e2e: object }).e2e))).not.toContain("scenarioProves");
    expect(canonicalPlanJson(plain)).not.toContain("scenarioProves");
    expect(readCanonicalPlan(canonicalPlanJson(result.plan))?.scenarioProves).toEqual({ "owner-csv": ["1", "nc1"] });
  });

  it("refuses a scenario the plan lacks, a claim it lacks, and a requirements or design document", () => {
    const refused = (scenarioProves: Record<string, string[]>, kind: "plan" | "design" = "plan") => {
      const result = parsePlanDocument(planAnswer(codingPlan({ e2e: intent, scenarioProves })), { kind });
      return result.ok ? [] : result.errors;
    };
    expect(refused({ nope: ["1"] })).toEqual([expect.stringContaining("nope is not one of the E2E scenarios")]);
    expect(refused({ "owner-csv": ["9"] })).toEqual([expect.stringContaining("claim 9, which the plan does not have")]);
    expect(refused({ "owner-csv": ["nc2"] })).toEqual([expect.stringContaining("claim nc2")]);
    expect(refused({ "owner-csv": ["1"] }, "design")).not.toEqual([]);
    const stored = JSON.parse(canonicalPlanJson(codingPlan({ e2e: intent, scenarioProves: { "owner-csv": ["1"] } }))) as Record<string, unknown>;
    expect(readCanonicalPlan(JSON.stringify({ ...stored, scenarioProves: { gone: ["1"] } }))).toBeUndefined();
  });

  it("an old stored plan, without the new members, still parses and reads back unchanged", () => {
    const old = withChecks([check("proposed-1", "Retry tests", "npx", ["vitest", "run"])], { "proposed-1": ["1.1"] });
    expect(readCanonicalPlan(canonicalPlanJson(old))).toEqual(old);
    expect(parsePlanDocument(planAnswer(planDocument()), { kind: "plan" }).ok).toBe(true);
  });
});

describe("mock-missing-for-target", () => {
  // Test 1, plan v1: the stand-in inventory service was selected for the owner only; the viewers' web and API targets call the real service.
  const scenarios = [
    scenario("owner-csv", ["orders-owner-web"], [step("navigate", { path: "/" })]),
    scenario("viewer-web-hidden", ["orders-viewer-web"], [step("navigate", { path: "/" })], [{ kind: "visible", testId: "export", equals: false }]),
    scenario("viewer-api-refused", ["orders-viewer-api"], [step("request", { requestId: "csv", path: "/api/orders.csv", method: "GET", body: null })]),
  ];
  const targets = TARGETS.map((target) => target.targetId);
  const plan = (mocks: string[], list = scenarios) => withChecks([], {}, { e2e: intentOf({ targets, scenarios: list, mocks }) });

  it("ignores a target whose scenarios only call source-interface contracts, and skips the rule without a planning context", () => {
    const portable = [scenario("p", ["orders-viewer-web"], [step("invoke-contract", { operationId: "op", input: {} })])];
    expect(codesOf(quality(plan([], portable), { context: context() }))).not.toContain("mock-missing-for-target");
    expect(codesOf(quality(plan(["orders-owner-web"])))).not.toContain("mock-missing-for-target");
  });
});

describe("check-command-lint", () => {
  const lintOf = (label: string, executable: string, args: string[]) => {
    const plan = withChecks([check("proposed-1", label, executable, args)], { "proposed-1": ["1.1"] });
    // The reads-code-text rule (owner D1) has its own cases below and in plan-check-behaviour-rule.test.ts; the lints under test here are about how a command is written.
    return quality(plan).filter((finding) => finding.code === "check-command-lint" && (finding as { lint?: string }).lint !== "reads-code-text");
  };

  it("flags a check that only reads a code file for a claim about behaviour (D1), and keeps one that reads a comment's text", () => {
    const behaviour = withChecks([check("proposed-1", "Retry is there", "grep", ["-q", "retry", "public/app.js"])], { "proposed-1": ["1.1"] });
    expect(quality(behaviour).filter((finding) => finding.code === "check-command-lint")).toMatchObject([{ lint: "reads-code-text", checkIds: ["proposed-1"], revisable: true }]);
    const comment = withChecks([check("proposed-1", "Comment is there", "grep", ["-q", "retry", "public/app.js"])], { "proposed-1": ["1"] }, { claims: [{ id: "1", text: "A comment 'retry up to three times' is at the top of public/app.js." }], decisions: [] });
    expect(quality(comment).filter((finding) => finding.code === "check-command-lint")).toEqual([]);
  });

  it("flags ecf67d6a's grep -cL, in any spelling, and a shell script that runs it", () => {
    for (const args of [["-cL", "export-csv", "public/app.js"], ["-Lc", "export-csv", "public/app.js"], ["-c", "-L", "export-csv", "public/app.js"], ["--count", "--files-without-match", "export-csv", "public/app.js"]]) {
      expect(lintOf("Export button removed", "grep", args), args.join(" ")).toMatchObject([{ lint: "grep-files-without-match-count", checkIds: ["proposed-1"], revisable: true }]);
    }
    expect(lintOf("Export button removed", "sh", ["-c", "cd public && grep -cL export-csv app.js"])).toMatchObject([{ lint: "grep-files-without-match-count" }]);
    expect(lintOf("Export button removed", "grep", ["-L", "export-csv", "public/app.js"])).toMatchObject([{ lint: "grep-files-without-match" }]);
  });

  it("flags ecf67d6a's exact double-quoted selector in a grep, but not the fixed text of a file check", () => {
    expect(lintOf("Selector present", "grep", ["-q", "querySelector(\"#export-csv\")", "public/app.js"])).toMatchObject([{ lint: "quoted-literal" }]);
    expect(lintOf("Selector present", "grep", ["-q", "-e", "getElementById('export')", "public/app.js"])).toMatchObject([{ lint: "quoted-literal" }]);
    expect(lintOf("Selector present", "grep", ["-q", "`export`", "public/app.js"])).toMatchObject([{ lint: "quoted-literal" }]);
    const builtin = builtinFileCheckCommand({ kind: "file-contains", cwd: FOLDER, path: "public/app.js", text: "getElementById(\"export\")" });
    expect(lintOf("Selector present", builtin.executable, builtin.args)).toEqual([]);
  });

  it("does not call an apostrophe inside a word a quote: the check has no shell, and prose has contractions", () => {
    expect(lintOf("Sentence stays", "grep", ["-q", "we'll be happy to help\\.$", "README.md"])).toEqual([]);
    expect(lintOf("Sentence stays", "grep", ["-q", "-e", "don't", "README.md"])).toEqual([]);
    expect(lintOf("Sentence stays", "grep", ["-q", "'quoted'", "README.md"])).toMatchObject([{ lint: "quoted-literal" }]);
  });

  it("flags grep used for absence (counting, or plain) unless the script negates it, and never a sound presence grep", () => {
    expect(lintOf("No default value remains", "grep", ["-c", "default", "server.js"])).toMatchObject([{ lint: "grep-count-absence" }]);
    expect(lintOf("Server does not use the old route", "grep", ["-q", "oldRoute", "server.js"])).toMatchObject([{ lint: "grep-absence" }]);
    expect(lintOf("Server does not use the old route", "sh", ["-c", "grep -q oldRoute server.js"])).toMatchObject([{ lint: "grep-absence" }]);
    expect(lintOf("Server does not use the old route", "sh", ["-c", "! grep -q oldRoute server.js"])).toEqual([]);
    expect(lintOf("Route handler exists", "grep", ["-q", "orders.csv", "server.js"])).toEqual([]);
    expect(lintOf("Route handler exists", "grep", ["-c", "orders.csv", "server.js"])).toMatchObject([{ lint: "grep-count" }]);
    expect(lintOf("Retry tests", "npx", ["vitest", "run"])).toEqual([]);
  });

});

describe("claim-not-covered and claim-static-only", () => {
  const grep = check("proposed-1", "Route exists", "grep", ["-c", "orders.csv", "server.js"]);
  const runner = check("proposed-2", "Retry tests", "npx", ["vitest", "run"]);
  const coverage = (plan: PlanDocument) => quality(plan).filter((finding) => finding.code.startsWith("claim-"));

  it("counts a running check, a scenario that drives the app, and a child claim's proof", () => {
    expect(coverage(withChecks([runner], { "proposed-2": ["1.1", "2", "nc1"] }))).toEqual([]);
    const intent = intentOf({ targets: ["orders-owner-web"], scenarios: [scenario("owner-csv", ["orders-owner-web"], [step("navigate", { path: "/" })])] });
    expect(coverage(withChecks([grep], { "proposed-1": ["1.1"] }, { e2e: intent, scenarioProves: { "owner-csv": ["1.1", "2", "nc1"] } }))).toEqual([]);
    // A scenario that does not say what it proves covers nothing.
    expect(coverage(withChecks([grep], { "proposed-1": ["1.1"] }, { e2e: intent }))).toHaveLength(2);
  });

  it("treats a built-in file check as reading files, and a source-interface-only scenario the same way", () => {
    const builtin = { id: "proposed-1", label: "No export", command: { ...builtinFileCheckCommand({ kind: "file-not-contains", cwd: FOLDER, path: "a.js", text: "x" }), timeoutSeconds: 60 } };
    // A Not changing item is proved by the text staying: a file check is the honest proof, so only claims of behaviour are called static-only.
    expect(coverage(withChecks([builtin], { "proposed-1": ["1.1", "2", "nc1"] }))).toMatchObject([{ code: "claim-static-only", claimIds: ["1.1", "2"] }]);
    expect(coverage(withChecks([builtin], { "proposed-1": ["1.1"] })).map((finding) => finding.code)).toEqual(["claim-not-covered", "claim-static-only"]);
    const portable = intentOf({ targets: ["orders-owner-web"], scenarios: [scenario("p", ["orders-owner-web"], [step("inspect-contract", { operationId: "op" })])] });
    expect(coverage(withChecks([], {}, { e2e: portable, scenarioProves: { p: ["1.1"] } })).map((finding) => finding.code)).toEqual(["claim-not-covered", "claim-static-only"]);
  });

  it("lets a docs-only task prove a sentence stays with a text check (the 2026-11-29 README case): the first answer survives the self-check unchanged", () => {
    const readme = codingPlan({
      claims: [{ id: "1", text: "README.md ends with the new line.", children: [{ id: "1.1", text: "The line is added after line 291.", children: [{ id: "1.1.1", text: "Append the line at line 292." }] }] }],
      notChanging: ["All existing content in README.md remains unchanged."],
      checks: {
        proposed: [check("proposed-1", "New line present", "grep", ["-q", "Prod release proof 2026-11-29\\.$", "README.md"]), check("proposed-2", "Original last sentence still present", "grep", ["-q", "we'll be happy to help\\.$", "README.md"])],
        proves: { "proposed-1": ["1.1.1"], "proposed-2": ["nc1"] },
      },
    });
    expect(autoRevisableFindings(quality(readme, { needs: { docsOnly: true } }), true)).toEqual([]);
    expect(quality(readme, { needs: { docsOnly: true } })).toEqual([]);
    // Any other task still hears that a behaviour claim needs a check that runs code, but never about the text that stays.
    expect(quality(readme).map((finding) => [finding.code, finding.claimIds])).toEqual([["claim-static-only", ["1.1.1"]]]);
  });

  it("sends back a behaviour requirement run only by a one-off script (beta 1212 W4), and takes a test, a file-text requirement and a docs-only task as fine", () => {
    const oneOff = check("proposed-1", "Summary answers", "node", ["-e", "const o=require('./src/orders');process.exit(o.summarize(1001).total===2999?0:1)"]);
    const test = check("proposed-2", "Orders tests", "node", ["--test", "test/orders.test.js"]);
    const claims = [{ id: "1", text: "A client gets the item count and total for an order.", children: [{ id: "1.1", text: "The total is the sum of quantity times unit price." }, { id: "1.2", text: "An unknown order gets 404." }] }, { id: "2", text: "Tests cover the summary." }];
    const oneOffOnly = (plan: PlanDocument, input: QualityInput = {}) => quality(plan, input).filter((finding) => finding.code === "claim-one-off-only");
    expect(oneOffOnly(withChecks([oneOff, test], { "proposed-1": ["1.1", "1.2"], "proposed-2": ["2"] }, { claims }))).toMatchObject([{ revisable: true, claimIds: ["1.1", "1.2"] }]);
    // The same one-off beside the test that covers the claims is fine; so is one-off coverage of a Not changing entry-free docs task, and a one-off for text.
    expect(oneOffOnly(withChecks([oneOff, test], { "proposed-1": ["1.1", "1.2"], "proposed-2": ["1.1", "1.2", "2"] }, { claims }))).toEqual([]);
    expect(oneOffOnly(withChecks([oneOff], { "proposed-1": ["1.1", "1.2"] }, { claims }), { needs: { docsOnly: true } })).toEqual([]);
    const textClaims = [{ id: "1", text: "A comment in src/orders.js says totals are in cents." }];
    expect(oneOffOnly(withChecks([oneOff], { "proposed-1": ["1"] }, { claims: textClaims }))).toEqual([]);
    // A one-off script is told once, and the sentence names the fix.
    expect(autoRevisableFindings(oneOffOnly(withChecks([oneOff], { "proposed-1": ["1.1"] }, { claims })), true)[0]?.plannerLine).toContain("test");
  });

  it("classifies commands: readers read, runners run, a find that executes runs", () => {
    expect(isStaticReaderCommand({ executable: "grep", args: ["x", "y"] })).toBe(true);
    expect(isStaticReaderCommand({ executable: "sh", args: ["-c", "grep -q x y && cat y | wc -l"] })).toBe(true);
    expect(isStaticReaderCommand({ executable: "sh", args: ["-c", "grep -q x y && npm test"] })).toBe(false);
    expect(isStaticReaderCommand({ executable: "find", args: [".", "-name", "x"] })).toBe(true);
    expect(isStaticReaderCommand({ executable: "find", args: [".", "-exec", "sh", "{}", ";"] })).toBe(false);
    expect(isStaticReaderCommand({ executable: "npx", args: ["vitest"] })).toBe(false);
  });

  it("gives an old stored plan (no checks, no scenarios, no new members) warnings and no errors, and leaves a plan that says no check applies alone", () => {
    const old = planDocument();
    expect(readCanonicalPlan(canonicalPlanJson(old))).toEqual(old);
    const findings = quality(old);
    expect(findings).toMatchObject([{ code: "claim-not-covered", claimIds: ["1.1", "2", "nc1"] }]);
    expect(findings.every((finding) => PlanQualityFindingSchema.safeParse(finding).success)).toBe(true);
    expect(quality(codingPlan({ checks: { proposed: [], noneReason: "Docs-only change.", proves: {} } })).map((finding) => finding.code)).toEqual(["checks-waived"]);
  });
});

describe("e2e-kind-unavailable and e2e-target-unavailable", () => {
  // Task 660ca54b: revision 2 had no approved AI route and its owner and viewer accounts did not match the source contract.
  const demo = context({
    executableKinds: [{ kind: "web", steps: webSteps, assertions: ["text", "visible", "csv"] }],
    unavailableReasons: [{ targetId: "orders-owner-web", reason: "no-account-definition" }, { targetId: "orders-viewer-web", reason: "no-account-definition" }, { targetId: "orders-viewer-api", reason: "runtime-unavailable" }],
  });
  const ownerScenario = scenario("owner-ai", ["orders-owner-web"], [step("agent", { goal: "export", maxActions: 5 })], [{ kind: "text", testId: "status", equals: "ok" }]);

  it("says the AI steps are off when the request needs them and the pinned revision has no AI route", () => {
    const findings = quality(codingPlan(), { context: demo, needs: { stepKinds: ["agent"] } });
    expect(findings[0]).toMatchObject({ code: "e2e-kind-unavailable", kinds: ["agent"], revisable: false });
    expect(findings[0]!.ownerSentence).toBe("AI navigation steps are off for this project revision: its AI route is not approved. Close and restart the task without asking for them.");
  });

  it("flags an agent step the plan wrote anyway, and a kind the runtime does not offer for the scenario's target kind", () => {
    const targetsAvailable = context({ executableKinds: [{ kind: "web", steps: webSteps, assertions: ["text"] }, { kind: "api", steps: ["request"], assertions: ["http-status"] }] });
    const plan = codingPlan({ e2e: intentOf({ targets: ["orders-owner-web", "orders-viewer-api"], scenarios: [ownerScenario, scenario("api-json", ["orders-viewer-api"], [step("request", { requestId: "r", path: "/x", method: "GET", body: null })], [{ kind: "json", responseId: "r", schemaRef: "s", equals: {} }])] }) });
    expect(quality(plan, { context: targetsAvailable }).filter((finding) => finding.code === "e2e-kind-unavailable")).toMatchObject([{ kinds: ["agent", "json"] }]);
    expect(quality(plan, { context: context() }).filter((finding) => finding.code === "e2e-kind-unavailable")).toEqual([]);
  });

  it("names each target the plan requests that cannot run now, with the cause, grouped by cause, and puts the gaps before everything else", () => {
    const plan = codingPlan({ e2e: intentOf({ targets: ["orders-owner-web", "orders-viewer-web", "orders-viewer-api"], scenarios: [scenario("s", ["orders-owner-web"], [step("navigate", { path: "/" })])], unavailable: [{ targetId: "orders-viewer-web" }] }) });
    const findings = quality(plan, { context: demo, needs: { targetIds: ["orders-viewer-web", "not-in-policy"] } });
    const gaps = findings.filter((finding) => finding.code === "e2e-target-unavailable");
    expect(gaps).toMatchObject([
      { targetIds: ["not-in-policy"], targetReason: "not-offered", revisable: false },
      { targetIds: ["orders-owner-web", "orders-viewer-web"], targetReason: "no-account-definition", revisable: false },
      { targetIds: ["orders-viewer-api"], targetReason: "runtime-unavailable" },
    ]);
    expect(gaps[1]!.ownerSentence).toContain("no usable test account is registered");
    expect(findings.slice(0, gaps.length).every((finding) => finding.code === "e2e-target-unavailable")).toBe(true);
    expect(revisablePlanQualityFindings(findings).every((finding) => finding.code.startsWith("claim-") || finding.code.startsWith("mock-"))).toBe(true);
  });

});

describe("the same findings for every path, in the stored shape", () => {
  it("gives identical findings for Quick and Full, and every finding parses as the stored shape", () => {
    const plan = withChecks([check("proposed-1", "No default remains", "grep", ["-cL", "default", "a.js"])], { "proposed-1": ["1.1"] }, {
      e2e: intentOf({ targets: TARGETS.map((target) => target.targetId), scenarios: [scenario("v", ["orders-viewer-api"], [step("request", { requestId: "r", path: "/x", method: "GET", body: null })])] }),
    });
    const input = { context: context({ unavailableReasons: [{ targetId: "orders-owner-web", reason: "runtime-not-ready" }] }), needs: { stepKinds: ["agent"] } };
    const quick = quality(plan, { ...input, path: "QUICK" } as never);
    const full = quality(plan, { ...input, path: "FULL" } as never);
    expect(quick).toEqual(full);
    expect(quick).toEqual(quality(plan, input));
    expect(new Set(codesOf(quick))).toEqual(new Set(["e2e-target-unavailable", "mock-missing-for-target", "check-command-lint", "claim-not-covered", "claim-static-only"]));
    for (const finding of quick) expect(PlanQualityFindingSchema.parse(finding)).toEqual(finding);
  });

  it("accepts the planning context the broker builds as it is", () => {
    const fromBroker = (built: FeatureE2EPlanningContext) => quality(codingPlan(), { context: built });
    expect(typeof fromBroker).toBe("function");
  });
});

// Fix round 1 (review I1-I7 and M1, M2, M4). Inputs are from the failures of 2026-10-24 and 2026-10-25 where one applies.
describe("fix round 1: requiredReal and mocks (65fd0cd0)", () => {
  const real = { ...scenario("viewer-web-hidden", ["orders-viewer-web"], [step("navigate", { path: "/" })], [{ kind: "visible", testId: "export", equals: false }]), requiredRealComponentIds: ["inventory-v1"] };

  it("flags a component that is mocked and required real on the same target, naming target, component and scenario, with or without a planning context", () => {
    const plan = withChecks([], {}, { e2e: intentOf({ targets: ["orders-viewer-web", "orders-owner-web"], mocks: ["orders-viewer-web", "orders-owner-web"], scenarios: [real, scenario("owner", ["orders-owner-web"], [step("navigate", { path: "/" })])] }) });
    for (const input of [{ context: context() }, {}]) {
      expect(quality(plan, input).filter((finding) => finding.code === "real-component-mocked")).toMatchObject([
        { targetIds: ["orders-viewer-web"], fixtureIds: ["inventory-v1"], scenarioIds: ["viewer-web-hidden"], revisable: true },
      ]);
    }
  });
});

describe("fix round 1: AI step budget", () => {
  const agentPlan = (maxActions: number) => withChecks([], {}, { e2e: intentOf({ targets: ["orders-owner-web"], scenarios: [scenario("owner-ai", ["orders-owner-web"], [step("agent", { goal: "export", maxActions })], [{ kind: "text", testId: "status", equals: "ok" }])] }) });
  const budget = (maxActions: number, needs?: { maxActions: number }) => quality(agentPlan(maxActions), needs === undefined ? {} : { needs }).filter((finding) => finding.code === "agent-budget-exceeded");

  it("flags an agent step above the request's number, or above the route cap of 8 when the request says nothing or more", () => {
    expect(budget(12, { maxActions: 5 })).toMatchObject([{ scenarioIds: ["owner-ai"], limit: 5, revisable: true }]);
    expect(budget(6, { maxActions: 5 })).toMatchObject([{ limit: 5 }]);
    expect(budget(9)).toMatchObject([{ limit: 8 }]);
    expect(budget(9, { maxActions: 20 })).toMatchObject([{ limit: 8 }]);
  });

});

describe("fix round 1: proof by scenario", () => {
  const claims = [{ id: "1", text: "Viewers do not see the export button; it is hidden for them." }, { id: "2", text: "Owners can download the CSV." }];
  const viewer = (assertions: unknown[]) => scenario("viewer-web-hidden", ["orders-viewer-web"], [step("navigate", { path: "/" })], assertions);
  const plan = (scenarios: unknown[], proves: Record<string, string[]>) => codingPlan({ claims, notChanging: ["Refunds stay."], e2e: intentOf({ targets: ["orders-viewer-web"], scenarios }), scenarioProves: proves });

  it("asks for a hidden assertion when a mapped scenario only checks a status (the missing viewer hidden scenario)", () => {
    const mapped = plan([viewer([{ kind: "http-status", path: "/api/orders.csv", method: "GET", equals: 403 }])], { "viewer-web-hidden": ["1", "2", "nc1"] });
    expect(quality(mapped).filter((finding) => finding.code === "hidden-assertion-missing")).toMatchObject([{ claimIds: ["1"], revisable: true }]);
    const hidden = plan([viewer([{ kind: "visible", testId: "export", equals: false }])], { "viewer-web-hidden": ["1", "2", "nc1"] });
    expect(codesOf(quality(hidden))).not.toContain("hidden-assertion-missing");
    // Asserting that it IS visible does not do.
    expect(codesOf(quality(plan([viewer([{ kind: "visible", testId: "export", equals: true }])], { "viewer-web-hidden": ["1", "2", "nc1"] })))).toContain("hidden-assertion-missing");
  });

  it("does not count a scenario with no assertion as proof", () => {
    const empty = plan([viewer([])], { "viewer-web-hidden": ["1", "2", "nc1"] });
    expect(quality(empty).filter((finding) => finding.code === "claim-not-covered")).toMatchObject([{ claimIds: ["1", "2", "nc1"] }]);
  });

});

describe("fix round 1: reading scripts", () => {
  const cwd = FOLDER;
  const staticCases: Array<[string, string, string[]]> = [
    ["quoted | in a pattern", "sh", ["-c", "grep -E 'a|b' public/app.js"]],
    ["quoted ; in a pattern", "sh", ["-c", "grep -q \"a;b\" public/app.js"]],
    ["-ec", "sh", ["-ec", "grep -q x public/app.js"]],
    ["bash -lc", "bash", ["-lc", "grep -q x public/app.js"]],
    ["git grep", "git", ["grep", "-q", "x"]],
    ["git -C dir grep", "git", ["-C", "sub", "grep", "-q", "x"]],
    ["sed -n", "sed", ["-n", "/x/p", "public/app.js"]],
    ["awk", "awk", ["/x/", "public/app.js"]],
    ["jq", "jq", [".a", "package.json"]],
    ["subshell", "sh", ["-c", "(grep -q x public/app.js)"]],
    ["redirect to /dev/null", "sh", ["-c", "grep -q x public/app.js 2>/dev/null"]],
    ["nested shell", "sh", ["-c", "bash -c 'grep -q x public/app.js'"]],
  ];
  const runningCases: Array<[string, string, string[]]> = [
    ["quoted | then a test run", "sh", ["-c", "grep -E 'a|b' public/app.js && npm test"]],
    ["sed -i", "sed", ["-i", "s/a/b/", "public/app.js"]],
    ["sed with a w command", "sed", ["-n", "w out.txt", "public/app.js"]],
    ["awk system", "awk", ["BEGIN{system(\"npm test\")}"]],
    ["redirect to a file", "sh", ["-c", "grep -q x public/app.js > out.txt"]],
    ["git commit", "git", ["commit", "-m", "x"]],
    ["unknown program", "node", ["check.js"]],
    ["command substitution of a runner", "sh", ["-c", "echo $(npm test)"]],
  ];

  it.each(staticCases)("reads files only: %s", (_name, executable, args) => {
    expect(isStaticReaderCommand({ executable, args })).toBe(true);
  });

  it.each(runningCases)("is not a plain reader (or not recognised): %s", (_name, executable, args) => {
    expect(isStaticReaderCommand({ executable, args })).toBe(false);
  });

  it("flags a check that ends in a command whose exit code ignores the match (sed, awk, wc), unless it decides on purpose", () => {
    const lint = (executable: string, args: string[]) => quality(withChecks([check("proposed-1", "Route present", executable, args)], { "proposed-1": ["1.1"] })).filter((finding) => finding.code === "check-command-lint" && (finding as { lint?: string }).lint !== "reads-code-text");
    expect(lint("sed", ["-n", "/x/p", "public/app.js"])).toMatchObject([{ lint: "exit-ignores-match" }]);
    expect(lint("awk", ["/x/", "public/app.js"])).toMatchObject([{ lint: "exit-ignores-match" }]);
    expect(lint("sh", ["-c", "grep -q x public/app.js | wc -l"])).toMatchObject([{ lint: "exit-ignores-match" }]);
    expect(lint("sed", ["-n", "/x/q1", "public/app.js"])).toEqual([]);
    expect(lint("awk", ["/x/{f=1} END{exit !f}", "public/app.js"])).toEqual([]);
    expect(lint("sh", ["-c", "sed -n '/x/p' public/app.js | grep -q x"])).toEqual([]);
    expect(cwd).toBe(FOLDER);
  });
});

describe("fix round 1: absence lint reads semantics, the wording is a hint", () => {
  const lint = (label: string, executable: string, args: string[], proves = ["1.1"]) => quality(withChecks([check("proposed-1", label, executable, args)], { "proposed-1": proves })).filter((finding) => finding.code === "check-command-lint" && (finding as { lint?: string }).lint !== "reads-code-text");

  it("flags grep -v whatever the label says (it passes whenever any other line exists)", () => {
    expect(lint("No default port remains", "grep", ["-v", "3000", "server.js"])).toMatchObject([{ lint: "grep-invert-match" }]);
    expect(lint("Server check", "grep", ["--invert-match", "3000", "server.js"])).toMatchObject([{ lint: "grep-invert-match" }]);
  });

});

describe("fix round 1: built-in file checks stay inside the repository", () => {
  const parse = (overrides: Record<string, unknown>) => parsePlanDocument(planAnswer(planDocument(), {
    checks: { checks: [{ label: "L", kind: "file-contains", cwd: FOLDER, path: "src/app.js", text: "x", proves: ["1.1"], ...overrides }] } as never,
  }), codingInput);

  it("accepts an ordinary source path", () => {
    expect(parse({}).ok && (parse({}) as { proposal: { proposed: unknown[] } }).proposal.proposed).toHaveLength(1);
  });

  it.each(["a\nb.js", "\u001b[31m.js", "a\tb.js", ".git/config", "sub/.git/hooks/x", ".env", "app/.env.production", "keys/server.pem", "id_rsa", ".npmrc", ".ssh/known_hosts"])("refuses the path %j", (path) => {
    const result = parse({ path });
    expect(result.ok && result.proposal).toEqual({ proposed: [], proposalNote: "Rovara could not read the proposed checks" });
  });

  it("fails both kinds on a symbolic link and on a directory", () => {
    const folder = mkdtempSync(join(tmpdir(), "plan-quality-link-"));
    writeFileSync(join(folder, "real.txt"), "needle\n");
    symlinkSync(join(folder, "real.txt"), join(folder, "link.txt"));
    mkdirSync(join(folder, "dir"));
    const status = (kind: "file-contains" | "file-not-contains", path: string, text: string): number => {
      const { executable, args } = builtinFileCheckCommand({ kind, cwd: ".", path, text });
      try { execFileSync(executable, args, { cwd: folder, stdio: "pipe" }); return 0; } catch (error) { return (error as { status: number }).status; }
    };
    expect(status("file-contains", "real.txt", "needle")).toBe(0);
    expect(status("file-contains", "link.txt", "needle")).not.toBe(0);
    expect(status("file-not-contains", "link.txt", "absent")).not.toBe(0);
    expect(status("file-contains", "dir", "needle")).not.toBe(0);
    expect(status("file-not-contains", "dir", "absent")).not.toBe(0);
  });
});

describe("fix round 1: a waived check list is shown, and only coding plans are judged", () => {

  it("returns nothing for a requirements or design document", () => {
    for (const kind of ["requirements", "design"] as const) expect(planQualityFindings(planDocument(), { kind })).toEqual([]);
  });
});

/** A made-up commit id, as a planner types one. */
const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
/** How a check names the task's base commit: Rovara fills it in when it runs the check. */
const BASE = "$ROVARA_BASE_SHA";

describe("PLAN-CHECK-GITSTATUS: a check never reads the working tree, which AgentX has committed before the checks run", () => {
  const lint = (executable: string, args: string[]) => quality(withChecks([check("proposed-1", "only README.md changed", executable, args)], { "proposed-1": ["1.1"] })).filter((finding) => finding.code === "check-command-lint");
  /** The check the failing task proposed: an awk script counting the lines `git status --porcelain=1` prints. */
  const awkOnStatus = 'BEGIN{c=0; while(("git status --porcelain=1" | getline l)>0) c++; exit c==1?0:1}';

  it("flags git status, git diff with no base, git ls-files --others, in a shell script or an awk script", () => {
    expect(lint("git", ["status", "--porcelain"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("git", ["-C", "repo", "status", "-s"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("git", ["diff", "--name-only"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("git", ["diff", "--cached", "--name-only"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("git", ["diff", "--name-only", "HEAD"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("git", ["diff", "--quiet", "--", "README.md"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("git", ["ls-files", "--others", "--exclude-standard"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("sh", ["-c", "test \"$(git status --porcelain | wc -l)\" = 1"])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("awk", [awkOnStatus])).toMatchObject([{ lint: "git-worktree-state" }]);
    expect(lint("python3", ["-c", "import os; os.system('git status --porcelain')"])).toMatchObject([{ lint: "git-worktree-state" }]);
  });

  it("accepts a diff against a base commit or range, and git read of a committed state", () => {
    expect(lint("git", ["diff", "--name-only", BASE, "HEAD"])).toEqual([]);
    expect(lint("git", ["diff", "--name-only", `${BASE}..HEAD`])).toEqual([]);
    expect(lint("git", ["diff", "--name-only", `${BASE}...HEAD`])).toEqual([]);
    expect(lint("git", ["diff", "--quiet", BASE, "--", "src"])).toEqual([]);
    expect(lint("sh", ["-c", `test "$(git diff --name-only ${BASE} HEAD)" = README.md`])).toEqual([]);
    expect(lint("awk", [`BEGIN{c=0; while(("git diff --name-only ${BASE} HEAD" | getline l)>0) c++; exit c==1?0:1}`])).toEqual([]);
    expect(lint("git", ["log", "--oneline"])).toEqual([]);
    expect(lint("grep", ["-q", "git status", "README.md"])).not.toMatchObject([{ lint: "git-worktree-state" }]);
  });

  it("refuses a 40-character commit id typed into a git check, in every form a check can carry one, and points to the variable", () => {
    const flagged = [
      lint("git", ["diff", "--quiet", BASE_SHA, "HEAD", "--", ".", ":(exclude)README.md"]),
      lint("git", ["diff", "--name-only", `${BASE_SHA}..HEAD`]),
      lint("git", ["-C", "repo", "diff", "--name-only", BASE_SHA, "HEAD"]),
      lint("sh", ["-c", `test "$(git diff --name-only ${BASE_SHA} HEAD)" = README.md`]),
      lint("sh", ["-c", `git diff --name-only ${BASE_SHA} HEAD | wc -l | grep -qx 1`]),
      lint("awk", [`BEGIN{c=0; while(("git diff --name-only ${BASE_SHA} HEAD" | getline l)>0) c++; exit c==1?0:1}`]),
    ];
    // The other ways a plan names a revision: ranges, parents, a path at a commit, a lookup.
    for (const args of [["log", "--oneline", `${BASE_SHA}..`], ["log", `${BASE_SHA}..HEAD`], ["rev-parse", BASE_SHA], ["show", `${BASE_SHA}:README.md`], ["diff", `${BASE_SHA}^`, "HEAD"], ["diff", "--stat", `${BASE_SHA}~1`], ["merge-base", "--is-ancestor", BASE_SHA, "HEAD"], ["cat-file", "-e", BASE_SHA]]) flagged.push(lint("git", args));
    flagged.push(lint("bash", ["-c", `set -e; git rev-parse ${BASE_SHA} && git diff --quiet ${BASE_SHA} HEAD`]));
    for (const findings of flagged) expect(findings).toMatchObject([{ lint: "base-sha-literal" }]);
    const [finding] = flagged[0]!;
    expect(finding?.plannerLine).toContain("$ROVARA_BASE_SHA");
    expect(finding?.plannerLine).toContain("typed id is a guess");
    expect(finding?.plannerLine).not.toContain("file-contains");
    expect(finding?.ownerSentence).toContain("40-character commit id");
    expect(finding?.revisable).toBe(true);
  });

  it("accepts the variable in every place the literal was refused, and a 40-character id that is not a git argument", () => {
    expect(lint("git", ["diff", "--quiet", BASE, "HEAD", "--", ".", ":(exclude)README.md"])).toEqual([]);
    expect(lint("git", ["diff", "--name-only", "${ROVARA_BASE_SHA}..HEAD"])).toEqual([]);
    expect(lint("sh", ["-c", `test "$(git diff --name-only $ROVARA_BASE_SHA HEAD)" = README.md`])).toEqual([]);
    // A pinned dependency or action is a 40-character id too, and checking for it is not naming the base.
    expect(lint("grep", ["-q", `uses: actions/checkout@${BASE_SHA}`, ".github/workflows/ci.yml"])).toEqual([]);
    // Searching for a pinned id with git grep is not naming the base, in a git check or in a script.
    expect(lint("git", ["grep", "-q", BASE_SHA, "--", "package-lock.json"])).toEqual([]);
    expect(lint("git", ["grep", "-q", `uses: actions/checkout@${BASE_SHA}`, "HEAD", "--", ".github"])).toEqual([]);
    expect(lint("sh", ["-c", `git grep -q ${BASE_SHA} -- package-lock.json`])).toEqual([]);
    // Not a commit id: longer or shorter runs of hex digits.
    expect(lint("git", ["diff", "--name-only", `${BASE_SHA}0`, "HEAD"])).toEqual([]);
    expect(lint("git", ["diff", "--name-only", BASE_SHA.slice(0, 12), "HEAD"])).toEqual([]);
  });

  it("tells the planner and the owner what is wrong and what to use", () => {
    const [finding] = lint("git", ["status", "--porcelain"]);
    expect(finding?.plannerLine).toContain("base commit");
    expect(finding?.plannerLine).toContain("git diff --name-only $ROVARA_BASE_SHA HEAD");
    expect(finding?.ownerSentence).toContain("always looks clean");
  });

  it("end to end: after the change is committed, 'only README.md changed' fails written on git status and passes written against the base", () => {
    const folder = mkdtempSync(join(tmpdir(), "git-state-"));
    const git = (...args: string[]): string => execFileSync("git", args, { cwd: folder, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
    git("init", "-q");
    writeFileSync(join(folder, "README.md"), "old\n");
    writeFileSync(join(folder, "app.py"), "print(1)\n");
    git("add", "README.md", "app.py");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD").trim();
    writeFileSync(join(folder, "README.md"), "new\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "candidate");
    const run = (executable: string, args: string[]): number => { try { execFileSync(executable, args, { cwd: folder, stdio: "ignore" }); return 0; } catch (error) { return (error as { status: number }).status; } };
    // Awk exits 0 when the command printed exactly one line, which is README.md.
    const awkOn = (command: string): string => `BEGIN{c=0; while(("${command}" | getline l)>0) { c++; f=l }; exit (c==1 && f ~ /README.md$/) ? 0 : 1}`;
    const oldWay = awkOn("git status --porcelain=1");
    const newWay = awkOn(`git diff --name-only ${base} HEAD`);
    expect(run("awk", [oldWay])).toBe(1);
    expect(run("awk", [newWay])).toBe(0);
    expect(lint("awk", [oldWay])).toMatchObject([{ lint: "git-worktree-state" }]);
    // The real commit id runs, but a plan cannot know it: the plan names the base with the variable, which Rovara fills in.
    expect(lint("awk", [newWay])).toMatchObject([{ lint: "base-sha-literal" }]);
    expect(lint("awk", [awkOn("git diff --name-only $ROVARA_BASE_SHA HEAD")])).toEqual([]);
    // A second changed file makes the new-way check fail, as the task asks.
    writeFileSync(join(folder, "app.py"), "print(2)\n");
    git("add", "app.py");
    git("commit", "-q", "-m", "stray");
    expect(run("awk", [newWay])).toBe(1);
  });
});

describe("CHECK-QUOTING-1202: an inline script never carries a backslash before a quote outside a string", () => {
  const lint = (executable: string, args: string[]) => quality(withChecks([check("proposed-1", "README ends with the line", executable, args)], { "proposed-1": ["1.1"] })).filter((finding) => finding.code === "check-command-lint" && finding.lint === "script-escaped-quote");
  /** The check the failing task stored: the JSON was escaped twice, so the argument holds a backslash before each quote. */
  const doubleEscaped = 'END{exit $0==\\"Beta check 1202.\\"?0:1}';
  const plain = 'END{exit $0=="Beta check 1202."?0:1}';

  it("flags the double-escaped awk program the failing task stored, and its single-quote form", () => {
    expect(lint("awk", [doubleEscaped, "README.md"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("awk", ["-F", ",", "-v", "x=1", doubleEscaped, "README.md"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("mawk", ["END{exit $0==\\'x\\'?0:1}", "README.md"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("python3", ["-c", 'print(\\"hi\\")'])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("node", ["-e", "console.log(\\'hi\\')"])).toMatchObject([{ lint: "script-escaped-quote" }]);
  });

  it("flags it inside a shell script that hands the awk program over in single quotes (the shell passes the backslashes on)", () => {
    expect(lint("sh", ["-c", `awk '${doubleEscaped}' README.md`])).toMatchObject([{ lint: "script-escaped-quote" }]);
  });

  it("accepts plain quotes, and a backslash-quote that is valid where it stands", () => {
    expect(lint("awk", [plain, "README.md"])).toEqual([]);
    expect(lint("awk", ['BEGIN{print "a\\"b"}'])).toEqual([]);
    expect(lint("awk", ['/a\\"b/{found=1} END{exit found?0:1}', "README.md"])).toEqual([]);
    expect(lint("awk", ['END{exit ($0 ~ /x\\"y/ && $0 == "z\\"w")?0:1} # \\"', "README.md"])).toEqual([]);
    expect(lint("awk", ["-f", "check.awk", 'a\\"b'])).toEqual([]);
    expect(lint("python3", ["-c", 'print("a\\"b")'])).toEqual([]);
    expect(lint("node", ["-e", "console.log('it\\'s')"])).toEqual([]);
    expect(lint("sh", ["-c", `awk '${plain}' README.md`])).toEqual([]);
    // Only the program text is read: a file name or a grep pattern may hold a backslash and a quote.
    expect(lint("awk", [plain, 'weird\\"name.md'])).toEqual([]);
    expect(lint("grep", ["-qF", 'say \\"hi\\"', "README.md"])).toEqual([]);
  });

  it("review: accepts the usual legitimate backslashes (regex escapes, printf newlines, JSON inside a string)", () => {
    expect(lint("grep", ["-qE", "\\.", "README.md"])).toEqual([]);
    expect(lint("grep", ["-qE", '\\"version\\": \\"1', "package.json"])).toEqual([]);
    expect(lint("printf", ["%s\\n", "x"])).toEqual([]);
    expect(lint("awk", ["/\\./{n++} END{exit n?0:1}", "README.md"])).toEqual([]);
    expect(lint("awk", ['$0 ~ /\\"/ {f=1} END{exit !f}', "README.md"])).toEqual([]);
    expect(lint("awk", ['BEGIN{printf "%s\\n", "x"}'])).toEqual([]);
    expect(lint("python3", ["-c", 'import json,sys; sys.exit(0 if json.loads("{\\"a\\": 1}")["a"] == 1 else 1)'])).toEqual([]);
    expect(lint("python3", ["-c", 'import re; re.search(r"\\.", "a.b")'])).toEqual([]);
    expect(lint("python3", ["-c", 'print("""a\\"b""")'])).toEqual([]);
    expect(lint("node", ["-e", "JSON.parse('{\"a\":\"b\\\\\"c\"}')"])).toEqual([]);
  });

  it("accepts an awk regular expression after a closing brace, a node regular expression literal and node comments", () => {
    expect(lint("awk", ['/a/{print} /b\\"/{print}', "README.md"])).toEqual([]);
    expect(lint("node", ["-e", 'process.exit(/\\"/.test("x")?1:0)'])).toEqual([]);
    expect(lint("node", ["-e", '"a\\"b".replace(/\\"/g,"")'])).toEqual([]);
    expect(lint("node", ["-e", "`x ${\"\\\"\"} y`; // it\\\"s"])).toEqual([]);
    expect(lint("node", ["-e", "/* it\\'s */ console.log(1)"])).toEqual([]);
    // Still flagged: a stray backslash-quote after a regex literal, a comment or a division.
    expect(lint("node", ["-e", "/x/.test(1); // ok\nconsole.log(\\'hi\\')"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("awk", ['/a/{print} {print \\"x\\"}', "README.md"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("awk", ["{n = a / b; print \\\"x\\\"}", "README.md"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    // `++` and `--` end an operand, so the slash after them divides; a blank after `+` or `-` keeps the operator, so the slash after it still starts a regular expression.
    expect(lint("node", ["-e", "let i=1; i++ / 2; console.log(\\'hi\\')"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    expect(lint("node", ["-e", 'console.log(1 + /\\"/.test("x"))'])).toEqual([]);
    expect(lint("node", ["-e", 'console.log(1 - /"/.test("x"), \\\'hi\\\')'])).toMatchObject([{ lint: "script-escaped-quote" }]);
  });

  it("tells the planner what to write and the owner what is wrong", () => {
    const [finding] = lint("awk", [doubleEscaped, "README.md"]);
    expect(finding?.plannerLine).toContain("plain quote");
    expect(finding?.plannerLine).toContain("syntax error");
    expect(finding?.ownerSentence).toContain("backslash before a quote");
  });

  it("end to end: awk stops with a non-zero status on the stored form (2 in mawk and BSD awk, 1 in gawk) and exits 0 on the plain form; the doubled JSON parses to the bad argument and is flagged", () => {
    const folder = mkdtempSync(join(tmpdir(), "awk-quote-"));
    writeFileSync(join(folder, "README.md"), "old\nBeta check 1202.\n");
    const run = (args: string[]): number => { try { execFileSync("awk", args, { cwd: folder, stdio: "ignore" }); return 0; } catch (error) { return (error as { status: number }).status; } };
    expect(run([doubleEscaped, "README.md"])).not.toBe(0);
    expect(run([plain, "README.md"])).toBe(0);
    // The planner's JSON with the escape written twice: JSON.parse leaves a backslash and a quote in the argument.
    const stored = (JSON.parse('["END{exit $0==\\\\\\"x\\\\\\"?0:1}"]') as string[])[0]!;
    expect(stored).toBe('END{exit $0==\\"x\\"?0:1}');
    expect(lint("awk", [stored, "README.md"])).toMatchObject([{ lint: "script-escaped-quote" }]);
    // The correct JSON gives plain quotes.
    expect((JSON.parse('["END{exit $0==\\"x\\"?0:1}"]') as string[])[0]).toBe('END{exit $0=="x"?0:1}');
  });
});

describe("PLAN-CHECK-QUALITY-1204: a program typed as a shell line is one argument too many", () => {
  const lint = (executable: string, args: string[]) => quality(withChecks([check("proposed-1", "README ends with the line", executable, args)], { "proposed-1": ["1.1"] })).filter((finding) => finding.code === "check-command-lint" && finding.lint === "script-split-argument");

  it("flags the forms the beta plans stored: python3 -c import ... and awk END{...} with no quotes, each program split over several arguments", () => {
    expect(lint("python3", ["-c", "import", "sys;", "sys.exit(0)", "README.md"])).toMatchObject([{ lint: "script-split-argument" }]);
    expect(lint("python3", ["-c", "from", "pathlib", "import", "Path"])).toMatchObject([{ lint: "script-split-argument" }]);
    expect(lint("awk", ["END{exit", "NR==1?0:1}", "README.md"])).toMatchObject([{ lint: "script-split-argument" }]);
    expect(lint("awk", ["-F", ",", "END{exit", "$0==\"x\"?0:1}", "README.md"])).toMatchObject([{ lint: "script-split-argument" }]);
    expect(lint("node", ["-e", "const", "fs=require('fs')"])).toMatchObject([{ lint: "script-split-argument" }]);
    expect(lint("python3", ["-c", "print('x'"])).toMatchObject([{ lint: "script-split-argument" }]);
  });

  it("accepts a whole program in one argument, with quotes, regular expressions, comments and brackets inside it", () => {
    expect(lint("python3", ["-c", "import sys; sys.exit(0 if open('README.md').read().splitlines()[-1] == 'x' else 1)", "README.md"])).toEqual([]);
    expect(lint("python3", ["-c", "print(\"it's {fine} (really)\")  # a ) in a comment"])).toEqual([]);
    expect(lint("awk", ["END{exit NR==1?0:1}", "README.md"])).toEqual([]);
    expect(lint("awk", ["/\\{/{n++} END{exit n?0:1}", "README.md"])).toEqual([]);
    expect(lint("awk", ["NR==2", "README.md"])).toEqual([]);
    expect(lint("awk", ["-f", "check.awk", "README.md"])).toEqual([]);
    expect(lint("node", ["-e", "const fs = require('fs'); process.exit(fs.readFileSync('README.md', 'utf8').endsWith('x\\n') ? 0 : 1)"])).toEqual([]);
    expect(lint("node", ["-e", "console.log(`${1 + 1}`) // ) in a comment"])).toEqual([]);
    expect(lint("grep", ["-qxF", "import", "README.md"])).toEqual([]);
  });

  it("tells the planner to write the program as one argument, and the owner what is wrong", () => {
    const [finding] = lint("python3", ["-c", "import", "sys;"]);
    expect(finding?.plannerLine).toContain("ONE argument");
    expect(finding?.plannerLine).toContain("no shell");
    expect(finding?.ownerSentence).toContain("several arguments");
    expect(finding?.revisable).toBe(true);
  });

  it("the finding is one the planner is sent back for once, before any person is asked", () => {
    const findings = quality(withChecks([check("proposed-1", "README ends with the line", "python3", ["-c", "import", "sys;"])], { "proposed-1": ["1.1"] }));
    expect(autoRevisableFindings(findings, true).map((finding) => finding.lint)).toContain("script-split-argument");
  });
});

describe("CHECK-AND-WORDING: a line count must not depend on a trailing newline", () => {
  const lint = (executable: string, args: string[]) => quality(withChecks([check("proposed-1", "notes.txt has one line", executable, args)], { "proposed-1": ["1.1"] })).filter((finding) => finding.code === "check-command-lint");

  it("flags wc -l on a file (an operand, a < redirect, or cat feeding it), the form that failed on a one-line file with no newline", () => {
    expect(lint("sh", ["-c", "test 1 -eq $(wc -l < notes.txt)"])).toMatchObject([{ lint: "wc-line-count" }]);
    expect(lint("sh", ["-c", "n=$(wc -l notes.txt); test \"${n%% *}\" -eq 1"])).toMatchObject([{ lint: "wc-line-count" }]);
    expect(lint("sh", ["-c", "cat notes.txt | wc -l | grep -qx 1"])).toMatchObject([{ lint: "wc-line-count" }]);
    expect(lint("wc", ["-l", "notes.txt"])).toMatchObject([{ lint: "wc-line-count" }]);
    expect(lint("wc", ["--lines", "notes.txt"])).toMatchObject([{ lint: "wc-line-count" }]);
  });

  it("does not flag counting the lines another command printed, nor the robust awk form", () => {
    expect(lint("sh", ["-c", `git diff --name-only ${BASE} HEAD | wc -l | grep -qx 1`])).toEqual([]);
    expect(lint("awk", ["END{exit NR==1?0:1}", "notes.txt"])).toEqual([]);
    expect(lint("wc", ["-c", "notes.txt"])).toMatchObject([{ lint: "exit-ignores-match" }]);
  });

  it("tells the planner and the owner what is wrong and what to use", () => {
    const [finding] = lint("wc", ["-l", "notes.txt"]);
    expect(finding?.plannerLine).toContain("awk");
    expect(finding?.plannerLine).toContain("wc -l");
    expect(finding?.ownerSentence).toContain("one line short");
  });

  it("the awk form the guidance gives passes a one-line file with no trailing newline, with or without one; wc -l reads the same file as 0 lines", () => {
    const folder = mkdtempSync(join(tmpdir(), "line-count-"));
    const bare = join(folder, "bare.txt");
    const ended = join(folder, "ended.txt");
    const two = join(folder, "two.txt");
    writeFileSync(bare, "hello");
    writeFileSync(ended, "hello\n");
    writeFileSync(two, "a\nb");
    const awk = (file: string): number => { try { execFileSync("awk", ["END{exit NR==1?0:1}", file], { stdio: "ignore" }); return 0; } catch (error) { return (error as { status: number }).status; } };
    expect(execFileSync("sh", ["-c", "wc -l < \"$1\"", "sh", bare]).toString().trim()).toBe("0");
    expect(awk(bare)).toBe(0);
    expect(awk(ended)).toBe(0);
    expect(awk(two)).toBe(1);
  });
});
