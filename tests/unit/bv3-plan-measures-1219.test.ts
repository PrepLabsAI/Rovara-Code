// BV3 of DEEP-DIVE-BROWSER-VERIFICATION (planner and plan check for typed browser assertions).
// Proved here:
//   - the plan member: `pageMeasures` reads in a coding plan (and only there), each check proves a claim of the plan, an old plan without it reads as before, the canonical bytes move with it, and the coder's section says
//     what is measured and at which screen size;
//   - the wire form: the answer tool's flat measure check is built back into the document's unions (a false switch is left out, a width or a preset becomes the viewport, an empty step list is left out);
//   - the planner prompt: measure checks are asked only where the host runs them (`pageMeasuresPerWorker`) and the app starts; then the page-check guidance points styling at them instead of `noCheck` "appearance",
//     and the measure guidance offers only values the contract accepts;
//   - the plan check: `page-measure-invalid` (a colour word or screen size the policy lacks, a width no requirement names, a requirement's width no check reads), and a measure check counts as coverage;
//   - the plan card: "Browser check on <page>, <screen size>" with what is measured, and "fails today";
//   - no false Proven: a plan's measure checks with no run, or no review, never read Proven.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_AXE_RULES, PAGE_STYLE_PROPERTY_NAMES, canonicalPlanJson, pageMeasureProofOf, parsePlanDocument, planBlockFromWire, planDocumentMarkdown, readCanonicalPlan,
  type OrgId, type PageMeasureCheck, type PlanDocument, type ProjectProfile,
} from "@agentx/contracts";
import { ROLE_CONTRAST_RULE, ROLE_CONTRAST_ROUTE_RULE, SIGNED_IN_CHECKS_GUIDANCE, PAGE_CHECKS_GUIDANCE, PAGE_CHECKS_LOOK_SENTENCE, PAGE_CHECKS_STYLING_SENTENCE, PAGE_CHECKS_WITH_MEASURES, PAGE_MEASURES_GUIDANCE, planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { planOneScreen } from "../../packages/broker/src/developer/plan-one-screen.js";
import { structuredPlanRules } from "../../packages/broker/src/core/plan/prompts.js";
import { projectBrowserFacts } from "../../packages/broker/src/core/plan/context.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const paidBadge = { role: "status", name: "Paid" } as const;
const measure = (over: Partial<PageMeasureCheck> = {}): PageMeasureCheck => ({
  id: "pm1", proves: ["1"], route: "/invoices", viewport: { preset: "phone" },
  expect: [{ kind: "style", by: paidBadge, property: "background-color", test: { op: "colourIs", colour: { hex: "#16a34a" } } }], ...over,
});
const invoicePlan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({
  claims: [{ id: "1", text: "On the /invoices page the Paid badge has a green background on a phone", evidence: [{ kind: "code", path: "repo/web/src/Invoices.tsx", startLine: 1, endLine: 9, note: "the page" }] }],
  notChanging: ["None"], decisions: [], noCheck: undefined, ...over,
});
const read = (plan: PlanDocument, kind: "plan" | "design" | "requirements" = "plan") => parsePlanDocument(planAnswer(plan), { kind });

describe("the plan member", () => {
  it("reads in a coding plan, and an old plan without it reads as before", () => {
    const parsed = read(invoicePlan({ pageMeasures: [measure()] }));
    expect(parsed.ok && parsed.plan.pageMeasures).toEqual([measure()]);
    const old = read(invoicePlan());
    expect(old.ok && old.plan.pageMeasures).toBeUndefined();
  });

  it("refuses a measure check that proves a claim the plan does not have, and one in a design", () => {
    const stray = read(invoicePlan({ pageMeasures: [measure({ proves: ["9"] })] }));
    expect(stray.ok).toBe(false);
    expect(!stray.ok && stray.errors.join(" ")).toContain("pageMeasures: pm1 proves claim 9");
    const design = read(invoicePlan({ pageMeasures: [measure()] }), "design");
    expect(!design.ok && design.errors.join(" ")).toContain("measure checks belong only in the coding plan");
  });

  it("refuses a selector or a script, as the contract does", () => {
    const bad = read(invoicePlan({ pageMeasures: [measure({ expect: [{ kind: "visible", by: { selector: ".badge" } as never }] })] }));
    expect(bad.ok).toBe(false);
  });

  it("is frozen with the plan: the canonical bytes move with it and read back", () => {
    const withIt = invoicePlan({ pageMeasures: [measure()] });
    expect(canonicalPlanJson(withIt)).not.toBe(canonicalPlanJson(invoicePlan()));
    expect(readCanonicalPlan(canonicalPlanJson(withIt))?.pageMeasures).toEqual([measure()]);
    expect(readCanonicalPlan(canonicalPlanJson({ ...withIt, pageMeasures: [measure({ proves: ["9"] })] }))).toBeUndefined();
  });

  it("tells the coder what is measured and at which screen size", () => {
    const markdown = planDocumentMarkdown(invoicePlan({ pageMeasures: [measure({ steps: [{ do: "click", target: { role: "button", name: "Filter" } }] })] }), { kind: "plan", version: 1, sha256: "a".repeat(64) });
    expect(markdown).toContain("## Browser measurements");
    expect(markdown).toContain('pm1 on /invoices at phone screen, 375 px wide (proves 1): first clicks button "Filter"; then measures the background color of status "Paid": #16a34a');
  });
});

describe("the wire form", () => {
  const wirePlan = (pageMeasures: unknown[]) => ({
    title: "Invoices", why: [{ text: "Asked.", author: "Owner" }], claims: [{ id: "1", text: "The Paid badge is green and the page fits a phone" }], notChanging: ["None"], risks: ["None"], decisions: [], pageMeasures,
  });

  it("builds the document's unions back from the flat members", () => {
    const block = planBlockFromWire(wirePlan([{
      id: "pm1", proves: ["1"], route: "/invoices", viewport: "phone", steps: [],
      expect: [
        { kind: "style", by: { role: "status", name: "Paid", exact: false, caseSensitive: true }, op: "colourIs", property: "background-color", colourHex: "#16a34a", px: 3, other: null },
        { kind: "layout", by: { text: "Total" }, op: "rightOf", other: { text: "Customer" }, px: 9 },
        { kind: "layout", by: { text: "Total" }, op: "widthAtMost", px: 200, other: { text: "ignored" } },
      ],
    }, {
      id: "pm3", proves: ["1"], route: "/invoices",
      expect: [
        { kind: "fits", inside: [] },
        { kind: "state", op: "expanded", by: { role: "button", name: "Menu" }, flag: true },
        { kind: "accessible", op: "axeRulePasses", rule: "button-name", other: { role: "dialog", name: "Pay" }, by: { text: "unused" } },
        { kind: "focusTrap", by: { role: "dialog", name: "Pay" }, other: { role: "button", name: "Pay now" }, tabs: 4 },
      ],
    }, { id: "pm2", proves: ["1"], route: "/invoices", viewportWidth: 414, expect: [{ kind: "style", by: { text: "Paid" }, op: "colourIs", property: "color", colourFamily: "green" }] }]));
    const parsed = parsePlanDocument(block, { kind: "plan" });
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.plan.pageMeasures).toEqual([{
      id: "pm1", proves: ["1"], route: "/invoices", viewport: { preset: "phone" },
      expect: [
        { kind: "style", by: { role: "status", name: "Paid", caseSensitive: true }, property: "background-color", test: { op: "colourIs", colour: { hex: "#16a34a" } } },
        { kind: "layout", by: { text: "Total" }, test: { op: "rightOf", of: { text: "Customer" } } },
        { kind: "layout", by: { text: "Total" }, test: { op: "widthAtMost", px: 200 } },
      ],
    }, {
      id: "pm3", proves: ["1"], route: "/invoices",
      expect: [
        { kind: "fits" },
        { kind: "state", test: { op: "expanded", by: { role: "button", name: "Menu" }, value: true } },
        { kind: "accessible", test: { op: "axeRulePasses", rule: "button-name", within: { role: "dialog", name: "Pay" } } },
        { kind: "focusTrap", dialog: { role: "dialog", name: "Pay" }, opener: { role: "button", name: "Pay now" }, tabs: 4 },
      ],
    }, { id: "pm2", proves: ["1"], route: "/invoices", viewport: { width: 414 }, expect: [{ kind: "style", by: { text: "Paid" }, property: "color", test: { op: "colourIs", colour: { family: "green" } } }] }]);
  });

  it("passes a wrong combination on for the reader to refuse, never makes one up", () => {
    // colourIs with no colour: the reader names it, nothing is filled in.
    const parsed = parsePlanDocument(planBlockFromWire(wirePlan([{ id: "pm1", proves: ["1"], route: "/invoices", expect: [{ kind: "style", by: { text: "Paid" }, op: "colourIs", property: "color" }] }])), { kind: "plan" });
    expect(parsed.ok).toBe(false);
  });
});

describe("the planner prompt", () => {
  it("asks for measure checks only with page checks and the host's word; then styling points at them", () => {
    const off = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true });
    expect(off).toContain(PAGE_CHECKS_GUIDANCE);
    expect(off).not.toContain("`pageMeasures`");
    const on = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, pageMeasures: true });
    expect(on).toContain(PAGE_MEASURES_GUIDANCE);
    expect(on).toContain(PAGE_CHECKS_WITH_MEASURES);
    expect(on).not.toContain(PAGE_CHECKS_STYLING_SENTENCE);
    expect(on).not.toContain(PAGE_CHECKS_LOOK_SENTENCE);
    // Without page checks (the app does not start) nothing about measures is said.
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageMeasures: true })).not.toContain("`pageMeasures`");
  });

  it("swaps exactly the two styling sentences of the page-check guidance", () => {
    expect(PAGE_CHECKS_GUIDANCE).toContain(PAGE_CHECKS_STYLING_SENTENCE);
    expect(PAGE_CHECKS_GUIDANCE).toContain(PAGE_CHECKS_LOOK_SENTENCE);
    expect(PAGE_CHECKS_WITH_MEASURES).not.toContain(PAGE_CHECKS_STYLING_SENTENCE);
    expect(PAGE_CHECKS_WITH_MEASURES).not.toContain(PAGE_CHECKS_LOOK_SENTENCE);
    expect(PAGE_CHECKS_WITH_MEASURES).toContain("`pageMeasures`");
  });

  it("offers only what the contract accepts: every style property, axe rule, colour word and screen size comes from it", () => {
    for (const name of PAGE_STYLE_PROPERTY_NAMES) expect(PAGE_MEASURES_GUIDANCE).toContain(`"${name}"`);
    for (const rule of PAGE_AXE_RULES) expect(PAGE_MEASURES_GUIDANCE).toContain(`"${rule}"`);
    for (const family of DEFAULT_PAGE_MEASURE_POLICY.colourFamilies.hues) expect(PAGE_MEASURES_GUIDANCE).toContain(family.name);
    for (const [name, size] of Object.entries(DEFAULT_PAGE_MEASURE_POLICY.viewports)) expect(PAGE_MEASURES_GUIDANCE).toContain(`${name} ${String(size.width)} px`);
    expect(PAGE_MEASURES_GUIDANCE).toContain('"caseSensitive": true');
    expect(PAGE_MEASURES_GUIDANCE).toContain('`noCheck` kind "appearance"');
  });

  it("is asked of a coding plan only when the app starts and the host runs measure checks", () => {
    const rules = (input: { appStarts?: boolean; pageMeasures?: boolean }) => structuredPlanRules({ kind: "plan", path: "QUICK", rovaraV2: true, ...input });
    expect(rules({ appStarts: true, pageMeasures: true })).toContain(PAGE_MEASURES_GUIDANCE);
    expect(rules({ appStarts: true })).not.toContain(PAGE_MEASURES_GUIDANCE);
    expect(rules({ pageMeasures: true })).not.toContain(PAGE_MEASURES_GUIDANCE);
    expect(structuredPlanRules({ kind: "design", path: "FULL", rovaraV2: true, appStarts: true, pageMeasures: true })).not.toContain(PAGE_MEASURES_GUIDANCE);
  });

  it("reads the host's word fail-closed: absent is never asked", async () => {
    const org = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
    const store = new MemoryDocumentStore();
    const evidence = { runId: "r1", commit: "a".repeat(40), at: "2026-12-10T10:00:00Z", logLink: "/x" };
    const profile = { projectId: "p1", version: 1, updatedAt: "2026-12-10T10:00:00Z", units: [{ path: ".", language: ["typescript"], app: { state: "verified", source: "scan", evidence, value: { start: "npm run dev", port: 3000, health: "/", pages: [], services: [], env: [] } } }] } as unknown as ProjectProfile;
    expect(await writeProjectProfile(store, org, "p1", profile, undefined)).toBe(true);
    expect((await projectBrowserFacts({ store, companyId: org }, { project: "p1" })).pageMeasures).toBeUndefined();
    expect((await projectBrowserFacts({ store, companyId: org, pageMeasuresPerWorker: true }, { project: "p1" })).pageMeasures).toBe(true);
    // No app that starts: nothing is asked, whatever the host says.
    expect((await projectBrowserFacts({ store, companyId: org, pageMeasuresPerWorker: true }, { project: "other" })).pageMeasures).toBeUndefined();
  });
});

describe("the plan check", () => {
  const findings = (plan: PlanDocument, needs = {}) => planQualityFindings(plan, { kind: "plan", needs });
  const uncovered = (all: ReturnType<typeof findings>): string[] => all.find((finding) => finding.code === "claim-not-covered")?.claimIds ?? [];
  const invalid = (plan: PlanDocument) => findings(plan).find((finding) => finding.code === "page-measure-invalid");

  it("lets a sound measure plan through, and counts the check as coverage of its claim", () => {
    const plan = invoicePlan({ pageMeasures: [measure()], proofInWords: { "1": "measures the Paid badge on a phone screen" } });
    const all = findings(plan, { appStarts: true });
    expect(all.map((finding) => finding.code)).not.toContain("page-measure-invalid");
    expect(all.map((finding) => finding.code)).not.toContain("page-check-missing");
    expect(uncovered(all)).not.toContain("1");
  });

  it("a hidden-only measure check is not coverage (it passes on the old code by nature)", () => {
    const plan = invoicePlan({ pageMeasures: [measure({ expect: [{ kind: "hidden", by: paidBadge }] })] });
    expect(uncovered(findings(plan))).toContain("1");
  });

  it("flags a colour word or a screen size the policy does not define", () => {
    expect(invalid(invoicePlan({ pageMeasures: [measure({ expect: [{ kind: "style", by: paidBadge, property: "color", test: { op: "colourIs", colour: { family: "mauve" } } }] })] }))).toMatchObject({ kinds: ["unknown-term"], checkIds: ["pm1"], revisable: true });
    expect(invalid(invoicePlan({ pageMeasures: [measure({ viewport: { preset: "watch" } })] }))).toMatchObject({ kinds: ["unknown-term"], checkIds: ["pm1"] });
  });

  it("flags a width no requirement names, and a requirement's width no check is read at", () => {
    expect(invalid(invoicePlan({ pageMeasures: [measure({ viewport: { width: 414 } })] }))).toMatchObject({ kinds: ["width-not-named"], checkIds: ["pm1"] });
    const named = invoicePlan({ claims: [{ id: "1", text: "The /invoices page fits a 414 px screen with no sideways scrolling" }] });
    expect(invalid({ ...named, pageMeasures: [measure({ expect: [{ kind: "fits" }] })] })).toMatchObject({ kinds: ["width-not-checked"], claimIds: ["1"] });
    expect(invalid({ ...named, pageMeasures: [measure({ viewport: { width: 414 }, expect: [{ kind: "fits" }] })] })).toBeUndefined();
    // A preset at the named width counts as that width.
    const phone = invoicePlan({ claims: [{ id: "1", text: "The /invoices page fits a 375 px screen" }] });
    expect(invalid({ ...phone, pageMeasures: [measure({ expect: [{ kind: "fits" }] })] })).toBeUndefined();
  });

  it("says the problem in fixed words", () => {
    const finding = invalid(invoicePlan({ pageMeasures: [measure({ viewport: { width: 414 } })] }))!;
    expect(finding.plannerLine).toBe("page-measure-invalid: measure check pm1: is read at a width in px that no requirement it proves names (use phone, tablet or desktop, or the width the requirement itself names).");
    expect(finding.ownerSentence).toContain("measure check pm1");
  });

  it("points a look requirement with no page check at measure checks only when the planner was asked for them", () => {
    const plan = invoicePlan();
    const line = (needs: object) => findings(plan, needs).find((finding) => finding.code === "page-check-missing")?.plannerLine ?? "";
    expect(line({ appStarts: true })).toContain('give it `noCheck` with kind "appearance" instead.');
    expect(line({ appStarts: true, pageMeasures: true })).toContain("add a `pageMeasures` entry instead");
  });
});

describe("the role-check rule (BV6 review finding 3)", () => {
  const admin = (route: string) => ({ id: "sc1", proves: ["1"], role: "admin" as const, route, expect: [{ kind: "visible" as const, by: { role: "button" as const, name: "Void invoice" } }, { kind: "hidden" as const, by: { text: "Access denied" } }] });
  const member = (route: string) => ({ id: "sc2", proves: ["1"], role: "member" as const, route, expect: [{ kind: "visible" as const, by: { role: "heading" as const, name: "Invoices" } }, { kind: "hidden" as const, by: { role: "button" as const, name: "Void invoice" } }] });
  const plan = (memberRoute: string) => invoicePlan({ claims: [{ id: "1", text: "Only an admin sees the Void invoice button on the invoices page" }], signedInChecks: [admin("/invoices"), member(memberRoute)] });
  const flagged = (memberRoute: string) => planQualityFindings(plan(memberRoute), { kind: "plan" }).find((finding) => finding.code === "role-contrast-mismatch");

  it("the whole rule names the same route, the same steps, and the member's own positive apart with no steps (for the signed-in measure checks, BVW2)", () => {
    expect(ROLE_CONTRAST_RULE).toContain("same `route`");
    expect(ROLE_CONTRAST_RULE).toContain("the admin's steps");
    expect(ROLE_CONTRAST_RULE).toContain("separate check with no steps");
  });

  it("BV3-2: today's step-less signed-in guidance carries only the route half, so a planner never splits the unit of exactly two checks", () => {
    expect(SIGNED_IN_CHECKS_GUIDANCE).toContain(ROLE_CONTRAST_ROUTE_RULE);
    expect(SIGNED_IN_CHECKS_GUIDANCE).not.toContain("separate check with no steps");
    expect(ROLE_CONTRAST_ROUTE_RULE).toContain("same `route`");
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, signedInChecks: true })).toContain(ROLE_CONTRAST_ROUTE_RULE);
    expect(planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, signedInChecks: true })).not.toContain(ROLE_CONTRAST_RULE);
  });

  it("flags a member's hidden on a page the admin's positive is not on, and only then", () => {
    expect(flagged("/invoices/archive")).toMatchObject({ claimIds: ["1"], revisable: true });
    expect(flagged("/invoices/archive")!.plannerLine).toContain("same route as the admin's positive");
    expect(flagged("/invoices")).toBeUndefined();
  });
});

describe("the plan card", () => {
  it("says it is a browser check, on which page, at which screen size, what it measures, and that it fails today", () => {
    const card = planOneScreen(invoicePlan({ pageMeasures: [measure()] }), { kind: "plan", risk: "Low" });
    const row = card.requirements.find((entry) => entry.id === "1")!;
    expect(row.proof).toBe("browser");
    expect(row.how).toBe('Browser check on /invoices, phone screen, 375 px wide: measures the background color of status "Paid": #16a34a.');
    expect(row.baseExpectation).toBe("fails_today");
  });

  it("names the default screen size when the check names none, and keeps the planner's own sentence", () => {
    const card = planOneScreen(invoicePlan({ pageMeasures: [measure({ viewport: undefined })], proofInWords: { "1": "measures the Paid badge colour" } }), { kind: "plan", risk: "Low" });
    expect(card.requirements[0]!.how).toBe("Browser check on /invoices, desktop screen, 1280 px wide: measures the Paid badge colour.");
  });
});

describe("no false Proven from the plan's measure checks", () => {
  it("with no run, or no review, a requirement never reads Proven", () => {
    const parsed = read(invoicePlan({ pageMeasures: [measure()] }));
    if (!parsed.ok) throw new Error("plan did not read");
    const claims = [{ claimId: "1", text: parsed.plan.claims[0]!.text }];
    const checks = parsed.plan.pageMeasures!;
    expect(pageMeasureProofOf({ checks, claims, run: undefined, reviews: undefined, notReviewers: [], policy: DEFAULT_PAGE_MEASURE_POLICY })).toEqual([{ claimId: "1", result: "could_not_check", reason: "candidate_not_run", checkIds: ["pm1"] }]);
    const green = { type: "colour", colour: { r: 22, g: 163, b: 74, alpha: 1 } } as const;
    const grey = { type: "colour", colour: { r: 229, g: 231, b: 235, alpha: 1 } } as const;
    const run = { schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [{ id: "pm1.1", viewport: { width: 375, height: 812 }, before: { result: "fail", reads: [grey, grey] }, after: { result: "pass", reads: [green, green] }, canary: "caught" }] } as const;
    const verdicts = pageMeasureProofOf({ checks, claims, run: run as never, reviews: undefined, notReviewers: [], policy: DEFAULT_PAGE_MEASURE_POLICY });
    expect(verdicts[0]!.result).not.toBe("proven");
    expect(verdicts[0]!.reason).toBe("review_not_asked");
  });
});

// FX3 item 5 (BV-06, beta 12-22): the planner named `region` locators that only the change made exist (it added the names), so the old layout was never measured and the independent review (rule 4) rightly disagreed on every row.
describe("FX3: the measure guidance asks for locators that exist on the code as it is today", () => {
  // Kills: the sentence missing, or turned into a rule about a role or a word (no matrix shape: it says only that an existing thing is named as it is today, and what to do when the change adds the name).
  it("says an existing thing is named as it is today, and that with no locator today there is no measure", () => {
    expect(PAGE_MEASURES_GUIDANCE).toContain("ALREADY EXISTS");
    expect(PAGE_MEASURES_GUIDANCE).toContain("as it is on the code today");
    expect(PAGE_MEASURES_GUIDANCE).toContain("a role or name that your change adds is a locator only for a requirement that asks to add it");
    // LOC: no longer "say in proofInWords how the old layout is measured" (no schema could carry it): with no locator today, no measure, and the requirement reads Not proven.
    expect(PAGE_MEASURES_GUIDANCE).toContain("write no measure check for that requirement: leave it to the pictures (it reads Not proven) and say so in its `proofInWords`");
  });
});
