// TE-H1 on the task page: the current pack's before and after pictures as the `browser` rows the evidence view carries (`evidence.browser[]`, which the web app's Evidence tab reads).
//   - One row per page the run SHOWED: `scenarioId` is the page's route, `strip.before` and `strip.after` each hold that page's one picture. A page that was not run or not shown has no row (the pack's notes say why).
//   - Only for exactly the task's current code and only for a pack that reads as Rovara's own browser evidence (`browserEvidenceOutcomeOfPack`: strict, fixed words, JPEG pairs). Anything else adds no row.
//   - The rows go on the pack's version 1 form (`loadEvidencePack`, which leaves the `visual` check out, so a picture never reads as a passed check). The pictures are served by the evidence file route only while this view names them.
//   - BV5: the measured rows of the same pack (`measuredRowsOfPack`): one line of measured facts per measure assertion, the screen size it was read at, and the measured element's boxes to outline on the page's pictures, for the
//     card. Only for a run bound to exactly the plan's measure checks (`measureRunFor`, the broker's own digest of the checks it sent). Evidence for a person: the verdict is BV1's proof rule, never these rows.
import { DEFAULT_PAGE_MEASURE_POLICY, EVIDENCE_SCENARIOS_MAX, VISION_VIEWPORTS, browserEvidenceOutcomeOfPack, browserEvidenceStatePairsOfPack, type VisionViewport, pageMeasureFactRows, readPageMeasureRun, type EvidencePack, type EvidencePackRead, type PageMeasureCheck, type PageMeasureFactRow, type PageMeasurePolicy, type PageMeasureRun } from "@agentx/contracts";
import { evidencePackOfRead } from "./evidence-keep.js";
import { pageMeasuresDigestOf } from "./page-checks-digest.js";
import type { ProofStatePicture } from "./proof-pictures.js";

/** PCV: the screen size's name under the default measure policy, when it is exactly one of the picture check's sizes; none otherwise (such a pair is not read). */
function visionViewportOfSize(size: { width: number; height: number }): VisionViewport | undefined {
  return VISION_VIEWPORTS.find((name) => { const known = DEFAULT_PAGE_MEASURE_POLICY.viewports[name]; return known?.width === size.width && known.height === size.height; });
}

/**
 * PCV: the state pictures of the task's current pack (one pair per measure visit, taken after its steps at its screen size), as the picture check reads them: only for exactly this code, read strictly, each at a screen size the
 * picture check names. Never part of the task page's view (`packWithBrowserPairs`): they are not a page's pictures.
 */
export function browserStatePicturesOf(read: EvidencePackRead | undefined, candidateDigest: string | undefined): ProofStatePicture[] {
  if (read?.status !== "v2") return [];
  return browserEvidenceStatePairsOfPack(read.pack, candidateDigest).flatMap((pair) => {
    const viewport = visionViewportOfSize(pair.viewport);
    return viewport === undefined ? [] : [{ page: pair.route, checks: [...pair.checks], viewport, ...(pair.before === undefined ? {} : { before: `evidence:${pair.before.sha256}` }), after: `evidence:${pair.after.sha256}` }];
  });
}

/** PCV: the pack with its state pictures added as `browser` rows, for the picture check's OWN read of one picture's bytes (`pictureBytesOf`): the evidence file route then serves them to that read. Never shown on the task page. */
export function packWithStatePairs(viewed: { pack: EvidencePack } | undefined, read: EvidencePackRead | undefined, candidateDigest: string | undefined): EvidencePack | undefined {
  if (viewed === undefined || read?.status !== "v2") return viewed?.pack;
  const rows = browserEvidenceStatePairsOfPack(read.pack, candidateDigest).map((pair, index) => ({ scenarioId: `state-${String(index + 1)}`, strip: { before: pair.before === undefined ? [] : [pair.before], after: [pair.after] } }));
  return rows.length === 0 ? viewed.pack : { ...viewed.pack, browser: [...viewed.pack.browser, ...rows] };
}

/** The task's pack (version 1 form) with the browser-evidence pairs of a version 2 pack as `browser` rows, and how many rows were added. Undefined when the pack is missing or has no version 1 form. */
export function packWithBrowserPairs(read: EvidencePackRead | undefined, candidateDigest: string | undefined): { pack: EvidencePack; browserRows: number } | undefined {
  const pack = evidencePackOfRead(read);
  if (pack === undefined) return undefined;
  if (read?.status !== "v2") return { pack, browserRows: 0 };
  const outcome = browserEvidenceOutcomeOfPack(read.pack, candidateDigest);
  const taken = new Set(pack.browser.map((scenario) => scenario.scenarioId));
  const rows: EvidencePack["browser"] = [];
  for (const route of outcome?.routes ?? []) {
    if (route.status !== "shown" || taken.has(route.route) || pack.browser.length + rows.length >= EVIDENCE_SCENARIOS_MAX) continue;
    taken.add(route.route);
    rows.push({ scenarioId: route.route, strip: { before: [route.before], after: [route.after] } });
  }
  return { pack: rows.length === 0 ? pack : { ...pack, browser: [...pack.browser, ...rows] }, browserRows: rows.length };
}

/** BV5: the card's measured rows of the task's current pack, for the plan's measure checks. Empty when the pack is not for this code, has no measure run, or its run answers other checks than these. */
export function measuredRowsOfPack(read: EvidencePackRead | undefined, candidateDigest: string | undefined, checks: readonly PageMeasureCheck[] | undefined, policy: PageMeasurePolicy = DEFAULT_PAGE_MEASURE_POLICY): PageMeasureFactRow[] {
  if (read?.status !== "v2" || checks === undefined || checks.length === 0) return [];
  const outcome = browserEvidenceOutcomeOfPack(read.pack, candidateDigest);
  const run = readPageMeasureRun(outcome?.measureRun);
  if (run === undefined || outcome?.measureRunFor !== pageMeasuresDigestOf(checks) || run.policyId !== policy.id) return [];
  return pageMeasureFactRows({ checks, run, policy });
}

/**
 * BV (wiring item 6): the measure run of the task's current pack, for the proof: only for exactly this code (`browserEvidenceOutcomeOfPack`), only when the broker bound it to exactly these measure checks (`measureRunFor` equals
 * `measuresDigest`, the digest of the approved plan's checks), and only when it was measured under `policy` (the rule would read another policy's run "couldn't check" anyway). Undefined otherwise: the rule then reads every
 * linked requirement "couldn't check", never Proven.
 */
export function pageMeasureRunOfPack(read: EvidencePackRead | undefined, candidateDigest: string | undefined, measuresDigest: string | undefined, policy: PageMeasurePolicy = DEFAULT_PAGE_MEASURE_POLICY): PageMeasureRun | undefined {
  if (read?.status !== "v2" || measuresDigest === undefined) return undefined;
  const outcome = browserEvidenceOutcomeOfPack(read.pack, candidateDigest);
  const run = readPageMeasureRun(outcome?.measureRun);
  return run === undefined || outcome?.measureRunFor !== measuresDigest || run.policyId !== policy.id ? undefined : run;
}
