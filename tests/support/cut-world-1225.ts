// A world for the tests of the review pass (OP-CUT 1225): a store, a clock the reviewer's time and the claim's age both follow, and a scripted reviewer standing where the model is. No call is paid.
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { PROOF_RULES_VERSION, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { claimTextsOf, readKeptTestRules, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "./service-host.js";
import { promptRequirements } from "./test-review-replies.js";

export const taskId = "4f0a3c2e-7b1d-4e5f-9a8b-1c2d3e4f5a6b";
export const now = "2026-12-25T05:00:00.000Z";
export const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
export const SUITE = { id: "proposed-1", label: "The test suite passes", command: { cwd: "app", executable: "npm", args: ["run", "test"], timeoutSeconds: 600 } };
export const TEST_PATCH = ["@@ -0,0 +1,6 @@", "+import { recordNote } from \"../src/index.js\";", "+test(\"records the note\", async () => {", "+  await recordNote(clients, id, \"text\", queueUrl);", "+  assert.equal(await getNote(clients, id), \"text\");", "+});"].join("\n");
export const patched = [{ path: "test/notes.test.js", status: "added", patch: TEST_PATCH }, { path: "src/notes.js", status: "modified", patch: "@@ -1 +1,3 @@\n+async function recordNote() {}" }];
export const files = { files: [{ repository: "app", path: "src/notes.js", added: 12, removed: 0 }, { repository: "app", path: "test/notes.test.js", added: 6, removed: 0 }], complete: true };
export const stampedProof = (labels: readonly string[]) => ({ schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: labels.map((label, index) => ({ checkId: `readiness:${String(index)}`, label, granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" })) }) as never;
export const flatIds = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.id, ...flatIds(claim.children ?? [])]);
export const SUITE2 = { ...SUITE, id: "proposed-2", label: "The second suite passes", command: { ...SUITE.command, args: ["run", "test2"] } };
/** One check proving every claim, or two checks that prove the same claims (each is reviewed on its own). */
export function planOf(claims: PlanClaim[], checks = 1): PlanDocument {
  const suites = checks === 2 ? [SUITE, SUITE2] : [SUITE];
  return { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims, checks: { proposed: suites, proves: Object.fromEntries(suites.map((suite) => [suite.id, flatIds(claims)])), expectOnBase: Object.fromEntries(suites.map((suite) => [suite.id, "fail" as const])) } };
}
export const many = (count: number): PlanClaim[] => Array.from({ length: count }, (_unused, index) => ({ id: String(index + 1), text: `The note case ${String(index + 1)} is stored` }));
export function workflowOf(checks = 1): WorkflowSnapshot {
  const suites = checks === 2 ? [SUITE, SUITE2] : [SUITE];
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: suites },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: suites.map((suite) => ({ checkId: suite.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}

export const yes = (reason: string) => ({ pass: true, reason });
export const no = (reason: string) => ({ pass: false, reason });
export const PASSED = { checks: yes("asserts it"), failsForRightReason: yes("the function is new and the test asserts its result"), real: yes("real calls"), members: [], conditions: [] };
export const reply = (entries: readonly object[]): string => JSON.stringify({ answers: entries });

/** The world of one case: a store, a clock the reviewer's time and the claim's age both follow, and the scripted reviewer. */
export function world(reviewer: (prompt: string, call: number) => string | Promise<string>, count = 3, checks = 1, logs?: object[]) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  let clock = Date.parse(now);
  const plan = planOf(many(count), checks);
  const labels = checks === 2 ? [SUITE.label, SUITE2.label] : [SUITE.label];
  const baseRuns = Object.fromEntries((checks === 2 ? ["proposed-1", "proposed-2"] : ["proposed-1"]).map((id) => [id, "failed"]));
  const deps = {
    store, companyId: ORG, now: () => new Date(clock), log: (entry: object) => { logs?.push(entry); }, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined },
    tierReviewCall: async (input: { prompt: string }) => { prompts.push(input.prompt); return reviewer(input.prompt, prompts.length - 1); }, tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never;
  const review = (options: { endsAt?: number } = {}) => runTestReviews(deps, task, { workflow: workflowOf(checks), proof: { plan, planOnly: true, testProof: stampedProof(labels), checkBaseRuns: baseRuns } as unknown as ProofContext, read: files, files: patched, ...options });
  const kept = async () => readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest, PROOF_RULES_VERSION, claimTextsOf(plan));
  const results = async (): Promise<Record<string, string>> => Object.fromEntries(proofParts(workflowOf(checks), { plan, planOnly: true, testProof: stampedProof(labels), checkBaseRuns: baseRuns, testRules: await kept() } as unknown as ProofContext, files)!.table.rows.map((row) => [row.claimId, row.result]));
  const failures = async (): Promise<Record<string, string>> => Object.fromEntries(Object.entries((await kept())?.reviews ?? {}).filter(([key]) => key.startsWith("check:proposed-1#")).map(([key, outcome]) => [key.split("#claim:")[1]!, outcome?.ran === false ? outcome.failure : outcome?.verdict.checks.pass === false ? "ran-no" : "ran"]));
  return { store, review, prompts, results, failures, now: () => clock, advance: (ms: number) => { clock += ms; } };
}

export const passAll = (prompt: string): string => reply(promptRequirements(prompt).map((requirement) => ({ id: requirement.id, ...PASSED })));
export type W = ReturnType<typeof world>;
/** One pass of the review (fake timers on), then the clock moves past the claim's life. */
export const pass = async (w: W): Promise<string> => { const done = w.review(); await vi.advanceTimersByTimeAsync(500); const outcome = await done; w.advance(61_000); return outcome; };
