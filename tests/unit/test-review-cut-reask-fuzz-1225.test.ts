import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { PROOF_RULES_VERSION, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import * as calls from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, REVIEWER_CALLS_PER_TASK_MAX, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { type TestReviewRunInput, meterOf, claimReview, releaseClaim, testReviewClaimKey, claimTextsOf, readKeptTestRules, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { kindReviewsOwed, runKindReviews } from "../../packages/broker/src/core/build-step/kind-review-run.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";
import { promptRequirements } from "../support/test-review-replies.js";
const taskId = "4f0a3c2e-7b1d-4e5f-9a8b-1c2d3e4f5a6b";
const now = "2026-12-14T05:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The test suite passes", command: { cwd: "app", executable: "npm", args: ["run", "test"], timeoutSeconds: 600 } };
const TEST_PATCH = ["@@ -0,0 +1,6 @@", "+import { recordNote } from \"../src/index.js\";", "+test(\"records the note\", async () => {", "+  await recordNote(clients, id, \"text\", queueUrl);", "+  assert.equal(await getNote(clients, id), \"text\");", "+});"].join("\n");
const patched = [{ path: "test/notes.test.js", status: "added", patch: TEST_PATCH }, { path: "src/notes.js", status: "modified", patch: "@@ -1 +1,3 @@\n+async function recordNote() {}" }];
const files = { files: [{ repository: "app", path: "src/notes.js", added: 12, removed: 0 }, { repository: "app", path: "test/notes.test.js", added: 6, removed: 0 }], complete: true };
const stampedProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" }],
} as never;

const flatIds = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.id, ...flatIds(claim.children ?? [])]);
function planOf(claims: PlanClaim[]): PlanDocument {
  return { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims, checks: { proposed: [SUITE], proves: { "proposed-1": flatIds(claims) }, expectOnBase: { "proposed-1": "fail" } } };
}
const many = (count: number): PlanClaim[] => Array.from({ length: count }, (_unused, index) => ({ id: String(index + 1), text: `The note case ${String(index + 1)} is stored` }));
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}

const yes = (reason: string) => ({ pass: true, reason });
const PASSED = { checks: yes("asserts it"), failsForRightReason: yes("the function is new and the test asserts its result"), real: yes("real calls"), members: [], conditions: [] };
type Reviewer = (prompt: string, call: number) => string;
const answerAll: Reviewer = (prompt) => JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, ...PASSED })) });



void answerAll;
// a tiny seeded generator, the same in both copies
const CASES = 120;
const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const hash = (text: string): number => { let h = 7; for (const c of text) h = (h * 31 + c.charCodeAt(0)) & 0x7fffffff; return h; };
const SUITE2 = { ...SUITE, id: "proposed-2", label: "The second suite passes", command: { ...SUITE.command, args: ["run", "test2"] } };
interface Case { a: number; b: number; k: number; pages: number; health: string[]; cut: number; always: boolean; lateB: boolean; seed: number; preTask?: number }
async function one(c: Case, LEGACY: boolean) {
  const store = new MemoryDocumentStore(); let pass = 0, live = 0;
  const A = many(c.a), B = many(c.b).map((x) => ({ ...x, id: `b${x.id}`, text: `${x.text} twice` })), K = Array.from({ length: c.k }, (_u, i) => ({ id: `k${i + 1}`, text: `Helper number ${i + 1} sits in one module`, kind: "detail" as const }));
  const plan = { ...planOf(A), claims: [...A, ...B, ...K], checks: { proposed: c.b > 0 ? [SUITE, SUITE2] : [SUITE], proves: { "proposed-1": A.map((x) => x.id), ...(c.b > 0 ? { "proposed-2": B.map((x) => x.id) } : {}) }, expectOnBase: { "proposed-1": "fail", "proposed-2": "fail" } } } as unknown as PlanDocument;
  const base = workflowOf() as unknown as Record<string, object>;
  const wf = { ...base, checkPolicy: { ...base["checkPolicy"], proposed: c.b > 0 ? [SUITE, SUITE2] : [SUITE] }, verification: { ...base["verification"], results: [{ checkId: "proposed-1", status: "PASS" }, ...(c.b > 0 ? [{ checkId: "proposed-2", status: "PASS" }] : [])] } } as unknown as WorkflowSnapshot;
  const item = (n: number, label: string) => ({ checkId: `readiness:${n}`, label, granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" });
  const pr = { plan, planOnly: true, testProof: { ...(stampedProof as object), items: [item(0, SUITE.label), ...(c.b > 0 ? [item(1, SUITE2.label)] : [])] }, checkBaseRuns: { "proposed-1": "failed", "proposed-2": "failed" } } as unknown as ProofContext;
  const bad = (id: string) => hash(`${c.seed}/${id}`) % 9 === 0;
  const health = async (): Promise<void> => {
    const h = c.health[pass] ?? "ok"; live += 1;
    try { if (h === "fail" || (h === "one" && live > 1) || (h === "two" && live > 2)) throw new Error("429"); if (h === "cap1" && live > 1) throw new calls.TierReviewCapError(); await new Promise((r) => { setTimeout(r, 8_000); }); } finally { live -= 1; }
  };
  const deps = { store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined },
    tierReviewCall: async (input: { prompt: string }) => {
      await health();
      if (input.prompt.includes("page call")) return "page";
      if (input.prompt.includes("Helper number")) { const ids = [...new Set([...input.prompt.matchAll(/"id":"(k[0-9]+)"/g)].map((m) => m[1]!))]; return JSON.stringify({ answers: ids.map((id) => ({ id, kind: "detail" })) }); }
      const ids = promptRequirements(input.prompt).map((r) => r.id);
      const block = ids[0]!.replace(/[0-9]+/, (n) => String(Math.floor((Number(n) - 1) / 10)));
      if ((ids.length > 5 || c.always || (ids.length <= 5 && pass === 0)) && (hash(`${c.seed}|${block}`) % 100) < c.cut) {
        if (LEGACY) return 'Partial: {"answers":[{"id":"1","checks":{"pass":true'; // the old final reading (words before the format are never asked again, since OP-RULES 1227 a half-written text with the format at its start is)
        throw new calls.TierReviewAnswerCut('{"answers":[{"id":"1","checks":{"pass":true');
      }
      return JSON.stringify({ answers: ids.map((id) => ({ id, ...PASSED, ...(bad(id) ? { checks: { pass: false, reason: "does not assert it" } } : {}) })) });
    }, tierReviewMeter: async () => true } as never;
  const task = { taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never;
  const ws = (await workspaceKeys(deps, "ws-1")).workspaceKey;
  if (c.preTask !== undefined) for (let i = 0; i < c.preTask; i += 1) await (await import("../../packages/broker/src/core/build-step/tier-review-budget.js")).reserveReviewerCall(deps, { taskId, head: `old-${Math.floor(i / 10)}` });
  let pagesLeft = c.pages, pageTries = 0;
  const token = c.lateB ? await claimReview(deps, testReviewClaimKey(ws, CODE.digest, "proposed-2"), taskId) : undefined;
  const input = { workflow: wf, proof: pr, read: files, files: patched } as unknown as TestReviewRunInput;
  for (; pass < 7; pass += 1) {
    let done = false;
    const go = (async () => {
      await runTestReviews(deps, task, { ...input, ...(pagesLeft > 0 || await kindReviewsOwed(deps, task, input) ? { othersOwed: true } : {}) }); await runKindReviews(deps, task, input);
      if (pagesLeft > 0 && pageTries < 3) { pageTries += 1; const got = await Promise.all(Array.from({ length: pagesLeft }, () => calls.callWithDeadline((x) => (deps as { tierReviewCall: calls.TierReviewCall }).tierReviewCall(x), { model: undefined, prompt: "page call", purpose: "code_review" }, 60_000, meterOf(deps, task, { model: undefined, sameModelAsChecked: false }, CODE.digest, 9)).then(() => 1, () => 0))); pagesLeft -= got.filter((x) => x === 1).length; }
      if (pass === 0 && token !== undefined) await releaseClaim(deps, testReviewClaimKey(ws, CODE.digest, "proposed-2"), token);
    })().then(() => { done = true; });
    while (!done) await vi.advanceTimersByTimeAsync(500);
    await go;
  }
  const rules = await readKeptTestRules(deps, ws, CODE.digest, PROOF_RULES_VERSION, claimTextsOf(plan));
  const rows = proofParts(wf, { ...pr, testRules: rules }, files)!.table.rows;
  const proven = rows.filter((r) => r.result === "proven").map((r) => r.claimId);
  const kinds = Object.entries(rules?.reviews ?? {}).filter(([key, o]) => key.includes("#kind") && o?.ran === true).length;
  const pk = reviewerCallsPk(ORG, taskId);
  return { proven: proven.length, falseProven: proven.filter(bad).length, kinds, pages: c.pages - pagesLeft, head: (await store.get({ pk, sk: `HEAD#test-review-${CODE.digest}` }))?.["count"], task: (await store.get({ pk, sk: "TASK" }))?.["count"] };
}
// OP-FIVE (1225): the permanent form of the review's fuzz. Each case is run twice with the same scripted reviewer: once where a cut answer comes back as the half-written text (what mainline does with it: malformed, final) and once
// where it is a cut answer (`TierReviewAnswerCut`). The plans mix one or two checks, kind reviews, stand-in page calls, a check whose claim is held by another asker for the first pass, answers cut at random, and passes where the provider
// is refused. "Worse" is fewer Proven, kind or page answers than the half-text run. Fixed seeds; the size keeps it quick.
it("a cut answer's re-ask never ends with less than mainline, never proves what the reviewer failed, and never passes the 16 or the 50", { timeout: 600_000 }, async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length) % xs.length]!;
  const worse: string[] = [];
  let better = 0;
  try {
    for (let i = 0; i < CASES; i += 1) {
      const r = rng(i * 7919 + 17); r(); r();
      const c: Case = { a: pick(r, [4, 9, 10, 15, 20, 28, 35, 40, 80]), b: pick(r, [0, 0, 6, 20, 40]), k: pick(r, [0, 0, 3, 12]), pages: pick(r, [0, 0, 1, 2]), health: [0, 1, 2, 3].map(() => pick(r, ["ok", "ok", "fail", "one", "two", "cap1"])), cut: pick(r, [15, 40, 100]), always: r() < 0.4, lateB: r() < 0.3, seed: i, ...(r() < 0.25 ? { preTask: 30 } : {}) };
      if (c.b === 0) c.lateB = false;
      const main = await one(c, true);
      const next = await one(c, false);
      expect(next.falseProven, JSON.stringify(c)).toBe(0);
      expect(Number(next.head), JSON.stringify(c)).toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX);
      expect(Number(next.task), JSON.stringify(c)).toBeLessThanOrEqual(REVIEWER_CALLS_PER_TASK_MAX);
      if (next.proven < main.proven || next.kinds < main.kinds || next.pages < main.pages) worse.push(JSON.stringify({ c, main, next }));
      else if (next.proven > main.proven) better += 1;
    }
  } finally { vi.useRealTimers(); }
  expect(worse).toEqual([]);
  expect(better, "the re-ask is used by some of the cases").toBeGreaterThan(0);
});
