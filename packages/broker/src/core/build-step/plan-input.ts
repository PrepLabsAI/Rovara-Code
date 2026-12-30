// Lane L10, the build step: the approved coding plan, read back and checked against the digest the approval recorded (Cloud's `approvedCodingPlan`). The structured plan reader is the
// public `loadWorkflowDocument` (it takes a read function, so it needs no object store of its own): a structured plan is given as its Markdown copy, a Markdown plan as it was saved.
import { WORKFLOW_PLAN_MAX_BYTES, agentXError, type LedgerRow, type ExpectedTestChange, type KeepRows, type PlanDocument, type PlanSetupChanges, type WorkflowSnapshot } from "@agentx/contracts";
import { loadWorkflowDocument, shortenMarkdown } from "../../developer/plan-document-reader.js";
import { planOwnerAnswers } from "../../developer/owner-answers-text.js";
import { loadPlanSelfCheck } from "../../developer/plan-self-check.js";
import { tidyFilePaths } from "../decisions/plan-facts.js";
import { pageChecksDigestOf, pageMeasuresDigestOf, signedInChecksDigestOf, signedInMeasuresDigestOf } from "../proof/page-checks-digest.js";
import { keepRowsOf } from "../proof/keep-rows.js";
import { planPageMeasuresOf, planSignedInMeasuresOf } from "../proof/proof-table.js";
import { completeLedger, plannedChecksOf } from "../proof/proof-ledger.js";
import type { ProofContext } from "../proof/proof-section.js";
import type { ArtifactReader, TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";

export interface ApprovedPlan {
  text: string;
  sha256: string;
  /** The plan's "Not changing" list (a structured plan only). */
  notChanging?: string[];
  /** The structured plan itself, with its claims and the checks that prove them (none for a Markdown plan, or a plan with no approval recorded for its digest). */
  structured?: PlanDocument;
  /** The existing tests the plan expects to change (a structured plan only; none when it lists none). */
  expectedTestChanges?: ExpectedTestChange[];
  /** The files the plan says it changes (`filesChanged`, tidied; a structured plan only; none when it names none). A test file listed here may gain new tests without that being "a test the plan did not mention". */
  plannedFiles?: string[];
  /** The plan's links from a requirement to its own tests (`provesTests`; a structured plan only): the coder is told these names (`withPlannedTestNames`). */
  provesTests?: Record<string, string[]>;
  /** The plan's requirements that keep behaviour, by the plan alone (`keep-rows.ts`; a structured plan that has some). */
  keepRows?: KeepRows;
  /** The owner's own request as the plan records it (its first "why" entry), for judging a test change when no plan was approved. A structured plan only. */
  request?: string;
  /**
   * L4-SC (DEC 254z c): the setup changes the plan proposes, present only when a person's APPROVE decision (the gate's, not a send-back or an automatic one) is recorded for exactly this plan's digest. Without that
   * record the list is left out, so a mock is never served from a plan nobody approved.
   */
  setupChanges?: PlanSetupChanges;
}

/** Reads a document by object key as text, at most `maxBytes` of it; undefined when it cannot be read. */
export function textReaderOf(artifacts: ArtifactReader | undefined): (objectKey: string, maxBytes: number) => Promise<string | undefined> {
  return async (objectKey, maxBytes) => {
    if (artifacts === undefined) return undefined;
    const bytes = await artifacts.get(objectKey, maxBytes);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  };
}

/** The plan's test names, from a structured plan that has them (`withPlannedTestNames`). */
function namedTestsOf(loaded: NonNullable<Awaited<ReturnType<typeof loadWorkflowDocument>>>): Pick<ApprovedPlan, "provesTests"> {
  return loaded.format === "structured" && loaded.plan.provesTests !== undefined ? { provesTests: loaded.plan.provesTests } : {};
}

/** The plan's requirements that keep behaviour, when it has some. */
function keepRowsIn(loaded: NonNullable<Awaited<ReturnType<typeof loadWorkflowDocument>>>): Pick<ApprovedPlan, "keepRows"> {
  const keepRows = loaded.format === "structured" ? keepRowsOf({ plan: loaded.plan }) : undefined;
  return keepRows === undefined || keepRows.ids.length === 0 ? {} : { keepRows };
}

/** The owner-approved coding plan. WORKSPACE_NOT_READY when it is missing or no longer matches its digest: coding never starts from a plan nobody approved. */
export async function approvedCodingPlan(artifacts: ArtifactReader | undefined, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions">): Promise<ApprovedPlan> {
  const plan = workflow.artifacts.filter((artifact) => artifact.type === "plan").at(-1);
  if (plan === undefined) throw agentXError("WORKSPACE_NOT_READY", "the approved coding plan is missing");
  // The coder is told the document's decisions are settled: with the owner's answers when the approval carried any, else with AgentX's recommended answer to each (a Markdown plan has none).
  const approval = [...workflow.decisions].reverse().find((decision) => decision.decision === "APPROVE" && decision.artifactDigest === plan.sha256 && (decision.source ?? "GATE") === "GATE");
  const answers = approval?.answerOverrides === undefined ? "recommended" as const : planOwnerAnswers(approval.answerOverrides, []);
  const loaded = await loadWorkflowDocument(textReaderOf(artifacts), plan, { answers });
  if (loaded === undefined) throw agentXError("WORKSPACE_NOT_READY", "the approved coding plan failed its digest check");
  return {
    text: loaded.markdown, sha256: plan.sha256, ...(loaded.format === "structured" ? { notChanging: loaded.plan.notChanging } : {}),
    // The plan the Proof table lists is the one a person approved for exactly this digest, never a draft or a replan that arrived after (the claims and their checks are the approver's).
    ...(loaded.format === "structured" && approval !== undefined ? { structured: loaded.plan } : {}),
    ...(loaded.format === "structured" && (loaded.plan.expectedTestChanges?.length ?? 0) > 0 ? { expectedTestChanges: loaded.plan.expectedTestChanges! } : {}),
    ...(loaded.format === "structured" && tidyFilePaths(loaded.plan.filesChanged ?? []).length > 0 ? { plannedFiles: tidyFilePaths(loaded.plan.filesChanged ?? []) } : {}),
    ...namedTestsOf(loaded), ...keepRowsIn(loaded),
    ...(loaded.format === "structured" && approval !== undefined && loaded.plan.setupChanges !== undefined && loaded.plan.setupChanges.length > 0 ? { setupChanges: loaded.plan.setupChanges } : {}),
  };
}

/** The files the approved plan says it changes (tidied), or none when the plan cannot be read or names none. Never throws. */
export async function approvedPlanFiles(deps: { artifacts?: ArtifactReader | undefined }, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions">): Promise<string[]> {
  const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  return plan?.plannedFiles ?? [];
}

/**
 * G1204-66: the input of the description's Proof table. The design review's context when the task had one (it holds the plan too); otherwise the approved structured plan alone, so a task with no design review (a Quick task)
 * still says which of the plan's requirements its checks proved, instead of "not matched to individual checks". A Markdown plan, or one with no claims, has no table to make: undefined.
 */
export function proofContextOf(fromDesign: ProofContext | undefined, plan: Pick<ApprovedPlan, "structured"> | undefined): ProofContext | undefined {
  if (fromDesign !== undefined) return fromDesign;
  const structured = plan?.structured;
  return structured === undefined || structured.claims.length === 0 ? undefined : { plan: structured, planOnly: true };
}

/** What the plan's dry run found for each proposed check on the unchanged code (`proofContextWithBaseRuns`); empty when none was recorded or it cannot be read. Never throws. */
export async function planBaseRunsOf(artifacts: ArtifactReader | undefined, workflow: Pick<WorkflowSnapshot, "artifacts">): Promise<NonNullable<ProofContext["checkBaseRuns"]>> {
  const plan = workflow.artifacts.filter((artifact) => artifact.type === "plan").at(-1);
  if (plan === undefined || artifacts === undefined) return {};
  try {
    const read = textReaderOf(artifacts);
    return { ...(await loadPlanSelfCheck((key) => read(key, 70_000), plan)).tried };
  } catch {
    return {};
  }
}

/** `proofContextOf` with what the plan's dry run found on the unchanged code: a reader that passed there (or could not run) is no proof of the change. */
export async function proofContextWithBaseRuns(artifacts: ArtifactReader | undefined, workflow: Pick<WorkflowSnapshot, "artifacts">, fromDesign: ProofContext | undefined, plan: Pick<ApprovedPlan, "structured"> | undefined, pageAssertions?: ProofContext["pageAssertions"], signedInRows?: ProofContext["signedInRows"], promptChecks?: ProofContext["promptChecks"], browserNotRun?: ProofContext["browserNotRun"], pictures?: ProofContext["pictures"], ledger?: ProofContext["ledger"], pageMeasureRun?: ProofContext["pageMeasureRun"], signedInMeasureRows?: ProofContext["signedInMeasureRows"], statePictures?: ProofContext["statePictures"]): Promise<ProofContext | undefined> {
  const base = proofContextOf(fromDesign, plan);
  if (base === undefined) return undefined;
  // Rung 2: the verdicts of the approved plan's page checks, as the browser evidence run kept them for exactly this code (none: the table says "could not check" for a requirement a page check was planned for).
  const context = { ...base, ...(pageAssertions === undefined ? {} : { pageAssertions }), ...(signedInRows === undefined ? {} : { signedInRows }), ...(promptChecks === undefined ? {} : { promptChecks }), ...(browserNotRun === undefined ? {} : { browserNotRun }), ...(pictures === undefined || pictures.length === 0 ? {} : { pictures }), ...(ledger === undefined ? {} : { ledger }),
    // BV (wiring item 6): the measure run kept for exactly this code and exactly the approved plan's measure checks (`pageMeasureRunOfTask`); none: every requirement a measure check was planned for reads "couldn't check".
    ...(pageMeasureRun === undefined ? {} : { pageMeasureRun }),
    // BVW2: the signed-in measure units' rows kept for exactly this code and exactly the approved plan's signed-in measure checks (`signedInMeasureRowsOfTask`); none: each reads "couldn't check".
    ...(signedInMeasureRows === undefined ? {} : { signedInMeasureRows }),
    // PCV: the pictures taken after each measure visit's steps (`statePicturesOfTask`), for the picture check only.
    ...(statePictures === undefined || statePictures.length === 0 ? {} : { statePictures }) };
  const checkBaseRuns = await planBaseRunsOf(artifacts, workflow);
  return Object.keys(checkBaseRuns).length === 0 ? context : { ...context, checkBaseRuns };
}

/**
 * The page assertion verdicts of the task's current code that answer the CURRENT approved plan's page checks (`browserEvidence.pageAssertionsOf`), or undefined when there are none, they were kept for other checks (a plan
 * approved again with changed checks on the same code) or the read fails. Never throws.
 */
export async function pageAssertionsOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string, plan: Pick<ApprovedPlan, "structured"> | undefined): Promise<ProofContext["pageAssertions"]> {
  const digest = pageChecksDigestOf(plan?.structured?.pageChecks);
  if (digest === undefined) return undefined;
  try { return await deps.browserEvidence?.pageAssertionsOf?.(task, candidateDigest, digest); } catch { return undefined; }
}

/** The fixed reason the browser run took no picture for the task's current code (`browserEvidence.notRunOf`), or undefined (it took some, says nothing, or the read fails). Never throws. */
export async function browserNotRunOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string): Promise<ProofContext["browserNotRun"]> {
  try { return await deps.browserEvidence?.notRunOf?.(task, candidateDigest); } catch { return undefined; }
}

/**
 * ONE-PROOF-PATH P1: the completed ledger of the approved plan's checks for the task's current code: one row per planned check (page, signed-in, AI behaviour), ran or could not run with a fixed reason. A check the kept ledger
 * has no row for reads "the run did not report this check"; with no ledger kept at all, "this worker didn't report which checks ran", or (an install that keeps no run evidence) "this install does not keep run evidence". Undefined when the
 * plan holds none of those checks. Never throws.
 */
export async function proofLedgerOfTask(deps: Pick<TaskFlowDeps, "browserEvidence" | "keepEvidence">, task: TaskRecord, candidateDigest: string, plan: Pick<ApprovedPlan, "structured"> | undefined): Promise<LedgerRow[] | undefined> {
  const planned = plannedChecksOf(plan?.structured);
  if (planned.length === 0) return undefined;
  let record;
  try { record = await deps.browserEvidence?.ledgerOf?.(task, candidateDigest); } catch { record = undefined; }
  return completeLedger(planned, record, { captureOff: deps.keepEvidence === undefined });
}

/**
 * The pictures of the task's current code as the proof record carries them (`browserEvidence.picturesOf`: one per page the browser run showed), or undefined (none, no seam, or the read fails). Never throws. The task page's Proof tab, the
 * pull request's rows and the counts all read these, so a picture the run took is shown wherever the proof is.
 */
export async function browserPicturesOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string): Promise<ProofContext["pictures"]> {
  try { return await deps.browserEvidence?.picturesOf?.(task, candidateDigest); } catch { return undefined; }
}

/** PCV: the pictures of the task's current code taken after each measure visit's steps (`browserEvidence.statePicturesOf`), or undefined (none, no seam, or the read fails). Never throws. */
export async function statePicturesOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string): Promise<ProofContext["statePictures"]> {
  try { return await deps.browserEvidence?.statePicturesOf?.(task, candidateDigest); } catch { return undefined; }
}

/**
 * BV (wiring item 6): the measure run of the task's current code that answers the CURRENT approved plan's measure checks (`browserEvidence.pageMeasureRunOf`: the pack's run only when the broker bound it to the digest of exactly
 * these checks and it was measured under the default policy), or undefined when there is none, it answers other checks, or the read fails. Never throws.
 */
export async function pageMeasureRunOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string, plan: Pick<ApprovedPlan, "structured"> | undefined): Promise<ProofContext["pageMeasureRun"]> {
  const digest = plan?.structured === undefined ? undefined : pageMeasuresDigestOf(planPageMeasuresOf(plan.structured));
  if (digest === undefined) return undefined;
  try { return await deps.browserEvidence?.pageMeasureRunOf?.(task, candidateDigest, digest); } catch { return undefined; }
}

/**
 * Rung 3: the signed-in units' rows of the task's current code that answer the CURRENT approved plan's signed-in checks (`browserEvidence.signedInRowsOf`), or undefined when there are none, they were kept for other signed-in checks or the read fails.
 * Never throws.
 */
export async function signedInRowsOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string, plan: Pick<ApprovedPlan, "structured"> | undefined): Promise<ProofContext["signedInRows"]> {
  const digest = signedInChecksDigestOf(plan?.structured?.signedInChecks);
  if (digest === undefined) return undefined;
  try { return await deps.browserEvidence?.signedInRowsOf?.(task, candidateDigest, digest); } catch { return undefined; }
}

/**
 * BVW2: the signed-in measure units' rows of the task's current code that answer the CURRENT approved plan's signed-in measure checks (`browserEvidence.signedInMeasureRowsOf`), or undefined when there are none, they were kept for other
 * checks or the read fails. Never throws.
 */
export async function signedInMeasureRowsOfTask(deps: Pick<TaskFlowDeps, "browserEvidence">, task: TaskRecord, candidateDigest: string, plan: Pick<ApprovedPlan, "structured"> | undefined): Promise<ProofContext["signedInMeasureRows"]> {
  const digest = plan?.structured === undefined ? undefined : signedInMeasuresDigestOf(planSignedInMeasuresOf(plan.structured));
  if (digest === undefined) return undefined;
  try { return await deps.browserEvidence?.signedInMeasureRowsOf?.(task, candidateDigest, digest); } catch { return undefined; }
}

/**
 * What the reviewers are shown of the plan the owner approved: its Markdown copy, cut to the plan limit, and the approved artifact's digest. A plan that is missing or no longer matches
 * its digest is not shown (the reviewers then judge the change without it) rather than holding the reviews back.
 */
export async function reviewPlanOf(artifacts: ArtifactReader | undefined, workflow: Pick<WorkflowSnapshot, "artifacts" | "decisions">): Promise<{ markdown: string; sha256: string } | undefined> {
  try {
    const approved = await approvedCodingPlan(artifacts, workflow);
    return { markdown: shortenMarkdown(approved.text, WORKFLOW_PLAN_MAX_BYTES), sha256: approved.sha256 };
  } catch (error) {
    if (error instanceof Error && (error as { code?: unknown }).code === "WORKSPACE_NOT_READY") return undefined;
    throw error;
  }
}
