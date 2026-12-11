// FABLE-E2E-REVIEW-1211 lane A (planner): rung 2 gets a producer, and the proving test is written against something that exists today.
//   2.1  the planner prompt asks for `pageChecks` ONLY when the project's verified profile says the app starts (and only in a coding plan with the plan-quality guidance); a page requirement with no page check is flagged
//        (a warning on the card, never a revision); the plan card's "how it's proven" sentence reads a page check as a browser check.
//   2.4  the planner is told to write the proving test against something that exists on the base; a check whose test the plan creates alone is flagged (a warning, never a revision).
//   3.6  the page-check naming rule has a stop-word and generic-word list and needs a meaningful word: `getByText("the")` and the page's own title name nothing.
import { describe, expect, it } from "vitest";
import {
  PAGE_NAME_GENERIC_WORDS, PLAN_QUALITY_CODES, pageAssertionsNameTheClaim, pageChecksNotNamingTheirClaims, pageCheckProofOf, planQualityFinding, type OrgId, type PageCheck, type PlanDocument, type ProjectProfile,
} from "@agentx/contracts";
import { PAGE_CHECKS_GUIDANCE, TEST_LOADS_ON_BASE_GUIDANCE, asksForPlanQuality, planDocumentInstructions, withoutPlanQualityText } from "../../packages/broker/src/developer/plan-instructions.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { autoRevisableFindings } from "../../packages/broker/src/developer/plan-self-check.js";
import { claimProofKind, planOneScreen } from "../../packages/broker/src/developer/plan-one-screen.js";
import { structuredPlanRules } from "../../packages/broker/src/core/plan/prompts.js";
import { projectAppStarts } from "../../packages/broker/src/core/plan/context.js";
import { appStartsInProfile } from "../../packages/broker/src/core/proof/browser-evidence-derived.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { planDocument } from "../support/plan-documents.js";

const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;

const pageCheck = (over: Partial<PageCheck> = {}): PageCheck => ({ id: "pc1", proves: ["1"], route: "/orders", expect: [{ kind: "visible", by: { role: "button", name: "Export CSV" } }], ...over });
const command = (id: string, args: string[]) => ({ id, label: `check ${id}`, command: { cwd: "repo/web", executable: "npx", args, timeoutSeconds: 60 } });

/** A plan whose first requirement names a page that needs no sign-in. */
const pagePlan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({
  claims: [{ id: "1", text: "The /orders page shows an \"Export CSV\" button", evidence: [{ kind: "code", path: "repo/web/src/pages/Orders.tsx", startLine: 1, endLine: 9, note: "the page" }] }],
  notChanging: ["None"],
  decisions: [],
  ...over,
});

describe("2.1 the planner prompt asks for page checks only when the app starts", () => {
  it("a coding plan with the quality guidance and an app that starts carries the page-check guidance", () => {
    const asked = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true });
    expect(asked).toContain(PAGE_CHECKS_GUIDANCE);
    // What the guidance says: the member, the locator shapes, a positive assertion that names the requirement, fails on base, and no sign-in.
    expect(PAGE_CHECKS_GUIDANCE).toContain("`pageChecks`");
    expect(PAGE_CHECKS_GUIDANCE).toContain("\"route\"");
    expect(PAGE_CHECKS_GUIDANCE).toContain("data-testid");
    expect(PAGE_CHECKS_GUIDANCE).toMatch(/POSITIVE expectation/u);
    expect(PAGE_CHECKS_GUIDANCE).toMatch(/FAIL on the code as it is today/u);
    expect(PAGE_CHECKS_GUIDANCE).toMatch(/not signed in/u);
    expect(PAGE_CHECKS_GUIDANCE).toMatch(/not the page's own title/u);
  });

  it("no mention of page checks when the app is not known to start, in a design or a requirements document, or without the quality guidance", () => {
    for (const input of [
      { kind: "plan", path: "FULL", planQuality: true },
      { kind: "plan", path: "QUICK", planQuality: true, pageChecks: false },
      { kind: "plan", path: "FULL", pageChecks: true },
      { kind: "design", path: "FULL", planQuality: true, pageChecks: true },
      { kind: "requirements", path: "FULL", planQuality: true, pageChecks: true },
    ] as const) {
      const text = planDocumentInstructions(input);
      expect(text, JSON.stringify(input)).not.toContain(PAGE_CHECKS_GUIDANCE);
      expect(text, JSON.stringify(input)).not.toContain("Page checks: this project's app starts");
    }
  });

  it("a worker that cannot read the plan-quality members is sent none of it, page checks included", () => {
    const asked = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true });
    expect(asksForPlanQuality(asked)).toBe(true);
    expect(withoutPlanQualityText(asked)).not.toContain("pageChecks");
  });

  it("the structured planning rules pass the profile's answer through (coding plans only)", () => {
    const rules = (input: Parameters<typeof structuredPlanRules>[0]) => structuredPlanRules(input);
    expect(rules({ kind: "plan", path: "FULL", rovaraV2: true, appStarts: true })).toContain(PAGE_CHECKS_GUIDANCE);
    expect(rules({ kind: "plan", path: "FULL", rovaraV2: true })).not.toContain(PAGE_CHECKS_GUIDANCE);
    expect(rules({ kind: "plan", path: "FULL", rovaraV2: true, appStarts: false })).not.toContain(PAGE_CHECKS_GUIDANCE);
    expect(rules({ kind: "design", path: "FULL", rovaraV2: true, appStarts: true })).not.toContain(PAGE_CHECKS_GUIDANCE);
  });
});

describe("2.1 the profile says whether the app starts", () => {
  const evidence = { runId: "r1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/x" };
  const appOf = (state: "verified" | "missing", stale = false) => ({
    state, source: "scan", ...(stale ? { stale: true } : {}),
    ...(state === "verified" ? { evidence, value: { start: "npm run dev", port: 3000, health: "/", pages: [], services: [], env: [] } } : {}),
  });
  const profileOf = (state: "verified" | "missing", extra: { stale?: boolean } = {}): ProjectProfile => ({
    projectId: "p1", version: 1, updatedAt: "2026-12-10T10:00:00Z", units: [{ path: ".", language: ["typescript"], app: appOf(state, extra.stale === true) }],
  }) as unknown as ProjectProfile;

  it("one verified, fresh start is a yes; none, a stale one, an unproven one or several proven apps are a no", () => {
    expect(appStartsInProfile(profileOf("verified"))).toBe(true);
    expect(appStartsInProfile(undefined)).toBe(false);
    expect(appStartsInProfile(profileOf("missing"))).toBe(false);
    expect(appStartsInProfile(profileOf("verified", { stale: true }))).toBe(false);
    expect(appStartsInProfile({ projectId: "p1", units: [] } as unknown as ProjectProfile)).toBe(false);
    // Nothing is guessed with several proven apps (the recipe is not derived either).
    expect(appStartsInProfile({ projectId: "p1", units: [{ path: ".", app: appOf("verified") }, { path: "other", app: appOf("verified") }] } as unknown as ProjectProfile)).toBe(false);
  });

  it("is read from the stored profile, and a project with no profile is a no", async () => {
    const store = new MemoryDocumentStore();
    expect(await projectAppStarts({ store, companyId: org }, { project: "p1" })).toBe(false);
    expect(await writeProjectProfile(store, org, "p1", profileOf("verified"), undefined)).toBe(true);
    expect(await projectAppStarts({ store, companyId: org }, { project: "p1" })).toBe(true);
    expect(await projectAppStarts({ store, companyId: org }, { project: "other" })).toBe(false);
  });
});

describe("2.1 the plan check flags a page requirement with no page check", () => {
  const codes = (plan: PlanDocument, appStarts: boolean | undefined) => planQualityFindings(plan, { kind: "plan", needs: appStarts === undefined ? {} : { appStarts } });

  it("flags a requirement that names a page when the app starts and no page check proves it", () => {
    const found = codes(pagePlan(), true).find((finding) => finding.code === "page-check-missing");
    expect(found).toMatchObject({ code: "page-check-missing", claimIds: ["1"], revisable: false });
    expect(found!.ownerSentence).toContain("no browser check of that page is planned");
  });

  it("is a warning for the card: never an automatic revision", () => {
    const findings = codes(pagePlan(), true);
    expect(findings.some((finding) => finding.code === "page-check-missing")).toBe(true);
    expect(autoRevisableFindings(findings, true).some((finding) => finding.code === "page-check-missing")).toBe(false);
  });

  it("says nothing when the app is not known to start", () => {
    expect(codes(pagePlan(), false).some((finding) => finding.code === "page-check-missing")).toBe(false);
    expect(codes(pagePlan(), undefined).some((finding) => finding.code === "page-check-missing")).toBe(false);
  });

  it("says nothing when a page check proves the requirement, or a requirement under it", () => {
    expect(codes(pagePlan({ pageChecks: [pageCheck()] }), true).some((finding) => finding.code === "page-check-missing")).toBe(false);
    const nested = pagePlan({ claims: [{ id: "1", text: "The /orders page shows an \"Export CSV\" button", children: [{ id: "1.1", text: "The button is in the toolbar" }] }], pageChecks: [pageCheck({ proves: ["1.1"] })] });
    expect(codes(nested, true).some((finding) => finding.code === "page-check-missing")).toBe(false);
  });

  it("leaves alone a requirement with no page, one behind a sign-in or a role, and one the plan says no check can prove", () => {
    const none = pagePlan({ claims: [{ id: "1", text: "Payments that time out are retried" }] });
    expect(codes(none, true).some((finding) => finding.code === "page-check-missing")).toBe(false);
    for (const text of ["A signed in member sees the /orders export button", "An admin sees the /orders page's Export CSV button", "The /account page shows my orders"]) {
      expect(codes(pagePlan({ claims: [{ id: "1", text }] }), true).some((finding) => finding.code === "page-check-missing"), text).toBe(false);
    }
    expect(codes(pagePlan({ noCheck: { "1": { kind: "appearance", reason: "Only a person can judge it." } } }), true).some((finding) => finding.code === "page-check-missing")).toBe(false);
  });

  it("a page check covers its requirement for the coverage rule too, so a browser-proved requirement is not 'not covered'", () => {
    const bare = pagePlan({ checks: { proposed: [], noneReason: undefined, proves: {} } as never });
    const covered = pagePlan({ pageChecks: [pageCheck()], checks: { proposed: [], proves: {} } as never });
    // The Not changing entry has no check in either plan; requirement 1 is what a page check covers.
    const uncovered = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan" }).filter((finding) => finding.code === "claim-not-covered").flatMap((finding) => finding.claimIds ?? []);
    expect(uncovered(bare)).toContain("1");
    expect(uncovered(covered)).not.toContain("1");
    // A check that only says something is absent does not cover it.
    const negative = pagePlan({ pageChecks: [pageCheck({ expect: [{ kind: "hidden", by: { text: "Archive" } }] })], checks: { proposed: [], proves: {} } as never });
    expect(uncovered(negative)).toContain("1");
  });
});

describe("2.1 the plan card's 'how it's proven' sentence shows a page check", () => {
  const options = { kind: "plan", risk: "Low" } as const;
  const withCheck = pagePlan({ pageChecks: [pageCheck()], checks: { proposed: [], proves: {} } as never });

  it("reads as a browser check on the page, fails today, in the planner's words", () => {
    const plan = { ...withCheck, proofInWords: { "1": "opens the orders page and looks for the Export CSV button" } };
    expect(claimProofKind(plan, plan.claims[0]!)).toBe("browser");
    const row = planOneScreen(plan, options).requirements[0]!;
    expect(row).toMatchObject({ proof: "browser", baseExpectation: "fails_today", how: "Browser check on /orders: opens the orders page and looks for the Export CSV button." });
  });

  it("says what the check does in the check's own words when the planner wrote no sentence", () => {
    const row = planOneScreen(withCheck, options).requirements[0]!;
    expect(row.proof).toBe("browser");
    expect(row.how).toBe("Browser check on /orders: opens /orders and looks for Export CSV.");
  });

  it("a requirement with no page check and no other check is still 'not planned'", () => {
    expect(claimProofKind(pagePlan({ checks: { proposed: [], proves: {} } as never }), pagePlan().claims[0]!)).toBe("not_planned");
  });
});

describe("2.4 the proving test is written against something that exists on the base", () => {
  it("every coding plan with the quality guidance is told so (not a design, not a plan without it)", () => {
    for (const pageChecks of [false, true]) {
      const asked = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true, pageChecks });
      expect(asked).toContain(TEST_LOADS_ON_BASE_GUIDANCE);
    }
    expect(TEST_LOADS_ON_BASE_GUIDANCE).toMatch(/already exists/u);
    expect(TEST_LOADS_ON_BASE_GUIDANCE).toMatch(/existing page, route, component or public function/u);
    expect(TEST_LOADS_ON_BASE_GUIDANCE).toContain("needed new code");
    expect(planDocumentInstructions({ kind: "design", path: "FULL", planQuality: true })).not.toContain(TEST_LOADS_ON_BASE_GUIDANCE);
    expect(planDocumentInstructions({ kind: "plan", path: "QUICK" })).not.toContain(TEST_LOADS_ON_BASE_GUIDANCE);
  });

  const testPlan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({
    claims: [{ id: "1", text: "The export builds a CSV of the orders", evidence: [] }],
    filesChanged: ["repo/web/src/export-csv.ts", "repo/web/tests/export-csv.test.ts"],
    checks: { proposed: [command("c1", ["vitest", "run", "repo/web/tests/export-csv.test.ts"])], proves: { c1: ["1"] }, expectOnBase: { c1: "fail" } } as never,
    ...over,
  });
  const flagged = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan" }).filter((finding) => finding.code === "test-needs-new-files");

  it("flags a check whose test file is added by the plan, when the plan creates every file it could load", () => {
    const found = flagged(testPlan());
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ checkIds: ["c1"], revisable: false });
    expect(found[0]!.ownerSentence).toContain("Checked, not proven");
    // A warning on the card: never an automatic revision.
    expect(autoRevisableFindings(found, true)).toEqual([]);
  });

  it("leaves a test of something the plan read (an existing file it cites), an existing test the plan updates, and a plan that creates no code", () => {
    const cited = testPlan({ claims: [{ id: "1", text: "The export builds a CSV of the orders", evidence: [{ kind: "code", path: "repo/web/src/pages/Orders.tsx", startLine: 1, endLine: 9, note: "the page that will call it" }] }] });
    expect(flagged(cited)).toEqual([]);
    expect(flagged(testPlan({ expectedTestChanges: [{ test: "tests/export-csv.test.ts", change: "update", reason: "it expects the old header" }] }))).toEqual([]);
    expect(flagged(testPlan({ filesChanged: ["repo/web/tests/export-csv.test.ts"] }))).toEqual([]);
    // A citation on a claim under the one the check proves counts.
    const child = testPlan({ claims: [{ id: "1", text: "The export builds a CSV", children: [{ id: "1.1", text: "It is called from the page", evidence: [{ kind: "code", path: "repo/web/src/pages/Orders.tsx", startLine: 1, endLine: 9, note: "x" }] }] }] });
    expect(flagged(child)).toEqual([]);
  });

  it("reads the test file from the stacks' own names and ignores a check that runs no test file", () => {
    for (const args of [["pytest", "tests/test_export.py::test_header"], ["run", "src/export.spec.tsx:12"], ["test", "./export_test.go"]]) {
      const plan = testPlan({ checks: { proposed: [command("c1", args)], proves: { c1: ["1"] } } as never });
      expect(flagged(plan).map((finding) => finding.checkIds), args.join(" ")).toEqual([["c1"]]);
    }
    expect(flagged(testPlan({ checks: { proposed: [command("c1", ["run", "build"])], proves: { c1: ["1"] } } as never }))).toEqual([]);
  });

  it("is a code of its own, with sentences from fixed text and IDs only", () => {
    expect(PLAN_QUALITY_CODES).toContain("test-needs-new-files");
    const finding = planQualityFinding({ code: "test-needs-new-files", checkIds: ["c1"] });
    expect(finding.plannerLine).toContain("exists today");
    expect(finding.ownerSentence).not.toContain("export-csv");
  });
});

describe("3.6 the page-check naming rule has stop-words, generic words and a meaningful-word minimum", () => {
  const claim = "The orders page shows an \"Export CSV\" button";

  it("a name of stop-words or generic words names nothing: getByText(\"the\") proves no requirement", () => {
    for (const text of ["the", "The", "and the", "page", "button", "the page", "shows", "new"]) {
      expect(pageAssertionsNameTheClaim([{ kind: "visible", by: { text } }], "The orders page shows the new button")).toBe(false);
    }
    expect(PAGE_NAME_GENERIC_WORDS.has("the")).toBe(true);
    expect(PAGE_NAME_GENERIC_WORDS.has("button")).toBe(true);
  });

  it("the page's own title (the words of its address) names nothing", () => {
    const orders = [{ kind: "visible" as const, by: { role: "heading" as const, name: "Orders" } }];
    // Without the page, the old rule's behaviour for a name that is a word of the requirement: kept for a caller that has no route.
    expect(pageAssertionsNameTheClaim(orders, "Add an orders page")).toBe(true);
    // With it, the heading the page shows by being there proves nothing about it.
    expect(pageAssertionsNameTheClaim(orders, "Add an orders page", "/orders")).toBe(false);
    expect(pageAssertionsNameTheClaim([{ kind: "visible", by: { text: "Order" } }], "Add an orders page", "/orders")).toBe(false);
    expect(pageChecksNotNamingTheirClaims([pageCheck({ expect: [{ kind: "visible", by: { text: "Orders" } }] })], [{ claimId: "1", text: "Add an orders page" }])).toEqual(["pc1"]);
  });

  it("a meaningful word still names a requirement, with or without the page", () => {
    const exportCsv = [{ kind: "visible" as const, by: { role: "button" as const, name: "Export CSV" } }];
    expect(pageAssertionsNameTheClaim(exportCsv, claim)).toBe(true);
    expect(pageAssertionsNameTheClaim(exportCsv, claim, "/orders")).toBe(true);
    // A requirement that quotes a text needs it named exactly; one that does not quote needs only a meaningful word.
    expect(pageAssertionsNameTheClaim([{ kind: "visible", by: { text: "Export" } }], claim, "/orders")).toBe(false);
    expect(pageAssertionsNameTheClaim([{ kind: "visible", by: { text: "Export" } }], "The orders page has an export button", "/orders")).toBe(true);
    expect(pageChecksNotNamingTheirClaims([pageCheck()], [{ claimId: "1", text: claim }])).toEqual([]);
  });

  it("is the rule the proof applies: a 404 on base plus a generic or page-title assertion is never 'proven'", () => {
    const results = (id: string) => [{ id, before: "fail" as const, after: "pass" as const }];
    const run = (check: PageCheck, text: string) => pageCheckProofOf({ checks: [check], claims: [{ claimId: "1", text }], results: results("pc1.1") })[0]!;
    expect(run(pageCheck({ expect: [{ kind: "visible", by: { text: "the" } }] }), claim)).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
    expect(run(pageCheck({ expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }] }), "Add an orders page")).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
    expect(run(pageCheck(), claim)).toMatchObject({ result: "proven", reason: "failed_before_passes_now" });
  });

  it("a text that is a quoted requirement text is still named exactly (the quote rule is unchanged)", () => {
    expect(pageAssertionsNameTheClaim([{ kind: "visible", by: { text: "Download" } }], claim)).toBe(false);
    expect(pageAssertionsNameTheClaim([{ kind: "text", by: { role: "button", name: "Export" }, equals: "Export CSV" }], claim, "/orders")).toBe(true);
  });
});
