// Which of the plan's requirements KEEP behaviour (a pass before and after the change proves them, never a failure on the original code): the one reading the test review, the strengthening round and the coding prompt use, so the
// builder is asked for the test the rule will read. No I/O.
import { TestProofSchema, ruleReadsAsKeep, type KeepRows, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { checkIdOfProofItem, failedOnOldChecksOf, flatClaims, keepReadingOf, planRuleCheckProves } from "./proof-table.js";

type KeepReading = { keeps: boolean; predictionWrong: boolean };
export interface KeepReaderInput { plan?: PlanDocument | undefined; testProof?: unknown; recordedCheckIds?: readonly string[] | undefined }

/** Whether the plan marks a requirement to keep (`proof-table.ts` `keepsBehaviour`, over the same check map the rule reads, and the checks TESTPROOF measured passing on the unchanged code, as the rule reads them). */
export function keepReader({ plan, testProof, recordedCheckIds: recorded }: KeepReaderInput, digest: string | undefined): (claimId: string) => KeepReading {
  if (plan === undefined) return () => ({ keeps: false, predictionWrong: false });
  const proves = planRuleCheckProves(plan);
  const parsed = TestProofSchema.safeParse(testProof);
  const items = parsed.success && parsed.data.candidateDigest === digest ? parsed.data.items : [];
  const passedOnOld = new Set(items.filter((item) => item.verdict === "does_not_prove" && item.reason === "passed_on_old").flatMap((item) => checkIdOfProofItem(item.checkId, recorded) ?? []));
  // The same measurement the rule reads: a "pass" prediction a linked check was measured failing on the unchanged code is no keep reading for a requirement whose words do not say so (E2E 1215 W1, W4, X3).
  const failedOnOld = failedOnOldChecksOf(items, recorded);
  return (claimId) => keepReadingOf(plan, proves, claimId, passedOnOld, failedOnOld);
}

/** `ruleReadsAsKeep` for a row of the table: the plan's keep reading, its words and the planner's keep tag as the table gives it (`proof-table.ts` `keepFieldsOf`). */
export const ruleKeepsOf = (keeps: boolean, text: string, tag: PlanClaim["kind"]): boolean => ruleReadsAsKeep({ keepsBehaviour: keeps, text, ...(keeps && tag === "keep" ? { keepTagged: true as const } : {}) });

/**
 * The plan's requirements to keep: by the plan alone before anything is measured, and with the test proof of a code once there is one. `only`: no other requirement that a check carries, or that has no parts, asks for new behaviour (one tagged as a detail, a
 * file's text or a placement is proven without a test that fails first, so it does not count as one).
 */
export function keepRowsOf(input: KeepReaderInput, digest?: string): KeepRows {
  if (input.plan === undefined) return { ids: [], only: false };
  const read = keepReader(input, digest);
  const claims = flatClaims(input.plan.claims);
  const ids = claims.filter((claim) => ruleKeepsOf(read(claim.id).keeps, claim.text, claim.kind)).map((claim) => claim.id);
  const checked = new Set(Object.values(planRuleCheckProves(input.plan)).flat());
  // A requirement with no part under it counts with no check of its own too: a test may still be written for it, and nothing says which test that is.
  const asksNew = claims.some((claim) => (checked.has(claim.id) || (claim.children ?? []).length === 0) && !ids.includes(claim.id) && (claim.kind === undefined || claim.kind === "behaviour" || claim.kind === "keep"));
  return { ids, only: ids.length > 0 && !asksNew };
}
