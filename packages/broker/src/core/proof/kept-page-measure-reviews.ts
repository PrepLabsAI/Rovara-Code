// BV (wiring item 5 and 6): the independent reviews of the approved plan's MEASURE checks, as kept for one code, and who may never be one of those reviewers. The runner that asks them is
// `build-step/page-check-review-run.ts`; this module is only the row and its reading, so every page that words the proof (the description, the "Rovara" Check, the task page) reads the same verdicts through
// `proofWithKeptTestRules`.
//
// THE ROW     One per code (`PAGE_MEASURE_REVIEWS#<candidate digest>`), holding the verdicts with the digest of the measure checks they were asked for and the measure policy id. A row asked for other checks (the plan was
//             approved again with changed measure checks on the same code) or under another policy is read as no review at all, so the new checks are asked again; it is never read for them.
// NOT A REVIEWER (BV4-N1; controller decision: rule T6 of the test proof, exactly as the test review P3 applies it) The review is a fresh, separate call (`reviewPageChecks`, reviewer id `page-check-review:<provider>/<model>`)
//             that sees only typed data, never the builder's or the planner's own run. `pageMeasureNotReviewersOf` lists the planning (PLAN) and coding (IMPLEMENT) runs of the task as call ids (`operation:<id>`): the
//             proof rule (`pageMeasureProofOf`) never counts a verdict that carries one of them, so the build's or the plan's own transcript or call can never stand as its review. There is no exclusion by model, as T6 has none: a
//             fresh call to the same model counts, so measure checks can reach Proven on a single-model install, as tests can.
import { createHash } from "node:crypto";
import { PageMeasureReviewVerdictSchema, canonicalJson, type DocumentKey, type PageMeasureReviewVerdict, type PlanDocument, type WorkflowSnapshot } from "@agentx/contracts";
import { z } from "zod";
import { pageMeasuresDigestOf } from "./page-checks-digest.js";
import { flatClaims, planPageMeasuresOf } from "./proof-table.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { workspaceOperations } from "../task-flow/reads.js";
import { workspaceKeys } from "../task-flow/workspace-location.js";
import type { ProofContext } from "./proof-section.js";

/** Where the measure-check reviews of one code are kept. */
export const pageMeasureReviewsKey = (workspace: DocumentKey, candidateDigest: string): DocumentKey => ({ ...workspace, sk: `PAGE_MEASURE_REVIEWS#${candidateDigest}` });

/**
 * What a kept review was asked about (BVW review F3): the digest of the plan's measure checks AND the words of every requirement they prove, as the reviewer was shown them. The reviewer judged whether the checks say what the
 * requirement says, so an agreement kept for other words (the plan approved again with a requirement reworded, on the same code and the same checks) is no review of the new words, as `requirementTextDigest` holds for the test
 * reviews. Undefined when the plan has no measure check. Only the review row is keyed by it; the measure run stays bound to the checks alone (`pageMeasuresDigestOf`).
 */
export function pageMeasureReviewDigestOf(plan: Pick<PlanDocument, "claims">): string | undefined {
  const checks = planPageMeasuresOf(plan);
  const measuresDigest = pageMeasuresDigestOf(checks);
  if (measuresDigest === undefined) return undefined;
  const proved = new Set(checks.flatMap((check) => check.proves));
  const words = flatClaims(plan.claims).filter((claim) => proved.has(claim.id)).map((claim) => [claim.id, claim.text]).sort(([left], [right]) => (left! < right! ? -1 : left! > right! ? 1 : 0));
  return createHash("sha256").update(canonicalJson({ measuresDigest, words }), "utf8").digest("hex");
}

/** What a kept row holds: the verdicts, how many times they were asked, and what they were asked for. */
export interface KeptPageMeasureReviews { verdicts: PageMeasureReviewVerdict[]; attempts: number; /** BV9W: when the review was first noted as owed (ISO), from which its own time runs; absent on a row an earlier build wrote. */ owedSince?: string | undefined }

const RowSchema = z.object({
  candidateDigest: z.string(), measuresDigest: z.string(), policyId: z.string(), attempts: z.number().int().min(0).max(100), verdicts: z.array(PageMeasureReviewVerdictSchema).max(200),
  owedSince: z.string().max(40).optional(),
}).passthrough();

/** The kept reviews of exactly this code, these measure checks and requirement words (`measuresDigest`: `pageMeasureReviewDigestOf`) and this policy; undefined when there are none, they were asked for something else, or the row does not read. Never throws. */
export async function readKeptPageMeasureReviews(deps: Pick<TaskFlowDeps, "store">, workspace: DocumentKey, at: { candidateDigest: string; measuresDigest: string; policyId: string }): Promise<KeptPageMeasureReviews | undefined> {
  try {
    const parsed = RowSchema.safeParse(await deps.store.get(pageMeasureReviewsKey(workspace, at.candidateDigest)));
    if (!parsed.success) return undefined;
    const row = parsed.data;
    return row.candidateDigest === at.candidateDigest && row.measuresDigest === at.measuresDigest && row.policyId === at.policyId ? { verdicts: row.verdicts, attempts: row.attempts, ...(row.owedSince === undefined ? {} : { owedSince: row.owedSince }) } : undefined;
  } catch {
    return undefined;
  }
}

/** The reviewer id of a model as `pageReviewerIdOf` writes it (`page-check-review:<provider>/<model>`, or `page-check-review:install` for the install's one model). */
export const pageReviewerIdOfModel = (model: { provider: string; modelId: string } | undefined): string => `page-check-review:${model === undefined ? "install" : `${model.provider}/${model.modelId}`}`;

/** The id a planning or coding run carries as a would-be reviewer: its own call, never a fresh review call (`page-check-review:...`). */
export const pageMeasureCallIdOf = (operationId: string): string => `operation:${operationId}`;

/** The ids that never count as a measure-check review for this task: its planning and coding runs' own calls (see the top of this file). Fails closed: a store that cannot say gives `undefined`. */
export async function pageMeasureNotReviewersOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<string[] | undefined> {
  try {
    const operations = await workspaceOperations(deps, workspaceId);
    return operations.filter((operation) => operation.workflowMode === "PLAN" || operation.workflowMode === "IMPLEMENT").map((operation) => pageMeasureCallIdOf(operation.id)).sort();
  } catch {
    return undefined;
  }
}

/**
 * `proof` with the kept measure-check reviews of its code and the reviewer ids that never count, for every read that words the proof. Only for a proof that holds a measure run (with none, every measure row reads "couldn't check"
 * before any review is read). A read that fails leaves the reviews out ("not reviewed": couldn't check); a list of non-reviewers that cannot be read leaves the reviews out too, so no review is ever counted without it.
 */
export async function withKeptPageMeasureReviews(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "workspaceId">, workflow: Pick<WorkflowSnapshot, "candidate">, proof: ProofContext | undefined, at: { measuresDigest: string | undefined; policyId: string }): Promise<ProofContext | undefined> {
  const candidateDigest = workflow.candidate?.digest;
  if (proof?.pageMeasureRun === undefined || candidateDigest === undefined || at.measuresDigest === undefined) return proof;
  try {
    const notReviewers = await pageMeasureNotReviewersOf(deps, task.workspaceId);
    if (notReviewers === undefined) return proof;
    const location = await workspaceKeys(deps, task.workspaceId);
    const kept = await readKeptPageMeasureReviews(deps, location.workspaceKey, { candidateDigest, measuresDigest: at.measuresDigest, policyId: at.policyId });
    return kept === undefined ? { ...proof, pageMeasureNotReviewers: notReviewers } : { ...proof, pageMeasureReviews: kept.verdicts, pageMeasureNotReviewers: notReviewers };
  } catch {
    return proof;
  }
}
