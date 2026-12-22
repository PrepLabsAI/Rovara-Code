// PCV (owner 12-20, DEEP-CHECK-FU-1220 issue 4): WHICH requirements the picture check asks, and WITH WHICH pictures. Pure: it reads only the proof context every surface reads, so the rows the reviews pass asks, the rows the
// table holds while a read is owed (`visionOwed`) and the rows that put a task on the pass's due list are always the same rows.
//
// A requirement is asked only when BOTH hold:
//   (a) A PICTURE CAN SHOW IT. It is proven (or still being proven) by the plan's own browser checks, a page check or a measure check that names it directly (never a sub-requirement taken along with its parent), and every
//       expectation of those checks is about what is on the screen (shown, hidden, text, a style, a layout, fitting the screen, contrast or target size). A requirement about a file, focus, a key handler, a role or name, an
//       address, a focus trap, a process or a test is never asked; nor is an implementation detail or a "for you to judge" look row (a person judges it, and no read can change its result).
//   (b) A READ COULD CHANGE ITS RESULT. The picture check can only hold or lower a `proven` row (`visionLoweredResult`), so a requirement is asked only while its browser check reads Proven, or is still waiting on the independent
//       review that could make it Proven (`review_not_asked`). A requirement whose browser check failed, could not check or ended is never asked, so once the card is final no read is made (BV-07 and BV-14 read for 2 minutes
//       after their card was final).
//   (c) FX3 item 4: IT HAS SOMETHING TO COMPARE. A requirement that CHANGES something is not asked when every old and new picture of the states its checks measured is the same image (the same bytes): no read of two equal pictures can say
//       anything about the change (BV-14's "the dialog's Delete button removes the habit" ends in the same page on the old code and the new). Such a row reads no read, is never lowered by one, and is not owed one. A requirement
//       that KEEPS what is there is still asked: identical pictures are its expected answer.
// Its pictures are the ones of the STATE each of its checks measured (cause 1): a measure check's own pictures, taken after its steps at its screen size (`ProofContext.statePictures`); a check with no steps at the desktop size
// may use the page's picture as loaded (that IS its state). A requirement any of whose checks has no such picture is not asked: a picture of another state is not evidence about it.
import {
  DEFAULT_PAGE_MEASURE_POLICY, VISION_PICTURES_PER_CALL_MAX,
  type PageCheck, type PageMeasureCheck, type PageMeasureExpectation, type PlanClaim, type PlanDocument, type VisionRowKind, type VisionSide, type VisionViewport,
} from "@agentx/contracts";
import { measureViewportOf, pictureViewportOf, proofPicturesOf } from "./proof-pictures.js";
import type { ProofContext } from "./proof-section.js";
import { isImplementationDetail, pageCheckInputOf, pageMeasureInputOf, planPageMeasuresOf } from "./proof-table.js";

/** The state a picture shows, in fixed words for the prompt: the page as it first loaded, or after the steps of the check that measured it. */
export type VisionPictureState = "loaded" | "after_steps";
/** One picture a row is asked with. `ref` is `evidence:<sha256>`. */
export interface VisionAskPicture { side: VisionSide; viewport: VisionViewport; ref: string; state: VisionPictureState }
/** One requirement the picture check asks: its words from the plan, its kind and its pictures (old and new of each state its checks measured). */
export interface VisionAsk { claimId: string; text: string; kind: VisionRowKind; pictures: VisionAskPicture[] }

const flatClaims = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flatClaims(claim.children ?? [])]);

/** What a requirement is to the picture check: a look row the plan leaves to a person, a requirement that keeps what is there, else a change. */
export function visionRowKindOf(plan: Pick<PlanDocument, "claims" | "noCheck"> | undefined, claimId: string): VisionRowKind {
  if (plan?.noCheck?.[claimId]?.kind === "appearance") return "judged";
  const claim = plan === undefined ? undefined : flatClaims(plan.claims).find((entry) => entry.id === claimId);
  return claim?.kind === "keep" ? "keep" : "change";
}

/** Whether a measure expectation is about what a screenshot shows. A focus, a role or a name, an axe rule, an address, an element state (checked, expanded, focused) or a focus trap is not. */
export function visualMeasureExpectation(expectation: PageMeasureExpectation): boolean {
  if (expectation.kind === "accessible") return expectation.test.op === "contrastAtLeast" || expectation.test.op === "targetAtLeast";
  return expectation.kind !== "state" && expectation.kind !== "focusTrap";
}

/** The browser checks that carry a requirement's verdict while a read could still change it: Proven (its witnesses) or still waiting on its review (every linked check). Empty: no read can change it. */
function liveChecksOf(proof: ProofContext, plan: PlanDocument, claimId: string): { page: string[]; measure: string[] } {
  const page = pageCheckInputOf(plan, proof.pageAssertions, proof.browserNotRun).pageChecks?.find((verdict) => verdict.claimId === claimId);
  const measure = pageMeasureInputOf(plan, { run: proof.pageMeasureRun, reviews: proof.pageMeasureReviews, notReviewers: proof.pageMeasureNotReviewers ?? [], policy: DEFAULT_PAGE_MEASURE_POLICY, browserNotRun: proof.browserNotRun })
    .pageMeasures?.find((verdict) => verdict.claimId === claimId);
  return {
    page: page?.result === "proven" ? page.checkIds : [],
    measure: measure !== undefined && (measure.result === "proven" || measure.reason === "review_not_asked") ? measure.checkIds : [],
  };
}

type Picture = Pick<VisionAskPicture, "viewport" | "ref" | "state"> & { before?: string | undefined };

/** A page check's state: its page as loaded, at the desktop size (rung 2 has no steps and no other size). */
function pageCheckPicture(proof: ProofContext, check: PageCheck, digest: string | undefined): Picture | undefined {
  const shown = proofPicturesOf(proof, digest).find((picture) => picture.page === check.route && pictureViewportOf(picture) === "desktop" && picture.after !== "");
  return shown === undefined ? undefined : { viewport: "desktop", ref: shown.after, before: shown.before, state: "loaded" };
}

/** A measure check's state: its own picture after its steps at its size; else, for a check with no steps, its page as loaded at exactly its size. */
function measureCheckPicture(proof: ProofContext, check: PageMeasureCheck, digest: string | undefined): Picture | undefined {
  const state = (proof.statePictures ?? []).find((picture) => picture.page === check.route && picture.checks.includes(check.id) && picture.after !== "");
  if (state !== undefined) return { viewport: state.viewport, ref: state.after, before: state.before, state: "after_steps" };
  const viewport = measureViewportOf(check);
  if ((check.steps ?? []).length > 0 || viewport === undefined) return undefined;
  const shown = proofPicturesOf(proof, digest).find((picture) => picture.page === check.route && pictureViewportOf(picture) === viewport && picture.after !== "");
  return shown === undefined ? undefined : { viewport, ref: shown.after, before: shown.before, state: "loaded" };
}

/** Why a requirement is not asked though a picture could show it (a fixed word, for the log): every old and new picture of its states is the same image. */
export type VisionSkipReason = "pictures_identical";

/** Whether every state the checks measured has an old picture and a new picture that are the very same image (the same digest). A state with no old picture is not "identical": there is nothing to compare, and it is read as before. */
const allPairsIdentical = (found: readonly Picture[]): boolean => found.length > 0 && found.every((picture) => picture.before !== undefined && picture.before !== "" && picture.before === picture.ref);

/** Every picture of the requirement's live checks (old, then new, per state; each picture once), or undefined when a check is not visual or has no picture of its state. */
function picturesOfChecks(proof: ProofContext, plan: PlanDocument, live: { page: string[]; measure: string[] }, digest: string | undefined, kind: VisionRowKind): VisionAskPicture[] | { skipped: VisionSkipReason } | undefined {
  const pageChecks = (plan.pageChecks ?? []).filter((check) => live.page.includes(check.id));
  const measureChecks = planPageMeasuresOf(plan).filter((check) => live.measure.includes(check.id));
  if (pageChecks.length + measureChecks.length === 0 || measureChecks.some((check) => !check.expect.every(visualMeasureExpectation))) return undefined;
  const found = [...pageChecks.map((check) => pageCheckPicture(proof, check, digest)), ...measureChecks.map((check) => measureCheckPicture(proof, check, digest))];
  if (found.some((picture) => picture === undefined)) return undefined;
  if (kind === "change" && allPairsIdentical(found as Picture[])) return { skipped: "pictures_identical" };
  const out: VisionAskPicture[] = [];
  for (const picture of found as Picture[]) {
    if (out.some((held) => held.ref === picture.ref)) continue;
    if (picture.before !== undefined && picture.before !== "") out.push({ side: "old", viewport: picture.viewport, ref: picture.before, state: picture.state });
    out.push({ side: "new", viewport: picture.viewport, ref: picture.ref, state: picture.state });
  }
  return out.slice(0, VISION_PICTURES_PER_CALL_MAX);
}

/** Whether the plan leaves a requirement out of the picture check whatever its checks: a look row a person judges, or an implementation detail. */
const neverAsked = (plan: PlanDocument, claim: PlanClaim): boolean => plan.noCheck?.[claim.id]?.kind === "appearance" || isImplementationDetail(claim, false);

const asksAndSkips = (proof: NonNullable<Parameters<typeof visionAsksOf>[0]>, digest: string | undefined): { asks: VisionAsk[]; skipped: Array<{ claimId: string; reason: VisionSkipReason }> } => {
  const asks: VisionAsk[] = [];
  const skipped: Array<{ claimId: string; reason: VisionSkipReason }> = [];
  const plan = proof.plan;
  if (plan === undefined) return { asks, skipped };
  for (const claim of flatClaims(plan.claims)) {
    if (neverAsked(plan, claim)) continue;
    const live = liveChecksOf(proof, plan, claim.id);
    if (live.page.length + live.measure.length === 0) continue;
    const kind = visionRowKindOf(plan, claim.id);
    const pictures = picturesOfChecks(proof, plan, live, digest, kind);
    if (pictures === undefined) continue;
    if (!Array.isArray(pictures)) { skipped.push({ claimId: claim.id, reason: pictures.skipped }); continue; }
    if (pictures.some((picture) => picture.side === "new")) asks.push({ claimId: claim.id, text: claim.text, kind, pictures });
  }
  return { asks, skipped };
};

/** The requirements the picture check asks for this code (rules (a) to (c) above), each with its pictures, in the plan's order. Empty with no plan. */
export function visionAsksOf(proof: Pick<ProofContext, "plan" | "pictures" | "evidence" | "statePictures" | "pageAssertions" | "browserNotRun" | "pageMeasureRun" | "pageMeasureReviews" | "pageMeasureNotReviewers"> | undefined, digest: string | undefined): VisionAsk[] {
  return proof === undefined ? [] : asksAndSkips(proof, digest).asks;
}

/** FX3 item 4: the requirements a picture could show that the picture check does not ask, each with the one fixed reason (for the log). Never a requirement that is asked. */
export function visionSkippedOf(proof: Parameters<typeof visionAsksOf>[0], digest: string | undefined): Array<{ claimId: string; reason: VisionSkipReason }> {
  return proof === undefined ? [] : asksAndSkips(proof, digest).skipped;
}

/**
 * For the estimate (before any run): how many requirements of a plan the picture check may ask, by rule (a) alone: named directly by a page check or a visual measure check at a screen size a picture is taken at, and neither a
 * look row nor an implementation detail.
 * Whether a read could change a result is not known before the run, so this is the most it asks.
 */
export function visionAskableCountOf(plan: Pick<PlanDocument, "claims" | "pageChecks" | "noCheck"> | undefined): number {
  if (plan === undefined) return 0;
  // A measure check at a screen size no picture can be taken at (a size the policy does not name) is never pictured.
  const pictured = planPageMeasuresOf(plan).filter((check) => check.expect.every(visualMeasureExpectation) && measureViewportOf(check) !== undefined);
  const named = new Set<string>([...(plan.pageChecks ?? []).flatMap((check) => check.proves), ...pictured.flatMap((check) => check.proves)]);
  return flatClaims(plan.claims).filter((claim) => named.has(claim.id) && !neverAsked(plan as PlanDocument, claim)).length;
}
