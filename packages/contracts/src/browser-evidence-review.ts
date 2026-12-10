// TE-H1 stage 3: what the REVIEW stage is told about the browser evidence Rovara took of the changed pages. The reviewers' text summary of the checks reads the pack in its version 1 form, which leaves the `visual`
// browser-evidence check out on purpose (a picture is never a passed check), so this is its own, deliberate read of the version 2 pack's check: per page, whether a before and an after picture were taken (or the fixed
// words of why not) and how many console errors the page printed before and after, and a few pictures, masked as stored. It is evidence of how a page looked, never proof: nothing here can establish PASS, and a reviewer is told so.
// Browser-safe and pure: nothing here imports a Node module.
import { z } from "zod";
import { BROWSER_EVIDENCE_CHECK_ID, BROWSER_EVIDENCE_CONSOLE_ERRORS_UNIT, BROWSER_EVIDENCE_NOT_RUN_WORDS, BROWSER_EVIDENCE_NOT_SHOWN_WORDS, isBrowserEvidenceRoute } from "./browser-evidence.js";
import { browserEvidenceOutcomeOfPack } from "./browser-evidence-wire.js";
import type { ArtifactRef } from "./evidence.js";

/** The worker feature that reads the `browserEvidence` part of a review's context. The broker sends the part only to a worker whose /ping lists it (an older worker's strict schema refuses the field): an older worker is sent the review without it. */
export const REVIEW_BROWSER_EVIDENCE_FEATURE = "task.reviewBrowserEvidence.v1" as const;

/** The most pages listed, the most pages with pictures, and the room the pictures may take together: raw bytes, and so base64 characters. The invocation is stored inline in one DynamoDB item (400 KB: the outbox row and the operation's dispatch
 * payload, see protocol.ts), so the room is small: 150 000 raw bytes are 200 000 base64 characters, and with the rest of a review's context (a few tens of KB at most) the part stays well under 350 000 bytes at accept time. */
export const REVIEW_BROWSER_PAGES_MAX = 8;
export const REVIEW_BROWSER_IMAGE_PAGES_MAX = 3;
export const REVIEW_BROWSER_IMAGES_MAX_BYTES = 150_000;
export const REVIEW_BROWSER_IMAGES_MAX_BASE64 = Math.ceil(REVIEW_BROWSER_IMAGES_MAX_BYTES / 3) * 4;

const Count = z.number().int().min(0).max(1_000_000);
const Route = z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin");

/** The browser-evidence part of a review's context. Strict, and every word in it is fixed wording from the pack (a not-run reason) or a number. */
export const ReviewBrowserEvidenceSchema = z.object({
  /** Why nothing ran at all (the pack's own fixed words), when that is so. */
  notRun: z.string().min(1).max(160).optional(),
  pages: z.array(z.object({
    route: Route,
    status: z.enum(["shown", "not_run"]),
    /** The fixed words of why a page has no pictures. */
    note: z.string().min(1).max(160).optional(),
    consoleErrors: z.object({ before: Count, after: Count }).strict().optional(),
  }).strict()).max(REVIEW_BROWSER_PAGES_MAX),
  /** Pictures (JPEG, masked as stored) of at most REVIEW_BROWSER_IMAGE_PAGES_MAX shown pages, the after picture first; only what fits the room. */
  images: z.array(z.object({ route: Route, side: z.enum(["before", "after"]), jpegBase64: z.string().min(4).max(REVIEW_BROWSER_IMAGES_MAX_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/u) }).strict()).max(REVIEW_BROWSER_IMAGE_PAGES_MAX * 2).optional(),
}).strict().refine((value) => value.pages.length > 0 || value.notRun !== undefined, "browser evidence names a page or says why there is none")
  .refine((value) => (value.images ?? []).reduce((sum, image) => sum + image.jpegBase64.length, 0) <= REVIEW_BROWSER_IMAGES_MAX_BASE64, "the pictures take more room than a review is given");
export type ReviewBrowserEvidence = z.infer<typeof ReviewBrowserEvidenceSchema>;

export type ReviewBrowserPage = NonNullable<ReviewBrowserEvidence["pages"]>[number] & { before?: ArtifactRef; after?: ArtifactRef };
type PackLike = Parameters<typeof browserEvidenceOutcomeOfPack>[0];
type MeasuredCheck = { id: string; kind: string; measures?: ReadonlyArray<{ name: string; unit: string; base: number; head: number }> };

const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000;

/**
 * The pages of the task's CURRENT v2 pack's browser-evidence check, for the review. It reads the pack with the same strict reader the pull request's lines use (`browserEvidenceOutcomeOfPack`: the check of that id and the
 * `visual` kind only, only for exactly this candidate, only Rovara's own producer, only the fixed words), so a pack that does not read gives nothing. A page with a pair is "shown" (its before and after refs, and the console
 * error counts the check's `measures` carry, when it has them: an older pack has none); a page that was not run or not shown has the fixed words of why. Undefined when no browser evidence was taken for this code, so a
 * review of a change with no pages is told nothing about them.
 */
export function browserEvidenceReviewPages(pack: PackLike, candidateDigest: string | undefined): { notRun?: string; pages: ReviewBrowserPage[] } | undefined {
  const outcome = browserEvidenceOutcomeOfPack(pack, candidateDigest);
  if (outcome === undefined) return undefined;
  const check = (Array.isArray(pack?.checks) ? (pack.checks as readonly MeasuredCheck[]) : []).find((entry) => entry.id === BROWSER_EVIDENCE_CHECK_ID && entry.kind === "visual");
  const pages: ReviewBrowserPage[] = [];
  for (const row of outcome.routes) {
    if (row.status === "not_run") { pages.push({ route: row.route, status: "not_run", note: `Not run: ${BROWSER_EVIDENCE_NOT_RUN_WORDS[row.reason]}` }); continue; }
    const measure = check?.measures?.find((entry) => entry.name === row.route && entry.unit === BROWSER_EVIDENCE_CONSOLE_ERRORS_UNIT);
    pages.push({ route: row.route, status: "shown", before: row.before, after: row.after, ...(measure !== undefined && count(measure.base) && count(measure.head) ? { consoleErrors: { before: measure.base, after: measure.head } } : {}) });
  }
  for (const row of outcome.notShown) pages.push({ route: row.route, status: "not_run", note: `Not shown: ${BROWSER_EVIDENCE_NOT_SHOWN_WORDS[row.reason]}` });
  const notRun = outcome.notRun === undefined ? undefined : `Not run: ${BROWSER_EVIDENCE_NOT_RUN_WORDS[outcome.notRun]}`;
  if (pages.length === 0 && notRun === undefined) return undefined;
  return { ...(notRun === undefined ? {} : { notRun }), pages: pages.slice(0, REVIEW_BROWSER_PAGES_MAX) };
}
