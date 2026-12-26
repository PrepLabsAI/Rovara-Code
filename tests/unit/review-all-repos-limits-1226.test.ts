// OP-ALLREPOS 1226 (independent review of d4c83daae): where the new rules end. How long a list that is not given holds the grown reviews and what clears it, a half row whose proof was written before the review rules, and an emptied branch
// whose base has moved on.
import { describe, expect, it } from "vitest";
import { FakeCodeHost, type FakeHostModel } from "@agentx/broker/fakes";
import type { ChangeRequestRef, CodeHost, HostScope } from "../../packages/contracts/src/index.js";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { requirementProofOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { runTierChecks } from "../../packages/broker/src/core/build-step/tier-checks.js";
import { growthOwedOf, type GrowthOwed } from "../../packages/broker/src/core/merge/grown-owed.js";
import { prepareMerge } from "../../packages/broker/src/core/merge/index.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { API, TWO, WEB, twoRepoWorld, type TwoRepoWorld } from "../support/all-repos-1226.js";
import { TASK_ID, mergeWorld, pressAsOwner } from "../support/merge-world.js";
import { keepTask } from "../support/review-owed-stored-1225.js";
import { HEAD, P } from "../support/review-owed-world-1225.js";

const BASE = "6".repeat(40);
type Fields = Record<string, unknown>;
const taskOf = async (w: TwoRepoWorld) => (await readTask(w.deps, w.task.taskId))!;

describe("a grown change while the host lists no file for the second repository", () => {
  /** Every minute for `minutes`, the tier pass; the list is given from minute `givenAt`. What is owed at the end. */
  async function after(minutes: number, givenAt: number, skippedSteps?: string[]): Promise<{ owed: GrowthOwed | undefined; asked: number }> {
    const w = await twoRepoWorld({ decide: () => JSON.stringify({ findings: [] }) });
    const host = (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Fields } }).codeHosts.require("code-host", "fake");
    const usual = host["changedFiles"] as (ref: unknown) => Promise<unknown>;
    let minute = 0;
    host["changedFiles"] = async (ref: unknown) => (JSON.stringify(ref).includes(`acme/${API}`) && minute < givenAt ? { files: [] } : usual(ref));
    host["commitParents"] = async () => [BASE];
    host["baseBranchHead"] = async () => BASE;
    host["tree"] = async (_ref: unknown, revision: string) => revision;
    const at = new Date(w.now()).toISOString();
    Object.assign(w.task.workflow as unknown as Fields, {
      reviewBase: [WEB, API].map((repositoryId) => ({ repositoryId, baseCommitSha: BASE, originalHeadSha: HEAD })),
      flow: { rulesVersion: 1, tier: { level: "standard", kinds: [], source: "diff", reasons: [], at, headSha: HEAD }, grewAfterBuild: { from: "small", to: "standard", at }, quickChecks: [], ...(skippedSteps === undefined ? {} : { skippedSteps }) },
    });
    await w.registerApi();
    for (; minute < minutes; minute += 1) { await runTierChecks(w.deps, await taskOf(w)); w.advance(60_000); }
    const { workflow } = await taskOf(w);
    return { owed: growthOwedOf(workflow, workflow!.pullRequests!.map((entry) => ({ repositoryId: entry.repositoryId, number: entry.number, headSha: entry.headSha!, state: "open" as const }))), asked: w.prompts.length };
  }

  it("given within 30 minutes: reviewed by itself, at the next of the waits (10 minutes, then 20)", async () => {
    expect(await after(12, 1)).toEqual({ owed: undefined, asked: 2 });
    expect(await after(32, 29)).toEqual({ owed: undefined, asked: 2 });
  });

  it("not given for 30 minutes: the person is told, with Retry; a list given later is not looked at until then", async () => {
    const { owed, asked } = await after(180, 31);
    expect(owed).toMatchObject({ state: "needs_you", retry: true });
    expect(asked).toBe(0);
  });

  // The lighter flow passes no level to the record of the stop, so a change that grew in it has no attempt, no end and no Retry: "Rovara is running the standard reviews" for good.
  it("a change that skipped planning steps and then grew ends the same way", async () => {
    expect((await after(180, Number.POSITIVE_INFINITY, ["plan_check"])).owed).toMatchObject({ state: "needs_you", retry: true });
  });
});

describe("a half row over a proof written before the review rules (no stamp)", () => {
  // The kept answers of the half are dropped to "no row at all". With no stamp on the proof, no row means the reading from before the rules: Proven with no review. A stale row is read as asked again (`readKeptRow`), and so must this one be.
  for (const ended of [false, true]) it(`${ended ? "merged" : "open"}: a requirement the kept review found not tested does not become Proven`, async () => {
    const weak = (prompt: string): string | undefined => (prompt.includes("addedText") ? undefined : JSON.stringify({ answers: ["1", "1.1", "1.2"].map((id) => ({ id, ...P("behaviour", false) })) }));
    const earlier = await twoRepoWorld({ decide: weak });
    await earlier.registerApi();
    for (let index = 0; index < 5; index += 1) await earlier.minute();
    const { repositories: _repositories, ...row } = (await earlier.store.get(verifiedFilesKey(earlier.workspace, TWO.digest)))! as Fields;
    void _repositories;
    const w = await twoRepoWorld();
    await w.store.put({ item: { ...row, files: (row["files"] as Array<{ repository: string }>).filter((file) => file.repository === WEB) } as never });
    await w.store.put({ item: (await earlier.store.get(testReviewsKey(earlier.workspace, TWO.digest)))! });
    await w.registerApi();
    const review = (w.deps as unknown as { designReview: { proofContext: () => Promise<{ testProof: Fields }> } }).designReview;
    const usual = review.proofContext;
    review.proofContext = async () => { const context = await usual(); const { proofRules: _stamp, ...testProof } = context.testProof; void _stamp; return { ...context, testProof }; };
    if (ended) w.ended("merged");
    await keepTask(w);
    const task = await taskOf(w);
    expect((await requirementProofOf(w.deps, task, task.workflow))?.proven).toBe(0);
    expect((await w.surfaces()).ready).toBe(false);
  });
});

describe("the merge gate over an emptied branch whose base moved on", () => {
  it("refuses until the branch holds the base as it is at the press; then it merges", async () => {
    const host = (model: FakeHostModel): CodeHost => {
      const fake = new FakeCodeHost(model);
      // The host truly lists nothing for the emptied pull request, whatever its base does.
      return Object.create(fake, { kind: { value: "github" }, changedFiles: { value: async (ref: ChangeRequestRef, page: number, scope: HostScope) => (ref.repository.url.endsWith("/jobs") ? { files: [] } : fake.changedFiles(ref, page, scope)) } }) as CodeHost;
    };
    const world = await mergeWorld({ codeHost: host, withoutTier: true, pullRequests: ["app", "jobs"].map((repositoryId, index) => ({ repositoryId, number: index + 1 })) });
    const jobs = world.prs[1]!;
    const bases = world.prs.map((pr) => pr.model.headOf("main"));
    const push = async (changes: Record<string, string | null>): Promise<void> => {
      jobs.head = jobs.model.commit(jobs.model.getChangeRequest(String(jobs.number)).sourceBranch, changes);
      jobs.model.setChecks(jobs.head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: "11" }]);
      jobs.model.addReview(String(jobs.number), { login: "priya", state: "APPROVED" });
      await world.seedTracking();
      for (const pr of world.prs) { const row = (await world.trackingOf(pr))!; await world.store.put({ item: { ...row, headSha: pr.head, approval: { ...(row["approval"] as object), commitId: pr.head } } as never }); }
    };
    const press = async (): Promise<string> => { try { return (await pressAsOwner(world.deps, await prepareMerge(world.deps, { taskId: TASK_ID, requestId: world.requestId() }))).status; } catch (error) { return (error as Error).message; } };
    await push({ "src/a.ts": null });
    await world.setWorkflow({
      flow: { rulesVersion: 1, tier: { level: "small", kinds: ["code_config"], source: "diff", reasons: [], at: "2026-11-09T10:00:00.000Z" } },
      candidate: createCandidateManifest(world.prs.map((pr, index) => ({ repositoryId: pr.repositoryId, commitSha: pr.head, treeSha: "9".repeat(40), baseCommitSha: bases[index]! }))),
    });
    jobs.model.commit("main", { "other.ts": "export {};\n" });
    expect(await press()).toContain("couldn't read the changed files");
    await push({ "other.ts": "export {};\n" });
    jobs.model.commit("main", { "more.ts": "export {};\n" });
    expect(await press()).toContain("couldn't read the changed files");
    await push({ "more.ts": "export {};\n" });
    expect(await press()).toBe("MERGED");
  });
});
