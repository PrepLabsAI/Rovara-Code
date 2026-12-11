// ONE-PLAN 1210 (proof record): the pictures of a task's changed pages, as the proof record carries them, from the evidence pack the browser run wrote (TE-H1). Only Rovara's own browser evidence for exactly this code
// (`browserEvidenceOutcomeOfPack`); a page the run did not show has no picture. A picture is addressed `evidence:<sha256>`: the task page's evidence file route serves it, sign-in on every request, so no address
// of an image ever reaches a public description.
import { browserEvidenceOutcomeOfPack, type EvidencePackRead } from "@agentx/contracts";
import type { ProofPictureInput } from "./proof-summary.js";

/**
 * A page whose run kept no trace has no failed-request count to report: it reads 0 and 0 and carries NO `trace`, so the record never claims a page "made more failed requests" it did not measure. A page that has a trace carries the trace
 * (what the page printed and which requests failed, redacted by the run) and its own counts.
 */
const NOT_MEASURED = { before: 0, after: 0 } as const;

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
