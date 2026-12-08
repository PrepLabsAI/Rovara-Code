// FABLE-FIX-DESIGN-1207 2.8 and 2.9: one definition of "docs only", asked by the plan step and the proof step; a README with a link is a document at both ends. And the headline never joins "checks passed" with
// "0 of N proven": when every check only read files it says how many checks ran and passed (they read files), "No tests ran" only when no check ran, and when a document is proven by reading it says so.
import { describe, expect, it } from "vitest";
import { noTestsRanProofWords, prVerdictOf, readOnlyChecksProofWords, type PrVerdictInput } from "@agentx/contracts";
import { isDocsOnlyTier } from "../../packages/broker/src/developer/plan-quality.js";
import { isContentOnlyChange, kindsAreDocuments } from "../../packages/broker/src/core/proof/content-only.js";

const tierOf = (kinds: string[], extra: Record<string, unknown> = {}) => ({ flow: { tier: { kinds, source: "diff", level: "small", reasons: [], ...extra } } });

describe("2.8: the plan step and the proof step agree on 'docs only'", () => {
  it("a document, and a document with a link or a command in it (install_link), are documents at both ends", () => {
    for (const kinds of [["docs"], ["docs", "install_link"]]) {
      expect(kindsAreDocuments(kinds), kinds.join()).toBe(true);
      expect(isDocsOnlyTier(tierOf(kinds)), kinds.join()).toBe(true);
      expect(isContentOnlyChange(tierOf(kinds) as never), kinds.join()).toBe(true);
    }
  });
  it("code or configuration beside the document is not documents only, at either end", () => {
    for (const kinds of [["docs", "code_config"], ["code_config"], []]) {
      expect(kindsAreDocuments(kinds), kinds.join()).toBe(false);
      expect(isDocsOnlyTier(tierOf(kinds)), kinds.join()).toBe(false);
    }
  });
  it("a risky tier is never documents only for the proof, whatever the kinds say", () => {
    expect(isContentOnlyChange(tierOf(["docs"], { level: "risky" }) as never)).toBe(false);
  });
});

describe("2.9: the headline never says 'checks passed' beside '0 of N proven'", () => {
  const input = (requirements: PrVerdictInput["requirements"]): PrVerdictInput => ({
    asOf: "2026-12-07T12:00:00.000Z", checks: [{ label: "README line", status: "passed" }], requirements, changed: { source: "host", files: 1, added: 1, removed: 0, complete: true, codeChanged: false },
    risk: { level: "low", reasons: ["A small change."], judged: true }, reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false },
  });
  const req = (id: string, extra: Record<string, unknown> = {}) => ({ id, text: `Requirement ${id}`, result: "passed" as const, ...extra });

  it("old behaviour for checks that ran: the count is still in the headline", () => {
    expect(prVerdictOf(input([req("1"), req("2")])).heading).toContain("0 of 2 requirements proven");
  });
  it("when every check only read files and passed, it says the checks ran and read files, with the real counts", () => {
    const words = prVerdictOf({ ...input([req("1", { readOnly: true }), req("2", { readOnly: true })]), checks: [{ label: "README line", status: "passed" }, { label: "README link", status: "passed" }] }).heading;
    expect(words).toContain("Checks ran: 2 of 2 passed (they read files). 0 of 2 requirements proven.");
    expect(words).not.toMatch(/No tests ran|checks passed/iu);
    expect(prVerdictOf(input([req("1", { readOnly: true })])).heading).toContain("Checks ran: 1 of 1 passed (they read files). 0 of 1 requirements proven.");
  });
  it("when some read-only checks failed, the count says so (the result stays 'checks failed')", () => {
    const verdict = prVerdictOf({ ...input([req("1", { readOnly: true }), req("2", { readOnly: true, result: "failed" })]), checks: [{ label: "README line", status: "passed" }, { label: "README link", status: "failed" }] });
    expect(verdict.resultKind).toBe("checks_failed");
    expect(verdict.heading).toContain("Checks ran: 1 of 2 passed (they read files). 0 of 2 requirements proven.");
    expect(verdict.heading).not.toContain("No tests ran");
  });
  it("a check that did not run is not counted as one that ran; 'No tests ran' is kept only when none ran", () => {
    expect(readOnlyChecksProofWords({ proven: 0, total: 1 }, [{ status: "passed" }, { status: "not_run" }, { status: "blocked" }])).toBe("Checks ran: 1 of 1 passed (they read files). 0 of 1 requirements proven.");
    expect(readOnlyChecksProofWords({ proven: 0, total: 1 }, [])).toBe("No tests ran. 0 of 1 requirements proven.");
    expect(readOnlyChecksProofWords({ proven: 0, total: 2 }, [{ status: "not_run" }, { status: "blocked" }])).toBe("No tests ran. 0 of 2 requirements proven.");
    expect(noTestsRanProofWords({ proven: 0, total: 1 })).toBe("No tests ran. 0 of 1 requirements proven.");
  });
  it("mixed: code tests beside read checks keep the existing words", () => {
    const mixed = prVerdictOf({ ...input([req("1", { readOnly: true }), req("2", { readOnly: true })]), checks: [{ label: "README line", status: "passed" }, { label: "npm test", status: "passed", passedTests: 12 }] }).heading;
    expect(mixed).toContain("Rovara's checks passed \u00b7 0 of 2 requirements proven");
    expect(mixed).not.toMatch(/Checks ran|No tests ran|they read files/u);
    const failedMixed = prVerdictOf({ ...input([req("1", { readOnly: true, result: "failed" })]), checksRanCode: true, checks: [{ label: "npm test", status: "failed" }] }).heading;
    expect(failedMixed).not.toMatch(/Checks ran|No tests ran|they read files/u);
    // A requirement that is not read-only keeps the existing words as well.
    expect(prVerdictOf(input([req("1", { readOnly: true }), req("2")])).heading).not.toMatch(/Checks ran|they read files/u);
  });
  it("when a document is proven by reading it, it says so", () => {
    const words = prVerdictOf(input([req("1", { readOnly: true, result: "proven" }), req("2", { readOnly: true, result: "proven" })])).heading;
    expect(words).toContain("2 of 2 requirements proven by reading the changed file.");
  });
});
