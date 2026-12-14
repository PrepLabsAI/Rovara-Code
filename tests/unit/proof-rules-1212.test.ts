// Beta 1212 matrix trial 2 (Code 416435d4e): requirement-proof rules that were misapplied. Each case names the mutant it kills. The parent row's reason and the page-check fallback are tested beside the code they change
// (proof-rung1-wiring-1210, planner-page-checks-1211, planner-page-check-revisable-1211).
//  1. T4 ("the test does not name what the requirement names") read DOM names in a node:assert, unittest or Go test, which cannot hold any; and "refused with an error" (a plain ValueError) read as a permission refusal (T5b).
import { describe, expect, it } from "vitest";
import { isRefusalRequirement, isVisualRequirement, testRequirementProofOf, type ChangedTestSource, type TestRequirementClaim, type TestRequirementInput } from "../../packages/contracts/src/test-requirement-proof.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";

const answer = { pass: true, reason: "ok" };
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer, failsForRightReason: answer, real: answer } };
const PROVES = { checkId: "k1", verdict: "proves_change" as const, reason: "assertion_failed_on_old" as const };
const claimOf = (text: string): TestRequirementClaim => ({ claimId: "c1", text, visual: isVisualRequirement(text), refusal: isRefusalRequirement(text) });
const verdictOf = (text: string, test: ChangedTestSource, changedSources: string[]) => {
  const input: TestRequirementInput = { claims: [claimOf(text)], checkProves: { k1: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" }], proofItems: [PROVES], weakening: [], changedTests: [test], changedSources, reviews: { "check:k1#claim:c1": REVIEWED } };
  return testRequirementProofOf(input)[0]!;
};

describe("T4 reads a screen's names only where a screen is what the test looks at", () => {
  const NODE: ChangedTestSource = { path: "test/index.test.js", source: ["const assert = require('node:assert');", "const { greet } = require('../src/index');", "test('greet says hello', () => { assert.equal(greet('Ada'), 'Hello, Ada!'); });"].join("\n") };
  const PYTHON: ChangedTestSource = { path: "tests/test_strings.py", source: ["import unittest", "from strings import title_case", "class T(unittest.TestCase):", "    def test_title(self):", "        self.assertEqual(title_case('a b'), 'A B')"].join("\n") };
  const GO: ChangedTestSource = { path: "humanize_test.go", source: ["package humanize", "func TestSI(t *testing.T) { if got := SI(1000); got != \"1 k\" { t.Fatal(got) } }"].join("\n") };

  // Kills: T4 applied to every claim with "text", "shows" or "page" in it: W1 ("greet shows"), W9 ("A test shows titleCase works"), W10 ("shows as ... qg") read "does not name what the requirement names".
  it("a node:assert, unittest or Go test proves a requirement worded 'shows' or 'text'", () => {
    expect(verdictOf("greet shows the name in its text", NODE, ["src/index.js"])).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
    expect(verdictOf("A test shows titleCase works", PYTHON, ["strings.py"])).toMatchObject({ result: "proven" });
    expect(verdictOf("1000 shows as 1 k", GO, ["humanize.go"])).toMatchObject({ result: "proven" });
  });

  // Kills: dropping T4 altogether: a DOM test that never names what the requirement names must still read "does not name".
  it("a test that looks at a screen still has to name what the requirement names", () => {
    const dom: ChangedTestSource = { path: "src/Orders.test.tsx", source: ['import { Orders } from "./Orders";', 'it("renders", () => { render(<Orders />); expect(screen.getByRole("heading", { name: "Orders" })).toBeInTheDocument(); });'].join("\n") };
    expect(verdictOf('The page shows an "Export CSV" button', dom, ["src/Orders.tsx"])).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
  });

  // Kills: a requirement that names a page being read as a unit test's claim: a page needs a test that looks at it, even when this test has no DOM query.
  it("a requirement that names a page or a route still needs the test to name it", () => {
    expect(verdictOf("The /orders page shows the Export CSV button", NODE, ["src/index.js"])).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(verdictOf("The orders page shows the Export CSV button", NODE, ["src/index.js"])).toMatchObject({ reason: "test_does_not_name_requirement" });
  });

  // Kills: a screen named without the word "page" (a dashboard, a badge, a button, the root path) read as a unit test's claim: a formatter's unit test never proves what a screen shows (review of #2096).
  it("a requirement that names a part of a screen, or the root path, still needs the test to name it", () => {
    const FORMATTER: ChangedTestSource = { path: "src/status.test.ts", source: ['import { statusLabel } from "./status";', 'it("labels", () => { expect(statusLabel("shipped")).toBe("SHIPPED"); });'].join("\n") };
    for (const text of ["The dashboard shows a SHIPPED badge for shipped orders", "Each order's status appears as a badge", "On / each order shows its status", "The Export button is visible in the toolbar", "The request's page (`/`) shows the status"]) {
      expect(verdictOf(text, FORMATTER, ["src/status.ts"])).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    }
  });

  // Kills: the review being skipped for a requirement T4 no longer reads: the claim is Proven only after the independent review.
  it("a requirement T4 does not read still waits for the review", () => {
    const input: TestRequirementInput = { claims: [claimOf("greet shows the name in its text")], checkProves: { k1: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" }], proofItems: [PROVES], weakening: [], changedTests: [NODE], changedSources: ["src/index.js"], reviews: {} };
    expect(testRequirementProofOf(input)[0]).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
  });
});

describe("T5b reads a permission refusal, not every refusal", () => {
  const VALUE_ERROR: ChangedTestSource = { path: "tests/test_mathx.py", source: ["import unittest", "from mathx import clamp", "class T(unittest.TestCase):", "    def test_range(self):", "        with self.assertRaises(ValueError):", "            clamp(1, 5, 3)"].join("\n") };
  const MEMBER_TEST: ChangedTestSource = { path: "src/export.test.ts", source: ['import { exportOrders } from "./export";', 'it("refuses", async () => { expect((await exportOrders({ role: "member" })).status).toBe(403); });'].join("\n") };
  const ADMIN_ONLY_TEST: ChangedTestSource = { path: "src/export.test.ts", source: ['import { exportOrders } from "./export";', 'it("works", async () => { expect((await exportOrders({ role: "admin" })).status).toBe(200); });'].join("\n") };

  // Kills: "refused" alone being a permission word: W2 1.2 ("refused with an error", a plain ValueError) needed a member test that no unit test can hold.
  it("an input refused with an error is not a permission refusal, and its test needs no member", () => {
    expect(isRefusalRequirement("clamp refuses an invalid range with an error")).toBe(false);
    expect(isRefusalRequirement("An invalid range is refused with a ValueError")).toBe(false);
    expect(verdictOf("An invalid range is refused with a ValueError", VALUE_ERROR, ["mathx.py"])).toMatchObject({ result: "proven" });
  });

  // Kills: narrowing too far: the permission requirements the rule was built for must still be refusals.
  it("a permission or role refusal is still one", () => {
    for (const text of ["A member who calls the export directly is refused", "Non-admins are denied access to the export", "The export returns 403", "Calling the export is forbidden for viewers", "Only owners may call the export; it is blocked for guests"]) expect(isRefusalRequirement(text)).toBe(true);
    // Kills: the narrowing dropping sign-in, ownership and direct-call refusals that name no role word (review of #2096).
    for (const text of ["Unauthenticated requests are rejected", "Requests without a valid token are rejected", "Logged-out visitors are blocked from the export", "A user cannot delete another user's comment", "Requests from other tenants are rejected", "Calling the delete endpoint directly is refused"]) expect(isRefusalRequirement(text), text).toBe(true);
    expect(isRefusalRequirement("A member does not see the export button")).toBe(false);
    expect(isRefusalRequirement("Members cannot export orders", "calls export as a member and expects a refusal")).toBe(true);
  });

  // Kills: a permission claim proven without a member test.
  it("a permission refusal still needs a test that calls the action as a member and expects a refusal", () => {
    const text = "A member who calls the export directly is refused";
    expect(verdictOf(text, MEMBER_TEST, ["src/export.ts"])).toMatchObject({ result: "proven" });
    expect(verdictOf(text, ADMIN_ONLY_TEST, ["src/export.ts"])).toMatchObject({ result: "checked_not_proven", reason: "test_not_a_refusal" });
  });
});
