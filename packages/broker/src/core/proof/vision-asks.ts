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
//   (c) FX3 item 4, FX4 item 1: A PAIR THAT CAN BE COMPARED IS COMPARED; ELSE THE NEW PICTURE IS READ ALONE. A requirement that CHANGES something whose old and new pictures of every state its checks measured are the same image (the same
//       bytes) has nothing to compare (BV-14's "the dialog's Delete button removes the habit" ends in the same page on the old code and the new), and so has one whose old code could not take the steps (an "add a new button" requirement:
//       the old page has no such button, so there is no old picture of the state). Such a row is asked with its NEW pictures alone (`VisionAsk.newOnly`, with the fixed reason): the read can still only LOWER a Proven row, and only when a
//       new picture CLEARLY reads `looks_wrong` (`visionSignalOf`: an unsure read, an error or a read that does not run never lowers; no read ever raises a row or makes one Proven). A requirement that KEEPS what is there is asked as a pair
//       even when the pictures are identical: that is its expected answer.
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
/** Why a requirement is asked with its new pictures alone (fixed words, for the log): every old and new picture of its states is the same image, or its old code took no picture of any state (its steps could not be taken). */
export type VisionNewOnlyReason = "pictures_identical" | "no_old_picture";
/**
 * OBS 12-23: why a requirement was NOT asked, as fixed words for the log (never free text). `never_asked`: a look row a person judges or an implementation detail (rule a). `no_browser_check`: no page check or measure check names it
 * (rule a). `browser_check_not_live`: a browser check names it, but it is not Proven and not waiting on its review, so no read could change its result (rule b). `not_visual`: a measure check of it is about focus, state or a role
 * (rule a). `no_picture`: a check of it has no picture of its state (or the row has no new picture to read). `no_plan`: the proof has no plan.
 */
export type VisionSkipReason = "never_asked" | "no_browser_check" | "browser_check_not_live" | "not_visual" | "no_picture" | "no_plan";
/** The count of requirements left out of the picture check, by reason (a reason with none is absent). */
export type VisionSkips = Partial<Record<VisionSkipReason, number>>;

/** One requirement the picture check asks: its words from the plan, its kind and its pictures (old and new of each state its checks measured). `newOnly`: asked with the new pictures alone, and why (never a pair). */
export interface VisionAsk { claimId: string; text: string; kind: VisionRowKind; pictures: VisionAskPicture[]; newOnly?: VisionNewOnlyReason }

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
function liveChecksOf(proof: ProofContext, plan: PlanDocument, claimId: string): { page: string[]; measure: string[]; named: boolean } {
  const page = pageCheckInputOf(plan, proof.pageAssertions, proof.browserNotRun).pageChecks?.find((verdict) => verdict.claimId === claimId);
  const measure = pageMeasureInputOf(plan, { run: proof.pageMeasureRun, reviews: proof.pageMeasureReviews, notReviewers: proof.pageMeasureNotReviewers ?? [], policy: DEFAULT_PAGE_MEASURE_POLICY, browserNotRun: proof.browserNotRun })
    .pageMeasures?.find((verdict) => verdict.claimId === claimId);
  return {
    named: page !== undefined || measure !== undefined,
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

/** Whether every state the checks measured has an old picture and a new picture that are the very same image (the same digest). A state with no old picture is not "identical": there is nothing to compare, and it is read as before. */
const allPairsIdentical = (found: readonly Picture[]): boolean => found.length > 0 && found.every((picture) => picture.before !== undefined && picture.before !== "" && picture.before === picture.ref);

/** Whether no state the checks measured has an old picture (the old code could not take the steps, or had no such page state): the new pictures are all there is to read. */
const noOldPicture = (found: readonly Picture[]): boolean => found.length > 0 && found.every((picture) => picture.before === undefined || picture.before === "");

/**
 * Every picture of the requirement's live checks (old, then new, per state; each picture once), or undefined when a check is not visual or has no picture of its state. FX4 item 1: with nothing to compare (a change row whose every
 * pair is the same image, or a row none of whose states has an old picture) the NEW pictures alone, and the fixed reason.
 */
function picturesOfChecks(proof: ProofContext, plan: PlanDocument, live: { page: string[]; measure: string[] }, digest: string | undefined, kind: VisionRowKind, skip?: (reason: VisionSkipReason) => void): { pictures: VisionAskPicture[]; newOnly?: VisionNewOnlyReason } | undefined {
  const pageChecks = (plan.pageChecks ?? []).filter((check) => live.page.includes(check.id));
  const measureChecks = planPageMeasuresOf(plan).filter((check) => live.measure.includes(check.id));
  if (pageChecks.length + measureChecks.length === 0 || measureChecks.some((check) => !check.expect.every(visualMeasureExpectation))) { skip?.("not_visual"); return undefined; }
  const found = [...pageChecks.map((check) => pageCheckPicture(proof, check, digest)), ...measureChecks.map((check) => measureCheckPicture(proof, check, digest))];
  if (found.some((picture) => picture === undefined)) { skip?.("no_picture"); return undefined; }
  const newOnly: VisionNewOnlyReason | undefined = noOldPicture(found as Picture[]) ? "no_old_picture" : kind === "change" && allPairsIdentical(found as Picture[]) ? "pictures_identical" : undefined;
  const out: VisionAskPicture[] = [];
  for (const picture of found as Picture[]) {
    if (out.some((held) => held.ref === picture.ref)) continue;
    if (newOnly === undefined && picture.before !== undefined && picture.before !== "") out.push({ side: "old", viewport: picture.viewport, ref: picture.before, state: picture.state });
    out.push({ side: "new", viewport: picture.viewport, ref: picture.ref, state: picture.state });
  }
  return { pictures: out.slice(0, VISION_PICTURES_PER_CALL_MAX), ...(newOnly === undefined ? {} : { newOnly }) };
}

/** Whether the plan leaves a requirement out of the picture check whatever its checks: a look row a person judges, or an implementation detail. */
const neverAsked = (plan: PlanDocument, claim: PlanClaim): boolean => plan.noCheck?.[claim.id]?.kind === "appearance" || isImplementationDetail(claim, false);

/** The ask of one requirement, or undefined with the reason it is left out (`left`). */
function askOf(proof: NonNullable<Parameters<typeof visionAsksOf>[0]>, plan: PlanDocument, claim: PlanClaim, digest: string | undefined, left: (reason: VisionSkipReason) => void): VisionAsk | undefined {
  if (neverAsked(plan, claim)) { left("never_asked"); return undefined; }
  const live = liveChecksOf(proof, plan, claim.id);
  if (live.page.length + live.measure.length === 0) { left(live.named ? "browser_check_not_live" : "no_browser_check"); return undefined; }
  const kind = visionRowKindOf(plan, claim.id);
  const found = picturesOfChecks(proof, plan, live, digest, kind, left);
  if (found === undefined) return undefined;
  if (!found.pictures.some((picture) => picture.side === "new")) { left("no_picture"); return undefined; }
  return { claimId: claim.id, text: claim.text, kind, pictures: found.pictures, ...(found.newOnly === undefined ? {} : { newOnly: found.newOnly }) };
}

function asksOf(proof: NonNullable<Parameters<typeof visionAsksOf>[0]>, digest: string | undefined, skips?: VisionSkips): VisionAsk[] {
  const left = (reason: VisionSkipReason): void => { if (skips !== undefined) skips[reason] = (skips[reason] ?? 0) + 1; };
  const plan = proof.plan;
  if (plan === undefined) { left("no_plan"); return []; }
  return flatClaims(plan.claims).flatMap((claim) => askOf(proof, plan, claim, digest, left) ?? []);
}

/** OBS 12-23: the requirements left out of the picture check for this code, counted by reason (the log line of a run with nothing to ask). Pure; asks nothing and changes nothing. */
export function visionSkipsOf(proof: Parameters<typeof visionAsksOf>[0], digest: string | undefined): VisionSkips {
  const skips: VisionSkips = {};
  if (proof !== undefined) asksOf(proof, digest, skips);
  return skips;
}

/** The requirements the picture check asks for this code (rules (a) to (c) above), each with its pictures, in the plan's order. Empty with no plan. */
export function visionAsksOf(proof: Pick<ProofContext, "plan" | "pictures" | "evidence" | "statePictures" | "pageAssertions" | "browserNotRun" | "pageMeasureRun" | "pageMeasureReviews" | "pageMeasureNotReviewers"> | undefined, digest: string | undefined): VisionAsk[] {
  return proof === undefined ? [] : asksOf(proof, digest);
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
