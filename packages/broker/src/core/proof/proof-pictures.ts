// ONE-PLAN 1210 (proof record): the pictures of a task's changed pages, as the proof record carries them, from the evidence pack the browser run wrote (TE-H1). Only Rovara's own browser evidence for exactly this code
// (`browserEvidenceOutcomeOfPack`); a page the run did not show has no picture. A picture is addressed `evidence:<sha256>`: the task page's evidence file route serves it, sign-in on every request, so no address
// of an image ever reaches a public description.
import { DEFAULT_PAGE_MEASURE_POLICY, VISION_VIEWPORTS, browserEvidenceOutcomeOfPack, pageViewportSizeOf, type EvidencePackRead, type PageMeasureCheck, type PlanClaim, type PlanDocument, type VisionViewport } from "@agentx/contracts";
import type { ProofPictureInput } from "./proof-summary.js";
import { planPageMeasuresOf } from "./proof-table.js";

/**
 * A page whose run kept no trace has no failed-request count to report: it reads 0 and 0 and carries NO `trace`, so the record never claims a page "made more failed requests" it did not measure. A page that has a trace carries the trace
 * (what the page printed and which requests failed, redacted by the run) and its own counts.
 */
const NOT_MEASURED = { before: 0, after: 0 } as const;

/**
 * PCV: one measure visit's pictures (a page, one screen size, one list of steps), taken after the steps on each side. `checks` are the plan's measure check ids the visit read (`pm1`, `pm3`), `before` and `after` the pictures
 * (`evidence:<sha256>`; FX4: `before` is absent when the old code could not take the visit's steps). Only the picture check reads these: they show the state a check measured, which the page's own pictures (as first loaded) may not.
 */
export interface ProofStatePicture { page: string; checks: readonly string[]; viewport: VisionViewport; before?: string | undefined; after: string }

export function browserPicturesOf(read: EvidencePackRead | undefined, candidateDigest: string | undefined): ProofPictureInput[] {
  if (read?.status !== "v2") return [];
  const outcome = browserEvidenceOutcomeOfPack(read.pack, candidateDigest);
  return (outcome?.routes ?? []).flatMap((route) => (route.status !== "shown" ? [] : [{
    page: route.route, before: `evidence:${route.before.sha256}`, after: `evidence:${route.after.sha256}`,
    consoleErrors: { before: route.consoleErrors.before, after: route.consoleErrors.after },
    failedRequests: route.trace === undefined ? { ...NOT_MEASURED } : { before: route.trace.before.failedRequests, after: route.trace.after.failedRequests },
    // What the run recorded of the two pictures: their size. The time they were taken and the role the page was seen as are not in the pack, so they are left out (never made up).
    bytes: { before: route.before.bytes, after: route.after.bytes },
    ...(route.trace === undefined ? {} : { trace: route.trace }),
  }]));
}

/**
 * The pictures the proof record carries for a task's current code: the ones the flow read for it (`ProofContext.pictures`, from `browserEvidence.picturesOf`: the task page, the pull request and the counts all use these), else the ones the
 * evidence pack the context itself holds names (`evidence.read`, as before). Never both.
 */
export function proofPicturesOf(proof: { pictures?: readonly ProofPictureInput[] | undefined; evidence?: { read?: EvidencePackRead | undefined } | undefined } | undefined, candidateDigest: string | undefined): readonly ProofPictureInput[] {
  return proof?.pictures ?? browserPicturesOf(proof?.evidence?.read, candidateDigest);
}

const claimIdsUnder = (claim: PlanClaim): string[] => [claim.id, ...(claim.children ?? []).flatMap(claimIdsUnder)];
const claimsById = (claims: readonly PlanClaim[]): Map<string, PlanClaim> => new Map(claims.flatMap((claim) => [[claim.id, claim] as const, ...claimsById(claim.children ?? [])]));

/** One cover: a requirement, a page whose pictures cover it, and the one screen size they must be at (none: any size the run took). */
interface PictureCover { claimId: string; page: string; viewport?: VisionViewport }
/** The plan and pictures `pictureCoversOf` reads: a picture names the screen size it was taken at when the record has one (`viewport`), else it is desktop (the run's one size today). */
type CoverPlan = Pick<PlanDocument, "claims" | "pageChecks" | "noCheck">;
type CoverPicture = Pick<ProofPictureInput, "page"> & { viewport?: unknown };

/** The screen size a picture was taken at: its own when the record names one, else desktop (the run's one size today). */
export const pictureViewportOf = (picture: object): VisionViewport => {
  const named = (picture as { viewport?: unknown }).viewport;
  return VISION_VIEWPORTS.includes(named as VisionViewport) ? named as VisionViewport : "desktop";
};

/** The requirement and its sub-requirements, or the id alone when the plan has no such requirement. */
const withParts = (byId: ReadonlyMap<string, PlanClaim>, claimId: string): string[] => (byId.has(claimId) ? claimIdsUnder(byId.get(claimId)!) : [claimId]);

/** The pages each requirement a page check proves is covered by: that check's page (when the run showed it), for the requirement and its sub-requirements. */
function pageCheckCovers(plan: Pick<PlanDocument, "claims" | "pageChecks">, shown: readonly string[]): PictureCover[] {
  const byId = claimsById(plan.claims);
  return (plan.pageChecks ?? []).filter((check) => shown.includes(check.route)).flatMap((check) => check.proves.flatMap((claimId) => withParts(byId, claimId).map((id) => ({ claimId: id, page: check.route }))));
}

/** Every page the run shows covers each requirement the plan says a person judges from pictures (`noCheck` kind `appearance`), with its sub-requirements. */
function appearanceCovers(plan: Pick<PlanDocument, "claims" | "noCheck">, shown: readonly string[]): PictureCover[] {
  return [...claimsById(plan.claims).values()].filter((claim) => plan.noCheck?.[claim.id]?.kind === "appearance")
    .flatMap((claim) => claimIdsUnder(claim).flatMap((id) => shown.map((page) => ({ claimId: id, page }))));
}

/**
 * The screen size of the run's pictures a measure check was measured at: the size its viewport means under the policy the table judges it by (`DEFAULT_PAGE_MEASURE_POLICY`, as `proof-section.ts`), when a picture size is exactly
 * that size; else none (a size no picture is taken at: its pictures would show another screen, so none covers it).
 */
export function measureViewportOf(check: Pick<PageMeasureCheck, "viewport">): VisionViewport | undefined {
  const size = pageViewportSizeOf(check.viewport, DEFAULT_PAGE_MEASURE_POLICY);
  if (size === undefined) return undefined;
  return VISION_VIEWPORTS.find((name) => { const picture = DEFAULT_PAGE_MEASURE_POLICY.viewports[name]; return picture?.width === size.width && picture.height === size.height; });
}

/**
 * The plan's measured checks a picture can cover: its SIGNED-OUT measure checks only, each only by pictures at exactly its screen size (`measureViewportOf`). Owner decision 2026-12-20 (REVIEW-BVW2-2306 BVW2-4): the signed-in
 * measure checks (`signedInMeasures`) are not covered, as rung 3's signed-in page checks are not. The run's pictures are taken signed out (a signed-in dispatch goes only with a recipe that has no sign-in), so a picture of a
 * signed-in route shows a page neither role sees: it is neither shown beside a signed-in row nor read by the picture check, until real signed-in pictures exist.
 */
const measureChecksOf = (plan: Pick<PlanDocument, "claims">): Array<Pick<PageMeasureCheck, "route" | "viewport" | "proves">> => planPageMeasuresOf(plan);

/**
 * Owner decision 2026-12-19 (the picture check fully on, REVIEW-BV9W-2303 F2): each requirement a measure check proves is covered by the pictures of that check's page at that check's screen size, when the run took one, for the
 * requirement and its sub-requirements, exactly as a page check's. The picture check then reads (and may hold or lower) a row proven only by measured browser checks; it can never raise one.
 */
function measureCovers(plan: Pick<PlanDocument, "claims">, pictures: readonly CoverPicture[]): PictureCover[] {
  const byId = claimsById(plan.claims);
  return measureChecksOf(plan).flatMap((check) => {
    const viewport = measureViewportOf(check);
    if (viewport === undefined || !pictures.some((picture) => picture.page === check.route && pictureViewportOf(picture) === viewport)) return [];
    return check.proves.flatMap((claimId) => withParts(byId, claimId).map((id) => ({ claimId: id, page: check.route, viewport })));
  });
}

/** For the estimate: the picture each measure check would be covered by when the run shows its page (its page at its screen size); none for a check at a size no picture is taken at. */
export function measurePicturesOf(plan: Pick<PlanDocument, "claims">): Array<{ page: string; viewport: VisionViewport }> {
  return measureChecksOf(plan).flatMap((check) => { const viewport = measureViewportOf(check); return viewport === undefined ? [] : [{ page: check.route, viewport }]; });
}

function coversOf(plan: CoverPlan, pictures: readonly CoverPicture[]): PictureCover[] {
  const shown = [...new Set(pictures.map((picture) => picture.page))];
  return [...pageCheckCovers(plan, shown), ...appearanceCovers(plan, shown), ...measureCovers(plan, pictures)];
}

/**
 * Which pages' pictures are shown beside which requirements, from the plan alone (`ProofSummaryInput.pictureCovers`). A requirement a page check proves is covered by that check's page; a requirement a measure check proves by that
 * check's page (when the run took a picture of it at the check's screen size); a requirement the plan says a person judges from pictures (a colour, a layout, how a page reads on a phone) is covered by every page the run shows,
 * because the plan names no page for it and the pictures are what it is judged from. A requirement under any of these is covered with its sub-requirements. A picture is evidence beside a requirement and never proves it.
 * Undefined when there is nothing to cover.
 */
export function pictureCoversOf(plan: CoverPlan | undefined, pictures: readonly CoverPicture[]): ReadonlyMap<string, readonly string[]> | undefined {
  if (plan === undefined || pictures.length === 0) return undefined;
  const covers = new Map<string, Set<string>>();
  for (const { claimId, page } of coversOf(plan, pictures)) covers.set(claimId, (covers.get(claimId) ?? new Set<string>()).add(page));
  return covers.size === 0 ? undefined : new Map([...covers].map(([claimId, pages]) => [claimId, [...pages]]));
}

/**
 * The pictures shown beside each requirement, per picture (PCV: the picture check no longer reads these: it reads only the pictures of the state each check measured, `vision-asks.ts`): every picture of a page that covers it (`pictureCoversOf`), and, for a page a measure check alone covers it by, only the pictures at the check's
 * screen size. In the order the pictures are given. Empty when there is nothing to cover.
 */
export function coveringPicturesOf<P extends CoverPicture>(plan: CoverPlan | undefined, pictures: readonly P[]): ReadonlyMap<string, readonly P[]> {
  if (plan === undefined || pictures.length === 0) return new Map();
  const byClaim = new Map<string, PictureCover[]>();
  for (const cover of coversOf(plan, pictures)) byClaim.set(cover.claimId, [...(byClaim.get(cover.claimId) ?? []), cover]);
  const covered = (covers: readonly PictureCover[], picture: P): boolean => covers.some((cover) => cover.page === picture.page && (cover.viewport === undefined || cover.viewport === pictureViewportOf(picture)));
  return new Map([...byClaim].map(([claimId, covers]) => [claimId, pictures.filter((picture) => covered(covers, picture))]));
}
