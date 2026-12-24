// The comparators of typed browser assertions (BV1): one judgement per expectation, from the values the executor MEASURED, under one policy. The proof rule never takes the executor's "pass" or "fail" on its word: it recomputes the
// verdict here from the reads, and a side whose reported result disagrees with the recomputed one reads "couldn't check".
//
// Every comparator has three answers, and the order of the checks inside each is what keeps a false pass out:
//   - a read of the wrong type, a malformed read, a colour that is not opaque, a family border, or a value inside a policy band is "couldn't check";
//   - something that is not there (`absent`) is a failure for every positive expectation and a pass for `hidden`;
//   - pass only when the measured value meets the comparator outright (bands sit on the failing side of every threshold: they never lower the bar).
// Browser-safe and pure.
import { isOpaque, isTransparent, pageColourDistance, pageColourFamilyNamed, pageColourFamilyOf, pageColourOfHex, pageContrastRatio, type PageColour } from "./page-measure-colour.js";
import type { PageMeasurePolicy } from "./page-measure-policy.js";
import {
  PAGE_STYLE_PROPERTIES, PageMeasuredValueSchema, isPageGapTest, type PageBox, type PageGapSide, type PageGapTest, type PageLayoutTest, type PageMeasureCouldNotCheck, type PageMeasureExpectation, type PageMeasureSide, type PageMeasuredValue, type PageStyleValueType,
} from "./page-measures.js";

/** Why a judgement is "couldn't check". Fixed codes; never built from a page's or a check's words. */
export const PAGE_JUDGE_COULD_NOT_CHECK = [
  "wrong_measure_type", "invalid_measure", "within_band", "not_opaque", "family_border", "between_neutral_and_colour", "no_family", "unknown_family", "empty_box", "axe_incomplete", "inside_count_mismatch", "unknown_value",
  "too_few_reads", "unstable_read", "result_disagrees",
  "gap_near_edge", "gap_not_facing",
] as const;
export type PageJudgeCouldNotCheck = (typeof PAGE_JUDGE_COULD_NOT_CHECK)[number];

export type PageJudgement = { verdict: "pass" } | { verdict: "fail" } | { verdict: "could_not_check"; reason: PageJudgeCouldNotCheck };

const PASS: PageJudgement = { verdict: "pass" };
const FAIL: PageJudgement = { verdict: "fail" };
const couldNot = (reason: PageJudgeCouldNotCheck): PageJudgement => ({ verdict: "could_not_check", reason });
const WRONG = couldNot("wrong_measure_type");
const pick = (pass: boolean): PageJudgement => (pass ? PASS : FAIL);

/**
 * A threshold with a band: pass when `margin >= 0`, fail when `margin < -band`, "couldn't check" between. `margin` is how far the measured value is on the passing side of the threshold. Non-finite input is "couldn't check".
 */
export function pageThresholdJudgement(margin: number, band: number): PageJudgement {
  if (!Number.isFinite(margin) || !Number.isFinite(band) || band < 0) return couldNot("invalid_measure");
  if (margin >= 0) return PASS;
  return margin < -band ? FAIL : couldNot("within_band");
}

/** The first failure wins; otherwise the first "couldn't check"; otherwise a pass. For an expectation made of several reads (a `fits` check). */
function allOf(judgements: readonly PageJudgement[]): PageJudgement {
  return judgements.find((judgement) => judgement.verdict === "fail") ?? judgements.find((judgement) => judgement.verdict === "could_not_check") ?? PASS;
}

// ---- flags

function judgeFlag(measured: PageMeasuredValue, wanted: boolean): PageJudgement {
  if (measured.type === "absent") return FAIL;
  return measured.type === "flag" ? pick(measured.value === wanted) : WRONG;
}

// ---- style

type ColourTest = Extract<Extract<PageMeasureExpectation, { kind: "style" }>["test"], { op: "colourIs" | "colourDiffersFrom" }>;

function judgeColourIs(test: Extract<ColourTest, { op: "colourIs" }>, colour: PageColour, policy: PageMeasurePolicy): PageJudgement {
  if (isTransparent(colour)) return FAIL;
  if (!isOpaque(colour)) return couldNot("not_opaque");
  if ("hex" in test.colour) {
    const target = pageColourOfHex(test.colour.hex);
    if (target === undefined) return couldNot("invalid_measure");
    const { colourExactTolerance, colourBand } = policy.bands;
    return pageThresholdJudgement(colourExactTolerance - pageColourDistance(colour, target), colourBand);
  }
  const wanted = pageColourFamilyNamed(test.colour.family, policy.colourFamilies);
  if (wanted === undefined) return couldNot("unknown_family");
  const reading = pageColourFamilyOf(colour, policy.colourFamilies);
  return "family" in reading ? pick(reading.family === wanted) : couldNot(reading.couldNotCheck);
}

function judgeColourDiffers(subject: PageColour, other: PageColour, policy: PageMeasurePolicy): PageJudgement {
  if (isTransparent(subject) && isTransparent(other)) return FAIL;
  if (!isOpaque(subject) || !isOpaque(other)) return couldNot("not_opaque");
  return pageThresholdJudgement(pageColourDistance(subject, other) - policy.bands.colourMinDifference, policy.bands.colourBand);
}

function judgeStyle(expectation: Extract<PageMeasureExpectation, { kind: "style" }>, measured: PageMeasuredValue, policy: PageMeasurePolicy): PageJudgement {
  if (measured.type === "absent") return FAIL;
  const { test } = expectation;
  const spec: PageStyleValueType = PAGE_STYLE_PROPERTIES[expectation.property];
  switch (test.op) {
    case "colourIs": return measured.type === "colour" ? judgeColourIs(test, measured.colour, policy) : WRONG;
    case "colourDiffersFrom": return measured.type === "colourPair" ? judgeColourDiffers(measured.subject, measured.other, policy) : WRONG;
    case "atLeast": return measured.type === "number" ? pageThresholdJudgement(measured.value - test.value, policy.bands.numberBand) : WRONG;
    case "atMost": return measured.type === "number" ? pageThresholdJudgement(test.value - measured.value, policy.bands.numberBand) : WRONG;
    case "equalsKeyword": return judgeKeyword(spec, test.keyword, measured);
  }
}

function judgeKeyword(spec: PageStyleValueType, keyword: string, measured: PageMeasuredValue): PageJudgement {
  if (measured.type !== "keyword") return WRONG;
  if (spec.type !== "keyword" || (measured.value !== "other" && !spec.keywords.includes(measured.value))) return couldNot("unknown_value");
  return pick(measured.value === keyword);
}

// ---- layout

const right = (box: PageBox): number => box.x + box.width;
const bottom = (box: PageBox): number => box.y + box.height;
const isEmpty = (box: PageBox): boolean => box.width <= 0 || box.height <= 0;

const EDGE: Readonly<Record<"left" | "right" | "top" | "bottom" | "centreX" | "centreY", (box: PageBox) => number>> = {
  left: (box) => box.x, right, top: (box) => box.y, bottom, centreX: (box) => box.x + box.width / 2, centreY: (box) => box.y + box.height / 2,
};

/** How far `subject` is on the passing side of a relation with `other` (negative: by how much it misses). */
const RELATION_MARGIN: Readonly<Record<"rightOf" | "leftOf" | "above" | "below" | "inside" | "noOverlap", (subject: PageBox, other: PageBox) => number>> = {
  rightOf: (subject, other) => subject.x - right(other),
  leftOf: (subject, other) => other.x - right(subject),
  below: (subject, other) => subject.y - bottom(other),
  above: (subject, other) => other.y - bottom(subject),
  inside: (subject, other) => Math.min(subject.x - other.x, subject.y - other.y, right(other) - right(subject), bottom(other) - bottom(subject)),
  // Touching edges do not overlap; the margin is minus the smaller side of the shared rectangle.
  noOverlap: (subject, other) => -Math.max(0, Math.min(Math.min(right(subject), right(other)) - Math.max(subject.x, other.x), Math.min(bottom(subject), bottom(other)) - Math.max(subject.y, other.y))),
};

const SIZE_MARGIN: Readonly<Record<"widthAtMost" | "widthAtLeast" | "heightAtMost" | "heightAtLeast", (box: PageBox, px: number) => number>> = {
  widthAtMost: (box, px) => px - box.width, widthAtLeast: (box, px) => box.width - px, heightAtMost: (box, px) => px - box.height, heightAtLeast: (box, px) => box.height - px,
};

/** The centre must sit clearly in the named half: the middle line and the band around it are "couldn't check". */
function judgeHalf(half: "left" | "right", subject: PageBox, viewportWidth: number, band: number): PageJudgement {
  if (isEmpty(subject)) return couldNot("empty_box");
  const offset = (EDGE.centreX(subject) - viewportWidth / 2) * (half === "right" ? 1 : -1);
  if (!Number.isFinite(offset)) return couldNot("invalid_measure");
  return offset === 0 || Math.abs(offset) <= band ? couldNot("within_band") : pick(offset > 0);
}

/** How long a stretch two boxes share on each axis (negative: how far apart they are on it). */
const sharedX = (subject: PageBox, other: PageBox): number => Math.min(right(subject), right(other)) - Math.max(subject.x, other.x);
const sharedY = (subject: PageBox, other: PageBox): number => Math.min(bottom(subject), bottom(other)) - Math.max(subject.y, other.y);

/** GAP: the distance between two boxes on the named side, edge to edge (negative when the subject overlaps `other` or is not on that side), and how long a stretch of the other axis they share (what makes the edges face each other). */
export function pageGapOf(side: PageGapSide, subject: PageBox, other: PageBox): { distance: number; facing: number } {
  return { distance: RELATION_MARGIN[side](subject, other), facing: side === "rightOf" || side === "leftOf" ? sharedY(subject, other) : sharedX(subject, other) };
}

/**
 * GAP: a distance. Not on that side (overlapping, or stacked when asked for side by side) is a failure whatever was asked: "at most" is never met by an overlap. On that side with no facing edge (a diagonal) is "couldn't check": the
 * number is no space a person sees. Then the threshold: met outright is a pass, short by the whole band or more is a failure (15 px for 16 under a 1 px band), anything between is "couldn't check".
 */
function judgeGap(test: PageGapTest, subject: PageBox, other: PageBox, band: number): PageJudgement {
  const { distance, facing } = pageGapOf(test.side, subject, other);
  if (!Number.isFinite(distance) || !Number.isFinite(facing)) return couldNot("invalid_measure");
  if (distance < 0 && distance <= -band) return FAIL;
  if (facing <= band) return couldNot("gap_not_facing");
  const margin = test.op === "gapAtLeast" ? distance - test.px : Math.min(test.px - distance, distance);
  if (margin >= 0) return PASS;
  return margin <= -band ? FAIL : couldNot("gap_near_edge");
}

/** A relation, a distance or an alignment of two boxes: both must be there and have an area. */
function judgePair(test: Extract<PageLayoutTest, { of: unknown }>, subject: PageBox, other: PageBox | undefined, policy: PageMeasurePolicy): PageJudgement {
  if (other === undefined) return WRONG;
  if (isEmpty(subject) || isEmpty(other)) return couldNot("empty_box");
  const band = policy.bands.layoutBandPx;
  if (isPageGapTest(test)) return judgeGap(test, subject, other, band);
  if (test.op === "alignedWith") return pageThresholdJudgement(policy.bands.alignTolerancePx - Math.abs(EDGE[test.edge](subject) - EDGE[test.edge](other)), band);
  return pageThresholdJudgement(RELATION_MARGIN[test.op](subject, other), band);
}

function judgeLayoutBoxes(test: Exclude<PageLayoutTest, { op: "notCovered" }>, measured: Extract<PageMeasuredValue, { type: "boxes" }>, policy: PageMeasurePolicy): PageJudgement {
  const { subject, other, viewport } = measured;
  // An empty box meets any "at most" for free (a collapsed or unpainted element): "couldn't check", never a pass. An "at least" on it is a real failure.
  if ("px" in test && !isPageGapTest(test)) return (test.op === "widthAtMost" || test.op === "heightAtMost") && isEmpty(subject) ? couldNot("empty_box") : pageThresholdJudgement(SIZE_MARGIN[test.op](subject, test.px), policy.bands.layoutBandPx);
  if (test.op === "inViewportHalf") return judgeHalf(test.half, subject, viewport.width, policy.bands.layoutBandPx);
  return judgePair(test, subject, other, policy);
}

function judgeLayout(expectation: Extract<PageMeasureExpectation, { kind: "layout" }>, measured: PageMeasuredValue, policy: PageMeasurePolicy): PageJudgement {
  if (measured.type === "absent") return FAIL;
  const { test } = expectation;
  if (test.op === "notCovered") return measured.type === "flag" ? pick(measured.value) : WRONG;
  return measured.type === "boxes" ? judgeLayoutBoxes(test, measured, policy) : WRONG;
}

// ---- fits

function judgeFits(expectation: Extract<PageMeasureExpectation, { kind: "fits" }>, measured: PageMeasuredValue, policy: PageMeasurePolicy): PageJudgement {
  if (measured.type === "absent") return FAIL;
  if (measured.type !== "overflow") return WRONG;
  if (measured.inside.length !== (expectation.inside?.length ?? 0)) return couldNot("inside_count_mismatch");
  const band = policy.bands.fitsBandPx;
  const page = pageThresholdJudgement(measured.clientWidth - measured.scrollWidth, band);
  const elements = measured.inside.map((box) => (box === null ? FAIL : pageThresholdJudgement(Math.min(box.x, measured.clientWidth - right(box)), band)));
  return allOf([page, ...elements]);
}

// ---- accessibility

function judgeAccessible(expectation: Extract<PageMeasureExpectation, { kind: "accessible" }>, measured: PageMeasuredValue, policy: PageMeasurePolicy): PageJudgement {
  if (measured.type === "absent") return FAIL;
  const { test } = expectation;
  switch (test.op) {
    case "hasName": case "hasRole": return judgeFlag(measured, true);
    case "contrastAtLeast":
      if (measured.type !== "contrast") return WRONG;
      if (!isOpaque(measured.foreground) || !isOpaque(measured.background)) return couldNot("not_opaque");
      return pageThresholdJudgement(pageContrastRatio(measured.foreground, measured.background) - test.ratio, policy.bands.contrastBand);
    case "targetAtLeast": return measured.type === "boxes" ? pageThresholdJudgement(Math.min(measured.subject.width, measured.subject.height) - test.px, policy.bands.layoutBandPx) : WRONG;
    case "axeRulePasses":
      if (measured.type !== "axe") return WRONG;
      if (measured.violations > 0) return FAIL;
      return measured.incomplete > 0 ? couldNot("axe_incomplete") : PASS;
  }
}

// ---- one read

/** The judgement of one expectation from one measured read, under a policy. Pure. */
export function judgePageMeasure(expectation: PageMeasureExpectation, measured: PageMeasuredValue, policy: PageMeasurePolicy): PageJudgement {
  if (!PageMeasuredValueSchema.safeParse(measured).success) return couldNot("invalid_measure");
  switch (expectation.kind) {
    case "visible": return judgeFlag(measured, true);
    case "text": return judgeFlag(measured, true);
    case "hidden": return measured.type === "absent" ? PASS : measured.type === "flag" ? pick(!measured.value) : WRONG;
    case "style": return judgeStyle(expectation, measured, policy);
    case "layout": return judgeLayout(expectation, measured, policy);
    case "fits": return judgeFits(expectation, measured, policy);
    case "state": return expectation.test.op === "urlIs" ? judgeFlag(measured, true) : judgeFlag(measured, expectation.test.value);
    case "accessible": return judgeAccessible(expectation, measured, policy);
    case "focusTrap":
      if (measured.type === "absent") return FAIL;
      return measured.type === "focusTrap" ? pick(measured.stayedInside && measured.wrapped && measured.escapeClosed && measured.focusReturned) : WRONG;
  }
}

// ---- one side

/** Structural equality of two reads, key order ignored. */
function sameRead(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null || Array.isArray(left) !== Array.isArray(right)) return false;
  const [leftKeys, rightKeys] = [Object.keys(left), Object.keys(right)];
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.hasOwn(right, key) && sameRead((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

export type PageSideJudgement = PageJudgement | { verdict: "could_not_check"; reason: PageMeasureCouldNotCheck };

/**
 * The verdict of one side of one assertion: the executor's "couldn't check" as it is; otherwise the stable-read rule (at least `policy.stableReads` reads, all equal), then the recomputed judgement, which must equal the result the
 * executor reported. A side whose reads disagree with its result is "couldn't check" (`result_disagrees`), whichever way it leans.
 */
export function judgePageMeasureSide(expectation: PageMeasureExpectation, side: PageMeasureSide, policy: PageMeasurePolicy): PageSideJudgement {
  if (side.result === "could_not_check") return { verdict: "could_not_check", reason: side.reason };
  if (side.reads.length < policy.stableReads) return couldNot("too_few_reads");
  const [first, ...rest] = side.reads;
  if (first === undefined || rest.some((read) => !sameRead(read, first))) return couldNot("unstable_read");
  const judged = judgePageMeasure(expectation, first, policy);
  if (judged.verdict === "could_not_check") return judged;
  return judged.verdict === side.result ? judged : couldNot("result_disagrees");
}
