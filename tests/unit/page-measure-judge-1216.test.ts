// BV1 (DEEP-DIVE-BROWSER-VERIFICATION 6.1, 6.2, 7): the comparators. Each expectation is judged from the values the executor measured, under one policy; the executor's own pass or fail is recomputed, never trusted.
// For every op: a clear pass, a clear fail, the band between them ("couldn't check"), a read of the wrong type, something absent, and the edge cases from section 7's risk table (transparent and translucent colours, empty
// boxes, hidden twins, unstable reads, a reported result that disagrees with its reads). The last block sweeps every expectation kind against every read type and asserts no read of the wrong type ever passes.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_JUDGE_COULD_NOT_CHECK, PageMeasureExpectationSchema, PageMeasurePolicySchema, judgePageMeasure, judgePageMeasureSide, pageThresholdJudgement, type PageBox, type PageMeasureExpectation,
  type PageMeasurePolicy, type PageMeasuredValue,
} from "@agentx/contracts";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const by = { role: "status", name: "Order 7" } as const;
const other = { text: "Cancelled" } as const;
const expectation = (value: unknown): PageMeasureExpectation => PageMeasureExpectationSchema.parse(value);
const verdict = (value: unknown, measured: PageMeasuredValue, using: PageMeasurePolicy = policy) => {
  const judged = judgePageMeasure(expectation(value), measured, using);
  return judged.verdict === "could_not_check" ? `couldnt:${judged.reason}` : judged.verdict;
};
const rgb = (r: number, g: number, b: number, alpha = 1) => ({ r, g, b, alpha });
const colour = (r: number, g: number, b: number, alpha = 1): PageMeasuredValue => ({ type: "colour", colour: rgb(r, g, b, alpha) });
const absent: PageMeasuredValue = { type: "absent", what: "element" };
const box = (x: number, y: number, width: number, height: number): PageBox => ({ x, y, width, height });
const boxes = (subject: PageBox, otherBox?: PageBox, width = 1280): PageMeasuredValue => ({ type: "boxes", subject, ...(otherBox === undefined ? {} : { other: otherBox }), viewport: { width, height: 720 } });
const withBands = (bands: Partial<PageMeasurePolicy["bands"]>): PageMeasurePolicy => PageMeasurePolicySchema.parse({ ...policy, id: "page-measure-policy/test", bands: { ...policy.bands, ...bands } });

describe("the threshold with a band", () => {
  it("passes at or over the line, fails past the band, and is couldn't check between or on bad input", () => {
    expect(pageThresholdJudgement(0, 2)).toEqual({ verdict: "pass" });
    expect(pageThresholdJudgement(5, 2)).toEqual({ verdict: "pass" });
    expect(pageThresholdJudgement(-0.0001, 0)).toEqual({ verdict: "fail" });
    expect(pageThresholdJudgement(-2, 2)).toEqual({ verdict: "could_not_check", reason: "within_band" });
    expect(pageThresholdJudgement(-2.0001, 2)).toEqual({ verdict: "fail" });
    for (const [margin, band] of [[Number.NaN, 1], [1, Number.NaN], [Number.POSITIVE_INFINITY, 1], [1, -1]]) expect(pageThresholdJudgement(margin!, band!).verdict).toBe("could_not_check");
  });
  it("a wider band never turns a fail into a pass (only into couldn't check)", () => {
    for (let margin = -10; margin <= 10; margin += 0.5) {
      const narrow = pageThresholdJudgement(margin, 0).verdict;
      for (const band of [0.5, 1, 3, 8]) {
        const wide = pageThresholdJudgement(margin, band).verdict;
        if (narrow === "fail") expect(wide).not.toBe("pass");
        if (narrow === "pass") expect(wide).toBe("pass");
      }
    }
  });
});

describe("visible, hidden, text", () => {
  it("visible and text pass on a true flag and fail on false or absent; hidden is the reverse", () => {
    expect(verdict({ kind: "visible", by }, { type: "flag", value: true })).toBe("pass");
    expect(verdict({ kind: "visible", by }, { type: "flag", value: false })).toBe("fail");
    expect(verdict({ kind: "visible", by }, absent)).toBe("fail");
    expect(verdict({ kind: "visible", by }, { type: "absent", what: "page" })).toBe("fail");
    expect(verdict({ kind: "text", by, equals: "SHIPPED" }, { type: "flag", value: true })).toBe("pass");
    expect(verdict({ kind: "text", by, equals: "SHIPPED" }, absent)).toBe("fail");
    expect(verdict({ kind: "hidden", by }, absent)).toBe("pass");
    expect(verdict({ kind: "hidden", by }, { type: "flag", value: false })).toBe("pass");
    expect(verdict({ kind: "hidden", by }, { type: "flag", value: true })).toBe("fail");
  });
});

describe("style: colour", () => {
  const family = (word: string) => ({ kind: "style", by, property: "background-color", test: { op: "colourIs", colour: { family: word } } });
  const exact = (value: string) => ({ kind: "style", by, property: "background-color", test: { op: "colourIs", colour: { hex: value } } });

  it("a family: its own family passes, another fails, an unknown word, a border colour and a translucent colour are couldn't check", () => {
    expect(verdict(family("green"), colour(22, 163, 74))).toBe("pass");
    expect(verdict(family("teal"), colour(13, 148, 136))).toBe("pass");
    expect(verdict(family("green"), colour(220, 38, 38))).toBe("fail");
    expect(verdict(family("mauve"), colour(22, 163, 74))).toBe("couldnt:unknown_family");
    expect(verdict(family("slate"), colour(22, 163, 74))).toBe("couldnt:unknown_family");
    expect(verdict(family("blue"), colour(100, 116, 139))).toBe("couldnt:between_neutral_and_colour");
    expect(verdict(family("green"), colour(22, 163, 74, 0.5))).toBe("couldnt:not_opaque");
  });
  it("no colour at all (transparent: the base without the change) is a failure, so the old page can be the witness", () => {
    expect(verdict(family("green"), colour(0, 0, 0, 0))).toBe("fail");
    expect(verdict(exact("#16a34a"), colour(0, 0, 0, 0))).toBe("fail");
  });
  it("an exact value: within the tolerance passes, the band is couldn't check, beyond is a failure", () => {
    expect(verdict(exact("#16a34a"), colour(22, 163, 74))).toBe("pass");
    expect(verdict(exact("#16a34a"), colour(23, 163, 74))).toBe("pass");
    expect(verdict(exact("#16a34a"), colour(34, 197, 94))).toBe("fail");
    expect(verdict(exact("#16a34a"), colour(220, 38, 38))).toBe("fail");
    const tight = withBands({ colourExactTolerance: 0, colourBand: 9 });
    expect(verdict(exact("#16a34a"), colour(23, 163, 74), tight)).toBe("couldnt:within_band");
    expect(verdict(exact("#16a34a"), colour(22, 163, 74), tight)).toBe("pass");
  });
  it("differs from another element: far apart passes, the same fails, both unpainted fails, one unpainted or translucent is couldn't check", () => {
    const differs = { kind: "style", by, property: "background-color", test: { op: "colourDiffersFrom", from: other } };
    expect(verdict(differs, { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(220, 38, 38) })).toBe("pass");
    expect(verdict(differs, { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(22, 163, 74) })).toBe("fail");
    expect(verdict(differs, { type: "colourPair", subject: rgb(0, 0, 0, 0), other: rgb(0, 0, 0, 0) })).toBe("fail");
    expect(verdict(differs, { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(0, 0, 0, 0) })).toBe("couldnt:not_opaque");
    expect(verdict(differs, { type: "colourPair", subject: rgb(22, 163, 74, 0.4), other: rgb(220, 38, 38) })).toBe("couldnt:not_opaque");
    // 10 units apart is the default floor; a pair just under it is in the band.
    expect(verdict(differs, { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(34, 180, 90) }, withBands({ colourMinDifference: 10, colourBand: 9 }))).toBe("couldnt:within_band");
  });
  it("a colour op given a non-colour read is couldn't check", () => {
    expect(verdict(family("green"), { type: "number", value: 1 })).toBe("couldnt:wrong_measure_type");
    expect(verdict(family("green"), { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(22, 163, 74) })).toBe("couldnt:wrong_measure_type");
  });
});

describe("style: numbers and keywords", () => {
  it("atLeast and atMost are inclusive; the band sits on the failing side", () => {
    const bold = { kind: "style", by, property: "font-weight", test: { op: "atLeast", value: 600 } };
    expect(verdict(bold, { type: "number", value: 600 })).toBe("pass");
    expect(verdict(bold, { type: "number", value: 700 })).toBe("pass");
    expect(verdict(bold, { type: "number", value: 400 })).toBe("fail");
    expect(verdict(bold, { type: "number", value: 590 }, withBands({ numberBand: 16 }))).toBe("couldnt:within_band");
    const small = { kind: "style", by, property: "font-size", test: { op: "atMost", value: 14 } };
    expect(verdict(small, { type: "number", value: 14 })).toBe("pass");
    expect(verdict(small, { type: "number", value: 14.01 })).toBe("fail");
    expect(verdict(small, absent)).toBe("fail");
  });
  it("equalsKeyword: the keyword passes, another or `other` fails, a value outside the property's list is couldn't check", () => {
    const upper = { kind: "style", by, property: "text-transform", test: { op: "equalsKeyword", keyword: "uppercase" } };
    expect(verdict(upper, { type: "keyword", value: "uppercase" })).toBe("pass");
    expect(verdict(upper, { type: "keyword", value: "none" })).toBe("fail");
    expect(verdict(upper, { type: "keyword", value: "other" })).toBe("fail");
    expect(verdict(upper, { type: "keyword", value: "flex" })).toBe("couldnt:unknown_value");
    expect(verdict(upper, { type: "number", value: 1 })).toBe("couldnt:wrong_measure_type");
  });
});

describe("layout", () => {
  const rel = (op: string) => ({ kind: "layout", by, test: { op, of: other } });
  const list = box(0, 0, 600, 400);
  it("rightOf, leftOf, below, above, inside, noOverlap: pass, fail, touching and band", () => {
    expect(verdict(rel("rightOf"), boxes(box(700, 0, 300, 400), list))).toBe("pass");
    expect(verdict(rel("rightOf"), boxes(box(600, 0, 300, 400), list))).toBe("pass");
    expect(verdict(rel("rightOf"), boxes(box(599.5, 0, 300, 400), list))).toBe("couldnt:within_band");
    expect(verdict(rel("rightOf"), boxes(box(100, 0, 300, 400), list))).toBe("fail");
    expect(verdict(rel("leftOf"), boxes(box(0, 0, 300, 400), box(400, 0, 100, 100)))).toBe("pass");
    expect(verdict(rel("leftOf"), boxes(box(700, 0, 300, 400), list))).toBe("fail");
    expect(verdict(rel("below"), boxes(box(0, 500, 10, 10), list))).toBe("pass");
    expect(verdict(rel("below"), boxes(box(0, 100, 10, 10), list))).toBe("fail");
    expect(verdict(rel("above"), boxes(box(0, 0, 10, 10), box(0, 50, 10, 10)))).toBe("pass");
    expect(verdict(rel("above"), boxes(box(0, 100, 10, 10), box(0, 50, 10, 10)))).toBe("fail");
    expect(verdict(rel("inside"), boxes(box(10, 10, 100, 100), list))).toBe("pass");
    expect(verdict(rel("inside"), boxes(box(550, 10, 100, 100), list))).toBe("fail");
    expect(verdict(rel("noOverlap"), boxes(box(600, 0, 10, 10), list))).toBe("pass");
    expect(verdict(rel("noOverlap"), boxes(box(500, 0, 200, 200), list))).toBe("fail");
    expect(verdict(rel("noOverlap"), boxes(box(599.5, 0, 10, 10), list))).toBe("couldnt:within_band");
  });
  it("a relation with no second box is the wrong read; an empty box is couldn't check (a hidden twin is never measured as there)", () => {
    expect(verdict(rel("rightOf"), boxes(box(700, 0, 300, 400)))).toBe("couldnt:wrong_measure_type");
    expect(verdict(rel("rightOf"), boxes(box(700, 0, 0, 400), list))).toBe("couldnt:empty_box");
    expect(verdict(rel("rightOf"), boxes(box(700, 0, 300, 400), box(0, 0, 0, 0)))).toBe("couldnt:empty_box");
    expect(verdict(rel("rightOf"), absent)).toBe("fail");
  });
  it("alignedWith each edge, within the tolerance", () => {
    const aligned = (edge: string) => ({ kind: "layout", by, test: { op: "alignedWith", of: other, edge } });
    expect(verdict(aligned("left"), boxes(box(10, 0, 50, 10), box(10, 100, 80, 10)))).toBe("pass");
    expect(verdict(aligned("left"), boxes(box(11, 0, 50, 10), box(10, 100, 80, 10)))).toBe("pass");
    expect(verdict(aligned("left"), boxes(box(12, 0, 50, 10), box(10, 100, 80, 10)))).toBe("couldnt:within_band");
    expect(verdict(aligned("left"), boxes(box(40, 0, 50, 10), box(10, 100, 80, 10)))).toBe("fail");
    expect(verdict(aligned("right"), boxes(box(40, 0, 50, 10), box(10, 100, 80, 10)))).toBe("pass");
    expect(verdict(aligned("centreX"), boxes(box(25, 0, 50, 10), box(0, 100, 100, 10)))).toBe("pass");
    expect(verdict(aligned("top"), boxes(box(0, 5, 10, 10), box(50, 5, 10, 30)))).toBe("pass");
    expect(verdict(aligned("bottom"), boxes(box(0, 5, 10, 10), box(50, 5, 10, 30)))).toBe("fail");
    expect(verdict(aligned("centreY"), boxes(box(0, 10, 10, 10), box(50, 0, 10, 30)))).toBe("pass");
  });
  it("inViewportHalf reads the centre against the screen's middle; on the middle line it is couldn't check", () => {
    const half = (side: string) => ({ kind: "layout", by, test: { op: "inViewportHalf", half: side } });
    expect(verdict(half("right"), boxes(box(900, 0, 300, 100), undefined, 1280))).toBe("pass");
    expect(verdict(half("right"), boxes(box(0, 0, 300, 100), undefined, 1280))).toBe("fail");
    expect(verdict(half("left"), boxes(box(0, 0, 300, 100), undefined, 1280))).toBe("pass");
    expect(verdict(half("right"), boxes(box(540, 0, 200, 100), undefined, 1280))).toBe("couldnt:within_band");
    expect(verdict(half("right"), boxes(box(640, 0, 0.5, 100), undefined, 1280))).toBe("couldnt:within_band");
    expect(verdict(half("right"), boxes(box(900, 0, 0, 100), undefined, 1280))).toBe("couldnt:empty_box");
    expect(verdict(half("right"), boxes(box(900, 0, 300, 100), undefined, 375))).toBe("pass");
  });
  it("widths and heights", () => {
    expect(verdict({ kind: "layout", by, test: { op: "widthAtMost", px: 375 } }, boxes(box(0, 0, 375, 10)))).toBe("pass");
    expect(verdict({ kind: "layout", by, test: { op: "widthAtMost", px: 375 } }, boxes(box(0, 0, 400, 10)))).toBe("fail");
    expect(verdict({ kind: "layout", by, test: { op: "widthAtLeast", px: 44 } }, boxes(box(0, 0, 43.5, 10)))).toBe("couldnt:within_band");
    expect(verdict({ kind: "layout", by, test: { op: "heightAtLeast", px: 44 } }, boxes(box(0, 0, 10, 48)))).toBe("pass");
    expect(verdict({ kind: "layout", by, test: { op: "heightAtMost", px: 44 } }, boxes(box(0, 0, 10, 48)))).toBe("fail");
    // An empty box meets an "at most" for free: never a pass. An "at least" on it is a real failure.
    expect(verdict({ kind: "layout", by, test: { op: "widthAtMost", px: 375 } }, boxes(box(0, 0, 0, 10)))).toBe("couldnt:empty_box");
    expect(verdict({ kind: "layout", by, test: { op: "heightAtMost", px: 44 } }, boxes(box(0, 0, 10, 0)))).toBe("couldnt:empty_box");
    expect(verdict({ kind: "layout", by, test: { op: "widthAtLeast", px: 44 } }, boxes(box(0, 0, 0, 10)))).toBe("fail");
  });
  it("notCovered reads the hit test's flag", () => {
    expect(verdict({ kind: "layout", by, test: { op: "notCovered" } }, { type: "flag", value: true })).toBe("pass");
    expect(verdict({ kind: "layout", by, test: { op: "notCovered" } }, { type: "flag", value: false })).toBe("fail");
    expect(verdict({ kind: "layout", by, test: { op: "notCovered" } }, boxes(box(0, 0, 1, 1)))).toBe("couldnt:wrong_measure_type");
  });
});

describe("fits", () => {
  it("no sideways scroll passes, any overflow fails; named elements must sit across the screen; an element not there fails", () => {
    expect(verdict({ kind: "fits" }, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [] })).toBe("pass");
    expect(verdict({ kind: "fits" }, { type: "overflow", scrollWidth: 376, clientWidth: 375, inside: [] })).toBe("fail");
    expect(verdict({ kind: "fits" }, { type: "overflow", scrollWidth: 380, clientWidth: 375, inside: [] }, withBands({ fitsBandPx: 8 }))).toBe("couldnt:within_band");
    const named = { kind: "fits", inside: [by, other] };
    expect(verdict(named, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(0, 0, 375, 10), box(10, 20, 100, 10)] })).toBe("pass");
    expect(verdict(named, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(0, 0, 400, 10), box(10, 20, 100, 10)] })).toBe("fail");
    expect(verdict(named, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(-5, 0, 100, 10), box(10, 20, 100, 10)] })).toBe("fail");
    expect(verdict(named, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(0, 0, 100, 10), null] })).toBe("fail");
  });
  it("reads clientWidth, not the screen width: a 15px scrollbar does not hide an overflow", () => {
    expect(verdict({ kind: "fits", inside: [by] }, { type: "overflow", scrollWidth: 360, clientWidth: 360, inside: [box(0, 0, 370, 10)] })).toBe("fail");
  });
  it("overflow: hidden cuts a column off without a scroll: the named column outside the screen still fails", () => {
    expect(verdict({ kind: "fits", inside: [other] }, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(380, 0, 80, 10)] })).toBe("fail");
  });
  it("a read for a different number of named elements is couldn't check", () => {
    expect(verdict({ kind: "fits", inside: [by, other] }, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(0, 0, 10, 10)] })).toBe("couldnt:inside_count_mismatch");
    expect(verdict({ kind: "fits" }, { type: "overflow", scrollWidth: 375, clientWidth: 375, inside: [box(0, 0, 10, 10)] })).toBe("couldnt:inside_count_mismatch");
  });
});

describe("state", () => {
  it("compares the element's state to the asked value, both ways", () => {
    expect(verdict({ kind: "state", test: { op: "expanded", by, value: true } }, { type: "flag", value: true })).toBe("pass");
    expect(verdict({ kind: "state", test: { op: "expanded", by, value: true } }, { type: "flag", value: false })).toBe("fail");
    expect(verdict({ kind: "state", test: { op: "disabled", by, value: false } }, { type: "flag", value: false })).toBe("pass");
    expect(verdict({ kind: "state", test: { op: "disabled", by, value: false } }, { type: "flag", value: true })).toBe("fail");
    expect(verdict({ kind: "state", test: { op: "disabled", by, value: false } }, absent)).toBe("fail");
    expect(verdict({ kind: "state", test: { op: "urlIs", path: "/orders/7" } }, { type: "flag", value: true })).toBe("pass");
    expect(verdict({ kind: "state", test: { op: "urlIs", path: "/orders/7" } }, { type: "flag", value: false })).toBe("fail");
  });
});

describe("accessible", () => {
  it("contrast uses the WCAG formula with no rounding: 4.48 against 4.5 fails, 4.54 passes", () => {
    const aa = { kind: "accessible", test: { op: "contrastAtLeast", by, ratio: 4.5 } };
    expect(verdict(aa, { type: "contrast", foreground: rgb(0x77, 0x77, 0x77), background: rgb(255, 255, 255) })).toBe("fail");
    expect(verdict(aa, { type: "contrast", foreground: rgb(0x76, 0x76, 0x76), background: rgb(255, 255, 255) })).toBe("pass");
    expect(verdict(aa, { type: "contrast", foreground: rgb(0, 0, 0), background: rgb(0, 0, 0, 0) })).toBe("couldnt:not_opaque");
    expect(verdict(aa, { type: "contrast", foreground: rgb(0, 0, 0, 0.6), background: rgb(255, 255, 255) })).toBe("couldnt:not_opaque");
  });
  it("target size reads the smaller side of the box", () => {
    expect(verdict({ kind: "accessible", test: { op: "targetAtLeast", by, px: 24 } }, boxes(box(0, 0, 24, 40)))).toBe("pass");
    expect(verdict({ kind: "accessible", test: { op: "targetAtLeast", by, px: 24 } }, boxes(box(0, 0, 40, 16)))).toBe("fail");
  });
  it("axe: a violation fails, an incomplete result is couldn't check, none passes", () => {
    const rule = { kind: "accessible", test: { op: "axeRulePasses", rule: "button-name" } };
    expect(verdict(rule, { type: "axe", violations: 0, incomplete: 0 })).toBe("pass");
    expect(verdict(rule, { type: "axe", violations: 1, incomplete: 0 })).toBe("fail");
    expect(verdict(rule, { type: "axe", violations: 1, incomplete: 3 })).toBe("fail");
    expect(verdict(rule, { type: "axe", violations: 0, incomplete: 1 })).toBe("couldnt:axe_incomplete");
  });
  it("name and role read the flag", () => {
    expect(verdict({ kind: "accessible", test: { op: "hasName", by, name: "Close" } }, { type: "flag", value: true })).toBe("pass");
    expect(verdict({ kind: "accessible", test: { op: "hasRole", by, role: "button" } }, { type: "flag", value: false })).toBe("fail");
  });
});

describe("focusTrap", () => {
  const trap = { kind: "focusTrap", dialog: { role: "dialog", name: "Filters" }, opener: { role: "button", name: "Open filters" }, tabs: 6 };
  it("passes only when all four parts of the dialog pattern hold", () => {
    const all = { type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true } as const;
    expect(verdict(trap, all)).toBe("pass");
    for (const part of ["stayedInside", "wrapped", "escapeClosed", "focusReturned"] as const) expect(verdict(trap, { ...all, [part]: false }), part).toBe("fail");
    expect(verdict(trap, absent)).toBe("fail");
  });
});

describe("one side: the stable-read rule and the recomputed result", () => {
  const visible = expectation({ kind: "visible", by });
  const flag = (value: boolean): PageMeasuredValue => ({ type: "flag", value });
  it("needs at least the policy's number of reads, all equal", () => {
    expect(judgePageMeasureSide(visible, { result: "pass", reads: [flag(true)] }, policy)).toEqual({ verdict: "could_not_check", reason: "too_few_reads" });
    expect(judgePageMeasureSide(visible, { result: "pass", reads: [flag(true), flag(true)] }, policy)).toEqual({ verdict: "pass" });
    expect(judgePageMeasureSide(visible, { result: "pass", reads: [flag(true), flag(false)] }, policy)).toEqual({ verdict: "could_not_check", reason: "unstable_read" });
    const three = PageMeasurePolicySchema.parse({ ...policy, id: "page-measure-policy/three", stableReads: 3 });
    expect(judgePageMeasureSide(visible, { result: "pass", reads: [flag(true), flag(true)] }, three)).toEqual({ verdict: "could_not_check", reason: "too_few_reads" });
  });
  it("compares reads by value, key order ignored, so a moving box is unstable and a reordered one is not", () => {
    const fits = expectation({ kind: "layout", by, test: { op: "widthAtMost", px: 400 } });
    const first = boxes(box(0, 0, 375, 10));
    const reordered = { viewport: { height: 720, width: 1280 }, subject: { height: 10, width: 375, y: 0, x: 0 }, type: "boxes" } as PageMeasuredValue;
    expect(judgePageMeasureSide(fits, { result: "pass", reads: [first, reordered] }, policy)).toEqual({ verdict: "pass" });
    expect(judgePageMeasureSide(fits, { result: "pass", reads: [first, boxes(box(0, 0, 375.5, 10))] }, policy)).toEqual({ verdict: "could_not_check", reason: "unstable_read" });
  });
  it("a reported result that disagrees with its reads is couldn't check, whichever way it leans", () => {
    expect(judgePageMeasureSide(visible, { result: "pass", reads: [flag(false), flag(false)] }, policy)).toEqual({ verdict: "could_not_check", reason: "result_disagrees" });
    expect(judgePageMeasureSide(visible, { result: "fail", reads: [flag(true), flag(true)] }, policy)).toEqual({ verdict: "could_not_check", reason: "result_disagrees" });
  });
  it("keeps the executor's own couldn't-check reason, and a read that fails the schema is couldn't check", () => {
    expect(judgePageMeasureSide(visible, { result: "could_not_check", reason: "animation_running" }, policy)).toEqual({ verdict: "could_not_check", reason: "animation_running" });
    const nan = { type: "number", value: Number.NaN } as PageMeasuredValue;
    expect(judgePageMeasureSide(expectation({ kind: "style", by, property: "opacity", test: { op: "atLeast", value: 0.5 } }), { result: "pass", reads: [nan, nan] }, policy)).toEqual({ verdict: "could_not_check", reason: "invalid_measure" });
  });
});

describe("no read of the wrong type ever passes (sweep)", () => {
  const expectations = [
    { kind: "visible", by }, { kind: "hidden", by }, { kind: "text", by, equals: "SHIPPED" },
    { kind: "style", by, property: "color", test: { op: "colourIs", colour: { family: "green" } } }, { kind: "style", by, property: "color", test: { op: "colourIs", colour: { hex: "#16a34a" } } },
    { kind: "style", by, property: "color", test: { op: "colourDiffersFrom", from: other } }, { kind: "style", by, property: "font-size", test: { op: "atLeast", value: 1 } },
    { kind: "style", by, property: "font-size", test: { op: "atMost", value: 100 } }, { kind: "style", by, property: "text-transform", test: { op: "equalsKeyword", keyword: "uppercase" } },
    { kind: "layout", by, test: { op: "rightOf", of: other } }, { kind: "layout", by, test: { op: "alignedWith", of: other, edge: "left" } }, { kind: "layout", by, test: { op: "inViewportHalf", half: "right" } },
    { kind: "layout", by, test: { op: "gapAtLeast", side: "rightOf", of: other, px: 1 } }, { kind: "layout", by, test: { op: "gapAtMost", side: "rightOf", of: other, px: 10_000 } },
    { kind: "layout", by, test: { op: "widthAtMost", px: 10_000 } }, { kind: "layout", by, test: { op: "notCovered" } }, { kind: "fits" }, { kind: "state", test: { op: "focused", by, value: true } },
    { kind: "state", test: { op: "urlIs", path: "/" } }, { kind: "accessible", test: { op: "hasName", by, name: "x" } }, { kind: "accessible", test: { op: "contrastAtLeast", by, ratio: 1 } },
    { kind: "accessible", test: { op: "targetAtLeast", by, px: 1 } }, { kind: "accessible", test: { op: "axeRulePasses", rule: "label" } }, { kind: "focusTrap", dialog: by, opener: other, tabs: 2 },
  ].map(expectation);
  // The read that passes each expectation, and every other read type (each set to its most "passing" value).
  const reads: Record<string, PageMeasuredValue> = {
    flag: { type: "flag", value: true }, colour: colour(22, 163, 74), colourPair: { type: "colourPair", subject: rgb(22, 163, 74), other: rgb(220, 38, 38) },
    contrast: { type: "contrast", foreground: rgb(0, 0, 0), background: rgb(255, 255, 255) }, number: { type: "number", value: 50 }, keyword: { type: "keyword", value: "uppercase" },
    boxes: boxes(box(900, 0, 100, 100), box(0, 0, 10, 10)), overflow: { type: "overflow", scrollWidth: 1, clientWidth: 1000, inside: [] }, axe: { type: "axe", violations: 0, incomplete: 0 },
    focusTrap: { type: "focusTrap", stayedInside: true, wrapped: true, escapeClosed: true, focusReturned: true },
  };
  const accepts = (value: PageMeasureExpectation): readonly string[] => {
    switch (value.kind) {
      case "visible": case "hidden": case "text": case "state": return ["flag"];
      case "style": return value.test.op === "colourIs" ? ["colour"] : value.test.op === "colourDiffersFrom" ? ["colourPair"] : value.test.op === "equalsKeyword" ? ["keyword"] : ["number"];
      case "layout": return value.test.op === "notCovered" ? ["flag"] : ["boxes"];
      case "fits": return ["overflow"];
      case "accessible": return value.test.op === "contrastAtLeast" ? ["contrast"] : value.test.op === "axeRulePasses" ? ["axe"] : value.test.op === "targetAtLeast" ? ["boxes"] : ["flag"];
      case "focusTrap": return ["focusTrap"];
    }
  };
  it("each expectation reads its own read type and is couldn't check with every other", () => {
    for (const value of expectations) {
      for (const [type, read] of Object.entries(reads)) {
        const judged = judgePageMeasure(value, read, policy);
        const label = `${JSON.stringify(value)} with ${type}`;
        if (accepts(value).includes(type)) expect(judged, label).not.toEqual({ verdict: "could_not_check", reason: "wrong_measure_type" });
        else expect(judged, label).toEqual({ verdict: "could_not_check", reason: "wrong_measure_type" });
      }
      expect(judgePageMeasure(value, absent, policy).verdict).toBe(value.kind === "hidden" ? "pass" : "fail");
    }
  });
  it("every couldn't-check reason is a fixed code", () => {
    expect(new Set(PAGE_JUDGE_COULD_NOT_CHECK).size).toBe(PAGE_JUDGE_COULD_NOT_CHECK.length);
  });
});
