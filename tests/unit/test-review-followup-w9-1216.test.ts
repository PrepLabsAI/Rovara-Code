// E2E-C alarm 2 (W9), part b: a follow-up push left the test review "being reviewed" for good. The follow-up head had no PUBLISHED_DIFF (only the first publication kept one), the verify pass's own review was cut off
// (owed noted, nothing asked), and the merge sweep then answered "not_applicable" five times, counted each as a try, and stopped. Now:
//   - a missing diff is read from the host, and is never a try when it cannot be read;
//   - every owed review ends: past its looks or its time the sweep keeps a final "couldn't check" for it, so the requirement never reads "being reviewed" for good;
//   - a follow-up push keeps its diff, as the first publication does (`recordAppended` -> `recordPublishedDiff`).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { readKeptTestRules, runTestReviews, TEST_REVIEW_GAVE_UP, testReviewsKey, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { publishedDiffKey, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_QUIET_MS, TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { ROVARA_CHECK_STALE_MS } from "../../packages/contracts/src/index.js";
import { ORG } from "../support/service-host.js";

const taskId = "4f0c1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f";
const now = "2026-12-16T20:08:00.000Z";
const HEAD = "e".repeat(40);
/** The follow-up code (the second round's candidate), on the pull request's new head. */
const FOLLOW_UP = createCandidateManifest([{ repositoryId: "fx-node", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The new route test passes", command: { cwd: "fx-node", executable: "npx", args: ["vitest", "run", "test/route.test.ts"], timeoutSeconds: 120 } };
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Route", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "GET /status answers 200" }, { id: "2", text: "GET /status names the service" }],
  checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2"] }, expectOnBase: { "proposed-1": "fail" } },
};
const IDS = ["1", "2"];
const TEST_PATCH = ["@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+});"].join("\n");
const patched = [{ path: "test/route.test.ts", status: "added", patch: TEST_PATCH }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
const files = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
const testProof = {
  schemaVersion: 1, candidateDigest: FOLLOW_UP.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
const proof: ProofContext = { plan: PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" } };
const pullRequest = { repositoryId: "fx-node", number: 49, url: "https://github.com/acme/fx-node/pull/49", headSha: HEAD, candidateDigest: FOLLOW_UP.digest, required: true, state: "OPEN" };
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: FOLLOW_UP.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: FOLLOW_UP,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: FOLLOW_UP.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [pullRequest],
  });
}
const rowsOf = (context: ProofContext) => proofParts(workflowOf(), context, files)!.table.rows;

/** A sweep's world. `host`: the code host answers for the pull request at its head (else the project names no repository, so the host cannot be read). */
function world(options: { host?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const reads: string[] = [];
  const bodies: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let clock = Date.parse(now);
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => { reads.push("pull"); return { state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }; },
    changedFiles: async () => { reads.push("files"); return { files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })) }; },
    updateChangeRequest: async (_ref: unknown, update: { body: string }) => { bodies.push(update.body); },
  } as never);
  const definition = { repositories: [{ name: "fx-node", url: "https://github.com/acme/fx-node", host: { kind: "fake" } }] };
  const deps: Record<string, unknown> = {
    store, companyId: ORG, now: () => new Date(clock), log: (entry: Record<string, unknown>) => { logs.push(entry); },
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => (options.host === true ? { definition } : undefined) },
    designReview: { proofContext: async () => proof },
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return reply(prompt); },
    tierReviewMeter: async () => true,
  };
  const task = { taskId, workspaceId: "ws-1", project: "fx-node", startingRevision: 1, title: "Add a status route", workflow: workflowOf() };
  return { deps: deps as never, task: task as never, store, prompts, reads, bodies, logs, advance: (ms: number) => { clock += ms; } };
}

/**
 * W9 as it happened: the follow-up head was verified (its files kept) and its own pass noted the reviews as owed but asked none (the pass was out of time), and no diff was kept for it. Returns the workspace key.
 */
async function followUpCutOff(w: ReturnType<typeof world>) {
  const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
  await w.store.put({ item: { ...verifiedFilesKey(workspace, FOLLOW_UP.digest), entityType: "VERIFIED_FILES", candidateDigest: FOLLOW_UP.digest, complete: true, verifiedAt: now, files: files.files } });
  expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched, endsAt: Date.parse(now) })).toBe("waiting");
  const row = await w.store.get(testReviewsKey(workspace, FOLLOW_UP.digest));
  expect(Object.keys(row!["owed"] as object).sort()).toEqual(IDS.map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
  expect(row!["reviews"]).toEqual({});
  expect(await w.store.get(publishedDiffKey(workspace, FOLLOW_UP.digest, "fx-node"))).toBeUndefined();
  return workspace;
}

describe("W9: a follow-up head's test review always finishes", () => {
  // Kills: a missing diff answered "not_applicable" and counted as a try (the review is given up having never been asked).
  it("no kept diff: the sweep reads the host's files, and the review is asked and kept (the requirements are Proven)", async () => {
    const w = world({ host: true });
    const workspace = await followUpCutOff(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    expect(await verifyPublishedChanges(w.deps, w.task)).toBe("already");
    expect(w.reads).toContain("files");
    expect(w.prompts).toHaveLength(1);
    expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
    const kept = await readKeptTestRules(w.deps, workspace, FOLLOW_UP.digest);
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => [row.claimId, row.result])).toEqual(IDS.map((id) => [id, "proven"]));
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewSweeps"]).toBeUndefined();
  });

  // Kills: a diff that cannot be read counted as a try; and a pending review with no final exit (W9: "being reviewed" for good).
  it("no kept diff and no host read: no look is spent, and past its time the sweep ends the review with a final, honest 'couldn't check'", async () => {
    const w = world();
    const workspace = await followUpCutOff(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    for (let index = 0; index < TEST_REVIEW_SWEEPS_MAX + 2; index += 1) await verifyPublishedChanges(w.deps, w.task);
    // Never a try: the review is still owed, not given up.
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewSweeps"]).toBeUndefined();
    expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("unsettled");
    expect(rowsOf({ ...proof, testRules: await readKeptTestRules(w.deps, workspace, FOLLOW_UP.digest) }).map((row) => row.ruleVerdict?.reason)).toEqual(IDS.map(() => "review_not_asked"));
    // Past its time (and before the Check's own four hours), the next sweep ends it.
    expect(TEST_REVIEW_GIVE_UP_MS).toBeLessThan(ROVARA_CHECK_STALE_MS);
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.prompts).toHaveLength(0);
    expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
    const kept = await readKeptTestRules(w.deps, workspace, FOLLOW_UP.digest);
    for (const id of IDS) expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", id)]).toEqual({ ran: false, failure: TEST_REVIEW_GAVE_UP });
    const rows = rowsOf({ ...proof, testRules: kept });
    expect(rows.map((row) => [row.ruleVerdict?.result, row.ruleVerdict?.reason, row.ruleVerdict?.words])).toEqual(IDS.map(() => ["could_not_check", "review_not_checked", "Couldn't check: Rovara's test could not be reviewed"]));
    // Final: it is ended once, and a later sweep reads nothing more.
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewGaveUp"]).toBe(true);
    const before = w.reads.length;
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.reads.length).toBe(before);
  });

  // Kills: the sweep's looks used up leaving the review owed for good (the old "stop" at TEST_REVIEW_SWEEPS_MAX).
  it("its looks used up: the next sweep ends every review still owed as a final 'couldn't check', with no call", async () => {
    const w = world();
    const workspace = await followUpCutOff(w);
    await w.store.update({ key: verifiedFilesKey(workspace, FOLLOW_UP.digest), ops: [change.set("testReviewSweeps", TEST_REVIEW_SWEEPS_MAX)] });
    await w.store.put({ item: { ...publishedDiffKey(workspace, FOLLOW_UP.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: FOLLOW_UP.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.prompts).toHaveLength(0);
    const kept = await readKeptTestRules(w.deps, workspace, FOLLOW_UP.digest);
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => row.ruleVerdict?.reason)).toEqual(IDS.map(() => "review_not_checked"));
    expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
  });

  // Kills: an end that keeps the final "couldn't check" but leaves the pull request's description saying the test is still being reviewed; and an end that runs (and rewrites) on every sweep.
  it("the end rewrites the pull request's description once, with the final words", async () => {
    const w = world({ host: true });
    const workspace = await followUpCutOff(w);
    await w.store.put({ item: { ...pullRequestRecordKey(workspace, "fx-node", 49), entityType: "PULL_REQUEST", workspaceId: "ws-1", repository: "fx-node", repositoryUrl: "https://github.com/acme/fx-node", number: 49, url: pullRequest.url, state: "open", headBranch: "rovara/x", baseBranch: "main", expectedHeadCommit: HEAD, title: "x", body: "", createdByOperationId: "op", updatedAt: now } });
    // Its looks used up: the next sweep ends the review (the host's files are read for it, as for any follow-up head with no kept diff).
    await w.store.update({ key: verifiedFilesKey(workspace, FOLLOW_UP.digest), ops: [change.set("testReviewSweeps", TEST_REVIEW_SWEEPS_MAX)] });
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.prompts).toHaveLength(0);
    expect(w.logs.filter((entry) => entry["event"] === "test_review.gave_up")).toEqual([expect.objectContaining({ outcome: "reviewed" })]);
    expect(w.bodies).toHaveLength(1);
    expect(w.bodies[0]).toContain("could not be reviewed");
    expect(w.bodies[0]).not.toContain("being reviewed");
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewGaveUp"]).toBe(true);
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.bodies).toHaveLength(1);
    expect(w.logs.filter((entry) => entry["event"] === "test_review.gave_up")).toHaveLength(1);
  });
});

// Freeze rule: TEST_REVIEW_GIVE_UP_MS is a time bound, so it is tested as one, not at a single cell. Over a grid of ages of the verified code (the host never readable, so no look is ever spent and only the time can end it):
// a sweep ends the owed reviews exactly when the age is at least the bound, the end is always final "couldn't check" (never proven, never a call), and the bound is below the Check's own limit, so the card never
// reaches "couldn't finish" while a requirement still reads "being reviewed".
describe("W9: the review's time bound, over every age", () => {
  const STEP = 15 * 60_000;
  const ages = [...Array.from({ length: Math.ceil(ROVARA_CHECK_STALE_MS / STEP) + 2 }, (_, index) => index * STEP), TEST_REVIEW_GIVE_UP_MS - 1, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_GIVE_UP_MS + 1].filter((age) => age > TEST_REVIEW_QUIET_MS);
  it("ends the reviews exactly from the bound on, below the Check's own limit", async () => {
    expect(TEST_REVIEW_GIVE_UP_MS).toBeGreaterThan(TEST_REVIEW_QUIET_MS);
    expect(TEST_REVIEW_GIVE_UP_MS).toBeLessThan(ROVARA_CHECK_STALE_MS);
    for (const age of ages) {
      const w = world();
      const workspace = await followUpCutOff(w);
      w.advance(age);
      await verifyPublishedChanges(w.deps, w.task);
      const ended = age >= TEST_REVIEW_GIVE_UP_MS;
      expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest), String(age)).toBe(ended ? "settled" : "unsettled");
      expect(w.prompts).toHaveLength(0);
      const reasons = rowsOf({ ...proof, testRules: await readKeptTestRules(w.deps, workspace, FOLLOW_UP.digest) }).map((row) => [row.ruleVerdict?.result, row.ruleVerdict?.reason]);
      expect(reasons, String(age)).toEqual(IDS.map(() => ["could_not_check", ended ? "review_not_checked" : "review_not_asked"]));
      expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewSweeps"]).toBeUndefined();
    }
  });
});
