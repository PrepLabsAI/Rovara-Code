// ONE-PLAN 1210 (proof record): the pictures of a task's changed pages, as the proof record carries them, from the evidence pack the browser run wrote (TE-H1). Only Rovara's own browser evidence for exactly this code
// (`browserEvidenceOutcomeOfPack`); a page the run did not show has no picture. A picture is addressed `evidence:<sha256>`: the task page's evidence file route serves it, sign-in on every request, so no address
// of an image ever reaches a public description.
import { browserEvidenceOutcomeOfPack, type EvidencePackRead, type PlanClaim, type PlanDocument } from "@agentx/contracts";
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

/**
 * The pictures the proof record carries for a task's current code: the ones the flow read for it (`ProofContext.pictures`, from `browserEvidence.picturesOf`: the task page, the pull request and the counts all use these), else the ones the
 * evidence pack the context itself holds names (`evidence.read`, as before). Never both.
 */
export function proofPicturesOf(proof: { pictures?: readonly ProofPictureInput[] | undefined; evidence?: { read?: EvidencePackRead | undefined } | undefined } | undefined, candidateDigest: string | undefined): readonly ProofPictureInput[] {
  return proof?.pictures ?? browserPicturesOf(proof?.evidence?.read, candidateDigest);
}

const claimIdsUnder = (claim: PlanClaim): string[] => [claim.id, ...(claim.children ?? []).flatMap(claimIdsUnder)];
const claimsById = (claims: readonly PlanClaim[]): Map<string, PlanClaim> => new Map(claims.flatMap((claim) => [[claim.id, claim] as const, ...claimsById(claim.children ?? [])]));

/** The pages each requirement a page check proves is covered by: that check's page (when the run showed it), for the requirement and its sub-requirements. */
function pageCheckCovers(plan: Pick<PlanDocument, "claims" | "pageChecks">, shown: readonly string[]): Array<[string, string]> {
  const byId = claimsById(plan.claims);
  return (plan.pageChecks ?? []).filter((check) => shown.includes(check.route))
    .flatMap((check) => check.proves.flatMap((claimId) => (byId.has(claimId) ? claimIdsUnder(byId.get(claimId)!) : [claimId]).map((id): [string, string] => [id, check.route])));
}

/** Every page the run shows covers each requirement the plan says a person judges from pictures (`noCheck` kind `appearance`), with its sub-requirements. */
function appearanceCovers(plan: Pick<PlanDocument, "claims" | "noCheck">, shown: readonly string[]): Array<[string, string]> {
  return [...claimsById(plan.claims).values()].filter((claim) => plan.noCheck?.[claim.id]?.kind === "appearance")
    .flatMap((claim) => claimIdsUnder(claim).flatMap((id) => shown.map((page): [string, string] => [id, page])));
}

/**
 * Which pages' pictures are shown beside which requirements, from the plan alone (`ProofSummaryInput.pictureCovers`). A requirement a page check proves is covered by that check's page; a requirement the plan says a person judges from
 * pictures (a colour, a layout, how a page reads on a phone) is covered by every page the run shows, because the plan names no page for it and the pictures are what it is judged from. A requirement under either is covered with its
 * sub-requirements. A picture is evidence beside a requirement and never proves it. Undefined when there is nothing to cover.
 */
export function pictureCoversOf(plan: Pick<PlanDocument, "claims" | "pageChecks" | "noCheck"> | undefined, pictures: readonly Pick<ProofPictureInput, "page">[]): ReadonlyMap<string, readonly string[]> | undefined {
  if (plan === undefined || pictures.length === 0) return undefined;
  const shown = [...new Set(pictures.map((picture) => picture.page))];
  const covers = new Map<string, Set<string>>();
  for (const [claimId, page] of [...pageCheckCovers(plan, shown), ...appearanceCovers(plan, shown)]) covers.set(claimId, (covers.get(claimId) ?? new Set<string>()).add(page));
  return covers.size === 0 ? undefined : new Map([...covers].map(([claimId, pages]) => [claimId, [...pages]]));
}
