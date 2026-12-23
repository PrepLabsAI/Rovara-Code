// Lane BVW: the wiring pieces around the end-to-end path (`bvw-browser-verification-wiring-1219.test.ts`), each on its own:
//   - the planner is asked for measure checks only where the host runs them, and the delivery takes the guidance out for a worker that cannot (`withoutPageMeasuresText`);
//   - BV3-1: a measure check a planner that was NOT asked wrote anyway covers nothing (it must not quiet `page-check-missing` or `claim-not-covered`); outside the plan check it still counts;
//   - the worker lists the feature only while its executor image carries the measure label, and its stage judges measure checks only where page checks are judged (never in the agent's sandbox);
//   - the ledger says a measure check that was not sent, as it says a page check;
//   - BV4-N2: the plan words of a check (locator names, texts, typed values) are redacted and bounded before they reach the reviewer;
//   - the executor image's smoke check holds axe-core to the version the verifier pins.
import { describe, expect, it, vi } from "vitest";
import { BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL, DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURES_FEATURE, type PageMeasureCheck, type PageMeasureReviewInput, type PlanDocument } from "@agentx/contracts";
import { PAGE_CHECKS_GUIDANCE, PAGE_CHECKS_WITH_MEASURES, PAGE_MEASURES_GUIDANCE, asksForPageMeasures, planDocumentInstructions, withoutPageMeasuresText } from "../../packages/broker/src/developer/plan-instructions.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { PAGE_REVIEW_WORD_MAX_CHARS, pageCheckReviewPrompt } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { pageMeasuresMember } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { plannedChecksOf } from "../../packages/broker/src/core/proof/proof-ledger.js";
import { pageMeasureReviewsSettled } from "../../packages/broker/src/core/build-step/page-check-review-run.js";
import { pageReviewerIdOfModel } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { pageReviewerIdOf } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { executorImageRunsPageMeasures } from "../../packages/worker/src/browser-evidence-assertions-feature.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { saveCodingRunBrowserEvidence } from "../../packages/worker/src/browser-evidence-stage.js";
import { axeCorePinProblem } from "../../packages/verifier/src/executor/axe-pin.js";
import { planDocument } from "../support/plan-documents.js";

const paidBadge = { role: "status", name: "Paid" } as const;
const measure = (over: Partial<PageMeasureCheck> = {}): PageMeasureCheck => ({
  id: "pm1", proves: ["1"], route: "/invoices", viewport: { preset: "phone" },
  expect: [{ kind: "style", by: paidBadge, property: "background-color", test: { op: "colourIs", colour: { hex: "#16a34a" } } }], ...over,
});
const invoicePlan = (over: Partial<PlanDocument> = {}): PlanDocument => planDocument({
  claims: [{ id: "1", text: "On the /invoices page the Paid badge has a green background on a phone", evidence: [{ kind: "code", path: "repo/web/src/Invoices.tsx", startLine: 1, endLine: 9, note: "the page" }] }],
  notChanging: ["None"], decisions: [], noCheck: undefined, ...over,
});

describe("the planner prompt for a worker that cannot read measure checks", () => {
  const asked = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, pageMeasures: true, appPages: ["/invoices"] });
  const plain = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, appPages: ["/invoices"] });

  it("takes the measure guidance out and puts the page-check line's styling sentences back: exactly the prompt of a planner never asked", () => {
    expect(asksForPageMeasures(asked)).toBe(true);
    expect(asked).toContain(PAGE_MEASURES_GUIDANCE);
    const stripped = withoutPageMeasuresText(asked);
    expect(stripped).toBe(plain);
    expect(asksForPageMeasures(stripped)).toBe(false);
    expect(stripped).toContain(PAGE_CHECKS_GUIDANCE);
    expect(stripped).not.toContain(PAGE_CHECKS_WITH_MEASURES);
  });

  it("leaves a prompt that never asked for them as it was", () => {
    expect(asksForPageMeasures(plain)).toBe(false);
    expect(withoutPageMeasuresText(plain)).toBe(plain);
  });
});

describe("BV3-1: a measure check counts as coverage only where the planner was asked for it", () => {
  const plan = invoicePlan({ pageMeasures: [measure()] });
  const codes = (needs: object) => planQualityFindings(plan, { kind: "plan", needs }).map((finding) => finding.code);
  const uncovered = (needs: object) => planQualityFindings(plan, { kind: "plan", needs }).find((finding) => finding.code === "claim-not-covered")?.claimIds ?? [];

  it("asked: the check covers its claim and quiets the page-check line", () => {
    expect(codes({ appStarts: true, pageMeasures: true })).not.toContain("page-check-missing");
    expect(uncovered({ appStarts: true, pageMeasures: true })).not.toContain("1");
  });

  it("not asked (`false`): the check covers nothing, so the plan is sent back for a page check or `noCheck` \"appearance\"", () => {
    expect(codes({ appStarts: true, pageMeasures: false })).toContain("page-check-missing");
    expect(uncovered({ appStarts: true, pageMeasures: false })).toContain("1");
  });

  it("a reading outside the plan check (no `pageMeasures` in its needs, such as the proof table's) still counts it", () => {
    expect(uncovered({})).not.toContain("1");
  });
});

describe("the dispatch member and the ledger", () => {
  const recipe = { startCommand: "npm run start", port: 4321, routes: [], mask: [] } as never;
  it("sends the plan's measure checks only beside a recipe with no sign-in, and only checks that read", () => {
    expect(pageMeasuresMember(recipe, invoicePlan({ pageMeasures: [measure()] }))).toEqual({ browserEvidencePageMeasures: [measure()], browserEvidenceStatePictures: true, browserEvidenceNewOnlyStates: true });
    expect(pageMeasuresMember(undefined, invoicePlan({ pageMeasures: [measure()] }))).toEqual({});
    expect(pageMeasuresMember({ ...(recipe as object), signIn: {} } as never, invoicePlan({ pageMeasures: [measure()] }))).toEqual({});
    expect(pageMeasuresMember(recipe, invoicePlan())).toEqual({});
    expect(pageMeasuresMember(recipe, invoicePlan({ pageMeasures: [measure({ id: "bad" })] }))).toEqual({});
  });

  it("plans a ledger row for each measure check, as a signed-out browser check, so one that did not run is said", () => {
    expect(plannedChecksOf(invoicePlan({ pageChecks: [{ id: "pc1", proves: ["1"], route: "/invoices", expect: [{ kind: "visible", by: paidBadge }] }], pageMeasures: [measure()] }))).toEqual([
      { checkId: "pc1", kind: "page_check" }, { checkId: "pm1", kind: "page_check" },
    ]);
    expect(plannedChecksOf(invoicePlan())).toEqual([]);
  });
});

describe("the worker", () => {
  it("lists the feature, and only while its executor image carries the measure label", async () => {
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PAGE_MEASURES_FEATURE);
    const run = vi.fn(async () => ({ code: 0, stdout: "v1\n", stderr: "", timedOut: false }));
    expect(await executorImageRunsPageMeasures("rovara-e2e-executor:test", { run })).toBe(true);
    expect((run.mock.calls[0] as unknown[] | undefined)?.[0]).toEqual(["image", "inspect", "--format", `{{index .Config.Labels "${BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL}"}}`, "rovara-e2e-executor:test"]);
    for (const stdout of ["", "v2\n"]) expect(await executorImageRunsPageMeasures("i", { run: async () => ({ code: 0, stdout, stderr: "", timedOut: false }) })).toBe(false);
    expect(await executorImageRunsPageMeasures("i", { run: async () => { throw new Error("no docker"); } })).toBe(false);
  });

  it("a coding run with no clean round takes its pictures without the measure checks (never judged in the agent's sandbox); with one, they are read", async () => {
    const seen: Array<number | undefined> = [];
    const stage = (cleanRound: () => never) => saveCodingRunBrowserEvidence({
      cleanRound, recipe: { startCommand: "npm run start", port: 4321, routes: [], mask: [] }, pageMeasures: [measure()], repositories: [], candidate: [], rootPath: "/nowhere", runners: { kind: "local" } as never, sandboxName: undefined,
      dependencies: { browserEvidenceSink: async () => undefined, collectBrowserEvidence: async (input: { pageMeasures?: readonly unknown[] }) => { seen.push(input.pageMeasures?.length); return { isolation: "sandbox", durationMs: 0, routes: [], notShown: [], moreNotShown: 0 }; } } as never,
      discardReports: async () => undefined, docker: undefined, signal: new AbortController().signal, budgetMs: 1_000, progress: async () => undefined,
    });
    await stage((() => undefined) as never);
    await stage((() => ({ runners: { kind: "local" }, close: async () => undefined })) as never);
    expect(seen).toEqual([undefined, 1]);
  });
});

describe("BV4-N2: what the reviewer is shown of a check's plan words", () => {
  const secret = `ghp_${"a".repeat(36)}`;
  const input: PageMeasureReviewInput = {
    schemaVersion: "page-measure-review-input/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, claimId: "1", requirement: "The Paid badge is green",
    checks: [{ id: "pm1", route: "/invoices", viewport: { width: 1280, height: 720 }, steps: [{ do: "fill", by: { role: "textbox", name: "Search" }, value: `token ${secret}` }] as never,
      expect: [{ kind: "text", by: { text: `Paid ${secret}` }, equals: "x".repeat(5_000) }] as never }],
    measured: [],
  };
  it("redacts a secret typed into a step or written in a locator, and bounds every plan word", () => {
    const prompt = pageCheckReviewPrompt([input], "B");
    expect(prompt).not.toContain(secret);
    const data = JSON.parse(prompt.split("\n").at(-2)!) as { requirements: Array<{ checks: Array<{ expect: Array<{ equals: string }>; steps: Array<{ value: string }> }> }> };
    expect(data.requirements[0]!.checks[0]!.expect[0]!.equals).toHaveLength(PAGE_REVIEW_WORD_MAX_CHARS);
    expect(data.requirements[0]!.checks[0]!.steps[0]!.value.startsWith("token ")).toBe(true);
  });
});

describe("the reviewer id and the kept row", () => {
  it("names the model the same way in the reviewer's verdict and in the list of models that may not review", () => {
    expect(pageReviewerIdOf({ model: { provider: "p", modelId: "m" }, sameModelAsChecked: false })).toBe(pageReviewerIdOfModel({ provider: "p", modelId: "m" }));
    expect(pageReviewerIdOf({ model: undefined, sameModelAsChecked: true })).toBe("page-check-review:install");
  });

  // BV9W (review BVW F1): three attempts no longer settle a row by themselves: a row with "not asked" left is ended by the runner, which keeps those requirements as `gave_up` (final, no call), so the pending flag drops.
  it("a row is settled only when every requirement awaiting review has a final verdict (reviewed, not set up, or given up)", () => {
    const reviewed = { status: "reviewed" as const, claimId: "1", reviewerId: "r", policyId: "p", verdict: "agrees" as const, checkIds: ["pm1"] };
    expect(pageMeasureReviewsSettled(undefined, ["1"])).toBe(false);
    expect(pageMeasureReviewsSettled({ verdicts: [reviewed], attempts: 1 }, ["1"])).toBe(true);
    expect(pageMeasureReviewsSettled({ verdicts: [{ status: "not_set_up", claimId: "1" }], attempts: 1 }, ["1"])).toBe(true);
    expect(pageMeasureReviewsSettled({ verdicts: [{ status: "not_asked", claimId: "1" }], attempts: 1 }, ["1"])).toBe(false);
    expect(pageMeasureReviewsSettled({ verdicts: [{ status: "not_asked", claimId: "1" }], attempts: 3 }, ["1"]), "attempts alone settle nothing: the row still reads 'being reviewed'").toBe(false);
    expect(pageMeasureReviewsSettled({ verdicts: [{ status: "gave_up", claimId: "1" }], attempts: 3 }, ["1"])).toBe(true);
    expect(pageMeasureReviewsSettled({ verdicts: [reviewed], attempts: 1 }, ["1", "2"])).toBe(false);
  });
});

describe("the executor image", () => {
  it("its smoke check finds axe-core installed at exactly the version the verifier pins", async () => {
    expect(await axeCorePinProblem()).toBeUndefined();
  });

  it("refuses another axe-core version, a missing one, an empty source, and a verifier that pins none exactly", async () => {
    const files = (over: Partial<Record<"verifierPackage" | "axePackage" | "axeSource", () => Promise<string>>> = {}) => ({
      verifierPackage: async () => JSON.stringify({ name: "@agentx/verifier", dependencies: { "axe-core": "4.14.1" } }), axePackage: async () => JSON.stringify({ version: "4.14.1" }), axeSource: async () => "axe", ...over,
    });
    expect(await axeCorePinProblem(files())).toBeUndefined();
    expect(await axeCorePinProblem(files({ axePackage: async () => JSON.stringify({ version: "4.10.0" }) }))).toBe("axe-core 4.10.0 is installed, the verifier pins 4.14.1");
    expect(await axeCorePinProblem(files({ axePackage: async () => { throw new Error("Cannot find module 'axe-core/package.json'"); } }))).toMatch(/^axe-core could not be read/u);
    expect(await axeCorePinProblem(files({ axeSource: async () => "" }))).toBe("axe-core's source file is empty");
    expect(await axeCorePinProblem(files({ verifierPackage: async () => JSON.stringify({ name: "@agentx/verifier", dependencies: { "axe-core": "^4.14.1" } }) }))).toBe("the verifier package pins no exact axe-core version");
  });
});
