// ONE-PLAN 1210 (proof record): the pictures of a task's changed pages, as the proof record carries them, from the evidence pack the browser run wrote (TE-H1). Only Rovara's own browser evidence for exactly this code
// (`browserEvidenceOutcomeOfPack`); a page the run did not show has no picture. A picture is addressed `evidence:<sha256>`: the task page's evidence file route serves it, sign-in on every request, so no address
// of an image ever reaches a public description.
import { browserEvidenceOutcomeOfPack, type EvidencePackRead } from "@agentx/contracts";
import type { ProofPictureInput } from "./proof-summary.js";

/**
 * The failed-request counts are not measured by the browser run yet (the app loop, M10), so each is 0 before and after: the record never claims a page "made more failed requests", and a picture is judged on the console errors the run did
 * measure. When the run starts counting them, this is the one place that reads them.
 */
const NOT_MEASURED = { before: 0, after: 0 } as const;

export function browserPicturesOf(read: EvidencePackRead | undefined, candidateDigest: string | undefined): ProofPictureInput[] {
  if (read?.status !== "v2") return [];
  const outcome = browserEvidenceOutcomeOfPack(read.pack, candidateDigest);
  return (outcome?.routes ?? []).flatMap((route) => (route.status !== "shown" ? [] : [{
    page: route.route, before: `evidence:${route.before.sha256}`, after: `evidence:${route.after.sha256}`,
    consoleErrors: { before: route.consoleErrors.before, after: route.consoleErrors.after }, failedRequests: { ...NOT_MEASURED },
  }]));
}
