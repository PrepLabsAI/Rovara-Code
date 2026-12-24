// TE-H1 browser evidence, slice 2: what the worker, the broker and the pages agree on once the capture is wired (DEC 241). Slice 1 (browser-evidence.ts) holds the setting, the recipe, the masks,
// the caps and the pack's `visual` check; this file adds only the wiring around them:
//   - the worker feature `task.browserEvidence.v1` and the invocation payload field (the recipe), so an older worker is refused cleanly;
//   - the chunked `browser-evidence` callback's single upload: one byte string of at most `BROWSER_EVIDENCE_UPLOAD_MAX_BYTES` (a small header, the JPEGs and, from slice 4, the videos of failed pages), decoded and checked whole
//     (`checkedBrowserEvidenceCaptured`) before anything of it is stored;
//   - the download rule for a v2 pack's pairs (an image is served only when the task's CURRENT pack names it), the task page's before/after panel, and the pack read back as the outcome
//     the pull request's text lines are written from;
// Browser-safe and pure: nothing here imports a Node module.
import { z } from "zod";
import {
  BrowserEvidenceSignInValuesSchema, BROWSER_EVIDENCE_CHECK_ID, BROWSER_EVIDENCE_NOT_PROOF_WORDS, BROWSER_EVIDENCE_VIDEO_CHECK_ID, BROWSER_EVIDENCE_VIDEO_MAX_BYTES, BROWSER_EVIDENCE_VIDEO_NOT_KEPT_REASONS, BROWSER_EVIDENCE_VIDEO_NOT_KEPT_WORDS, BROWSER_EVIDENCE_VIDEO_TOTAL_MAX_BYTES, isBrowserEvidenceNotRunLine, browserEvidenceNotRunLine, browserEvidenceNotRunReasonOfLine, BROWSER_EVIDENCE_NOT_SHOWN_REASONS, BROWSER_EVIDENCE_NOT_SHOWN_WORDS, BROWSER_EVIDENCE_RUN_BY_WORDS, BROWSER_EVIDENCE_ASSERTION_RESULTS,
  BROWSER_EVIDENCE_TOTAL_MAX_BYTES, BROWSER_EVIDENCE_SCREENSHOT_MAX_BYTES, BROWSER_EVIDENCE_STATE_PICTURES_MAX, BROWSER_EVIDENCE_STATE_TOTAL_MAX_BYTES, BrowserEvidenceRecipeSchema, browserEvidenceStateKeyOf, checkedBrowserEvidenceCaptured, isBrowserEvidenceRoute,
  type BrowserEvidenceAssertionResult, type BrowserEvidenceCaptured, type BrowserEvidenceIsolation, type BrowserEvidenceNotRunReason, type BrowserEvidenceNotShownReason, type BrowserEvidenceOutcome, type BrowserEvidenceRecipe, type BrowserEvidenceVideoNotKeptReason,
} from "./browser-evidence.js";
import { PAGE_ASSERTION_ID, PAGE_ASSERTIONS_MAX, PageAssertionSchema, PageChecksSchema } from "./page-checks.js";
import { SignedInDispatchSchema, SignedInUnitRowSchema, type SignedInUnitRow } from "./signed-in-plan.js";
import { SignedInMeasureUnitRowSchema, type SignedInMeasureUnitRow } from "./signed-in-measure.js";
import { PageViewportSizeSchema } from "./page-measure-policy.js";
import { readPageMeasureRun } from "./page-measure-facts.js";
import { PAGE_MEASURE_ASSERTION_ID, PAGE_MEASURE_ASSERTIONS_MAX, PAGE_MEASURE_CANARY_RESULTS, PAGE_MEASURE_STEPS_MAX, PageMeasureChecksSchema, PageMeasureExpectationSchema, PageMeasureSideSchema, PageMeasureStepSchema, PageMeasuredValueSchema, PageViewportRefSchema } from "./page-measures.js";
import { BrowserTraceSchema, readHeldTrace, traceErrorCounts, traceField, tracePanelRows, tracesField, type BrowserTracePair, type BrowserTracePanelRow } from "./browser-evidence-trace.js";
import type { ArtifactRef, EvidencePackV2, EvidencePackV2Read } from "./evidence.js";

// ---- the feature and the payload

/** The worker feature that runs browser evidence in a CHECKS run (it reads `browserEvidence`). The broker sends the field only to a worker whose /ping lists it, and never drops it: an older worker is refused the step. */
export const BROWSER_EVIDENCE_FEATURE = "task.browserEvidence.v1" as const;
/** Slice 4: a recipe with `video` is sent only to a worker whose /ping lists this (an older worker's strict parse would refuse the field and the whole step); it is withheld with `task.browserEvidence.v1` when the executor image is not on the host. */
export const BROWSER_EVIDENCE_VIDEO_FEATURE = "task.browserEvidenceVideo.v1" as const;
/**
 * A coding (IMPLEMENT) run that carries `browserEvidence` with `evidenceCapture`: the worker takes the pictures at the end of the run and the coding agent may `look_at_page`. A previous-release worker lists
 * `task.browserEvidence.v1` and `task.evidenceCapture.v1` but its strict schema refuses both fields on a coding run, so the broker sends them to a coding run only when /ping lists THIS feature (otherwise the run is
 * sent without them and goes on as it always did). Withheld with the browser evidence feature when the executor image is not ready.
 */
export const BROWSER_EVIDENCE_CODING_FEATURE = "task.browserEvidenceCoding.v1" as const;
/**
 * Rung 2 of the zero-setup browser proof: a verification (CHECKS) run that carries `browserEvidencePageChecks` also evaluates the approved plan's page assertions on the base code and on the change, in the run that takes the
 * pictures, and reports one verdict per assertion. Sent only to a worker whose /ping lists this feature; an older worker is sent the run without the field (its strict parse would refuse it) and the assertions read "not run".
 */
export const BROWSER_EVIDENCE_ASSERTIONS_FEATURE = "task.browserEvidenceAssertions.v1" as const;
/**
 * The same page assertions on a coding (IMPLEMENT) run that already takes the pictures at its end (`BROWSER_EVIDENCE_CODING_FEATURE`): the worker evaluates them in a clean proof round (never the agent's sandbox: its processes stopped, a
 * fresh container over a clean checkout of the exact candidate and base commits), and reports a verdict per assertion; with no clean round it sends the capture no assertions. A task whose plan has page checks but no CHECKS rerun (`e2e.required` off) is judged from this run, never left with "did not run on the change". A worker that lists only the feature above refuses `browserEvidencePageChecks`
 * on a coding run (its strict parse), so the broker sends it only when /ping lists THIS one; an older worker is sent the run without the field and the assertions read "not run". Withheld with the assertions feature when the executor image lacks them.
 */
export const BROWSER_EVIDENCE_CODING_ASSERTIONS_FEATURE = "task.browserEvidenceCodingAssertions.v1" as const;
/** The label the executor image carries when its capture program evaluates page assertions (`environments/e2e-executor/Dockerfile`). The worker lists the feature above only while the image on its host has it: a new worker with an older image would otherwise send a plan that image refuses whole, and lose the pictures too. */
export const BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL = "io.rovara.browser-evidence.assertions" as const;
export const BROWSER_EVIDENCE_ASSERTIONS_IMAGE_LABEL_VALUE = "v1" as const;
/** The approved plan's `pageChecks`, as the dispatch carries them (the plan's own words, frozen with its digest). Needs the recipe beside it, and a recipe with no sign-in: assertions are for signed-out pages only. */
export const BrowserEvidencePageChecksPayloadSchema = PageChecksSchema;
/**
 * BV (wiring): the label the executor image carries when its capture program reads the plan's MEASURE checks (BV2's `page-measure.ts`, with the pinned axe-core 4.14.1 it loads into an isolated world). The worker lists
 * `PAGE_MEASURES_FEATURE` (`page-measures.ts`) only while the image on its host has it: a new worker with an older image would otherwise send a plan that image refuses whole (its strict parse) and lose the pictures too (BV5-4).
 */
export const BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL = "io.rovara.browser-evidence.measures" as const;
export const BROWSER_EVIDENCE_MEASURES_IMAGE_LABEL_VALUE = "v1" as const;
/**
 * PCV: a run that carries measure checks also takes one picture per measure visit AFTER the visit's steps, at its own screen size (`BrowserEvidenceStatePair`), for the picture check. The broker sends `browserEvidenceStatePictures` only
 * to a worker that lists this feature (an older worker's strict parse would refuse the field); the worker lists it only while its executor image carries `BROWSER_EVIDENCE_STATES_IMAGE_LABEL` (an older image refuses the plan
 * field whole, and would lose the pictures too).
 */
export const BROWSER_EVIDENCE_STATES_FEATURE = "task.browserEvidenceStates.v1" as const;
export const BROWSER_EVIDENCE_STATES_IMAGE_LABEL = "io.rovara.browser-evidence.states" as const;
export const BROWSER_EVIDENCE_STATES_IMAGE_LABEL_VALUE = "v1" as const;
/**
 * LOC: the label the executor image carries when its measure kit resolves container locators (`{ containerOf }`, `page-measures.ts`). The worker lists `PAGE_MEASURE_CONTAINERS_FEATURE` only while the image on its host has it (and
 * the measures label): an older image refuses a plan with such a locator whole (its strict parse), and would lose the pictures and every other measure too.
 */
export const BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL = "io.rovara.browser-evidence.measure-containers" as const;
export const BROWSER_EVIDENCE_CONTAINERS_IMAGE_LABEL_VALUE = "v1" as const;
/** GAP: the label the executor image carries when it judges a distance (`gapAtLeast`, `gapAtMost`, `page-measures.ts`). The worker lists `PAGE_MEASURE_GAPS_FEATURE` only while the image on its host has it (and the measures label). */
export const BROWSER_EVIDENCE_GAPS_IMAGE_LABEL = "io.rovara.browser-evidence.measure-gaps" as const;
export const BROWSER_EVIDENCE_GAPS_IMAGE_LABEL_VALUE = "v1" as const;
/** PCV: the invocation payload's field: take the state pictures. Only beside `browserEvidencePageMeasures`. */
export const BrowserEvidenceStatePicturesPayloadSchema = z.literal(true);
/**
 * FX4 item 1 (capability handshake): a state picture may carry the new picture alone (no `before`). A broker built before that refuses such an upload whole at finalize (its strict header parse), and the run loses all its browser
 * evidence, and its one upload row stays open, so the worker cannot retry with other bytes. So the broker tells the worker it accepts them: `browserEvidenceNewOnlyStates: true` in the dispatch, sent only to a worker that lists
 * this feature (an older worker's strict parse would refuse the field) and only beside `browserEvidenceStatePictures`. A worker keeps a new-only state ONLY when it got the field; without it (a broker built before, or a rolled-back
 * one) it drops them before the first upload, and every other picture and row of the run is kept.
 */
export const BROWSER_EVIDENCE_NEW_ONLY_STATES_FEATURE = "task.browserEvidenceNewOnlyStates.v1" as const;
export const BrowserEvidenceNewOnlyStatesPayloadSchema = z.literal(true);
/**
 * The approved plan's `pageMeasures` (typed browser assertions), as the dispatch carries them: the plan's own words, frozen with its digest (`pageMeasuresDigestOfDispatch`). The same rule as the page checks: only beside a recipe
 * with no sign-in (signed-out pages), in a verification run or a coding run that takes the pictures (judged there only in a clean proof round). Sent only to a worker that lists `PAGE_MEASURES_FEATURE`.
 */
export const BrowserEvidencePageMeasuresPayloadSchema = PageMeasureChecksSchema;
/** Rung 3: the approved plan's signed-in checks with the verified app and its auth facts (names only), as the dispatch carries them. Needs the recipe beside it, as the page checks do. */
export const BrowserEvidenceSignedInPayloadSchema = SignedInDispatchSchema;
/** The invocation payload's field: the project's recipe, as the owner set it. Strict, so a worker that reads it reads exactly what was validated. */
export const BrowserEvidencePayloadSchema = BrowserEvidenceRecipeSchema;
export type BrowserEvidencePayload = BrowserEvidenceRecipe;

// ---- the sign-in callback (slice 3)

/** The callback action a CHECKS run asks for the project's saved sign-in with, only when its recipe has a sign-in. The broker answers from the company's secret store, never from the request. */
export const BROWSER_EVIDENCE_SIGN_IN_ACTION = "browser-evidence-sign-in" as const;
/** The broker's answer: the saved values (read at that moment, never kept by the worker beyond the run), or `not_set` when nothing is saved. Fixed shape: no secret is ever in an error. */
export const BrowserEvidenceSignInAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), values: BrowserEvidenceSignInValuesSchema }).strict(),
  z.object({ status: z.literal("not_set") }).strict(),
]);
export type BrowserEvidenceSignInAnswer = z.infer<typeof BrowserEvidenceSignInAnswerSchema>;

// ---- the callback's upload

/** The room the header of an upload may take (the run's rows, never the pictures). */
export const BROWSER_EVIDENCE_UPLOAD_HEADER_MAX_BYTES = 64 * 1024;
/** The most one upload holds: the run's picture budget (4 MiB), its video budget (4 MiB) and its header. The broker refuses an `init` over this before it keeps a byte. */
export const BROWSER_EVIDENCE_UPLOAD_MAX_BYTES = BROWSER_EVIDENCE_TOTAL_MAX_BYTES + BROWSER_EVIDENCE_VIDEO_TOTAL_MAX_BYTES + BROWSER_EVIDENCE_STATE_TOTAL_MAX_BYTES + BROWSER_EVIDENCE_UPLOAD_HEADER_MAX_BYTES;
const UPLOAD_MAGIC = new Uint8Array([0x52, 0x42, 0x45, 0x31]); // "RBE1"
const SHA = /^[a-f0-9]{64}$/u;
const INVALID_UPLOAD = "browser evidence upload is not valid";

type HeaderShot = { sha256: string; bytes: number };
/** The header: the captured run with each picture's (and video's) bytes replaced by its size (the bytes follow the header, in the order of the routes: before, after, then the page's video). */
type HeaderVideo = { video?: HeaderShot; videoNotKept?: BrowserEvidenceVideoNotKeptReason };
type HeaderState = { route: string; checks: string[]; viewport: { width: number; height: number }; before?: HeaderShot; after: HeaderShot };
type UploadHeader = Omit<BrowserEvidenceCaptured, "routes" | "states"> & { states?: HeaderState[] } & { routes: Array<({ route: string; status: "not_run"; reason: BrowserEvidenceNotRunReason } & HeaderVideo) | ({ route: string; status: "shown"; before: HeaderShot; after: HeaderShot; consoleErrors: { before: number; after: number }; trace?: BrowserTracePair } & HeaderVideo)> };

/** The run as one byte string: `RBE1`, the header's length (4 bytes, big endian), the header (JSON), then the pictures. Throws on a run `checkedBrowserEvidenceCaptured` refuses. */
export function encodeBrowserEvidenceUpload(captured: BrowserEvidenceCaptured): Uint8Array {
  const { states: statePairs, ...checked } = checkedBrowserEvidenceCaptured(captured);
  const pictures: Uint8Array[] = [];
  const header: UploadHeader = {
    ...checked,
    routes: checked.routes.map((row) => {
      const { video, ...rest } = row;
      const tail: HeaderVideo = video === undefined ? {} : { video: { sha256: video.sha256, bytes: video.bytes.byteLength } };
      if (row.status !== "shown") { if (video !== undefined) pictures.push(video.bytes); return { ...rest, ...tail } as UploadHeader["routes"][number]; }
      pictures.push(row.before.bytes, row.after.bytes);
      if (video !== undefined) pictures.push(video.bytes);
      return { ...rest, before: { sha256: row.before.sha256, bytes: row.before.bytes.byteLength }, after: { sha256: row.after.sha256, bytes: row.after.bytes.byteLength }, ...tail } as UploadHeader["routes"][number];
    }),
  };
  // PCV: the state pictures' bytes follow every route's, pair by pair (before when the pair has one, then after), in the header's order.
  if (statePairs !== undefined) {
    header.states = statePairs.map((pair) => ({ route: pair.route, checks: [...pair.checks], viewport: { ...pair.viewport }, ...(pair.before === undefined ? {} : { before: { sha256: pair.before.sha256, bytes: pair.before.bytes.byteLength } }), after: { sha256: pair.after.sha256, bytes: pair.after.bytes.byteLength } }));
    for (const pair of statePairs) pictures.push(...(pair.before === undefined ? [] : [pair.before.bytes]), pair.after.bytes);
  }
  const text = new TextEncoder().encode(JSON.stringify(header));
  const total = UPLOAD_MAGIC.byteLength + 4 + text.byteLength + pictures.reduce((sum, picture) => sum + picture.byteLength, 0);
  if (text.byteLength > BROWSER_EVIDENCE_UPLOAD_HEADER_MAX_BYTES || total > BROWSER_EVIDENCE_UPLOAD_MAX_BYTES) throw new Error(INVALID_UPLOAD);
  const out = new Uint8Array(total);
  out.set(UPLOAD_MAGIC, 0);
  new DataView(out.buffer).setUint32(UPLOAD_MAGIC.byteLength, text.byteLength, false);
  let at = UPLOAD_MAGIC.byteLength + 4;
  out.set(text, at);
  at += text.byteLength;
  for (const picture of pictures) { out.set(picture, at); at += picture.byteLength; }
  return out;
}

const HeaderShotSchema = z.object({ sha256: z.string().regex(SHA), bytes: z.number().int().positive().max(BROWSER_EVIDENCE_TOTAL_MAX_BYTES) }).strict();
const HeaderVideoSchema = z.object({ sha256: z.string().regex(SHA), bytes: z.number().int().positive().max(BROWSER_EVIDENCE_VIDEO_MAX_BYTES) }).strict();

/**
 * The run an upload holds, checked whole: the magic, the header's size, every picture's size and the byte string's end agreeing, and then `checkedBrowserEvidenceCaptured` (the run's shape, each picture
 * within the screenshot cap, all within the run's budget, each video a WebM within the video caps and only on a page that failed). Throws one fixed sentence otherwise; nothing of a refused upload is returned. A picture's digest is checked where it is stored.
 */
export function decodeBrowserEvidenceUpload(bytes: Uint8Array): BrowserEvidenceCaptured {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < UPLOAD_MAGIC.byteLength + 4 || bytes.byteLength > BROWSER_EVIDENCE_UPLOAD_MAX_BYTES || !UPLOAD_MAGIC.every((value, index) => bytes[index] === value)) throw new Error(INVALID_UPLOAD);
    const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(UPLOAD_MAGIC.byteLength, false);
    const start = UPLOAD_MAGIC.byteLength + 4;
    if (headerLength === 0 || headerLength > BROWSER_EVIDENCE_UPLOAD_HEADER_MAX_BYTES || start + headerLength > bytes.byteLength) throw new Error(INVALID_UPLOAD);
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, start + headerLength)));
    if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { routes?: unknown }).routes)) throw new Error(INVALID_UPLOAD);
    const header = parsed as { routes: unknown[] };
    let at = start + headerLength;
    const take = (size: number): Uint8Array => {
      const out = bytes.slice(at, at + size);
      at += size;
      if (out.byteLength !== size) throw new Error(INVALID_UPLOAD);
      return out;
    };
    const routes = header.routes.map((row: unknown) => {
      if (typeof row !== "object" || row === null) return row;
      const entry = row as { status?: unknown; before?: unknown; after?: unknown; video?: unknown };
      const pictures: Record<string, unknown> = {};
      if (entry.status === "shown") {
        const before = HeaderShotSchema.parse(entry.before);
        const after = HeaderShotSchema.parse(entry.after);
        pictures["before"] = { sha256: before.sha256, bytes: take(before.bytes) };
        pictures["after"] = { sha256: after.sha256, bytes: take(after.bytes) };
      } else if (entry.status !== "not_run") return row;
      // The video's bytes follow the page's pictures, in the same order the header names them.
      if (entry.video !== undefined) {
        const video = HeaderVideoSchema.parse(entry.video);
        pictures["video"] = { sha256: video.sha256, bytes: take(video.bytes) };
      }
      return { ...row, ...pictures };
    });
    const states = statesOfHeader((parsed as { states?: unknown }).states, take);
    // Not one byte more than the header says, or the upload carries something nobody checked.
    if (at !== bytes.byteLength) throw new Error(INVALID_UPLOAD);
    return checkedBrowserEvidenceCaptured({ ...(parsed), routes, ...(states === undefined ? {} : { states }) });
  } catch { throw new Error(INVALID_UPLOAD); }
}

/** PCV: the header's state pairs with their bytes taken in order, or undefined when the header names none. Anything that is not a list of pairs is refused (the caller's fixed sentence). */
function statesOfHeader(states: unknown, take: (size: number) => Uint8Array): unknown[] | undefined {
  if (states === undefined) return undefined;
  if (!Array.isArray(states)) throw new Error(INVALID_UPLOAD);
  return states.map((pair: unknown) => {
    if (typeof pair !== "object" || pair === null) throw new Error(INVALID_UPLOAD);
    const entry = pair as { before?: unknown; after?: unknown };
    const before = entry.before === undefined ? undefined : HeaderShotSchema.parse(entry.before);
    const after = HeaderShotSchema.parse(entry.after);
    const rest: Record<string, unknown> = { ...pair };
    delete rest["before"];
    return { ...rest, ...(before === undefined ? {} : { before: { sha256: before.sha256, bytes: take(before.bytes) } }), after: { sha256: after.sha256, bytes: take(after.bytes) } };
  });
}

// ---- the download rule for a v2 pack's pairs

type PackLike = Pick<EvidencePackV2, "candidate" | "checks"> | Pick<EvidencePackV2Read, "candidate" | "checks">;
type PairCheck = { id: string; kind: string; pairs?: ReadonlyArray<{ id: string; before?: ArtifactRef | undefined; after?: ArtifactRef | undefined }> | undefined; traces?: ReadonlyArray<{ id: string; before?: unknown; after?: unknown }> | undefined; assertions?: ReadonlyArray<{ id?: unknown; before?: unknown; after?: unknown }> | undefined };

/** The browser-evidence check of a v2 pack: the one check of that id and the `visual` kind. Anything else is not a browser-evidence check, whatever it is called. */
function browserEvidenceCheckOf(pack: PackLike | undefined): PairCheck | undefined {
  if (pack === undefined || !Array.isArray(pack.checks)) return undefined;
  const found = (pack.checks as readonly PairCheck[]).find((entry) => entry.id === BROWSER_EVIDENCE_CHECK_ID && entry.kind === "visual");
  return found;
}

/**
 * The pictures the task's CURRENT v2 pack names as before and after pairs of its browser-evidence check, and nothing else (the download rule): only for exactly this candidate (a pack for other code names
 * nothing), only JPEG refs, only the check of that id and kind. A digest the store happens to hold, or one another check of the pack names, is never served by this answer.
 */
export function browserEvidenceServableImages(pack: PackLike | undefined, candidateDigest: string | undefined): ArtifactRef[] {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return [];
  const check = browserEvidenceCheckOf(pack);
  if (check?.pairs === undefined) return [];
  const out: ArtifactRef[] = [];
  for (const pair of check.pairs) {
    for (const ref of [pair.before, pair.after]) if (ref !== undefined && ref.kind === "jpeg" && SHA.test(ref.sha256) && !out.some((held) => held.sha256 === ref.sha256)) out.push(ref);
  }
  return out;
}

/**
 * PCV: the state pictures (taken after each measure visit's steps) the task's CURRENT v2 pack names, for exactly this candidate, read strictly (`statesOfCheck`). For the picture check's own read only: the task page's download rule
 * (`browserEvidenceServableImages`) does not serve them, and the page never shows them.
 */
export function browserEvidenceStatePairsOfPack(pack: PackLike | undefined, candidateDigest: string | undefined): NonNullable<BrowserEvidenceOutcome["states"]> {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return [];
  const check = browserEvidenceCheckOf(pack);
  if (check === undefined || (check as { runBy?: unknown }).runBy !== "rovara") return [];
  return statesOfCheck(check).states ?? [];
}

/** The ref a request for `sha256` may be served, or undefined (see `browserEvidenceServableImages`). */
export function servableBrowserEvidenceImage(pack: PackLike | undefined, candidateDigest: string | undefined, sha256: string): ArtifactRef | undefined {
  return browserEvidenceServableImages(pack, candidateDigest).find((ref) => ref.sha256 === sha256);
}

/**
 * Rung 2: the verdicts of the plan's page assertions a v2 pack holds for exactly this code, from the browser-evidence check Rovara ran (`runBy: "rovara"`), strictly: a row whose id is not an assertion id, or whose verdict is not one of the three, makes
 * the whole answer undefined (never a guess), as does a pack for other code or with no such check. A run that was sent no assertions has none: undefined.
 * The verdicts answer one set of page checks, named by the digest the pack stored with them (`assertionsFor`): they are read only when it equals `pageChecksDigest`, the digest of the CURRENT approved plan's checks. A plan
 * re-approved with other checks on the same code, or a pack that stored no digest, has no verdicts (they read as "not run", never as proof).
 */
export function pageAssertionOutcomesOfPack(pack: PackLike | undefined, candidateDigest: string | undefined, pageChecksDigest: string | undefined): Array<{ id: string; before: BrowserEvidenceAssertionResult; after: BrowserEvidenceAssertionResult }> | undefined {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return undefined;
  const check = browserEvidenceCheckOf(pack);
  if (check === undefined || (check as { runBy?: unknown }).runBy !== "rovara" || check.assertions === undefined) return undefined;
  if (pageChecksDigest === undefined || (check as { assertionsFor?: unknown }).assertionsFor !== pageChecksDigest) return undefined;
  const rows: Array<{ id: string; before: BrowserEvidenceAssertionResult; after: BrowserEvidenceAssertionResult }> = [];
  for (const row of check.assertions) {
    const { id, before, after } = row;
    if (typeof id !== "string" || !PAGE_ASSERTION_ID.test(id) || rows.some((held) => held.id === id)) return undefined;
    if (!(BROWSER_EVIDENCE_ASSERTION_RESULTS as readonly unknown[]).includes(before) || !(BROWSER_EVIDENCE_ASSERTION_RESULTS as readonly unknown[]).includes(after)) return undefined;
    rows.push({ id, before: before as BrowserEvidenceAssertionResult, after: after as BrowserEvidenceAssertionResult });
  }
  return rows;
}

/**
 * Rung 3: the signed-in units' rows a v2 pack holds for exactly this code, from the browser-evidence check Rovara ran, and only for the signed-in checks with this digest (`signedInFor`). Every row is read through `SignedInUnitRowSchema`
 * (verdicts and fixed reasons, nothing else): a row that does not read, or a claim twice, makes the whole answer undefined (never a guess).
 */
export function signedInRowsOfPack(pack: PackLike | undefined, candidateDigest: string | undefined, signedInChecksDigest: string | undefined): SignedInUnitRow[] | undefined {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return undefined;
  const check = browserEvidenceCheckOf(pack);
  const held = (check as { signedIn?: unknown; signedInFor?: unknown; runBy?: unknown } | undefined);
  if (check === undefined || held?.runBy !== "rovara" || !Array.isArray(held.signedIn)) return undefined;
  if (signedInChecksDigest === undefined || held.signedInFor !== signedInChecksDigest) return undefined;
  const rows: SignedInUnitRow[] = [];
  for (const raw of held.signedIn) {
    const parsed = SignedInUnitRowSchema.safeParse(raw);
    if (!parsed.success || rows.some((row) => row.claimId === parsed.data.claimId)) return undefined;
    rows.push(parsed.data);
  }
  return rows;
}

/**
 * BVW2: the signed-in MEASURE units' rows a v2 pack holds for exactly this code, from the browser-evidence check Rovara ran, and only for the signed-in measure checks with this digest (`signedInMeasuresFor`). Every row is read
 * through `SignedInMeasureUnitRowSchema` (typed sides and fixed reasons, nothing else): a row that does not read, or a claim twice, makes the whole answer undefined (never a guess).
 */
export function signedInMeasureRowsOfPack(pack: PackLike | undefined, candidateDigest: string | undefined, measuresDigest: string | undefined): SignedInMeasureUnitRow[] | undefined {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return undefined;
  const check = browserEvidenceCheckOf(pack);
  const held = (check as { signedInMeasures?: unknown; signedInMeasuresFor?: unknown; runBy?: unknown } | undefined);
  if (check === undefined || held?.runBy !== "rovara" || !Array.isArray(held.signedInMeasures)) return undefined;
  if (measuresDigest === undefined || held.signedInMeasuresFor !== measuresDigest) return undefined;
  const rows: SignedInMeasureUnitRow[] = [];
  for (const raw of held.signedInMeasures) {
    const parsed = SignedInMeasureUnitRowSchema.safeParse(raw);
    if (!parsed.success || rows.some((row) => row.claimId === parsed.data.claimId)) return undefined;
    rows.push(parsed.data);
  }
  return rows;
}

/** The video check of a v2 pack: the one check of that id and the `visual` kind (slice 4). Anything else is not one, whatever it is called. */
function browserEvidenceVideoCheckOf(pack: PackLike | undefined): PairCheck | undefined {
  if (pack === undefined || !Array.isArray(pack.checks)) return undefined;
  return (pack.checks as readonly PairCheck[]).find((entry) => entry.id === BROWSER_EVIDENCE_VIDEO_CHECK_ID && entry.kind === "visual");
}

/**
 * The videos the task's CURRENT v2 pack names as the `after` of its browser-evidence video check, and nothing else (the download rule, as for pictures): only for exactly this candidate, only WebM refs within the video cap,
 * only the check of that id and kind. A video the store happens to hold, or one another check names, is never served by this answer.
 */
export function browserEvidenceServableVideos(pack: PackLike | undefined, candidateDigest: string | undefined): ArtifactRef[] {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return [];
  const check = browserEvidenceVideoCheckOf(pack);
  if (check?.pairs === undefined) return [];
  const out: ArtifactRef[] = [];
  for (const pair of check.pairs) {
    const ref = pair.after;
    if (ref !== undefined && ref.kind === "webm" && ref.bytes > 0 && ref.bytes <= BROWSER_EVIDENCE_VIDEO_MAX_BYTES && SHA.test(ref.sha256) && !out.some((held) => held.sha256 === ref.sha256)) out.push(ref);
  }
  return out;
}

/** The video a request for `sha256` may be served, or undefined (see `browserEvidenceServableVideos`). */
export function servableBrowserEvidenceVideo(pack: PackLike | undefined, candidateDigest: string | undefined, sha256: string): ArtifactRef | undefined {
  return browserEvidenceServableVideos(pack, candidateDigest).find((ref) => ref.sha256 === sha256);
}

// ---- the task page's panel and the pack read back as an outcome

export type BrowserEvidencePanel = {
  runBy: string;
  notProof: string;
  pairs: Array<{ route: string; before: string; after: string }>;
  /** Slice 4: the videos of failed pages (the route and the digest the download route takes). Present only when the run kept one. */
  videos?: Array<{ route: string; sha256: string }>;
  /** M10: what each page printed and what its requests answered, before and after, with the new findings in words ("1 new console error"). Present only for pages that have a trace. */
  traces?: BrowserTracePanelRow[];
  /** Rows of "not shown" and "not run", each one fixed line. */
  notes: string[];
};

const notShownReasonOf = (words: string): BrowserEvidenceNotShownReason | undefined => BROWSER_EVIDENCE_NOT_SHOWN_REASONS.find((reason) => BROWSER_EVIDENCE_NOT_SHOWN_WORDS[reason] === words);
const isolationOf = (value: unknown): BrowserEvidenceIsolation | undefined => (value === "sandbox" || value === "developer_machine" ? value : undefined);
const CHECK_LABEL = "Browser evidence";
const VIDEO_CHECK_LABEL = "Browser evidence video";
const MORE_ROW = new RegExp(`^${CHECK_LABEL}: (\\d{1,7}) more changed pages$`, "u");

/**
 * A v2 pack's browser evidence read back as the outcome its pull request lines are written from (`browserEvidenceLines`): the pairs, and the not-run and not-shown rows by their fixed words. Strict: a row
 * whose words are none of the fixed words, a route that is not a route, or a producer that is not Rovara's sandbox or a developer machine reads as NO outcome (the page and the pull request then say nothing),
 * never as a guess. Undefined too for a pack for other code or with no such check. Console error counts are not kept in a pack, so they read as none.
 */
/** BV5: the check's measure run and the digest it answers, read strictly (BV1's schema), or nothing: a run that does not read, or has no digest, is left out (never a reason to drop the pictures). */
function measureRunOfCheck(check: unknown): Pick<BrowserEvidenceOutcome, "measureRun" | "measureRunFor"> {
  const { measureRun, measureRunFor } = (typeof check === "object" && check !== null ? check : {}) as { measureRun?: unknown; measureRunFor?: unknown };
  const run = readPageMeasureRun(measureRun);
  return run === undefined || typeof measureRunFor !== "string" || !/^[a-f0-9]{64}$/u.test(measureRunFor) ? {} : { measureRun: run, measureRunFor };
}

/** PCV: one state pair of a pack's check as an outcome's, or undefined when it does not read exactly (a page, measure check ids, a screen size, two JPEG refs). */
const StateRefPairSchema = z.object({
  id: z.string().refine(isBrowserEvidenceRoute), checks: z.array(z.string().regex(/^pm[1-9][0-9]?$/u)).min(1).max(10), viewport: PageViewportSizeSchema,
  before: z.custom<ArtifactRef>((ref) => isJpegRef(ref)).optional(), after: z.custom<ArtifactRef>((ref) => isJpegRef(ref)),
}).strict();
const isJpegRef = (ref: unknown): boolean => typeof ref === "object" && ref !== null && (ref as { kind?: unknown }).kind === "jpeg" && typeof (ref as { sha256?: unknown }).sha256 === "string" && SHA.test((ref as { sha256: string }).sha256);
/** PCV: the check's state pairs, read strictly, or nothing: a member that does not read whole (a pair that is not one, a visit twice, too many) is left out, never a reason to drop the pictures or the outcome. */
function statesOfCheck(check: unknown): Pick<BrowserEvidenceOutcome, "states"> {
  const raw = (typeof check === "object" && check !== null ? check : {}) as { states?: unknown };
  if (!Array.isArray(raw.states) || raw.states.length === 0 || raw.states.length > BROWSER_EVIDENCE_STATE_PICTURES_MAX) return {};
  const states: NonNullable<BrowserEvidenceOutcome["states"]> = [];
  for (const entry of raw.states as unknown[]) {
    const parsed = StateRefPairSchema.safeParse(entry);
    if (!parsed.success) return {};
    states.push({ route: parsed.data.id, checks: parsed.data.checks, viewport: parsed.data.viewport, ...(parsed.data.before === undefined ? {} : { before: parsed.data.before }), after: parsed.data.after });
  }
  return new Set(states.map(browserEvidenceStateKeyOf)).size === states.length ? { states } : {};
}

export function browserEvidenceOutcomeOfPack(pack: PackLike | undefined, candidateDigest: string | undefined): BrowserEvidenceOutcome | undefined {
  if (pack === undefined || candidateDigest === undefined || pack.candidate?.digest !== candidateDigest) return undefined;
  const check = browserEvidenceCheckOf(pack);
  const producer = (pack as { producer?: { isolation?: unknown } }).producer;
  const isolation = isolationOf(producer?.isolation);
  if (check === undefined || isolation === undefined || (check as { runBy?: unknown }).runBy !== "rovara") return undefined;
  const durationMs = (check as { durationMs?: unknown }).durationMs;
  if (typeof durationMs !== "number" || !Number.isInteger(durationMs) || durationMs < 0) return undefined;
  const routes: BrowserEvidenceOutcome["routes"] = [];
  const notShown: BrowserEvidenceOutcome["notShown"] = [];
  let moreNotShown = 0;
  let notRun: BrowserEvidenceNotRunReason | undefined;
  for (const pair of check.pairs ?? []) {
    if (!isBrowserEvidenceRoute(pair.id) || pair.before?.kind !== "jpeg" || pair.after?.kind !== "jpeg") return undefined;
    // M10: the page's trace, read back when the pack has a valid one for it (a trace that does not read is left out, never a reason to drop the page); its totals are the console error counts.
    const trace = readHeldTrace(check.traces, pair.id);
    routes.push({ route: pair.id, status: "shown", before: pair.before, after: pair.after, consoleErrors: traceErrorCounts(trace), ...traceField(trace) });
  }
  const rows = (pack as { notTested?: ReadonlyArray<{ what?: unknown; reason?: unknown }> }).notTested ?? [];
  const videoNotKept = new Map<string, BrowserEvidenceVideoNotKeptReason>();
  const VIDEO_ROW = `${VIDEO_CHECK_LABEL}: `;
  for (const row of rows) {
    if (typeof row.what !== "string") continue;
    // A video's "not kept" row: its words are the fixed ones or the pack reads as NO outcome.
    if (row.what.startsWith(VIDEO_ROW)) {
      const route = row.what.slice(VIDEO_ROW.length);
      const reason = typeof row.reason === "string" && row.reason.startsWith("Not kept: ") ? BROWSER_EVIDENCE_VIDEO_NOT_KEPT_REASONS.find((code) => BROWSER_EVIDENCE_VIDEO_NOT_KEPT_WORDS[code] === (row.reason as string).slice("Not kept: ".length)) : undefined;
      if (!isBrowserEvidenceRoute(route) || reason === undefined || videoNotKept.has(route)) return undefined;
      videoNotKept.set(route, reason);
      continue;
    }
    if (row.what !== CHECK_LABEL && !row.what.startsWith(`${CHECK_LABEL}: `)) continue;
    const reason = typeof row.reason === "string" ? row.reason : "";
    const more = MORE_ROW.exec(row.what);
    if (more !== null) {
      if (reason !== `Not shown: ${BROWSER_EVIDENCE_NOT_SHOWN_WORDS.over_route_cap}`) return undefined;
      moreNotShown = Number(more[1]);
      continue;
    }
    const route = row.what === CHECK_LABEL ? undefined : row.what.slice(CHECK_LABEL.length + 2);
    if (isBrowserEvidenceNotRunLine(reason)) {
      const code = browserEvidenceNotRunReasonOfLine(reason);
      if (code === undefined) return undefined;
      if (route === undefined) { notRun = code; continue; }
      if (!isBrowserEvidenceRoute(route)) return undefined;
      routes.push({ route, status: "not_run", reason: code });
    } else if (reason.startsWith("Not shown: ")) {
      const code = notShownReasonOf(reason.slice("Not shown: ".length));
      if (code === undefined || route === undefined || !isBrowserEvidenceRoute(route)) return undefined;
      notShown.push({ route, reason: code });
    } else return undefined;
  }
  // Slice 4: the videos, each onto the page it is of. A video of a page the outcome does not have, one that is not a WebM, or a page with both a video and a reason there is none is no outcome at all.
  const videoCheck = browserEvidenceVideoCheckOf(pack);
  const videos = new Map<string, ArtifactRef>();
  for (const pair of videoCheck?.pairs ?? []) {
    if (!isBrowserEvidenceRoute(pair.id) || pair.after?.kind !== "webm" || pair.before !== undefined || videos.has(pair.id)) return undefined;
    videos.set(pair.id, pair.after);
  }
  for (const [route, video] of videos) {
    const at = routes.findIndex((row) => row.route === route);
    if (at < 0 || videoNotKept.has(route)) return undefined;
    routes[at] = { ...routes[at]!, video };
  }
  for (const [route, reason] of videoNotKept) {
    const at = routes.findIndex((row) => row.route === route);
    if (at < 0) return undefined;
    routes[at] = { ...routes[at]!, videoNotKept: reason };
  }
  if (routes.length === 0 && notRun === undefined && notShown.length === 0 && moreNotShown === 0) return undefined;
  return { isolation, durationMs, routes, notShown, moreNotShown, ...(notRun === undefined ? {} : { notRun }), ...measureRunOfCheck(check), ...statesOfCheck(check) };
}

/** The task page's panel from the outcome: who ran it, that it is not proof, each shown pair by the digests of its pictures, and one fixed line for everything not shown. */
export function browserEvidencePanelOf(outcome: BrowserEvidenceOutcome | undefined): BrowserEvidencePanel | undefined {
  if (outcome === undefined) return undefined;
  const videos = outcome.routes.flatMap((row) => (row.video === undefined ? [] : [{ route: row.route, sha256: row.video.sha256 }]));
  const traces = tracePanelRows(outcome.routes.flatMap((row) => (row.status === "shown" ? [row] : [])));
  const notes: string[] = [
    ...(outcome.notRun === undefined ? [] : [browserEvidenceNotRunLine(outcome.notRun)]),
    ...outcome.routes.flatMap((row) => (row.status === "not_run" ? [`${row.route}: ${browserEvidenceNotRunLine(row.reason)}`] : [])),
    ...outcome.notShown.map((row) => `${row.route}: Not shown: ${BROWSER_EVIDENCE_NOT_SHOWN_WORDS[row.reason]}`),
    ...(outcome.moreNotShown > 0 ? [`${String(outcome.moreNotShown)} more changed pages not shown: ${BROWSER_EVIDENCE_NOT_SHOWN_WORDS.over_route_cap}`] : []),
    ...outcome.routes.flatMap((row) => (row.videoNotKept === undefined ? [] : [`${row.route}: Video not kept: ${BROWSER_EVIDENCE_VIDEO_NOT_KEPT_WORDS[row.videoNotKept]}`])),
  ];
  return {
    runBy: BROWSER_EVIDENCE_RUN_BY_WORDS[outcome.isolation],
    notProof: BROWSER_EVIDENCE_NOT_PROOF_WORDS,
    pairs: outcome.routes.flatMap((row) => (row.status === "shown" ? [{ route: row.route, before: row.before.sha256, after: row.after.sha256 }] : [])),
    ...(videos.length === 0 ? {} : { videos }),
    ...tracesField(traces),
    notes,
  };
}

// ---- the executor container's plan and answer (worker <-> the capture program in the executor image)

/** The capture program in the executor image (`packages/verifier/src/executor/browser-evidence-entry.ts`, built into the image the way `entry.js` is). */
export const BROWSER_EVIDENCE_EXECUTOR_ENTRY = "/opt/agentx/packages/verifier/dist/executor/browser-evidence-entry.js";
/** The most the capture program prints for one side: five pictures at the screenshot cap, in base64, and their small rows. A run that prints more is cut and read as not run. */
export const BROWSER_EVIDENCE_EXECUTOR_OUTPUT_MAX_BYTES = 4 * 1_048_576;
/** The same for the candidate's side of a recipe with `video` (slice 4): the pictures' bound and the run's video budget in base64. Only that side's plan asks for video, and only that side gets this bound. */
export const BROWSER_EVIDENCE_EXECUTOR_VIDEO_OUTPUT_MAX_BYTES = BROWSER_EVIDENCE_EXECUTOR_OUTPUT_MAX_BYTES + Math.ceil(BROWSER_EVIDENCE_VIDEO_TOTAL_MAX_BYTES / 3) * 4 + 4_096;
const VIDEO_BASE64_MAX = Math.ceil(BROWSER_EVIDENCE_VIDEO_MAX_BYTES / 3) * 4 + 8;
/** PCV: what one side's state pictures may add to the program's output (the state budget in base64, and their small rows). Only a plan that asks for them (`statePictures`) gets it. */
export const BROWSER_EVIDENCE_EXECUTOR_STATE_OUTPUT_MAX_BYTES = Math.ceil(BROWSER_EVIDENCE_STATE_TOTAL_MAX_BYTES / 3) * 4 + 4_096;
/** The most the capture program may print for one side, for what its plan asks. */
export const browserEvidenceExecutorOutputMax = (asked: { video?: boolean | undefined; statePictures?: boolean | undefined }): number =>
  (asked.video === true ? BROWSER_EVIDENCE_EXECUTOR_VIDEO_OUTPUT_MAX_BYTES : BROWSER_EVIDENCE_EXECUTOR_OUTPUT_MAX_BYTES) + (asked.statePictures === true ? BROWSER_EVIDENCE_EXECUTOR_STATE_OUTPUT_MAX_BYTES : 0);
const PLAIN_LINE = /^[^\p{Cc}\p{Cf}]*$/u;
const RouteField = z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin");

/** What the worker tells the capture program (one command-line argument): the app's port, the pages, the elements to paint over, and the time. Everything is bounded; nothing else crosses. */
const SelectorField = z.string().min(1).max(200).regex(PLAIN_LINE);
/** How the capture program signs in (never the values: those come in its environment, `BROWSER_EVIDENCE_SIGN_IN_ENV`). */
export const BrowserEvidenceExecutorSignInSchema = z.object({
  path: RouteField, usernameSelector: SelectorField, passwordSelector: SelectorField, submitSelector: SelectorField,
  successPath: RouteField.optional(), successSelector: SelectorField.optional(),
}).strict().refine((signIn) => signIn.successPath !== undefined || signIn.successSelector !== undefined, "a signed-in page is told by a page or an element");
export type BrowserEvidenceExecutorSignIn = z.infer<typeof BrowserEvidenceExecutorSignInSchema>;
/** The one environment variable the capture container may have: base64url of the sign-in's JSON (`{ username, password }`). The program reads it once and removes it. */
export const BROWSER_EVIDENCE_SIGN_IN_ENV = "ROVARA_BE_SIGNIN" as const;
export const BROWSER_EVIDENCE_SIGN_IN_ENV_MAX = 1_536;
/** The sign-in's values as the environment variable carries them. Throws on values that are not a valid sign-in. */
export function encodeBrowserEvidenceSignInEnv(values: unknown): string {
  const checked = BrowserEvidenceSignInValuesSchema.parse(values);
  const bytes = new TextEncoder().encode(JSON.stringify({ username: checked.username, password: checked.password }));
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  const text = btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
  if (text.length > BROWSER_EVIDENCE_SIGN_IN_ENV_MAX) throw new Error("browser evidence sign-in is too long");
  return text;
}
/** The values an environment variable holds, or undefined when it is not exactly a valid sign-in. */
export function decodeBrowserEvidenceSignInEnv(text: unknown): z.infer<typeof BrowserEvidenceSignInValuesSchema> | undefined {
  if (typeof text !== "string" || text.length === 0 || text.length > BROWSER_EVIDENCE_SIGN_IN_ENV_MAX || !/^[A-Za-z0-9_-]+$/u.test(text)) return undefined;
  try {
    const padded = text.replace(/-/gu, "+").replace(/_/gu, "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const parsed = BrowserEvidenceSignInValuesSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)))));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

/**
 * BV5: one measure assertion as the capture program takes it (BV1's `PageMeasureAssertion`: a check's expectation with its own id, its page, its screen size and its check's steps). DATA only: a role and a name or a text, a
 * property of the allow-list, a key of the fixed list; never a selector or a script.
 */
export const BrowserEvidenceMeasureAssertionSchema = z.object({
  id: z.string().regex(PAGE_MEASURE_ASSERTION_ID),
  route: RouteField,
  viewport: PageViewportRefSchema.optional(),
  steps: z.array(PageMeasureStepSchema).max(PAGE_MEASURE_STEPS_MAX),
  expectation: PageMeasureExpectationSchema,
}).strict();

export const BrowserEvidenceExecutorPlanSchema = z.object({
  port: z.number().int().min(1_024).max(65_535),
  readyPath: RouteField.optional(),
  signIn: BrowserEvidenceExecutorSignInSchema.optional(),
  routes: z.array(RouteField).min(1).max(5),
  maskSelectors: z.array(z.string().min(1).max(200).regex(PLAIN_LINE)).max(20),
  /** Rung 2: page assertions, DATA only (a role and a name, or a text; never a selector or a script). Each is evaluated on its page after the page loads and before the masks, and only its verdict leaves the container. Never with a sign-in: signed-out pages only. */
  assertions: z.array(PageAssertionSchema).min(1).max(PAGE_ASSERTIONS_MAX).optional(),
  runMs: z.number().int().min(1_000).max(120_000),
  pageMs: z.number().int().min(1_000).max(15_000),
  /** Slice 4: record each page's load and send back the video of a page that failed. Only for the candidate's side of a recipe that asks for it; absent: nothing is recorded. */
  video: z.literal(true).optional(),
  /** BV5: the plan's measure assertions (BV1, read by BV2's evaluators in visits of their own, never photographed). Only their typed sides leave the container. An executor built before BV5 refuses the field (strict). */
  measures: z.array(BrowserEvidenceMeasureAssertionSchema).min(1).max(PAGE_MEASURE_ASSERTIONS_MAX).optional(),
  /** BV5, the change's side only: the base side's first read of each measure assertion (numbers and enums), so the live canary plants the old value first. */
  measureBase: z.array(z.object({ id: z.string().regex(PAGE_MEASURE_ASSERTION_ID), read: PageMeasuredValueSchema }).strict()).max(PAGE_MEASURE_ASSERTIONS_MAX).optional(),
  /** BV5: which side of the run this program reads the measure checks for (the capture program runs once per side): only the change's side runs the canary. Present exactly when `measures` is. */
  measureSide: z.enum(["before", "after"]).optional(),
  /** PCV: take one picture per measure visit after its steps, at its screen size (`t: "state"` lines). Only with `measures`. An executor built before PCV refuses the field (strict). */
  statePictures: z.literal(true).optional(),
}).strict().superRefine((plan, context) => {
  if (plan.statePictures !== undefined && plan.measures === undefined) context.addIssue({ code: "custom", path: ["statePictures"], message: "state pictures go only with measure checks" });
  if ((plan.measures === undefined) !== (plan.measureSide === undefined)) context.addIssue({ code: "custom", path: ["measureSide"], message: "a run with measure checks says which side it reads them for, and only such a run" });
  if (plan.measureBase !== undefined && plan.measureSide !== "after") context.addIssue({ code: "custom", path: ["measureBase"], message: "only the change's side plants the base's reads" });
  const measureIds = (plan.measures ?? []).map((measure) => measure.id);
  if (new Set(measureIds).size !== measureIds.length) context.addIssue({ code: "custom", path: ["measures"], message: "measure assertion ids are unique" });
  if ((plan.measures ?? []).some((measure) => !plan.routes.includes(measure.route))) context.addIssue({ code: "custom", path: ["measures"], message: "a measure assertion is on a page of the run" });
  if ((plan.measureBase ?? []).some((entry) => !measureIds.includes(entry.id))) context.addIssue({ code: "custom", path: ["measureBase"], message: "a base read of a measure assertion of the run" });
  if (plan.assertions === undefined) return;
  if (plan.signIn !== undefined) context.addIssue({ code: "custom", path: ["assertions"], message: "page assertions are for signed-out pages only" });
  if (new Set(plan.assertions.map((assertion) => assertion.id)).size !== plan.assertions.length) context.addIssue({ code: "custom", path: ["assertions"], message: "assertion ids are unique" });
  if (plan.assertions.some((assertion) => !plan.routes.includes(assertion.route))) context.addIssue({ code: "custom", path: ["assertions"], message: "an assertion is on a page of the run" });
});
export type BrowserEvidenceExecutorPlan = z.infer<typeof BrowserEvidenceExecutorPlanSchema>;

/** One line the capture program prints (JSON, one object per line): first the app's state, then one row per page. A picture is base64 of a JPEG within the cap; the worker checks its bytes again. */
const VideoFields = { videoBase64: z.string().min(4).max(VIDEO_BASE64_MAX).optional(), videoNotKept: z.enum(BROWSER_EVIDENCE_VIDEO_NOT_KEPT_REASONS).optional() };
export const BrowserEvidenceExecutorLineSchema = z.union([
  z.object({ t: z.literal("app"), status: z.enum(["ready", "app_did_not_start", "time_limit", "sign_in_failed"]) }).strict(),
  /** Rung 2: one verdict per assertion of the plan, after the pages. Only the id and the verdict: no page text, no locator echoed back. */
  z.object({ t: z.literal("assertion"), id: z.string().regex(PAGE_ASSERTION_ID), result: z.enum(BROWSER_EVIDENCE_ASSERTION_RESULTS) }).strict(),
  /** BV5: one measure assertion's side (numbers, booleans and enums only), the screen size it was read at, the change's canary and the policy it was measured under. After the pages. */
  z.object({ t: z.literal("measure"), id: z.string().regex(PAGE_MEASURE_ASSERTION_ID), policyId: z.string().min(1).max(64), viewport: PageViewportSizeSchema, side: PageMeasureSideSchema, canary: z.enum(PAGE_MEASURE_CANARY_RESULTS).optional() }).strict(),
  /** PCV: one measure visit's picture after its steps (the page, the measure check ids it read, its screen size): base64 of a JPEG within the screenshot cap. After the pages. */
  z.object({ t: z.literal("state"), route: RouteField, checks: z.array(z.string().regex(/^pm[1-9][0-9]?$/u)).min(1).max(10), viewport: PageViewportSizeSchema, jpegBase64: z.string().min(4).max(Math.ceil(BROWSER_EVIDENCE_SCREENSHOT_MAX_BYTES / 3) * 4 + 8) }).strict(),
  z.object({ t: z.literal("shot"), route: RouteField, ok: z.literal(true), consoleErrors: z.number().int().min(0).max(1_000_000), trace: BrowserTraceSchema.optional(), jpegBase64: z.string().min(4).max(Math.ceil(BROWSER_EVIDENCE_TOTAL_MAX_BYTES / 8 * 4 / 3) + 8), ...VideoFields }).strict(),
  z.object({ t: z.literal("shot"), route: RouteField, ok: z.literal(false), reason: z.enum(["page_did_not_load", "time_limit", "capture_failed", "masked_content"]), ...VideoFields }).strict(),
]);
export type BrowserEvidenceExecutorLine = z.infer<typeof BrowserEvidenceExecutorLineSchema>;

/** The plan as the one argument the capture program is started with (base64url of its JSON). */
export function encodeBrowserEvidenceExecutorPlan(plan: BrowserEvidenceExecutorPlan): string {
  const checked = BrowserEvidenceExecutorPlanSchema.parse(plan);
  const bytes = new TextEncoder().encode(JSON.stringify(checked));
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}
/** The plan an argument holds, or undefined when it is not exactly a plan (too long, not base64url, not JSON, any key or value outside the schema). */
export function decodeBrowserEvidenceExecutorPlan(argument: unknown): BrowserEvidenceExecutorPlan | undefined {
  if (typeof argument !== "string" || argument.length === 0 || argument.length > 32_768 || !/^[A-Za-z0-9_-]+$/u.test(argument)) return undefined;
  try {
    const padded = argument.replace(/-/gu, "+").replace(/_/gu, "/");
    const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const parsed = BrowserEvidenceExecutorPlanSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}
