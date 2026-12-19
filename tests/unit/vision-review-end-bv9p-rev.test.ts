// BV9P review (REVIEW-BV9P-2295 F1): W9/D2's end of the owed reviews must also end the picture check, or the task leaves the review pass while a proven row is held "being checked" for good.
// Harness copied from test-review-followup-w9-1216 (E2E-C alarm 2 (W9), part b: a follow-up push left the test review "being reviewed" for good. The follow-up head had no PUBLISHED_DIFF (only the first publication kept one), the verify pass's own review was cut off
// (owed noted, nothing asked), and the merge sweep then answered "not_applicable" five times, counted each as a try, and stopped. Now:
//   - a missing diff is read from the host, and is never a try when it cannot be read;
//   - every owed review ends: past its looks or its time the sweep keeps a final "couldn't check" for it, so the requirement never reads "being reviewed" for good;
//   - a follow-up push keeps its diff, as the first publication does (`recordAppended` -> `recordPublishedDiff`).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { claimReview, runTestReviews, testReviewClaimKey, testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { VISION_REVIEW_CHECK_ID, proofWithVisionAt, visionReviewsState } from "../../packages/broker/src/core/build-step/vision-review.js";
import { publishedDiffKey, TEST_REVIEW_QUIET_MS, TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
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
/** A third requirement left to a person ("for you to judge", a look row): the picture check owes it a read. */
const PAGE_PLAN: PlanDocument = { ...PLAN, claims: [...PLAN.claims, { id: "3", text: "The status page looks tidy" }], noCheck: { "3": { kind: "appearance", reason: "how it looks" } } } as never;
const TEST_PATCH = ["@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+});"].join("\n");
const patched = [{ path: "test/route.test.ts", status: "added", patch: TEST_PATCH }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
const files = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
const testProof = {
  schemaVersion: 1, candidateDigest: FOLLOW_UP.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
const proof: ProofContext = { plan: PAGE_PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" } };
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
const PICTURE = { page: "/status", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } };
function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}

/** A sweep's world. `host`: the code host answers for the pull request at its head (else the project names no repository, so the host cannot be read). */
function world(options: { host?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const reads: string[] = [];
  const bodies: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let clock = Date.parse(now);
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, conditions: [] });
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
    browserEvidence: { linesOf: async () => [], picturesOf: async () => [PICTURE], pictureBytesOf: async () => jpeg(1280, 720) },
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
  expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof: { ...proof, plan: PLAN }, read: files, files: patched, endsAt: Date.parse(now) })).toBe("waiting");
  const row = await w.store.get(testReviewsKey(workspace, FOLLOW_UP.digest));
  expect(Object.keys(row!["owed"] as object).sort()).toEqual(IDS.map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
  expect(row!["reviews"]).toEqual({});
  expect(await w.store.get(publishedDiffKey(workspace, FOLLOW_UP.digest, "fx-node"))).toBeUndefined();
  return workspace;
}

describe("BV9P: the W9/D2 end of the owed reviews also ends the picture check", () => {
  // Kills: the end marked done (`testReviewGaveUp`) because the test reviews ended ("reviewed") while the picture check was left owed (its claim held by another asker): the task then left the review pass ("settled")
  // and the proven page row read "being checked" with Merge refused, for good.
  it("a picture check still owed after the end (its claim held elsewhere) keeps the task on the pass, and the next end settles it", async () => {
    const w = world();
    const workspace = await followUpCutOff(w);
    await w.store.update({ key: verifiedFilesKey(workspace, FOLLOW_UP.digest), ops: [change.set("testReviewSweeps", TEST_REVIEW_SWEEPS_MAX)] });
    await w.store.put({ item: { ...publishedDiffKey(workspace, FOLLOW_UP.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: FOLLOW_UP.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    // Another asker holds the picture check's claim for this code right now.
    expect(await claimReview(w.deps, testReviewClaimKey(workspace, FOLLOW_UP.digest, VISION_REVIEW_CHECK_ID), "other-task")).toBeDefined();
    await verifyPublishedChanges(w.deps, w.task);
    // The test reviews were ended ("reviewed"); the picture check could not be (another asker holds its claim).
    expect(w.logs.filter((entry) => entry["event"] === "test_review.gave_up").map((entry) => entry["outcome"])).toEqual(["reviewed"]);
    expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("unsettled");
    // Not done: the picture check is still owed, so the end is not marked and a later sweep ends it.
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewGaveUp"]).toBeUndefined();
    await w.store.delete({ key: testReviewClaimKey(workspace, FOLLOW_UP.digest, VISION_REVIEW_CHECK_ID) });
    await verifyPublishedChanges(w.deps, w.task);
    expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
    expect((await proofWithVisionAt(w.store, workspace, FOLLOW_UP.digest, proof))?.visionOwed).toBeUndefined();
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewGaveUp"]).toBe(true);
    expect(w.prompts).toHaveLength(0);
  });
});
