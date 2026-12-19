// BV2 on BV1's contract: the executor's pure parts (page-measure.ts). The raw reads it builds are BV1's `PageMeasuredValue`, the side it sends is BV1's `PageMeasureSide` (the stable-read rule, the reads as they are), the
// canary's planted value is the one BV1's judge says would fail, and the run it assembles is BV1's `PageMeasureRun`, which BV1's proof rule reads. Plus the W6 locator rule in rung 2's contract, and the pinned axe-core.
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { PageLocatorSchema, PageExpectationSchema } from "../../packages/contracts/src/page-checks.js";
import { judgePageMeasureSide } from "../../packages/contracts/src/page-measure-judge.js";
import { DEFAULT_PAGE_MEASURE_POLICY } from "../../packages/contracts/src/page-measure-policy.js";
import { pageMeasureProofOf } from "../../packages/contracts/src/page-measure-proof.js";
import { PAGE_AXE_RULES, PAGE_STYLE_PROPERTIES, PageMeasureRunSchema, pageMeasureAssertionsOf, type PageMeasureCheck, type PageMeasureExpectation, type PageMeasureSide, type PageMeasuredValue } from "../../packages/contracts/src/page-measures.js";
import { installMeasureKit } from "../../packages/verifier/src/executor/page-measure-kit.js";
import {
  MEASURE_CONTEXT_OPTIONS, absentPageSide, backdropOf, canaryOfReread, colourOfRaw, composite, contrastReadOf, firstReadsOf, isPendingMeasure, measureVisitsOf, pageMeasureRunOf, plantedValueOf, sideOf, styleReadOf, withholdMeasures,
  type MeasureAnswer,
} from "../../packages/verifier/src/executor/page-measure.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const by = { text: "shipped" } as const;
const rgb = (r: number, g: number, b: number, alpha = 1) => ({ r, g, b, alpha });
const colour = (r: number, g: number, b: number, alpha = 1): PageMeasuredValue => ({ type: "colour", colour: rgb(r, g, b, alpha) });
const greenIs: Extract<PageMeasureExpectation, { kind: "style" }> = { kind: "style", by, property: "background-color", test: { op: "colourIs", colour: { hex: "#16a34a" } } };

describe("W6: a rung-2 locator's letter case is explicit and typed", () => {
  it("accepts caseSensitive and exact (true only) on both locator shapes, and nothing else", () => {
    expect(PageLocatorSchema.safeParse({ text: "SHIPPED", caseSensitive: true }).success).toBe(true);
    expect(PageLocatorSchema.safeParse({ text: "SHIPPED", exact: true }).success).toBe(true);
    expect(PageLocatorSchema.safeParse({ role: "button", name: "Save", caseSensitive: true, exact: true }).success).toBe(true);
    // `false` would say nothing an absent field does not; a typed "true or absent" keeps one spelling of the default.
    expect(PageLocatorSchema.safeParse({ text: "SHIPPED", caseSensitive: false }).success).toBe(false);
    expect(PageLocatorSchema.safeParse({ text: "SHIPPED", ignoreCase: true }).success).toBe(false);
    expect(PageExpectationSchema.safeParse({ kind: "visible", by: { text: "SHIPPED", caseSensitive: true } }).success).toBe(true);
  });
});

describe("raw reads of a style property", () => {
  it("a colour keeps its alpha (BV1: transparent fails, half transparent is could-not-check); an unknown value is could-not-check, never a guess", () => {
    expect(styleReadOf(PAGE_STYLE_PROPERTIES.color, "rgb(22, 163, 74)")).toEqual({ value: colour(22, 163, 74) });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["background-color"], "rgba(0, 0, 0, 0)")).toEqual({ value: colour(0, 0, 0, 0) });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["background-color"], "rgba(22, 163, 74, 0.5)")).toEqual({ value: colour(22, 163, 74, 0.5) });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES.color, "color(display-p3 0 1 0)")).toEqual({ couldNot: "unparsed_value" });
  });
  it("a value the parser refuses falls back to the browser's own sRGB of it (a canvas paint), and to nothing else", () => {
    expect(colourOfRaw("oklch(0.627 0.194 149.214)", "rgba(22, 163, 74, 1)")).toEqual(rgb(22, 163, 74));
    expect(colourOfRaw("rgb(1, 2, 3)", "rgba(9, 9, 9, 1)")).toEqual(rgb(1, 2, 3));
    expect(colourOfRaw("lab(50 0 0)", "")).toBeUndefined();
  });
  it("numbers read as numbers; a value with two parts (a radius `4px 8px`) is could-not-check", () => {
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["font-weight"], "700")).toEqual({ value: { type: "number", value: 700 } });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["font-size"], "16px")).toEqual({ value: { type: "number", value: 16 } });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES.opacity, "0.5")).toEqual({ value: { type: "number", value: 0.5 } });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["border-top-left-radius"], "4px 8px")).toEqual({ couldNot: "unparsed_value" });
  });
  it("a keyword is one of the property's list or `other`: a computed value never carries page text out", () => {
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["text-transform"], " UPPERCASE ")).toEqual({ value: { type: "keyword", value: "uppercase" } });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES.cursor, 'url("https://x.example/secret-token.png"), pointer')).toEqual({ value: { type: "keyword", value: "other" } });
    expect(styleReadOf(PAGE_STYLE_PROPERTIES["text-decoration-line"], "underline line-through")).toEqual({ value: { type: "keyword", value: "other" } });
  });
});

describe("contrast: the text's colour over the backdrop it is drawn on", () => {
  const element = (layers: Array<{ background: string; image: boolean }>, text = "rgb(0, 0, 0)", opacity = 1) => ({ box: [0, 0, 10, 10] as [number, number, number, number], opacity, covered: false, raw: "", state: {} as never, layers: layers.map((layer) => ({ ...layer, srgb: "" })), textColour: text });
  it("composites layers on the white canvas and refuses an image or gradient above the first opaque layer", () => {
    expect(composite(rgb(0, 0, 0, 0.5), rgb(255, 255, 255))).toEqual(rgb(127.5, 127.5, 127.5));
    expect(backdropOf([])).toEqual(rgb(255, 255, 255));
    expect(backdropOf([{ background: "rgba(0, 0, 0, 0)", image: false }, { background: "rgb(0, 0, 255)", image: false }, { background: "rgb(255, 0, 0)", image: false }])).toEqual(rgb(0, 0, 255));
    expect(backdropOf([{ background: "rgba(0, 0, 0, 0)", image: true }])).toBe("no_single_colour");
    expect(backdropOf([{ background: "rgb(10, 20, 30)", image: false }, { background: "rgba(0, 0, 0, 0)", image: true }])).toEqual(rgb(10, 20, 30));
  });
  it("reads two opaque colours for BV1's judge; a faded element is could-not-check", () => {
    expect(contrastReadOf(element([{ background: "rgb(255, 255, 255)", image: false }]))).toEqual({ value: { type: "contrast", foreground: rgb(0, 0, 0), background: rgb(255, 255, 255) } });
    expect(contrastReadOf(element([{ background: "rgb(255, 255, 255)", image: false }], "rgba(0, 0, 0, 0.5)"))).toEqual({ value: { type: "contrast", foreground: rgb(127.5, 127.5, 127.5), background: rgb(255, 255, 255) } });
    expect(contrastReadOf(element([{ background: "rgb(255, 255, 255)", image: false }], "rgb(0, 0, 0)", 0.5))).toEqual({ couldNot: "not_opaque" });
    expect(contrastReadOf(element([{ background: "", image: true }]))).toEqual({ couldNot: "no_single_colour" });
  });
});

describe("a side: the stable-read rule and BV1's judgement of the raw reads", () => {
  it("equal reads go as they are (at least the policy's count) with BV1's verdict, which BV1's judge recomputes to the same", () => {
    const side = sideOf(greenIs, [{ value: colour(22, 163, 74) }, { value: colour(22, 163, 74) }], policy);
    expect(side).toEqual({ result: "pass", reads: [colour(22, 163, 74), colour(22, 163, 74)] });
    expect(judgePageMeasureSide(greenIs, side, policy)).toEqual({ verdict: "pass" });
    const transparent = sideOf(greenIs, [{ value: colour(0, 0, 0, 0) }, { value: colour(0, 0, 0, 0) }], policy);
    expect(transparent.result).toBe("fail");
    expect(judgePageMeasureSide(greenIs, transparent, policy)).toEqual({ verdict: "fail" });
  });
  it("reads that differ, too few reads, or a read that could not be made are could-not-check", () => {
    expect(sideOf(greenIs, [{ value: colour(22, 163, 74) }, { value: colour(22, 163, 75) }], policy)).toEqual({ result: "could_not_check", reason: "unstable_read" });
    expect(sideOf(greenIs, [{ value: colour(22, 163, 74) }], policy)).toEqual({ result: "could_not_check", reason: "not_run" });
    expect(sideOf(greenIs, [{ value: colour(22, 163, 74) }, { couldNot: "matches_differ" }], policy)).toEqual({ result: "could_not_check", reason: "matches_differ" });
  });
  it("a judge's could-not-check (half transparent, a band) is the executor's could-not-check: never sent as a failure", () => {
    expect(sideOf(greenIs, [{ value: colour(22, 163, 74, 0.5) }, { value: colour(22, 163, 74, 0.5) }], policy)).toEqual({ result: "could_not_check", reason: "not_opaque" });
    const band = { kind: "style", by, property: "font-weight", test: { op: "atLeast", value: 600 } } as const;
    expect(sideOf(band, [{ value: { type: "number", value: 590 } }, { value: { type: "number", value: 590 } }], { ...policy, bands: { ...policy.bands, numberBand: 16 } }).result).toBe("could_not_check");
  });
  it("a page that is not there is absent: a failure for a positive check, a pass for hidden", () => {
    expect(absentPageSide({ kind: "visible", by }, policy)).toEqual({ result: "fail", reads: [{ type: "absent", what: "page" }, { type: "absent", what: "page" }] });
    expect(absentPageSide({ kind: "hidden", by }, policy).result).toBe("pass");
  });
  it("a failure (or a hidden pass) on a page that showed nothing is withheld; a pass stays", () => {
    const assertions = pageMeasureAssertionsOf([{ id: "pm1", proves: ["c1"], route: "/", expect: [{ kind: "visible", by }, { kind: "hidden", by }, { kind: "visible", by: { text: "x" } }] }]);
    const results = new Map<string, { side: PageMeasureSide }>([
      ["pm1.1", { side: { result: "fail" as const, reads: [{ type: "absent" as const, what: "element" as const }] } }],
      ["pm1.2", { side: { result: "pass" as const, reads: [{ type: "absent" as const, what: "element" as const }] } }],
      ["pm1.3", { side: { result: "pass" as const, reads: [{ type: "flag" as const, value: true }] } }],
    ]);
    withholdMeasures(results, assertions, "needs_sign_in");
    expect([...results.values()].map((entry) => entry.side.result === "could_not_check" ? entry.side.reason : entry.side.result)).toEqual(["needs_sign_in", "needs_sign_in", "pass"]);
  });
});

describe("the live canary", () => {
  it("plants the base side's read when BV1's judge says it fails, else a contrasting value that fails", () => {
    expect(plantedValueOf(greenIs, colour(22, 163, 74), colour(229, 231, 235), policy)).toBe("rgb(229 231 235)");
    expect(plantedValueOf(greenIs, colour(22, 163, 74), undefined, policy)).toBe("rgb(233 92 181)");
    // A base read that would still pass is not planted.
    expect(plantedValueOf(greenIs, colour(22, 163, 74), colour(22, 163, 74), policy)).toBe("rgb(233 92 181)");
    const differs = { kind: "style", by, property: "background-color", test: { op: "colourDiffersFrom", from: { text: "cancelled" } } } as const;
    expect(plantedValueOf(differs, { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(220, 38, 38) }, undefined, policy)).toBe("rgb(220 38 38)");
  });
  it("numbers and keywords: the base value, else the property's own edge or another keyword of its list", () => {
    const weight = { kind: "style", by, property: "font-weight", test: { op: "atLeast", value: 600 } } as const;
    expect(plantedValueOf(weight, { type: "number", value: 700 }, { type: "number", value: 400 }, policy)).toBe("400");
    expect(plantedValueOf(weight, { type: "number", value: 700 }, undefined, policy)).toBe("1");
    const size = { kind: "style", by, property: "font-size", test: { op: "atMost", value: 14 } } as const;
    expect(plantedValueOf(size, { type: "number", value: 12 }, undefined, policy)).toBe("512px");
    const transform = { kind: "style", by, property: "text-transform", test: { op: "equalsKeyword", keyword: "uppercase" } } as const;
    expect(plantedValueOf(transform, { type: "keyword", value: "uppercase" }, { type: "keyword", value: "other" }, policy)).toBe("none");
  });
  it("only a FAIL on the broken page is caught; a pass is not caught; a re-read that could not check is no answer", () => {
    expect(canaryOfReread(greenIs, { value: colour(229, 231, 235) }, policy)).toBe("caught");
    expect(canaryOfReread(greenIs, { value: colour(22, 163, 74) }, policy)).toBe("not_caught");
    expect(canaryOfReread(greenIs, { value: colour(22, 163, 74, 0.5) }, policy)).toBe("not_run");
    expect(canaryOfReread(greenIs, { couldNot: "unstable_read" }, policy)).toBe("not_run");
  });
});

describe("visits and the run", () => {
  const checks: PageMeasureCheck[] = [
    { id: "pm1", proves: ["c1"], route: "/", expect: [greenIs] },
    { id: "pm2", proves: ["c1"], route: "/", viewport: { preset: "phone" }, expect: [{ kind: "fits" }] },
    { id: "pm3", proves: ["c1"], route: "/", viewport: { width: 414 }, steps: [{ do: "click", target: { role: "button", name: "Open" } }], expect: [{ kind: "visible", by: { role: "dialog", name: "Edit" } }] },
    { id: "pm4", proves: ["c1"], route: "/", viewport: { preset: "watch" }, expect: [{ kind: "visible", by }] },
    { id: "pm5", proves: ["c1"], route: "/", expect: [{ kind: "hidden", by: { text: "Error" } }] },
  ];
  const assertions = pageMeasureAssertionsOf(checks);
  it("one visit per screen size and list of steps; a size the policy does not have is undefined (not run), never a guess", () => {
    const visits = measureVisitsOf(assertions, "/", policy);
    expect(visits.map((visit) => [visit.viewport, visit.assertions.map((assertion) => assertion.id)])).toEqual([
      [{ width: 1280, height: 720 }, ["pm1.1", "pm5.1"]], [{ width: 375, height: 812 }, ["pm2.1"]], [{ width: 414, height: 800 }, ["pm3.1"]], [undefined, ["pm4.1"]],
    ]);
    expect(measureVisitsOf(assertions, "/other", policy)).toEqual([]);
  });
  it("assembles BV1's run: sides as answered, not_run where nobody answered, the change's canary only for a canary kind; the base's first reads are kept for the canary", () => {
    const pass = { result: "pass" as const, reads: [colour(22, 163, 74), colour(22, 163, 74)] };
    const before: MeasureAnswer = { measures: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, side: { result: "fail", reads: [colour(229, 231, 235), colour(229, 231, 235)] } }] };
    const after: MeasureAnswer = { measures: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, side: pass, canary: "caught" }, { id: "pm5.1", viewport: { width: 1280, height: 720 }, side: { result: "pass", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] }, canary: "caught" }] };
    const run = pageMeasureRunOf({ assertions, policy, before: [before], after: [after] });
    expect(PageMeasureRunSchema.safeParse(run).success).toBe(true);
    expect(run.outcomes.find((row) => row.id === "pm1.1")).toEqual({ id: "pm1.1", viewport: { width: 1280, height: 720 }, before: before.measures[0]!.side, after: pass, canary: "caught" });
    expect(run.outcomes.find((row) => row.id === "pm5.1")).not.toHaveProperty("canary");
    expect(run.outcomes.find((row) => row.id === "pm2.1")).toEqual({ id: "pm2.1", viewport: { width: 375, height: 812 }, before: { result: "could_not_check", reason: "not_run" }, after: { result: "could_not_check", reason: "not_run" } });
    expect(firstReadsOf(before)).toEqual(new Map([["pm1.1", colour(229, 231, 235)]]));
  });
  it("BV1's proof rule reads the run: proven only with a base failure, every canary caught and a review", () => {
    const one: PageMeasureCheck[] = [{ id: "pm1", proves: ["c1"], route: "/", expect: [greenIs] }];
    const make = (canary: "caught" | "not_caught" | "not_run") => pageMeasureRunOf({ assertions: pageMeasureAssertionsOf(one), policy,
      before: [{ measures: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, side: { result: "fail", reads: [colour(229, 231, 235), colour(229, 231, 235)] } }] }],
      after: [{ measures: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, side: { result: "pass", reads: [colour(22, 163, 74), colour(22, 163, 74)] }, canary }] }] });
    const proof = (canary: "caught" | "not_caught" | "not_run") => pageMeasureProofOf({ checks: one, claims: [{ claimId: "c1", text: "The badge is green" }], run: make(canary), notReviewers: [], policy,
      reviews: [{ status: "reviewed", claimId: "c1", reviewerId: "r", policyId: policy.id, verdict: "agrees", checkIds: ["pm1"] }] })[0]?.reason;
    expect(proof("caught")).toBe("failed_before_passes_now");
    expect(proof("not_caught")).toBe("canary_not_caught");
    expect(proof("not_run")).toBe("canary_not_run");
  });
  it("the pending mark is the visit's own (a side read as not_run is not pending)", () => {
    expect(isPendingMeasure({ result: "could_not_check", reason: "not_run" })).toBe(false);
  });
});

describe("the environment and the engine", () => {
  it("measure contexts take the fixed environment", () => {
    expect(MEASURE_CONTEXT_OPTIONS).toEqual({ reducedMotion: "reduce", colorScheme: "light", timezoneId: "UTC", locale: "en-US", deviceScaleFactor: 1 });
  });
  it("every axe rule a plan may name (BV1's one list) exists in the pinned axe-core 4.14.1", () => {
    const axe = createRequire(import.meta.url)("axe-core") as { version: string; getRules(): Array<{ ruleId: string }> };
    expect(axe.version).toBe("4.14.1");
    const known = new Set(axe.getRules().map((rule) => rule.ruleId));
    expect(PAGE_AXE_RULES.filter((rule) => !known.has(rule))).toEqual([]);
  });
  it("the in-browser kit is self-contained: its source names nothing from the module around it", () => {
    const source = installMeasureKit.toString();
    expect(source).not.toMatch(/\bimport\b|\brequire\(|__vite|_contracts|page_measure/u);
  });
});
