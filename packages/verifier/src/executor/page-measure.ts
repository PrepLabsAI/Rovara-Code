// Typed browser assertions, the executor's half (BV2). Lane BV1 owns the plan's shapes (page-checks.ts, page-measures.ts); the executor reads them STRUCTURALLY through the types below, whose field names are agreed in
// one-plan-1210/BATCH-P-FIELDS.md ("BV2 executor <-> BV1 contract"). A plan value is DATA: a role and a name or a text for a locator, a property from a fixed list, a relation from a fixed list, numbers. Nothing here builds a
// selector or a script from a plan's words, and nothing a page says ever leaves: a reading is numbers and fixed enums only (`PageMeasured`).
//
// Measure, do not judge. Each kind reads numbers from the real browser and compares them with a typed comparator:
//   style      the resolved value of one allow-listed property (`getComputedStyle`); colours are resolved by the browser itself (a 1x1 canvas), so `oklch()`, `color()`, names and `currentcolor` all read as sRGB bytes.
//   layout     the boxes of one or two located elements (`getBoundingClientRect`) and their relation; `notCovered` asks the browser which element is at the centre point (a hit test).
//   fits       no sideways scrolling at the viewport, and named elements fully inside its width.
//   state      focus, focus within, expanded, checked, disabled, pressed, an open dialog, the page's path.
//   accessible role and name from the accessibility tree (Playwright's own role locator), WCAG contrast from the resolved colours of the stack at the element's centre, target size from the box, and one axe-core rule.
//
// Determinism (section 6.2): the caller's context emulates reduced motion, a light colour scheme, UTC, en-US and a device scale factor of 1 (`MEASURE_CONTEXT_OPTIONS`). Before any read the page's fonts are loaded and its
// animations are put at their end (finite) or cancelled (infinite), as Playwright does for its pictures. Every measurement is then read twice, `STABLE_GAP_MS` apart: two different readings are "could not check", never a pass or a fail.
//
// What counts as the element (section 7): only shown matches (Playwright's visibility, and a non-zero effective opacity); for style and layout, not covered at the centre either, so a styled hidden twin never stands in for the visible one.
// Several matches must agree: matches that disagree on the verdict are "could not check". A reading that cannot be made honestly (a gradient or image under the text, a colour that is not opaque, a family colour on a border) is
// "could not check" with a fixed reason, never a guess.
//
// The live canary (section 6.4): after a style or fits assertion PASSED on the change, the page is broken on purpose in the browser only (the base side's measured value, an inverted colour, or an over-wide element), read
// again, and restored. An assertion that still passes cannot see what it claims to check: its verdict becomes "could not check" with `canary: "missed"`. A canary never makes anything pass.
import type { Locator, Page } from "playwright-core";
import { PAGE_CHECK_ROLES, type BrowserEvidenceAssertionResult, type PageCheckRole } from "@agentx/contracts";

// ---- the plan's shapes, as the executor reads them

/** The viewports a check may name (B5): phone 375, tablet 768, desktop 1280. Absent means desktop, the size of today's pictures. */
export const PAGE_MEASURE_VIEWPORTS = { phone: { width: 375, height: 812 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1280, height: 720 } } as const;
export type PageMeasureViewport = keyof typeof PAGE_MEASURE_VIEWPORTS;
export const DEFAULT_MEASURE_VIEWPORT: PageMeasureViewport = "desktop";

/**
 * A locator: a role and a name, or a text. Default: a part of the text, any case (Playwright's default, unchanged). `caseSensitive`: a part of the text, exact letter case. `exact`: the whole text, exact letter case.
 * A TEXT locator with either flag is matched on the RENDERED text (`innerText`, so CSS `text-transform` counts); a ROLE locator's name is the accessible name.
 */
export type MeasureLocator =
  | { role: PageCheckRole; name: string; caseSensitive?: boolean | undefined; exact?: boolean | undefined }
  | { text: string; caseSensitive?: boolean | undefined; exact?: boolean | undefined };

export const MEASURE_STYLE_PROPERTIES = ["color", "background-color", "border-top-color", "font-weight", "font-size", "text-transform", "text-decoration-line", "opacity", "display", "cursor"] as const;
export type MeasureStyleProperty = (typeof MEASURE_STYLE_PROPERTIES)[number];
const COLOUR_PROPERTIES: ReadonlySet<string> = new Set(["color", "background-color", "border-top-color"]);
const NUMBER_PROPERTIES: ReadonlySet<string> = new Set(["font-weight", "font-size", "opacity"]);

/** The keywords a keyword property may read as. Anything else reads `other`: a computed value can hold page text (`cursor: url(...)`), and none ever leaves. */
export const MEASURE_KEYWORDS = {
  "text-transform": ["none", "capitalize", "uppercase", "lowercase", "full-width", "full-size-kana"],
  "text-decoration-line": ["none", "underline", "overline", "line-through", "underline line-through", "underline overline", "overline line-through", "underline overline line-through", "blink"],
  display: ["none", "block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid", "table", "table-row", "table-cell", "list-item", "contents", "flow-root"],
  cursor: ["auto", "default", "pointer", "text", "wait", "progress", "help", "move", "not-allowed", "grab", "grabbing", "crosshair", "none", "context-menu", "cell", "copy", "alias", "no-drop", "zoom-in", "zoom-out"],
} as const satisfies Partial<Record<MeasureStyleProperty, readonly string[]>>;

export type MeasureStyleComparator =
  | { colourIs: { hex: string; tolerance?: number | undefined } | { family: string } }
  | { colourDiffersFrom: MeasureLocator; minDistance?: number | undefined }
  | { equalsKeyword: string }
  | { atLeast: number }
  | { atMost: number };

export const MEASURE_LAYOUT_RELATIONS = ["rightOf", "leftOf", "above", "below", "inside", "noOverlap", "alignedWith", "inViewportHalf", "widthAtMost", "notCovered"] as const;
export type MeasureLayoutRelation = (typeof MEASURE_LAYOUT_RELATIONS)[number];
export const MEASURE_EDGES = ["left", "right", "top", "bottom", "centerX", "centerY"] as const;
export type MeasureEdge = (typeof MEASURE_EDGES)[number];

export const MEASURE_STATES = ["focused", "focusWithin", "expanded", "checked", "disabled", "pressed", "dialogOpen", "urlIs"] as const;
export type MeasureState = (typeof MEASURE_STATES)[number];

export const MEASURE_ACCESSIBLE_CHECKS = ["hasName", "hasRole", "contrastAtLeast", "targetAtLeast", "axeRulePasses"] as const;
export type MeasureAccessibleCheck = (typeof MEASURE_ACCESSIBLE_CHECKS)[number];

/** The axe-core rules a plan may name: a fixed list, each checked to exist in the pinned axe-core by a test. */
export const PAGE_AXE_RULES = [
  "aria-allowed-attr", "aria-dialog-name", "aria-hidden-focus", "aria-required-attr", "aria-roles", "aria-valid-attr-value", "button-name", "color-contrast", "document-title", "duplicate-id-aria", "frame-title", "heading-order",
  "html-has-lang", "image-alt", "input-button-name", "label", "landmark-one-main", "link-name", "list", "listitem", "meta-viewport", "nested-interactive", "region", "scrollable-region-focusable", "select-name", "target-size",
] as const;
export type PageAxeRule = (typeof PAGE_AXE_RULES)[number];

type MeasureBase = { id: string; route: string; viewport?: PageMeasureViewport | undefined };
export type PageMeasureAssertion = MeasureBase & (
  | { kind: "style"; by: MeasureLocator; property: MeasureStyleProperty; is: MeasureStyleComparator }
  | { kind: "layout"; by: MeasureLocator; relation: MeasureLayoutRelation; of?: MeasureLocator | undefined; edge?: MeasureEdge | undefined; half?: "left" | "right" | undefined; px?: number | undefined; tolerancePx?: number | undefined }
  | { kind: "fits"; inside?: readonly MeasureLocator[] | undefined }
  | { kind: "state"; by?: MeasureLocator | undefined; state: MeasureState; value?: boolean | undefined; path?: string | undefined }
  | { kind: "accessible"; by?: MeasureLocator | undefined; check: MeasureAccessibleCheck; name?: string | undefined; role?: PageCheckRole | undefined; ratio?: number | undefined; px?: number | undefined; rule?: PageAxeRule | undefined }
);
export const PAGE_MEASURE_KINDS = ["style", "layout", "fits", "state", "accessible"] as const;
export type PageMeasureKind = (typeof PAGE_MEASURE_KINDS)[number];
const MEASURE_KIND_SET: ReadonlySet<string> = new Set(PAGE_MEASURE_KINDS);
/** Whether an assertion is one of the measured kinds (and not `visible`, `hidden` or `text`). */
export const isPageMeasure = (assertion: { kind: string }): assertion is PageMeasureAssertion => MEASURE_KIND_SET.has(assertion.kind);
/** The viewport an assertion runs at. */
export function viewportOf(assertion: object): PageMeasureViewport {
  const named = (assertion as { viewport?: unknown }).viewport;
  return typeof named === "string" && Object.hasOwn(PAGE_MEASURE_VIEWPORTS, named) ? named as PageMeasureViewport : DEFAULT_MEASURE_VIEWPORT;
}

// ---- what is read: numbers and fixed enums only

export const MEASURE_REASONS = ["unstable_read", "several_values", "not_measurable", "no_rule_engine", "colour_family_border", "not_opaque", "gradient_background", "fonts_not_ready", "canary_missed"] as const;
export type MeasureReason = (typeof MEASURE_REASONS)[number];
export type MeasureKeyword = (typeof MEASURE_KEYWORDS)[keyof typeof MEASURE_KEYWORDS][number] | "other";

export type Rgb = readonly [number, number, number];
/** x, y, width, height in CSS pixels, in document coordinates (the page as laid out at the viewport, unscrolled). */
export type Box = readonly [number, number, number, number];

export interface PageMeasured {
  colour?: Rgb;
  value?: number;
  keyword?: MeasureKeyword;
  box?: Box;
  ratio?: number;
  state?: boolean;
  overflowPx?: number;
  canary?: "caught" | "missed" | "not_applicable";
  reason?: MeasureReason;
}
export interface PageMeasureVerdict { result: BrowserEvidenceAssertionResult; measured: PageMeasured }

/** The context options every measuring context takes (and the picture context too): the fixed parts of the environment. */
export const MEASURE_CONTEXT_OPTIONS = { reducedMotion: "reduce", colorScheme: "light", timezoneId: "UTC", locale: "en-US", deviceScaleFactor: 1 } as const;
/** The time between the two reads of one measurement. */
export const STABLE_GAP_MS = 120;
/** The default and largest colour tolerance, in OKLab distance (0.02 is about a just-noticeable difference). */
export const COLOUR_TOLERANCE_DEFAULT = 0.02;
export const COLOUR_TOLERANCE_MAX = 0.1;
/** Two colours closer than this read as "the same colour" for `colourDiffersFrom`. */
export const COLOUR_DIFFERS_DEFAULT = 0.05;
export const LAYOUT_TOLERANCE_DEFAULT_PX = 1;
export const LAYOUT_TOLERANCE_MAX_PX = 8;
const MATCHES_MAX = 50;
const POLL_MS = 100;
const ROLES: ReadonlySet<string> = new Set(PAGE_CHECK_ROLES);

// ---- pure parts: colour, contrast, boxes, comparators

const HEX = /^#[0-9a-f]{6}$/iu;
export function rgbOfHex(hex: string): Rgb | undefined {
  if (!HEX.test(hex)) return undefined;
  return [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
}
const linear = (channel: number): number => { const value = channel / 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; };

/** OKLab of an sRGB colour (Ottosson's matrices). */
export function oklabOf(rgb: Rgb): [number, number, number] {
  const [r, g, b] = rgb.map(linear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
/** The distance of two colours in OKLab. */
export function colourDistance(a: Rgb, b: Rgb): number {
  const [l1, a1, b1] = oklabOf(a);
  const [l2, a2, b2] = oklabOf(b);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}
/** WCAG 2 relative luminance and contrast ratio. */
export const relativeLuminance = (rgb: Rgb): number => 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/** One colour with alpha (0 to 255) laid over an opaque one. */
export function composite(top: readonly [number, number, number, number], bottom: Rgb): Rgb {
  const alpha = top[3] / 255;
  return [0, 1, 2].map((index) => Math.round(top[index]! * alpha + bottom[index]! * (1 - alpha))) as unknown as Rgb;
}
/** The colour shown under a stack of layers (top first) on a white canvas, or undefined when a layer is an image or a gradient (no single colour). */
export function backdropOf(layers: ReadonlyArray<{ rgba: readonly [number, number, number, number]; image: boolean }>): Rgb | "gradient" {
  const below: Array<readonly [number, number, number, number]> = [];
  for (const layer of layers) {
    if (layer.image) return "gradient";
    if (layer.rgba[3] > 0) below.push(layer.rgba);
    if (layer.rgba[3] === 255) break;
  }
  return below.reduceRight<Rgb>((under, layer) => composite(layer, under), [255, 255, 255]);
}

/** BV1's hue-family table as a function: a family name, the word "border" for a colour between families, or undefined when it has no answer. */
export type FamilyOf = (rgb: Rgb) => string | undefined;

type Judged = { result: "pass" | "fail" | "not_run"; reason?: MeasureReason };
const judged = (holds: boolean): Judged => ({ result: holds ? "pass" : "fail" });

/** A style reading against its comparator. `other` is the colour of `colourDiffersFrom`'s element. */
export function judgeStyle(is: MeasureStyleComparator, reading: { colour?: Rgb; alpha?: number; value?: number; keyword?: MeasureKeyword }, other: Rgb | undefined, familyOf: FamilyOf | undefined): Judged {
  if ("colourIs" in is || "colourDiffersFrom" in is) {
    if (reading.colour === undefined) return { result: "not_run", reason: "not_measurable" };
    if ((reading.alpha ?? 255) < 255) return { result: "not_run", reason: "not_opaque" };
    if ("colourDiffersFrom" in is) return other === undefined ? { result: "fail" } : judged(colourDistance(reading.colour, other) >= Math.min(Math.max(is.minDistance ?? COLOUR_DIFFERS_DEFAULT, 0), 1));
    if ("hex" in is.colourIs) {
      const wanted = rgbOfHex(is.colourIs.hex);
      if (wanted === undefined) return { result: "not_run", reason: "not_measurable" };
      return judged(colourDistance(reading.colour, wanted) <= Math.min(Math.max(is.colourIs.tolerance ?? COLOUR_TOLERANCE_DEFAULT, 0), COLOUR_TOLERANCE_MAX));
    }
    const family = familyOf?.(reading.colour);
    if (family === undefined) return { result: "not_run", reason: "not_measurable" };
    if (family === "border") return { result: "not_run", reason: "colour_family_border" };
    return judged(family === is.colourIs.family);
  }
  if ("equalsKeyword" in is) return reading.keyword === undefined ? { result: "not_run", reason: "not_measurable" } : judged(reading.keyword !== "other" && reading.keyword === is.equalsKeyword);
  if (reading.value === undefined || !Number.isFinite(reading.value)) return { result: "not_run", reason: "not_measurable" };
  return "atLeast" in is ? judged(reading.value >= is.atLeast) : judged(reading.value <= is.atMost);
}

const edgeOf = (box: Box, edge: MeasureEdge): number => {
  const [x, y, w, h] = box;
  return { left: x, right: x + w, top: y, bottom: y + h, centerX: x + w / 2, centerY: y + h / 2 }[edge];
};
/** A layout relation of box `a` to box `b` (or to the viewport), with a tolerance in px. */
export function judgeLayout(relation: Exclude<MeasureLayoutRelation, "notCovered">, a: Box, b: Box | undefined, options: { tolerancePx?: number | undefined; edge?: MeasureEdge | undefined; half?: "left" | "right" | undefined; px?: number | undefined; viewportWidth: number }): Judged {
  const tol = Math.min(Math.max(options.tolerancePx ?? LAYOUT_TOLERANCE_DEFAULT_PX, 0), LAYOUT_TOLERANCE_MAX_PX);
  const [ax, ay, aw, ah] = a;
  if (relation === "widthAtMost") return options.px === undefined ? { result: "not_run", reason: "not_measurable" } : judged(aw <= options.px + tol);
  if (relation === "inViewportHalf") {
    const middle = options.viewportWidth / 2;
    return options.half === "left" ? judged(ax + aw <= middle + tol) : options.half === "right" ? judged(ax >= middle - tol) : { result: "not_run", reason: "not_measurable" };
  }
  if (b === undefined) return { result: "fail" };
  const [bx, by, bw, bh] = b;
  switch (relation) {
    case "rightOf": return judged(ax >= bx + bw - tol);
    case "leftOf": return judged(ax + aw <= bx + tol);
    case "above": return judged(ay + ah <= by + tol);
    case "below": return judged(ay >= by + bh - tol);
    case "inside": return judged(ax >= bx - tol && ay >= by - tol && ax + aw <= bx + bw + tol && ay + ah <= by + bh + tol);
    case "noOverlap": return judged(Math.min(ax + aw, bx + bw) - Math.max(ax, bx) <= tol || Math.min(ay + ah, by + bh) - Math.max(ay, by) <= tol);
    case "alignedWith": return options.edge === undefined ? { result: "not_run", reason: "not_measurable" } : judged(Math.abs(edgeOf(a, options.edge) - edgeOf(b, options.edge)) <= tol);
  }
}

/** A keyword property's value as a fixed keyword, or `other`. */
export function keywordOf(property: MeasureStyleProperty, raw: string): MeasureKeyword | undefined {
  const list = (MEASURE_KEYWORDS as Partial<Record<string, readonly string[]>>)[property];
  if (list === undefined) return undefined;
  const value = raw.trim().replace(/\s+/gu, " ").toLowerCase();
  return (list.includes(value) ? value : "other") as MeasureKeyword;
}

/** Several matches give one verdict only when they agree; matches that disagree are "could not check". */
export function agreed(verdicts: readonly Judged[]): Judged {
  if (verdicts.length === 0) return { result: "fail" };
  const unrun = verdicts.find((verdict) => verdict.result === "not_run");
  if (unrun !== undefined) return unrun;
  return verdicts.every((verdict) => verdict.result === verdicts[0]!.result) ? verdicts[0]! : { result: "not_run", reason: "several_values" };
}

const round = (value: number, step: number): number => Math.round(value / step) * step;
/** The part of a reading the stable-read rule compares: the verdict and the numbers, rounded to what a person could see. */
export function stableKey(verdict: PageMeasureVerdict): string {
  const measured: PageMeasured = { ...verdict.measured };
  delete measured.canary;
  return JSON.stringify({ result: verdict.result, ...measured, ...(measured.box === undefined ? {} : { box: measured.box.map((value) => round(value, 0.5)) }),
    ...(measured.value === undefined ? {} : { value: round(measured.value, 0.01) }), ...(measured.ratio === undefined ? {} : { ratio: round(measured.ratio, 0.01) }) });
}
/** Two reads of one measurement: the same reading is the reading; two different ones are "could not check". */
export function stableOf(first: PageMeasureVerdict, second: PageMeasureVerdict): PageMeasureVerdict {
  return stableKey(first) === stableKey(second) ? second : { result: "not_run", measured: { reason: "unstable_read" } };
}

// ---- locators

const folded = (text: string) => text.replace(/\s+/gu, " ").trim();
const escapeForPattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** A plan locator as Playwright's own locator, and, for a text locator with a case rule, the rendered-text test each match must also meet. Undefined for a role off the fixed list. */
export function measureLocatorOf(page: Page, by: MeasureLocator): { locator: Locator; rendered?: (innerText: string) => boolean } | undefined {
  const exact = by.exact === true;
  const caseSensitive = exact || by.caseSensitive === true;
  if ("role" in by) {
    if (!ROLES.has(by.role)) return undefined;
    // A role's name is the accessible name. Playwright's `exact` is whole and case-sensitive; a pattern with no flags is a case-sensitive part.
    const name = exact ? by.name : caseSensitive ? new RegExp(escapeForPattern(folded(by.name)), "u") : by.name;
    return { locator: page.getByRole(by.role, { name, ...(exact ? { exact: true } : {}) }) };
  }
  if (!caseSensitive) return { locator: page.getByText(by.text) };
  // The any-case match is a superset of the case-sensitive one (letter case is all `text-transform` changes); each match is then held to its RENDERED text.
  const wanted = folded(by.text);
  return { locator: page.getByText(by.text), rendered: (innerText) => (exact ? folded(innerText) === wanted : folded(innerText).includes(wanted)) };
}

// ---- reading the page

// The few DOM shapes the in-page functions use (this package compiles without the DOM library). Each in-page function takes the page's globals from `globalThis` itself, since it runs in the page, not here.
type Rgba = [number, number, number, number];
interface DomRect { left: number; top: number; width: number; height: number }
interface DomStyle { getPropertyValue(name: string): string; getPropertyPriority(name: string): string; setProperty(name: string, value: string, priority?: string): void; opacity: string; color: string; backgroundColor: string; backgroundImage: string; cssText: string }
interface DomElement {
  getBoundingClientRect(): DomRect; parentElement: DomElement | null; contains(other: DomElement | null): boolean; getAttribute(name: string): string | null; setAttribute(name: string, value: string): void;
  closest(selector: string): DomElement | null; matches(selector: string): boolean; tagName: string; style: DomStyle; appendChild(node: DomElement): void; remove(): void; disabled?: boolean; checked?: boolean; type?: string; open?: boolean;
}
interface DomCanvasContext { clearRect(x: number, y: number, w: number, h: number): void; fillRect(x: number, y: number, w: number, h: number): void; fillStyle: string; getImageData(x: number, y: number, w: number, h: number): { data: ArrayLike<number> } }
interface DomCanvas extends DomElement { width: number; height: number; getContext(kind: "2d", options: object): DomCanvasContext | null }
interface DomAnimation { effect: { getComputedTiming(): { endTime?: number | string } } | null; finish(): void; cancel(): void }
interface DomDocument {
  createElement(tag: string): DomCanvas; activeElement: DomElement | null; elementFromPoint(x: number, y: number): DomElement | null; elementsFromPoint(x: number, y: number): DomElement[];
  documentElement: DomElement & { scrollWidth: number; clientWidth: number }; body: (DomElement & { scrollWidth: number }) | null; fonts: { ready: Promise<unknown>; status: string }; getAnimations(): DomAnimation[]; querySelectorAll(selector: string): Iterable<DomElement>;
}
type AxeRun = (context: unknown, options: unknown) => Promise<{ violations: unknown[]; incomplete: unknown[]; passes: unknown[] }>;
interface DomWindow { document: DomDocument; getComputedStyle(element: DomElement): DomStyle; innerWidth: number; innerHeight: number; scrollX: number; scrollY: number; scrollTo(x: number, y: number): void; axe?: { run: AxeRun } }

/** What one element reads as, in the page. Self-contained: it runs in the page and returns numbers and the raw computed value (which never leaves this module). */
type ElementReading = { box: Box; opacity: number; covered: boolean | undefined; raw: string; rgba: Rgba | undefined; state: Record<string, boolean>; stack?: Array<{ rgba: Rgba; image: boolean }>; text?: Rgba | undefined };
type ReadArg = { property: string | undefined; colour: boolean; stack: boolean };

function readElementInPage(node: unknown, arg: ReadArg): ElementReading {
  const element = node as DomElement;
  const view = globalThis as unknown as DomWindow;
  const { document } = view;
  const getComputedStyle = (target: DomElement) => view.getComputedStyle(target);
  const canvas = document.createElement("canvas");
  canvas.width = 1; canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const rgbaOf = (value: string): Rgba | undefined => {
    if (context === null) return undefined;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "rgba(0, 0, 0, 0)";
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const data = context.getImageData(0, 0, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, data[3] ?? 0];
  };
  // The box is read first, in document coordinates, before anything moves: a read never scrolls a container (scrolling an `overflow: hidden` box would bring a clipped element into view and change what is measured).
  // Only the window may scroll, and only vertically, so the hit test and the colour stack can look at the element's centre; document coordinates do not move with it.
  const first = element.getBoundingClientRect();
  const box: Box = [first.left + view.scrollX, first.top + view.scrollY, first.width, first.height];
  let rect = first;
  const centre = () => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  const inView = () => { const { x, y } = centre(); return x >= 0 && y >= 0 && x < view.innerWidth && y < view.innerHeight; };
  // The window's scroll is put back before the read returns: the desktop picture is taken after the reads, and must show the page where the app left it.
  const scrolledFrom = [view.scrollX, view.scrollY] as const;
  if (!inView() && rect.width > 0 && rect.height > 0) { view.scrollTo(view.scrollX, Math.max(0, box[1] + rect.height / 2 - view.innerHeight / 2)); rect = element.getBoundingClientRect(); }
  let opacity = 1;
  for (let item: DomElement | null = element; item !== null; item = item.parentElement) opacity *= Number.parseFloat(getComputedStyle(item).opacity) || 0;
  const { x, y } = centre();
  const hit = inView() ? document.elementFromPoint(x, y) : null;
  const covered = inView() ? !(hit !== null && (hit === element || element.contains(hit))) : undefined;
  const style = getComputedStyle(element);
  const raw = arg.property === undefined ? "" : style.getPropertyValue(arg.property);
  const disabled = element.disabled === true || element.getAttribute("aria-disabled") === "true" || element.closest("fieldset[disabled]") !== null;
  const checked = (element.type === "checkbox" || element.type === "radio") ? element.checked === true : element.getAttribute("aria-checked") === "true";
  const state = {
    focused: document.activeElement === element, focusWithin: element.matches(":focus-within"), disabled, checked, pressed: element.getAttribute("aria-pressed") === "true",
    expanded: element.getAttribute("aria-expanded") === "true" || (element.tagName === "DETAILS" && element.open === true),
  };
  const reading: ElementReading = { box, opacity, covered, raw, rgba: arg.colour ? rgbaOf(raw) : undefined, state };
  if (arg.stack && inView()) {
    // The layers under the element's centre, from the element down: what its text is drawn on, whatever the positioning (a sibling's background counts, as axe-core reads it).
    const below = document.elementsFromPoint(x, y);
    const from = below.findIndex((item) => item === element || element.contains(item));
    reading.stack = (from < 0 ? [] : below.slice(from)).filter((item) => item === element || item.contains(element) || !element.contains(item)).map((item) => {
      const layer = getComputedStyle(item);
      return { rgba: rgbaOf(layer.backgroundColor) ?? [0, 0, 0, 0], image: layer.backgroundImage !== "none" && layer.backgroundImage !== "" };
    });
    reading.text = rgbaOf(style.color);
  }
  if (view.scrollX !== scrolledFrom[0] || view.scrollY !== scrolledFrom[1]) view.scrollTo(scrolledFrom[0], scrolledFrom[1]);
  return reading;
}

type Shown = { element: Locator; reading: ElementReading };
/** The shown matches of a locator (Playwright visible, effective opacity above zero, the rendered-text rule when there is one), each with its reading; covered ones left out when `uncovered`. */
async function shownOf(page: Page, by: MeasureLocator, arg: ReadArg, uncovered: boolean, stepMs: number): Promise<Shown[] | undefined> {
  const found = measureLocatorOf(page, by);
  if (found === undefined) return undefined;
  const count = Math.min(await found.locator.count(), MATCHES_MAX);
  const shown: Shown[] = [];
  for (let index = 0; index < count; index += 1) {
    const element = found.locator.nth(index);
    if (!(await element.isVisible())) continue;
    if (found.rendered !== undefined && !found.rendered(await element.innerText({ timeout: stepMs }))) continue;
    const reading = await element.evaluate(readElementInPage, arg, { timeout: stepMs });
    if (reading.opacity <= 0) continue;
    if (uncovered && reading.covered === true) continue;
    shown.push({ element, reading });
  }
  return shown;
}

const numberOf = (property: string, raw: string): number | undefined => {
  if (!NUMBER_PROPERTIES.has(property)) return undefined;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : undefined;
};
const rgbOf = (rgba: readonly number[] | undefined): Rgb | undefined => (rgba === undefined ? undefined : [rgba[0]!, rgba[1]!, rgba[2]!]);

export interface MeasureOptions {
  stepMs: number;
  /** BV1's hue-family table; absent, a family comparator is "could not check". */
  familyOf?: FamilyOf | undefined;
  /** axe-core's source (the pinned package's `axe.min.js`); absent, `axeRulePasses` is "could not check" (`no_rule_engine`). */
  axeSource?: string | undefined;
}

/** One read of one measurement (the stable-read rule reads it twice). */
export async function measureOnce(page: Page, assertion: PageMeasureAssertion, options: MeasureOptions): Promise<PageMeasureVerdict> {
  const { stepMs } = options;
  const out = (judgement: Judged, measured: PageMeasured = {}): PageMeasureVerdict => ({ result: judgement.result, measured: { ...measured, ...(judgement.reason === undefined ? {} : { reason: judgement.reason }) } });
  switch (assertion.kind) {
    case "style": {
      const colour = COLOUR_PROPERTIES.has(assertion.property);
      const shown = await shownOf(page, assertion.by, { property: assertion.property, colour, stack: false }, true, stepMs);
      if (shown === undefined) return out({ result: "not_run", reason: "not_measurable" });
      let other: Rgb | undefined;
      if ("colourDiffersFrom" in assertion.is) {
        const others = await shownOf(page, assertion.is.colourDiffersFrom, { property: assertion.property, colour: true, stack: false }, true, stepMs);
        if (others === undefined) return out({ result: "not_run", reason: "not_measurable" });
        const colours = new Set(others.map((item) => JSON.stringify(rgbOf(item.reading.rgba))));
        if (colours.size > 1) return out({ result: "not_run", reason: "several_values" });
        other = others.length === 0 ? undefined : rgbOf(others[0]!.reading.rgba);
      }
      const measuredOf = (reading: ElementReading): PageMeasured & { alpha?: number } => ({
        ...(reading.rgba === undefined ? {} : { colour: rgbOf(reading.rgba)!, alpha: reading.rgba[3] }),
        ...(numberOf(assertion.property, reading.raw) === undefined ? {} : { value: numberOf(assertion.property, reading.raw)! }),
        ...(keywordOf(assertion.property, reading.raw) === undefined ? {} : { keyword: keywordOf(assertion.property, reading.raw)! }),
      });
      const verdicts = shown.map((item) => judgeStyle(assertion.is, measuredOf(item.reading), other, options.familyOf));
      const first: PageMeasured & { alpha?: number } = shown.length === 0 ? {} : measuredOf(shown[0]!.reading);
      delete first.alpha;
      return out(agreed(verdicts), first);
    }
    case "layout": {
      const viewportWidth = page.viewportSize()?.width ?? PAGE_MEASURE_VIEWPORTS.desktop.width;
      const notCovered = assertion.relation === "notCovered";
      const shown = await shownOf(page, assertion.by, { property: undefined, colour: false, stack: false }, !notCovered, stepMs);
      if (shown === undefined) return out({ result: "not_run", reason: "not_measurable" });
      if (notCovered) return out(agreed(shown.map((item) => (item.reading.covered === undefined ? { result: "not_run", reason: "not_measurable" } : judged(!item.reading.covered)))), shown.length === 0 ? {} : { box: shown[0]!.reading.box });
      let reference: Box | undefined;
      if (assertion.of !== undefined) {
        const others = await shownOf(page, assertion.of, { property: undefined, colour: false, stack: false }, true, stepMs);
        if (others === undefined) return out({ result: "not_run", reason: "not_measurable" });
        if (others.length > 1) return out({ result: "not_run", reason: "several_values" });
        reference = others[0]?.reading.box;
        if (reference === undefined) return out({ result: "fail" });
      } else if (!["inViewportHalf", "widthAtMost"].includes(assertion.relation)) return out({ result: "not_run", reason: "not_measurable" });
      const relation = assertion.relation as Exclude<MeasureLayoutRelation, "notCovered">;
      return out(agreed(shown.map((item) => judgeLayout(relation, item.reading.box, reference, { ...assertion, viewportWidth }))), shown.length === 0 ? {} : { box: shown[0]!.reading.box });
    }
    case "fits": {
      const widths = await page.evaluate(() => {
        const { document } = globalThis as unknown as DomWindow;
        return { scroll: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0), client: document.documentElement.clientWidth };
      });
      const overflowPx = Math.max(0, widths.scroll - widths.client);
      let inside = true;
      for (const by of assertion.inside ?? []) {
        const shown = await shownOf(page, by, { property: undefined, colour: false, stack: false }, false, stepMs);
        if (shown === undefined) return out({ result: "not_run", reason: "not_measurable" }, { overflowPx });
        if (shown.length === 0 || shown.some((item) => item.reading.box[0] < -0.5 || item.reading.box[0] + item.reading.box[2] > widths.client + 0.5)) inside = false;
      }
      return out(judged(overflowPx === 0 && inside), { overflowPx });
    }
    case "state": return out(...await stateOf(page, assertion, stepMs));
    case "accessible": return accessibleOf(page, assertion, options, out);
  }
}

async function stateOf(page: Page, assertion: Extract<PageMeasureAssertion, { kind: "state" }>, stepMs: number): Promise<[Judged, PageMeasured?]> {
  const wanted = assertion.value ?? true;
  if (assertion.state === "urlIs") {
    if (assertion.path === undefined) return [{ result: "not_run", reason: "not_measurable" }];
    const pathOf = (value: string) => { const path = new URL(value, "http://page.invalid").pathname; return path.length > 1 ? path.replace(/\/+$/u, "") : path; };
    const holds = pathOf(page.url()) === pathOf(assertion.path);
    return [judged(holds === wanted), { state: holds }];
  }
  if (assertion.state === "dialogOpen") {
    const dialogs = assertion.by === undefined ? page.getByRole("dialog").or(page.getByRole("alertdialog")) : measureLocatorOf(page, assertion.by)?.locator;
    if (dialogs === undefined) return [{ result: "not_run", reason: "not_measurable" }];
    let open = false;
    const count = Math.min(await dialogs.count(), MATCHES_MAX);
    for (let index = 0; index < count && !open; index += 1) open = await dialogs.nth(index).isVisible();
    return [judged(open === wanted), { state: open }];
  }
  if (assertion.by === undefined) return [{ result: "not_run", reason: "not_measurable" }];
  const shown = await shownOf(page, assertion.by, { property: undefined, colour: false, stack: false }, false, stepMs);
  if (shown === undefined) return [{ result: "not_run", reason: "not_measurable" }];
  const key = assertion.state;
  return [agreed(shown.map((item) => judged((item.reading.state[key] === true) === wanted))), shown.length === 0 ? {} : { state: shown[0]!.reading.state[key] === true }];
}

/** Whether two locators hold the same element (identity, in the page). */
async function sameElementIn(candidates: Locator, element: Locator, stepMs: number): Promise<boolean> {
  const handle = await element.elementHandle({ timeout: stepMs });
  if (handle === null) return false;
  try {
    const count = Math.min(await candidates.count(), MATCHES_MAX);
    for (let index = 0; index < count; index += 1) if (await candidates.nth(index).evaluate((node, other) => node === other, handle, { timeout: stepMs })) return true;
    return false;
  } finally { await handle.dispose(); }
}

async function accessibleOf(page: Page, assertion: Extract<PageMeasureAssertion, { kind: "accessible" }>, options: MeasureOptions, out: (judgement: Judged, measured?: PageMeasured) => PageMeasureVerdict): Promise<PageMeasureVerdict> {
  const { stepMs } = options;
  if (assertion.check === "axeRulePasses") return out(...await axeRuleOf(page, assertion, options));
  if (assertion.by === undefined) return out({ result: "not_run", reason: "not_measurable" });
  const stack = assertion.check === "contrastAtLeast";
  const shown = await shownOf(page, assertion.by, { property: undefined, colour: false, stack }, stack, stepMs);
  if (shown === undefined) return out({ result: "not_run", reason: "not_measurable" });
  if (shown.length === 0) return out({ result: "fail" });
  switch (assertion.check) {
    case "hasName": case "hasRole": {
      const role = assertion.check === "hasRole" ? assertion.role : ("role" in assertion.by ? assertion.by.role : undefined);
      if (role === undefined || !ROLES.has(role) || (assertion.check === "hasName" && assertion.name === undefined)) return out({ result: "not_run", reason: "not_measurable" });
      const candidates = assertion.check === "hasName" ? page.getByRole(role, { name: assertion.name!, exact: true }) : page.getByRole(role);
      const verdicts: Judged[] = [];
      for (const item of shown) verdicts.push(judged(await sameElementIn(candidates, item.element, stepMs)));
      return out(agreed(verdicts));
    }
    case "targetAtLeast": {
      if (assertion.px === undefined) return out({ result: "not_run", reason: "not_measurable" });
      return out(agreed(shown.map((item) => judged(item.reading.box[2] >= assertion.px! && item.reading.box[3] >= assertion.px!))), { box: shown[0]!.reading.box });
    }
    case "contrastAtLeast": {
      if (assertion.ratio === undefined) return out({ result: "not_run", reason: "not_measurable" });
      const verdicts: Judged[] = [];
      let ratio: number | undefined;
      for (const item of shown) {
        const { stack: layers, text } = item.reading;
        if (layers === undefined || layers.length === 0 || text === undefined) { verdicts.push({ result: "not_run", reason: "not_measurable" }); continue; }
        if (item.reading.opacity < 1) { verdicts.push({ result: "not_run", reason: "not_opaque" }); continue; }
        const backdrop = backdropOf(layers);
        if (backdrop === "gradient") { verdicts.push({ result: "not_run", reason: "gradient_background" }); continue; }
        const measured = contrastRatio(composite(text, backdrop), backdrop);
        ratio ??= measured;
        verdicts.push(judged(measured >= assertion.ratio));
      }
      return out(agreed(verdicts), ratio === undefined ? {} : { ratio: round(ratio, 0.01) });
    }
  }
}

async function axeRuleOf(page: Page, assertion: Extract<PageMeasureAssertion, { kind: "accessible" }>, options: MeasureOptions): Promise<[Judged]> {
  if (options.axeSource === undefined) return [{ result: "not_run", reason: "no_rule_engine" }];
  if (assertion.rule === undefined || !(PAGE_AXE_RULES as readonly string[]).includes(assertion.rule)) return [{ result: "not_run", reason: "not_measurable" }];
  // The engine is loaded through the browser's own evaluation (not a script tag), so a page's content policy cannot refuse it, and nothing of the page's is read but the rule's counts.
  const loaded = await page.evaluate(() => typeof (globalThis as unknown as DomWindow).axe === "object");
  if (!loaded) await page.evaluate(options.axeSource);
  type Counts = { violations: number; incomplete: number; passes: number } | undefined;
  // Runs in the page: the one rule, on the element (or the document), and only the three counts come back.
  const runRule = async (root: unknown, rule: string): Promise<Counts> => {
    const { axe } = globalThis as unknown as DomWindow;
    if (axe === undefined) return undefined;
    const result = await axe.run(root, { runOnly: { type: "rule", values: [rule] }, iframes: false, resultTypes: ["violations", "incomplete", "passes"] });
    return { violations: result.violations.length, incomplete: result.incomplete.length, passes: result.passes.length };
  };
  let counts: Counts;
  if (assertion.by === undefined) counts = await page.evaluate(async ([rule]) => {
    const { axe, document } = globalThis as unknown as DomWindow;
    if (axe === undefined) return undefined;
    const result = await axe.run(document, { runOnly: { type: "rule", values: [rule] }, iframes: false, resultTypes: ["violations", "incomplete", "passes"] });
    return { violations: result.violations.length, incomplete: result.incomplete.length, passes: result.passes.length };
  }, [assertion.rule] as const);
  else {
    const shown = await shownOf(page, assertion.by, { property: undefined, colour: false, stack: false }, false, options.stepMs);
    if (shown === undefined) return [{ result: "not_run", reason: "not_measurable" }];
    if (shown.length !== 1) return [shown.length === 0 ? { result: "fail" } : { result: "not_run", reason: "several_values" }];
    counts = await shown[0]!.element.evaluate(runRule, assertion.rule, { timeout: options.stepMs });
  }
  if (counts === undefined) return [{ result: "not_run", reason: "no_rule_engine" }];
  // axe-core's own three answers: a violation fails, "incomplete" needs a person (could not check), a pass passes; a rule with nothing to apply to proves nothing either way.
  if (counts.violations > 0) return [{ result: "fail" }];
  if (counts.incomplete > 0) return [{ result: "not_run", reason: "not_measurable" }];
  return [counts.passes > 0 ? { result: "pass" } : { result: "not_run", reason: "not_measurable" }];
}

// ---- determinism and the run of a page's measures

/** Loads the page's fonts and puts its animations at their end (finite) or cancels them (infinite), as Playwright's pictures do. False when the fonts did not load in time. */
export async function settleForMeasure(page: Page, ms: number): Promise<boolean> {
  return page.evaluate(async (wait) => {
    const { document } = globalThis as unknown as DomWindow;
    const fonts = await Promise.race([document.fonts.ready.then(() => true), new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), wait); })]);
    for (const animation of document.getAnimations()) {
      try {
        const timing = animation.effect?.getComputedTiming();
        if (timing !== undefined && Number.isFinite(timing.endTime)) animation.finish(); else animation.cancel();
      } catch { animation.cancel(); }
    }
    return fonts && document.fonts.status === "loaded";
  }, Math.max(1, ms));
}

/** The stable read: the measurement twice, `STABLE_GAP_MS` apart. */
export async function measureStable(page: Page, assertion: PageMeasureAssertion, options: MeasureOptions): Promise<PageMeasureVerdict> {
  const first = await measureOnce(page, assertion, options);
  await new Promise<void>((resolve) => { setTimeout(resolve, STABLE_GAP_MS); });
  return stableOf(first, await measureOnce(page, assertion, options));
}

const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

export interface EvaluateMeasuresInput extends MeasureOptions {
  /** When the shared wait ends: an assertion that has not passed by then keeps its last reading. */
  deadline: number;
  /** Run the live canary after a pass (the change's side). */
  canary?: boolean | undefined;
  /** The base side's readings of the same assertions, for the canary's planted value. */
  baseMeasured?: ReadonlyMap<string, PageMeasured> | undefined;
}

/** The verdicts and readings of a page's measures. Each is retried until it passes or the shared wait ends (a page that styles itself after the load is not failed early); each attempt is a stable read. */
export async function evaluateMeasures(page: Page, measures: readonly PageMeasureAssertion[], input: EvaluateMeasuresInput): Promise<Map<string, PageMeasureVerdict>> {
  const verdicts = new Map<string, PageMeasureVerdict>();
  if (measures.length === 0) return verdicts;
  const fontsReady = await settleForMeasure(page, Math.max(250, Math.min(2_000, input.deadline - Date.now())));
  if (!fontsReady) { for (const measure of measures) verdicts.set(measure.id, { result: "not_run", measured: { reason: "fonts_not_ready" } }); return verdicts; }
  let waiting = [...measures];
  for (;;) {
    const next: PageMeasureAssertion[] = [];
    for (const measure of waiting) {
      let verdict: PageMeasureVerdict;
      try { verdict = await measureStable(page, measure, input); } catch { verdict = { result: "not_run", measured: { reason: "not_measurable" } }; }
      verdicts.set(measure.id, verdict);
      if (verdict.result === "fail") next.push(measure);
    }
    waiting = next;
    if (waiting.length === 0 || Date.now() >= input.deadline) break;
    await pause(POLL_MS);
    await settleForMeasure(page, 250).catch(() => false);
  }
  if (input.canary === true) for (const measure of measures) {
    const verdict = verdicts.get(measure.id);
    if (verdict?.result !== "pass") continue;
    verdicts.set(measure.id, await withCanary(page, measure, verdict, input));
  }
  return verdicts;
}

// ---- the live canary

/** The value planted in place of the measured one: the base side's reading when it differs, else an inverted colour; undefined when no planted value means anything for this comparator. */
export function plantedValueOf(measure: Extract<PageMeasureAssertion, { kind: "style" }>, now: PageMeasured, base: PageMeasured | undefined): string | undefined {
  const css = (rgb: Rgb) => `rgb(${String(rgb[0])}, ${String(rgb[1])}, ${String(rgb[2])})`;
  if (COLOUR_PROPERTIES.has(measure.property)) {
    if (base?.colour !== undefined && now.colour !== undefined && colourDistance(base.colour, now.colour) > COLOUR_TOLERANCE_MAX) return css(base.colour);
    if ("colourDiffersFrom" in measure.is) return undefined;
    return now.colour === undefined ? undefined : css(now.colour.map((channel) => 255 - channel) as unknown as Rgb);
  }
  if (base?.keyword !== undefined && base.keyword !== "other" && base.keyword !== now.keyword) return base.keyword;
  if (base?.value !== undefined && base.value !== now.value) return measure.property === "font-size" ? `${String(base.value)}px` : String(base.value);
  return undefined;
}

/** A passing verdict after its canary: a canary still passing ("missed") withholds it (could not check, `canary_missed`); a caught or inapplicable canary keeps it, tagged. A canary never makes anything pass. */
export function canaryVerdict(verdict: PageMeasureVerdict, canary: NonNullable<PageMeasured["canary"]>): PageMeasureVerdict {
  if (verdict.result !== "pass") return verdict;
  return canary === "missed" ? { result: "not_run", measured: { ...verdict.measured, canary, reason: "canary_missed" } } : { ...verdict, measured: { ...verdict.measured, canary } };
}

/**
 * The canary's answer from the re-read of the broken page: only a FAIL is caught. A re-read that is itself "could not check" (the planted value made the reading unmeasurable, unstable or a family border) says nothing about
 * whether the check can tell the difference, so the pass is withheld, as for a canary that could not be run.
 */
export function canaryOfReread(again: PageMeasureVerdict): "caught" | "missed" | "unknown" {
  return again.result === "fail" ? "caught" : again.result === "pass" ? "missed" : "unknown";
}

async function withCanary(page: Page, measure: PageMeasureAssertion, verdict: PageMeasureVerdict, input: EvaluateMeasuresInput): Promise<PageMeasureVerdict> {
  const withheld: PageMeasureVerdict = { result: "not_run", measured: { ...verdict.measured, reason: "not_measurable" } };
  const tag = (canary: NonNullable<PageMeasured["canary"]> | "unknown"): PageMeasureVerdict => (canary === "unknown" ? withheld : canaryVerdict(verdict, canary));
  try {
    if (measure.kind === "fits") {
      // An element wider than the viewport, on the page's body, in the browser only.
      const planted = await page.evaluate(() => {
        const { document } = globalThis as unknown as DomWindow;
        const node = document.createElement("div");
        node.setAttribute("data-rovara-canary", "");
        node.style.cssText = "display:block !important; position:static !important; flex:none !important; width:calc(100vw + 200px) !important; min-width:calc(100vw + 200px) !important; max-width:none !important; height:1px !important; visibility:hidden !important;";
        (document.body ?? document.documentElement).appendChild(node);
        return true;
      });
      if (!planted) return tag("not_applicable");
      try {
        const again = await measureOnce(page, measure, input);
        return tag(canaryOfReread(again));
      } finally { await page.evaluate(() => { for (const node of (globalThis as unknown as DomWindow).document.querySelectorAll("[data-rovara-canary]")) node.remove(); }); }
    }
    if (measure.kind !== "style") return tag("not_applicable");
    const value = plantedValueOf(measure, verdict.measured, input.baseMeasured?.get(measure.id));
    if (value === undefined) return tag("not_applicable");
    const found = measureLocatorOf(page, measure.by);
    if (found === undefined) return tag("not_applicable");
    const count = Math.min(await found.locator.count(), MATCHES_MAX);
    const saved: Array<{ index: number; previous: [string, string, string, string] }> = [];
    try {
      for (let index = 0; index < count; index += 1) {
        const previous = await found.locator.nth(index).evaluate((element, { property, planted }) => {
          const style = (element as DomElement).style;
          const before: [string, string, string, string] = [style.getPropertyValue(property), style.getPropertyPriority(property), style.getPropertyValue("transition"), style.getPropertyPriority("transition")];
          style.setProperty("transition", "none", "important");
          style.setProperty(property, planted, "important");
          return before;
        }, { property: measure.property, planted: value }, { timeout: input.stepMs });
        saved.push({ index, previous });
      }
      const again = await measureOnce(page, measure, input);
      return tag(canaryOfReread(again));
    } finally {
      for (const { index, previous } of saved) {
        await found.locator.nth(index).evaluate((element, { property, before }) => {
          const style = (element as DomElement).style;
          style.setProperty(property, before[0], before[1]);
          style.setProperty("transition", before[2], before[3]);
        }, { property: measure.property, before: previous }, { timeout: input.stepMs }).catch(() => undefined);
      }
    }
  } catch {
    // A canary that could not be run says nothing about the check: never a pass by default, so the reading is withheld.
    return withheld;
  }
}
