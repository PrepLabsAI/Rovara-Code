// ONE-PLAN 1210 (M4, PLAN.md 5.5): the surfaces say the proof record's words. The description's Proven line ends with the record's checks sentence (so a check that failed before the change reads the same as on the task page), and
// the merge box's line is the record's merge-box words: "Ready to merge" never stands alone beside a proof that is not complete.
import { describe, expect, it } from "vitest";
import { prVerdictOf, proofChecksSentence, proofLine, type PrVerdictInput, type ProofSummary } from "@agentx/contracts";
import { mergeBoxProofLine } from "../../packages/broker/src/core-host/app/attention.js";

const NOW = "2026-12-10T12:00:00.000Z";
const base: PrVerdictInput = {
  asOf: NOW, checks: [{ label: "pytest unit tests", status: "passed" }], risk: { level: "low", reasons: [], judged: true },
  reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false },
  requirements: [{ id: "1", text: "Adds two numbers", result: "not_tested" }, { id: "2", text: "Multiplies", result: "not_tested" }],
};
const record = (over: Partial<ProofSummary> = {}): ProofSummary => ({
  level: "not_proven", requirements: [
    { id: "1", text: "Adds two numbers", status: "not_checked", evidence: [] }, { id: "2", text: "Multiplies", status: "not_checked", evidence: [] },
  ], checks: [{ name: "pytest unit tests", result: "failing_before", link: "" }, { name: "lint", result: "pass", link: "" }], pictures: [], notChecked: [], ...over,
});

describe("the description's Proven line carries the record's checks sentence", () => {
  it("a check that failed before the change is said the way the task page says it, beside a count that is never 'passed, 0 proven'", () => {
    const verdict = prVerdictOf({ ...base, proof: record() });
    expect(verdict.lines.proven).toContain("1 check ran clean, but it does not prove a requirement. Checks: 1 already failing before this change.");
    expect(verdict.lines.proven).not.toMatch(/\bpassed\b/u);
    expect(verdict.lines.proven).toContain("0 of 2 requirements proven");
    expect(verdict.result).not.toMatch(/passed · 0 of/u);
  });
  it("without a record the line is what it was", () => {
    expect(prVerdictOf(base).lines.proven).not.toContain("Checks:");
    expect(prVerdictOf({ ...base, proof: record({ checks: [] }) }).lines.proven).not.toContain("Checks:");
  });
});

describe("passed never sits beside 0 proven (the shared checks sentence)", () => {
  const checks = (...results: Array<"pass" | "fail" | "failing_before" | "could_not_run">) => results.map((result, index) => ({ name: `check ${String(index)}`, result, link: "" }));
  const proven = { id: "1", text: "Adds", status: "proven" as const, provenBy: "test" as const, evidence: [{ kind: "check" as const, label: "t", link: "" }] };
  const unproven = { id: "2", text: "Multiplies", status: "not_checked" as const, evidence: [] };
  it("no requirement proven: the clean checks are said to prove nothing, in every surface's words", () => {
    expect(proofChecksSentence(record({ checks: checks("pass", "pass", "pass") }))).toBe("3 checks ran clean, but none of them proves a requirement.");
    expect(proofChecksSentence(record({ checks: checks("pass", "fail") }))).toBe("1 check ran clean, but it does not prove a requirement. Checks: 1 failed.");
    expect(proofLine(record({ checks: checks("pass", "pass", "pass") }))).not.toMatch(/\bpassed\b/u);
  });
  it("at least one requirement proven: the plain 'Checks: N passed' stays; no check passed: no clean words", () => {
    expect(proofChecksSentence(record({ level: "partly_proven", requirements: [proven, unproven], checks: checks("pass", "pass", "pass") }))).toBe("Checks: 3 passed.");
    expect(proofChecksSentence(record({ checks: checks("fail", "could_not_run") }))).toBe("Checks: 1 failed, 1 couldn't run.");
  });
  it("the pull request's line and the merge box say the same sentence", () => {
    const failed = record({ checks: checks("pass", "pass", "pass", "fail") });
    const sentence = "3 checks ran clean, but none of them proves a requirement. Checks: 1 failed.";
    expect(prVerdictOf({ ...base, proof: failed }).lines.proven).toContain(sentence);
    expect(mergeBoxProofLine(failed)).toContain(sentence);
  });
});

describe("the merge box's proof line", () => {
  it("proven: the plain count, no choices", () => {
    const proven = record({ level: "proven", requirements: [{ id: "1", text: "Adds", status: "proven", provenBy: "test", evidence: [{ kind: "check", label: "pytest unit tests", link: "" }] }], checks: [{ name: "pytest unit tests", result: "pass", link: "" }] });
    expect(mergeBoxProofLine(proven)).toBe("Proof: Proven 1 of 1. Proven: test - pytest unit tests. Checks: 1 passed.");
  });
  it("not proven: the sentence, the two choices, and the checks, never 'Proven 0 of 2'", () => {
    const words = mergeBoxProofLine(record());
    expect(words).toContain("Proof: Not proven: no check covers 2 requirements.");
    expect(words).toContain("Ask for more checks, or mark it ready anyway.");
    expect(words).toContain("1 check ran clean, but it does not prove a requirement. Checks: 1 already failing before this change.");
    expect(words).not.toMatch(/\bpassed\b/u);
    expect(words).not.toMatch(/Proven 0 of/u);
  });
  it("a record that says proven with no evidence behind it is read as not proven", () => {
    const hollow = record({ level: "proven", requirements: [{ id: "1", text: "Adds", status: "proven", evidence: [] }], checks: [{ name: "lint", result: "pass", link: "" }] });
    expect(mergeBoxProofLine(hollow)).toContain("Not proven");
  });
});
