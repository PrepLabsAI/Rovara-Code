// Typed browser assertions (BV1 of DEEP-DIVE-BROWSER-VERIFICATION): page checks that MEASURE. Rung 2's page checks (`page-checks.ts`) can say an element is visible, hidden, or has a text. A measure check can also say what a
// resolved style is, where an element sits against another or the screen, whether the page fits a screen size without sideways scrolling, what state or focus an element has, what the accessibility tree says, and it can take
// typed steps (click, press, hover, focus, fill) before it reads.
//
// They stay DATA, never code: fixed enums, numbers and one-line texts. A locator is a role and a name, or a text, as in rung 2, or the section around one of those (`containerOf`) (no selector, no script, no CSS); a style property comes from a fixed allow-list; a key from a fixed list.
// The executor reads numbers from the real browser and sends them back typed (`PageMeasuredValue`: a colour as three numbers and an alpha, a box as four numbers, a state as a boolean); no page text leaves the container.
//
// The plan carries them as their own member (`pageMeasures`, ids `pm1`...), apart from `pageChecks`, so an executor that does not know them is never sent them: the planner is asked for them only for a worker that lists
// `PAGE_MEASURES_FEATURE`. Wiring the member into the plan document, the dispatch and the proof table is outside this module (lanes BV2 to BV4; the proof-table hook waits for lane P3).
//
// The other halves of the contract:
//   - `page-measure-policy.ts`: the strictness knobs (screen sizes, colour families, bands, stable reads, canary kinds, review count) as one data value.
//   - `page-measure-colour.ts`: the colour parser, OKLab and OKLCH, families and WCAG contrast.
//   - `page-measure-judge.ts`: one comparator per expectation, recomputed from the measured values (the executor's own pass or fail is never taken on its word).
//   - `page-measure-proof.ts`: the old-and-new proof rule with the independent review's input and verdict.
// Browser-safe and pure.
import { z } from "zod";
import { BROWSER_EVIDENCE_ROUTES_MAX, isBrowserEvidenceRoute } from "./browser-evidence.js";
import { PAGE_CHECK_ROLES, PagePlainTextSchema } from "./page-checks.js";
import { PageColourSchema, PAGE_HEX_COLOUR, pageColourFamilyNamed } from "./page-measure-colour.js";
import { PAGE_MEASURE_TERM, PAGE_VIEWPORT_WIDTH_MAX, PAGE_VIEWPORT_WIDTH_MIN, PageViewportSizeSchema, pageViewportSizeOf, type PageMeasurePolicy } from "./page-measure-policy.js";

/** The worker feature that says its executor evaluates measure checks. The planner is asked for `pageMeasures` only for a worker that lists it; an older worker's strict parse would refuse the member. */
export const PAGE_MEASURES_FEATURE = "task.browserEvidenceMeasures.v1" as const;

/** Most measure checks a plan holds, expectations in one check, expectations in all, steps before the reads, distinct screen sizes in one plan (each is one more browser context on both sides). */
export const PAGE_MEASURE_CHECKS_MAX = 10;
export const PAGE_MEASURE_EXPECTATIONS_MAX = 5;
export const PAGE_MEASURE_ASSERTIONS_MAX = 20;
export const PAGE_MEASURE_STEPS_MAX = 8;
export const PAGE_MEASURE_VIEWPORTS_MAX = 4;
/** Most elements a `fits` check names as fully inside the screen. */
export const PAGE_MEASURE_FITS_INSIDE_MAX = 5;

const Finite = z.number().finite();

// ---- locators

/**
 * Where an assertion looks. As rung 2 (`getByRole(role, { name })` or `getByText(text)`), plus two switches, both off by default (Playwright's default: a part of the text, any case). The rule is the one agreed with the executor
 * (BATCH-P-FIELDS, "BV2 executor <-> BV1 contract", item 1; `LocatorCaseRule` in page-checks.ts):
 *   - `caseSensitive`: a part of the text, letter case must match. W6 row 1 ("SHIPPED" matched the old "shipped") needs this;
 *   - `exact`: the whole text (or name), spaces folded, letter case must match (`exact` implies `caseSensitive`).
 * A text locator with either is held to the RENDERED text (CSS `text-transform` counts); a role locator's name is the accessible name, and for a role that never takes its name from its content an UNNAMED element of the role is
 * matched by its text content instead (`pageRoleMatchesByText`, issue 7: `{ role: "alert", name: "Name is required" }` finds `<p role="alert">Name is required</p>`). The executor builds the match from the text itself (an escaped literal); a planner never
 * sends a pattern.
 */
/** The two locators of rung 2 (a role and a name, or a text): the anchor a container locator starts from. */
export const PageMeasureAnchorSchema = z.union([
  z.object({ role: z.enum(PAGE_CHECK_ROLES), name: PagePlainTextSchema, exact: z.literal(true).optional(), caseSensitive: z.literal(true).optional() }).strict(),
  z.object({ text: PagePlainTextSchema, exact: z.literal(true).optional(), caseSensitive: z.literal(true).optional() }).strict(),
]);
export type PageMeasureAnchor = z.infer<typeof PageMeasureAnchorSchema>;

/**
 * LOC (deep check FX4, issue 4): the container locator, `{ containerOf: <a heading locator> }`. It names the section that heading heads: "the section around the heading Method". An unnamed
 * `<section>` panel has no role and no name on today's code (a `section` is a `region` only once it is named), so no role-and-name or text locator reaches it; its heading's text does exist on both sides, so the panel can be
 * measured on the old page and on the change alike. Chosen over an id locator: an id is an implementation detail (often absent or generated), and a locator stays what a person sees, never a selector.
 *
 * Deterministic, never a guess (the executor, `page-measure-kit.ts`, repeats this rule and a test pins the two equal):
 *   - the anchor must have exactly ONE shown match: none reads as "not there" (as any locator), more than one is "couldn't check" (`anchor_ambiguous`);
 *   - the container is the nearest ancestor (through shadow roots) whose tag is in `PAGE_MEASURE_CONTAINER_TAGS`, or whose own `role` attribute names a role of `PAGE_MEASURE_CONTAINER_ROLES`. A `<header>` or `<footer>` is
 *     never a container: a panel's heading often sits in one, and the panel is what is meant;
 *   - and the heading must HEAD it: no other shown heading in it has the anchor's level or a higher one (h1 to h6, or a `role="heading"` with its `aria-level`, 2 when none). Otherwise the nearest container is a wider one (the
 *     `<main>` or `<article>` around a panel that is a plain `<div>`), which would measure the whole page for the panel: "couldn't check" (`no_container`), as when there is no container at all. Never the next one out.
 * Sent only to a worker that lists `PAGE_MEASURE_CONTAINERS_FEATURE` (an older worker's strict parse refuses it): the broker drops a check that uses one for any other worker, and that check reads "Couldn't check".
 */
export const PageMeasureContainerLocatorSchema = z.object({
  containerOf: z.object({ role: z.literal("heading"), name: PagePlainTextSchema, exact: z.literal(true).optional(), caseSensitive: z.literal(true).optional() }).strict(),
}).strict();
export type PageMeasureContainerLocator = z.infer<typeof PageMeasureContainerLocatorSchema>;

export const PageMeasureLocatorSchema = z.union([...PageMeasureAnchorSchema.options, PageMeasureContainerLocatorSchema]);
export type PageMeasureLocator = z.infer<typeof PageMeasureLocatorSchema>;

/** The worker feature that says its executor resolves container locators (`{ containerOf }`); listed only while the executor image carries `BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL`. */
export const PAGE_MEASURE_CONTAINERS_FEATURE = "task.browserEvidenceMeasureContainers.v1" as const;
/** The tags of an element that is a container (lower case). */
export const PAGE_MEASURE_CONTAINER_TAGS = ["section", "article", "aside", "nav", "main", "form", "fieldset", "dialog", "details"] as const;
/** The roles an element's own `role` attribute may name to make it a container. */
export const PAGE_MEASURE_CONTAINER_ROLES = ["region", "article", "complementary", "navigation", "main", "form", "search", "group", "dialog", "alertdialog", "tabpanel"] as const;

export const isPageMeasureContainerLocator = (locator: PageMeasureLocator): locator is PageMeasureContainerLocator => "containerOf" in locator;

/** Every locator an expectation names (its element, the other side of a relation, the elements a `fits` names, a focus trap's two, an axe region). */
function expectationLocators(expectation: PageMeasureExpectation): PageMeasureLocator[] {
  switch (expectation.kind) {
    case "visible": case "hidden": case "text": return [expectation.by];
    case "style": return expectation.test.op === "colourDiffersFrom" ? [expectation.by, expectation.test.from] : [expectation.by];
    case "layout": return "of" in expectation.test ? [expectation.by, expectation.test.of] : [expectation.by];
    case "fits": return [...(expectation.inside ?? [])];
    case "state": return "by" in expectation.test ? [expectation.test.by] : [];
    case "accessible": return "by" in expectation.test ? [expectation.test.by] : expectation.test.within === undefined ? [] : [expectation.test.within];
    case "focusTrap": return [expectation.dialog, expectation.opener];
  }
}

/** Whether a measure check (or a signed-in one: the same fields) names a container locator anywhere, in a step or an expectation. */
export function pageMeasureCheckUsesContainer(check: { steps?: readonly PageMeasureStep[] | undefined; expect: readonly PageMeasureExpectation[] }): boolean {
  const steps = (check.steps ?? []).flatMap((step) => (step.target === undefined ? [] : [step.target]));
  return [...steps, ...check.expect.flatMap(expectationLocators)].some(isPageMeasureContainerLocator);
}

/** Whether a measure check (or a signed-in one) measures a distance (`gapAtLeast`, `gapAtMost`). */
export const pageMeasureCheckUsesGap = (check: { expect: readonly PageMeasureExpectation[] }): boolean => check.expect.some((expectation) => expectation.kind === "layout" && isPageGapTest(expectation.test));

// ---- screen sizes

/** A screen size: one of the policy's names (`phone`, `tablet`, `desktop` by default), or a width a requirement names. A check with none is read at the policy's default. */
export const PageViewportRefSchema = z.union([
  z.object({ preset: z.string().regex(PAGE_MEASURE_TERM) }).strict(),
  z.object({ width: z.number().int().min(PAGE_VIEWPORT_WIDTH_MIN).max(PAGE_VIEWPORT_WIDTH_MAX) }).strict(),
]);
export type PageViewportRef = z.infer<typeof PageViewportRefSchema>;

// ---- steps

/** The keys a step may press: a fixed list, never a string passed on unchecked. */
export const PAGE_MEASURE_KEYS = ["Tab", "Shift+Tab", "Enter", "Escape", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"] as const;
export type PageMeasureKey = (typeof PAGE_MEASURE_KEYS)[number];

/** One typed action before the reads, on both sides. `press` acts on whatever has focus, or first focuses `target`. */
export const PageMeasureStepSchema = z.discriminatedUnion("do", [
  z.object({ do: z.literal("click"), target: PageMeasureLocatorSchema }).strict(),
  z.object({ do: z.literal("hover"), target: PageMeasureLocatorSchema }).strict(),
  z.object({ do: z.literal("focus"), target: PageMeasureLocatorSchema }).strict(),
  z.object({ do: z.literal("fill"), target: PageMeasureLocatorSchema, value: PagePlainTextSchema }).strict(),
  z.object({ do: z.literal("press"), key: z.enum(PAGE_MEASURE_KEYS), times: z.number().int().min(1).max(10).optional(), target: PageMeasureLocatorSchema.optional() }).strict(),
]);
export type PageMeasureStep = z.infer<typeof PageMeasureStepSchema>;

// ---- style

/** What a style property's resolved value is, so each property takes only the comparators that make sense for it. */
export type PageStyleValueType = { type: "colour" } | { type: "number"; min: number; max: number; unit: "px" | "" } | { type: "keyword"; keywords: readonly string[] };

/** The style allow-list (6.1). A property not here cannot be asserted. Shorthands (`border-color`, `background`) are left out on purpose: their resolved value is not one value. */
export const PAGE_STYLE_PROPERTIES = {
  "color": { type: "colour" },
  "background-color": { type: "colour" },
  "border-top-color": { type: "colour" },
  "border-right-color": { type: "colour" },
  "border-bottom-color": { type: "colour" },
  "border-left-color": { type: "colour" },
  "outline-color": { type: "colour" },
  "font-size": { type: "number", min: 0, max: 512, unit: "px" },
  "font-weight": { type: "number", min: 1, max: 1000, unit: "" },
  "opacity": { type: "number", min: 0, max: 1, unit: "" },
  "border-top-width": { type: "number", min: 0, max: 512, unit: "px" },
  "border-top-left-radius": { type: "number", min: 0, max: 4096, unit: "px" },
  "text-transform": { type: "keyword", keywords: ["none", "uppercase", "lowercase", "capitalize", "full-width"] },
  "text-decoration-line": { type: "keyword", keywords: ["none", "underline", "overline", "line-through"] },
  "font-style": { type: "keyword", keywords: ["normal", "italic", "oblique"] },
  "display": { type: "keyword", keywords: ["none", "block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid", "table", "table-row", "table-cell", "list-item", "contents"] },
  "visibility": { type: "keyword", keywords: ["visible", "hidden", "collapse"] },
  "cursor": { type: "keyword", keywords: ["auto", "default", "pointer", "text", "wait", "progress", "help", "move", "not-allowed", "grab", "grabbing", "crosshair"] },
} as const satisfies Record<string, PageStyleValueType>;
export type PageStyleProperty = keyof typeof PAGE_STYLE_PROPERTIES;
export const PAGE_STYLE_PROPERTY_NAMES = Object.keys(PAGE_STYLE_PROPERTIES) as [PageStyleProperty, ...PageStyleProperty[]];

/** A colour a check names: an exact `#rrggbb` (preferred when the request or a design token gives one), or a family word the policy's table defines ("green"). */
export const PageColourTargetSchema = z.union([
  z.object({ hex: z.string().regex(PAGE_HEX_COLOUR, "#rrggbb") }).strict(),
  z.object({ family: z.string().regex(PAGE_MEASURE_TERM, "a colour word of the policy's table") }).strict(),
]);
export type PageColourTarget = z.infer<typeof PageColourTargetSchema>;

const StyleTestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("colourIs"), colour: PageColourTargetSchema }).strict(),
  z.object({ op: z.literal("colourDiffersFrom"), from: PageMeasureLocatorSchema }).strict(),
  z.object({ op: z.literal("equalsKeyword"), keyword: z.string().min(1).max(32) }).strict(),
  z.object({ op: z.literal("atLeast"), value: Finite }).strict(),
  z.object({ op: z.literal("atMost"), value: Finite }).strict(),
]);

/** Which comparator ops a property's value type takes. */
const STYLE_OPS_OF_TYPE: Readonly<Record<PageStyleValueType["type"], readonly string[]>> = { colour: ["colourIs", "colourDiffersFrom"], number: ["atLeast", "atMost"], keyword: ["equalsKeyword"] };

function styleTestIssues(property: PageStyleProperty, test: z.infer<typeof StyleTestSchema>): string | undefined {
  const spec: PageStyleValueType = PAGE_STYLE_PROPERTIES[property];
  if (!STYLE_OPS_OF_TYPE[spec.type].includes(test.op)) return `${property} does not take ${test.op}`;
  if (spec.type === "keyword" && test.op === "equalsKeyword" && !spec.keywords.includes(test.keyword)) return `${test.keyword} is not a value of ${property} that can be asserted`;
  if (spec.type === "number" && (test.op === "atLeast" || test.op === "atMost") && (test.value < spec.min || test.value > spec.max)) return `${property} is between ${String(spec.min)} and ${String(spec.max)}`;
  return undefined;
}

// ---- layout

export const PAGE_LAYOUT_RELATIONS = ["rightOf", "leftOf", "above", "below", "inside", "noOverlap"] as const;
export const PAGE_LAYOUT_EDGES = ["left", "right", "top", "bottom", "centreX", "centreY"] as const;
export const PAGE_LAYOUT_SIZES = ["widthAtMost", "widthAtLeast", "heightAtMost", "heightAtLeast"] as const;
const Px = Finite.min(0).max(10_000);

/** The worker feature that says its executor judges a distance (`gapAtLeast`, `gapAtMost`); listed only while the executor image carries `BROWSER_EVIDENCE_GAPS_IMAGE_LABEL`. */
export const PAGE_MEASURE_GAPS_FEATURE = "task.browserEvidenceMeasureGaps.v1" as const;
/** The side of `of` the measured element sits on, for a distance: the words of the four relations with a direction. */
export const PAGE_GAP_SIDES = ["rightOf", "leftOf", "above", "below"] as const;
export type PageGapSide = (typeof PAGE_GAP_SIDES)[number];
export const PAGE_LAYOUT_GAPS = ["gapAtLeast", "gapAtMost"] as const;
/**
 * GAP (BV-06, "at least 16 px between the panels"): the distance from the facing edge of `of` to the facing edge of the measured element, which sits on the named `side` of it. It is read edge to edge from the two RENDERED border
 * boxes, never from CSS text, so a margin, a `gap`, a wrapper's padding or an absolute position all read as the space that is on the screen. What each case reads (`judgeGap`, page-measure-judge.ts):
 *   - overlapping, or not on that side at all (stacked panels asked for as side by side): the distance is negative, a failure for both ops;
 *   - on that side but sharing no stretch of the other axis (a diagonal: the next row, one column along): "couldn't check", because no edge faces the other and the number is not a space a person sees;
 *   - within the policy's band of the asked distance on the failing side (15.5 px for 16): "couldn't check"; a whole band short (15 px) is a failure;
 *   - the boxes meet the distance but what is drawn does not: "couldn't check". Content that spills out of its box into the space, and for "at most" a box whose edge does not show (padding of a wrapper with no background);
 *   - a hidden element is not there (a failure, as for any positive), a box with no area is "couldn't check", several matches that disagree are "couldn't check".
 * An exact distance is the two ops together (at least 16 and at most 16): no tolerance member, so a plan cannot choose its own slack. `gapAtLeast` starts at 1 px: a distance of 0 is what `rightOf` and the others already say.
 * Sent only to a worker that lists `PAGE_MEASURE_GAPS_FEATURE` (an older worker's strict parse refuses it).
 */
const GapTestSchemas = [
  z.object({ op: z.literal("gapAtLeast"), side: z.enum(PAGE_GAP_SIDES), of: PageMeasureLocatorSchema, px: Finite.min(1).max(10_000) }).strict(),
  z.object({ op: z.literal("gapAtMost"), side: z.enum(PAGE_GAP_SIDES), of: PageMeasureLocatorSchema, px: Px }).strict(),
] as const;

const LayoutTestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.enum(PAGE_LAYOUT_RELATIONS), of: PageMeasureLocatorSchema }).strict(),
  z.object({ op: z.literal("alignedWith"), of: PageMeasureLocatorSchema, edge: z.enum(PAGE_LAYOUT_EDGES) }).strict(),
  z.object({ op: z.literal("inViewportHalf"), half: z.enum(["left", "right"]) }).strict(),
  z.object({ op: z.enum(PAGE_LAYOUT_SIZES), px: Px }).strict(),
  z.object({ op: z.literal("notCovered") }).strict(),
  ...GapTestSchemas,
]);

export type PageLayoutTest = z.infer<typeof LayoutTestSchema>;
export type PageGapTest = Extract<PageLayoutTest, { side: unknown }>;
export const isPageGapTest = (test: PageLayoutTest): test is PageGapTest => "side" in test;

// ---- state

export const PAGE_ELEMENT_STATES = ["focused", "focusWithin", "expanded", "checked", "disabled", "pressed", "selected"] as const;
const StateTestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.enum(PAGE_ELEMENT_STATES), by: PageMeasureLocatorSchema, value: z.boolean() }).strict(),
  z.object({ op: z.literal("urlIs"), path: z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin") }).strict(),
]);
export type PageStateTest = z.infer<typeof StateTestSchema>;

// ---- accessibility

/** axe-core rules a check may name: WCAG A and AA rules with a definite element-level answer. A fixed list, never a rule id passed on unchecked. */
export const PAGE_AXE_RULES = [
  "button-name", "link-name", "image-alt", "input-image-alt", "input-button-name", "label", "select-name", "color-contrast", "aria-allowed-attr", "aria-required-attr", "aria-required-children", "aria-required-parent",
  "aria-roles", "aria-valid-attr", "aria-valid-attr-value", "aria-hidden-focus", "aria-input-field-name", "aria-toggle-field-name", "frame-title", "html-has-lang", "html-lang-valid", "document-title", "list", "listitem",
  "nested-interactive", "scrollable-region-focusable", "target-size",
] as const;

const AccessibleTestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("hasName"), by: PageMeasureLocatorSchema, name: PagePlainTextSchema }).strict(),
  z.object({ op: z.literal("hasRole"), by: PageMeasureLocatorSchema, role: z.enum(PAGE_CHECK_ROLES) }).strict(),
  z.object({ op: z.literal("contrastAtLeast"), by: PageMeasureLocatorSchema, ratio: Finite.min(1).max(21) }).strict(),
  z.object({ op: z.literal("targetAtLeast"), by: PageMeasureLocatorSchema, px: Finite.min(1).max(500) }).strict(),
  z.object({ op: z.literal("axeRulePasses"), rule: z.enum(PAGE_AXE_RULES), within: PageMeasureLocatorSchema.optional() }).strict(),
]);

// ---- expectations

export const PAGE_MEASURE_KINDS = ["visible", "hidden", "text", "style", "layout", "fits", "state", "accessible", "focusTrap"] as const;
export type PageMeasureKind = (typeof PAGE_MEASURE_KINDS)[number];

const ExpectationUnion = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("visible"), by: PageMeasureLocatorSchema }).strict(),
  z.object({ kind: z.literal("hidden"), by: PageMeasureLocatorSchema }).strict(),
  /** The shown element's whole text is `equals`, spaces folded, letter case kept (rung 2's `text`). */
  z.object({ kind: z.literal("text"), by: PageMeasureLocatorSchema, equals: PagePlainTextSchema }).strict(),
  z.object({ kind: z.literal("style"), by: PageMeasureLocatorSchema, property: z.enum(PAGE_STYLE_PROPERTY_NAMES), test: StyleTestSchema }).strict(),
  z.object({ kind: z.literal("layout"), by: PageMeasureLocatorSchema, test: LayoutTestSchema }).strict(),
  /** No sideways scrolling at the check's screen size (scroll width against client width), and each element of `inside` fully across the screen. */
  z.object({ kind: z.literal("fits"), inside: z.array(PageMeasureLocatorSchema).min(1).max(PAGE_MEASURE_FITS_INSIDE_MAX).optional() }).strict(),
  z.object({ kind: z.literal("state"), test: StateTestSchema }).strict(),
  z.object({ kind: z.literal("accessible"), test: AccessibleTestSchema }).strict(),
  /** The WAI-ARIA dialog pattern: with the dialog open, `tabs` presses of Tab keep focus inside and wrap, Escape closes it, and focus returns to `opener`. */
  z.object({ kind: z.literal("focusTrap"), dialog: PageMeasureLocatorSchema, opener: PageMeasureLocatorSchema, tabs: z.number().int().min(2).max(20) }).strict(),
]);

export const PageMeasureExpectationSchema = ExpectationUnion.superRefine((value, context) => {
  if (value.kind !== "style") return;
  const issue = styleTestIssues(value.property, value.test);
  if (issue !== undefined) context.addIssue({ code: "custom", path: ["test"], message: issue });
});
export type PageMeasureExpectation = z.infer<typeof ExpectationUnion>;

/** A positive expectation says something IS so; only `hidden` is negative (it passes on the base build by nature, so it never proves alone). */
export const isPositivePageMeasureKind = (kind: PageMeasureKind): boolean => kind !== "hidden";

// ---- checks

export const PAGE_MEASURE_CHECK_ID = /^pm[1-9][0-9]?$/u;
export const PAGE_MEASURE_ASSERTION_ID = /^pm[1-9][0-9]?\.[1-9]$/u;
const ClaimRefSchema = z.string().min(1).max(60);
const RouteSchema = z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin");

/** The fields a measure check shares with a signed-in one (`signed-in-plan.ts`). */
export const pageMeasureCheckFields = {
  proves: z.array(ClaimRefSchema).min(1).max(10),
  route: RouteSchema,
  viewport: PageViewportRefSchema.optional(),
  steps: z.array(PageMeasureStepSchema).min(1).max(PAGE_MEASURE_STEPS_MAX).optional(),
  expect: z.array(PageMeasureExpectationSchema).min(1).max(PAGE_MEASURE_EXPECTATIONS_MAX),
};

/** The plan's member: one page at one screen size, the steps before the reads, what it must measure, and the requirements it proves. */
export const PageMeasureCheckSchema = z.object({ id: z.string().regex(PAGE_MEASURE_CHECK_ID, "should be pm1, pm2 and so on"), ...pageMeasureCheckFields }).strict();
export type PageMeasureCheck = z.infer<typeof PageMeasureCheckSchema>;

/** A key that names one screen size, so two references to the same size count once. */
export const pageViewportKeyOf = (reference: PageViewportRef | undefined): string => (reference === undefined ? "default" : "preset" in reference ? `preset:${reference.preset}` : `width:${String(reference.width)}`);

/** The plan's `pageMeasures`: each id once, at most `BROWSER_EVIDENCE_ROUTES_MAX` pages, `PAGE_MEASURE_ASSERTIONS_MAX` expectations in all and `PAGE_MEASURE_VIEWPORTS_MAX` screen sizes. */
export const PageMeasureChecksSchema = z.array(PageMeasureCheckSchema).min(1).max(PAGE_MEASURE_CHECKS_MAX).superRefine((checks, context) => {
  if (new Set(checks.map((check) => check.id)).size !== checks.length) context.addIssue({ code: "custom", message: "each measure check id is used once" });
  if (new Set(checks.map((check) => check.route)).size > BROWSER_EVIDENCE_ROUTES_MAX) context.addIssue({ code: "custom", message: `measure checks cover at most ${String(BROWSER_EVIDENCE_ROUTES_MAX)} pages` });
  if (checks.reduce((sum, check) => sum + check.expect.length, 0) > PAGE_MEASURE_ASSERTIONS_MAX) context.addIssue({ code: "custom", message: `measure checks hold at most ${String(PAGE_MEASURE_ASSERTIONS_MAX)} expectations in all` });
  if (new Set(checks.map((check) => pageViewportKeyOf(check.viewport))).size > PAGE_MEASURE_VIEWPORTS_MAX) context.addIssue({ code: "custom", message: `measure checks use at most ${String(PAGE_MEASURE_VIEWPORTS_MAX)} screen sizes` });
});

/** One assertion as the executor takes it: a check's expectation with its own id (`pm1.2`), its page, its screen size and its check's steps. */
export interface PageMeasureAssertion {
  id: string;
  route: string;
  viewport: PageViewportRef | undefined;
  steps: readonly PageMeasureStep[];
  expectation: PageMeasureExpectation;
}

/** The assertions of a plan's measure checks, flat, each with its own id. */
export function pageMeasureAssertionsOf(checks: readonly PageMeasureCheck[]): PageMeasureAssertion[] {
  return checks.flatMap((check) => check.expect.map((expectation, index) => ({ id: `${check.id}.${String(index + 1)}`, route: check.route, viewport: check.viewport, steps: check.steps ?? [], expectation })));
}

export const pageMeasureCheckIdOf = (assertionId: string): string => assertionId.slice(0, assertionId.indexOf("."));

// ---- policy terms a check names (a family word, a screen-size name): checked against the policy in use, never assumed

/** The colour words and screen-size names a check uses that the policy does not define. The plan check sends these back; the judge reads such an assertion "couldn't check", never a pass. */
export function pageMeasureCheckPolicyIssues(check: PageMeasureCheck, policy: PageMeasurePolicy): string[] {
  const issues: string[] = [];
  if (check.viewport !== undefined && pageViewportSizeOf(check.viewport, policy) === undefined) issues.push(`${check.id}: no screen size called ${"preset" in check.viewport ? check.viewport.preset : ""}`);
  for (const expectation of check.expect) {
    if (expectation.kind === "style" && expectation.test.op === "colourIs" && "family" in expectation.test.colour && pageColourFamilyNamed(expectation.test.colour.family, policy.colourFamilies) === undefined) {
      issues.push(`${check.id}: no colour family called ${expectation.test.colour.family}`);
    }
  }
  return issues;
}

/** The widths a requirement names in pixels ("at 414 px", "414px wide"). */
export function pageWidthsNamedIn(text: string): number[] {
  return [...text.matchAll(/(?<![\d.])(\d{3,4})\s?(?:px|pixels?)\b/giu)].map((match) => Number(match[1]));
}

/** The checks read at a width (not a policy name) that none of the requirements they prove names: B5 lets a requirement name another width, and only then. */
export function pageMeasureChecksWithUnnamedWidth(checks: readonly PageMeasureCheck[], claims: ReadonlyArray<{ claimId: string; text: string }>): string[] {
  const textOf = new Map(claims.map((claim) => [claim.claimId, claim.text]));
  return checks.filter((check) => check.viewport !== undefined && "width" in check.viewport && !check.proves.some((claimId) => pageWidthsNamedIn(textOf.get(claimId) ?? "").includes((check.viewport as { width: number }).width))).map((check) => check.id);
}

// ---- measured values (what leaves the container: numbers, booleans and enums; never page text)

/** An element's border box in CSS pixels, in DOCUMENT coordinates (the page as laid out at the viewport, unscrolled: the executor never scrolls a container to read it; BATCH-P-FIELDS, BV2 addendum). */
export const PageBoxSchema = z.object({ x: Finite, y: Finite, width: Finite.min(0), height: Finite.min(0) }).strict();
export type PageBox = z.infer<typeof PageBoxSchema>;

/** What was not there: the element (no shown match), the page (404 or 410), or a step's target. A positive assertion reads it as a failure; `hidden` as a pass. */
export const PAGE_ABSENT_WHAT = ["element", "page", "step_target"] as const;

export const PageMeasuredValueSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("absent"), what: z.enum(PAGE_ABSENT_WHAT) }).strict(),
  /** The one boolean the expectation reads: shown (visible, hidden), text equal (text), the state's current value (state), on top at its centre (notCovered), name or role equal (hasName, hasRole), path equal (urlIs). */
  z.object({ type: z.literal("flag"), value: z.boolean() }).strict(),
  z.object({ type: z.literal("colour"), colour: PageColourSchema }).strict(),
  z.object({ type: z.literal("colourPair"), subject: PageColourSchema, other: PageColourSchema }).strict(),
  z.object({ type: z.literal("contrast"), foreground: PageColourSchema, background: PageColourSchema }).strict(),
  z.object({ type: z.literal("number"), value: Finite }).strict(),
  /** A keyword of the property's allow-list, or `other` for a value outside it. */
  z.object({ type: z.literal("keyword"), value: z.string().regex(/^[a-z-]{1,32}$/u) }).strict(),
  z.object({ type: z.literal("boxes"), subject: PageBoxSchema, other: PageBoxSchema.optional(), viewport: PageViewportSizeSchema }).strict(),
  /** `inside`: one box per named element, in order; null for an element that is not there. */
  z.object({ type: z.literal("overflow"), scrollWidth: Finite.min(0), clientWidth: Finite.min(0), inside: z.array(PageBoxSchema.nullable()).max(PAGE_MEASURE_FITS_INSIDE_MAX) }).strict(),
  z.object({ type: z.literal("axe"), violations: z.number().int().min(0), incomplete: z.number().int().min(0) }).strict(),
  z.object({ type: z.literal("focusTrap"), stayedInside: z.boolean(), wrapped: z.boolean(), escapeClosed: z.boolean(), focusReturned: z.boolean() }).strict(),
]);
export type PageMeasuredValue = z.infer<typeof PageMeasuredValueSchema>;

// ---- the old-and-new comparison shape

/** Why a side has no verdict. Each is "couldn't check": never a pass and never a failure. */
export const PAGE_MEASURE_COULD_NOT_CHECK = [
  "not_run", "needs_sign_in", "app_not_started", "page_not_painted", "unstable_read", "animation_running", "fonts_not_loaded", "matches_differ", "no_single_colour", "not_opaque", "step_not_actionable", "out_of_time",
  "unparsed_value", "canvas_content",
  // LOC: a container locator's anchor has more than one shown match, or no container surrounds it. Only a container locator gives either.
  "anchor_ambiguous", "no_container",
  // GAP: a distance within the policy's band of the asked one, or two boxes with no edge facing the other; or the boxes meet the distance and what is drawn does not (content that spills into the space, or an edge that does not show).
  "gap_near_edge", "gap_not_facing", "gap_content_spills", "gap_edge_not_shown",
] as const;
export type PageMeasureCouldNotCheck = (typeof PAGE_MEASURE_COULD_NOT_CHECK)[number];

/** One side of one assertion: a verdict with every read it rests on (the stable-read rule wants at least the policy's count, all equal), or why there is none. */
export const PageMeasureSideSchema = z.discriminatedUnion("result", [
  z.object({ result: z.literal("pass"), reads: z.array(PageMeasuredValueSchema).min(1).max(5) }).strict(),
  z.object({ result: z.literal("fail"), reads: z.array(PageMeasuredValueSchema).min(1).max(5) }).strict(),
  z.object({ result: z.literal("could_not_check"), reason: z.enum(PAGE_MEASURE_COULD_NOT_CHECK) }).strict(),
]);
export type PageMeasureSide = z.infer<typeof PageMeasureSideSchema>;

/** The live canary (6.4) on the change: after a pass, the executor breaks the measured thing in the browser only, and the assertion must then fail (`caught`). */
export const PAGE_MEASURE_CANARY_RESULTS = ["caught", "not_caught", "not_run"] as const;

/** One assertion on both sides of one run, at the screen size it was read at. */
export const PageMeasureOutcomeSchema = z.object({
  id: z.string().regex(PAGE_MEASURE_ASSERTION_ID),
  viewport: PageViewportSizeSchema,
  before: PageMeasureSideSchema,
  after: PageMeasureSideSchema,
  canary: z.enum(PAGE_MEASURE_CANARY_RESULTS).optional(),
}).strict();
export type PageMeasureOutcome = z.infer<typeof PageMeasureOutcomeSchema>;

/** A run's outcomes: the base and the change in the same run and the same pinned image, judged under one policy. */
export const PageMeasureRunSchema = z.object({
  schemaVersion: z.literal("page-measure-run/v1"),
  policyId: z.string().min(1).max(64),
  outcomes: z.array(PageMeasureOutcomeSchema).max(PAGE_MEASURE_ASSERTIONS_MAX),
}).strict().refine((run) => new Set(run.outcomes.map((outcome) => outcome.id)).size === run.outcomes.length, "each assertion once");
export type PageMeasureRun = z.infer<typeof PageMeasureRunSchema>;
