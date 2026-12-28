// The fixed words a plan uses to say what a measure check (BV1's `pageMeasures`, `page-measures.ts`) will measure and at which screen size (BV3). The coder's "Browser measurements" section
// (`workflow-plan-document.ts`) and the plan card (`plan-one-screen.ts` in the broker) read them. Every word is fixed or an enum value; the only plan text is a locator's own role name or text, which the caller flattens and cuts.
// Saying what is measured never says it is proven: these words describe a planned check, nothing more. Browser-safe and pure.
import { DEFAULT_PAGE_MEASURE_POLICY, pageViewportSizeOf, type PageMeasurePolicy } from "./page-measure-policy.js";
import type { PageGapSide, PageMeasureCheck, PageMeasureExpectation, PageMeasureLocator, PageMeasureStep, PageViewportRef } from "./page-measures.js";

/** A locator in words: `button "Export CSV"` or `"SHIPPED"`, with how its text is matched when the check is strict about it, or the section around one of those. */
export function pageMeasureLocatorWords(locator: PageMeasureLocator): string {
  // LOC: the container around an anchor: `the section around heading "Method" (exact text)`.
  if ("containerOf" in locator) return `the section around ${pageMeasureLocatorWords(locator.containerOf)}`;
  const base = "role" in locator ? `${locator.role} "${locator.name}"` : `"${locator.text}"`;
  return locator.exact === true ? `${base} (exact text)` : locator.caseSensitive === true ? `${base} (letter case counts)` : base;
}

/**
 * The screen size in words: "phone screen, 375 px wide" for a size the policy names, "a 414 px wide screen" for a width a requirement names, and the policy's default for none. A name the policy does not define says so (the check
 * reads "couldn't check" at run time, never a pass).
 */
export function pageMeasureViewportWords(reference: PageViewportRef | undefined, policy: PageMeasurePolicy = DEFAULT_PAGE_MEASURE_POLICY): string {
  const size = pageViewportSizeOf(reference, policy);
  if (size === undefined) return "a screen size Rovara does not define";
  if (reference !== undefined && "width" in reference) return `a ${String(size.width)} px wide screen`;
  const name = reference === undefined ? policy.defaultViewport : reference.preset;
  return `${name} screen, ${String(size.width)} px wide`;
}

const STEP_WORDS: Record<PageMeasureStep["do"], string> = { click: "clicks", hover: "hovers over", focus: "focuses", fill: "fills", press: "presses" };

function stepWords(step: PageMeasureStep): string {
  if (step.do === "press") return `presses ${step.key}${step.times === undefined || step.times === 1 ? "" : ` ${String(step.times)} times`}${step.target === undefined ? "" : ` on ${pageMeasureLocatorWords(step.target)}`}`;
  return `${STEP_WORDS[step.do]} ${pageMeasureLocatorWords(step.target)}`;
}

const property = (name: string): string => name.replace(/-/gu, " ");

function styleWords(expectation: Extract<PageMeasureExpectation, { kind: "style" }>): string {
  const subject = `the ${property(expectation.property)} of ${pageMeasureLocatorWords(expectation.by)}`;
  const { test } = expectation;
  switch (test.op) {
    case "colourIs": return `measures ${subject}: ${"hex" in test.colour ? test.colour.hex : test.colour.family}`;
    case "colourDiffersFrom": return `measures ${subject}: differs from ${pageMeasureLocatorWords(test.from)}`;
    case "equalsKeyword": return `measures ${subject}: ${test.keyword}`;
    case "atLeast": return `measures ${subject}: at least ${String(test.value)}`;
    case "atMost": return `measures ${subject}: at most ${String(test.value)}`;
  }
}

const LAYOUT_WORDS: Record<string, string> = {
  rightOf: "right of", leftOf: "left of", above: "above", below: "below", inside: "inside", noOverlap: "not overlapping",
  widthAtMost: "at most this wide:", widthAtLeast: "at least this wide:", heightAtMost: "at most this tall:", heightAtLeast: "at least this tall:",
};

/** GAP: where the measured element sits from the other one, said after both are named: "between A and B to its right". */
export const PAGE_GAP_SIDE_WORDS: Readonly<Record<PageGapSide, string>> = { rightOf: "to its right", leftOf: "to its left", above: "above it", below: "below it" };

function layoutWords(expectation: Extract<PageMeasureExpectation, { kind: "layout" }>): string {
  const subject = `where ${pageMeasureLocatorWords(expectation.by)} sits`;
  const { test } = expectation;
  switch (test.op) {
    case "alignedWith": return `measures ${subject}: its ${test.edge} edge lines up with ${pageMeasureLocatorWords(test.of)}`;
    case "inViewportHalf": return `measures ${subject}: in the ${test.half} half of the screen`;
    case "notCovered": return `measures ${subject}: nothing covers it`;
    case "gapAtLeast": case "gapAtMost": return `measures the space between ${pageMeasureLocatorWords(test.of)} and ${pageMeasureLocatorWords(expectation.by)} ${PAGE_GAP_SIDE_WORDS[test.side]}: at ${test.op === "gapAtLeast" ? "least" : "most"} ${String(test.px)} px`;
    case "widthAtMost": case "widthAtLeast": case "heightAtMost": case "heightAtLeast": return `measures ${subject}: ${LAYOUT_WORDS[test.op]!} ${String(test.px)} px`;
    default: return `measures ${subject}: ${LAYOUT_WORDS[test.op]!} ${pageMeasureLocatorWords(test.of)}`;
  }
}

function stateWords(expectation: Extract<PageMeasureExpectation, { kind: "state" }>): string {
  const { test } = expectation;
  if (test.op === "urlIs") return `checks the address is ${test.path}`;
  return `checks ${pageMeasureLocatorWords(test.by)} is ${test.value ? "" : "not "}${test.op}`;
}

function accessibleWords(expectation: Extract<PageMeasureExpectation, { kind: "accessible" }>): string {
  const { test } = expectation;
  switch (test.op) {
    // OP-FIX-PROOFWORDS 1227: the name the check asks for is said (as a text check says its text), never only the element.
    case "hasName": return `checks the accessible name of ${pageMeasureLocatorWords(test.by)}: "${test.name}"`;
    case "hasRole": return `checks ${pageMeasureLocatorWords(test.by)} is a ${test.role}`;
    case "contrastAtLeast": return `measures the contrast of ${pageMeasureLocatorWords(test.by)}: at least ${String(test.ratio)} to 1`;
    case "targetAtLeast": return `measures the size of ${pageMeasureLocatorWords(test.by)}: at least ${String(test.px)} px`;
    case "axeRulePasses": return `runs the accessibility rule ${test.rule}${test.within === undefined ? "" : ` on ${pageMeasureLocatorWords(test.within)}`}`;
  }
}

/** One expectation in words: what it reads and the comparator, never a verdict. */
export function pageMeasureExpectationWords(expectation: PageMeasureExpectation): string {
  switch (expectation.kind) {
    case "visible": return `looks for ${pageMeasureLocatorWords(expectation.by)}`;
    case "hidden": return `checks ${pageMeasureLocatorWords(expectation.by)} is not shown`;
    case "text": return `reads the text of ${pageMeasureLocatorWords(expectation.by)}: "${expectation.equals}"`;
    case "style": return styleWords(expectation);
    case "layout": return layoutWords(expectation);
    case "fits": return expectation.inside === undefined ? "checks the page fits the screen with no sideways scrolling" : `checks the page fits the screen with ${expectation.inside.map(pageMeasureLocatorWords).join(", ")} fully in view`;
    case "state": return stateWords(expectation);
    case "accessible": return accessibleWords(expectation);
    case "focusTrap": return `checks focus stays inside ${pageMeasureLocatorWords(expectation.dialog)} and returns to ${pageMeasureLocatorWords(expectation.opener)}`;
  }
}

/** A short sentence for the plan card when the planner wrote none: the first positive thing the check measures (the card's prefix already names the page and the screen size). */
export function pageMeasureCheckSentence(check: PageMeasureCheck): string {
  const first = check.expect.find((entry) => entry.kind !== "hidden") ?? check.expect[0]!;
  return pageMeasureExpectationWords(first);
}

/** A measure check in one line, for the coder: its id, page, screen size, the requirements it proves, its steps and every expectation. */
export function pageMeasureCheckLine(check: PageMeasureCheck, policy: PageMeasurePolicy = DEFAULT_PAGE_MEASURE_POLICY): string {
  const steps = check.steps === undefined ? "" : `first ${check.steps.map(stepWords).join(", then ")}; then `;
  return `${check.id} on ${check.route} at ${pageMeasureViewportWords(check.viewport, policy)} (proves ${check.proves.join(", ")}): ${steps}${check.expect.map(pageMeasureExpectationWords).join("; ")}`;
}
