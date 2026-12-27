// OP-FIX-PROOFWORDS 1227 (item 4): a kept measure-check review is keyed on the prompt that asked it. Before, the row was keyed on the code, the checks (with the requirement's words) and the policy only, so a change of the review's own words kept every
// answer the old words gave, a wrong "disagrees" among them. Now a row carries the digest of its prompt; a row another prompt asked is no review (asked again where a task still owes it), and a row an earlier build wrote, which carries none, is kept as it
// was: nothing already kept is paid for again because of the key.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, PageMeasureCheckSchema, type PlanDocument } from "@agentx/contracts";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { PAGE_REVIEW_PROMPT_DIGEST, pageCheckReviewPrompt } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { pageMeasureOwedSince, runPageMeasureReviews } from "../../packages/broker/src/core/build-step/page-check-review-run.js";
import { pageMeasureReviewDigestOf, pageMeasureReviewsKey, readKeptPageMeasureReviews, withKeptPageMeasureReviews } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { planDocument } from "../support/plan-documents.js";
import { ORG } from "../support/service-host.js";

const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "e".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const now = "2026-12-27T21:00:00.000Z";
const CHECKS = [PageMeasureCheckSchema.parse({ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }] })];
const PLAN: PlanDocument = planDocument({ claims: [{ id: "1", text: "The orders page has a heading that says Orders." }], decisions: [], pageMeasures: CHECKS });
const flag = (value: boolean) => ({ type: "flag" as const, value });
const shown = (value: boolean) => ({ result: value ? "pass" as const : "fail" as const, reads: [flag(value), flag(value)] as const });
const RUN = { schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, before: shown(false), after: shown(true) }] };
const proof = { plan: PLAN, planOnly: true, pageMeasureRun: RUN } as unknown as ProofContext;
const OTHER_PROMPT = "f".repeat(64);

async function setup(reply: "agrees" | "disagrees" = "agrees") {
  const store = new MemoryDocumentStore();
  const calls: string[] = [];
  const task = { taskId: "4f0c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f", companyId: ORG, workspaceId: "ws-1", project: "app", startingRevision: 1, title: "Orders heading", workflow: { candidate: CODE } };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  let clock = Date.parse(now);
  const deps = {
    store, companyId: ORG, now: () => new Date(clock), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    tierReviewCall: async ({ prompt }: { prompt: string }) => { calls.push(prompt); return JSON.stringify({ answers: [{ id: "1", agrees: reply === "agrees", rule: reply === "agrees" ? 0 : 2, reason: "r" }] }); },
    tierReviewMeter: async () => true,
  } as never;
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  const key = pageMeasureReviewsKey(workspace, CODE.digest);
  const row = async () => (await store.get(key))!;
  /** A row an earlier asker kept: an agreement or a disagreement, under the prompt the test names (none: a row an earlier build wrote). */
  const plant = (verdict: "agrees" | "disagrees", promptDigest?: string, extra: Record<string, unknown> = {}) => store.put({ item: { ...key, entityType: "PAGE_MEASURE_REVIEWS", candidateDigest: CODE.digest, measuresDigest: pageMeasureReviewDigestOf(PLAN)!, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, ...(promptDigest === undefined ? {} : { promptDigest }), attempts: 1, owedSince: "2026-12-20T00:00:00.000Z", reviewedAt: "2026-12-20T00:00:00.000Z", verdicts: [{ status: "reviewed", claimId: "1", reviewerId: "page-check-review:test/reviewer", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, verdict, checkIds: ["pm1"] }], ...extra } });
  const run = (extra: Record<string, unknown> = {}) => runPageMeasureReviews(deps, task as never, { workflow: task.workflow, proof, ...extra });
  const at = { candidateDigest: CODE.digest, measuresDigest: pageMeasureReviewDigestOf(PLAN)!, policyId: DEFAULT_PAGE_MEASURE_POLICY.id };
  const read = (promptDigest: string | undefined) => readKeptPageMeasureReviews({ store }, workspace, { ...at, promptDigest });
  const proofRead = async () => (await withKeptPageMeasureReviews({ store, companyId: ORG }, task, task.workflow, proof, { measuresDigest: at.measuresDigest, policyId: at.policyId, promptDigest: PAGE_REVIEW_PROMPT_DIGEST }))?.pageMeasureReviews;
  return { store, calls, row, plant, run, read, proofRead, deps, task, workspace, advance: (ms: number) => { clock += ms; } };
}

describe("a kept measure-check review is keyed on the prompt that asked it", () => {
  it("a review the runner keeps carries the digest of the prompt, and is not asked again", async () => {
    const t = await setup();
    expect(await t.run()).toBe("reviewed");
    expect(t.calls).toHaveLength(1);
    expect(await t.row()).toMatchObject({ promptDigest: PAGE_REVIEW_PROMPT_DIGEST, verdicts: [{ status: "reviewed", verdict: "agrees" }] });
    expect(await t.run()).toBe("already");
    expect(t.calls).toHaveLength(1);
  });
  it("a verdict another prompt gave is no review: the proof does not read it, and the runner asks again and keeps the new answer", async () => {
    const t = await setup("agrees");
    await t.plant("disagrees", OTHER_PROMPT);
    expect(await t.read(PAGE_REVIEW_PROMPT_DIGEST)).toBeUndefined();
    expect(await t.proofRead()).toBeUndefined();
    expect(await t.run()).toBe("reviewed");
    expect(t.calls).toHaveLength(1);
    expect(await t.row()).toMatchObject({ promptDigest: PAGE_REVIEW_PROMPT_DIGEST, verdicts: [{ status: "reviewed", verdict: "agrees" }] });
    expect(await t.proofRead()).toMatchObject([{ status: "reviewed", verdict: "agrees" }]);
  });
  it("the same holds for an agreement another prompt gave (never read as the new prompt's)", async () => {
    const t = await setup("disagrees");
    await t.plant("agrees", OTHER_PROMPT);
    expect(await t.proofRead()).toBeUndefined();
    expect(await t.run()).toBe("reviewed");
    expect(await t.proofRead()).toMatchObject([{ status: "reviewed", verdict: "disagrees" }]);
  });
  it("COST FOR STORED TASKS: a row an earlier build kept (no digest) is read as it was and never asked again: no call, nothing written", async () => {
    const t = await setup("disagrees");
    await t.plant("agrees");
    const before = await t.row();
    expect(await t.read(PAGE_REVIEW_PROMPT_DIGEST)).toMatchObject({ verdicts: [{ verdict: "agrees" }] });
    expect(await t.proofRead()).toMatchObject([{ verdict: "agrees" }]);
    expect(await t.run()).toBe("already");
    expect(t.calls).toHaveLength(0);
    expect(await t.row()).toEqual(before);
  });
  it("a row asked for other checks or another policy is still no review (the old keys hold)", async () => {
    const t = await setup();
    await t.plant("agrees", PAGE_REVIEW_PROMPT_DIGEST, { measuresDigest: "0".repeat(64) });
    expect(await t.read(PAGE_REVIEW_PROMPT_DIGEST)).toBeUndefined();
    await t.plant("agrees", PAGE_REVIEW_PROMPT_DIGEST, { policyId: "another-policy" });
    expect(await t.read(PAGE_REVIEW_PROMPT_DIGEST)).toBeUndefined();
    await t.plant("agrees", PAGE_REVIEW_PROMPT_DIGEST);
    expect(await t.read(PAGE_REVIEW_PROMPT_DIGEST)).toMatchObject({ verdicts: [{ verdict: "agrees" }] });
  });
  it("a row another prompt asked is noted as owed again at once, so its own time runs and the hold always ends", async () => {
    const t = await setup();
    await t.plant("disagrees", OTHER_PROMPT);
    // No time to ask: the review waits, and the row is noted as owed now (verdicts of the other prompt gone, its owed time restarted).
    expect(await t.run({ endsAt: Date.parse(now) + 1_000 })).toBe("waiting");
    expect(t.calls).toHaveLength(0);
    const row = await t.row();
    expect(row).toMatchObject({ promptDigest: PAGE_REVIEW_PROMPT_DIGEST, verdicts: [], attempts: 0 });
    expect(row["owedSince"]).toBe(now);
    expect(await pageMeasureOwedSince(t.store, t.workspace, { workflow: t.task.workflow, proof })).toBe(Date.parse(now));
  });
  it("the digest is of the prompt's own words (no data, no boundary of a call)", () => {
    expect(PAGE_REVIEW_PROMPT_DIGEST).toMatch(/^[0-9a-f]{64}$/u);
    expect(pageCheckReviewPrompt([], "boundary")).toContain("independent reviewer of browser checks");
    expect(pageCheckReviewPrompt([], "boundary")).toBe(pageCheckReviewPrompt([], "boundary"));
  });
});
