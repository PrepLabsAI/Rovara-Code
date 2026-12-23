// TE-H1 browser evidence: the screenshots go into the evidence store, through the same content-addressed writer as every other artifact (`storeEvidenceArtifacts`): under the task,
// `private/<owner>/<workspace>/evidence/<task>/<sha256>`, in the company's partition of the blob store (the document adapter's key is `companyScoped(companyId, ...)`), as `jpeg` with the
// standard retention, and read back only through `readEvidenceArtifact` (sign-in on every request, and only what the task's current pack names). No new key is made here.
// A screenshot the store does not keep turns its route into "Not run: it could not be stored": the pack never names an object that is not there.
// Slice 4: a failed page's video is stored the same way, as `webm` (the store's own kind: short retention, 20 MiB ceiling that this feature holds to 2 MiB, magic bytes checked, the company's partition and the task's key). One the
// store does not keep (an adapter that holds only what fits a document, a failing disk) is "Video not kept: it could not be stored", never a reference to nothing.
import { assertionRowsField, browserEvidenceCheck, checkedBrowserEvidenceCaptured, readPageMeasureRun, traceField, type ArtifactRef, type BrowserEvidenceCaptured, type BrowserEvidenceOutcome, type BrowserEvidenceRouteResult, type BrowserEvidenceVideoNotKeptReason } from "@agentx/contracts";
import { deleteEvidenceArtifacts, storeEvidenceArtifacts, type EvidenceArtifactStore, type EvidenceOwner } from "./evidence-artifacts.js";

/** Stores one screenshot; its ref, or undefined when the store did not keep it (not a JPEG, the wrong digest, over the cap, the store failing). Never throws for one screenshot. */
async function storeShot(store: EvidenceArtifactStore, owner: EvidenceOwner, shot: { sha256: string; bytes: Uint8Array }): Promise<ArtifactRef | undefined> {
  try {
    const stored = await storeEvidenceArtifacts(store, owner, [{ kind: "jpeg", bytes: shot.bytes, sha256: shot.sha256 }]);
    const ref = stored.get(shot.sha256);
    return ref?.kind === "jpeg" ? ref : undefined;
  } catch { return undefined; }
}

/** Stores one video; its ref, or undefined when the store did not keep it (not a WebM, the wrong digest, over the cap, the store failing). Never throws. */
async function storeVideo(store: EvidenceArtifactStore, owner: EvidenceOwner, video: { sha256: string; bytes: Uint8Array }): Promise<ArtifactRef | undefined> {
  try {
    const stored = await storeEvidenceArtifacts(store, owner, [{ kind: "webm", bytes: video.bytes, sha256: video.sha256 }]);
    const ref = stored.get(video.sha256);
    return ref?.kind === "webm" ? ref : undefined;
  } catch { return undefined; }
}

/** The digests a captured run asks the store to hold: every picture and every video. What `evidence-keep` looks at before storing, to know what its own clean-up may delete. */
export function browserEvidenceCapturedDigests(captured: BrowserEvidenceCaptured): string[] {
  return [...captured.routes.flatMap((row) => [...(row.status === "shown" ? [row.before.sha256, row.after.sha256] : []), ...(row.video === undefined ? [] : [row.video.sha256])]),
    ...(captured.states ?? []).flatMap((pair) => [...(pair.before === undefined ? [] : [pair.before.sha256]), pair.after.sha256])];
}

/** Every ref an outcome names (pictures and videos): what a keep that does not write the pack must delete again. */
export function browserEvidenceStoredRefs(outcome: BrowserEvidenceOutcome): ArtifactRef[] {
  return [...outcome.routes.flatMap((row): ArtifactRef[] => [...(row.status === "shown" ? [row.before, row.after] : []), ...(row.video === undefined ? [] : [row.video])]),
    ...(outcome.states ?? []).flatMap((pair) => [...(pair.before === undefined ? [] : [pair.before]), pair.after])];
}

/**
 * PCV: the state pairs stored (both pictures, or the pair is left out: the picture check then has no picture for that visit, never half of one). A side stored while the other was not goes to `halves`.
 * FX4 item 1: a state the runner kept with only the new picture (the old code could not take the visit's steps) is stored as it is: the new picture alone, which the picture check reads alone.
 */
async function storeStates(store: EvidenceArtifactStore, owner: EvidenceOwner, captured: BrowserEvidenceCaptured, halves: ArtifactRef[]): Promise<Pick<BrowserEvidenceOutcome, "states">> {
  const states: NonNullable<BrowserEvidenceOutcome["states"]> = [];
  for (const pair of captured.states ?? []) {
    const stored = await storeStatePair(store, owner, pair, halves);
    if (stored !== undefined) states.push(stored);
  }
  return states.length === 0 ? {} : { states };
}

/** One state: both pictures stored (or the new one alone, when the runner kept no old one), or nothing and the side that was stored goes to `halves`. */
async function storeStatePair(store: EvidenceArtifactStore, owner: EvidenceOwner, pair: NonNullable<BrowserEvidenceCaptured["states"]>[number], halves: ArtifactRef[]): Promise<NonNullable<BrowserEvidenceOutcome["states"]>[number] | undefined> {
  const before = pair.before === undefined ? undefined : await storeShot(store, owner, pair.before);
  const after = await storeShot(store, owner, pair.after);
  if (after === undefined || (pair.before !== undefined && before === undefined)) {
    for (const ref of [before, after]) if (ref !== undefined) halves.push(ref);
    return undefined;
  }
  return { route: pair.route, checks: [...pair.checks], viewport: { ...pair.viewport }, ...(before === undefined ? {} : { before }), after };
}

/** One route's result: its pictures (and video) stored, or its fixed reason. A side stored while the other was not goes to `halves`, to be deleted again. */
async function storeRoute(store: EvidenceArtifactStore, owner: EvidenceOwner, row: BrowserEvidenceCaptured["routes"][number], halves: ArtifactRef[]): Promise<BrowserEvidenceRouteResult<ArtifactRef>> {
  // A failed page's video (slice 4): stored, or its fixed reason; the page's own result is never changed by it.
  let videoPart: { video: ArtifactRef } | { videoNotKept: BrowserEvidenceVideoNotKeptReason } | Record<string, never> = row.videoNotKept === undefined ? {} : { videoNotKept: row.videoNotKept };
  if (row.video !== undefined) {
    const ref = await storeVideo(store, owner, row.video);
    videoPart = ref === undefined ? { videoNotKept: "not_stored" } : { video: ref };
  }
  if (row.status !== "shown") return { route: row.route, status: "not_run", reason: row.reason, ...videoPart };
  const before = await storeShot(store, owner, row.before);
  const after = await storeShot(store, owner, row.after);
  if (before === undefined || after === undefined) {
    for (const ref of [before, after]) if (ref !== undefined) halves.push(ref);
    return { route: row.route, status: "not_run", reason: "not_stored", ...videoPart };
  }
  return { route: row.route, status: "shown", before, after, consoleErrors: { before: row.consoleErrors.before, after: row.consoleErrors.after }, ...traceField(row.trace), ...videoPart };
}

/**
 * Stores the run's screenshots and gives the outcome the pack and the pull request are written from (`addBrowserEvidenceToPack`, `browserEvidenceLines`). The run is checked WHOLE before the first
 * write (its shape, every shot within the screenshot cap, all of them within the run's budget): a run it refuses stores nothing. When only one side of a pair is stored, that side is deleted
 * again (`onDeleteFailed` gets what could not be, for the caller's retry queue), so no object is left that no pack names.
 */
/** The outcome's measure members: the run read strictly, with the digest the broker bound it to; nothing otherwise. */
function measureRunField(captured: BrowserEvidenceCaptured): Pick<BrowserEvidenceOutcome, "measureRun" | "measureRunFor"> {
  const run = readPageMeasureRun(captured.measureRun);
  return run === undefined || captured.measureRunFor === undefined ? {} : { measureRun: run, measureRunFor: captured.measureRunFor };
}

export async function storeBrowserEvidence(store: EvidenceArtifactStore, owner: EvidenceOwner, input: BrowserEvidenceCaptured, onDeleteFailed?: (failure: { key: string; sha256: string }) => void): Promise<BrowserEvidenceOutcome> {
  const captured = checkedBrowserEvidenceCaptured(input);
  const routes: Array<BrowserEvidenceRouteResult<ArtifactRef>> = [];
  const halves: ArtifactRef[] = [];
  for (const row of captured.routes) routes.push(await storeRoute(store, owner, row, halves));
  const states = await storeStates(store, owner, captured, halves);
  // Content addressed under the task: a digest a kept route or state pair names (the same picture twice) stays.
  const named = new Set([...routes.flatMap((row) => (row.status === "shown" ? [row.before.sha256, row.after.sha256] : [])), ...(states.states ?? []).flatMap((pair) => [...(pair.before === undefined ? [] : [pair.before.sha256]), pair.after.sha256])]);
  const orphans = halves.filter((ref) => !named.has(ref.sha256));
  if (orphans.length > 0) await deleteEvidenceArtifacts(store, owner, orphans, onDeleteFailed);
  const outcome: BrowserEvidenceOutcome = {
    isolation: captured.isolation, durationMs: captured.durationMs, routes, notShown: captured.notShown.map((row) => ({ ...row })), moreNotShown: captured.moreNotShown,
    ...(captured.notRun === undefined ? {} : { notRun: captured.notRun }),
    // Rung 2: the verdicts of the plan's page assertions (ids and verdicts only), kept beside the pictures for the proof rule (`pageCheckProofOf`).
    ...assertionRowsField(captured.assertions),
    ...(captured.assertions === undefined || captured.assertionsFor === undefined ? {} : { assertionsFor: captured.assertionsFor }),
    // Rung 3: the signed-in units' rows (verdicts only) and the digest of the signed-in checks they answer, kept beside the page assertions for the signed-in rule.
    ...(captured.signedIn === undefined || captured.signedInFor === undefined ? {} : { signedIn: captured.signedIn.map((row) => ({ ...row })), signedInFor: captured.signedInFor }),
    // BVW2: the signed-in measure units' rows (typed sides only) and the digest of the measure checks they answer.
    ...(captured.signedInMeasures === undefined || captured.signedInMeasuresFor === undefined ? {} : { signedInMeasures: captured.signedInMeasures.map((row) => ({ ...row })), signedInMeasuresFor: captured.signedInMeasuresFor }),
    // BV5: the measure checks' run (typed sides only) and the digest of the checks it answers, kept beside the page assertions for BV1's proof rule. Kept only when it reads strictly as BV1's run.
    ...measureRunField(captured),
    // PCV: the pictures taken after each measure visit's steps, for the picture check only.
    ...states,
  };
  browserEvidenceCheck(outcome);
  return outcome;
}
