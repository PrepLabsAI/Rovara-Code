// TE-H1 on the task page: the current pack's before and after pictures as the `browser` rows the evidence view carries (`evidence.browser[]`, which the web app's Evidence tab reads).
//   - One row per page the run SHOWED: `scenarioId` is the page's route, `strip.before` and `strip.after` each hold that page's one picture. A page that was not run or not shown has no row (the pack's notes say why).
//   - Only for exactly the task's current code and only for a pack that reads as Rovara's own browser evidence (`browserEvidenceOutcomeOfPack`: strict, fixed words, JPEG pairs). Anything else adds no row.
//   - The rows go on the pack's version 1 form (`loadEvidencePack`, which leaves the `visual` check out, so a picture never reads as a passed check). The pictures are served by the evidence file route only while this view names them.
import { EVIDENCE_SCENARIOS_MAX, browserEvidenceOutcomeOfPack, type EvidencePack, type EvidencePackRead } from "@agentx/contracts";
import { evidencePackOfRead } from "./evidence-keep.js";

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
