import { SCENARIO_PROOF_WORDS, scenarioProofOf, type ScenarioProofInput, type ScenarioProofReason, type ScenarioProofResult } from "./scenario-proof.js";
import { RUN_RECORD_WORDS, runRecordProofOf, type RunRecordClaim, type RunRecordReason } from "./run-record-proof.js";
import { placementProofOf, placementProofWords, type PlacementInput, type PlacementReason } from "./placement-proof.js";
import { testRequirementProofOf, testRequirementSentence, type TestRequirementInput, type TestRequirementReason } from "./test-requirement-proof.js";
import { proofNote, type CaveatKind } from "./proof-notes.js";
import type { SignInMark } from "./sign-in-mark.js";
import type { TestReviewOutcome } from "./test-review-verdict.js";
import { signedInProofWords, type SignedInProofReason } from "./signed-in-plan.js";
import { PAGE_CHECK_PROOF_WORDS, type PageCheckProofReason, type PageCheckProofResult } from "./page-checks.js";
import { PROMPT_PROOF_WORDS, type PromptProofReason, type PromptProofResult } from "./prompt-checks.js";
import { PAGE_MEASURE_PROOF_WORDS, type PageMeasureProofReason } from "./page-measure-proof.js";
import { VISION_HELD_REASON, VISION_HELD_WORDS, VISION_NOT_RUN_REASON, VISION_NOT_RUN_WORDS, type VisionHeldReason, type VisionNotRunReason } from "./vision-review.js";
import { isSignedInMeasureRequirementReason, signedInMeasureProofWords, type SignedInMeasureRequirementReason, type SignedInMeasureRequirementVerdict } from "./signed-in-measure.js";

/**
 * One rule for what proves a requirement, over the kinds of evidence that can carry it: a test in the task's own change (`test-requirement-proof.ts`), a browser or API scenario
 * (`scenario-proof.ts`) a signed-out page check (`page-checks.ts`, rung 2), a signed-in page check (`signed-in-plan.ts`, rung 3) and an AI behaviour check (`prompt-checks.ts`). A pure function. The kinds are judged by their own rules; this only puts their verdicts together, per claim:
 *
 *  THE WEAKEST WINS (owner 2026-12-10). A claim is only as proven as its weakest evidence, and every kind linked to it is heard:
 *  - Any evidence that FAILED fails the claim: a pass of another kind never covers it.
 *  - Otherwise any evidence that is "checked, not proven" (a measurement that came out against it) keeps the claim from Proven: a proving test beside a scenario that only shows something is absent is NOT Proven.
 *  - Otherwise any evidence that "could not check" keeps it from Proven, and says so.
 *  - Only when every kind linked to the claim proves it is the claim Proven (and it says which kinds).
 *  - EXCEPT (owner 2026-12-13): a page check, signed-in check or AI behaviour check that COULD NOT RUN says nothing about the claim, so it never pulls down a claim other evidence settles. The claim keeps its real verdict (a test proved it: Proven) and
 *    carries a visible note, "the page check couldn't run: <reason>" (`couldNotRun`). A check that RAN and failed still counts. When nothing else is linked to the claim, the could-not-run check is all there is: "Couldn't check".
 *
 * Words are the fixed sentences of the kind that decided the claim. A claim no evidence is linked to has no verdict here.
 */

/** `change`: the change's own file list, for a placement requirement (`placement-proof.ts`). */
export type RequirementEvidenceKind = "test" | "scenario" | "page" | "signed_in" | "prompt" | "run" | "change";
/** BV9P: `VisionHeldReason` is never a verdict of a kind; only the picture check's hold (`vision-lower.ts`) sets it on a proven row while its read is owed. */
export type RequirementProofReason = TestRequirementReason | ScenarioProofReason | PageCheckProofReason | PageMeasureProofReason | SignedInProofReason | SignedInMeasureRequirementReason | PromptProofReason | RunRecordReason | PlacementReason | VisionHeldReason | VisionNotRunReason;

export interface RequirementProofVerdict {
  claimId: string;
  result: ScenarioProofResult;
  reason: RequirementProofReason;
  /** The kind whose verdict is shown. */
  kind: RequirementEvidenceKind;
  /** Every kind that proves the claim; empty unless `result` is `proven`. */
  provenBy: RequirementEvidenceKind[];
  /** The independent review of Rovara's test, when the verdict of the test kind rests on one (kept on the proof record). */
  review?: TestReviewOutcome | undefined;
  /** Set when the claim is proven by a test read from its whole check, not from its own tests (no plan link, or no per-test report): the reviewer matched it to the test, not a test name. */
  matchedByReviewer?: true | undefined;
  /** The page checks and signed-in checks linked to the claim that could not run and were set aside because other evidence proved the claim (absent: none). Each is a fixed sentence, shown beside the verdict on every surface. */
  couldNotRun?: CouldNotRunNote[] | undefined;
  /** Set when the signed-in check that proves the claim signed in through a Rovara stand-in for a hosted service: the claim is then proven by the weaker `browser-signed-in-standin`. */
  signIn?: SignInMark | undefined;
  /** The paths a placement requirement names (`placementPathsOf`), when the `change` kind's verdict is shown: data for its sentence ("Proven: the change adds <path>"). */
  paths?: string[] | undefined;
}

/** A check that could not run and did not change the claim's verdict: which kind, and the sentence ("the page check couldn't run: the app did not start"). */
export interface CouldNotRunNote { kind: "page" | "signed_in" | "prompt" | CaveatKind; note: string }
/** The fixed note for a check that could not run (the one label function, `proofNote`): its own sentence without the leading "Couldn't check:". */
export const couldNotRunNoteOf = (kind: CouldNotRunNote["kind"], words: string): string =>
  kind === "page" || kind === "signed_in" ? proofNote("could_not_run", `${kind}: ${words}`)
    : kind === "prompt" ? `the AI behaviour check couldn't run: ${words.replace(/^(?:Couldn't check|Browser check|AI behaviour check)\s*[:-]\s*/iu, "").replace(/\.$/u, "")}`
      : proofNote(kind);

export interface RequirementProofInput {
  tests?: TestRequirementInput | undefined;
  scenarios?: ScenarioProofInput | undefined;
  /**
   * Rung 2: the verdicts of the plan's signed-out page checks (`pageCheckProofOf`), one per claim a check is linked to. They use the same four results, so they are ranked by the same weakest-wins rule. BV4: the verdicts of its measure
   * checks (`pageMeasureProofOf`) are signed-out browser checks too and come here with their own reasons (`PageMeasureProofReason`).
   */
  pages?: readonly { claimId: string; result: PageCheckProofResult; reason: PageCheckProofReason | PageMeasureProofReason }[] | undefined;
  /** Rung 3: the verdicts of the plan's signed-in page checks (`signedInRequirementProofOf`), ranked by the same weakest-wins rule. A requirement that needed one and has none is "could not check" there, never missing. */
  signedIn?: readonly { claimId: string; result: PageCheckProofResult; reason: SignedInProofReason | SignedInMeasureRequirementVerdict["reason"]; signIn?: SignInMark | undefined }[] | undefined;
  /** AI behaviour checks (`promptCheckProofOf`): old and new prompt on the approved inputs. The same four results and the same weakest-wins order; a run that could not happen is set aside like a page check that could not run. */
  prompts?: readonly { claimId: string; result: PromptProofResult; reason: PromptProofReason }[] | undefined;
  /** Requirements that ask for a PROCESS ("the whole test suite is run and reported"), read from the task's run record (`runRecordProofOf`): the only kind that can prove one. A test of the code is never linked to such a requirement here. */
  runs?: readonly RunRecordClaim[] | undefined;
  /** Placement requirements (the planner's tag, confirmed by the kind review), read from the change's own file list (`placementProofOf`): the only kind that proves where a file is. */
  placements?: PlacementInput | undefined;
}

/** Higher is weaker: the weakest result of a claim's evidence is the claim's. A measurement against the claim (checked, not proven) outranks "could not check", which says nothing about the claim. */
const WEAKNESS: Readonly<Record<ScenarioProofResult, number>> = { failed: 3, checked_not_proven: 2, could_not_check: 1, proven: 0 };

/** The fixed sentence of a verdict. */
export function requirementProofWords(verdict: Pick<RequirementProofVerdict, "kind" | "reason" | "review"> & { paths?: readonly string[] | undefined }): string {
  if (verdict.reason === VISION_HELD_REASON) return VISION_HELD_WORDS;
  if (verdict.reason === VISION_NOT_RUN_REASON) return VISION_NOT_RUN_WORDS;
  if (verdict.kind === "change") return placementProofWords(verdict.reason as PlacementReason, verdict.paths ?? []);
  // BVW2: a signed-in MEASURE verdict comes as the same kind; a reason only it has (the canary, the review, its own couldn't-checks) has only its words, and one it shares with rung 3 has rung 3's.
  if (verdict.kind === "signed_in") return isSignedInMeasureRequirementReason(verdict.reason) ? signedInMeasureProofWords(verdict.reason) : signedInProofWords(verdict.reason as SignedInProofReason);
  if (verdict.kind === "run") return RUN_RECORD_WORDS[verdict.reason as RunRecordReason];
  if (verdict.kind === "prompt") return PROMPT_PROOF_WORDS[verdict.reason as PromptProofReason];
  // A reason rung 2 and the measure checks share has the same words in both (`PAGE_MEASURE_PROOF_WORDS`); the measure checks' own reasons (the canary, the review) have only theirs.
  if (verdict.kind === "page") return (PAGE_CHECK_PROOF_WORDS as Readonly<Partial<Record<string, string>>>)[verdict.reason] ?? PAGE_MEASURE_PROOF_WORDS[verdict.reason as PageMeasureProofReason];
  return verdict.kind === "test" ? testRequirementSentence({ reason: verdict.reason as TestRequirementReason, review: verdict.review }) : SCENARIO_PROOF_WORDS[verdict.reason as ScenarioProofReason];
}

/** The verdicts of every kind, per claim, in the order the claims first appear (tests first, then scenarios, then page checks, then signed-in checks, then AI behaviour checks). */
export function requirementProofOf(input: RequirementProofInput): RequirementProofVerdict[] {
  const candidates = [
    ...(input.tests === undefined ? [] : testRequirementProofOf(input.tests).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "test" as const, review: verdict.review, signIn: undefined, byReviewer: verdict.matchedByReviewer === true }))),
    ...(input.scenarios === undefined ? [] : scenarioProofOf(input.scenarios).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "scenario" as const, review: undefined, signIn: undefined }))),
    ...(input.pages ?? []).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "page" as const, review: undefined, signIn: undefined })),
    ...(input.signedIn ?? []).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "signed_in" as const, review: undefined, signIn: verdict.signIn })),
    ...(input.prompts ?? []).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "prompt" as const, review: undefined, signIn: undefined })),
    ...(input.runs === undefined ? [] : runRecordProofOf(input.runs).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "run" as const, review: undefined, signIn: undefined }))),
    ...(input.placements === undefined ? [] : placementProofOf(input.placements).map((verdict) => ({ claimId: verdict.claimId, result: verdict.result, reason: verdict.reason, kind: "change" as const, review: undefined, signIn: undefined, paths: verdict.paths }))),
  ];
  const couldNotRun = (candidate: { kind: RequirementEvidenceKind; result: ScenarioProofResult }): boolean => candidate.result === "could_not_check" && (candidate.kind === "page" || candidate.kind === "signed_in" || candidate.kind === "prompt");
  const order = [...new Set(candidates.map((candidate) => candidate.claimId))];
  return order.map((claimId) => {
    const all = candidates.filter((candidate) => candidate.claimId === claimId);
    // A page or signed-in check that could not run is set aside only when everything else linked to the claim PROVES it (a verdict a real test proved is never lowered by a check that did not run); otherwise it counts as it always
    // did, and alone it is the claim's "Couldn't check".
    const counted = all.filter((candidate) => !couldNotRun(candidate));
    const keepsProven = counted.length > 0 && counted.every((candidate) => candidate.result === "proven");
    const own = keepsProven ? counted : all;
    const setAside: CouldNotRunNote[] = keepsProven ? all.filter(couldNotRun).map((candidate) => ({ kind: candidate.kind as CouldNotRunNote["kind"], note: couldNotRunNoteOf(candidate.kind as CouldNotRunNote["kind"], requirementProofWords({ kind: candidate.kind, reason: candidate.reason, review: undefined })) })) : [];
    // The weakest reading is the claim's: a failure, then a measurement against it, then "could not check". Ties keep the first (tests, then scenarios, then page checks, then signed-in checks), so the words are stable.
    const weakest = own.reduce((top, next) => (WEAKNESS[next.result] > WEAKNESS[top.result] ? next : top));
    const standIn = weakest.result === "proven" ? own.find((candidate) => candidate.kind === "signed_in" && candidate.signIn?.by === "standin")?.signIn : undefined;
    const paths = "paths" in weakest ? weakest.paths : undefined;
    return { claimId: weakest.claimId, result: weakest.result, reason: weakest.reason, kind: weakest.kind, review: weakest.review, ...(paths === undefined ? {} : { paths }), ...(standIn === undefined ? {} : { signIn: standIn }), ...(setAside.length === 0 ? {} : { couldNotRun: setAside }), ...(weakest.result === "proven" && own.some((candidate) => candidate.kind === "test" && "byReviewer" in candidate && candidate.byReviewer === true) ? { matchedByReviewer: true as const } : {}), provenBy: weakest.result === "proven" ? own.map((candidate) => candidate.kind) : [] };
  });
}
