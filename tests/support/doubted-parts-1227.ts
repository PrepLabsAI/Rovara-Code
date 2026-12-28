// Test support (OP-FIX-PROOFWORDS 1227): the proof parts of a page change with a doubted check beside a separate proof, built as tests/unit/proof/doubted-check-set-aside-1227.test.ts builds them.
import { randomUUID } from "node:crypto";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PROOF_RULES_VERSION, PageMeasureCheckSchema, testReviewKeyForRequirement, type PageMeasureReviewVerdict, type PlanClaim, type PlanDocument,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";

export const now = "2026-12-27T21:00:00.000Z";
export const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
/** The doubted check of every case: a second test run beside whatever proves the requirement. */
const DOUBTED = { id: "proposed-1", label: "the heading text test", command: { cwd: "app", executable: "vitest", args: ["run", "test/text.test.js", "--reporter=json", "--outputFile=a.json"], timeoutSeconds: 60 } };
const TEST = { id: "proposed-2", label: "the order tests", command: { cwd: "app", executable: "vitest", args: ["run", "test/orders.test.js", "--reporter=json", "--outputFile=b.json"], timeoutSeconds: 60 } };
const DOUBTED_TEST = "test/text.test.js::summary";
const GOOD_TEST = "test/orders.test.js::summary";
const policy = DEFAULT_PAGE_MEASURE_POLICY;
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const review = (pass: boolean, doubt?: boolean): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(pass), failsForRightReason: answer(true), real: answer(true), ...(doubt === undefined ? {} : { doubt: answer(doubt) }) } });
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);
type Doubt = NonNullable<NonNullable<WorkflowSnapshot["checkPolicy"]>["doubted"]>[number];

export interface Case {
  claims?: PlanClaim[];
  /** The doubted check in the plan: what it proves (default: every requirement); null leaves it out of the plan. */
  doubtedProves?: readonly string[] | null;
  /** The doubt itself (default: a cannot_prove on every requirement); null: nothing doubted it. */
  doubt?: Partial<Doubt> | null;
  doubtedReview?: boolean;
  /** The separate test: what it proves; absent, there is none. Its review per requirement: true, false or none kept. */
  testProves?: readonly string[];
  testReview?: Readonly<Record<string, boolean | undefined>> | boolean;
  testMeasured?: "failed_on_old" | "passed_on_old";
  /** The requirements measured in the browser, and the reviewer's word on them. */
  measured?: readonly string[];
  measureReview?: "agrees" | "disagrees" | "none";
  measureCanFail?: boolean;
  extra?: Partial<ProofContext>;
  results?: Readonly<Record<string, "PASS" | "FAILED">>;
}

export function partsOf(o: Case) {
  const claims = o.claims ?? [{ id: "1", text: "GET /orders/:id/summary returns the order's total." }];
  const ids = flat(claims).map((claim) => claim.id);
  const hasDoubted = o.doubtedProves !== null;
  const proposed = [...(hasDoubted ? [DOUBTED] : []), ...(o.testProves === undefined ? [] : [TEST])];
  const measures = (o.measured ?? []).map((id, index) => PageMeasureCheckSchema.parse({ id: `pm${index + 1}`, proves: [id], route: "/", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }] }));
  const plan = {
    schemaVersion: 1, title: "Orders", why: [{ text: "Callers need it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: {
      proposed, proves: { ...(hasDoubted ? { "proposed-1": [...(o.doubtedProves ?? ids)] } : {}), ...(o.testProves === undefined ? {} : { "proposed-2": [...o.testProves] }) },
      expectOnBase: Object.fromEntries(proposed.map((check) => [check.id, "fail"])),
    },
    provesTests: Object.fromEntries(ids.map((id) => [id, [...(hasDoubted && (o.doubtedProves ?? ids).includes(id) ? [DOUBTED_TEST] : []), ...(o.testProves?.includes(id) === true ? [GOOD_TEST] : [])]])),
    ...(measures.length === 0 ? {} : { pageMeasures: measures }),
  } as PlanDocument;
  const doubted: Doubt[] = o.doubt === null || !hasDoubted ? [] : [{ checkId: "proposed-1", label: DOUBTED.label, text: "It reads the page's text only.", type: "cannot_prove", claimIds: ids.slice(0, 20), ...o.doubt }];
  const reviewed = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: randomUUID(), ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...(Object.values(o.results ?? {}).includes("FAILED") ? { stage: "VERIFY", state: "RUNNING" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed, ...(doubted.length === 0 ? {} : { doubted }) },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: proposed.length === 0 ? [{ checkId: "lint", status: "PASS" }] : proposed.map((check) => ({ checkId: check.id, status: o.results?.[check.id] ?? "PASS" })) },
    reviews: [reviewed("CRITIC"), reviewed("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const items = proposed.map((check, index) => {
    const failedOnOld = check.id === "proposed-1" || (o.testMeasured ?? "failed_on_old") === "failed_on_old";
    return { checkId: `readiness:${index}`, label: check.label, granularity: "test", test: check.id === "proposed-1" ? DOUBTED_TEST : GOOD_TEST, verdict: failedOnOld ? "proves_change" : "does_not_prove", reason: failedOnOld ? "assertion_failed_on_old" : "passed_on_old" };
  });
  const testReviewOf = (id: string) => (typeof o.testReview === "object" ? o.testReview[id] : o.testReview ?? true);
  const reviews = Object.fromEntries(ids.flatMap((id) => {
    const own = o.testProves === undefined ? undefined : testReviewOf(id);
    return [...(hasDoubted ? [[testReviewKeyForRequirement("proposed-1", id), review(o.doubtedReview ?? true, false)]] : []), ...(own === undefined ? [] : [[testReviewKeyForRequirement("proposed-2", id), review(own)]])];
  })) as Record<string, TestReviewOutcome>;
  const patched = [DOUBTED_TEST, GOOD_TEST].map((name) => ({ path: name.split("::")[0]!, status: "modified", patch: "@@ -1 +1,2 @@\n+test(\"summary\", () => { assert.equal(summary(1).total, 30); });" }));
  const flag = (value: boolean) => ({ type: "flag" as const, value });
  const shown = (value: boolean) => ({ result: value ? "pass" as const : "fail" as const, reads: [flag(value), flag(value)] as const });
  const measureReviews: PageMeasureReviewVerdict[] = o.measureReview === "none" ? [] : measures.map((check, index) => ({ status: "reviewed" as const, claimId: o.measured![index]!, reviewerId: "page-check-review:x/y", policyId: policy.id, verdict: o.measureReview === "disagrees" ? "disagrees" : "agrees", checkIds: [check.id] }));
  const proof = {
    plan, planOnly: true, checkBaseRuns: Object.fromEntries(proposed.map((check) => [check.id, "failed"])),
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 2, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items },
    testRules: { reviews, testSources: testSourcesOf(patched) },
    ...(measures.length === 0 ? {} : {
      pageMeasureRun: { schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes: measures.map((check) => ({ id: `${check.id}.1`, viewport: { width: 1280, height: 720 }, before: shown(o.measureCanFail === false), after: shown(true) })) },
      pageMeasureReviews: measureReviews,
    }),
    ...o.extra,
  } as unknown as ProofContext;
  const files = { files: [{ repository: "app", path: "src/orders.js", added: 6, removed: 1 }, { repository: "app", path: "test/orders.test.js", added: 9, removed: 0 }, { repository: "app", path: "test/text.test.js", added: 9, removed: 0 }], complete: true };
  return proofParts(workflow, proof, files)!;
}
