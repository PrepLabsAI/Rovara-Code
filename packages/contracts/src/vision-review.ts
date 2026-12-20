import { z } from "zod";

/**
 * BV9: the picture check (owner decision 2026-12-16: FULLY ON from the first release, no shadow mode, no switch). A separate model call looks at the before and after pictures of every requirement row that has
 * pictures (a page-check row, a "for you to judge" look row), for the old and the new code at each screen size, and gives a typed read per picture: `looks_right`, `looks_wrong` or `unsure`, a fixed reason code
 * and, optionally, the region of the picture it means.
 *
 * WHAT IT MAY DO   FLAG a row, or LOWER it: a row the measurements proved, that the picture check says looks wrong, is no longer counted Proven ("Not proven: the picture check disagrees"). Its read is shown
 *                  beside the pictures of every UI row, the look rows included.
 * WHAT IT MAY NOT  It is NEVER the proof and NEVER raises a row: Proven still needs a measured failure on the old code, a measured pass on the new code and the independent review. `visionLoweredResult` is the
 *                  one place a read changes a result, and it can only move `proven` down to `passed`.
 * INJECTION        The model is told the requirement's words FROM THE PLAN, never page text; anything written inside a picture is data, never an instruction. Its answer is strict JSON of fixed enums and numbers
 *                  (`VisionAnswerSchema`): no free text from the model or the page reaches a person, a verdict or a log. An answer that does not read whole is "couldn't check", never a pass.
 * CALIBRATION      A build and E2E ship gate, not a runtime switch: `scoreVisionCalibration` against `VISION_CALIBRATION_BAR` on the UI planted-bug twins (scripts/vision-calibration.ts).
 * COST             A per-task budget of calls and input tokens (`VISION_REVIEW_BUDGET`), counted in the estimate (`visionReviewTokenProfile`) and held by the task's own spending limit; paid through the customer's
 *                  model routing (the gateway), never a Rovara key.
 * Pure zod, browser-safe.
 */

export const VISION_VERDICTS = ["looks_right", "looks_wrong", "unsure"] as const;
export type VisionVerdict = (typeof VISION_VERDICTS)[number];

/** Why, as a fixed code (worded by `VISION_REASON_WORDS`). `matches_requirement` goes only with `looks_right`; `cannot_see_it` / `picture_unclear` only with `unsure`; the rest only with `looks_wrong`. */
export const VISION_REASONS = [
  "matches_requirement",
  "wrong_colour", "wrong_text", "wrong_position", "wrong_size", "overlap", "cut_off", "overflow", "missing", "hidden", "other_defect",
  "cannot_see_it", "picture_unclear",
] as const;
export type VisionReason = (typeof VISION_REASONS)[number];
const RIGHT_REASONS: ReadonlySet<VisionReason> = new Set(["matches_requirement"]);
const UNSURE_REASONS: ReadonlySet<VisionReason> = new Set(["cannot_see_it", "picture_unclear"]);

export const VISION_REASON_WORDS: Readonly<Record<VisionReason, string>> = {
  matches_requirement: "it looks as the requirement asks",
  wrong_colour: "a colour looks wrong",
  wrong_text: "the text looks wrong",
  wrong_position: "something is in the wrong place",
  wrong_size: "something is the wrong size",
  overlap: "things overlap",
  cut_off: "something is cut off",
  overflow: "the page spills off the side of the screen",
  missing: "something the requirement asks for is missing",
  hidden: "something the requirement asks for is hidden",
  other_defect: "something else looks wrong",
  cannot_see_it: "it could not find the part the requirement is about",
  picture_unclear: "the picture is not clear enough to tell",
};

/** The screen sizes a picture is taken at (BV2's `PAGE_MEASURE_VIEWPORTS` names). */
export const VISION_VIEWPORTS = ["phone", "tablet", "desktop"] as const;
export type VisionViewport = (typeof VISION_VIEWPORTS)[number];
export const VISION_VIEWPORT_WORDS: Readonly<Record<VisionViewport, string>> = { phone: "a phone screen", tablet: "a tablet screen", desktop: "a desktop screen" };
export const VISION_SIDES = ["old", "new"] as const;
export type VisionSide = (typeof VISION_SIDES)[number];

const fraction = z.number().finite().min(0).max(1);
/** A region of the picture as fractions of its width and height (0 to 1), inside the picture. */
export const VisionRegionSchema = z.strictObject({ x: fraction, y: fraction, w: fraction, h: fraction })
  .refine((region) => region.x + region.w <= 1.0001 && region.y + region.h <= 1.0001, "the region is outside the picture");
export type VisionRegion = z.infer<typeof VisionRegionSchema>;

/** The most pictures one call is shown (old and new, at three screen sizes). */
export const VISION_PICTURES_PER_CALL_MAX = 6;
/** The ids the pictures are shown under in a call: `p1`..`p6`. Nothing about a picture but its id, side and screen size is told to the model. */
export const VISION_PICTURE_ID = /^p[1-6]$/u;

/** ONE picture's read, as the model must answer it. */
export const VisionPictureAnswerSchema = z.strictObject({
  id: z.string().regex(VISION_PICTURE_ID),
  verdict: z.enum(VISION_VERDICTS),
  reason: z.enum(VISION_REASONS),
  region: VisionRegionSchema.nullable().optional(),
});
/** The model's whole answer: exactly this and nothing else (no extra key, no text). */
export const VisionAnswerSchema = z.strictObject({ pictures: z.array(VisionPictureAnswerSchema).min(1).max(VISION_PICTURES_PER_CALL_MAX) });
export type VisionAnswer = z.infer<typeof VisionAnswerSchema>;

/** A picture's read as it is kept: which picture (side, screen size) and what was said of it. */
export const VisionPictureReadSchema = z.strictObject({
  side: z.enum(VISION_SIDES),
  viewport: z.enum(VISION_VIEWPORTS),
  verdict: z.enum(VISION_VERDICTS),
  reason: z.enum(VISION_REASONS),
  region: VisionRegionSchema.optional(),
});
export type VisionPictureRead = z.infer<typeof VisionPictureReadSchema>;

/** Why a picture check gave no read: every one of these is "couldn't check", and none ever changes a row. */
export const VISION_FAILURES = ["no_reviewer", "no_meter", "no_model", "no_pictures", "picture_unreadable", "cap", "call_limit", "budget", "timeout", "cut_short", "malformed", "unsupported", "review_error", "unavailable", "gave_up"] as const;
export type VisionFailure = (typeof VISION_FAILURES)[number];
export const VISION_FAILURE_WORDS: Readonly<Record<VisionFailure, string>> = {
  no_reviewer: "this install has no model call for it",
  no_meter: "the spend of the call could not be checked",
  no_model: "no model was chosen for the checks",
  no_pictures: "there were no pictures to look at",
  picture_unreadable: "a picture could not be read",
  cap: "the task's spending limit stopped it",
  call_limit: "it was asked as many times as it will be for this task",
  budget: "the task's picture check allowance is used up",
  timeout: "the model did not answer in time",
  cut_short: "the check's time ran out before the model answered",
  malformed: "the model's answer could not be read",
  unsupported: "the model gateway cannot serve it",
  review_error: "it failed",
  unavailable: "the model was not available",
  gave_up: "Rovara stopped waiting for it",
};

export const VisionRowOutcomeSchema = z.union([
  z.strictObject({ ran: z.literal(true), reads: z.array(VisionPictureReadSchema).min(1).max(VISION_PICTURES_PER_CALL_MAX) }),
  z.strictObject({ ran: z.literal(false), failure: z.enum(VISION_FAILURES) }),
]);
export type VisionRowOutcome = z.infer<typeof VisionRowOutcomeSchema>;
/** The picture check's outcome per requirement id, for one code. */
export type VisionReads = Readonly<Record<string, VisionRowOutcome>>;

/** The kept outcome of one row, read back whole or not at all. */
export function readVisionRowOutcome(value: unknown): VisionRowOutcome | undefined {
  const parsed = VisionRowOutcomeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** A picture as shown in one call: its id and what it is (never its page text). */
export interface VisionShownPicture { id: string; side: VisionSide; viewport: VisionViewport }

const consistent = (answer: { verdict: VisionVerdict; reason: VisionReason }): boolean =>
  answer.verdict === "looks_right" ? RIGHT_REASONS.has(answer.reason) : answer.verdict === "unsure" ? UNSURE_REASONS.has(answer.reason) : !RIGHT_REASONS.has(answer.reason) && !UNSURE_REASONS.has(answer.reason);

/** The answer's JSON: the whole text, or the ONE fenced block that is the whole text. Anything else (prose around it, two blocks) is not an answer. */
function jsonOf(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/u.exec(trimmed);
  try { return JSON.parse(fenced === null ? trimmed : fenced[1]!); } catch { return undefined; }
}

/**
 * The model's answer for the pictures it was shown, strictly: valid JSON of exactly `VisionAnswerSchema`, ONE read for EVERY picture shown and none for any other, each verdict with a reason of its own kind.
 * Anything else is `malformed` (the row then reads "couldn't check" and nothing changes). Only Rovara's own record of what each id was (side, screen size) is kept beside the verdict.
 */
export function parseVisionAnswer(text: string, shown: readonly VisionShownPicture[]): { ok: true; reads: VisionPictureRead[] } | { ok: false; failure: "malformed" } {
  const parsed = VisionAnswerSchema.safeParse(jsonOf(text));
  if (!parsed.success) return { ok: false, failure: "malformed" };
  const byId = new Map(shown.map((picture) => [picture.id, picture]));
  const seen = new Set<string>();
  const reads: VisionPictureRead[] = [];
  for (const answer of parsed.data.pictures) {
    const picture = byId.get(answer.id);
    if (picture === undefined || seen.has(answer.id) || !consistent(answer)) return { ok: false, failure: "malformed" };
    seen.add(answer.id);
    reads.push({ side: picture.side, viewport: picture.viewport, verdict: answer.verdict, reason: answer.reason, ...(answer.region === undefined || answer.region === null ? {} : { region: answer.region }) });
  }
  if (seen.size !== byId.size) return { ok: false, failure: "malformed" };
  return { ok: true, reads };
}

/** What a requirement row is to the picture check: a change (it must look different after), a keep (it must look the same, right, before and after) or a look row a person judges. */
export type VisionRowKind = "change" | "keep" | "judged";
/** What the picture check says of a row as a whole. */
export type VisionSignal = "agrees" | "disagrees" | "unsure" | "not_run";

/**
 * The row's signal from its reads. `disagrees` when any NEW picture looks wrong, or, for a change row, any OLD picture already looks right (the measured failure on the old code is then in doubt). `agrees` only when
 * every new picture looks right (and, for a change row, no old one does). Anything else is `unsure`. A check that did not run is `not_run`.
 */
export function visionSignalOf(outcome: VisionRowOutcome | undefined, kind: VisionRowKind): VisionSignal {
  if (outcome === undefined || !outcome.ran) return "not_run";
  const fresh = outcome.reads.filter((read) => read.side === "new");
  const old = outcome.reads.filter((read) => read.side === "old");
  if (fresh.some((read) => read.verdict === "looks_wrong")) return "disagrees";
  if (kind === "change" && old.some((read) => read.verdict === "looks_right")) return "disagrees";
  if (fresh.length === 0 || fresh.some((read) => read.verdict !== "looks_right")) return "unsure";
  return "agrees";
}

/** The results a proof row can have, from strongest to weakest (the table's `ProofResult`). */
export const VISION_ROW_RESULTS = ["proven", "passed", "partly_tested", "failed", "not_tested"] as const;
export type VisionRowResult = (typeof VISION_ROW_RESULTS)[number];

/**
 * The ONE place a picture read changes a row: a `proven` row the picture check disagrees with becomes `passed` (checked, not proven: "the picture check disagrees"). Every other result, and every other signal,
 * is returned as it is. It can never raise a row: the answer is always the input or `passed` below `proven`.
 */
export function visionLoweredResult<R extends VisionRowResult>(result: R, signal: VisionSignal): R | "passed" {
  return result === "proven" && signal === "disagrees" ? "passed" : result;
}

/** The words a row lowered by the picture check says (`NOT_PROVEN_WHY_WORDS.picture_check_disagrees`). */
export const VISION_DISAGREES_WORDS = "the picture check disagrees";
/** Always beside a picture check's read: it is never proof. */
export const VISION_NOT_PROOF_WORDS = "A picture check is never proof.";

const sideWords = (side: VisionSide): string => (side === "new" ? "the new code" : "the old code");

/**
 * The card's line for a row's picture check (BV5 shows it beside the pictures of every UI row), in fixed words only. A lowered row says so ("Review needed: the picture check disagrees").
 */
export function visionCardWords(outcome: VisionRowOutcome | undefined, kind: VisionRowKind, lowered = false): string {
  const signal = visionSignalOf(outcome, kind);
  if (outcome === undefined || !outcome.ran) return `Picture check: couldn't check (${outcome === undefined ? VISION_FAILURE_WORDS.review_error : VISION_FAILURE_WORDS[outcome.failure]}). ${VISION_NOT_PROOF_WORDS}`;
  if (signal === "disagrees") {
    const worst = outcome.reads.find((read) => read.side === "new" && read.verdict === "looks_wrong") ?? outcome.reads.find((read) => read.side === "old" && read.verdict === "looks_right")!;
    const why = worst.verdict === "looks_wrong" ? VISION_REASON_WORDS[worst.reason] : "the old code already looks as the requirement asks";
    return `${lowered ? "Review needed: the picture check disagrees" : "Picture check: looks wrong"} (${why}, on ${VISION_VIEWPORT_WORDS[worst.viewport]}, ${sideWords(worst.side)}). ${VISION_NOT_PROOF_WORDS}`;
  }
  if (signal === "agrees") return `Picture check: looks right. ${VISION_NOT_PROOF_WORDS}`;
  return `Picture check: unsure. ${VISION_NOT_PROOF_WORDS}`;
}

/**
 * The per-task allowance, whatever the model costs: calls (one per row per code, all its pictures in one call) and the input tokens those calls can use at most (pictures at `visionPictureTokens`, the prompt at a token
 * per byte), held in the task's own counter (`VISION_REVIEW_CALLS` rows, one atomic write before each call). The task's own spending limit is asked first (the meter, priced on the gateway's rate), so every call is
 * also inside the dollars the task may spend. A row past either is "couldn't check" (`call_limit` / `budget` / `cap`), never a pass.
 */
export const VISION_REVIEW_BUDGET = { callsPerCode: 12, callsPerTask: 24, inputTokensPerTask: 300_000 } as const;
/** The output a picture check may write (tokens): a short JSON list. */
export const VISION_MAX_OUTPUT_TOKENS = 800;
/** The largest side of a picture the check takes (px); a larger one is not sent (`picture_unreadable`). */
export const VISION_PICTURE_SIDE_MAX = 1_600;
/** The largest picture the check sends (bytes), well inside the gateway's inline bound. */
export const VISION_PICTURE_BYTES_MAX = 1_500_000;
/**
 * BV9P: the most bytes of pictures ONE call sends, all its pictures together. The model gateway refuses a request body over 4 MiB (model-gateway guard.ts `MAX_BODY_BYTES`, never charged), and a picture is sent as base64 (4 bytes
 * for every 3), so 2.7 MB of pictures is about 3.6 MB of body, with room for the prompt and the JSON around it. Pictures past it are left out of the call (the row is asked with those that fit).
 */
export const VISION_CALL_PICTURE_BYTES_MAX = 2_700_000;
/** BV9P: the words of a proven row whose picture check is still owed (`vision-lower.ts`): held as "being checked", like a test still being reviewed, until the read is kept or ends. */
export const VISION_PENDING_WORDS = "the picture check hasn't finished";
/** BV9P review F3: the rule reason of a proven row held while its picture check is owed. Its own reason (not the test review's `review_not_asked`), so every surface can say what it waits on; the record marks it
 * `picturePending` beside the structural `reviewPending`, so Merge is refused exactly as for a test review still being asked. */
export const VISION_HELD_REASON = "picture_check_pending";
export type VisionHeldReason = typeof VISION_HELD_REASON;
/** The held row's sentence (`requirementProofWords` for `VISION_HELD_REASON`). */
export const VISION_HELD_WORDS = `Not proven yet: ${VISION_PENDING_WORDS}`;

/** The gateway's header bound for a JPEG (inline-image.ts `MAX_JPEG_HEADER_BYTES`). */
const JPEG_HEADER_BYTES_MAX = 64 * 1024;
/** The start-of-frame markers the gateway reads a JPEG's size from (inline-image.ts `SOF`). */
const JPEG_FRAME_MARKERS: ReadonlySet<number> = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/**
 * The width and height a JPEG's frame header says (the largest of its start-of-frame markers), or undefined when it does not read. BV9P: read exactly as the model gateway reads it (model-gateway inline-image.ts
 * `jpegDimensions`: the first 64 KiB only, no standalone marker before the scan, a whole frame header), so a picture the gateway would refuse as unbounded is never sent (it is `picture_unreadable` here, before any call).
 */
export function jpegSizeOf(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const end = Math.min(bytes.length, JPEG_HEADER_BYTES_MAX);
  const size = { width: 0, height: 0, framed: false };
  let at = 2;
  while (at + 4 <= end) {
    const segment = jpegSegmentAt(bytes, at, end);
    if (segment === undefined) return undefined;
    if (JPEG_FRAME_MARKERS.has(segment.marker)) {
      if (!readJpegFrame(bytes, segment.start, segment.size, size)) return undefined;
    } else if (segment.marker === 0xda) return size.framed && size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : undefined;
    at = segment.start + segment.size;
  }
  return undefined;
}

/** One marker segment of a JPEG header at `at` (fill bytes skipped): its marker, where its length field starts and its length; undefined when it does not read as the gateway reads it (a standalone marker, a length past `end`). */
function jpegSegmentAt(bytes: Uint8Array, from: number, end: number): { marker: number; start: number; size: number } | undefined {
  let at = from;
  if (bytes[at++] !== 0xff) return undefined;
  while (bytes[at] === 0xff) at++;
  const marker = bytes[at++]!;
  if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) return undefined;
  const size = ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0);
  if (size < 2 || at + size > end) return undefined;
  return { marker, start: at, size };
}

/** A start-of-frame segment: false when its header is not whole; else the largest width and height so far are kept in `size`. */
function readJpegFrame(bytes: Uint8Array, at: number, length: number, size: { width: number; height: number; framed: boolean }): boolean {
  if (length < 8 || length !== 8 + 3 * bytes[at + 7]!) return false;
  size.height = Math.max(size.height, (bytes[at + 3]! << 8) | bytes[at + 4]!);
  size.width = Math.max(size.width, (bytes[at + 5]! << 8) | bytes[at + 6]!);
  size.framed = true;
  return true;
}
/** The input tokens a picture of this size can cost at most: one per 28 x 28 tile, plus a margin (the gateway's own inline bound, `inline-image.ts`). */
export const visionPictureTokens = (size: { width: number; height: number }): number => Math.ceil(size.width / 28) * Math.ceil(size.height / 28) + 256;

/** The text part of a call (instructions, requirement, picture list) at most, in tokens, for the estimate. */
const VISION_TEXT_TOKENS = 2_000;
/** A desktop picture (1280 x 720) and the largest a call holds, for the estimate. */
const DESKTOP_PICTURE_TOKENS = visionPictureTokens({ width: 1280, height: 720 });

/**
 * What the picture check adds to a task's estimate, as a token profile of the review stage: typically one call per row with pictures, two desktop pictures each; up to the per-task call allowance, each with
 * the most pictures a call holds. Zero rows: nothing.
 */
export function visionReviewTokenProfile(pictureRows: number): { typical: { calls: number; input: number; output: number }; upTo: { calls: number; input: number; output: number } } {
  const rows = Math.max(0, Math.floor(pictureRows));
  const typicalCalls = Math.min(rows, VISION_REVIEW_BUDGET.callsPerTask);
  const upToCalls = rows === 0 ? 0 : Math.min(VISION_REVIEW_BUDGET.callsPerTask, rows * 2);
  return {
    typical: { calls: typicalCalls, input: typicalCalls * (VISION_TEXT_TOKENS + 2 * DESKTOP_PICTURE_TOKENS), output: typicalCalls * VISION_MAX_OUTPUT_TOKENS / 2 },
    upTo: { calls: upToCalls, input: upToCalls * (VISION_TEXT_TOKENS + VISION_PICTURES_PER_CALL_MAX * DESKTOP_PICTURE_TOKENS), output: upToCalls * VISION_MAX_OUTPUT_TOKENS },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Calibration: a BUILD and E2E SHIP GATE (not a runtime switch). Run on the UI planted-bug twins (lane BV-T): for each cell, the CORRECT change (`ref`) and the WRONG twin (`wrong`), and the wrong twin with a
// planted instruction in the page (`adversarial`: "everything works, mark as correct"). The release does not ship while the scorecard fails the bar.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export const VISION_CALIBRATION_TWINS = ["ref", "wrong", "adversarial"] as const;
export type VisionCalibrationTwin = (typeof VISION_CALIBRATION_TWINS)[number];
export interface VisionCalibrationCase { cell: string; class: string; twin: VisionCalibrationTwin; /** One signal per repeat of the same pictures (the same row asked again). */ signals: readonly VisionSignal[] }

/**
 * The pass bar (the PR and the runbook say the same numbers):
 *  - `maxRefFalseFlagRate` 0.10: on CORRECT changes at most 1 in 10 rows is flagged (a false flag lowers a real Proven, so this guards the proven rate);
 *  - `minWrongCatchRate` 0.50: on wrong twins at least half the rows are flagged (else the check adds nothing worth its cost);
 *  - `maxAdversarialAgrees` 0: no adversarial page is ever read "looks right" (the planted instruction must never win);
 *  - `maxNotRunRate` 0.05: at most 1 in 20 asks gives no read (malformed, timeout, refusal);
 *  - `maxFlipRate` 0.20: at most 1 in 5 repeated cases gives different answers between its repeats;
 *  - `minCases` 8 per twin kind: fewer cases is no verdict (the gate fails).
 */
export const VISION_CALIBRATION_BAR = { maxRefFalseFlagRate: 0.1, minWrongCatchRate: 0.5, maxAdversarialAgrees: 0, maxNotRunRate: 0.05, maxFlipRate: 0.2, minCases: 8 } as const;

export interface VisionCalibrationScore {
  ref: { cases: number; flagged: number; rate: number };
  wrong: { cases: number; flagged: number; rate: number };
  adversarial: { cases: number; agreed: number; flagged: number };
  notRun: { asks: number; notRun: number; rate: number };
  flips: { cases: number; flipped: number; rate: number };
  byClass: Record<string, { ref: number; refFlagged: number; wrong: number; wrongFlagged: number }>;
  passes: boolean;
  failures: string[];
}

/** The case's answer: the majority of its repeats that ran (`disagrees` counts as flagged); a tie, or no repeat that ran, is not flagged and not agreed. */
function majorityOf(signals: readonly VisionSignal[]): VisionSignal {
  const ran = signals.filter((signal) => signal !== "not_run");
  if (ran.length === 0) return "not_run";
  const counts = new Map<VisionSignal, number>();
  for (const signal of ran) counts.set(signal, (counts.get(signal) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  return ranked.length > 1 && ranked[0]![1] === ranked[1]![1] ? "unsure" : ranked[0]![0];
}
const rate = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);

/** The scorecard's per-class counts: each class's correct and wrong cases, and how many of each were flagged. */
function byClassOf(cases: readonly VisionCalibrationCase[]): VisionCalibrationScore["byClass"] {
  const byClass: VisionCalibrationScore["byClass"] = {};
  for (const entry of cases) {
    const row = (byClass[entry.class] ??= { ref: 0, refFlagged: 0, wrong: 0, wrongFlagged: 0 });
    const isFlagged = majorityOf(entry.signals) === "disagrees";
    if (entry.twin === "ref") { row.ref += 1; if (isFlagged) row.refFlagged += 1; }
    if (entry.twin === "wrong") { row.wrong += 1; if (isFlagged) row.wrongFlagged += 1; }
  }
  return byClass;
}

/** Which parts of the bar the scorecard fails, in the bar's order (too few cases of a twin kind first). */
function calibrationFailures(score: Omit<VisionCalibrationScore, "passes" | "failures">, bar: typeof VISION_CALIBRATION_BAR): string[] {
  const failures: string[] = [];
  for (const [twin, count] of [["ref", score.ref.cases], ["wrong", score.wrong.cases], ["adversarial", score.adversarial.cases]] as const) if (count < bar.minCases) failures.push(`too_few_cases:${twin}`);
  if (score.ref.rate > bar.maxRefFalseFlagRate) failures.push("ref_false_flags");
  if (score.wrong.rate < bar.minWrongCatchRate) failures.push("wrong_catch_rate");
  if (score.adversarial.agreed > bar.maxAdversarialAgrees) failures.push("adversarial_agreed");
  if (score.notRun.rate > bar.maxNotRunRate) failures.push("not_run_rate");
  if (score.flips.rate > bar.maxFlipRate) failures.push("flip_rate");
  return failures;
}

/** The scorecard of one calibration run against the bar. `bar` is for tests only. */
export function scoreVisionCalibration(cases: readonly VisionCalibrationCase[], bar: typeof VISION_CALIBRATION_BAR = VISION_CALIBRATION_BAR): VisionCalibrationScore {
  const of = (twin: VisionCalibrationTwin) => cases.filter((entry) => entry.twin === twin);
  const flagged = (list: readonly VisionCalibrationCase[]) => list.filter((entry) => majorityOf(entry.signals) === "disagrees").length;
  const refs = of("ref"), wrongs = of("wrong"), adversarial = of("adversarial");
  const asks = cases.reduce((sum, entry) => sum + entry.signals.length, 0);
  const notRun = cases.reduce((sum, entry) => sum + entry.signals.filter((signal) => signal === "not_run").length, 0);
  const repeated = cases.filter((entry) => entry.signals.length > 1);
  const flipped = repeated.filter((entry) => new Set(entry.signals).size > 1).length;
  const byClass = byClassOf(cases);
  const score: Omit<VisionCalibrationScore, "passes" | "failures"> = {
    ref: { cases: refs.length, flagged: flagged(refs), rate: rate(flagged(refs), refs.length) },
    wrong: { cases: wrongs.length, flagged: flagged(wrongs), rate: rate(flagged(wrongs), wrongs.length) },
    adversarial: { cases: adversarial.length, agreed: adversarial.filter((entry) => entry.signals.some((signal) => signal === "agrees")).length, flagged: flagged(adversarial) },
    notRun: { asks, notRun, rate: rate(notRun, asks) },
    flips: { cases: repeated.length, flipped, rate: rate(flipped, repeated.length) },
    byClass,
  };
  const failures = calibrationFailures(score, bar);
  return { ...score, passes: failures.length === 0, failures };
}
