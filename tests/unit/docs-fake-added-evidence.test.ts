// Owner decision 12-13: a check answered by an APPROVED, digest-pinned fake that Rovara drafted from a service's public API docs is ADDED evidence. It never lowers a verdict or holds a pull request; when it fails on the
// original code and passes on the change (the ordinary proof rule) it counts toward Proven, labelled "against a Rovara-made fake of <service> (from its public API docs)"; it is never hidden and never a real-service test.
// Any other Rovara-made fake (a general fake, a made-up answer) keeps the old reading: "Made by Rovara", never change proof.
import { describe, expect, it } from "vitest";
import {
  AGENTX_PREAMBLE_VERSION, CheckEntrySchema, VerificationResultsSchema, agentxPreambleSha256, checksReplyPrefix, checksSection, docsFakeAlsoTestedLine, docsFakeLabel, docsFakeOf, docsFakeSupportWords, madeFieldsOf,
  type CheckEntry, type PlanDocument, type TestProof,
} from "@agentx/contracts";
import { buildProofTable, proofReasonLines, testProofLinesOf, DOCS_FAKE_PROOF_EXPLANATION, DOCS_FAKE_PROOF_PREFIX, MOCK_PROOF_PREFIX, type ProofTableInput } from "../../packages/broker/src/core/proof/proof-table.js";
import { prVerdictOf, type PrVerdictInput } from "../../packages/contracts/src/pr-verdict.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { testingTableLines, testingSectionLines } from "../../packages/broker/src/core/proof/testing-section.js";
import { rowStateOf } from "../../packages/broker/src/core/task-view/checks.js";

const DIGEST = "1".repeat(64);
const command = { cwd: "repo/payments", executable: "npm", args: ["test"], timeoutSeconds: 30 };
const plan = (): PlanDocument => ({
  schemaVersion: 1, title: "Charge with Stripe", why: [{ text: "Charges are not made.", author: "Priya" }],
  claims: [{ id: "1", text: "A charge is created." }, { id: "2", text: "A declined card is shown." }],
  notChanging: [], risks: [], decisions: [],
  checks: { proposed: [{ id: "unit", label: "Unit tests", command }, { id: "lint", label: "Lint", command }], proves: { unit: ["1"], lint: ["2"] } },
});
const proofFor = (verdict: TestProof["items"][number]["verdict"] = "proves_change"): TestProof => ({
  schemaVersion: 1, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 },
  items: [
    { checkId: "readiness:0", label: "Unit tests", granularity: "check", verdict, reason: verdict === "proves_change" ? "assertion_failed_on_old" : "passed_on_old" },
    { checkId: "readiness:1", label: "Lint", granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" },
  ], durationMs: 10,
});
const input = (overrides: Partial<ProofTableInput> = {}): ProofTableInput => ({
  plan: plan(), checkResults: [{ checkId: "unit", status: "PASS" }, { checkId: "lint", status: "PASS" }], scenarioRows: [], testProof: proofFor(), candidateDigest: DIGEST, recordedCheckIds: ["unit", "lint"], ...overrides,
});
const docsDependency = (service = "Stripe") => new Map([["unit", [{ dependencyId: "docs_fake", trust: "made_by_rovara" as const, docsFake: service }]]]);
const strictDependency = new Map([["unit", [{ dependencyId: "general_fake", trust: "made_by_rovara" as const }]]]);
const rowOf = (table: ReturnType<typeof buildProofTable>, claimId: string) => table.rows.find((row) => row.claimId === claimId)!;
const LABEL = docsFakeLabel("Stripe");

describe("the words", () => {
  it("are fixed, name the service, and say what the fake is", () => {
    expect(docsFakeLabel("Stripe")).toBe("against a Rovara-made fake of Stripe (from its public API docs)");
    expect(docsFakeAlsoTestedLine("Stripe")).toBe("Rovara also tested this against a fake of Stripe built from its public API docs: passed");
    expect(docsFakeAlsoTestedLine("Stripe", false)).toContain("did not pass");
    expect(docsFakeSupportWords(["Stripe", "Twilio", "Stripe"])).toBe("also tested against a Rovara-made fake of Stripe and Twilio built from its public API docs");
  });

  it("a mark alone is the old reading: the service counts only with `madeByRovara`", () => {
    expect(docsFakeOf({ madeByRovara: true, docsFake: "Stripe" })).toBe("Stripe");
    expect(docsFakeOf({ madeByRovara: true })).toBeUndefined();
    expect(docsFakeOf({ docsFake: "Stripe" })).toBeUndefined();
    expect(madeFieldsOf({ madeByRovara: true, docsFake: "Stripe" })).toEqual({ madeByRovara: true, docsFake: "Stripe" });
    expect(madeFieldsOf({ docsFake: "Stripe" })).toEqual({});
  });
});

describe("the proof table", () => {
  it("counts a check an approved docs fake answered toward Proven when it fails without the change and passes with it, labelled, never hidden", () => {
    const table = buildProofTable(input({ checkDependencies: docsDependency() }));
    expect(rowOf(table, "1")).toMatchObject({ result: "proven", evidence: [{ kind: "check", state: "proven", label: `${LABEL}: Unit tests`, docsFake: "Stripe" }] });
    expect(rowOf(table, "1").evidence[0]).not.toHaveProperty("notProvenReason");
    expect(proofReasonLines(table)).toContain(DOCS_FAKE_PROOF_EXPLANATION);
    expect(proofReasonLines(table).join(" ")).not.toContain("not Proven");
  });

  it("a pass that does not prove the change is supporting evidence: the row reads exactly as it would without the fake, only labelled", () => {
    const withFake = buildProofTable(input({ testProof: proofFor("does_not_prove"), checkDependencies: docsDependency() }));
    const without = buildProofTable(input({ testProof: proofFor("does_not_prove") }));
    expect(rowOf(withFake, "1").result).toBe(rowOf(without, "1").result);
    expect(rowOf(withFake, "1").evidence[0]).toMatchObject({ state: "passed", label: `${LABEL}: Unit tests`, docsFake: "Stripe" });
    expect(rowOf(withFake, "1").evidence[0]).not.toHaveProperty("notProvenReason");
  });

  it("never lowers a verdict: a docs-fake pass beside another pass keeps the requirement as good as without it", () => {
    const withFake = buildProofTable(input({ checkDependencies: docsDependency() }));
    const without = buildProofTable(input());
    expect(withFake.rows.map((row) => row.result)).toEqual(without.rows.map((row) => row.result));
  });

  it("a failure against the fake is still a failure, and a check that could not run is still not checked", () => {
    expect(rowOf(buildProofTable(input({ checkResults: [{ checkId: "unit", status: "FAILED" }], checkDependencies: docsDependency() })), "1").evidence).toEqual([{ kind: "check", label: "Unit tests", state: "failed" }]);
    expect(rowOf(buildProofTable(input({ checkResults: [{ checkId: "unit", status: "UNKNOWN" }], checkDependencies: docsDependency() })), "1").evidence).toEqual([{ kind: "check", label: "Unit tests", state: "not_checked" }]);
  });

  it("keeps the old rule for every other Rovara-made fake: not Proven, said so", () => {
    const table = buildProofTable(input({ checkDependencies: strictDependency }));
    expect(rowOf(table, "1")).toMatchObject({ result: "passed", evidence: [{ state: "passed", label: `${MOCK_PROOF_PREFIX}Unit tests`, notProvenReason: "made_by_rovara" }] });
    // a check some OTHER Rovara-made fake also answered is not added evidence either
    const mixed = new Map([["unit", [...docsDependency().get("unit")!, ...strictDependency.get("unit")!]]]);
    expect(rowOf(buildProofTable(input({ checkDependencies: mixed })), "1").evidence[0]).toMatchObject({ notProvenReason: "made_by_rovara" });
    expect(proofReasonLines(buildProofTable(input({ checkDependencies: strictDependency })))).not.toContain(DOCS_FAKE_PROOF_EXPLANATION);
  });

  it("qualifies the test-proof line with the fake's own words, and the mock prefix stays for any other fake", () => {
    const provenance = (checkDependencies: ProofTableInput["checkDependencies"]) => ({ recordedCheckIds: ["unit", "lint"], checkDependencies });
    const proof = proofFor();
    expect(testProofLinesOf(proof, DIGEST, provenance(docsDependency()))[0]).toBe(`${DOCS_FAKE_PROOF_PREFIX}Test proof: 1 check fails on the original code and passes now`);
    expect(testProofLinesOf(proof, DIGEST, provenance(strictDependency))[0]).toBe(`${MOCK_PROOF_PREFIX}Test proof: 1 check fails on the original code and passes now`);
    expect(testProofLinesOf(proof, DIGEST, provenance(undefined))).toEqual(["Test proof: 1 check fails on the original code and passes now"]);
  });
});

const entry = (overrides: Partial<CheckEntry> = {}): CheckEntry => ({ id: "readiness:0", label: "npm test", source: "project", before: "passed", after: "passed", class: "passing", output: "ok", durationMs: 10, ...overrides });
const report = (checks: CheckEntry[]) => ({ status: "verified" as const, source: "project" as const, preambleVersion: AGENTX_PREAMBLE_VERSION, preambleSha256: agentxPreambleSha256(), checks, extraTry: "not_needed" as const, agentClaim: "none" as const });

describe("the recorded results and the places a person reads", () => {
  it("take the service with the mark and nothing else, and carry both to the recorded result", () => {
    expect(CheckEntrySchema.safeParse(entry({ madeByRovara: true, docsFake: "Stripe" })).success).toBe(true);
    expect(CheckEntrySchema.safeParse({ ...entry(), docsFake: "line\nbreak" }).success).toBe(false);
    const recorded = (result: object) => VerificationResultsSchema.safeParse({ candidateDigest: DIGEST, producer: "p", environmentId: "e", recordedAt: "2026-12-13T10:00:00.000Z", results: [{ checkId: "unit", status: "PASS", ...result }] }).success;
    expect(recorded({ madeByRovara: true, docsFake: "Stripe" })).toBe(true);
    expect(recorded({ docsFake: "x".repeat(61) })).toBe(false);
    const selected = [{ id: "check-0", command: { cwd: "repo", executable: "npm", args: ["test"] } }];
    expect(verificationResultsOf(selected, [entry({ id: "readiness:0", madeByRovara: true, docsFake: "Stripe", exitCode: 0 })])).toEqual([{ checkId: "check-0", status: "PASS", madeByRovara: true, docsFake: "Stripe" }]);
    expect(verificationResultsOf(selected, [entry({ id: "readiness:0", madeByRovara: true, exitCode: 0 })])).toEqual([{ checkId: "check-0", status: "PASS", madeByRovara: true }]);
  });

  it("the pull request's check line says it as added evidence, and a general fake keeps its old words", () => {
    const lines = checksSection([], report([entry({ madeByRovara: true, docsFake: "Stripe" }), entry({ id: "readiness:1", label: "npm run e2e", madeByRovara: true })])).split("\n").filter((line) => line.startsWith("- "));
    expect(lines[0]).toBe("- `npm test`: passed → passed, passing (Rovara also tested this against a fake of Stripe built from its public API docs: passed)");
    expect(lines[1]).toContain("Made by Rovara: answered by a fake Rovara made, never change proof");
  });

  it("the verdict line counts a docs-fake pass as a pass and says it was also tested against the fake; a general fake is still counted apart", () => {
    const docs = checksReplyPrefix([report([entry({ madeByRovara: true, docsFake: "Stripe" }), entry({ id: "readiness:1", label: "lint" })])]);
    expect(docs).toContain("Checks passed (2 project checks; also tested against a Rovara-made fake of Stripe built from its public API docs).");
    expect(docs).not.toContain("never change proof");
    const general = checksReplyPrefix([report([entry({ madeByRovara: true }), entry({ id: "readiness:1", label: "lint" })])]);
    expect(general).toContain("1 Made by Rovara, never change proof");
  });

  it("the task page reads a docs-fake pass as passed with the fake named, and a general fake as faked", () => {
    const workflow = (result: object) => ({ stage: "VERIFY", state: "READY", verification: { candidateDigest: DIGEST, results: [{ checkId: "unit", status: "PASS", ...result }] } }) as never;
    const verified = { kind: "current", commit: "a".repeat(40), at: "2026-12-13T10:00:00.000Z" } as never;
    expect(rowStateOf(workflow({ madeByRovara: true, docsFake: "Stripe" }), verified, "unit", undefined)).toBe("passed");
    expect(rowStateOf(workflow({ madeByRovara: true }), verified, "unit", undefined)).toBe("faked");
    expect(rowStateOf(workflow({}), verified, "unit", undefined)).toBe("passed");
  });

  it("the testing table lists a docs-fake pass with its words and never as a failure, a warning or an item to check", () => {
    const rows = [{ label: "Unit", command: "npm test", status: "passed" as const, madeByRovara: true as const, docsFake: "Stripe" }, { label: "Lint", command: "npm run lint", status: "passed" as const }];
    const table = testingTableLines(rows, 1).join("\n");
    expect(table).toContain(`passed (${LABEL})`);
    const section = testingSectionLines({ schemaVersion: 1, result: "verified", rows, reasons: [] } as never, 5).join("\n");
    expect(section).toContain("passed, also tested against a Rovara-made fake of Stripe built from its public API docs");
    expect(section).not.toContain("Made by Rovara");
  });
});

describe("the pull request verdict", () => {
  const green = (checks: PrVerdictInput["checks"]): PrVerdictInput => ({
    asOf: "2026-12-13T12:00:00.000Z", testing: { result: "verified" }, checks,
    requirements: [{ id: "R1", text: "A charge is created", result: "proven" }], dependencies: [], testedIn: "sandbox",
    changed: { source: "host", files: 2, added: 20, removed: 1, complete: true, testsAdded: 1, codeChanged: true },
    risk: { level: "low", reasons: ["A small change."], judged: true },
    reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false }, secondReview: { state: "agreed" },
  });
  const pass = (label: string) => ({ label, status: "passed" as const });

  it("a pass against an approved docs fake is not an item to check, and the verdict is the same as without it", () => {
    const withFake = prVerdictOf(green([{ ...pass("Unit tests"), madeByRovara: true, docsFake: "Stripe" }, pass("Lint")]));
    const without = prVerdictOf(green([pass("Unit tests"), pass("Lint")]));
    expect(withFake.items.map((item) => item.kind)).toEqual(without.items.map((item) => item.kind));
    expect(withFake.items.map((item) => item.kind)).not.toContain("check_made_by_rovara");
    expect(withFake.heading).toBe(without.heading);
    expect(withFake.lines.needsYou).toBe(without.lines.needsYou);
  });

  it("says it as added evidence in the checks summary, with the service named", () => {
    const verdict = prVerdictOf(green([{ ...pass("Unit tests"), madeByRovara: true, docsFake: "Stripe" }, pass("Lint")]));
    expect(verdict.drawers.checks).toBe("Checks: 2 of 2 passed, 1 also tested against a Rovara-made fake of Stripe built from its public API docs");
  });

  it("any other Rovara-made fake is still an item a person must check", () => {
    const verdict = prVerdictOf(green([{ ...pass("Unit tests"), madeByRovara: true }, pass("Lint")]));
    expect(verdict.items.map((item) => item.kind)).toContain("check_made_by_rovara");
    expect(verdict.drawers.checks).toContain("1 with a Rovara-made mock");
  });
});
