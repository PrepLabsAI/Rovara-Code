// BV5 (DEEP-DIVE-BROWSER-VERIFICATION section 6.6, "pictures on the card"): what a person is shown of a measure check. Evidence for a person, never proof: the verdict is BV1's rule (`pageMeasureProofOf`), and nothing here
// reads or changes it.
//   - `readPageMeasureRun`: a run as the pack or the upload carries it (a bounded wire value), read back strictly through BV1's schema, or nothing.
//   - `pageMeasureFactsLine`: one line of measured facts for one assertion: "Badge background colour: was transparent, is now green (22, 163, 74). Looked at on a 375 px screen." Built ONLY from the plan's own words (the
//     locator's role and name, or its text) and the measured numbers, booleans and enums: no page text exists in a run to put in it.
//   - `pageMeasureOutlineOf`: the measured element's box on each side, in the picture's pixels, for the card to outline on the before and after picture. Only when the check was read at the picture's own screen size: a box
//     read at 375 px is never drawn on a 1280 px picture.
// Browser-safe and pure.
import { isTransparent, pageColourFamilyOf, pageContrastRatio, type PageColour } from "./page-measure-colour.js";
import { pageGapOf } from "./page-measure-judge.js";
import type { PageMeasurePolicy, PageViewportSize } from "./page-measure-policy.js";
import { PAGE_GAP_SIDE_WORDS } from "./page-measure-words.js";
import {
  PAGE_STYLE_PROPERTIES, PageMeasureRunSchema, isPageGapTest, type PageGapTest, pageMeasureAssertionsOf, pageMeasureCheckIdOf, type PageMeasureAnchor, type PageMeasureCheck, type PageBox, type PageMeasureCouldNotCheck, type PageMeasureExpectation, type PageMeasureLocator, type PageMeasureOutcome, type PageMeasureRun, type PageMeasureSide,
  type PageMeasuredValue, type PageStyleProperty, type PageStyleValueType,
} from "./page-measures.js";

/** The longest facts line (the PR's own line cap is 300). */
export const PAGE_MEASURE_FACTS_LINE_MAX = 280;
/** The most characters a run may take on the wire (the upload's header and a pack's check hold it); a larger one is not kept. */
export const PAGE_MEASURE_RUN_WIRE_MAX_CHARS = 40_000;

/** A run as the pack or the upload carries it, read strictly; undefined for anything else (never repaired). */
export function readPageMeasureRun(value: unknown): PageMeasureRun | undefined {
  if (value === undefined) return undefined;
  try { if (JSON.stringify(value).length > PAGE_MEASURE_RUN_WIRE_MAX_CHARS) return undefined; } catch { return undefined; }
  const parsed = PageMeasureRunSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// ---- words for the plan's locator (the plan's own words, never the page's)

const clip = (text: string, most: number): string => (text.length <= most ? text : `${text.slice(0, most - 1)}…`);
const anchorWords = (by: PageMeasureAnchor): string => ("role" in by ? `"${clip(by.name, 60)}" ${by.role}` : `"${clip(by.text, 60)}"`);
/** LOC: a container locator reads "Section around the "Method" heading". */
const locatorWords = (by: PageMeasureLocator): string => ("containerOf" in by ? `Section around the ${anchorWords(by.containerOf)}` : anchorWords(by));

/** GAP: one of the two elements of a distance, kept short because the line names both: `the "Method" section`. */
const gapLocatorWords = (by: PageMeasureLocator): string => ("containerOf" in by ? `the "${clip(by.containerOf.name, 30)}" section` : "role" in by ? `the "${clip(by.name, 30)}" ${by.role}` : `"${clip(by.text, 30)}"`);
const gapSubjectOf = (by: PageMeasureLocator, test: PageGapTest): string =>
  `Space between ${gapLocatorWords(test.of)} and ${gapLocatorWords(by)} ${PAGE_GAP_SIDE_WORDS[test.side]} (needs at ${test.op === "gapAtLeast" ? "least" : "most"} ${String(test.px)} px)`;

const STYLE_WORDS: Readonly<Record<PageStyleProperty, string>> = {
  "color": "text colour", "background-color": "background colour", "border-top-color": "top border colour", "border-right-color": "right border colour", "border-bottom-color": "bottom border colour", "border-left-color": "left border colour",
  "outline-color": "outline colour", "font-size": "font size", "font-weight": "font weight", "opacity": "opacity", "border-top-width": "top border width", "border-top-left-radius": "corner radius", "text-transform": "letter case",
  "text-decoration-line": "text decoration", "font-style": "font style", "display": "display", "visibility": "visibility", "cursor": "pointer",
};

type StateExpectation = Extract<PageMeasureExpectation, { kind: "state" }>;
type AccessibleExpectation = Extract<PageMeasureExpectation, { kind: "accessible" }>;
const ACCESSIBLE_WORDS: Readonly<Record<Exclude<AccessibleExpectation["test"]["op"], "axeRulePasses">, string>> = { contrastAtLeast: "contrast", targetAtLeast: "target size", hasName: "name matches", hasRole: "role matches" };

const stateSubjectOf = (test: StateExpectation["test"]): string => (test.op === "urlIs" ? "Page address matches" : `${locatorWords(test.by)} ${test.op === "focusWithin" ? "holds focus" : test.op}`);
const accessibleSubjectOf = (test: AccessibleExpectation["test"]): string => (test.op === "axeRulePasses" ? `Accessibility rule ${test.rule}` : `${locatorWords(test.by)} ${ACCESSIBLE_WORDS[test.op]}`);

/** What the assertion is about, in words: its element and what of it was measured. */
function subjectOf(expectation: PageMeasureExpectation): string {
  switch (expectation.kind) {
    case "visible": case "hidden": return `${locatorWords(expectation.by)} shown`;
    case "text": return `${locatorWords(expectation.by)} text matches`;
    case "style": return `${locatorWords(expectation.by)} ${STYLE_WORDS[expectation.property]}`;
    case "layout": return isPageGapTest(expectation.test) ? gapSubjectOf(expectation.by, expectation.test) : `${locatorWords(expectation.by)} position`;
    case "fits": return "Page width";
    case "state": return stateSubjectOf(expectation.test);
    case "accessible": return accessibleSubjectOf(expectation.test);
    case "focusTrap": return `${locatorWords(expectation.dialog)} focus trap`;
  }
}

// ---- words for a measured value (numbers, booleans and enums only)

const COULD_NOT_WORDS: Readonly<Record<PageMeasureCouldNotCheck, string>> = {
  not_run: "not read", needs_sign_in: "behind sign-in", app_not_started: "app not started", page_not_painted: "page did not show", unstable_read: "kept changing", animation_running: "still animating", fonts_not_loaded: "fonts not loaded",
  matches_differ: "more than one match", no_single_colour: "no single colour", not_opaque: "see-through", step_not_actionable: "a step could not be taken", out_of_time: "out of time", unparsed_value: "unreadable value",
  canvas_content: "drawn on a canvas",
  anchor_ambiguous: "more than one element to start from", no_container: "no section around it",
  gap_near_edge: "too close to the needed space to call", gap_not_facing: "not next to each other",
  gap_content_spills: "content spills into the space", gap_edge_not_shown: "the edge of one of them does not show",
};
const round = (value: number, places = 0): string => { const factor = 10 ** places; return String(Math.round(value * factor) / factor); };

function colourWords(colour: PageColour, policy: PageMeasurePolicy): string {
  if (isTransparent(colour)) return "transparent";
  const family = pageColourFamilyOf(colour, policy.colourFamilies);
  const numbers = `(${round(colour.r)}, ${round(colour.g)}, ${round(colour.b)})`;
  return "family" in family ? `${family.family} ${numbers}` : numbers;
}
const boxWords = (box: PageBox): string => `at ${round(box.x)}, ${round(box.y)}, ${round(box.width)} x ${round(box.height)} px`;

/** GAP: the measured space, or that there is none: the two overlap, or the element is not on that side. */
function gapWords(test: PageGapTest, subject: PageBox, other: PageBox): string {
  const { distance, facing } = pageGapOf(test.side, subject, other);
  if (distance >= 0) return `${round(distance, 2)} px`;
  // Behind the facing edge by less than its own size and level with it: the two boxes overlap. Otherwise the element is somewhere else (stacked, or on the other side).
  const depth = Math.min(subject.x + subject.width, other.x + other.width) - Math.max(subject.x, other.x);
  const height = Math.min(subject.y + subject.height, other.y + other.height) - Math.max(subject.y, other.y);
  return facing > 0 && depth > 0 && height > 0 ? `none, they overlap by ${round(Math.min(depth, height), 2)} px` : `none, it is not ${PAGE_GAP_SIDE_WORDS[test.side]}`;
}
const boxesWords = (value: Extract<PageMeasuredValue, { type: "boxes" }>, expectation: PageMeasureExpectation): string =>
  (expectation.kind === "layout" && isPageGapTest(expectation.test) && value.other !== undefined ? gapWords(expectation.test, value.subject, value.other) : boxWords(value.subject));

const keywordsOf = (property: PageStyleProperty): readonly string[] => { const spec: PageStyleValueType = PAGE_STYLE_PROPERTIES[property]; return spec.type === "keyword" ? spec.keywords : []; };

type Measured<T extends PageMeasuredValue["type"]> = Extract<PageMeasuredValue, { type: T }>;
const ABSENT_WORDS: Readonly<Record<Measured<"absent">["what"], string>> = { page: "no such page", step_target: "a step's target was not there", element: "not there" };

/** A number with the unit its property is measured in (px for a size, none for a weight or an opacity). */
function numberWords(value: Measured<"number">, expectation: PageMeasureExpectation): string {
  const unit = expectation.kind === "style" ? (PAGE_STYLE_PROPERTIES[expectation.property] as { unit?: string }).unit ?? "" : expectation.kind === "accessible" ? "px" : "";
  return `${round(value.value, 2)}${unit === "" ? "" : ` ${unit}`}`;
}
const overflowWords = (value: Measured<"overflow">): string => { const wider = value.scrollWidth - value.clientWidth; return wider > 0 ? `${round(wider)} px wider than the screen` : "fits the screen"; };
const axeWords = (value: Measured<"axe">): string => `${String(value.violations)} problem${value.violations === 1 ? "" : "s"}${value.incomplete > 0 ? `, ${String(value.incomplete)} unsure` : ""}`;
const focusTrapWords = (value: Measured<"focusTrap">): string => [value.stayedInside ? "focus stays inside" : "focus leaves", value.escapeClosed ? "Escape closes it" : "Escape does not close it", value.focusReturned ? "focus goes back" : "focus does not go back"].join(", ");
// Only a keyword of the property's own allow-list is printed: the wire allows any short lowercase word, so anything else (from an executor that answered oddly) reads "other", never a word of its own on the card.
const keywordWords = (value: Measured<"keyword">, expectation: PageMeasureExpectation): string => (expectation.kind === "style" && keywordsOf(expectation.property).includes(value.value) ? value.value : "other");

function valueWords(value: PageMeasuredValue, expectation: PageMeasureExpectation, policy: PageMeasurePolicy): string {
  switch (value.type) {
    case "absent": return ABSENT_WORDS[value.what];
    case "flag": return value.value ? "yes" : "no";
    case "colour": return colourWords(value.colour, policy);
    case "colourPair": return `${colourWords(value.subject, policy)} against ${colourWords(value.other, policy)}`;
    case "contrast": return `${round(pageContrastRatio(value.foreground, value.background), 2)} to 1`;
    case "number": return numberWords(value, expectation);
    case "keyword": return keywordWords(value, expectation);
    case "boxes": return boxesWords(value, expectation);
    case "overflow": return overflowWords(value);
    case "axe": return axeWords(value);
    case "focusTrap": return focusTrapWords(value);
  }
}

function sideWords(side: PageMeasureSide, expectation: PageMeasureExpectation, policy: PageMeasurePolicy): string {
  if (side.result === "could_not_check") return `couldn't be read (${COULD_NOT_WORDS[side.reason]})`;
  const first = side.reads[0];
  return first === undefined ? "couldn't be read (not read)" : valueWords(first, expectation, policy);
}

/** The line of measured facts for one assertion: what it is about, the base's value, the change's value, and the screen size it was read at. */
export function pageMeasureFactsLine(expectation: PageMeasureExpectation, outcome: Pick<PageMeasureOutcome, "viewport" | "before" | "after">, policy: PageMeasurePolicy): string {
  const line = `${subjectOf(expectation)}: was ${sideWords(outcome.before, expectation, policy)}, is now ${sideWords(outcome.after, expectation, policy)}. Looked at on a ${String(outcome.viewport.width)} px screen.`;
  return clip(line.charAt(0).toUpperCase() + line.slice(1), PAGE_MEASURE_FACTS_LINE_MAX);
}

// ---- the outline on the picture

/** The measured element's box on a side, when that side's reads hold one. */
function boxOf(side: PageMeasureSide): PageBox | undefined {
  if (side.result === "could_not_check") return undefined;
  const first = side.reads[0];
  return first?.type === "boxes" && first.subject.width > 0 && first.subject.height > 0 ? first.subject : undefined;
}

export interface PageMeasureOutline { before?: PageBox; after?: PageBox }

/** The boxes to outline on the before and after pictures, or undefined when the check was read at another screen size than the pictures' (or measured no box). */
export function pageMeasureOutlineOf(outcome: Pick<PageMeasureOutcome, "viewport" | "before" | "after">, picture: PageViewportSize): PageMeasureOutline | undefined {
  if (outcome.viewport.width !== picture.width || outcome.viewport.height !== picture.height) return undefined;
  const [before, after] = [boxOf(outcome.before), boxOf(outcome.after)];
  if (before === undefined && after === undefined) return undefined;
  return { ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) };
}

/** The label a card shows on a measured row, and the one on its pictures (6.6). */
export const PAGE_MEASURE_ROW_LABEL = "Proven by browser check";
export const PAGE_MEASURE_PICTURES_LABEL = "Pictures for you to look at";

/** The size of the pictures of the run (rung 2's capture: one desktop picture per side). A box is outlined only on a picture of the size it was measured at. */
export const BROWSER_EVIDENCE_PICTURE_SIZE: PageViewportSize = { width: 1280, height: 720 };

/** One measured row for the card: the assertion, its check and page, its line of measured facts, the screen size it was read at, and the boxes to outline on the page's pictures when they are of that size. */
export interface PageMeasureFactRow { id: string; checkId: string; route: string; facts: string; viewport: PageViewportSize; outline?: PageMeasureOutline }

/** The card's measured rows, in the plan's order: one per assertion of the plan's checks that the run has. An assertion the run does not have gets no row (the proof says why it could not be checked). */
export function pageMeasureFactRows(input: { checks: readonly PageMeasureCheck[]; run: PageMeasureRun; policy: PageMeasurePolicy }): PageMeasureFactRow[] {
  const outcomes = new Map(input.run.outcomes.map((outcome) => [outcome.id, outcome]));
  return pageMeasureAssertionsOf(input.checks).flatMap((assertion) => {
    const outcome = outcomes.get(assertion.id);
    if (outcome === undefined) return [];
    const outline = pageMeasureOutlineOf(outcome, BROWSER_EVIDENCE_PICTURE_SIZE);
    return [{ id: assertion.id, checkId: pageMeasureCheckIdOf(assertion.id), route: assertion.route, facts: pageMeasureFactsLine(assertion.expectation, outcome, input.policy), viewport: outcome.viewport, ...(outline === undefined ? {} : { outline }) }];
  });
}
