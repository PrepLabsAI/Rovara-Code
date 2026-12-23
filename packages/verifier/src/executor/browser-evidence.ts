// TE-H1 browser evidence: the runner. For each picked route it takes one screenshot on the base code ("before") and one on the candidate ("after"), through a driver that starts the
// project's app in the sandbox and drives a headless Chromium (browser-evidence-chromium.ts; tests use a fake). It holds the run to one time limit (every driver call is raced against
// the time left, so a page that never answers cannot hold the run) and one byte budget, keeps each screenshot within the e2e capture cap, and always stops the app it started (that wait
// is bounded too). A page that cannot be shown is "Not run" with a fixed reason. The masking itself is the driver's (scrub, freeze, scrub again, verify, then the picture); the
// credential scan of the JPEG bytes here is defence in depth only: rendered text becomes compressed pixels, so it rarely sees one.
// Nothing here decides whether a change is proven: the result is visual evidence only (contracts/browser-evidence.ts).
// BV5: when the run is sent measure checks (BV1's `pageMeasures`, flat), each page's capture carries its own, the driver reads them in visits of their own (BV2), and the run keeps their typed sides from both sides as one
// `measureRun` (BV1's `PageMeasureRun`). A side the driver did not answer, or answered in any shape but BV1's, is "couldn't check" (`not_run`), never a pass. The proof rule reads the run later; nothing here judges it.
import { createHash } from "node:crypto";
import {
  BROWSER_EVIDENCE_ISOLATIONS, BROWSER_EVIDENCE_MASK_SELECTORS_MAX, BROWSER_EVIDENCE_NOT_SHOWN_MAX, BROWSER_EVIDENCE_NOT_SHOWN_REASONS, BROWSER_EVIDENCE_PAGE_MS, BROWSER_EVIDENCE_ROUTES_MAX, BROWSER_EVIDENCE_RUN_MS, BROWSER_EVIDENCE_TOTAL_MAX_BYTES,
  BROWSER_EVIDENCE_VIDEOS_MAX, BROWSER_EVIDENCE_VIDEO_MAX_BYTES, BROWSER_EVIDENCE_VIDEO_TOTAL_MAX_BYTES,
  BrowserTraceSchema, browserEvidenceVideoEligible, isBrowserEvidenceRoute, isWebm, withDefaultMasks, DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_CANARY_RESULTS, PageMeasureSideSchema, PageViewportSizeSchema, type PageMeasureAssertion, type PageMeasurePolicy,
  type BrowserEvidenceAssertionResult, type PageAssertion, type BrowserTrace, type BrowserEvidenceCaptured, type BrowserEvidenceIsolation, type BrowserEvidenceNotRunReason, type BrowserEvidenceNotShown, type BrowserEvidenceRouteResult, type BrowserEvidenceShot, type BrowserEvidenceVideoNotKeptReason,
} from "@agentx/contracts";
import { CAPTURE_SCREENSHOT_MAX_BYTES } from "./capture.js";
import { pageMeasureRunOf, type CanaryResult, type MeasureSideAnswer } from "./page-measure.js";
import { createAssertionLedger } from "./browser-evidence-ledger.js";
import { createStateBook } from "./browser-evidence-states.js";

export type BrowserEvidenceSide = "before" | "after";
export type { BrowserEvidenceCaptured };
/**
 * What the driver may answer for one page: the JPEG and its console error count, or one of these fixed reasons. Anything else is read as `capture_failed`. With `video` asked for (the candidate's side of a recipe
 * that says its app shows fixture data only), an answer may also carry the recording of that page's load, or the fixed reason there is none; the runner keeps it only for a page that failed or showed errors.
 */
export type BrowserEvidenceVideoAnswer = { video?: Uint8Array; videoNotKept?: "over_size_cap" | "not_recorded" | "withheld" };
/** Rung 2: the verdicts of the page's assertions on this side, whatever became of its picture. */
export type BrowserEvidenceAssertionAnswer = { assertions?: Array<{ id: string; result: BrowserEvidenceAssertionResult }> };
/** BV5: the sides of the page's measure assertions on this side (BV2's `MeasureSideAnswer`), whatever became of its picture. */
export type BrowserEvidenceMeasureAnswer = { measures?: MeasureSideAnswer[] };
/** PCV: one picture per measure visit of the page, taken after the visit's steps at its screen size: the measure check ids it read, the size, the JPEG. */
export type BrowserEvidenceStateAnswer = { states?: Array<{ checks: string[]; viewport: { width: number; height: number }; bytes: Uint8Array }> };
export type BrowserEvidenceCaptureAnswer = ({ ok: true; bytes: Uint8Array; consoleErrors: number; trace?: BrowserTrace } | { ok: false; reason: "page_did_not_load" | "time_limit" | "capture_failed" | "masked_content" }) & BrowserEvidenceVideoAnswer & BrowserEvidenceAssertionAnswer & BrowserEvidenceMeasureAnswer & BrowserEvidenceStateAnswer;
export type BrowserEvidenceDriver = Readonly<{
  /** Starts the project's app for this side (the base checkout or the candidate) and waits until it answers. Anything but "ready" means it did not start. */
  startApp(side: BrowserEvidenceSide, options: { timeoutMs: number }): Promise<"ready" | "app_did_not_start" | "time_limit" | "sign_in_failed">;
  /** Opens one route of the app, masks it and takes one JPEG. */
  capture(side: BrowserEvidenceSide, route: string, options: { maskSelectors: readonly string[]; timeoutMs: number; video?: true; assertions?: readonly PageAssertion[]; measures?: readonly PageMeasureAssertion[]; statePictures?: true }): Promise<BrowserEvidenceCaptureAnswer>;
  /** Stops what `startApp` started for this side. Called once after every `startApp`, whatever it answered. */
  stopApp(side: BrowserEvidenceSide): Promise<void>;
}>;

export type BrowserEvidenceRunInput = Readonly<{
  isolation: BrowserEvidenceIsolation;
  /** The picked routes (`pickChangedRoutes`), at most `BROWSER_EVIDENCE_ROUTES_MAX`. */
  routes: readonly string[];
  notShown: readonly BrowserEvidenceNotShown[];
  moreNotShown: number;
  /** Extra selectors to paint over; the defaults are always added. */
  maskSelectors: readonly string[];
  /** Slice 4: the recipe says its app shows fixture data only and asks for a video of a failed page. The candidate's side is recorded; nothing is recorded otherwise. */
  video?: boolean;
  /** Rung 2: the approved plan's page assertions. Every page they name must be one of `routes`. Absent: none are asked, and the result has no `assertions`. */
  assertions?: readonly PageAssertion[];
  /** BV5: the approved plan's measure assertions (`pageMeasureAssertionsOf`). Every page they name must be one of `routes`. Absent: none are asked, and the result has no `measureRun`. */
  measures?: readonly PageMeasureAssertion[];
  /** BV5: the policy the measure checks are read and judged under; the proposed default when absent. */
  measurePolicy?: PageMeasurePolicy;
  /** PCV: each page with measure checks also takes one picture per measure visit after its steps (`states`, paired across the sides). Absent: none, and the result has no `states`. */
  statePictures?: boolean;
  /** FX4 item 1: keep a visit only the change's side could take, with the new picture alone. Only when the broker said it accepts them (the dispatch's `browserEvidenceNewOnlyStates`); absent: such a visit is dropped before any upload. */
  newOnlyStates?: boolean;
  driver: BrowserEvidenceDriver;
  /** The run's credential scan (the executor's `CredentialRedactor`) over the JPEG bytes (and a video's): defence in depth only (see the file header). */
  redactor?: Readonly<{ contains(bytes: Uint8Array): boolean }>;
  now?: () => number;
  /** Lower limits for this run; the built-in limits are the most a caller can get. */
  limits?: Readonly<{ runMs?: number; pageMs?: number; totalBytes?: number }>;
}>;

const INVALID = "browser evidence input is not valid";
const SIDES: readonly BrowserEvidenceSide[] = ["before", "after"];
const DRIVER_REASONS = new Set(["page_did_not_load", "time_limit", "capture_failed", "masked_content"]);
const isJpeg = (bytes: Uint8Array) => bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
/** How long `stopApp` may take, whatever is left of the run: the app is always asked to stop, and the run never waits on it for longer. */
export const BROWSER_EVIDENCE_STOP_MS = 10_000;
const TIMED_OUT = Symbol("timed out");
const FAILED = Symbol("failed");
/** The work's answer, `FAILED` when it throws or rejects, or `TIMED_OUT` once `ms` have passed. */
async function within<T>(work: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT | typeof FAILED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let started: Promise<T | typeof FAILED>;
    try { started = work().catch((): typeof FAILED => FAILED); } catch { started = Promise.resolve(FAILED); }
    return await Promise.race<T | typeof TIMED_OUT | typeof FAILED>([started, new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), Math.max(1, ms)); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
const lower = (given: number | undefined, most: number) => (typeof given === "number" && Number.isFinite(given) && given > 0 ? Math.min(given, most) : most);

type Kept = BrowserEvidenceShot & { consoleErrors: number; trace?: BrowserTrace };

/** Whether any line or path of a trace holds what the run's credential scan knows (defence in depth: the driver's own scrub is the first line). A scan that throws counts as a match. */
function traceHoldsCredential(trace: BrowserTrace, redactor: BrowserEvidenceRunInput["redactor"]): boolean {
  if (redactor === undefined) return false;
  try { return [...trace.consoleLines.map((row) => row.text), ...trace.requests.map((row) => row.path)].some((text) => redactor.contains(Buffer.from(text, "utf8"))); } catch { return true; }
}

/** One driver answer, held to what it says it is. Never throws; never keeps the driver's own words. */
function keepShot(answer: unknown, redactor: BrowserEvidenceRunInput["redactor"]): Kept | BrowserEvidenceNotRunReason {
  if (typeof answer !== "object" || answer === null) return "capture_failed";
  const { ok, bytes, consoleErrors, reason, trace } = answer as Record<string, unknown>;
  if (ok === false) return typeof reason === "string" && DRIVER_REASONS.has(reason) ? (reason as BrowserEvidenceNotRunReason) : "capture_failed";
  if (ok !== true || !(bytes instanceof Uint8Array) || bytes.byteLength === 0 || !Number.isInteger(consoleErrors) || (consoleErrors as number) < 0 || (consoleErrors as number) > 1_000_000) return "capture_failed";
  if (!isJpeg(bytes)) return "capture_failed";
  if (bytes.byteLength > CAPTURE_SCREENSHOT_MAX_BYTES) return "over_size_cap";
  try {
    if (redactor?.contains(bytes) === true) return "masked_content";
  } catch { return "masked_content"; }
  const copy = Uint8Array.from(bytes);
  // M10: a trace the driver gave is read whole or left out (the pictures never depend on it); its text is made safe again here, and nothing of the page's own words reaches the run otherwise.
  const kept = BrowserTraceSchema.safeParse(trace);
  const traceKept = kept.success && !traceHoldsCredential(kept.data, redactor) ? kept.data : undefined;
  return { bytes: copy, sha256: sha256Of(copy), consoleErrors: consoleErrors as number, ...(traceKept === undefined ? {} : { trace: traceKept }) };
}

type VideoKept = { video: BrowserEvidenceShot } | { notKept: BrowserEvidenceVideoNotKeptReason };

/**
 * One candidate-side answer's video, for a page whose result is one a video may be kept for (a page that failed, or that showed errors): the recording held to being a WebM within the per-video cap and free of
 * the run's credentials, or the fixed reason there is none. A page that is not eligible keeps nothing (a recording of a healthy page is simply dropped), and a page withheld for what it showed is never eligible.
 * Never throws and never keeps the driver's own words.
 */
function keepVideo(answer: unknown, shown: Kept | BrowserEvidenceNotRunReason, redactor: BrowserEvidenceRunInput["redactor"]): VideoKept | undefined {
  const eligible = typeof shown === "string" ? browserEvidenceVideoEligible({ status: "not_run", reason: shown }) : browserEvidenceVideoEligible({ status: "shown", consoleErrors: { after: shown.consoleErrors } });
  if (!eligible) return undefined;
  const given = typeof answer === "object" && answer !== null ? answer as Record<string, unknown> : {};
  const bytes = given["video"];
  if (bytes === undefined) {
    const said = given["videoNotKept"];
    return { notKept: said === "over_size_cap" || said === "withheld" ? said : "not_recorded" };
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || !isWebm(bytes)) return { notKept: "not_recorded" };
  if (bytes.byteLength > BROWSER_EVIDENCE_VIDEO_MAX_BYTES) return { notKept: "over_size_cap" };
  try {
    if (redactor?.contains(bytes) === true) return { notKept: "withheld" };
  } catch { return { notKept: "withheld" }; }
  const copy = Uint8Array.from(bytes);
  return { video: { bytes: copy, sha256: sha256Of(copy) } };
}

/** BV5: one row of a driver's measure answer in BV1's shape, or undefined; the canary only on the change's side. */
function measureRowOf(row: unknown, side: BrowserEvidenceSide): MeasureSideAnswer | undefined {
  const { id, viewport, side: read, canary } = (typeof row === "object" && row !== null ? row : {}) as Record<string, unknown>;
  const parsedSide = PageMeasureSideSchema.safeParse(read);
  const parsedViewport = PageViewportSizeSchema.safeParse(viewport);
  if (typeof id !== "string" || !parsedSide.success || !parsedViewport.success) return undefined;
  const caught = side === "after" && (PAGE_MEASURE_CANARY_RESULTS as readonly unknown[]).includes(canary) ? { canary: canary as CanaryResult } : {};
  return { id, viewport: parsedViewport.data, side: parsedSide.data, ...caught };
}

/** BV5: the book of a run's measure assertions: what each page's capture is sent, and each side's answers kept only for an asked id of that page, once, in BV1's shape. */
function createMeasureBook(measures: readonly PageMeasureAssertion[] | undefined, routes: readonly string[], invalid: string) {
  const asked = measures ?? [];
  if (asked.length > 20 || new Set(asked.map((measure) => measure.id)).size !== asked.length || asked.some((measure) => !routes.includes(measure.route))) throw new Error(invalid);
  const kept: Record<BrowserEvidenceSide, Map<string, MeasureSideAnswer>> = { before: new Map(), after: new Map() };
  return {
    asks: (route: string) => asked.some((measure) => measure.route === route),
    optionsFor: (route: string): { measures?: readonly PageMeasureAssertion[] } => { const mine = asked.filter((measure) => measure.route === route); return mine.length === 0 ? {} : { measures: mine }; },
    keep(side: BrowserEvidenceSide, route: string, answer: unknown) {
      const given: unknown = typeof answer === "object" && answer !== null ? (answer as { measures?: unknown }).measures : undefined;
      if (!Array.isArray(given)) return;
      const wanted = new Set(asked.filter((measure) => measure.route === route).map((measure) => measure.id));
      for (const row of given as unknown[]) {
        const kept1 = measureRowOf(row, side);
        if (kept1 !== undefined && wanted.has(kept1.id) && !kept[side].has(kept1.id)) kept[side].set(kept1.id, kept1);
      }
    },
    run(given: PageMeasurePolicy | undefined) {
      if (asked.length === 0) return {};
      const policy = given ?? DEFAULT_PAGE_MEASURE_POLICY;
      return { measureRun: pageMeasureRunOf({ assertions: asked, policy, before: [{ measures: [...kept.before.values()] }], after: [{ measures: [...kept.after.values()] }] }) };
    },
  };
}

/**
 * Runs the before and after screenshots. The base code's app is started, every route photographed and the app stopped; then the same for the candidate. Bounded: at most five routes, one
 * time limit for the whole run (a route reached after it is "Not run: time limit"), each page at most `BROWSER_EVIDENCE_PAGE_MS` and never more than what is left, and one byte budget
 * for everything kept (a route whose pair would pass it is "Not run: over the size cap"). An app that does not start on either side means no page is shown. Refuses input it was not built for.
 */
export async function runBrowserEvidence(input: BrowserEvidenceRunInput): Promise<BrowserEvidenceCaptured> {
  const { routes, driver } = input;
  // Runtime checks of what TypeScript promises: `Array.isArray` on a typed list would widen it to any[], so the list is read as unknown first.
  const notShownInput: unknown = input.notShown;
  const notShownOk = Array.isArray(notShownInput) && notShownInput.length <= BROWSER_EVIDENCE_NOT_SHOWN_MAX && notShownInput.every((row: unknown) => typeof row === "object" && row !== null
    && isBrowserEvidenceRoute((row as { route?: unknown }).route) && (BROWSER_EVIDENCE_NOT_SHOWN_REASONS as readonly unknown[]).includes((row as { reason?: unknown }).reason));
  const notShown: readonly BrowserEvidenceNotShown[] = input.notShown;
  if (!(BROWSER_EVIDENCE_ISOLATIONS as readonly string[]).includes(input.isolation) || !Array.isArray(routes) || routes.length === 0 || routes.length > BROWSER_EVIDENCE_ROUTES_MAX
    || !routes.every(isBrowserEvidenceRoute) || new Set(routes).size !== routes.length || !notShownOk
    || !Number.isInteger(input.moreNotShown) || input.moreNotShown < 0 || input.moreNotShown > 1_000_000
    || !Array.isArray(input.maskSelectors) || input.maskSelectors.length > BROWSER_EVIDENCE_MASK_SELECTORS_MAX) throw new Error(INVALID);
  // Rung 2: the assertions are the plan's (checked again by the schema before they get here); each one is on a page of the run, once. A verdict nobody gave reads `not_run`.
  const ledger = createAssertionLedger(input.assertions, routes, INVALID);
  const measureBook = createMeasureBook(input.measures, routes, INVALID);
  const stateBook = createStateBook({ asked: input.statePictures, newOnly: input.newOnlyStates, asks: (route) => measureBook.asks(route), redactor: input.redactor });
  const now = input.now ?? Date.now;
  const started = now();
  const deadline = started + lower(input.limits?.runMs, BROWSER_EVIDENCE_RUN_MS);
  const pageMs = lower(input.limits?.pageMs, BROWSER_EVIDENCE_PAGE_MS);
  const totalBytes = lower(input.limits?.totalBytes, BROWSER_EVIDENCE_TOTAL_MAX_BYTES);
  const maskSelectors = withDefaultMasks(input.maskSelectors);
  const failed = new Map<string, BrowserEvidenceNotRunReason>();
  const kept: Record<BrowserEvidenceSide, Map<string, Kept>> = { before: new Map(), after: new Map() };
  // Slice 4: only a run that asks (the recipe's fixture-data choice) records, and only the candidate's side. `leaked`: a page of either side was withheld for what it showed.
  const wantVideo = input.video === true;
  const videos = new Map<string, VideoKept>();
  let leaked = false;
  const base = { isolation: input.isolation, notShown: notShown.map((row) => ({ route: row.route, reason: row.reason })), moreNotShown: input.moreNotShown };
  const fail = (route: string, reason: BrowserEvidenceNotRunReason) => { if (!failed.has(route)) failed.set(route, reason); };

  for (const side of SIDES) {
    // A page whose picture failed on the base code is still visited on the candidate when assertions are asked of it: a page that does not exist on the base code is exactly what the change adds.
    const pending = routes.filter((route) => !failed.has(route) || ledger.asks(route) || measureBook.asks(route));
    if (pending.length === 0) break;
    if (deadline - now() <= 0) { for (const route of pending) fail(route, "time_limit"); break; }
    try {
      const left = deadline - now();
      let starting: Promise<unknown> | undefined;
      const answer = await within(() => { starting = driver.startApp(side, { timeoutMs: left }); return starting; }, left);
      // A start that answers after the run gave up on it has started an app nobody would stop: it is stopped as soon as that start settles (bounded like every stop).
      if (answer === TIMED_OUT && starting !== undefined) void starting.then(() => within(() => driver.stopApp(side), BROWSER_EVIDENCE_STOP_MS), () => undefined);
      const ready = answer === "ready";
      // A sign-in that did not work is said as such (the recipe's own fault to fix); every other answer is an app that did not start.
      if (!ready) return { ...base, durationMs: Math.max(0, now() - started), routes: [], notRun: answer === "sign_in_failed" ? "sign_in_failed" : "app_did_not_start", ...ledger.rows(), ...measureBook.run(input.measurePolicy) };
      for (const route of pending) {
        const left = deadline - now();
        const recording = wantVideo && side === "after";
        if (left <= 0) { fail(route, "time_limit"); continue; }
        const answer = await within(() => driver.capture(side, route, { maskSelectors, timeoutMs: Math.min(pageMs, left), ...(recording ? { video: true as const } : {}), ...ledger.optionsFor(route), ...measureBook.optionsFor(route), ...stateBook.optionsFor(route) }), Math.min(pageMs, left));
        ledger.keep(side, route, answer);
        measureBook.keep(side, route, answer);
        stateBook.keep(side, route, answer);
        const shot = answer === TIMED_OUT ? "time_limit" : keepShot(answer, input.redactor);
        if (shot === "masked_content") leaked = true;
        if (typeof shot === "string") fail(route, shot);
        else kept[side].set(route, shot);
        // The recording of the candidate's page: kept only for a page that failed to load or showed errors; one that left none says "not recorded".
        if (recording) {
          // A page whose text a mask had to rewrite (the driver says "withheld") was not showing fixture data only, healthy or not: the run drops every video.
          if (typeof answer === "object" && answer !== null && (answer as { videoNotKept?: unknown }).videoNotKept === "withheld") leaked = true;
          const video = answer === TIMED_OUT || answer === FAILED ? keepVideo({}, shot, input.redactor) : keepVideo(answer, shot, input.redactor);
          if (video !== undefined) videos.set(route, video);
        }
      }
    } finally {
      // Always asked, never waited on past its bound: a stop that fails or hangs changes no result.
      await within(() => driver.stopApp(side), BROWSER_EVIDENCE_STOP_MS);
    }
  }

  let used = 0;
  let videosKept = 0;
  let videoBytes = 0;
  const results: Array<BrowserEvidenceRouteResult<BrowserEvidenceShot>> = routes.map((route) => {
    const before = kept.before.get(route);
    const after = kept.after.get(route);
    const reason = failed.get(route);
    let result: BrowserEvidenceRouteResult<BrowserEvidenceShot>;
    if (reason !== undefined || before === undefined || after === undefined) result = { route, status: "not_run", reason: reason ?? "capture_failed" };
    else if (used + before.bytes.byteLength + after.bytes.byteLength > totalBytes) result = { route, status: "not_run", reason: "over_size_cap" };
    else {
      used += before.bytes.byteLength + after.bytes.byteLength;
      result = { route, status: "shown", before: { sha256: before.sha256, bytes: before.bytes }, after: { sha256: after.sha256, bytes: after.bytes }, consoleErrors: { before: before.consoleErrors, after: after.consoleErrors }, ...(before.trace === undefined || after.trace === undefined ? {} : { trace: { before: before.trace, after: after.trace } }) };
    }
    // The video belongs to the page's FINAL result, and only when that result is one a video may be kept for (a page whose pair was dropped over the byte budget, say, is not).
    const found = videos.get(route);
    if (found === undefined || !browserEvidenceVideoEligible(result)) return result;
    // One page withheld for what it showed, on either side (or one whose text a mask had to rewrite), takes every video of the run with it.
    if (leaked) return { ...result, videoNotKept: "withheld" };
    if ("video" in found) {
      if (videosKept + 1 > BROWSER_EVIDENCE_VIDEOS_MAX || videoBytes + found.video.bytes.byteLength > BROWSER_EVIDENCE_VIDEO_TOTAL_MAX_BYTES) return { ...result, videoNotKept: "over_size_cap" };
      videosKept += 1;
      videoBytes += found.video.bytes.byteLength;
      return { ...result, video: found.video };
    }
    return { ...result, videoNotKept: found.notKept };
  });
  return { ...base, durationMs: Math.max(0, now() - started), routes: results, ...ledger.rows(), ...measureBook.run(input.measurePolicy), ...stateBook.pairs() };
}
