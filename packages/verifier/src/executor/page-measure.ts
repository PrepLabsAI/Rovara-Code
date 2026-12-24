// Typed browser assertions, the executor's half (BV2), on BV1's contract (`page-measures.ts`, `page-measure-judge.ts`, `page-measure-policy.ts`). The executor MEASURES and sends the raw reads; BV1's judge recomputes every
// verdict from them. Nothing here decides a proof.
//
// What is read, per expectation kind (`PageMeasuredValue`, numbers, booleans and fixed enums only; no page text leaves):
//   visible, hidden  a shown match (`flag` true) or none (`absent`); text: whether a shown match's whole rendered text equals the words.
//   style            the resolved value of one allow-listed property: a colour WITH its alpha (BV1's judge says a transparent colour fails), a number, or a keyword of the property's list (`other` otherwise);
//                    `colourDiffersFrom` reads both colours (`colourPair`).
//   layout           both boxes and the screen size (`boxes`; a distance is worked out from them by the judge, and a pass is held to what is drawn of the two elements: `gapReadOf`), or, for `notCovered`, whether the element is on top at its centre (`flag`).
//   fits             the page's scroll width and client width, and one box per named element (`overflow`).
//   state            the state's current value (`flag`); `urlIs` whether the path is the one named.
//   accessible       role or name equal (`flag`), the text and background colours (`contrast`), the box (`boxes`), axe-core's two counts (`axe`).
//   focusTrap        the four facts of the WAI-ARIA dialog pattern (`focusTrap`).
//
// Security: every read, every element lookup and axe-core itself run in an ISOLATED world of the page (CDP `Page.createIsolatedWorld`), with our own pinned axe-core loaded into that world only (`page-measure-kit.ts`). The
// page's scripts share the DOM but not that world's JavaScript: they cannot spoof `getComputedStyle`, `getBoundingClientRect`, `elementFromPoint` or `window.axe` there. Typed steps act through the browser's own input
// (Playwright's mouse and keyboard), at points the isolated world measured.
//
// Determinism (section 6.2): measure visits run in their own context (reduced motion, light scheme, UTC, en-US, scale 1: `MEASURE_CONTEXT_OPTIONS`), never the picture's; before any read the fonts are loaded and animations put at
// their end. Each read is taken `policy.stableReads` times, `STABLE_GAP_MS` apart; reads that differ are "couldn't check" (`unstable_read`).
//
// Several shown matches: one read when their judgements agree (the first match's), "couldn't check" (`matches_differ`) when they do not. For style, layout and contrast a covered match does not count (a styled twin under
// an overlay never stands in for the shown element).
//
// The live canary (section 6.4), on the change's side after a pass, for the kinds the policy names: a value that would FAIL the check (the base side's read, else a contrasting one, chosen by BV1's own judge) is planted
// in the browser only, the check is read again (fail: `caught`; pass: `not_caught`; anything else: `not_run`), and the page is put back and CHECKED. A restore that does not check out is surfaced (`canaryRestoreFailed`), the
// canary reads `not_run`, and no later canary runs on that page. Canaries run only in measure visits, which are never recorded or photographed: no picture or video can show a planted value.
import type { CDPSession, Page } from "playwright-core";
import {
  PAGE_STYLE_PROPERTIES, isPageGapTest, judgePageMeasure, pageViewportKeyOf, pageViewportSizeOf, parsePageColour,
  type PageColour, type PageGapTest, type PageJudgeCouldNotCheck, type PageMeasureAssertion, type PageMeasureCouldNotCheck, type PageMeasureExpectation, type PageMeasureLocator, type PageMeasureOutcome, type PageMeasurePolicy,
  type PageMeasureRun, type PageMeasureSide, type PageMeasureStep, type PageMeasuredValue, type PageStyleValueType, type PageViewportSize,
} from "@agentx/contracts";
import { installMeasureKit, type KitElementReading, type KitLocator, type MeasureKit } from "./page-measure-kit.js";

/** The fixed environment of a measure visit (not of the pictures: a picture's context is left as it was, so today's pictures do not change). */
export const MEASURE_CONTEXT_OPTIONS = { reducedMotion: "reduce", colorScheme: "light", timezoneId: "UTC", locale: "en-US", deviceScaleFactor: 1 } as const;
/** The time between two reads of one measurement. */
export const STABLE_GAP_MS = 120;
const POLL_MS = 100;
/** How long a positive measurement may take to hold after the load (a page that styles itself late), never more than a third of what the visit has. Below the least, nothing is concluded. As rung 2. */
export const MEASURE_SETTLE_MS = 3_000;
export const MEASURE_MIN_SETTLE_MS = 1_500;
const WORLD_NAME = "rovara-measure";
/** How long after a canary's restore the page is checked again. */
const RESTORE_CHECK_MS = 50;

export type CanaryResult = "caught" | "not_caught" | "not_run";
/** One side of one assertion, as the executor gives it: BV1's side, and on the change's side the canary. */
export interface MeasureSideAnswer { id: string; viewport: PageViewportSize; side: PageMeasureSide; canary?: CanaryResult }
/** What a driver answers for one page's measure checks on one side. */
export interface MeasureAnswer { measures: MeasureSideAnswer[]; canaryRestoreFailed?: string[] }

type Read = { value: PageMeasuredValue } | { couldNot: PageMeasureCouldNotCheck };
const value = (measured: PageMeasuredValue): Read => ({ value: measured });
const couldNot = (reason: PageMeasureCouldNotCheck): Read => ({ couldNot: reason });
const ABSENT_ELEMENT: Read = value({ type: "absent", what: "element" });
const flag = (on: boolean): Read => value({ type: "flag", value: on });
const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

// ---- the isolated world

/** The kit's methods, called in the isolated world. A navigation (a step that follows a link) makes a new world on the next call. */
export interface MeasureWorld { call<K extends keyof MeasureKit>(method: K, ...args: Parameters<MeasureKit[K]>): Promise<Awaited<ReturnType<MeasureKit[K]>>> }

const GONE = /Cannot find context|Execution context was destroyed|context with specified id|Inspected target navigated/iu;

/** Opens the isolated world of a page's main frame with our pinned axe-core (when given) and the kit in it. Nothing is evaluated in the page's own world. */
export function openMeasureWorld(page: Page, axeSource: string | undefined): MeasureWorld {
  let session: CDPSession | undefined;
  let contextId: number | undefined;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) contextId = undefined; });
  const evaluate = async (expression: string, id: number): Promise<unknown> => {
    const answer = await session!.send("Runtime.evaluate", { expression, contextId: id, returnByValue: true, awaitPromise: true });
    if (answer.exceptionDetails !== undefined) throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
    return answer.result.value;
  };
  const ensure = async (): Promise<number> => {
    if (contextId !== undefined) return contextId;
    session ??= await page.context().newCDPSession(page);
    const { frameTree } = await session.send("Page.getFrameTree");
    const { executionContextId } = await session.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: WORLD_NAME, grantUniveralAccess: false });
    if (axeSource !== undefined) await evaluate(`${axeSource}\n;void 0`, executionContextId);
    await evaluate(`(${installMeasureKit.toString()})()`, executionContextId);
    contextId = executionContextId;
    return executionContextId;
  };
  return {
    async call(method, ...args) {
      const expression = `globalThis.__rovaraMeasureKit.${method}(${args.map((arg) => JSON.stringify(arg ?? null)).join(", ")})`;
      for (let attempt = 0; ; attempt += 1) {
        try { return await evaluate(expression, await ensure()) as never; } catch (error) {
          if (attempt > 0 || !GONE.test(String(error))) throw error;
          contextId = undefined;
        }
      }
    },
  };
}

// ---- reading one measurement

const asKit = (by: PageMeasureLocator): KitLocator => by;
const boxOf = (box: readonly [number, number, number, number]) => ({ x: box[0], y: box[1], width: box[2], height: box[3] });
const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const verdictKey = (expectation: PageMeasureExpectation, read: Read, policy: PageMeasurePolicy): string => {
  if ("couldNot" in read) return `cnc:${read.couldNot}`;
  const judged = judgePageMeasure(expectation, read.value, policy);
  return judged.verdict === "could_not_check" ? `cnc:${judged.reason}` : judged.verdict;
};

/**
 * LOC: why a lookup found nothing to read (`found: false`): a container locator's own fault (its anchor matched more than one shown element: `anchor_ambiguous`; no container surrounds it: `no_container`), else "not read". Each is
 * "couldn't check", never a pass and never a failure.
 */
async function unfound(world: MeasureWorld): Promise<Read> {
  const fault = await world.call("fault").catch(() => undefined);
  return couldNot(fault === "anchor_ambiguous" || fault === "no_container" ? fault : "not_run");
}

/** Several matches give one read when their judgements agree (the first's); otherwise "couldn't check". None is `absent`. */
function agreed(expectation: PageMeasureExpectation, reads: readonly Read[], policy: PageMeasurePolicy): Read {
  const [first] = reads;
  if (first === undefined) return ABSENT_ELEMENT;
  const key = verdictKey(expectation, first, policy);
  return reads.every((read) => verdictKey(expectation, read, policy) === key) ? first : couldNot("matches_differ");
}

/** The one element a reference names (the other side of a relation, an element `fits` names): its reading, none, or several that differ. */
async function oneElement(world: MeasureWorld, by: PageMeasureLocator, request: { property?: string; uncovered: boolean; drawn?: boolean }): Promise<KitElementReading | "none" | "differ" | "unresolved"> {
  const read = await world.call("read", { by: asKit(by), uncovered: request.uncovered, opacity: true, ...(request.drawn === true ? { drawn: true } : {}), ...(request.property === undefined ? {} : { property: request.property, colour: true }) });
  if (!read.found) return "unresolved";
  const [first, ...rest] = read.elements;
  if (first === undefined) return "none";
  return rest.every((other) => sameJson(other.box, first.box) && sameJson(other.drawn, first.drawn) && other.raw === first.raw) || (request.property !== undefined && rest.every((other) => other.raw === first.raw)) ? first : "differ";
}

/** A resolved colour: the executor's parser on the computed value, else on the browser's own sRGB of it (a value just outside sRGB, as the screen shows it). Undefined when neither parses: never a guess. */
export const colourOfRaw = (raw: string, srgb: string | undefined): PageColour | undefined => parsePageColour(raw.trim().toLowerCase()) ?? (srgb === undefined || srgb === "" ? undefined : parsePageColour(srgb));

const NUMBER = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px)?$/iu;
const KEYWORD = /^[a-z-]{1,32}$/u;

/** A raw computed value as the typed read of its property's value type. A value the parser does not know is "couldn't check", never a guess. */
export function styleReadOf(spec: PageStyleValueType, raw: string, srgb?: string): Read {
  const text = raw.trim().toLowerCase();
  if (spec.type === "colour") { const colour = colourOfRaw(raw, srgb); return colour === undefined ? couldNot("unparsed_value") : value({ type: "colour", colour }); }
  if (spec.type === "number") { const match = NUMBER.exec(text); return match === null ? couldNot("unparsed_value") : value({ type: "number", value: Number(match[1]) }); }
  const keyword = text.replace(/\s+/gu, " ");
  return value({ type: "keyword", value: spec.keywords.includes(keyword) && KEYWORD.test(keyword) ? keyword : "other" });
}

async function readStyle(world: MeasureWorld, expectation: Extract<PageMeasureExpectation, { kind: "style" }>, policy: PageMeasurePolicy): Promise<Read> {
  const spec: PageStyleValueType = PAGE_STYLE_PROPERTIES[expectation.property];
  const read = await world.call("read", { by: asKit(expectation.by), property: expectation.property, colour: spec.type === "colour", uncovered: true, opacity: true });
  if (!read.found) return unfound(world);
  const subjects = read.elements.map((element) => styleReadOf(spec, element.raw, element.srgb));
  if (expectation.test.op !== "colourDiffersFrom") return agreed(expectation, subjects, policy);
  const other = await oneElement(world, expectation.test.from, { property: expectation.property, uncovered: true });
  if (other === "unresolved") return unfound(world);
  if (other === "differ") return couldNot("matches_differ");
  if (other === "none") return ABSENT_ELEMENT;
  const otherColour = colourOfRaw(other.raw, other.srgb);
  if (otherColour === undefined) return couldNot("unparsed_value");
  return agreed(expectation, subjects.map((subject) => ("value" in subject && subject.value.type === "colour" ? value({ type: "colourPair", subject: subject.value.colour, other: otherColour }) : subject)), policy);
}

/** How far something may be drawn outside its box and still count as in it: a rounding of the layout, never a spill a person sees. */
const DRAWN_ROUNDING_PX = 0.1;
const nearlySame = (box: readonly number[], drawn: readonly number[]): boolean => [drawn[0]! - box[0]!, drawn[1]! - box[1]!, drawn[0]! + drawn[2]! - box[0]! - box[2]!, drawn[1]! + drawn[3]! - box[1]! - box[3]!].every((off) => Math.abs(off) <= DRAWN_ROUNDING_PX);

/**
 * GAP: a distance the two BOXES meet must also be met by what is DRAWN of them, or it is "couldn't check" (never a pass): content that spills out of its panel fills the space, and for "at most" an edge that does not show (padding of a
 * wrapper with no background) makes the space look wider than the boxes say. Only a pass is held to it: a failure stays one.
 */
function gapReadOf(expectation: PageMeasureExpectation, test: PageGapTest, element: KitElementReading, other: KitElementReading, viewport: PageViewportSize, policy: PageMeasurePolicy): Read {
  const boxes = (subject: KitElementReading["box"], second: KitElementReading["box"]) => ({ type: "boxes" as const, subject: boxOf(subject), other: boxOf(second), viewport: { ...viewport } });
  const passes = (subject: KitElementReading["box"], second: KitElementReading["box"]): boolean => judgePageMeasure(expectation, boxes(subject, second), policy).verdict === "pass";
  const read = value(boxes(element.box, other.box));
  if (!passes(element.box, other.box)) return read;
  const [mine, theirs] = [element.drawn, other.drawn];
  if (mine === undefined || theirs === undefined) return couldNot("not_run");
  const drawnBox = (box: KitElementReading["box"], drawn: KitElementReading["box"]) => (nearlySame(box, drawn) ? box : drawn);
  if (!passes(drawnBox(element.box, mine.outer), drawnBox(other.box, theirs.outer))) return couldNot("gap_content_spills");
  if (test.op === "gapAtLeast") return read;
  if (mine.inner === null || theirs.inner === null || !passes(drawnBox(element.box, mine.inner), drawnBox(other.box, theirs.inner))) return couldNot("gap_edge_not_shown");
  return read;
}

async function readLayout(world: MeasureWorld, expectation: Extract<PageMeasureExpectation, { kind: "layout" }>, viewport: PageViewportSize, policy: PageMeasurePolicy): Promise<Read> {
  const { test } = expectation;
  const notCovered = test.op === "notCovered";
  const gap = isPageGapTest(test) ? test : undefined;
  const drawn = gap === undefined ? {} : { drawn: true };
  const read = await world.call("read", { by: asKit(expectation.by), uncovered: !notCovered, opacity: true, ...drawn });
  if (!read.found) return unfound(world);
  if (notCovered) return agreed(expectation, read.elements.map((element) => (element.covered === undefined ? couldNot("page_not_painted") : flag(!element.covered))), policy);
  let other: ReturnType<typeof boxOf> | undefined;
  if ("of" in test) {
    const found = await oneElement(world, test.of, { uncovered: true, ...drawn });
    if (found === "unresolved") return unfound(world);
    if (found === "differ") return couldNot("matches_differ");
    if (found === "none") return ABSENT_ELEMENT;
    if (gap !== undefined) return agreed(expectation, read.elements.map((element) => gapReadOf(expectation, gap, element, found, viewport, policy)), policy);
    other = boxOf(found.box);
  }
  return agreed(expectation, read.elements.map((element) => value({ type: "boxes", subject: boxOf(element.box), ...(other === undefined ? {} : { other }), viewport: { ...viewport } })), policy);
}

/** The most matches the measure kit reads for one locator (its own `MATCHES_MAX`). */
const FITS_MATCHES_READ_MAX = 50;
/**
 * FX3 item 2. `fits` asks whether what a locator names is fully on screen. A locator may name many elements ("every row's Edit and Delete buttons": one per row, each at its own place), and the requirement then means EVERY one of them fits.
 * So every shown match is read and the one that fits LEAST (the smallest margin to a side of the screen) stands for the locator: if that one is inside the screen they all are; if it is out, one is out. The contract is unchanged
 * (`inside` has one box per locator), and the judge's bands decide as before. No match is null, as before. The old "exactly one box" rule stays for the other side of a relation (`oneElement`), where one reference box is needed.
 */
async function readFits(world: MeasureWorld, expectation: Extract<PageMeasureExpectation, { kind: "fits" }>): Promise<Read> {
  const widths = await world.call("widths");
  const inside: Array<ReturnType<typeof boxOf> | null> = [];
  for (const by of expectation.inside ?? []) {
    const read = await world.call("read", { by: asKit(by), uncovered: false, opacity: true });
    if (!read.found) return unfound(world);
    // The kit reads at most its `MATCHES_MAX` (50) shown matches. A read that reached it may have been cut, so a pass could hide a later row that overflows: never concluded.
    if (read.elements.length >= FITS_MATCHES_READ_MAX) return couldNot("matches_differ");
    const margin = (box: readonly [number, number, number, number]) => Math.min(box[0], widths.client - (box[0] + box[2]));
    const worst = read.elements.reduce<(typeof read.elements)[number] | undefined>((least, element) => (least === undefined || margin(element.box) < margin(least.box) ? element : least), undefined);
    inside.push(worst === undefined ? null : boxOf(worst.box));
  }
  return value({ type: "overflow", scrollWidth: widths.scroll, clientWidth: widths.client, inside });
}

const pathOf = (url: string): string => { const path = new URL(url, "http://page.invalid").pathname; return path.length > 1 ? path.replace(/\/+$/u, "") : path; };

async function readState(world: MeasureWorld, page: Page, expectation: Extract<PageMeasureExpectation, { kind: "state" }>, policy: PageMeasurePolicy): Promise<Read> {
  const { test } = expectation;
  if (test.op === "urlIs") return flag(pathOf(page.url()) === pathOf(test.path));
  const read = await world.call("read", { by: asKit(test.by), uncovered: false, opacity: false });
  if (!read.found) return unfound(world);
  return agreed(expectation, read.elements.map((element) => flag(element.state[test.op])), policy);
}

/** One layer laid over an opaque colour. */
export function composite(top: PageColour, under: PageColour): PageColour {
  const mix = (front: number, back: number) => front * top.alpha + back * (1 - top.alpha);
  return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), alpha: 1 };
}
const WHITE: PageColour = { r: 255, g: 255, b: 255, alpha: 1 };

/** The colour under a stack of layers (the element first) on the white canvas, or why there is no single one: an image or gradient above the first opaque layer, or a value the parser does not know. */
export function backdropOf(layers: ReadonlyArray<{ background: string; srgb?: string; image: boolean }>): PageColour | "no_single_colour" | "unparsed_value" {
  const above: PageColour[] = [];
  for (const layer of layers) {
    if (layer.image) return "no_single_colour";
    const colour = colourOfRaw(layer.background, layer.srgb);
    if (colour === undefined) return "unparsed_value";
    if (colour.alpha > 0) above.push(colour);
    if (colour.alpha >= 1) break;
  }
  return above.reduceRight((under, layer) => composite(layer, under), WHITE);
}

/** WCAG contrast of the shown text: its colour laid over the backdrop it is drawn on (as axe-core does), against that backdrop. A faded element, a gradient or an image under it is "couldn't check". */
export function contrastReadOf(element: KitElementReading): Read {
  if (element.opacity < 1) return couldNot("not_opaque");
  if (element.layers === undefined || element.layers.length === 0 || element.textColour === undefined) return couldNot("page_not_painted");
  const backdrop = backdropOf(element.layers);
  if (typeof backdrop === "string") return couldNot(backdrop);
  const text = colourOfRaw(element.textColour, element.textSrgb);
  return text === undefined ? couldNot("unparsed_value") : value({ type: "contrast", foreground: composite(text, backdrop), background: backdrop });
}

async function readAxe(world: MeasureWorld, rule: string, within: PageMeasureLocator | undefined): Promise<Read> {
  const counts = await world.call("axe", rule, within === undefined ? null : asKit(within));
  if (!counts.found) return unfound(world);
  if ("noEngine" in counts) return couldNot("not_run");
  if (counts.shown === 0) return ABSENT_ELEMENT;
  if (counts.shown > 1) return couldNot("matches_differ");
  // A rule with nothing to apply to proves nothing either way.
  if (counts.violations + counts.incomplete + counts.passes === 0) return couldNot("not_run");
  return value({ type: "axe", violations: counts.violations, incomplete: counts.incomplete });
}

async function readAccessible(world: MeasureWorld, expectation: Extract<PageMeasureExpectation, { kind: "accessible" }>, viewport: PageViewportSize, policy: PageMeasurePolicy): Promise<Read> {
  const { test } = expectation;
  if (test.op === "axeRulePasses") return readAxe(world, test.rule, test.within);
  if (test.op === "hasName" || test.op === "hasRole") {
    const found = await world.call("accessible", asKit(test.by), test.op === "hasRole" ? { role: test.role } : { name: test.name });
    return found.found ? agreed(expectation, found.flags.map(flag), policy) : unfound(world);
  }
  const contrast = test.op === "contrastAtLeast";
  const read = await world.call("read", { by: asKit(test.by), uncovered: contrast, opacity: true, stack: contrast });
  if (!read.found) return unfound(world);
  return agreed(expectation, read.elements.map((element) => (contrast ? contrastReadOf(element) : value({ type: "boxes", subject: boxOf(element.box), viewport: { ...viewport } }))), policy);
}

export interface ReadContext { world: MeasureWorld; page: Page; viewport: PageViewportSize; policy: PageMeasurePolicy }

/** One read of one expectation that does not change the page (every kind but `focusTrap`). */
export async function readOnce(expectation: PageMeasureExpectation, context: ReadContext): Promise<Read> {
  const { world, viewport, policy } = context;
  switch (expectation.kind) {
    case "visible": case "hidden": {
      const read = await world.call("read", { by: asKit(expectation.by), uncovered: false, opacity: true });
      return !read.found ? unfound(world) : read.elements.length > 0 ? flag(true) : ABSENT_ELEMENT;
    }
    case "text": {
      const found = await world.call("textEquals", asKit(expectation.by), expectation.equals);
      return !found.found ? unfound(world) : found.shown === 0 ? ABSENT_ELEMENT : flag(found.equal);
    }
    case "style": return readStyle(world, expectation, policy);
    case "layout": return readLayout(world, expectation, viewport, policy);
    case "fits": return readFits(world, expectation);
    case "state": return readState(world, context.page, expectation, policy);
    case "accessible": return readAccessible(world, expectation, viewport, policy);
    case "focusTrap": return couldNot("not_run");
  }
}

// ---- from reads to a side

/** The executor's "couldn't check" for a judge's: the side carries no reads when it has no verdict, so a judge's reason becomes the nearest fixed reason of the executor (never a pass, never a failure). */
const EXECUTOR_REASON_OF: Readonly<Record<PageJudgeCouldNotCheck, PageMeasureCouldNotCheck>> = {
  not_opaque: "not_opaque", family_border: "no_single_colour", between_neutral_and_colour: "no_single_colour", no_family: "no_single_colour", unknown_family: "no_single_colour", empty_box: "page_not_painted",
  too_few_reads: "unstable_read", unstable_read: "unstable_read", result_disagrees: "unstable_read",
  wrong_measure_type: "unparsed_value", invalid_measure: "unparsed_value", unknown_value: "unparsed_value", inside_count_mismatch: "unparsed_value", within_band: "unparsed_value", axe_incomplete: "unparsed_value",
  gap_near_edge: "gap_near_edge", gap_not_facing: "gap_not_facing",
};

/** A side from its reads: all equal (the stable-read rule), then BV1's judgement of them. The reads go as they are, so the proof rule recomputes the verdict itself. */
export function sideOf(expectation: PageMeasureExpectation, reads: readonly Read[], policy: PageMeasurePolicy): PageMeasureSide {
  const failed = reads.find((read): read is { couldNot: PageMeasureCouldNotCheck } => "couldNot" in read);
  if (failed !== undefined) return { result: "could_not_check", reason: failed.couldNot };
  const values = reads.map((read) => (read as { value: PageMeasuredValue }).value);
  const [first] = values;
  if (first === undefined || values.length < policy.stableReads) return { result: "could_not_check", reason: "not_run" };
  if (values.some((other) => !sameJson(other, first))) return { result: "could_not_check", reason: "unstable_read" };
  const judged = judgePageMeasure(expectation, first, policy);
  return judged.verdict === "could_not_check" ? { result: "could_not_check", reason: EXECUTOR_REASON_OF[judged.reason] } : { result: judged.verdict, reads: values.slice(0, 5) };
}

/** The stable read: `policy.stableReads` reads, `STABLE_GAP_MS` apart, of an expectation that does not change the page. */
export async function readStable(expectation: PageMeasureExpectation, context: ReadContext): Promise<PageMeasureSide> {
  const reads: Read[] = [];
  for (let index = 0; index < context.policy.stableReads; index += 1) {
    if (index > 0) await pause(STABLE_GAP_MS);
    const read = await readOnce(expectation, context);
    reads.push(read);
    if ("couldNot" in read) break;
  }
  return sideOf(expectation, reads, context.policy);
}

// ---- typed steps (the browser's own input, at points measured in the isolated world)

type StepOutcome = "done" | "absent" | "not_actionable";

async function targetOf(world: MeasureWorld, by: PageMeasureLocator, action: "point" | "focus" | "select"): Promise<StepOutcome | { x: number; y: number }> {
  const target = await world.call("target", asKit(by), action);
  if (!target.found) return "not_actionable";
  if (target.shown === 0) return "absent";
  if (target.shown > 1 || (action === "point" && target.covered)) return "not_actionable";
  return { x: target.x, y: target.y };
}

async function pressStep(page: Page, world: MeasureWorld, step: Extract<PageMeasureStep, { do: "press" }>): Promise<StepOutcome> {
  if (step.target !== undefined) { const found = await targetOf(world, step.target, "focus"); if (typeof found === "string") return found; }
  for (let time = 0; time < (step.times ?? 1); time += 1) await page.keyboard.press(step.key);
  return "done";
}

const STEP_ACTION: Readonly<Record<Exclude<PageMeasureStep["do"], "press">, "point" | "focus" | "select">> = { click: "point", hover: "point", fill: "select", focus: "focus" };

async function runStep(page: Page, world: MeasureWorld, step: PageMeasureStep): Promise<StepOutcome> {
  if (step.do === "press") return pressStep(page, world, step);
  const found = await targetOf(world, step.target, STEP_ACTION[step.do]);
  if (typeof found === "string") return found;
  if (step.do === "click") await page.mouse.click(found.x, found.y);
  else if (step.do === "hover") await page.mouse.move(found.x, found.y);
  else if (step.do === "fill") { await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.insertText(step.value); }
  return "done";
}

/** Runs a check's steps in order; the first that cannot be taken says why (its target is not there, or not one shown, uncovered element). */
export async function runSteps(page: Page, world: MeasureWorld, steps: readonly PageMeasureStep[], deadline: number): Promise<StepOutcome> {
  for (const step of steps) {
    const outcome = await runStep(page, world, step);
    if (outcome !== "done") return outcome;
    await page.waitForLoadState("load", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined);
    await pause(POLL_MS);
  }
  return "done";
}

// ---- the focus trap (it changes the page: each read starts from a fresh load and the steps)

async function readFocusTrapOnce(page: Page, world: MeasureWorld, expectation: Extract<PageMeasureExpectation, { kind: "focusTrap" }>): Promise<Read> {
  const begun = await world.call("trapBegin", asKit(expectation.dialog), asKit(expectation.opener));
  if (!begun.found) return couldNot("not_run");
  // `absent` is only "no dialog after the steps" (what the old code honestly shows). An opener that cannot be found while the dialog is there (it was never on the page, or it was replaced) says nothing about the change: never a failure.
  if (begun.dialogs === 0) return ABSENT_ELEMENT;
  if (begun.openers === 0) return couldNot("not_run");
  if (begun.dialogs > 1 || begun.openers > 1) return couldNot("matches_differ");
  let stayedInside = true;
  let wrapped = false;
  for (let press = 0; press < expectation.tabs; press += 1) {
    await page.keyboard.press("Tab");
    const step = await world.call("trapStep");
    // A world that never began the trap (a navigation made a new one) cannot tell where focus went: never a failure.
    if (step.lost) return couldNot("not_run");
    stayedInside &&= step.inside;
    wrapped ||= step.revisit;
  }
  await page.keyboard.press("Escape");
  let end = await world.call("trapEnd", asKit(expectation.dialog));
  for (let wait = 0; wait < 10 && !end.lost && (end.dialogShown || !end.onOpener); wait += 1) { await pause(POLL_MS); end = await world.call("trapEnd", asKit(expectation.dialog)); }
  if (end.lost) return couldNot("not_run");
  return value({ type: "focusTrap", stayedInside, wrapped, escapeClosed: !end.dialogShown, focusReturned: end.onOpener });
}

// ---- the live canary

const css = (colour: PageColour): string => `rgb(${String(Math.round(colour.r))} ${String(Math.round(colour.g))} ${String(Math.round(colour.b))})`;
const inverted = (colour: PageColour): PageColour => ({ r: 255 - colour.r, g: 255 - colour.g, b: 255 - colour.b, alpha: 1 });
const BLACK: PageColour = { r: 0, g: 0, b: 0, alpha: 1 };

/** The candidates for a planted value, as a read and as CSS: the base side's read first, then values that contrast with the change's. */
function plantCandidates(spec: PageStyleValueType, now: PageMeasuredValue, base: PageMeasuredValue | undefined): Array<{ read: PageMeasuredValue; css: string }> {
  if (now.type === "colourPair") return [{ read: { type: "colourPair", subject: now.other, other: now.other }, css: css(now.other) }];
  if (now.type === "colour") {
    const from = base?.type === "colour" && base.colour.alpha >= 1 ? [base.colour] : [];
    return [...from, inverted(now.colour), BLACK, WHITE].map((colour) => ({ read: { type: "colour", colour }, css: css(colour) }));
  }
  if (spec.type === "number") {
    const from = base?.type === "number" ? [base.value] : [];
    return [...from, spec.min, spec.max].map((number) => ({ read: { type: "number", value: number }, css: `${String(number)}${spec.unit}` }));
  }
  if (spec.type === "keyword") {
    const from = base?.type === "keyword" && base.value !== "other" ? [base.value] : [];
    return [...from, ...spec.keywords].map((keyword) => ({ read: { type: "keyword", value: keyword }, css: keyword }));
  }
  return [];
}

/** The value to plant: the first candidate BV1's judge says would FAIL the check, or undefined when none would. */
export function plantedValueOf(expectation: Extract<PageMeasureExpectation, { kind: "style" }>, now: PageMeasuredValue, base: PageMeasuredValue | undefined, policy: PageMeasurePolicy): string | undefined {
  return plantCandidates(PAGE_STYLE_PROPERTIES[expectation.property], now, base).find((candidate) => judgePageMeasure(expectation, candidate.read, policy).verdict === "fail")?.css;
}

/** The canary's answer from the re-read of the broken page: only a failure is caught. A re-read that is itself "couldn't check" says nothing about the check. */
export function canaryOfReread(expectation: PageMeasureExpectation, read: Read, policy: PageMeasurePolicy): CanaryResult {
  if ("couldNot" in read) return "not_run";
  const judged = judgePageMeasure(expectation, read.value, policy).verdict;
  return judged === "fail" ? "caught" : judged === "pass" ? "not_caught" : "not_run";
}

/** Plants the break of one check: true when it is planted, false when nothing was there to plant on, undefined when no value would make the check fail (or the kind has no canary). */
async function plantFor(expectation: PageMeasureExpectation, now: PageMeasuredValue, base: PageMeasuredValue | undefined, context: ReadContext): Promise<boolean | undefined> {
  if (expectation.kind === "fits") return (await context.world.call("plantWide")).ok;
  if (expectation.kind !== "style") return undefined;
  const planted = plantedValueOf(expectation, now, base, context.policy);
  if (planted === undefined) return undefined;
  return (await context.world.call("plant", asKit(expectation.by), expectation.property, planted)).planted > 0;
}

/** One canary: plant, read again, put back. `restored` is false when the page could not be put back exactly. */
async function runCanary(assertion: PageMeasureAssertion, side: PageMeasureSide, context: ReadContext, base: PageMeasuredValue | undefined): Promise<{ canary: CanaryResult; restored: boolean }> {
  const { expectation } = assertion;
  const [now] = side.result === "could_not_check" ? [] : side.reads;
  if (now === undefined) return { canary: "not_run", restored: true };
  const plantedOk = await plantFor(expectation, now, base, context);
  if (plantedOk === undefined) return { canary: "not_run", restored: true };
  let canary: CanaryResult = "not_run";
  // A re-read that throws is no answer; the page is put back whatever happened.
  if (plantedOk) canary = await readOnce(expectation, context).then((read) => canaryOfReread(expectation, read, context.policy), () => "not_run" as const);
  const restored = expectation.kind === "fits" ? await context.world.call("removeWide") : await context.world.call("restore");
  // Checked again a moment later: a page script that reacts to the plant or to the restore shows up here, not in a later read.
  await pause(RESTORE_CHECK_MS);
  if (!restored.ok || !(await context.world.call("checkRestored")).ok) return { canary: "not_run", restored: false };
  return { canary, restored: true };
}

// ---- one visit

export interface MeasureVisitInput {
  page: Page;
  world: MeasureWorld;
  /** The assertions of one visit: one page, one screen size, one list of steps (`measureVisitsOf`). */
  assertions: readonly PageMeasureAssertion[];
  viewport: PageViewportSize;
  policy: PageMeasurePolicy;
  /** The change's side runs the canary after a pass; the base side's first reads are what it plants first. */
  canary: boolean;
  base?: ReadonlyMap<string, PageMeasuredValue> | undefined;
  deadline: number;
  /** Where the sides go as they are settled: a visit cut off by its time keeps what it had. */
  results: Map<string, { side: PageMeasureSide; canary?: CanaryResult }>;
  restoreFailed: string[];
  /** Reloads the page (a focus trap's next read starts from a fresh load). `false`: the reload did not answer as the first load did (an error status, another origin), so that read is "couldn't check". */
  reload: () => Promise<void | boolean>;
}

const NOT_RUN: PageMeasureSide = { result: "could_not_check", reason: "not_run" };
/** The mark of a side no read has settled yet (its visit ran out of time before it): the driver reads it as `out_of_time`. */
const PENDING: PageMeasureSide = { result: "could_not_check", reason: "not_run" };
export const isPendingMeasure = (side: PageMeasureSide): boolean => side === PENDING;
const setAll = (input: MeasureVisitInput, side: PageMeasureSide) => { for (const assertion of input.assertions) input.results.set(assertion.id, { side }); };
const stepSide = (outcome: StepOutcome): PageMeasureSide | Read => (outcome === "absent" ? value({ type: "absent", what: "step_target" }) : { result: "could_not_check", reason: "step_not_actionable" });

/** Fonts and animations, then the steps. Undefined when the page is ready to read; otherwise what every assertion of the visit reads. */
async function prepare(input: MeasureVisitInput, beforeSteps?: () => Promise<void>): Promise<PageMeasureSide | Read | undefined> {
  const settled = await input.world.call("settle", Math.max(250, Math.min(2_000, input.deadline - Date.now())));
  if (!settled.fonts) return { result: "could_not_check", reason: "fonts_not_loaded" };
  await beforeSteps?.();
  const steps = input.assertions[0]?.steps ?? [];
  const outcome = steps.length === 0 ? "done" : await runSteps(input.page, input.world, steps, input.deadline);
  if (outcome !== "done") return stepSide(outcome);
  await input.world.call("settle", 250);
  return undefined;
}

/** One round of stable reads; gives back the ones to read again (a failure, or reads that differed: a page still settling). */
async function readRound(input: MeasureVisitInput, context: ReadContext, waiting: readonly PageMeasureAssertion[]): Promise<PageMeasureAssertion[]> {
  const next: PageMeasureAssertion[] = [];
  for (const assertion of waiting) {
    const side = await readStable(assertion.expectation, context);
    input.results.set(assertion.id, { side });
    if (side.result === "fail" || (side.result === "could_not_check" && side.reason === "unstable_read")) next.push(assertion);
  }
  return next;
}

/** The positive reads, retried together until each has held or the settle time is over; then the negative ones (`hidden`), once. */
async function readSettled(input: MeasureVisitInput, context: ReadContext, assertions: readonly PageMeasureAssertion[]): Promise<void> {
  // A measure visit takes no picture after its reads, so half of what it has left may go to the wait (rung 2 takes a third). Too little for a meaningful wait: nothing is concluded.
  const window = Math.min(MEASURE_SETTLE_MS, Math.floor((input.deadline - Date.now()) / 2));
  if (window < MEASURE_MIN_SETTLE_MS) { for (const assertion of assertions) input.results.set(assertion.id, { side: { result: "could_not_check", reason: "out_of_time" } }); return; }
  const settleUntil = Date.now() + window;
  let waiting = assertions.filter((assertion) => assertion.expectation.kind !== "hidden");
  for (;;) {
    waiting = await readRound(input, context, waiting);
    if (waiting.length === 0 || Date.now() >= settleUntil) break;
    await pause(POLL_MS);
    await input.world.call("settle", 250);
  }
  for (const assertion of assertions) if (assertion.expectation.kind === "hidden") input.results.set(assertion.id, { side: await readStable(assertion.expectation, context) });
}

async function canaries(input: MeasureVisitInput, context: ReadContext): Promise<void> {
  let dirty = false;
  for (const assertion of input.assertions) {
    const entry = input.results.get(assertion.id);
    if (entry?.side.result !== "pass" || !(input.policy.canaryRequiredFor as readonly string[]).includes(assertion.expectation.kind)) continue;
    // A page a canary could not put back is never read again: every later canary on it is "not run".
    if (dirty) { input.results.set(assertion.id, { ...entry, canary: "not_run" }); continue; }
    let outcome: { canary: CanaryResult; restored: boolean };
    try { outcome = await runCanary(assertion, entry.side, context, input.base?.get(assertion.id)); } catch { outcome = { canary: "not_run", restored: false }; }
    input.results.set(assertion.id, { ...entry, canary: outcome.canary });
    if (!outcome.restored) { dirty = true; input.restoreFailed.push(assertion.id); }
  }
}

/** A focus trap's stable read: each read from a fresh load and the steps (the trap closes the dialog). */
async function readFocusTrapStable(input: MeasureVisitInput, expectation: Extract<PageMeasureExpectation, { kind: "focusTrap" }>): Promise<PageMeasureSide> {
  const reads: Read[] = [];
  for (let index = 0; index < input.policy.stableReads; index += 1) {
    if ((await input.reload()) === false) { reads.push(couldNot("page_not_painted")); break; }
    // FX3 item 3: the opener is found before the steps run (the dialog the steps open makes the page behind it inert, which takes the opener out of the accessibility tree).
    const ready = await prepare(input, async () => { await input.world.call("trapPin", asKit(expectation.opener)); });
    const read = ready === undefined ? await readFocusTrapOnce(input.page, input.world, expectation) : "result" in ready ? couldNot(ready.result === "could_not_check" ? ready.reason : "not_run") : ready;
    reads.push(read);
    if ("couldNot" in read) break;
  }
  return sideOf(expectation, reads, input.policy);
}

async function focusTraps(input: MeasureVisitInput): Promise<void> {
  for (const assertion of input.assertions) {
    const { expectation } = assertion;
    if (expectation.kind === "focusTrap") input.results.set(assertion.id, { side: await readFocusTrapStable(input, expectation) });
  }
}

/** Reads every assertion of one visit into `input.results`: fonts and animations, the steps, the settled reads, the canaries (change's side), then the focus traps. Anything not read is `not_run` until it is. */
export async function measureVisit(input: MeasureVisitInput): Promise<void> {
  setAll(input, PENDING);
  const context: ReadContext = { world: input.world, page: input.page, viewport: input.viewport, policy: input.policy };
  const ready = await prepare(input);
  if (ready !== undefined) {
    if ("result" in ready) setAll(input, ready);
    else for (const assertion of input.assertions) input.results.set(assertion.id, { side: sideOf(assertion.expectation, Array.from({ length: input.policy.stableReads }, () => ready), input.policy) });
    return;
  }
  await readSettled(input, context, input.assertions.filter((assertion) => assertion.expectation.kind !== "focusTrap"));
  if (input.canary) await canaries(input, context);
  await focusTraps(input);
}

/** A failure (or a `hidden` pass) on a page that could not show anything (crashed, blank, a sign-in wall in its place) is "couldn't check": what the page did not show says nothing about the change. A pass stays a pass. */
export function withholdMeasures(results: Map<string, { side: PageMeasureSide; canary?: CanaryResult }>, assertions: readonly PageMeasureAssertion[], reason: "page_not_painted" | "needs_sign_in"): void {
  for (const assertion of assertions) {
    const entry = results.get(assertion.id);
    if (entry === undefined) continue;
    const falseAbsence = entry.side.result === "fail" || (assertion.expectation.kind === "hidden" && entry.side.result === "pass");
    if (falseAbsence) results.set(assertion.id, { side: { result: "could_not_check", reason } });
  }
}

/** What a page that answered nothing reads for every assertion: a page that is not there (404, 410) is `absent` (BV1: a failure for a positive, a pass for `hidden`). */
export function absentPageSide(expectation: PageMeasureExpectation, policy: PageMeasurePolicy): PageMeasureSide {
  return sideOf(expectation, Array.from({ length: policy.stableReads }, () => value({ type: "absent", what: "page" })), policy);
}

// ---- visits and the run

export interface MeasureVisitPlan { route: string; viewport: PageViewportSize | undefined; assertions: PageMeasureAssertion[] }

/** The visits a page's assertions need: one per screen size and list of steps, in the plan's order. A screen size the policy does not have is `viewport: undefined` (read as `not_run`). */
export function measureVisitsOf(assertions: readonly PageMeasureAssertion[], route: string, policy: PageMeasurePolicy): MeasureVisitPlan[] {
  const visits = new Map<string, MeasureVisitPlan>();
  for (const assertion of assertions.filter((item) => item.route === route)) {
    const key = `${pageViewportKeyOf(assertion.viewport)}|${JSON.stringify(assertion.steps)}`;
    const visit = visits.get(key) ?? { route, viewport: pageViewportSizeOf(assertion.viewport, policy), assertions: [] };
    visit.assertions.push(assertion);
    visits.set(key, visit);
  }
  return [...visits.values()];
}

/** The base side's first read of each assertion (what the change's canary plants first). */
export function firstReadsOf(answer: Partial<MeasureAnswer> | undefined): Map<string, PageMeasuredValue> {
  const reads = new Map<string, PageMeasuredValue>();
  for (const row of answer?.measures ?? []) if (row.side.result !== "could_not_check" && row.side.reads[0] !== undefined) reads.set(row.id, row.side.reads[0]);
  return reads;
}

const answersById = (answers: ReadonlyArray<Partial<MeasureAnswer> | undefined>): Map<string, MeasureSideAnswer> => new Map(answers.flatMap((answer) => answer?.measures ?? []).map((row) => [row.id, row]));

/**
 * The run of a plan's measure checks from the two sides' answers (the base and the change, same run, same image), for BV1's proof rule. An assertion nobody answered is `not_run` on that side. The canary is the change's,
 * kept only for a kind the policy asks it for.
 */
export function pageMeasureRunOf(input: { assertions: readonly PageMeasureAssertion[]; policy: PageMeasurePolicy; before: ReadonlyArray<Partial<MeasureAnswer> | undefined>; after: ReadonlyArray<Partial<MeasureAnswer> | undefined> }): PageMeasureRun {
  const before = answersById(input.before);
  const after = answersById(input.after);
  const fallback = pageViewportSizeOf(undefined, input.policy)!;
  const outcomes: PageMeasureOutcome[] = input.assertions.map((assertion) => {
    const [base, change] = [before.get(assertion.id), after.get(assertion.id)];
    const canary = (input.policy.canaryRequiredFor as readonly string[]).includes(assertion.expectation.kind) ? change?.canary : undefined;
    return { id: assertion.id, viewport: pageViewportSizeOf(assertion.viewport, input.policy) ?? fallback, before: base?.side ?? NOT_RUN, after: change?.side ?? NOT_RUN, ...(canary === undefined ? {} : { canary }) };
  });
  return { schemaVersion: "page-measure-run/v1", policyId: input.policy.id, outcomes };
}
