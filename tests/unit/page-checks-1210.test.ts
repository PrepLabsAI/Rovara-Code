// Rung 2 of the zero-setup browser proof (G4, G5, G8, G9): the plan's page checks are data, linked to requirement ids, frozen with the plan's digest, and the proof rule reads the executor's verdicts.
// Proved here: the schema (role and text locators only, no test id or selector, signed-out pages, caps); the plan member (claim ids checked, canonical bytes move with it, a design may not carry one); the executor's wire (plan,
// line and the run's rows); the rule (fails before and passes now names the requirement: proven; negative alone, passes on both, wrong element, base not run: not proven or could not check).
import { BROWSER_EVIDENCE_ASSERTIONS_FEATURE, BrowserEvidenceExecutorLineSchema, BrowserEvidenceExecutorPlanSchema, BrowserEvidencePageChecksPayloadSchema, PageChecksSchema, WORKER_INVOCATION_FEATURES, pageAssertionsNameTheClaim, canonicalPlanJson, PAGE_CHECK_PROOF_WORDS,
  checkedBrowserEvidenceCaptured, decodeBrowserEvidenceExecutorPlan, encodeBrowserEvidenceExecutorPlan, pageAssertionsOf, pageCheckLines, pageCheckProofOf, pageChecksNotNamingTheirClaims, parsePlanDocument, planDocumentMarkdown, readCanonicalPlan,
  type PageCheck, type PageAssertionOutcome } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const exportButton = { kind: "visible", by: { role: "button", name: "Export CSV" } } as const;
const check = (over: Partial<PageCheck> = {}): PageCheck => ({ id: "pc1", proves: ["1"], route: "/orders", expect: [exportButton], ...over });
const CLAIM = { claimId: "1", text: 'The orders page has an "Export CSV" button' };

describe("the schema", () => {
  it("takes a role and a name, or a text, and the three kinds", () => {
    const ok = PageChecksSchema.safeParse([check({ expect: [exportButton, { kind: "hidden", by: { text: "Archive" } }, { kind: "text", by: { role: "heading", name: "Orders" }, equals: "Orders" }] })]);
    expect(ok.success).toBe(true);
  });

  it("refuses a test id, a selector, a script and a role that is not one", () => {
    for (const by of [{ testId: "export-csv" }, { selector: "#export" }, { role: "button", name: "Export CSV", testId: "x" }, { role: "button" }, { role: "not-a-role", name: "Export" }, { text: "Export", exact: false }, { text: "Export", caseSensitive: "yes" }, { name: "Export" }]) {
      expect(PageChecksSchema.safeParse([check({ expect: [{ kind: "visible", by } as never] })]).success, JSON.stringify(by)).toBe(false);
    }
    // W6 (BV2): the letter-case rule is typed, `true` or absent, never another value.
    for (const by of [{ text: "Export", exact: true }, { text: "Export", caseSensitive: true }, { role: "button", name: "Export CSV", exact: true }]) {
      expect(PageChecksSchema.safeParse([check({ expect: [{ kind: "visible", by } as never] })]).success, JSON.stringify(by)).toBe(true);
    }
    expect(PageChecksSchema.safeParse([{ ...check(), run: "document.title" }]).success).toBe(false);
    expect(PageChecksSchema.safeParse([check({ expect: [{ ...exportButton, evaluate: "1" } as never] })]).success).toBe(false);
  });

  it("holds equals to the text kind, and to nothing else", () => {
    expect(PageChecksSchema.safeParse([check({ expect: [{ kind: "text", by: { text: "Orders" } } as never] })]).success).toBe(false);
    expect(PageChecksSchema.safeParse([check({ expect: [{ ...exportButton, equals: "Export CSV" }] })]).success).toBe(false);
  });

  it("refuses a page that is not on the app's own origin, a blank or padded text, and a hidden character", () => {
    for (const route of ["https://evil.example/", "//evil.example", "/a?b=1", "/../etc", "orders"]) expect(PageChecksSchema.safeParse([check({ route })]).success, route).toBe(false);
    for (const name of [" Export", "Export ", "", "Exp\u0000ort", "Exp​ort"]) expect(PageChecksSchema.safeParse([check({ expect: [{ kind: "visible", by: { role: "button", name } }] })]).success, JSON.stringify(name)).toBe(false);
  });

  it("holds the caps: ten checks, five pages, twenty expectations, five an check, each id once", () => {
    const many = (count: number, over: (index: number) => Partial<PageCheck>) => Array.from({ length: count }, (_, index) => check({ id: `pc${String(index + 1)}`, ...over(index) }));
    expect(PageChecksSchema.safeParse(many(10, () => ({}))).success).toBe(true);
    expect(PageChecksSchema.safeParse(many(11, () => ({}))).success).toBe(false);
    expect(PageChecksSchema.safeParse(many(6, (index) => ({ route: `/p${String(index)}` }))).success).toBe(false);
    expect(PageChecksSchema.safeParse(many(5, (index) => ({ route: `/p${String(index)}` }))).success).toBe(true);
    expect(PageChecksSchema.safeParse([check({ expect: Array.from({ length: 6 }, () => exportButton) })]).success).toBe(false);
    expect(PageChecksSchema.safeParse(many(5, () => ({ expect: Array.from({ length: 5 }, () => exportButton) }))).success).toBe(false);
    expect(PageChecksSchema.safeParse([check(), check()]).success).toBe(false);
    expect(PageChecksSchema.safeParse([]).success).toBe(false);
    expect(PageChecksSchema.safeParse([check({ id: "check one" })]).success).toBe(false);
  });

  it("gives each expectation its own id and its page", () => {
    expect(pageAssertionsOf([check({ expect: [exportButton, { kind: "hidden", by: { text: "Archive" } }] }), check({ id: "pc2", route: "/reports" })])).toEqual([
      { id: "pc1.1", route: "/orders", kind: "visible", by: { role: "button", name: "Export CSV" } },
      { id: "pc1.2", route: "/orders", kind: "hidden", by: { text: "Archive" } },
      { id: "pc2.1", route: "/reports", kind: "visible", by: { role: "button", name: "Export CSV" } },
    ]);
  });
});

const markdownInput = { kind: "plan", version: 1, sha256: "a".repeat(64) } as const;

describe("the plan's member", () => {
  const read = (plan = planDocument({ pageChecks: [check()] }), kind: "plan" | "design" | "requirements" = "plan") => parsePlanDocument(planAnswer(plan), { kind });

  it("is read in a coding plan, with the requirement it proves", () => {
    const parsed = read();
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.plan.pageChecks).toEqual([check()]);
  });

  it("is refused for a requirement the plan does not have, and outside a coding plan", () => {
    const stray = read(planDocument({ pageChecks: [check({ proves: ["9"] })] }));
    expect(stray.ok).toBe(false);
    if (!stray.ok) expect(stray.errors.join(" ")).toMatch(/pc1 proves claim 9, which the plan does not have/u);
    for (const kind of ["design", "requirements"] as const) expect(read(undefined, kind).ok, kind).toBe(false);
  });

  it("an empty list is left out, as the other list members are", () => {
    const parsed = parsePlanDocument(planAnswer({ ...planDocument(), pageChecks: [] }), { kind: "plan" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.plan.pageChecks).toBeUndefined();
  });

  it("is frozen with the plan: the canonical bytes move when a check does, and read back whole", () => {
    const plan = planDocument({ pageChecks: [check()] });
    const edited = planDocument({ pageChecks: [check({ expect: [{ kind: "visible", by: { role: "button", name: "Download" } }] })] });
    expect(canonicalPlanJson(plan)).not.toBe(canonicalPlanJson(edited));
    expect(canonicalPlanJson(plan)).not.toBe(canonicalPlanJson(planDocument()));
    expect(readCanonicalPlan(canonicalPlanJson(plan))?.pageChecks).toEqual([check()]);
    // A stored plan whose check proves a claim it does not have, or whose check carries a key it should not, is not a plan.
    expect(readCanonicalPlan(canonicalPlanJson(planDocument({ pageChecks: [check({ proves: ["9"] })] })))).toBeUndefined();
    expect(readCanonicalPlan(JSON.stringify({ ...planDocument(), pageChecks: [{ ...check(), testId: "x" }] }))).toBeUndefined();
  });

  it("is listed in the plan's text, so the approver and the coder read it, and a plan with none has no such section", () => {
    const text = planDocumentMarkdown(planDocument({ pageChecks: [check({ expect: [exportButton, { kind: "hidden", by: { text: "Archive" } }] })] }), markdownInput);
    expect(text).toContain("## Browser checks");
    expect(text).toContain('- pc1 on /orders (proves 1): visible button named "Export CSV"; hidden text "Archive"');
    expect(planDocumentMarkdown(planDocument(), markdownInput)).not.toContain("Browser checks");
    expect(pageCheckLines(planDocument())).toEqual([]);
  });
});

describe("the wire", () => {
  const plan = { port: 3000, routes: ["/orders"], maskSelectors: [], runMs: 60_000, pageMs: 10_000, assertions: pageAssertionsOf([check()]) };

  it("an executor plan carries assertions, and an older plan without them is still one", () => {
    expect(BrowserEvidenceExecutorPlanSchema.safeParse(plan).success).toBe(true);
    const without = { port: plan.port, routes: plan.routes, maskSelectors: plan.maskSelectors, runMs: plan.runMs, pageMs: plan.pageMs };
    expect(BrowserEvidenceExecutorPlanSchema.safeParse(without).success).toBe(true);
    expect(decodeBrowserEvidenceExecutorPlan(encodeBrowserEvidenceExecutorPlan(plan))).toEqual(plan);
  });

  it("refuses assertions with a sign-in (signed-out pages only), on a page that is not in the run, or twice", () => {
    const signIn = { path: "/login", usernameSelector: "#u", passwordSelector: "#p", submitSelector: "#s", successPath: "/home" };
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...plan, signIn }).success).toBe(false);
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...plan, routes: ["/other"] }).success).toBe(false);
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...plan, assertions: [...plan.assertions, ...plan.assertions] }).success).toBe(false);
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...plan, assertions: [] }).success).toBe(false);
    expect(BrowserEvidenceExecutorPlanSchema.safeParse({ ...plan, assertions: [{ ...plan.assertions[0], selector: "#x" }] }).success).toBe(false);
  });

  it("a plan with the most assertions still fits the one argument the program is started with", () => {
    const checks = Array.from({ length: 4 }, (_, index): PageCheck => ({ id: `pc${String(index + 1)}`, proves: ["1"], route: `/${"p".repeat(78)}${String(index)}`, expect: Array.from({ length: 5 }, (): PageCheck["expect"][number] => ({ kind: "text", by: { role: "button", name: "n".repeat(120) }, equals: "e".repeat(120) })) }));
    const assertions = pageAssertionsOf(checks);
    expect(assertions).toHaveLength(20);
    const encoded = encodeBrowserEvidenceExecutorPlan({ port: 3000, routes: [...new Set(assertions.map((assertion) => assertion.route))], maskSelectors: Array.from({ length: 20 }, () => "m".repeat(200)), runMs: 60_000, pageMs: 10_000, assertions });
    expect(decodeBrowserEvidenceExecutorPlan(encoded)).toBeDefined();
  });

  it("a line holds an id and a verdict, nothing else", () => {
    expect(BrowserEvidenceExecutorLineSchema.safeParse({ t: "assertion", id: "pc1.1", result: "fail" }).success).toBe(true);
    for (const line of [{ t: "assertion", id: "pc1.1", result: "maybe" }, { t: "assertion", id: "x", result: "pass" }, { t: "assertion", id: "pc1.1", result: "pass", text: "Export CSV" }]) expect(BrowserEvidenceExecutorLineSchema.safeParse(line).success).toBe(false);
  });

  it("the run's rows are held to the same ids and verdicts, once each", () => {
    const base = { isolation: "sandbox" as const, durationMs: 1, routes: [], notShown: [], moreNotShown: 0 };
    expect(checkedBrowserEvidenceCaptured({ ...base, assertions: [{ id: "pc1.1", before: "fail", after: "pass" }] }).assertions).toEqual([{ id: "pc1.1", before: "fail", after: "pass" }]);
    expect(() => checkedBrowserEvidenceCaptured({ ...base, assertions: [{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.1", before: "pass", after: "pass" }] })).toThrow();
    expect(() => checkedBrowserEvidenceCaptured({ ...base, assertions: [{ id: "pc1.1", before: "fail", after: "pass", text: "x" }] })).toThrow();
    expect(() => checkedBrowserEvidenceCaptured({ ...base, assertions: [{ id: "pc1.1", before: "failed", after: "pass" }] })).toThrow();
  });

  it("the worker feature and the payload field exist, and the payload takes the plan's checks", () => {
    expect(WORKER_INVOCATION_FEATURES).toContain(BROWSER_EVIDENCE_ASSERTIONS_FEATURE);
    expect(BrowserEvidencePageChecksPayloadSchema.safeParse([check()]).success).toBe(true);
  });
});

describe("the proof rule", () => {
  const run = (results: PageAssertionOutcome[], checks: PageCheck[] = [check()], claim = CLAIM) => pageCheckProofOf({ checks, claims: [claim], results })[0];

  it("fails on the base code, passes on the candidate and names the requirement: proven", () => {
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }])).toEqual({ claimId: "1", result: "proven", reason: "failed_before_passes_now", checkIds: ["pc1"] });
  });

  it("a negative alone never proves, whatever the base code says (G9)", () => {
    const negative = check({ expect: [{ kind: "hidden", by: { role: "button", name: "Export CSV" } }] });
    for (const before of ["pass", "fail", "not_run"] as const) expect(run([{ id: "pc1.1", before, after: "pass" }], [negative])).toMatchObject({ result: "checked_not_proven", reason: "negative_only" });
  });

  it("a negative beside a positive that fails before and passes now does not weaken it, and the negative must hold too", () => {
    const both = check({ expect: [exportButton, { kind: "hidden", by: { text: "Archive" } }] });
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.2", before: "pass", after: "pass" }], [both])).toMatchObject({ result: "proven" });
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc1.2", before: "pass", after: "fail" }], [both])).toMatchObject({ result: "failed", reason: "candidate_failed" });
  });

  // Kills (12-11, 3.7): a page that showed the login page on both sides reading "it fails on the change"; a base wall with a candidate that shows the page proving; a "needs sign-in" read as a pass.
  it("a signed-out visit that met a login page is 'could not check: the page needs sign-in', never a failure of the change", () => {
    expect(run([{ id: "pc1.1", before: "needs_sign_in", after: "needs_sign_in" }])).toEqual({ claimId: "1", result: "could_not_check", reason: "needs_sign_in", checkIds: ["pc1"] });
    expect(run([{ id: "pc1.1", before: "fail", after: "needs_sign_in" }])).toMatchObject({ result: "could_not_check", reason: "needs_sign_in" });
    expect(PAGE_CHECK_PROOF_WORDS.needs_sign_in).toBe("Couldn't check: the page needs sign-in");
    // A wall only on the base code is a base that did not answer: nothing is proven, and it is not the change's failure either.
    expect(run([{ id: "pc1.1", before: "needs_sign_in", after: "pass" }])).toMatchObject({ result: "could_not_check", reason: "base_not_run" });
    // A page that really shows content and lacks the element still fails the change.
    expect(run([{ id: "pc1.1", before: "needs_sign_in", after: "fail" }])).toMatchObject({ result: "failed", reason: "candidate_failed" });
  });

  it("a positive that passes on both sides is not proof (it passes without the change)", () => {
    expect(run([{ id: "pc1.1", before: "pass", after: "pass" }])).toMatchObject({ result: "checked_not_proven", reason: "passes_without_change" });
  });

  it("a wrong element does not prove: it fails before and passes now, but the requirement names another (G8)", () => {
    const wrong = check({ expect: [{ kind: "visible", by: { role: "link", name: "Settings" } }] });
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }], [wrong])).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
  });

  it("a sibling that passes on the base code cannot lend its name to a witness that names nothing", () => {
    const lent = check({ expect: [{ kind: "visible", by: { role: "button", name: "Export CSV" } }, { kind: "visible", by: { role: "link", name: "Footer legal" } }] });
    expect(run([{ id: "pc1.1", before: "pass", after: "pass" }, { id: "pc1.2", before: "fail", after: "pass" }], [lent])).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
  });

  it("a requirement that quotes a text needs that exact text named", () => {
    const download = check({ expect: [{ kind: "visible", by: { role: "button", name: "Download" } }] });
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }], [download], { claimId: "1", text: 'Add a "Download CSV" button to the orders page' })).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }], [download], { claimId: "1", text: "Add a Download button to the orders page" })).toMatchObject({ result: "proven" });
  });

  it("a name shorter than three characters names nothing", () => {
    const short = check({ expect: [{ kind: "visible", by: { text: "Go" } }] });
    expect(run([{ id: "pc1.1", before: "fail", after: "pass" }], [short], { claimId: "1", text: "Add a Go button" })).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
  });

  it("a failure on the candidate is the requirement's failure, and no verdict is never read as a pass", () => {
    expect(run([{ id: "pc1.1", before: "fail", after: "fail" }])).toMatchObject({ result: "failed", reason: "candidate_failed" });
    expect(run([{ id: "pc1.1", before: "fail", after: "not_run" }])).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(run([])).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(pageCheckProofOf({ checks: [check()], claims: [CLAIM], results: undefined })[0]).toMatchObject({ result: "could_not_check" });
  });

  it("a base that did not run is 'could not check', never proven", () => {
    expect(run([{ id: "pc1.1", before: "not_run", after: "pass" }])).toMatchObject({ result: "could_not_check", reason: "base_not_run" });
  });

  it("a requirement with no check linked has no verdict here, and a check proves only the requirements it names", () => {
    expect(pageCheckProofOf({ checks: [check({ proves: ["2"] })], claims: [CLAIM, { claimId: "2", text: "Export CSV exists" }], results: [{ id: "pc1.1", before: "fail", after: "pass" }] }).map((verdict) => verdict.claimId)).toEqual(["2"]);
  });

  it("proves the requirement from the check that carries the proof when two are linked", () => {
    const two = [check(), check({ id: "pc2", route: "/reports", expect: [{ kind: "visible", by: { text: "Export CSV report" } }] })];
    const verdict = run([{ id: "pc1.1", before: "fail", after: "pass" }, { id: "pc2.1", before: "pass", after: "pass" }], two, { claimId: "1", text: 'The orders page has an "Export CSV" button' });
    expect(verdict).toMatchObject({ result: "proven", checkIds: ["pc1"] });
  });

  it("the words say nothing of a page, a check or a requirement", () => {
    expect(pageAssertionsNameTheClaim(check().expect, CLAIM.text)).toBe(true);
    expect(pageAssertionsNameTheClaim(check().expect, "Show the totals")).toBe(false);
    expect(pageChecksNotNamingTheirClaims([check(), check({ id: "pc2", expect: [{ kind: "visible", by: { text: "Totals" } }] })], [CLAIM])).toEqual(["pc2"]);
  });
});
