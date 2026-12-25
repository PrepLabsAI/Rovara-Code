// Lane R (E2E-C r3, owner choice (a)): the reviews of Rovara's own tests in a pass of their own, on the REAL review path (`runTestReviews`: the real rule, the real reviewer prompt and kept row, the task's meter).
//   - The merge job never asks a review: on a code that may still owe one it puts the task on the pass's due list, and counts nothing (W9's looks and waits are the pass's).
//   - The pass asks the owed reviews (the same semantics as the sweep had: the publication's quiet time, the looks, W9/D2's final "couldn't check" at TEST_REVIEW_GIVE_UP_MS), keeps them, wakes the task's merge row, and lets
//     the row go once nothing is owed.
//   - A task is taken only with TEST_REVIEW_TASK_MIN_MS left; a code host's "slow down" stops the pass; one asker per review across two passes; each task has its own request allowance.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { change, HostRateLimitError, PROOF_RULES_VERSION, queryAll, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { readKeptTestRules, reviewCallEstimateMs, runTestReviews, TEST_REVIEW_ATTEMPTS_MAX, TEST_REVIEW_CALL_MIN_MS, TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_GAVE_UP, TEST_REVIEW_START_MIN_MS, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { addedNonTestTextOf, kindReviewRequirementsOf, runKindReviews } from "../../packages/broker/src/core/build-step/kind-review-run.js";
import { kindReviewPromptBytes } from "../../packages/broker/src/core/build-step/kind-review.js";
import { publishedDiffKey, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_QUIET_MS, TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { markTestReviewDue, runTestReviewPass, testReviewDueKey, TEST_REVIEW_PASS_MAX_MS, TEST_REVIEW_TASK_MAX_REQUESTS, TEST_REVIEW_TASK_MIN_MS, type TestReviewPassPorts } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { kindReviewKeyFor } from "../../packages/broker/src/core/proof/row-kind.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { ROVARA_CHECK_STALE_MS } from "../../packages/contracts/src/index.js";
import { ORG } from "../support/service-host.js";

const now = "2026-12-17T10:00:00.000Z";
const HEAD = "e".repeat(40);
const CODE = createCandidateManifest([{ repositoryId: "fx-node", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The new route test passes", command: { cwd: "fx-node", executable: "npx", args: ["vitest", "run", "test/route.test.ts"], timeoutSeconds: 120 } };
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Route", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "GET /status answers 200" }, { id: "2", text: "GET /status names the service" }],
  checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2"] }, expectOnBase: { "proposed-1": "fail" } },
};
const IDS = ["1", "2"];
const TEST_PATCH = ["@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+});"].join("\n");
const PATCHED = [{ path: "test/route.test.ts", status: "added", patch: TEST_PATCH }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
const files = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
const testProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
const proof: ProofContext = { plan: PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" } };
const pullRequest = { repositoryId: "fx-node", number: 49, url: "https://github.com/acme/fx-node/pull/49", headSha: HEAD, candidateDigest: CODE.digest, required: true, state: "OPEN" };
function workflowOf(taskId: string): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [pullRequest],
  });
}
const rowsOf = (taskId: string, context: ProofContext) => proofParts(workflowOf(taskId), context, files)!.table.rows;
const idOf = (n: number): string => `4f0c1d2e-3b4a-4c5d-8e6f-${String(n).padStart(12, "0")}`;

/**
 * A company's world: `tasks` tasks, each verified at its own code with its own workspace, the real reviewer (a reply per requirement) and a meter that counts. `host`: the code host answers for the pull request (else the project
 * names no repository and nothing can be read from the host).
 */
function world(options: { host?: boolean; tasks?: number; testPatch?: string } = {}) {
  const store = new MemoryDocumentStore();
  // Batch TR: the test file's patch can be given (a large one makes the reviewer's prompt as large as X11's on beta).
  const patched = options.testPatch === undefined ? PATCHED : [{ ...PATCHED[0]!, patch: options.testPatch }, PATCHED[1]!];
  const prompts: string[] = [];
  const metered: string[] = [];
  const reads: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let clock = Date.parse(now);
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
  const registry = createAdapterRegistry();
  let hostFails: Error | undefined;
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => { reads.push("pull"); return { state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }; },
    changedFiles: async () => { reads.push("files"); if (hostFails !== undefined) throw hostFails; return { files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })) }; },
    updateChangeRequest: async () => undefined,
  } as never);
  const definition = { repositories: [{ name: "fx-node", url: "https://github.com/acme/fx-node", host: { kind: "fake" } }] };
  const deps: Record<string, unknown> = {
    store, companyId: ORG, now: () => new Date(clock), log: (entry: Record<string, unknown>) => { logs.push(entry); },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => (options.host === true ? { definition } : undefined) },
    designReview: { proofContext: async () => proof },
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return reply(prompt); },
    tierReviewMeter: async (input: { taskId: string; purpose: string }) => { metered.push(input.taskId); return true; },
  };
  const ids = Array.from({ length: options.tasks ?? 1 }, (_, n) => idOf(n));
  const taskOf = (taskId: string, n: number) => ({ taskId, companyId: ORG, workspaceId: `ws-${String(n)}`, project: "fx-node", startingRevision: 1, title: "Add a status route", workflow: workflowOf(taskId) });
  const wakes: string[] = [];
  const pauses: number[] = [];
  const budgets: Array<{ requests: number; ms: number }> = [];
  let requests = 0;
  let pausedUntil: number | undefined;
  const ports = (endsAt = clock + TEST_REVIEW_PASS_MAX_MS, extra: Partial<TestReviewPassPorts> = {}): TestReviewPassPorts => ({
    flow: deps as never, paidStore: store, companyId: ORG, now: () => clock, endsAt, log: (entry) => { logs.push(entry); },
    readBudget: (limits) => { budgets.push(limits); return { beforeRequest: () => { requests += 1; }, stop: () => undefined }; },
    wake: async (taskId) => { wakes.push(taskId); }, pausedUntil: async () => pausedUntil, pause: async (until) => { pauses.push(until); pausedUntil = until; }, ...extra,
  });
  return {
    deps: deps as never, store, prompts, metered, reads, logs, ids, wakes, pauses, budgets, ports, patched,
    task: (n = 0) => taskOf(ids[n]!, n) as never,
    requests: () => requests,
    failHost: (error: Error | undefined) => { hostFails = error; },
    pauseUntil: (until: number | undefined) => { pausedUntil = until; },
    advance: (ms: number) => { clock += ms; },
    clock: () => clock,
    /** Every task verified (its files kept), its own pass having noted the reviews owed and asked none; `byPass`: verified by the merge job (`testReviewsByPass`). `diff`: the publication's diff is kept. */
    async verified(options: { byPass?: boolean; diff?: boolean; notYet?: boolean } = {}) {
      for (const [n, taskId] of ids.entries()) {
        const task = taskOf(taskId, n);
        await store.put({ item: { ...taskKey(taskId), ...task } as never });
        const workspace = (await workspaceKeys(deps as never, task.workspaceId)).workspaceKey;
        // `notYet`: published (its diff kept) but not verified yet: the first verify is still to come.
        if (options.notYet === true) { await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } }); continue; }
        await store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: new Date(clock).toISOString(), files: files.files, ...(options.byPass === true ? { testReviewsByPass: true } : {}) } });
        expect(await runTestReviews(deps as never, task as never, { workflow: task.workflow, proof, read: files, files: patched, endsAt: clock })).toBe("waiting");
        if (options.diff === true) await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
      }
    },
    workspace: async (n = 0) => (await workspaceKeys(deps as never, `ws-${String(n)}`)).workspaceKey,
  };
}
type World = ReturnType<typeof world>;
const dueRow = (w: World, n = 0) => w.store.get(testReviewDueKey(ORG, w.ids[n]!));
const verifiedRow = async (w: World, n = 0) => w.store.get(verifiedFilesKey(await w.workspace(n), CODE.digest));
const provenRows = async (w: World, n = 0) => rowsOf(w.ids[n]!, { ...proof, testRules: await readKeptTestRules(w.deps, await w.workspace(n), CODE.digest) }).map((row) => [row.claimId, row.result]);

describe("Lane R: the merge job never asks a review of Rovara's own test", () => {
  // Kills: the merge job still asking (or counting) the review in its own window (the root cause: deferred on almost every pass).
  it("a verified code that owes reviews: the job puts the task on the pass's list and asks nothing, counts nothing, on every visit and past the quiet time", async () => {
    const w = world({ host: true });
    await w.verified({ diff: true });
    const owed: string[] = [];
    for (const advance of [0, TEST_REVIEW_QUIET_MS + 1, 60_000, 60_000]) {
      w.advance(advance);
      expect(await verifyPublishedChanges(w.deps, w.task(), undefined, { paidStore: w.store, reviewsOwed: async () => { owed.push("owed"); await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock()); } })).toBe("already");
    }
    expect(w.prompts).toHaveLength(0);
    expect(owed).toHaveLength(4);
    expect(await dueRow(w)).toMatchObject({ entityType: "TEST_REVIEWS_DUE", companyId: ORG, taskId: w.ids[0], lastRunAt: 0 });
    const row = await verifiedRow(w);
    expect(row?.["testReviewSweeps"]).toBeUndefined();
    expect(row?.["testReviewWaits"]).toBeUndefined();
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("unsettled");
  });

  // Kills: the merge job's FIRST verify of a code still asking its reviews in the job's window (alarm 1's "in-pass review: test_review.waiting deferred 2"), and a code it verified left to the publication's quiet time.
  it("the first verify of a code: the merge job asks nothing, puts the task on the list and marks the code as the pass's; the publication's own verify still asks at once", async () => {
    const job = world({ host: true });
    await job.verified({ notYet: true });
    let owed = 0;
    expect(await verifyPublishedChanges(job.deps, job.task(), undefined, { paidStore: job.store, reviewsOwed: async () => { owed += 1; } })).toBe("verified");
    expect(job.prompts).toHaveLength(0);
    expect(owed).toBe(1);
    expect(await verifiedRow(job)).toMatchObject({ testReviewsByPass: true });
    // Positive control: the publication (no pass) asks the review in its own verify, and its code keeps the quiet time.
    const publication = world({ host: true });
    await publication.verified({ notYet: true });
    expect(await verifyPublishedChanges(publication.deps, publication.task())).toBe("verified");
    expect(publication.prompts).toHaveLength(1);
    expect((await verifiedRow(publication))?.["testReviewsByPass"]).toBeUndefined();
  });

  // Kills: a settled or ended code put on the list for ever (each look a wasted read for the pass).
  it("a code with every review kept, or ended, is not put on the list", async () => {
    for (const end of ["settled", "gave_up"] as const) {
      const w = world({ host: true });
      await w.verified({ diff: true });
      if (end === "settled") { w.advance(TEST_REVIEW_QUIET_MS + 1); await verifyPublishedChanges(w.deps, w.task()); expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled"); }
      // Ended for real (W9's time past, the publication's own sweep, no call): a mark alone over rows still "being reviewed" is a hold, and Issue 5 puts that on the list until it ends.
      else { w.advance(TEST_REVIEW_GIVE_UP_MS + 1); await verifyPublishedChanges(w.deps, w.task()); expect((await w.store.get(verifiedFilesKey(await w.workspace(), CODE.digest)))?.["testReviewGaveUp"], end).toBe(true); }
      const before = w.prompts.length;
      let owed = 0;
      await verifyPublishedChanges(w.deps, w.task(), undefined, { reviewsOwed: async () => { owed += 1; } });
      expect(owed, end).toBe(0);
      expect(w.prompts.length).toBe(before);
    }
  });
});

describe("Lane R: the review pass asks the owed reviews, as the sweep did", () => {
  // Kills: a pass that does not ask, does not keep, or does not wake the merge row (the card would wait for the row's next poll); and one that never lets the row go.
  it("asks and keeps every owed review (the requirements are Proven), on the task's own meter, wakes the merge row, and lets the row go once nothing is owed", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const first = await runTestReviewPass(w.ports());
    expect(first).toMatchObject({ due: 1, looked: 1, reviewed: 1, left: 0 });
    expect(w.prompts).toHaveLength(1);
    expect(w.metered).toEqual([w.ids[0]]);
    expect(w.wakes).toEqual([w.ids[0]]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
    // Kept in place after progress; the next pass finds nothing owed and lets it go, asking nothing more.
    expect(await dueRow(w)).toBeDefined();
    w.advance(60_000);
    expect(await runTestReviewPass(w.ports())).toMatchObject({ due: 1, looked: 1, reviewed: 0 });
    expect(await dueRow(w)).toBeUndefined();
    expect(w.prompts).toHaveLength(1);
    expect(w.wakes).toHaveLength(1);
  });

  // Kills: a merge-verified code made to wait the publication's quiet time (four minutes of "Checking" for nothing); and a publication-verified one asked twice (the quiet time is the publication's).
  it("the quiet time is the publication's only: a code the merge job verified is asked at once; one the publication verified is left to it for TEST_REVIEW_QUIET_MS", async () => {
    const byPass = world({ host: true });
    await byPass.verified({ byPass: true, diff: true });
    await markTestReviewDue(byPass.store, ORG, byPass.ids[0]!, byPass.clock());
    await runTestReviewPass(byPass.ports());
    expect(byPass.prompts).toHaveLength(1);
    const published = world({ host: true });
    await published.verified({ diff: true });
    await markTestReviewDue(published.store, ORG, published.ids[0]!, published.clock());
    await runTestReviewPass(published.ports());
    expect(published.prompts).toHaveLength(0);
    expect(published.wakes).toHaveLength(0);
    expect(await dueRow(published)).toMatchObject({ lastRunAt: published.clock() });
    published.advance(TEST_REVIEW_QUIET_MS + 1);
    await runTestReviewPass(published.ports());
    expect(published.prompts).toHaveLength(1);
  });

  // Kills: D2's end lost when the reviews moved (a requirement reading "being reviewed" until the Check's own four hours).
  it("D2/W9: no diff can be read and the reviews keep waiting: past TEST_REVIEW_GIVE_UP_MS the pass ends them as a final 'couldn't check', with no call, wakes the row and lets it go", async () => {
    const w = world();
    await w.verified({ byPass: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    for (let index = 0; index < TEST_REVIEW_SWEEPS_MAX + 2; index += 1) { w.advance(60_000); await runTestReviewPass(w.ports()); }
    expect((await verifiedRow(w))?.["testReviewSweeps"]).toBeUndefined();
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("unsettled");
    expect(w.wakes).toHaveLength(0);
    expect(TEST_REVIEW_GIVE_UP_MS).toBeLessThan(ROVARA_CHECK_STALE_MS);
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    await runTestReviewPass(w.ports());
    expect(w.prompts).toHaveLength(0);
    const kept = await readKeptTestRules(w.deps, await w.workspace(), CODE.digest);
    for (const id of IDS) expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", id)]).toEqual({ ran: false, failure: TEST_REVIEW_GAVE_UP });
    expect(rowsOf(w.ids[0]!, { ...proof, testRules: kept }).map((row) => row.ruleVerdict?.reason)).toEqual(IDS.map(() => "review_not_checked"));
    expect((await verifiedRow(w))?.["testReviewGaveUp"]).toBe(true);
    expect(w.wakes).toEqual([w.ids[0]]);
    await runTestReviewPass(w.ports());
    expect(await dueRow(w)).toBeUndefined();
  });

  // Freeze rule (TEST_REVIEW_TASK_MIN_MS is a time bound, tested over a grid): a task is taken only while its reads and a review's own least time are left, and a task taken always starts its review.
  it("takes a task exactly from TEST_REVIEW_TASK_MIN_MS left, and a task taken starts its review", async () => {
    expect(TEST_REVIEW_TASK_MIN_MS).toBeGreaterThan(TEST_REVIEW_START_MIN_MS);
    for (const left of [0, TEST_REVIEW_START_MIN_MS, TEST_REVIEW_TASK_MIN_MS - 1, TEST_REVIEW_TASK_MIN_MS, TEST_REVIEW_TASK_MIN_MS + 1, TEST_REVIEW_PASS_MAX_MS]) {
      const w = world({ host: true });
      await w.verified({ byPass: true, diff: true });
      await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
      const from = w.logs.length;
      const report = await runTestReviewPass(w.ports(w.clock() + left));
      const taken = left >= TEST_REVIEW_TASK_MIN_MS;
      expect(report, String(left)).toMatchObject({ looked: taken ? 1 : 0, left: taken ? 0 : 1 });
      expect(w.prompts, String(left)).toHaveLength(taken ? 1 : 0);
      // Never a task read only to put its review off.
      expect(w.logs.slice(from).filter((entry) => entry["event"] === "test_review.waiting"), String(left)).toEqual([]);
    }
  });

  // Kills: a pass that keeps asking the code host after it said "slow down", or that ignores a pause the merge sweep kept.
  it("a code host's 'slow down' stops the pass and is kept for every task; a kept pause starts nothing", async () => {
    const w = world({ host: true, tasks: 3 });
    await w.verified({ byPass: true });
    for (const id of w.ids) await markTestReviewDue(w.store, ORG, id, w.clock());
    w.failHost(new HostRateLimitError(w.clock() + 300_000));
    const report = await runTestReviewPass(w.ports());
    expect(report.paused).toBe(true);
    expect(w.pauses.length).toBeGreaterThan(0);
    expect(w.prompts).toHaveLength(0);
    for (const id of w.ids) expect(await w.store.get(testReviewDueKey(ORG, id))).toBeDefined();
    const looked = w.reads.length;
    w.failHost(undefined);
    expect(await runTestReviewPass(w.ports())).toMatchObject({ looked: 0, paused: true });
    expect(w.reads.length).toBe(looked);
  });

  // Kills: two passes (two function instances) paying twice for the same review.
  it("two passes at once over the same task ask its review once", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    await Promise.all([runTestReviewPass(w.ports()), runTestReviewPass(w.ports())]);
    expect(w.prompts).toHaveLength(1);
    expect(w.metered).toHaveLength(1);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
  });

  // Kills: tasks sharing one allowance (one task's reads cutting another's), or a task reading the host outside its allowance.
  it("several tasks at once, each with its own request allowance, all asked in one pass", async () => {
    const w = world({ host: true, tasks: 5 });
    await w.verified({ byPass: true });
    for (const id of w.ids) await markTestReviewDue(w.store, ORG, id, w.clock());
    expect(await runTestReviewPass(w.ports())).toMatchObject({ due: 5, looked: 5, reviewed: 5 });
    expect(w.prompts).toHaveLength(5);
    expect(new Set(w.wakes)).toEqual(new Set(w.ids));
    expect(w.budgets).toHaveLength(5);
    for (const budget of w.budgets) expect(budget.requests).toBe(TEST_REVIEW_TASK_MAX_REQUESTS);
    // No diff was kept: each task read its pull request's files within its allowance.
    expect(w.requests()).toBeGreaterThanOrEqual(5);
  });
});

describe("Lane R: the due list", () => {
  // Kills: a mark that resets a task's place (a task marked on every merge visit would never reach the front), and a look that takes a task off the list after the merge job put it back on (a new code would wait for the row's next visit).
  it("a mark keeps a task's place; a task marked during a look stays on the list", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, 1_000);
    await w.store.update({ key: testReviewDueKey(ORG, w.ids[0]!), ops: [change.set("lastRunAt", 5_000)] });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, 9_000);
    expect(await dueRow(w)).toMatchObject({ dueAt: 1_000, lastRunAt: 5_000, markedAt: 9_000 });
    // Settled: the next look lets the row go, unless the merge job marked it again while the look ran.
    await runTestReviewPass(w.ports());
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled");
    const remark = w.ports();
    const flow = w.deps as unknown as { store: MemoryDocumentStore };
    const get = flow.store.get.bind(flow.store);
    let marked = false;
    // The merge job marks the task right after the look read its task record.
    (flow.store as unknown as { get: typeof get }).get = async (key) => { const value = await get(key); if (!marked && key.sk === "META") { marked = true; await markTestReviewDue(w.store, ORG, w.ids[0]!, 99_000); } return value; };
    await runTestReviewPass(remark);
    (flow.store as unknown as { get: typeof get }).get = get;
    expect(await dueRow(w)).toMatchObject({ markedAt: 99_000 });
    await runTestReviewPass(w.ports());
    expect(await dueRow(w)).toBeUndefined();
  });
});

describe("Lane R review: the wake and the row are never lost", () => {
  // Kills: a card left on "Checking" until the merge row's next poll (up to its safety net) when the answers were kept by another asker (the publication's own verify) after the merge job put the task on the list.
  it("reviews another asker kept after the mark: the look finds them settled, wakes the merge row once, and lets the row go", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    // The publication's own verify keeps every answer (no pass end: it always starts its reviews).
    const task = w.task() as unknown as { workflow: WorkflowSnapshot };
    expect(await runTestReviews(w.deps, task as never, { workflow: task.workflow, proof, read: files, files: PATCHED })).toBe("reviewed");
    expect(await runTestReviewPass(w.ports())).toMatchObject({ due: 1, looked: 1, reviewed: 0 });
    expect(w.wakes).toEqual([w.ids[0]]);
    expect(await dueRow(w)).toBeUndefined();
    expect(w.prompts).toHaveLength(1);
  });

  // Kills: a pass that kept the answers but never woke the row (its wake failed, or it was cut before it) leaving the next look to let the row go without a wake.
  it("a wake that failed after the answers were kept is made by the next look", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    await runTestReviewPass(w.ports(undefined, { wake: async () => { throw new Error("store refused"); } }));
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
    expect(w.wakes).toEqual([]);
    w.advance(60_000);
    await runTestReviewPass(w.ports());
    expect(w.wakes).toEqual([w.ids[0]]);
    expect(await dueRow(w)).toBeUndefined();
    // Woken once for the kept answers: a later mark-free look wakes nothing more.
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock() - 1);
    await w.store.update({ key: testReviewDueKey(ORG, w.ids[0]!), ops: [change.set("wokeAt", w.clock())] });
    await runTestReviewPass(w.ports());
    expect(w.wakes).toEqual([w.ids[0]]);
  });

  // Kills: a task taken off the list because its record could not be read this pass (the pass's store allowance used up), so its reviews waited for the merge row's next visit to put it back.
  it("a task whose record cannot be read this pass stays on the list, and is asked by the next pass", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const store = (w.deps as unknown as { store: MemoryDocumentStore }).store;
    const get = store.get.bind(store);
    (store as unknown as { get: typeof get }).get = async (key) => { if (key.sk === "META") throw new Error("PassBudgetExhausted"); return await get(key); };
    await runTestReviewPass(w.ports());
    (store as unknown as { get: typeof get }).get = get;
    expect(await dueRow(w)).toBeDefined();
    expect(w.prompts).toHaveLength(0);
    await runTestReviewPass(w.ports());
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
  });

  // Kills: a look that asks (and bills, and wakes) for a task of another company that its list names.
  it("a task of another company on the list is never asked or woken; the row goes", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    const task = await w.store.get(taskKey(w.ids[0]!));
    await w.store.put({ item: { ...task!, companyId: `org_${"z".repeat(20)}` } });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    await runTestReviewPass(w.ports());
    expect(w.prompts).toHaveLength(0);
    expect(w.metered).toHaveLength(0);
    expect(w.wakes).toEqual([]);
    expect(await dueRow(w)).toBeUndefined();
  });
});

describe("Lane R review (L4): a review call the pass's time cannot hold is cancelled by the pass, never cut by the function", () => {
  afterEach(() => { vi.useRealTimers(); });
  /** A reviewer that is slower than any pass: it answers only when told to, and rejects when cancelled (what a model call does when its signal fires). */
  const slowReviewer = (w: World) => {
    const calls: Array<{ signal: AbortSignal; answer: (text: string) => void }> = [];
    (w.deps as unknown as { tierReviewCall: unknown }).tierReviewCall = ({ signal }: { signal: AbortSignal }) => new Promise<string>((resolve, reject) => {
      calls.push({ signal, answer: resolve });
      signal.addEventListener("abort", () => { reject(new Error("aborted")); });
    });
    return calls;
  };
  const advanceBoth = async (w: World, ms: number): Promise<void> => { w.advance(ms); await vi.advanceTimersByTimeAsync(ms); };
  /** One pass over a reviewer that never answers: it starts its call, the pass's time runs out, and the pass ends (the old code's uncancelled call is let finish too, so a failure is an assertion and not a hang). */
  const slowPass = async (w: World): Promise<void> => {
    const pass = runTestReviewPass(w.ports());
    await vi.advanceTimersByTimeAsync(1_000);
    await advanceBoth(w, TEST_REVIEW_PASS_MAX_MS);
    await vi.advanceTimersByTimeAsync(130_000);
    await pass;
  };
  const claimsOf = async (w: World): Promise<unknown[]> => await queryAll(w.store, { pk: (await w.workspace()).pk, sk: { op: "beginsWith", prefix: "TEST_REVIEW_CLAIM#" } });

  // Kills: a review call allowed its own 120 s inside its pass: the function's hard stop killed it before its answer was kept, the claim stayed until stale, and the review was paid for again five minutes later.
  it("a call slower than the pass is cancelled at the pass's remaining time less the commit margin, its claim is given back, and the review stays owed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const calls = slowReviewer(w);
    const pass = runTestReviewPass(w.ports());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(1);
    // Not yet: the call may take until the pass's end less the commit margin.
    await advanceBoth(w, TEST_REVIEW_PASS_MAX_MS - TEST_REVIEW_COMMIT_MARGIN_MS - 1_000 - 100);
    expect(calls[0]!.signal.aborted).toBe(false);
    await advanceBoth(w, 200);
    expect(calls[0]!.signal.aborted).toBe(true);
    // Let the old code (which never cancels) finish too, so a failure here is an assertion and not a hang.
    await vi.advanceTimersByTimeAsync(130_000);
    expect(await pass).toMatchObject({ due: 1, looked: 1 });
    // Cancelled cleanly inside the pass: its claim is given back, one call was metered, and the answer kept says why it is not an answer.
    expect(await claimsOf(w)).toHaveLength(0);
    expect(w.metered).toEqual([w.ids[0]]);
    const kept = await readKeptTestRules(w.deps, await w.workspace(), CODE.digest);
    for (const id of IDS) expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", id)]).toEqual({ ran: false, failure: "cut_short" });
    // Still owed, on the list, and never a Proven.
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("unsettled");
    expect(await dueRow(w)).toBeDefined();
    expect(await provenRows(w)).not.toContainEqual(expect.arrayContaining(["proven"]));
  });

  // Kills: a cancelled call that is asked again at once from a claim left behind (lost), or never asked again (final): the next pass, a minute later, asks it and keeps the answer; no more than one call per pass.
  it("the next pass asks it again at once (no claim left to go stale) and keeps the answer; the cancelled call and the retry are each metered once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const calls = slowReviewer(w);
    await slowPass(w);
    expect(calls).toHaveLength(1);
    // A minute later: a reviewer that answers.
    const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
    (w.deps as unknown as { tierReviewCall: unknown }).tierReviewCall = async ({ prompt }: { prompt: string }) => { w.prompts.push(prompt); return reply(prompt); };
    w.advance(60_000);
    expect(await runTestReviewPass(w.ports())).toMatchObject({ looked: 1, reviewed: 1 });
    expect(w.prompts).toHaveLength(1);
    expect(w.metered).toEqual([w.ids[0], w.ids[0]]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
    expect(w.wakes.length).toBeGreaterThan(0);
  });

  // Kills: a reviewer that is always too slow being asked and paid for every pass for ever (what the hard stop did, every five minutes): it is asked TEST_REVIEW_ATTEMPTS_MAX times, then it is a final "couldn't check".
  it("a reviewer that is always too slow is asked at most TEST_REVIEW_ATTEMPTS_MAX times, then the requirement is a final 'couldn't check' and the row goes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const calls = slowReviewer(w);
    for (let index = 0; index < TEST_REVIEW_ATTEMPTS_MAX + 2; index += 1) {
      await slowPass(w);
      w.advance(60_000);
    }
    expect(calls).toHaveLength(TEST_REVIEW_ATTEMPTS_MAX);
    expect(w.metered).toHaveLength(TEST_REVIEW_ATTEMPTS_MAX);
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled");
    expect(await claimsOf(w)).toHaveLength(0);
    expect(await dueRow(w)).toBeUndefined();
    expect(rowsOf(w.ids[0]!, { ...proof, testRules: await readKeptTestRules(w.deps, await w.workspace(), CODE.digest) }).map((row) => row.ruleVerdict?.reason)).toEqual(IDS.map(() => "review_not_checked"));
  });

  // Kills: a review started with no time left to ask it (read after the claim took the pass's time): it would be cancelled at once, billed, and counted as one of its attempts.
  it("a review whose time ran out before its call could start is not asked, not metered and not counted: the claim is given back and a later pass asks it", async () => {
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const put = w.store.put.bind(w.store);
    // Taking the claim takes the pass's time (a slow store): the call's own time is then under TEST_REVIEW_CALL_MIN_MS.
    (w.store as unknown as { put: typeof put }).put = async (input) => { const written = await put(input); if (String(input.item.sk).startsWith("TEST_REVIEW_CLAIM#")) w.advance(TEST_REVIEW_PASS_MAX_MS - TEST_REVIEW_COMMIT_MARGIN_MS - TEST_REVIEW_CALL_MIN_MS + 1); return written; };
    const report = await runTestReviewPass(w.ports(w.clock() + TEST_REVIEW_PASS_MAX_MS));
    (w.store as unknown as { put: typeof put }).put = put;
    expect(report).toMatchObject({ looked: 1, waiting: 1 });
    expect(w.prompts).toHaveLength(0);
    expect(w.metered).toHaveLength(0);
    expect(await claimsOf(w)).toHaveLength(0);
    expect(await readKeptTestRules(w.deps, await w.workspace(), CODE.digest)).toMatchObject({ reviews: {} });
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("unsettled");
    w.advance(60_000);
    await runTestReviewPass(w.ports());
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
  });
});

// Batch TR (E2E-C r16c7): a review call is started only when the pass's time left covers its estimate (from the prompt it would send); a review put off for time has the first claim at the start of the next pass.
describe("Batch TR: a review is started only when its call can finish", () => {
  afterEach(() => { vi.useRealTimers(); });
  /** A test patch large enough that the reviewer's prompt is about X11's on beta (26.4 KB). */
  const BIG_PATCH = [TEST_PATCH, ...Array.from({ length: 300 }, (_, n) => `+  expect(response.headers['x-check-${String(n).padStart(3, "0")}']).toBe('value ${String(n)}');`)].join("\n");
  /** The bytes of the prompt the reviewer is sent for this world's review, read from a twin world given all the time it needs (never from the code under test). */
  async function promptBytesOf(testPatch: string | undefined): Promise<number> {
    const twin = world({ host: true, ...(testPatch === undefined ? {} : { testPatch }) });
    await twin.verified({ byPass: true, diff: true });
    await markTestReviewDue(twin.store, ORG, twin.ids[0]!, twin.clock());
    await runTestReviewPass(twin.ports());
    expect(twin.prompts).toHaveLength(1);
    return Buffer.byteLength(twin.prompts[0]!);
  }

  it("a large review whose estimate the time left does not cover is not started (nothing asked, metered or claimed), is said to need time, and has the first claim; at a pass's start it is asked and kept", async () => {
    const bytes = await promptBytesOf(BIG_PATCH);
    // As large as X11's prompt on beta, and its estimate is more than the 13 to 15 s a 20 s pass left its call at the gateway.
    expect(bytes).toBeGreaterThan(25_000);
    const estimate = reviewCallEstimateMs(bytes);
    expect(estimate).toBeGreaterThan(20_000 - TEST_REVIEW_COMMIT_MARGIN_MS);
    const w = world({ host: true, testPatch: BIG_PATCH });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const from = w.logs.length;
    // One millisecond short of the estimate (the world's reads take no time).
    expect(await runTestReviewPass(w.ports(w.clock() + TEST_REVIEW_COMMIT_MARGIN_MS + estimate - 1))).toMatchObject({ looked: 1, waiting: 1, needTime: 1, reviewed: 0 });
    expect(w.prompts).toHaveLength(0);
    expect(w.metered).toHaveLength(0);
    expect(await queryAll(w.store, { pk: (await w.workspace()).pk, sk: { op: "beginsWith", prefix: "TEST_REVIEW_CLAIM#" } })).toHaveLength(0);
    expect(w.logs.slice(from).filter((entry) => entry["event"] === "test_review.waiting")).toMatchObject([{ deferred: 1 }]);
    expect(w.logs.slice(from).find((entry) => entry["event"] === "test_review.pass")).toMatchObject({ needTime: 1 });
    expect(await dueRow(w)).toMatchObject({ startFirst: true });
    expect(await provenRows(w)).not.toContainEqual(expect.arrayContaining(["proven"]));
    // The next pass, with exactly the estimate left for the call: asked once, kept, Proven; the first claim is given up.
    w.advance(60_000);
    expect(await runTestReviewPass(w.ports(w.clock() + TEST_REVIEW_COMMIT_MARGIN_MS + estimate))).toMatchObject({ looked: 1, reviewed: 1, needTime: 0 });
    expect(w.prompts.map((prompt) => Buffer.byteLength(prompt))).toEqual([bytes]);
    expect(w.metered).toEqual([w.ids[0]]);
    expect(await provenRows(w)).toEqual(IDS.map((id) => [id, "proven"]));
    expect((await dueRow(w))?.["startFirst"]).toBeUndefined();
  });

  it("the call keeps its own cap: the time left less the commit margin, not the estimate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const bytes = await promptBytesOf(undefined);
    const w = world({ host: true });
    await w.verified({ byPass: true, diff: true });
    await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
    const timeouts: number[] = [];
    const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
    // Records the delay of every timer the code asks for. Not a vi.spyOn: a spy made on the fake clock's setTimeout and restored by the suite's own restoreAllMocks puts the fake clock's function back as the global, and every later file in the worker then waits on a timer that never fires.
    const realSetTimeout = globalThis.setTimeout;
    const requested: number[] = [];
    globalThis.setTimeout = ((handler: () => void, delay?: number, ...args: unknown[]) => { requested.push(Number(delay)); return (realSetTimeout as (...all: unknown[]) => ReturnType<typeof setTimeout>)(handler, delay, ...args); }) as typeof setTimeout;
    (w.deps as unknown as { tierReviewCall: unknown }).tierReviewCall = async ({ prompt }: { prompt: string }) => { timeouts.push(...requested); w.prompts.push(prompt); return reply(prompt); };
    try {
      const left = TEST_REVIEW_PASS_MAX_MS;
      expect(await runTestReviewPass(w.ports(w.clock() + left))).toMatchObject({ reviewed: 1 });
      expect(reviewCallEstimateMs(bytes)).toBeLessThan(left - TEST_REVIEW_COMMIT_MARGIN_MS);
      expect(timeouts).toContain(left - TEST_REVIEW_COMMIT_MARGIN_MS);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it("a task with the first claim is taken first at the next pass, before tasks due earlier and never looked at; among several, the oldest due first", async () => {
    const order = async (flags: Record<number, number>): Promise<string[]> => {
      const w = world({ host: true, tasks: 8 });
      await w.verified({ byPass: true, diff: true });
      for (const [n, id] of w.ids.entries()) await markTestReviewDue(w.store, ORG, id, w.clock() + n);
      // `flags`: task index -> its dueAt, with the first claim and a look already made (behind every never-looked-at task by the old order).
      for (const [n, dueAt] of Object.entries(flags)) await w.store.update({ key: testReviewDueKey(ORG, w.ids[Number(n)]!), ops: [change.set("startFirst", true), change.set("lastRunAt", w.clock()), change.set("dueAt", dueAt)] });
      const read: string[] = [];
      const get = w.store.get.bind(w.store);
      (w.store as unknown as { get: typeof get }).get = async (key) => { const id = w.ids.find((candidate) => JSON.stringify(taskKey(candidate)) === JSON.stringify(key)); if (id !== undefined) read.push(String(w.ids.indexOf(id))); return await get(key); };
      await runTestReviewPass(w.ports());
      return read;
    };
    // Without a first claim, the 8th task (due last) is not among the six the pass takes at its start.
    expect((await order({})).slice(0, 6)).not.toContain("7");
    // With it, it is taken first; with two, the older due first.
    expect((await order({ 7: Date.parse(now) + 7 }))[0]).toBe("7");
    expect((await order({ 7: Date.parse(now) + 1, 6: Date.parse(now) + 5 })).slice(0, 2)).toEqual(["7", "6"]);
  });

  // TR2 (review of TR, P3): a review whose reads are slow on every pass is put off for time on every pass. D2's two hours end it too, test reviews and the kind review alike: before, the kind review was still put off for
  // time (and would have been asked, and paid) when the sweep ended the reviews, so the row stayed unsettled, the end was tried again every pass, and the card read "Checking" for good.
  // Kills: the kind review not given up (still put off for time, or asked) when the sweep ends the reviews; the give-up not applied to a row that defers for time.
  it("TR2: reads slow on every pass put the test and kind reviews off every pass; at TEST_REVIEW_GIVE_UP_MS both are ended as a final 'couldn't check', with no call, and the row goes", async () => {
    const claims = [...PLAN.claims, { id: "3", text: "The route handler lives in src/app.ts", kind: "detail" as const }];
    const kindProof: ProofContext = { ...proof, plan: { ...PLAN, claims } };
    for (const host of [true, false]) {
      const w = world({ host, testPatch: BIG_PATCH });
      await w.verified({ byPass: true, diff: host });
      // Every look's reads take 45 s of a 50 s pass (a slow code host): no review has time to start after them.
      (w.deps as unknown as { designReview: unknown }).designReview = { proofContext: async () => { w.advance(45_000); return kindProof; } };
      await markTestReviewDue(w.store, ORG, w.ids[0]!, w.clock());
      const keptSources = (await readKeptTestRules(w.deps, await w.workspace(), CODE.digest))!.testSources;
      expect(keptSources.length, String(host)).toBeGreaterThan(0);
      for (let index = 0; index < 20; index += 1) {
        w.advance(60_000);
        // With no diff to read (no host), the look finds nothing to show a reviewer: no try, and only the time bound ends it.
        expect(await runTestReviewPass(w.ports()), String(host)).toMatchObject({ looked: 1, reviewed: 0, waiting: host ? 1 : 0 });
      }
      expect(w.prompts, String(host)).toHaveLength(0);
      expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest), String(host)).toBe("unsettled");
      if (host) expect(await dueRow(w)).toMatchObject({ startFirst: true });
      w.advance(TEST_REVIEW_GIVE_UP_MS);
      await runTestReviewPass(w.ports());
      expect(w.prompts, String(host)).toHaveLength(0);
      expect(w.metered, String(host)).toHaveLength(0);
      const kept = await readKeptTestRules(w.deps, await w.workspace(), CODE.digest);
      for (const id of IDS) expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", id)], String(host)).toEqual({ ran: false, failure: TEST_REVIEW_GAVE_UP });
      expect(kept!.reviews[kindReviewKeyFor("3")], String(host)).toEqual({ ran: false, failure: TEST_REVIEW_GAVE_UP });
      // Ended with no diff to read, the row keeps the test text it had for this code.
      expect(kept!.testSources, String(host)).toEqual(keptSources);
      expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest), String(host)).toBe("settled");
      expect((await verifiedRow(w))?.["testReviewGaveUp"], String(host)).toBe(true);
      expect(w.wakes, String(host)).toEqual([w.ids[0]]);
      await runTestReviewPass(w.ports());
      expect(await dueRow(w), String(host)).toBeUndefined();
    }
  });

  it("the kind review is not started when its estimate is not covered, says it needs time, and is started with exactly its estimate left", async () => {
    const claims = [...PLAN.claims, { id: "3", text: "The route handler lives in src/app.ts", kind: "detail" as const }];
    const kindProof: ProofContext = { ...proof, plan: { ...PLAN, claims } };
    const run = async (leftMs: (estimate: number) => number) => {
      const w = world({ host: true });
      await w.verified({ byPass: true, diff: true });
      const task = w.task();
      const bytes = kindReviewPromptBytes({ requirements: kindReviewRequirementsOf(claims), addedText: addedNonTestTextOf(w.patched) })!;
      let needed = 0;
      const outcome = await runKindReviews(w.deps, task, { workflow: (task as { workflow: WorkflowSnapshot }).workflow, proof: kindProof, read: files, files: w.patched, endsAt: w.clock() + leftMs(reviewCallEstimateMs(bytes)), onNeedsTime: () => { needed += 1; } });
      return { outcome, needed, prompts: w.prompts.length };
    };
    expect(await run((estimate) => TEST_REVIEW_COMMIT_MARGIN_MS + estimate - 1)).toEqual({ outcome: "waiting", needed: 1, prompts: 0 });
    expect(await run((estimate) => TEST_REVIEW_COMMIT_MARGIN_MS + estimate)).toMatchObject({ needed: 0, prompts: 1 });
  });
});
