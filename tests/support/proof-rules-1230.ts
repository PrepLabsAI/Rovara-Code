// One small task for the proof-rule tests of 2026-12-30: its plan, the checks' results and measurements, the reviews and the doubts, read by the real table (`proofParts`) exactly as every page reads it.
import { randomUUID } from "node:crypto";
import { PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type RequirementKind, type TestReviewOutcome } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { doubtedChecksOf } from "../../packages/broker/src/core/plan/own-check-points.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary, rowCountsAsProven } from "../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";
import { readKeptTestRules, runTestReviews, testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import type { ReplyFormat } from "../../packages/broker/src/core/build-step/review-reply-schemas.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { ORG } from "./service-host.js";
import { asKeptNow } from "./test-review-replies.js";

const now = "2026-12-30T12:00:00.000Z";
export const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
type Files = NonNullable<Parameters<typeof proofParts>[2]>;
type Policy = NonNullable<WorkflowSnapshot["checkPolicy"]>;
type Critique = NonNullable<WorkflowSnapshot["critique"]>;
type Point = Critique["critiques"][number]["points"][number];

export interface RuleCheck {
  id: string;
  command: { cwd?: string; executable: string; args: string[] };
  proves: readonly string[];
  expect?: "pass" | "fail";
  /** The worker's item for the whole check on the old code, or its items by test; default: the whole check passed there. null: none. */
  items?: ReadonlyArray<{ test?: string; verdict: string; reason: string }> | null;
  /** The control run; none when absent. */
  control?: Record<string, unknown> | undefined;
  /** The comparison of its untouched tests; default: compared, nothing weakened. null: not compared. */
  weakening?: { skippedBefore: number; skippedAfter: number; absentOnNewCount: number } | null;
  result?: "PASS" | "FAILED" | "UNKNOWN";
  testsRan?: number | undefined;
}
export interface RuleTask {
  claims: PlanClaim[];
  notChanging?: string[];
  checks: RuleCheck[];
  reviews: Readonly<Record<string, TestReviewOutcome>>;
  /** The change's test files, by path, with the text it added. */
  tests: Readonly<Record<string, string>>;
  /** Those of them that were there before the change. */
  edited?: readonly string[];
  doubted?: Policy["doubted"];
  trusted?: string[];
  /** The plan check's points, as it wrote them: recorded as the broker records them (`doubtedChecksOf`), unless `doubted` says how they were. */
  points?: Point[];
  /** The code the check results and the test proof are of, where that is not the task's current code. */
  resultsOf?: string;
  proofOf?: string;
}

const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
export const reviewOf = (pass: boolean, over: { kind?: RequirementKind; doubt?: boolean } = {}): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(pass), failsForRightReason: answer(true), real: answer(true), kind: over.kind ?? "keep", ...(over.doubt === undefined ? {} : { doubt: answer(over.doubt) }) } });
export const keyOf = (checkId: string, claimId: string): string => testReviewKeyForRequirement(checkId, claimId);
/** The control run of a check that ran `kept` old tests and nothing else. */
export const oldTestsOnly = (kept: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: Array.from({ length: kept }, (_, index) => `test/old.test.js::case ${String(index)}`), keptPassedCount: kept, controlPassedCount: kept, headPassedCount: kept, controlFailed: [], controlFailedCount: 0, regressedCount: 0, ...over,
});

const patchedOf = (task: RuleTask) => Object.entries(task.tests).map(([path, text]) => ({ path, status: "added", patch: `@@ -0,0 +1 @@\n+${text}` }));
export function ruleWorldOf(task: RuleTask): { workflow: WorkflowSnapshot; proof: ProofContext; files: Files } {
  const proposed = task.checks.map((check) => ({ id: check.id, label: `check ${check.id}`, command: { cwd: check.command.cwd ?? "app", executable: check.command.executable, args: check.command.args, timeoutSeconds: 60 } }));
  const plan = {
    schemaVersion: 1, title: "Split the pricing module", why: [{ text: "It is hard to read.", author: "Priya" }], notChanging: (task.notChanging ?? []).map((text) => ({ text })), risks: [], decisions: [], claims: task.claims,
    checks: { proposed, proves: Object.fromEntries(task.checks.map((check) => [check.id, [...check.proves]])), expectOnBase: Object.fromEntries(task.checks.map((check) => [check.id, check.expect ?? "pass"])) },
  } as unknown as PlanDocument;
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: task.resultsOf ?? CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const settled = task.checks.every((check) => (check.result ?? "PASS") === "PASS") && task.resultsOf === undefined;
  const checkPolicy = { required: [], optional: [], selectedOptionalIds: [], proposed, ...(task.trusted === undefined ? {} : { trustedDoubtedIds: task.trusted }) };
  const doubted = task.doubted ?? (task.points === undefined ? undefined : doubtedChecksOf({ checkPolicy } as unknown as WorkflowSnapshot, task.points));
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: randomUUID(), ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...(settled ? { stage: "PULL_REQUEST", state: "READY" } : { stage: "VERIFY", state: "RUNNING" }), candidate: CODE,
    checkPolicy: { ...checkPolicy, ...(doubted === undefined ? {} : { doubted }) },
    ...(task.points === undefined ? {} : { critique: { status: "done", revisions: 0, critiques: [{ verdict: "ok", points: task.points.map((point) => ({ ...point, severity: "note" })), model: { provider: "test", modelId: "test", company: "other" } }] } }),
    verification: { candidateDigest: task.resultsOf ?? CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: task.checks.map((check) => ({ checkId: check.id, status: check.result ?? "PASS", ...(check.testsRan === undefined ? {} : { testsRan: check.testsRan }) })) },
    ...(settled ? { reviews: [reviewed("CRITIC"), reviewed("SECURITY")] } : {}), flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const items = task.checks.flatMap((check, index) => (check.items === null ? [] : check.items ?? [{ verdict: "does_not_prove", reason: "passed_on_old" }]).map((item) => ({ checkId: `readiness:${String(index)}`, label: check.id, granularity: "test" in item && item.test !== undefined ? "test" : "check", ...item })));
  const patched = patchedOf(task);
  const proof = {
    plan, planOnly: true, checkBaseRuns: Object.fromEntries(task.checks.map((check) => [check.id, check.expect === "fail" ? "failed" : "passed"])),
    testProof: {
      schemaVersion: 1, candidateDigest: task.proofOf ?? CODE.digest, status: "checked", note: "completed", changedTests: { added: patched.length, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items,
      controlRuns: task.checks.flatMap((check, index) => (check.control === undefined ? [] : [{ checkId: `readiness:${String(index)}`, ...check.control }])),
      weakening: task.checks.flatMap((check, index) => (check.weakening === null ? [] : [{ checkId: `readiness:${String(index)}`, absentOnNew: [], ...(check.weakening ?? { skippedBefore: 0, skippedAfter: 0, absentOnNewCount: 0 }) }])),
    },
    testRules: { reviews: asKeptNow({ ...task.reviews }), testSources: testSourcesOf(patched) },
  } as unknown as ProofContext;
  const files: Files = { files: [{ repository: "app", path: "src/pricing.js", added: 6, removed: 1 }, ...patched.map(({ path }) => ({ repository: "app", path, added: 1, removed: 0, ...(task.edited?.includes(path) === true ? {} : { fileAdded: true as const }) }))], complete: true };
  return { workflow, proof, files };
}
export const ruleRowsOf = (task: RuleTask): ProofRow[] => { const { workflow, proof, files } = ruleWorldOf(task); return proofParts(workflow, proof, files)!.table.rows; };
/** The items of "Not changing" the record says were checked, and how many of them failed. */
export const notChangingIn = (task: RuleTask) => { const { workflow, proof, files } = ruleWorldOf(task); return proofParts(workflow, proof, files)!.notChanging; };
/** Each requirement and whether every page counts it as Proven. */
export const provenOf = (task: RuleTask): Record<string, boolean> => Object.fromEntries(ruleRowsOf(task).map((row) => [row.claimId, rowCountsAsProven(row)]));
/** The labels the proof record credits each requirement with. */
export const creditedIn = (task: RuleTask): Record<string, string[]> => { const { workflow, proof, files } = ruleWorldOf(task); const { table } = proofParts(workflow, proof, files)!; return Object.fromEntries(buildProofSummary({ table, checkResults: task.checks.map((check) => ({ checkId: check.id, label: `check ${check.id}`, status: "PASS" as const })), pictures: [] }).requirements.map((entry) => [entry.id, entry.evidence.map((item) => item.label)])); };

/** What a reviewer is shown of one requirement. */
export interface ShownRequirement { id: string; text: string; planCheckDoubt?: string; planCheckDoubts?: Array<{ n: number; text: string }> }
/** One check's review as it was sent: its requirements and the reply format asked for. */
export interface SentReview { requirements: ShownRequirement[]; format: ReplyFormat | undefined }
/** The three questions passed, for a requirement to keep. */
export const PASSES = { checks: answer(true), failsForRightReason: answer(true), real: answer(true), kind: "keep", conditions: [], members: [] };
/**
 * Runs the REAL asker for a task none of whose reviews is kept yet: `reply` answers each requirement as the reviewer is shown it (with the old tests it is judged on, for a check that ran only those). Gives back what was sent, and the task with the answers kept.
 */
export async function askedIn(task: RuleTask, reply: (shown: ShownRequirement, oldTests: readonly string[]) => Record<string, unknown>): Promise<{ sent: SentReview[]; task: RuleTask }> {
  const { workflow, proof, files } = ruleWorldOf(task);
  const sent: SentReview[] = [];
  const deps = {
    store: new MemoryDocumentStore(), companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined }, tierReviewMeter: async () => true,
    tierReviewCall: async ({ prompt, format }: { prompt: string; format?: ReplyFormat }) => {
      const lines = prompt.split("\n");
      const { requirements, results } = JSON.parse(lines[lines.findIndex((line) => line.startsWith("--- BEGIN UNTRUSTED DATA")) + 1]!) as { requirements: ShownRequirement[]; results: { keptTests?: string[] } };
      sent.push({ requirements, format });
      return JSON.stringify({ answers: requirements.map((shown) => ({ id: shown.id, ...PASSES, ...reply(shown, results.keptTests ?? []) })) });
    },
  } as never;
  await runTestReviews(deps, { taskId: workflow.taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never, { workflow, proof: { ...proof, testRules: undefined }, read: files, files: patchedOf(task) });
  const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
  return { sent, task: { ...task, reviews: Object.fromEntries(Object.entries(kept?.reviews ?? {}).flatMap(([key, outcome]) => (outcome === undefined ? [] : [[key, outcome]]))) } };
}
