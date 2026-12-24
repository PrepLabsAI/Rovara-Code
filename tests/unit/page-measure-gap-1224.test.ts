// GAP (BETA-FX5-CHECK-1224 finding 2, BV-06): "at least 16 px between the Ingredients and Method panels" could not be measured, because no layout test took a distance, and the plan check kept asking for one. These tests cover:
//   1. the contract: `gapAtLeast` and `gapAtMost`, strict;
//   2. the judge: every case the contract's comment names, and a sweep that no distance short of the asked one ever passes;
//   3. the proof rule: Proven only on a measured failure before and a measured pass now;
//   4. the words: the plan card and the facts line name both elements, the needed distance and the measured one;
//   5. BV-06's sentence as a plan can write it, in the planner's flat form;
//   6. an older worker: the dispatch drops only the checks that state a distance, and both prompts lose the measure together; the worker lists the feature only while its executor image carries the label.
// The real browser is `page-measure-gap-chromium-1224.test.ts`.
import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_EVIDENCE_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, DEFAULT_PAGE_MEASURE_POLICY, PAGE_GAP_SIDES, PAGE_MEASURE_CONTAINERS_FEATURE, PAGE_MEASURE_GAPS_FEATURE, PAGE_MEASURES_FEATURE, PageMeasureChecksSchema,
  PageMeasureExpectationSchema, PageMeasurePolicySchema, WORKER_INVOCATION_FEATURES, WorkerInvocationSchema, judgePageMeasure, pageMeasureCheckLine, pageMeasureCheckUsesGap, pageMeasureExpectationWords, pageMeasureFactsLine,
  pageMeasureProofOf, planFromWire, type PageBox, type PageGapTest, type PageMeasureCheck, type PageMeasureExpectation, type PageMeasureOutcome, type PageMeasureSide, type PageMeasuredValue,
} from "@agentx/contracts";
import { pageMeasuresMember, withoutUnsupportedContainerLocators, withoutUnsupportedGapMeasures, withoutUnsupportedPageMeasures } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { PAGE_REVIEW_RULES } from "../../packages/broker/src/core/build-step/page-check-review.js";
import {
  MEASURE_CONTAINER_RULE, MEASURE_GAP_RULE, PAGE_MEASURE_CONTAINERS_GUIDANCE, PAGE_MEASURE_GAPS_GUIDANCE, asksForPageMeasureGaps, planDocumentInstructions, withoutPageMeasureGapsText, withoutPageMeasuresText,
} from "../../packages/broker/src/developer/plan-instructions.js";
import { planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { executorImageJudgesGaps } from "../../packages/worker/src/browser-evidence-assertions-feature.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { createApplicationChecksFeatureMonitor } from "../../packages/worker/src/workflow-e2e-application-runtime.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const method = { containerOf: { role: "heading", name: "Method", exact: true } } as const;
const ingredients = { containerOf: { role: "heading", name: "Ingredients", exact: true } } as const;
const gap = (test: Partial<PageGapTest> = {}): Extract<PageMeasureExpectation, { kind: "layout" }> => ({ kind: "layout", by: method, test: { op: "gapAtLeast", side: "rightOf", of: ingredients, px: 16, ...test } });
const box = (x: number, y: number, width: number, height: number): PageBox => ({ x, y, width, height });
const boxes = (subject: PageBox, other?: PageBox): PageMeasuredValue => ({ type: "boxes", subject, ...(other === undefined ? {} : { other }), viewport: { width: 1280, height: 720 } });
const LEFT = box(0, 0, 400, 300);
/** Method `space` px to the right of Ingredients, level with it. */
const apart = (space: number) => boxes(box(400 + space, 0, 500, 300), LEFT);
const verdict = (expectation: PageMeasureExpectation, measured: PageMeasuredValue, using = policy): string => {
  const judged = judgePageMeasure(expectation, measured, using);
  return judged.verdict === "could_not_check" ? `cnc:${judged.reason}` : judged.verdict;
};

describe("1. the distance in the contract", () => {
  const ok = (test: unknown) => PageMeasureExpectationSchema.safeParse({ kind: "layout", by: method, test }).success;
  it("takes both ops on every side", () => {
    for (const side of PAGE_GAP_SIDES) for (const op of ["gapAtLeast", "gapAtMost"]) expect(ok({ op, side, of: ingredients, px: 16 }), `${op} ${side}`).toBe(true);
    expect(ok({ op: "gapAtMost", side: "below", of: ingredients, px: 0 })).toBe(true);
  });

  // Kills: a distance with a missing or loose member (a plan that chooses its own tolerance, no side, a side that is no direction, "at least 0", which every touching pair meets).
  it("is strict", () => {
    for (const bad of [
      { op: "gapAtLeast", of: ingredients, px: 16 }, { op: "gapAtLeast", side: "rightOf", px: 16 }, { op: "gapAtLeast", side: "rightOf", of: ingredients }, { op: "gapAtLeast", side: "inside", of: ingredients, px: 16 },
      { op: "gapAtLeast", side: "rightOf", of: ingredients, px: 0 }, { op: "gapAtMost", side: "rightOf", of: ingredients, px: -1 }, { op: "gapAtLeast", side: "rightOf", of: ingredients, px: 10_001 },
      { op: "gapAtLeast", side: "rightOf", of: ingredients, px: 16, tolerance: 8 }, { op: "rightOf", of: ingredients, px: 16 }, { op: "gapIs", side: "rightOf", of: ingredients, px: 16 },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });

  it("pageMeasureCheckUsesGap finds one among other expectations, and none in a plain relation or size", () => {
    const relation: PageMeasureExpectation = { kind: "layout", by: method, test: { op: "rightOf", of: ingredients } };
    expect(pageMeasureCheckUsesGap({ expect: [relation, gap()] })).toBe(true);
    expect(pageMeasureCheckUsesGap({ expect: [relation, { kind: "layout", by: method, test: { op: "widthAtLeast", px: 16 } }, { kind: "fits" }] })).toBe(false);
  });
});

describe("2. the judge", () => {
  it("at least: met is a pass, a whole px short is a failure, less than that is couldn't check", () => {
    for (const [space, word] of [[16, "pass"], [40, "pass"], [15.99, "cnc:gap_near_edge"], [15.5, "cnc:gap_near_edge"], [15.01, "cnc:gap_near_edge"], [15, "fail"], [8, "fail"], [0, "fail"], [-0.5, "fail"], [-20, "fail"]] as const) expect(verdict(gap(), apart(space)), String(space)).toBe(word);
  });

  // Kills: "at most" met for free by an overlap or by an element on another side.
  it("at most: touching up to the distance passes, over it fails, and an overlap never passes", () => {
    const most = gap({ op: "gapAtMost" });
    for (const [space, word] of [[0, "pass"], [16, "pass"], [16.5, "cnc:gap_near_edge"], [17, "fail"], [-0.5, "cnc:gap_near_edge"], [-1, "fail"], [-20, "fail"]] as const) expect(verdict(most, apart(space)), String(space)).toBe(word);
  });

  it("reads each side from its own facing edges", () => {
    const middle = box(500, 500, 100, 100);
    const at = { rightOf: box(616, 500, 50, 100), leftOf: box(434, 500, 50, 100), above: box(500, 434, 100, 50), below: box(500, 616, 100, 50) };
    for (const side of PAGE_GAP_SIDES) for (const [place, subject] of Object.entries(at)) {
      expect(verdict(gap({ side }), boxes(subject, middle)), `${side} at ${place}`).toBe(side === place ? "pass" : "fail");
      expect(verdict(gap({ side, px: 17 }), boxes(subject, middle)), `${side} at ${place}, 17`).toBe("fail");
    }
  });

  // Kills: a diagonal neighbour read as "16 px to the right" (a wrapped row), or edges that face each other by less than the band.
  it("a diagonal is couldn't check; stacked panels asked for side by side are a failure", () => {
    expect(verdict(gap(), boxes(box(420, 400, 300, 300), LEFT))).toBe("cnc:gap_not_facing");
    expect(verdict(gap(), boxes(box(420, 299.5, 300, 300), LEFT))).toBe("cnc:gap_not_facing");
    expect(verdict(gap(), boxes(box(420, 290, 300, 300), LEFT))).toBe("pass");
    expect(verdict(gap({ op: "gapAtMost", px: 100 }), boxes(box(420, 400, 300, 300), LEFT))).toBe("cnc:gap_not_facing");
    const stacked = boxes(box(0, 316, 400, 300), LEFT);
    expect(verdict(gap(), stacked)).toBe("fail");
    expect(verdict(gap({ side: "below" }), stacked)).toBe("pass");
  });

  it("something missing, a box with no area or a read of another type is never a pass", () => {
    expect(verdict(gap(), { type: "absent", what: "element" })).toBe("fail");
    expect(verdict(gap(), boxes(box(416, 0, 0, 300), LEFT))).toBe("cnc:empty_box");
    expect(verdict(gap(), boxes(box(416, 0, 100, 300), box(0, 0, 400, 0)))).toBe("cnc:empty_box");
    expect(verdict(gap(), boxes(box(416, 0, 100, 300)))).toBe("cnc:wrong_measure_type");
    expect(verdict(gap(), { type: "flag", value: true })).toBe("cnc:wrong_measure_type");
  });

  // The rule itself, swept: whatever the band, a pass means the boxes really are that far apart, on that side, facing each other.
  it("never passes a distance that is not there, under any band", () => {
    for (const layoutBandPx of [0, 1, 4, 16]) {
      const using = PageMeasurePolicySchema.parse({ ...policy, id: "page-measure-policy/test", bands: { ...policy.bands, layoutBandPx } });
      for (let space = -40; space <= 60; space += 0.25) for (const down of [0, 150, 299, 300, 320]) for (const op of ["gapAtLeast", "gapAtMost"] as const) {
        const judged = verdict(gap({ op }), boxes(box(400 + space, down, 500, 300), LEFT), using);
        const holds = (op === "gapAtLeast" ? space >= 16 : space >= 0 && space <= 16) && down < 300;
        if (judged === "pass") expect(holds, `${op} ${String(space)} ${String(down)} band ${String(layoutBandPx)}`).toBe(true);
        if (judged === "fail") expect(holds, `${op} ${String(space)} ${String(down)} band ${String(layoutBandPx)}`).toBe(false);
      }
    }
  });
});

// ---- 3. the proof rule

const side = (result: "pass" | "fail", value: PageMeasuredValue): PageMeasureSide => ({ result, reads: [value, value] });
const outcome = (id: string, before: PageMeasureSide, after: PageMeasureSide): PageMeasureOutcome => ({ id, viewport: { width: 1280, height: 720 }, before, after });
const SPACE: PageMeasureCheck = { id: "pm1", proves: ["1"], route: "/recipes/7", expect: [gap()] };
const proofOf = (before: PageMeasureSide, after: PageMeasureSide) => pageMeasureProofOf({
  checks: [SPACE], claims: [{ claimId: "1", text: "At least 16 px between the panels" }], run: { schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes: [outcome("pm1.1", before, after)] },
  reviews: [{ status: "reviewed", claimId: "1", checkIds: ["pm1"], verdict: "agrees", reviewerId: "r1", policyId: policy.id }], notReviewers: [], policy,
})[0];

describe("3. the proof rule on a distance", () => {
  const stacked = side("fail", boxes(box(0, 300, 400, 300), LEFT));
  it("0 px before and 16 px now is Proven; short now is Failed; there already is not proven by the change", () => {
    expect(proofOf(stacked, side("pass", apart(16)))).toMatchObject({ result: "proven" });
    expect(proofOf(side("fail", apart(0)), side("pass", apart(16)))).toMatchObject({ result: "proven" });
    expect(proofOf(stacked, side("fail", apart(15)))).toMatchObject({ result: "failed", reason: "candidate_failed" });
    expect(proofOf(side("pass", apart(20)), side("pass", apart(16)))).toMatchObject({ result: "checked_not_proven", reason: "passes_without_change" });
  });

  // Kills: an executor's word taken for a distance its own boxes do not show, and a near-edge read on either side riding to Proven.
  it("near the edge, on either side, or a pass its boxes do not show, is couldn't check", () => {
    const near: PageMeasureSide = { result: "could_not_check", reason: "gap_near_edge" };
    expect(proofOf(stacked, near)).toMatchObject({ result: "could_not_check", reason: "candidate_unreadable", detail: "gap_near_edge" });
    expect(proofOf(near, side("pass", apart(16)))).toMatchObject({ result: "could_not_check", reason: "base_unreadable", detail: "gap_near_edge" });
    for (const space of [15.5, 15, 0, -10]) expect(proofOf(stacked, side("pass", apart(space))), String(space)).toMatchObject({ result: "could_not_check" });
  });
});

// ---- 4. the words

describe("4. the words of a distance", () => {
  it("the plan card and the coder's line say which space and how much", () => {
    expect(pageMeasureExpectationWords(gap())).toBe('measures the space between the section around heading "Ingredients" (exact text) and the section around heading "Method" (exact text) to its right: at least 16 px');
    expect(pageMeasureExpectationWords({ kind: "layout", by: { text: "Total" }, test: { op: "gapAtMost", side: "below", of: { text: "Tax" }, px: 8 } })).toBe('measures the space between "Tax" and "Total" below it: at most 8 px');
    expect(pageMeasureCheckLine(SPACE)).toContain("at least 16 px");
  });

  it("the facts line gives the needed and the measured distance on both sides", () => {
    const line = (before: PageMeasureSide, after: PageMeasureSide) => pageMeasureFactsLine(gap(), outcome("pm1.1", before, after), policy);
    expect(line(side("fail", boxes(box(0, 316, 400, 300), LEFT)), side("pass", apart(16)))).toBe('Space between the "Ingredients" section and the "Method" section to its right (needs at least 16 px): was none, it is not to its right, is now 16 px. Looked at on a 1280 px screen.');
    expect(line(side("fail", apart(0)), side("fail", apart(-20)))).toContain("was 0 px, is now none, they overlap by 20 px.");
    expect(line(side("fail", apart(12.25)), { result: "could_not_check", reason: "gap_near_edge" })).toContain("was 12.25 px, is now couldn't be read (too close to the needed space to call)");
    expect(line(side("fail", apart(0)), { result: "could_not_check", reason: "gap_content_spills" })).toContain("is now couldn't be read (content spills into the space)");
    expect(line(side("fail", apart(40)), { result: "could_not_check", reason: "gap_edge_not_shown" })).toContain("is now couldn't be read (the edge of one of them does not show)");
    expect(line({ result: "could_not_check", reason: "gap_not_facing" }, side("pass", apart(16)))).toContain("couldn't be read (not next to each other)");
    // A relation's line is unchanged.
    expect(pageMeasureFactsLine({ kind: "layout", by: method, test: { op: "rightOf", of: ingredients } }, outcome("pm1.1", side("fail", apart(-1)), side("pass", apart(16))), policy)).toContain("position: was at 399, 0, 500 x 300 px");
  });
});

// ---- 5. BV-06's sentence

const asked = planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true, pageChecks: true, pageMeasures: true, appPages: ["/recipes/7"] });
const critic = planCritiquePrompt({ plan: "Plan: put the panels side by side.", request: "Put Method to the right of Ingredients with at least 16 px between them" });

describe("5. BV-06's sentence is a plan that can be written", () => {
  const panel = (name: string) => ({ role: "heading", name, exact: true, container: true });
  const wire = (expect: Record<string, unknown>) => ({
    schemaVersion: 1, title: "Side by side", why: [{ text: "Asked.", author: "owner" }], claims: [{ id: "1", text: "Method sits to the right of Ingredients with at least 16 px of space between the two panels" }], notChanging: ["None"], risks: ["None"], decisions: [],
    pageMeasures: [{ id: "pm1", proves: ["1"], route: "/recipes/7", expect: [{ kind: "layout", by: panel("Method"), other: panel("Ingredients"), ...expect }] }],
  });
  const measuresOf = (value: unknown) => (planFromWire(value) as { pageMeasures?: PageMeasureCheck[] }).pageMeasures;

  it("the flat form the planner fills reads back as the distance the plan check asks for", () => {
    const measures = measuresOf(wire({ op: "gapAtLeast", side: "rightOf", px: 16 }));
    expect(PageMeasureChecksSchema.parse(measures)).toEqual([{ id: "pm1", proves: ["1"], route: "/recipes/7", expect: [gap()] }]);
  });

  // Kills: `side` or `px` dropped on the way (a distance silently read as something looser).
  it("a distance with no side or no px is refused by the reader, and a side on a relation is not carried", () => {
    expect(PageMeasureChecksSchema.safeParse(measuresOf(wire({ op: "gapAtLeast", px: 16 }))).success).toBe(false);
    expect(PageMeasureChecksSchema.safeParse(measuresOf(wire({ op: "gapAtLeast", side: "rightOf" }))).success).toBe(false);
    expect(measuresOf(wire({ op: "rightOf", side: "rightOf", px: 16 }))?.[0]?.expect[0]).toEqual({ kind: "layout", by: method, test: { op: "rightOf", of: ingredients } });
  });

  it("the planner and the plan check are told of the same measure", () => {
    expect(asked).toContain(PAGE_MEASURE_GAPS_GUIDANCE);
    expect(critic).toContain(`${MEASURE_CONTAINER_RULE}\n\n${MEASURE_GAP_RULE}`);
    expect(PAGE_MEASURE_GAPS_GUIDANCE).toContain('"test": { "op": "gapAtLeast", "side": "rightOf", "of": the Ingredients panel, "px": 16 }');
    for (const text of [PAGE_MEASURE_GAPS_GUIDANCE, MEASURE_GAP_RULE]) for (const word of ["gapAtLeast", "gapAtMost", ...PAGE_GAP_SIDES, "facing edges"]) expect(text).toContain(word);
    expect(MEASURE_GAP_RULE).toContain("CAN be measured: when the plan does not measure it, ask for this measure by its op, side and px");
    // BV-06's panels are stacked today and side by side after the change: the plan check must not call that the wrong side.
    expect(MEASURE_GAP_RULE).toContain("will not have at the check's screen size after the change (on today's code they may sit another way");
    expect(PAGE_REVIEW_RULES).toHaveLength(7);
    expect(PAGE_REVIEW_RULES[1]).toContain("an exact distance needs both");
  });
});

// ---- 6. an older worker

const RECIPE = { startCommand: "npm run start", port: 4321, routes: [{ path: "/recipes/7", files: ["src/**"] }], mask: [] } as never;
const OLDER = [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE, BROWSER_EVIDENCE_STATES_FEATURE, PAGE_MEASURE_CONTAINERS_FEATURE];
const ORDER: PageMeasureCheck = { id: "pm2", proves: ["2"], route: "/recipes/7", expect: [{ kind: "layout", by: method, test: { op: "rightOf", of: ingredients } }] };
const storedStep = (checks: PageMeasureCheck[]): Record<string, unknown> => ({ workflowMode: "CHECKS", evidenceCapture: true, browserEvidence: RECIPE, ...pageMeasuresMember(RECIPE, { pageMeasures: checks } as never) });
function sent(stored: Record<string, unknown>, features: readonly string[]): { payload: Record<string, unknown>; log: string[] } {
  const payload = { ...stored };
  const log: string[] = [];
  for (const strip of [withoutUnsupportedContainerLocators, withoutUnsupportedGapMeasures, withoutUnsupportedPageMeasures]) strip(payload, features, (entry) => log.push(entry.event));
  return { payload, log };
}
const taken = (payload: Record<string, unknown>) => WorkerInvocationSchema.safeParse({
  protocolVersion: 1, kind: "task", operationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(32),
  payload: { conversationId: "33333333-3333-4333-8333-333333333333", prompt: "Check it.", ...payload },
}).success;

describe("6. a worker without the feature", () => {
  const stored = storedStep([SPACE, ORDER]);

  it("is sent every check but the distance; the stored step is left whole; one with the feature is sent all", () => {
    const before = structuredClone(stored);
    const older = sent(stored, OLDER);
    expect((older.payload["browserEvidencePageMeasures"] as PageMeasureCheck[]).map((check) => check.id)).toEqual(["pm2"]);
    expect(JSON.stringify(older.payload)).not.toContain("gapAt");
    expect(older.log).toEqual(["browser_evidence_measure_gaps_dropped_unsupported_worker"]);
    expect(taken(older.payload)).toBe(true);
    expect(stored).toEqual(before);
    const newer = sent(stored, [...OLDER, PAGE_MEASURE_GAPS_FEATURE]);
    expect(newer).toEqual({ payload: stored, log: [] });
    expect(taken(newer.payload)).toBe(true);
  });

  it("with only a distance to measure, no measure member is sent", () => {
    const { payload } = sent(storedStep([SPACE]), OLDER);
    expect(payload).not.toHaveProperty("browserEvidencePageMeasures");
    expect(payload).not.toHaveProperty("browserEvidenceStatePictures");
    expect(taken(payload)).toBe(true);
  });

  it("drops a signed-in distance and the claim only it proved", () => {
    const measure = (id: string, proves: string, expectation: PageMeasureExpectation) => ({ id, role: "admin", proves: [proves], route: "/settings", expect: [expectation] });
    const payload: Record<string, unknown> = { browserEvidenceSignedIn: { schemaVersion: "signed-in-dispatch/v1", measures: [measure("sm1", "5", gap()), measure("sm2", "6", { kind: "visible", by: { text: "Y" } })], claims: [{ claimId: "5", text: "a" }, { claimId: "6", text: "b" }] } };
    withoutUnsupportedGapMeasures(payload, OLDER, () => undefined);
    expect(payload["browserEvidenceSignedIn"]).toMatchObject({ measures: [{ id: "sm2" }], claims: [{ claimId: "6" }] });
  });

  it("the dropped distance reads Couldn't check, never Proven", () => {
    const run = { schemaVersion: "page-measure-run/v1" as const, policyId: policy.id, outcomes: [] };
    expect(pageMeasureProofOf({ checks: [SPACE], claims: [{ claimId: "1", text: "16 px" }], run, reviews: [], notReviewers: [], policy })[0]).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
  });

  // Kills: one of the two prompts keeping a measure the other (or the worker) does not have.
  it("neither the planner nor the plan check hears of the distance, and nothing else changes", () => {
    for (const [prompt, text] of [[asked, `\n- ${PAGE_MEASURE_GAPS_GUIDANCE}`], [critic, `\n\n${MEASURE_GAP_RULE}`]] as const) {
      expect(asksForPageMeasureGaps(prompt)).toBe(true);
      const stripped = withoutPageMeasureGapsText(prompt);
      expect(stripped).toBe(prompt.replace(text, ""));
      expect(stripped).not.toContain("gapAt");
      expect(asksForPageMeasureGaps(stripped)).toBe(false);
    }
    expect(withoutPageMeasureGapsText(asked)).toContain(PAGE_MEASURE_CONTAINERS_GUIDANCE);
    expect(withoutPageMeasuresText(asked)).not.toContain("gapAt");
  });

  it("the worker lists the feature, and withholds it while the executor image lacks the label", async () => {
    expect(WORKER_INVOCATION_FEATURES).toContain(PAGE_MEASURE_GAPS_FEATURE);
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(PAGE_MEASURE_GAPS_FEATURE);
    const image = `registry.example/executor@sha256:${"a".repeat(64)}`;
    const docker = (labels: readonly string[]) => ({ run: vi.fn(async (args: readonly string[]) => ({ code: 0, stdout: labels.some((label) => args.join(" ").includes(`"io.rovara.browser-evidence.${label}"`)) ? "v1\n" : "", stderr: "" })) }) as never;
    expect(await executorImageJudgesGaps(image, docker(["measure-gaps"]))).toBe(true);
    expect(await executorImageJudgesGaps(image, docker(["measures", "measure-containers"]))).toBe(false);
    const withheld = async (labels: readonly string[], settled: string): Promise<Record<string, unknown>> => {
      const monitor = createApplicationChecksFeatureMonitor({ environment: { EXECUTOR_IMAGE: image }, platform: "linux", arch: "x64", docker: docker(labels), intervalMs: 60_000 });
      const now = () => monitor.executor.withheldInvocationFeatures() as Record<string, unknown>;
      monitor.start();
      try { await vi.waitFor(() => { expect(JSON.stringify(now()[PAGE_MEASURE_GAPS_FEATURE] ?? "listed")).toContain(settled); }); return now(); } finally { monitor.stop(); }
    };
    expect(await withheld(["measures", "measure-gaps"], "listed")).not.toHaveProperty([PAGE_MEASURE_GAPS_FEATURE]);
    expect((await withheld(["measures", "measure-containers"], "lacks-measure-gaps"))[PAGE_MEASURE_GAPS_FEATURE]).toEqual({ status: "unavailable", reason: "executor-image-lacks-measure-gaps" });
    // The gaps label on an image that reads no measures at all is not enough.
    expect((await withheld(["measure-gaps"], "lacks-measure-gaps"))[PAGE_MEASURE_GAPS_FEATURE]).toBeDefined();
  });
});
