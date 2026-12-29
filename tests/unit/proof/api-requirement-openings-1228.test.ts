// OP-RULES2 1228 R-a (owner approved 12-28, beta only): rule C (the screen rule is not applied to a requirement about a call) also reads the openings "Calling <METHOD> /path" and "Requesting <METHOD> /path". Every other condition of rule
// C is unchanged: a page word keeps the screen rule, a changed test that looks at a screen keeps it, a changed test must contain the path, and the ordinary rules apply in full.
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, isVisualRequirement, testRequirementProofOf, testReviewKeyForRequirement, type PlanDocument, type TestProof, type TestRequirementVerdict } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { isApiRequirement, screenRuleApplies } from "../../../packages/broker/src/core/proof/api-requirement.js";
import { testRequirementInputOf, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";

const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const FAILED_REVIEW: TestReviewOutcome = { ran: true, verdict: { checks: { pass: false, reason: "no" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const node = (args: string[]) => ({ executable: "node", args, cwd: "repo/fx" });
const planOf = (text: string): PlanDocument => ({
  schemaVersion: 1, title: "t", why: [{ text: "w", author: "A" }], claims: [{ id: "1", text }], notChanging: [], risks: [], decisions: [],
  checks: { proposed: [{ id: "proposed-1", label: "echo tests", command: node(["--test", "test/echo.test.js"]) }], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } },
}) as unknown as PlanDocument;
const itemOf = (verdict: "proves_change" | "does_not_prove", reason: string): TestProof["items"] => [{ checkId: "readiness:0", label: "echo tests", granularity: "check", verdict, reason }] as TestProof["items"];
const proofOf = (items: TestProof["items"]): TestProof => ({ schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: "d", status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, items, durationMs: 1 } as unknown as TestProof);
// A node test of the API: it names no screen, no button, none of the requirement's words, and imports the changed source.
const API_TEST = { path: "test/echo.test.js", source: ['import { app } from "../src/app.js";', 'test("echo", async () => {', '  const response = await app.inject("/api/echo?q=hello");', "  expect(response.statusCode).toBe(200);", "});"].join("\n") };

type Case = { sentence?: string; items?: TestProof["items"]; review?: TestReviewOutcome | undefined; status?: "PASS" | "FAILED"; sources?: Array<{ path: string; source: string }> };
/** The verdict the rule gives the requirement now, and what it gave with the screen rule on (the claim's `visual` as before this change). */
function verdictsFor(text: string, given: Case = {}): { now: TestRequirementVerdict; was: TestRequirementVerdict; visualBefore: boolean } {
  const input: ProofTableInput = {
    plan: { ...planOf(text), ...(given.sentence === undefined ? {} : { proofInWords: { "1": given.sentence } }) }, checkResults: [{ checkId: "proposed-1", status: given.status ?? "PASS", testsRan: 3 }], scenarioRows: [], testProof: undefined, candidateDigest: "d", recordedCheckIds: ["proposed-1"], changedTestFiles: [],
    changeFileList: [{ repository: "o/r", path: "src/app.js" }, { repository: "o/r", path: "test/echo.test.js" }],
    testRules: { reviews: given.review === undefined ? {} : { [testReviewKeyForRequirement("proposed-1", "1")]: given.review }, testSources: given.sources ?? [API_TEST], changedSources: ["src/app.js"] },
  };
  const ruleInput = testRequirementInputOf(input, proofOf(given.items ?? itemOf("proves_change", "assertion_failed_on_old")))!;
  const visualBefore = isVisualRequirement(text);
  const one = (claimVisual: boolean) => testRequirementProofOf({ ...ruleInput, claims: ruleInput.claims.map((claim) => ({ ...claim, visual: claimVisual })) })[0]!;
  return { now: testRequirementProofOf(ruleInput)[0]!, was: one(visualBefore), visualBefore };
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const OPENINGS = ["Calling", "Requesting", "calling", "requesting"];

describe("the two new openings", () => {
  it("each opening with each method and a path is a call", () => {
    for (const opening of OPENINGS) for (const method of METHODS) expect(isApiRequirement(`${opening} ${method} /api/echo?text=hello returns the text and its length.`), `${opening} ${method}`).toBe(true);
    expect(isApiRequirement("  Calling GET /api/echo without the text parameter answers 400.")).toBe(true);
  });

  // Each of these must stay under the screen rule.
  it.each([
    "Calling GET /x shows a banner on the page.",
    "Requesting GET /api/orders displays the list.",
    "Calling GET /api/echo renders the text.",
    "Requesting POST /orders adds a toast.",
    "Calling GET /api/echo makes the text visible to the user.",
    "Calling GET /api/echo from the dashboard returns the text.",
    "Calling /api/echo returns the text.",
    "Requesting /api/echo returns the text.",
    "Calling get /api/echo returns the text.",
    "Calling GET api/echo returns the text.",
    "Calling GET/api/echo returns the text.",
    "Calling the GET /api/echo endpoint returns the text.",
    "Calling to GET /api/echo returns the text.",
    "Recalling GET /api/echo returns the text.",
    "Recalling POST /api/echo returns the text.",
    "Callings GET /api/echo returns the text.",
    "Requested GET /api/echo returns the text.",
    "The Calling GET /api/echo returns the text.",
    "A user calling GET /api/echo gets the text.",
    "Before calling GET /api/echo the text is typed.",
    "Calling the service without a token gets status 403.",
  ])("%s: stays under the screen rule", (text) => {
    expect(isApiRequirement(text)).toBe(false);
  });

  it("the plan's sentence of proof still keeps the screen rule when it names a page", () => {
    expect(isApiRequirement("Calling GET /api/echo returns the text.", "Opens the page and reads the text.")).toBe(false);
    expect(isApiRequirement("Calling GET /api/echo returns the text.", "Calls the route and checks the text.")).toBe(true);
  });
});

describe("through the rule: the other conditions and the ordinary rules hold", () => {
  const TEXTS = ["Calling GET /api/echo?text=hello returns the text and its character count.", "Requesting GET /api/echo?text=hello returns the text and its character count."];
  it.each(TEXTS)("%s", (text) => {
    const { now, was, visualBefore } = verdictsFor(text, { review: REVIEWED });
    expect(visualBefore).toBe(true);
    expect(was).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(now).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
    // A changed test that looks at a screen, or none that contains the path, keeps the screen rule.
    const ui = { path: "test/ui.test.js", source: 'it("shows", () => { expect(screen.getByText("Saved")).toBeInTheDocument(); });' };
    for (const sources of [[API_TEST, ui], [{ path: "test/o.test.js", source: 'test("x", async () => { await app.inject("/api/echoes"); });' }], []]) expect(screenRuleApplies(text, undefined, sources)).toBe(true);
    // The ordinary rules.
    expect(verdictsFor(text, { review: FAILED_REVIEW }).now).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
    expect(verdictsFor(text, { items: itemOf("does_not_prove", "passed_on_old"), review: REVIEWED }).now).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
    expect(verdictsFor(text, { review: undefined }).now.result).not.toBe("proven");
  });
});
