// BV2: the measured kinds' pure parts (page-measure.ts): colour distance in OKLab, WCAG contrast, the backdrop under a stack of layers, the typed comparators, box relations, agreement of several matches, the stable-read rule,
// keywords that never carry page text, and the live canary's planted value. Plus the W6 locator rule in the contract: letter case is explicit and typed.
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { PageLocatorSchema, PageExpectationSchema } from "../../packages/contracts/src/page-checks.js";
import {
  PAGE_AXE_RULES, PAGE_MEASURE_VIEWPORTS, agreed, canaryOfReread, canaryVerdict, backdropOf, colourDistance, composite, contrastRatio, isPageMeasure, judgeLayout, judgeStyle, keywordOf, plantedValueOf, rgbOfHex, stableOf, viewportOf, type PageMeasureAssertion,
} from "../../packages/verifier/src/executor/page-measure.js";

const green = rgbOfHex("#16a34a")!;
const red = rgbOfHex("#dc2626")!;

describe("W6: a locator's letter case is explicit and typed", () => {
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

describe("colour", () => {
  it("parses only #rrggbb", () => {
    expect(rgbOfHex("#16A34A")).toEqual([22, 163, 74]);
    expect(rgbOfHex("16a34a")).toBeUndefined();
    expect(rgbOfHex("#fff")).toBeUndefined();
  });
  it("measures distance in OKLab: zero for the same colour, small for a one-step neighbour, large across hues", () => {
    expect(colourDistance(green, green)).toBe(0);
    expect(colourDistance(green, [23, 163, 74])).toBeLessThan(0.005);
    expect(colourDistance(green, red)).toBeGreaterThan(0.2);
    expect(colourDistance([0, 0, 0], [255, 255, 255])).toBeCloseTo(1, 2);
  });
  it("computes WCAG contrast: 21 for black on white, 4.48 for #777 on white, symmetric", () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([119, 119, 119], [255, 255, 255])).toBeCloseTo(4.48, 2);
    expect(contrastRatio([255, 255, 255], [119, 119, 119])).toBe(contrastRatio([119, 119, 119], [255, 255, 255]));
  });
  it("composites layers on a white canvas and refuses an image or gradient layer", () => {
    expect(composite([0, 0, 0, 128], [255, 255, 255])).toEqual([127, 127, 127]);
    expect(backdropOf([])).toEqual([255, 255, 255]);
    expect(backdropOf([{ rgba: [0, 0, 0, 0], image: false }, { rgba: [0, 0, 255, 255], image: false }, { rgba: [255, 0, 0, 255], image: false }])).toEqual([0, 0, 255]);
    expect(backdropOf([{ rgba: [0, 0, 0, 0], image: true }])).toBe("gradient");
    // An image under an opaque layer is hidden by it.
    expect(backdropOf([{ rgba: [10, 20, 30, 255], image: false }, { rgba: [0, 0, 0, 0], image: true }])).toEqual([10, 20, 30]);
  });
});

describe("style comparators", () => {
  it("colourIs a hex: within the tolerance passes, outside fails, tolerance capped at 0.1", () => {
    expect(judgeStyle({ colourIs: { hex: "#16a34a" } }, { colour: [23, 164, 75] }, undefined, undefined)).toEqual({ result: "pass" });
    expect(judgeStyle({ colourIs: { hex: "#16a34a" } }, { colour: red }, undefined, undefined)).toEqual({ result: "fail" });
    expect(judgeStyle({ colourIs: { hex: "#16a34a", tolerance: 5 } }, { colour: red }, undefined, undefined)).toEqual({ result: "fail" });
  });
  it("a colour that is not opaque, or no colour, is could-not-check (never a guess)", () => {
    expect(judgeStyle({ colourIs: { hex: "#16a34a" } }, { colour: green, alpha: 128 }, undefined, undefined)).toEqual({ result: "not_run", reason: "not_opaque" });
    expect(judgeStyle({ colourIs: { hex: "#16a34a" } }, {}, undefined, undefined)).toEqual({ result: "not_run", reason: "not_measurable" });
  });
  it("a family: the contract's table decides; a border colour and no table are could-not-check", () => {
    const familyOf = (rgb: readonly number[]) => (rgb[1]! > 150 && rgb[0]! < 60 ? "green" : rgb[0]! > 200 ? "red" : "border");
    expect(judgeStyle({ colourIs: { family: "green" } }, { colour: green }, undefined, familyOf)).toEqual({ result: "pass" });
    expect(judgeStyle({ colourIs: { family: "green" } }, { colour: red }, undefined, familyOf)).toEqual({ result: "fail" });
    expect(judgeStyle({ colourIs: { family: "green" } }, { colour: [120, 120, 120] }, undefined, familyOf)).toEqual({ result: "not_run", reason: "colour_family_border" });
    expect(judgeStyle({ colourIs: { family: "green" } }, { colour: green }, undefined, undefined)).toEqual({ result: "not_run", reason: "not_measurable" });
  });
  it("colourDiffersFrom: a distinct colour passes, the same colour fails, a missing other element fails", () => {
    expect(judgeStyle({ colourDiffersFrom: { text: "cancelled" } }, { colour: green }, red, undefined)).toEqual({ result: "pass" });
    expect(judgeStyle({ colourDiffersFrom: { text: "cancelled" } }, { colour: green }, [22, 164, 74], undefined)).toEqual({ result: "fail" });
    expect(judgeStyle({ colourDiffersFrom: { text: "cancelled" } }, { colour: green }, undefined, undefined)).toEqual({ result: "fail" });
  });
  it("keywords and numbers", () => {
    expect(judgeStyle({ equalsKeyword: "uppercase" }, { keyword: "uppercase" }, undefined, undefined)).toEqual({ result: "pass" });
    expect(judgeStyle({ equalsKeyword: "other" }, { keyword: "other" }, undefined, undefined)).toEqual({ result: "fail" });
    expect(judgeStyle({ atLeast: 600 }, { value: 700 }, undefined, undefined)).toEqual({ result: "pass" });
    expect(judgeStyle({ atMost: 14 }, { value: 16 }, undefined, undefined)).toEqual({ result: "fail" });
    expect(judgeStyle({ atLeast: 1 }, { value: Number.NaN }, undefined, undefined)).toEqual({ result: "not_run", reason: "not_measurable" });
  });
  it("a keyword property reads a fixed keyword or `other`: a computed value never carries page text out", () => {
    expect(keywordOf("text-transform", " UPPERCASE ")).toBe("uppercase");
    expect(keywordOf("cursor", 'url("https://x.example/secret-token.png"), pointer')).toBe("other");
    expect(keywordOf("color", "rgb(0, 0, 0)")).toBeUndefined();
  });
});

describe("layout relations", () => {
  const panel = [900, 100, 300, 400] as const;
  const table = [40, 100, 800, 400] as const;
  const options = { viewportWidth: 1280 };
  it.each([
    ["rightOf", panel, table, "pass"], ["rightOf", table, panel, "fail"], ["leftOf", table, panel, "pass"], ["above", [0, 0, 100, 50], [0, 60, 100, 50], "pass"], ["below", [0, 0, 100, 50], [0, 60, 100, 50], "fail"],
    ["inside", [50, 110, 100, 20], table, "pass"], ["inside", panel, table, "fail"], ["noOverlap", panel, table, "pass"], ["noOverlap", [700, 100, 300, 400], table, "fail"],
  ] as const)("%s", (relation, a, b, expected) => {
    expect(judgeLayout(relation, a, b, options).result).toBe(expected);
  });
  it("tolerance: 1 px by default, capped at 8", () => {
    expect(judgeLayout("rightOf", [839, 0, 10, 10], table, options).result).toBe("pass");
    expect(judgeLayout("rightOf", [837, 0, 10, 10], table, options).result).toBe("fail");
    expect(judgeLayout("rightOf", [800, 0, 10, 10], table, { ...options, tolerancePx: 100 }).result).toBe("fail");
  });
  it("alignment, viewport halves, width; a missing reference fails; a missing edge or half is could-not-check", () => {
    expect(judgeLayout("alignedWith", panel, table, { ...options, edge: "top" }).result).toBe("pass");
    expect(judgeLayout("alignedWith", panel, table, { ...options, edge: "left" }).result).toBe("fail");
    expect(judgeLayout("alignedWith", panel, table, options).result).toBe("not_run");
    expect(judgeLayout("inViewportHalf", panel, undefined, { ...options, half: "right" }).result).toBe("pass");
    expect(judgeLayout("inViewportHalf", panel, undefined, { ...options, half: "left" }).result).toBe("fail");
    expect(judgeLayout("inViewportHalf", panel, undefined, options).result).toBe("not_run");
    expect(judgeLayout("widthAtMost", panel, undefined, { ...options, px: 300 }).result).toBe("pass");
    expect(judgeLayout("widthAtMost", panel, undefined, { ...options, px: 200 }).result).toBe("fail");
    expect(judgeLayout("rightOf", panel, undefined, options).result).toBe("fail");
  });
});

describe("several matches and the stable read", () => {
  it("agreeing matches give their verdict; disagreeing ones are could-not-check; none is a failure", () => {
    expect(agreed([{ result: "pass" }, { result: "pass" }])).toEqual({ result: "pass" });
    expect(agreed([{ result: "pass" }, { result: "fail" }])).toEqual({ result: "not_run", reason: "several_values" });
    expect(agreed([{ result: "pass" }, { result: "not_run", reason: "not_opaque" }])).toEqual({ result: "not_run", reason: "not_opaque" });
    expect(agreed([])).toEqual({ result: "fail" });
  });
  it("two equal reads are the reading; two different ones never pass or fail", () => {
    const read = (x: number) => ({ result: "pass" as const, measured: { box: [x, 0, 10, 10] as const } });
    expect(stableOf(read(10), read(10.1))).toEqual(read(10.1));
    expect(stableOf(read(10), read(14))).toEqual({ result: "not_run", measured: { reason: "unstable_read" } });
    expect(stableOf({ result: "pass", measured: {} }, { result: "fail", measured: {} }).result).toBe("not_run");
  });
});

describe("the live canary's planted value", () => {
  const style = (is: Extract<PageMeasureAssertion, { kind: "style" }>["is"]) => ({ id: "pc1.1", route: "/", kind: "style" as const, by: { text: "shipped" }, property: "background-color" as const, is });
  it("plants the base side's colour when it differs, else the inverted colour", () => {
    expect(plantedValueOf(style({ colourIs: { hex: "#16a34a" } }), { colour: green }, { colour: [229, 231, 235] })).toBe("rgb(229, 231, 235)");
    expect(plantedValueOf(style({ colourIs: { hex: "#16a34a" } }), { colour: green }, undefined)).toBe("rgb(233, 92, 181)");
    expect(plantedValueOf(style({ colourDiffersFrom: { text: "cancelled" } }), { colour: green }, undefined)).toBeUndefined();
  });
  it("plants a base keyword or number when it differs; nothing otherwise", () => {
    const transform = { id: "pc1.1", route: "/", kind: "style" as const, by: { text: "shipped" }, property: "text-transform" as const, is: { equalsKeyword: "uppercase" } };
    expect(plantedValueOf(transform, { keyword: "uppercase" }, { keyword: "none" })).toBe("none");
    expect(plantedValueOf(transform, { keyword: "uppercase" }, { keyword: "other" })).toBeUndefined();
    const size = { id: "pc1.1", route: "/", kind: "style" as const, by: { text: "x" }, property: "font-size" as const, is: { atLeast: 16 } };
    expect(plantedValueOf(size, { value: 18 }, { value: 12 })).toBe("12px");
  });
});

describe("the live canary's verdict", () => {
  const passed = { result: "pass" as const, measured: { colour: green } };
  it("a missed canary withholds the pass (could not check); a caught or inapplicable one keeps it, tagged; a non-pass is never touched", () => {
    expect(canaryVerdict(passed, "missed")).toEqual({ result: "not_run", measured: { colour: green, canary: "missed", reason: "canary_missed" } });
    expect(canaryVerdict(passed, "caught")).toEqual({ result: "pass", measured: { colour: green, canary: "caught" } });
    expect(canaryVerdict(passed, "not_applicable")).toEqual({ result: "pass", measured: { colour: green, canary: "not_applicable" } });
    expect(canaryVerdict({ result: "fail", measured: {} }, "missed")).toEqual({ result: "fail", measured: {} });
  });
  it("only a FAIL on the broken page is a caught canary; a re-read that could not check is no answer", () => {
    expect(canaryOfReread({ result: "fail", measured: {} })).toBe("caught");
    expect(canaryOfReread({ result: "pass", measured: {} })).toBe("missed");
    expect(canaryOfReread({ result: "not_run", measured: { reason: "colour_family_border" } })).toBe("unknown");
    expect(canaryOfReread({ result: "not_run", measured: { reason: "unstable_read" } })).toBe("unknown");
  });
});

describe("plan shapes as the executor reads them", () => {
  it("tells measured kinds from today's three, and reads the viewport (desktop by default, never an unknown name)", () => {
    expect(isPageMeasure({ kind: "style" })).toBe(true);
    expect(isPageMeasure({ kind: "visible" })).toBe(false);
    expect(viewportOf({ viewport: "phone" })).toBe("phone");
    expect(viewportOf({})).toBe("desktop");
    expect(viewportOf({ viewport: "toString" })).toBe("desktop");
    expect(PAGE_MEASURE_VIEWPORTS.phone).toEqual({ width: 375, height: 812 });
  });
  it("every axe rule a plan may name exists in the pinned axe-core", () => {
    const axe = createRequire(import.meta.url)("axe-core") as { getRules(): Array<{ ruleId: string }> };
    const known = new Set(axe.getRules().map((rule) => rule.ruleId));
    expect(PAGE_AXE_RULES.filter((rule) => !known.has(rule))).toEqual([]);
  });
});
