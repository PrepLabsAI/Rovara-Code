// BV1 (DEEP-DIVE-BROWSER-VERIFICATION 6.1): the typed browser assertion contract. Measure checks stay DATA: fixed enums, numbers and one-line texts. These tests walk every kind, every comparator op, every step and every limit,
// and every way a check can be malformed: an unknown key, a property given an op its value type cannot take, a value outside the property's range, a pattern where a text belongs, a key outside the fixed list.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_AXE_RULES, PAGE_ELEMENT_STATES, PAGE_LAYOUT_EDGES, PAGE_LAYOUT_RELATIONS, PAGE_LAYOUT_SIZES, PAGE_MEASURE_ASSERTIONS_MAX, PAGE_MEASURE_CHECKS_MAX, PAGE_MEASURE_KEYS, PAGE_MEASURE_KINDS,
  PAGE_MEASURE_STEPS_MAX, PAGE_MEASURES_FEATURE, PAGE_STYLE_PROPERTIES, PAGE_STYLE_PROPERTY_NAMES, PAGE_TEXT_MAX, PageCheckSchema, PageMeasureCheckSchema, PageMeasureChecksSchema, PageMeasureExpectationSchema,
  PageMeasureLocatorSchema, PageMeasureOutcomeSchema, PageMeasureRunSchema, PageMeasureStepSchema, PageMeasuredValueSchema, PageViewportRefSchema, SignedInChecksSchema, SignedInMeasureCheckSchema, SignedInMeasureChecksSchema,
  isPositivePageMeasureKind, pageMeasureAssertionsOf, pageMeasureCheckPolicyIssues, pageMeasureChecksWithUnnamedWidth, pageWidthsNamedIn, type PageMeasureExpectation,
} from "@agentx/contracts";

const by = { role: "status", name: "Order 7" } as const;
const other = { text: "Cancelled" } as const;
const ok = (value: unknown) => PageMeasureExpectationSchema.safeParse(value).success;
const check = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ id: "pm1", proves: ["R1"], route: "/orders", expect: [{ kind: "visible", by }], ...overrides });

describe("locators: rung 2's shapes plus exact and caseSensitive", () => {
  it("takes a role and name or a text, each with the two switches", () => {
    for (const locator of [by, other, { ...by, exact: true }, { ...by, caseSensitive: true }, { text: "SHIPPED", exact: true, caseSensitive: true }]) expect(PageMeasureLocatorSchema.safeParse(locator).success).toBe(true);
  });
  it("refuses a switch set to false (absent is the default), a selector, a test id, a pattern, both shapes at once and an unknown role", () => {
    for (const locator of [
      { text: "a", exact: false }, { text: "a", caseSensitive: false }, { css: ".badge" }, { testId: "badge" }, { text: "SHIPPED", regex: "^SHIPPED$" }, { role: "status", name: "x", text: "y" }, { role: "badgething", name: "x" },
      { role: "status" }, {}, { text: "" }, { text: " padded" }, { text: "line\nbreak" }, { text: "zero​width" }, { text: "x".repeat(PAGE_TEXT_MAX + 1) },
    ]) expect(PageMeasureLocatorSchema.safeParse(locator).success, JSON.stringify(locator)).toBe(false);
  });
});

describe("screen sizes", () => {
  it("takes a policy name or a width between 240 and 3840", () => {
    for (const ref of [{ preset: "phone" }, { preset: "tablet" }, { width: 240 }, { width: 414 }, { width: 3840 }]) expect(PageViewportRefSchema.safeParse(ref).success).toBe(true);
  });
  it("refuses both at once, a fraction, an out-of-range width, a height alone and a name that is not a plain word", () => {
    for (const ref of [{ preset: "phone", width: 375 }, { width: 414.5 }, { width: 239 }, { width: 3841 }, { height: 800 }, { preset: "Phone" }, { preset: "phone-xl" }, { preset: "p" }, {}]) expect(PageViewportRefSchema.safeParse(ref).success, JSON.stringify(ref)).toBe(false);
  });
});

describe("steps", () => {
  it("takes click, hover, focus, fill and press, with press's optional target and count", () => {
    const steps = [
      { do: "click", target: by }, { do: "hover", target: other }, { do: "focus", target: by }, { do: "fill", target: { role: "textbox", name: "Search" }, value: "SKU-7" },
      ...PAGE_MEASURE_KEYS.map((key) => ({ do: "press", key })), { do: "press", key: "Tab", times: 10 }, { do: "press", key: "Enter", target: by },
    ];
    for (const step of steps) expect(PageMeasureStepSchema.safeParse(step).success, JSON.stringify(step)).toBe(true);
  });
  it("refuses an unknown action, a key outside the list, a script, a fill with no value, a count of 0 or 11, and a missing target", () => {
    for (const step of [
      { do: "evaluate", script: "document.body.click()" }, { do: "press", key: "Control+A" }, { do: "press", key: "F5" }, { do: "press", key: "tab" }, { do: "fill", target: by }, { do: "press", key: "Tab", times: 0 },
      { do: "press", key: "Tab", times: 11 }, { do: "press", key: "Tab", times: 1.5 }, { do: "click" }, { do: "click", target: by, force: true }, { do: "goto", url: "https://example.com" },
    ]) expect(PageMeasureStepSchema.safeParse(step).success, JSON.stringify(step)).toBe(false);
  });
});

describe("expectation kinds", () => {
  it("lists exactly the kinds the design names, and only hidden is negative", () => {
    expect([...PAGE_MEASURE_KINDS].sort()).toEqual(["accessible", "fits", "focusTrap", "hidden", "layout", "state", "style", "text", "visible"]);
    expect(PAGE_MEASURE_KINDS.filter((kind) => !isPositivePageMeasureKind(kind))).toEqual(["hidden"]);
  });

  it("visible, hidden and text keep rung 2's meaning; text needs equals and only text has it", () => {
    expect(ok({ kind: "visible", by })).toBe(true);
    expect(ok({ kind: "hidden", by })).toBe(true);
    expect(ok({ kind: "text", by, equals: "SHIPPED" })).toBe(true);
    expect(ok({ kind: "text", by })).toBe(false);
    expect(ok({ kind: "visible", by, equals: "x" })).toBe(false);
    expect(ok({ kind: "screenshot", by })).toBe(false);
  });

  describe("style", () => {
    const style = (property: string, test: unknown) => ({ kind: "style", by, property, test });
    it("takes each property only with the ops its value type allows", () => {
      for (const property of PAGE_STYLE_PROPERTY_NAMES) {
        const spec = PAGE_STYLE_PROPERTIES[property] as { type: string; keywords?: readonly string[]; min?: number; max?: number };
        const tests = [
          { op: "colourIs", colour: { family: "green" } }, { op: "colourIs", colour: { hex: "#16a34a" } }, { op: "colourDiffersFrom", from: other },
          { op: "equalsKeyword", keyword: spec.keywords?.[0] ?? "none" }, { op: "atLeast", value: spec.min ?? 0 }, { op: "atMost", value: spec.max ?? 0 },
        ];
        const allowed = { colour: ["colourIs", "colourDiffersFrom"], number: ["atLeast", "atMost"], keyword: ["equalsKeyword"] }[spec.type]!;
        for (const test of tests) expect(ok(style(property, test)), `${property} ${test.op}`).toBe(allowed.includes(test.op));
      }
    });
    it("refuses a keyword outside the property's list, a number outside its range, and a property off the allow-list", () => {
      expect(ok(style("text-transform", { op: "equalsKeyword", keyword: "uppercase" }))).toBe(true);
      expect(ok(style("text-transform", { op: "equalsKeyword", keyword: "shouting" }))).toBe(false);
      expect(ok(style("display", { op: "equalsKeyword", keyword: "uppercase" }))).toBe(false);
      expect(ok(style("opacity", { op: "atMost", value: 1.01 }))).toBe(false);
      expect(ok(style("opacity", { op: "atLeast", value: -0.1 }))).toBe(false);
      expect(ok(style("font-weight", { op: "atLeast", value: 0 }))).toBe(false);
      expect(ok(style("font-size", { op: "atLeast", value: Number.NaN }))).toBe(false);
      expect(ok(style("font-size", { op: "atLeast", value: Number.POSITIVE_INFINITY }))).toBe(false);
      for (const property of ["background", "border-color", "transform", "content", "filter", "--brand"]) expect(ok(style(property, { op: "colourIs", colour: { family: "red" } })), property).toBe(false);
    });
    it("takes a colour only as #rrggbb or a family word", () => {
      for (const colour of [{ hex: "#16a34a" }, { hex: "#16A34A" }, { family: "green" }, { family: "teal" }]) expect(ok(style("color", { op: "colourIs", colour }))).toBe(true);
      for (const colour of [{ hex: "#16a" }, { hex: "#16a34a80" }, { hex: "16a34a" }, { hex: "rgb(22,163,74)" }, { family: "Green" }, { family: "dark green" }, { family: "g" }, { hex: "#16a34a", family: "green" }, {}]) {
        expect(ok(style("color", { op: "colourIs", colour })), JSON.stringify(colour)).toBe(false);
      }
    });
    it("refuses an unknown op and an extra key", () => {
      expect(ok(style("color", { op: "looksGreen" }))).toBe(false);
      expect(ok(style("color", { op: "colourIs", colour: { family: "green" }, tolerance: 50 }))).toBe(false);
      expect(ok({ ...style("color", { op: "colourIs", colour: { family: "green" } }), tolerance: 50 })).toBe(false);
    });
  });

  describe("layout", () => {
    const layout = (test: unknown) => ({ kind: "layout", by, test });
    it("takes every relation, edge, size and the hit test", () => {
      for (const op of PAGE_LAYOUT_RELATIONS) expect(ok(layout({ op, of: other })), op).toBe(true);
      for (const edge of PAGE_LAYOUT_EDGES) expect(ok(layout({ op: "alignedWith", of: other, edge })), edge).toBe(true);
      for (const op of PAGE_LAYOUT_SIZES) expect(ok(layout({ op, px: 320 })), op).toBe(true);
      expect(ok(layout({ op: "inViewportHalf", half: "right" }))).toBe(true);
      expect(ok(layout({ op: "inViewportHalf", half: "left" }))).toBe(true);
      expect(ok(layout({ op: "notCovered" }))).toBe(true);
    });
    it("refuses a relation with no other element, a size with no px, a negative px, an unknown edge or half, and an extra key", () => {
      for (const test of [
        { op: "rightOf" }, { op: "widthAtMost" }, { op: "widthAtMost", px: -1 }, { op: "widthAtMost", px: 10_001 }, { op: "alignedWith", of: other }, { op: "alignedWith", of: other, edge: "baseline" },
        { op: "inViewportHalf", half: "top" }, { op: "notCovered", of: other }, { op: "rightOf", of: other, px: 3 }, { op: "nextTo", of: other },
      ]) expect(ok(layout(test)), JSON.stringify(test)).toBe(false);
    });
  });

  it("fits: with or without named elements (one to five)", () => {
    expect(ok({ kind: "fits" })).toBe(true);
    expect(ok({ kind: "fits", inside: [by, other] })).toBe(true);
    expect(ok({ kind: "fits", inside: [] })).toBe(false);
    expect(ok({ kind: "fits", inside: Array.from({ length: 6 }, () => other) })).toBe(false);
    expect(ok({ kind: "fits", by })).toBe(false);
  });

  it("state: every element state with a boolean, and urlIs with an own-origin path", () => {
    for (const op of PAGE_ELEMENT_STATES) {
      expect(ok({ kind: "state", test: { op, by, value: true } }), op).toBe(true);
      expect(ok({ kind: "state", test: { op, by, value: false } }), op).toBe(true);
      expect(ok({ kind: "state", test: { op, by } }), op).toBe(false);
      expect(ok({ kind: "state", test: { op, value: true } }), op).toBe(false);
    }
    expect(ok({ kind: "state", test: { op: "urlIs", path: "/orders/7" } })).toBe(true);
    for (const path of ["https://evil.example/orders", "//evil.example", "orders", ""]) expect(ok({ kind: "state", test: { op: "urlIs", path } }), path).toBe(false);
    expect(ok({ kind: "state", test: { op: "urlIs", path: "/orders", by } })).toBe(false);
  });

  it("accessible: name, role, contrast 1 to 21, target size, and an axe rule from the fixed list", () => {
    expect(ok({ kind: "accessible", test: { op: "hasName", by, name: "Close" } })).toBe(true);
    expect(ok({ kind: "accessible", test: { op: "hasRole", by, role: "button" } })).toBe(true);
    expect(ok({ kind: "accessible", test: { op: "contrastAtLeast", by, ratio: 4.5 } })).toBe(true);
    expect(ok({ kind: "accessible", test: { op: "targetAtLeast", by, px: 24 } })).toBe(true);
    for (const rule of PAGE_AXE_RULES) expect(ok({ kind: "accessible", test: { op: "axeRulePasses", rule } }), rule).toBe(true);
    expect(ok({ kind: "accessible", test: { op: "axeRulePasses", rule: "button-name", within: by } })).toBe(true);
    for (const test of [
      { op: "hasRole", by, role: "badge" }, { op: "contrastAtLeast", by, ratio: 0.9 }, { op: "contrastAtLeast", by, ratio: 22 }, { op: "targetAtLeast", by, px: 0 }, { op: "axeRulePasses", rule: "region" },
      { op: "axeRulePasses", rule: "custom-rule" }, { op: "axeRulePasses" }, { op: "hasName", by }, { op: "isAccessible", by },
    ]) expect(ok({ kind: "accessible", test }), JSON.stringify(test)).toBe(false);
  });

  it("focusTrap: a dialog, an opener and 2 to 20 tabs", () => {
    expect(ok({ kind: "focusTrap", dialog: { role: "dialog", name: "Filters" }, opener: { role: "button", name: "Open filters" }, tabs: 6 })).toBe(true);
    for (const tabs of [1, 21, 2.5]) expect(ok({ kind: "focusTrap", dialog: by, opener: by, tabs }), String(tabs)).toBe(false);
    expect(ok({ kind: "focusTrap", dialog: by, tabs: 4 })).toBe(false);
  });
});

describe("checks and limits", () => {
  it("takes a full check: page, screen size, steps and up to five expectations", () => {
    const full = check({
      viewport: { preset: "phone" }, steps: [{ do: "click", target: { role: "button", name: "Open filters" } }, { do: "press", key: "Tab", times: 2 }],
      expect: [{ kind: "visible", by: { role: "dialog", name: "Filters" } }, { kind: "fits" }, { kind: "state", test: { op: "focusWithin", by: { role: "dialog", name: "Filters" }, value: true } }],
    });
    expect(PageMeasureCheckSchema.safeParse(full).success).toBe(true);
  });
  it("refuses a bad id, no proves, an off-origin route, an empty or long expect, an empty or long steps list, and an unknown key", () => {
    for (const bad of [
      check({ id: "pc1" }), check({ id: "pm0" }), check({ id: "pm100" }), check({ proves: [] }), check({ route: "https://x.example/" }), check({ expect: [] }),
      check({ expect: Array.from({ length: 6 }, () => ({ kind: "visible", by })) }), check({ steps: [] }), check({ steps: Array.from({ length: PAGE_MEASURE_STEPS_MAX + 1 }, () => ({ do: "click", target: by })) }),
      check({ selector: "#x" }), check({ viewport: { preset: "phone", width: 375 } }),
    ]) expect(PageMeasureCheckSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("holds each id once, at most ten checks, twenty expectations, five pages and four screen sizes", () => {
    const many = (count: number, make: (index: number) => Record<string, unknown>) => Array.from({ length: count }, (_, index) => make(index));
    expect(PageMeasureChecksSchema.safeParse([check(), check()]).success).toBe(false);
    expect(PageMeasureChecksSchema.safeParse(many(PAGE_MEASURE_CHECKS_MAX + 1, (index) => check({ id: `pm${String(index + 1)}` }))).success).toBe(false);
    const five = Array.from({ length: 5 }, () => ({ kind: "visible", by }));
    expect(PageMeasureChecksSchema.safeParse(many(4, (index) => check({ id: `pm${String(index + 1)}`, expect: five }))).success).toBe(true);
    expect(PageMeasureChecksSchema.safeParse(many(5, (index) => check({ id: `pm${String(index + 1)}`, expect: five }))).success).toBe(5 * 5 <= PAGE_MEASURE_ASSERTIONS_MAX);
    expect(PageMeasureChecksSchema.safeParse(many(6, (index) => check({ id: `pm${String(index + 1)}`, route: `/p${String(index)}` }))).success).toBe(false);
    expect(PageMeasureChecksSchema.safeParse(many(4, (index) => check({ id: `pm${String(index + 1)}`, viewport: { width: 300 + index } }))).success).toBe(true);
    expect(PageMeasureChecksSchema.safeParse(many(5, (index) => check({ id: `pm${String(index + 1)}`, viewport: { width: 300 + index } }))).success).toBe(false);
    expect(PageMeasureChecksSchema.safeParse([]).success).toBe(false);
  });
  it("flattens a plan's checks into assertions with their own ids, page, screen size and steps", () => {
    const checks = PageMeasureChecksSchema.parse([check({ viewport: { preset: "phone" }, steps: [{ do: "click", target: by }], expect: [{ kind: "visible", by }, { kind: "fits" }] }), check({ id: "pm2", route: "/a" })]);
    expect(pageMeasureAssertionsOf(checks).map((assertion) => [assertion.id, assertion.route, assertion.viewport, assertion.steps.length, assertion.expectation.kind])).toEqual([
      ["pm1.1", "/orders", { preset: "phone" }, 1, "visible"], ["pm1.2", "/orders", { preset: "phone" }, 1, "fits"], ["pm2.1", "/a", undefined, 0, "visible"],
    ]);
  });
  it("is a separate member from rung 2: a measure check is not a page check and the other way round", () => {
    expect(PageCheckSchema.safeParse({ id: "pc1", proves: ["R1"], route: "/", expect: [{ kind: "style", by, property: "color", test: { op: "colourIs", colour: { family: "red" } } }] }).success).toBe(false);
    expect(PageMeasureCheckSchema.safeParse({ id: "pc1", proves: ["R1"], route: "/", expect: [{ kind: "visible", by }] }).success).toBe(false);
    expect(PAGE_MEASURES_FEATURE).toBe("task.browserEvidenceMeasures.v1");
  });
});

describe("policy terms a check names are checked against the policy, never assumed", () => {
  const styled = (family: string): PageMeasureExpectation => ({ kind: "style", by, property: "background-color", test: { op: "colourIs", colour: { family } } });
  it("names an unknown family or screen size; a known word or alias has no issue", () => {
    const checks = [check({ expect: [styled("green")] }), check({ expect: [styled("teal")], viewport: { preset: "tablet" } }), check({ expect: [styled("mauve")] }), check({ viewport: { preset: "watch" } })].map((value) => PageMeasureCheckSchema.parse(value));
    expect(checks.map((value) => pageMeasureCheckPolicyIssues(value, DEFAULT_PAGE_MEASURE_POLICY).length)).toEqual([0, 0, 1, 1]);
  });
  it("finds the widths a requirement names, and flags a width check no linked requirement names", () => {
    expect(pageWidthsNamedIn("No sideways scrolling at 414 px, nor 1024px wide; not 12px or 99999px or 3.5px")).toEqual([414, 1024]);
    const checks = [check({ viewport: { width: 414 } }), check({ id: "pm2", viewport: { width: 600 } }), check({ id: "pm3", viewport: { preset: "phone" } })].map((value) => PageMeasureCheckSchema.parse(value));
    expect(pageMeasureChecksWithUnnamedWidth(checks, [{ claimId: "R1", text: "The table fits at 414 px" }])).toEqual(["pm2"]);
  });
});

describe("measured values and the old-and-new comparison shape", () => {
  const colour = { r: 22, g: 163, b: 74, alpha: 1 };
  const box = { x: 0, y: 0, width: 10, height: 10 };
  it("takes each typed read", () => {
    for (const value of [
      { type: "absent", what: "element" }, { type: "absent", what: "page" }, { type: "absent", what: "step_target" }, { type: "flag", value: true }, { type: "colour", colour }, { type: "colourPair", subject: colour, other: colour },
      { type: "contrast", foreground: colour, background: colour }, { type: "number", value: 16 }, { type: "keyword", value: "uppercase" }, { type: "keyword", value: "other" },
      { type: "boxes", subject: box, viewport: { width: 375, height: 812 } }, { type: "boxes", subject: box, other: box, viewport: { width: 375, height: 812 } },
      { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box, null] }, { type: "axe", violations: 0, incomplete: 0 }, { type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true },
    ]) expect(PageMeasuredValueSchema.safeParse(value).success, JSON.stringify(value)).toBe(true);
  });
  it("refuses page text, non-finite numbers, channels out of range, a negative size and an unknown type", () => {
    for (const value of [
      { type: "text", value: "SHIPPED" }, { type: "keyword", value: "Order 7 is SHIPPED" }, { type: "number", value: Number.NaN }, { type: "number", value: Number.POSITIVE_INFINITY }, { type: "colour", colour: { ...colour, r: 256 } },
      { type: "colour", colour: { ...colour, alpha: 1.5 } }, { type: "colour", colour: { r: 1, g: 2, b: 3 } }, { type: "boxes", subject: { ...box, width: -1 }, viewport: { width: 375, height: 812 } },
      { type: "axe", violations: -1, incomplete: 0 }, { type: "axe", violations: 0.5, incomplete: 0 }, { type: "flag", value: "yes" }, { type: "flag", value: true, note: "Order 7" },
    ]) expect(PageMeasuredValueSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
  });
  it("an outcome holds both sides at one screen size; a verdict side needs at least one read and a couldn't-check side a fixed reason", () => {
    const side = { result: "pass", reads: [{ type: "flag", value: true }, { type: "flag", value: true }] };
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pm1.1", viewport: { width: 375, height: 812 }, before: { result: "fail", reads: [{ type: "absent", what: "element" }] }, after: side, canary: "caught" }).success).toBe(true);
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pm1.1", viewport: { width: 375, height: 812 }, before: { result: "pass", reads: [] }, after: side }).success).toBe(false);
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pm1.1", viewport: { width: 375, height: 812 }, before: { result: "could_not_check", reason: "it looked odd" }, after: side }).success).toBe(false);
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pc1.1", viewport: { width: 375, height: 812 }, before: side, after: side }).success).toBe(false);
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pm1.1", before: side, after: side }).success).toBe(false);
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pm1.1", viewport: { width: 375, height: 812 }, before: side, after: side, canary: "maybe" }).success).toBe(false);
    expect(PageMeasureOutcomeSchema.safeParse({ id: "pm1.1", viewport: { width: 375, height: 812 }, before: { ...side, verdict: "pass" }, after: side }).success).toBe(false);
  });
  it("a run names its policy and holds each assertion once", () => {
    const outcome = { id: "pm1.1", viewport: { width: 1280, height: 720 }, before: { result: "could_not_check", reason: "not_run" }, after: { result: "could_not_check", reason: "not_run" } };
    expect(PageMeasureRunSchema.safeParse({ schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [outcome] }).success).toBe(true);
    expect(PageMeasureRunSchema.safeParse({ schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [outcome, outcome] }).success).toBe(false);
    expect(PageMeasureRunSchema.safeParse({ schemaVersion: "page-measure-run/v1", outcomes: [outcome] }).success).toBe(false);
  });
});

describe("signed-in measure checks (shape only)", () => {
  it("is a role plus a measure check, ids sm1 to sm9, and is not accepted as a live signed-in check", () => {
    const value = { id: "sm1", role: "admin", proves: ["R1"], route: "/admin", viewport: { preset: "phone" }, expect: [{ kind: "fits" }] };
    expect(SignedInMeasureCheckSchema.safeParse(value).success).toBe(true);
    expect(SignedInMeasureCheckSchema.safeParse({ ...value, role: "owner" }).success).toBe(false);
    expect(SignedInMeasureCheckSchema.safeParse({ ...value, id: "sc1" }).success).toBe(false);
    expect(SignedInMeasureChecksSchema.safeParse([value, value]).success).toBe(false);
    expect(SignedInChecksSchema.safeParse([{ ...value, id: "sc1" }]).success).toBe(false);
  });
});
