// BV9P review (REVIEW-BV9P-2295 F1): W9/D2's end of the owed reviews must also end the picture check, or the task leaves the review pass while a proven row is held "being checked" for good.
// Harness copied from test-review-followup-w9-1216 (E2E-C alarm 2 (W9), part b: a follow-up push left the test review "being reviewed" for good. The follow-up head had no PUBLISHED_DIFF (only the first publication kept one), the verify pass's own review was cut off
// (owed noted, nothing asked), and the merge sweep then answered "not_applicable" five times, counted each as a try, and stopped. Now:
//   - a missing diff is read from the host, and is never a try when it cannot be read;
//   - every owed review ends: past its looks or its time the sweep keeps a final "couldn't check" for it, so the requirement never reads "being reviewed" for good;
//   - a follow-up push keeps its diff, as the first publication does (`recordAppended` -> `recordPublishedDiff`).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, NOT_PROVEN_WHY_WORDS, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { claimReview, runTestReviews, testReviewClaimKey, testReviewsKey, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { VISION_REVIEW_ATTEMPTS_MAX, VISION_REVIEW_CHECK_ID, proofWithVisionAt, visionRequirementDigest, visionReviewsKey, visionReviewsState } from "../../packages/broker/src/core/build-step/vision-review.js";
import { TierReviewUnsupported } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { withVisionReads } from "../../packages/broker/src/core/proof/vision-lower.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";
import { descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_QUIET_MS, TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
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
/**
 * A third requirement a page check proves (PCV: the picture check asks only a row a picture can show and a read could change; a look row a person judges is never asked): its page check failed on the old code and passes on the
 * new, so it reads Proven and the picture check owes it a read.
 */
const PAGE_PLAN: PlanDocument = { ...PLAN, claims: [...PLAN.claims, { id: "3", text: "The status page shows the service name" }], pageChecks: [{ id: "pc1", route: "/status", proves: ["3"], expect: [{ kind: "visible", by: { text: "service name" } }] }] } as never;
const TEST_PATCH = ["@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);", "+});"].join("\n");
const patched = [{ path: "test/route.test.ts", status: "added", patch: TEST_PATCH }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
const files = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
const testProof = {
  schemaVersion: 1, candidateDigest: FOLLOW_UP.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
} as never;
const proof: ProofContext = { plan: PAGE_PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" }, pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] };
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

/** p1 is the OLD picture, p2 the NEW one: the new one looks as the look row asks. */
const VISION_AGREES = JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_wrong", reason: "wrong_colour", region: null }, { id: "p2", verdict: "looks_right", reason: "matches_requirement", region: null }] });

/** A sweep's world. `host`: the code host answers for the pull request at its head (else the project names no repository, so the host cannot be read). */
function world(options: { host?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const reads: string[] = [];
  const bodies: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  let clock = Date.parse(now);
  const vision: { pictures: "shown" | "none" | "fault"; calls: number; answer: () => Promise<string> } = { pictures: "shown", calls: 0, answer: async () => VISION_AGREES };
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
    tierReviewCall: async ({ prompt, purpose }: { prompt: string; purpose: string }) => {
      if (purpose === "vision_review") { vision.calls += 1; return await vision.answer(); }
      prompts.push(prompt); return reply(prompt);
    },
    tierReviewMeter: async () => true,
    browserEvidence: { linesOf: async () => [], picturesOf: async () => { if (vision.pictures === "fault") throw new Error("read failed"); return vision.pictures === "none" ? [] : [PICTURE]; }, pictureBytesOf: async () => jpeg(1280, 720) },
  };
  const task = { taskId, workspaceId: "ws-1", project: "fx-node", startingRevision: 1, title: "Add a status route", workflow: workflowOf() };
  return { deps: deps as never, task: task as never, store, prompts, reads, bodies, logs, vision, advance: (ms: number) => { clock += ms; } };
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
    // The next sweep asks the picture check (its own time is not past: review F2, it is never given up unasked at the test reviews' end) and it settles.
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.vision.calls).toBe(1);
    expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
    expect((await proofWithVisionAt(w.store, workspace, FOLLOW_UP.digest, proof))?.visionOwed).toBeUndefined();
    expect(w.prompts).toHaveLength(0);
  });
});

// ---- Review F2 (controller: option (a)): a row the proof holds for its picture check always has its task due, and the check always ends.

const LOOK = "3";
/** A proven row on the look requirement, as the table would carry it, to read the hold on (the table holds per requirement id). */
const provenLook = (): ProofRow => ({ claimId: LOOK, requirement: "The status page shows the service name", evidence: [], result: "proven", ruleVerdict: { result: "proven", reason: "page_proven" as never, kind: "page", provenBy: ["page"], words: "Proven", simulatedSignIn: false } });
/** What every surface reads for the code now (`descriptionInputsOf`, the same `proofWithVisionAt`): the rows still owed a picture check, and the proven look row as the table shows it. */
async function surfaces(w: ReturnType<typeof world>) {
  const read = (await descriptionInputsOf(w.deps, w.task, workflowOf(), FOLLOW_UP.digest)).proof;
  const owed = read?.visionOwed ?? [];
  return { owed, look: withVisionReads({ rows: [provenLook()], notTested: [] }, read?.visionReads, PAGE_PLAN, read?.visionOwed).rows[0]! };
}
/** The merge job's verify of the code (Lane R: it only puts the task on the pass's due list). How many times it did. */
async function mergeJob(w: ReturnType<typeof world>): Promise<number> {
  let due = 0;
  await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => { due += 1; } });
  return due;
}
/** The test reviews of the code settled by the publication's own verify, with the picture check NOT noted (`pictures`: how the browser pictures read meanwhile). Returns the workspace key. */
async function settledWithNothingNoted(w: ReturnType<typeof world>, pictures: "none" | "fault"): Promise<Awaited<ReturnType<typeof followUpCutOff>>> {
  w.vision.pictures = pictures;
  const workspace = await followUpCutOff(w);
  w.advance(TEST_REVIEW_QUIET_MS + 1);
  await verifyPublishedChanges(w.deps, w.task);
  if (pictures === "fault") {
    // OP-EVIDENCE-HOLD 1226: while the pictures cannot be READ nothing is asked and nothing ends (the proof is held); the reviews settle on the first pass that reads them (no picture taken: nothing for the check to note).
    expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest), "nothing is asked while an input cannot be read").not.toBe("settled");
    expect(w.prompts).toHaveLength(0);
    w.vision.pictures = "none";
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, w.task);
  }
  expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
  expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest), "nothing noted").toBe("none");
  return workspace;
}

describe("BV9P review F2: a held row always has its task due, and the picture check always ends", () => {
  // Kills: `reviewsStateOf` reading a code with nothing noted as "settled" (the task never due while its proven row is held, Merge refused for good: tasks in flight at the release).
  it("in flight at the release: settled test reviews and a held row are put on the pass, asked once, and end", async () => {
    const w = world({ host: true });
    await settledWithNothingNoted(w, "none");
    // The release: the proof now has the pictures, and the row is held.
    w.vision.pictures = "shown";
    const before = await surfaces(w);
    expect(before.owed).toEqual([LOOK]);
    expect(before.look).toMatchObject({ result: "passed", ruleVerdict: { reason: "picture_check_pending" } });
    expect(await mergeJob(w), "the held row puts the task on the pass's due list").toBe(1);
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("reviewed");
    expect(w.vision.calls).toBe(1);
    const after = await surfaces(w);
    expect(after.owed).toEqual([]);
    expect(after.look.result, "an agreeing read leaves the measurement: Proven").toBe("proven");
    expect(await mergeJob(w)).toBe(0);
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("settled");
    expect(w.vision.calls).toBe(1);
  });

  // Kills: the `testReviewGaveUp` early stops ("settled") leaving a check first owed after the end unasked.
  it("pictures unreadable while the reviews ended, then readable: the task is put back on the pass and the check ends", async () => {
    const w = world({ host: true });
    const workspace = await settledWithNothingNoted(w, "fault");
    await w.store.update({ key: verifiedFilesKey(workspace, FOLLOW_UP.digest), ops: [change.set("testReviewGaveUp", true)] });
    w.vision.pictures = "shown";
    expect((await surfaces(w)).owed).toEqual([LOOK]);
    expect(await mergeJob(w)).toBe(1);
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("reviewed");
    expect((await surfaces(w)).owed).toEqual([]);
    expect(await mergeJob(w)).toBe(0);
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("settled");
  });

  // Kills: a company with no vision model asked forever (the attempts not counted on this path).
  it("no vision model for the company: asked at most the attempts, then 'couldn't check', the hold ends and nothing is due", async () => {
    const w = world({ host: true });
    await settledWithNothingNoted(w, "none");
    w.vision.pictures = "shown";
    w.vision.answer = async () => { throw new TierReviewUnsupported(); };
    for (let pass = 0; pass < VISION_REVIEW_ATTEMPTS_MAX + 3; pass += 1) await reviewOwedTestsOfTask(w.deps, w.task, {});
    expect(w.vision.calls).toBe(VISION_REVIEW_ATTEMPTS_MAX);
    const after = await surfaces(w);
    expect(after.owed).toEqual([]);
    expect(after.look.result, "a check that could not run leaves the measurement").toBe("proven");
    expect(after.look.vision?.words).toContain("couldn't check");
    expect(await mergeJob(w)).toBe(0);
  });

  // Kills: a check that waits on every pass (another asker's claim) holding the row past its own time.
  it("a check that keeps waiting ends at its own time (from when it was first owed), as gave_up with no call", async () => {
    const w = world({ host: true });
    const workspace = await settledWithNothingNoted(w, "none");
    w.vision.pictures = "shown";
    const claim = testReviewClaimKey(workspace, FOLLOW_UP.digest, VISION_REVIEW_CHECK_ID);
    expect(await claimReview(w.deps, claim, "other-task")).toBeDefined();
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("waiting");
    expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("unsettled");
    w.advance(TEST_REVIEW_GIVE_UP_MS - 60_000);
    expect(await claimReview(w.deps, claim, "other-task"), "the other asker's claim went stale; it takes it again").toBeDefined();
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("waiting");
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    // Ended by its own time (a claim held for the code reads as an ask left unfinished, so the test reviews' end may be the path that ends it): either way, `gave_up` with no call.
    expect(["reviewed", "ended"]).toContain(await reviewOwedTestsOfTask(w.deps, w.task, {}));
    expect(w.vision.calls).toBe(0);
    const row = await w.store.get(visionReviewsKey(workspace, FOLLOW_UP.digest));
    expect((row?.["reads"] as Record<string, unknown>)[LOOK]).toEqual({ ran: false, failure: "gave_up" });
    expect((await surfaces(w)).owed).toEqual([]);
    expect(await mergeJob(w)).toBe(0);
  });

  // Kills: the picture check's own time not applied on its own path (a check that never gets the time to start, the test reviews settled, holding the row for good).
  it("test reviews settled, a check that never has time to start: it ends at its own time as gave_up, with no call", async () => {
    const w = world({ host: true });
    const workspace = await settledWithNothingNoted(w, "none");
    w.vision.pictures = "shown";
    const short = (): { endsAt: number } => ({ endsAt: Date.parse(now) });
    // Each pass is already at its end: nothing is started (Batch TR), the check stays owed and the task due.
    expect(await reviewOwedTestsOfTask(w.deps, w.task, short())).toBe("waiting");
    expect(await testReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
    expect(await mergeJob(w)).toBe(1);
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    expect(await reviewOwedTestsOfTask(w.deps, w.task, short())).toBe("reviewed");
    expect(w.vision.calls).toBe(0);
    const row = await w.store.get(visionReviewsKey(workspace, FOLLOW_UP.digest));
    expect((row?.["reads"] as Record<string, unknown>)[LOOK]).toEqual({ ran: false, failure: "gave_up" });
    expect((await surfaces(w)).owed).toEqual([]);
  });

  // Kills: the test reviews' end (timed from the verify) giving up a picture check first owed only now, unasked.
  it("the test reviews' end, long after the verify, still asks a picture check first owed now", async () => {
    const w = world();
    await followUpCutOff(w);
    w.vision.pictures = "shown";
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.logs.some((entry) => entry["event"] === "test_review.gave_up"), "the test reviews were ended").toBe(true);
    expect(w.vision.calls, "the picture check was asked, not given up").toBe(1);
    expect((await surfaces(w)).owed).toEqual([]);
  });

  // The invariant, over every state the code can be in once its test reviews are settled: whenever a surface holds a row, the merge job puts the task on the pass and the pass does not drop it; and within a bounded number of
  // passes nothing is held.
  it("over every state: a held row is never left with nothing due, and the hold ends within a few passes", async () => {
    const visionRows = ["none", "cut_short", "settled"] as const;
    for (const gaveUp of [false, true]) for (const earlier of ["none", "fault"] as const) for (const kept of visionRows) {
      const label = `${String(gaveUp)}/${earlier}/${kept}`;
      const w = world({ host: true });
      const workspace = await settledWithNothingNoted(w, earlier);
      if (gaveUp) await w.store.update({ key: verifiedFilesKey(workspace, FOLLOW_UP.digest), ops: [change.set("testReviewGaveUp", true)] });
      if (kept !== "none") {
        const outcome = kept === "settled" ? { ran: false, failure: "review_error" } : { ran: false, failure: "cut_short" };
        await w.store.put({ item: { ...visionReviewsKey(workspace, FOLLOW_UP.digest), entityType: "VISION_REVIEWS", candidateDigest: FOLLOW_UP.digest, reviewedAt: now, owedSince: now, reads: { [LOOK]: outcome }, asked: { [LOOK]: visionRequirementDigest("The status page looks tidy") }, attempts: { [LOOK]: 1 }, owed: { [LOOK]: visionRequirementDigest("The status page looks tidy") } } });
      }
      w.vision.pictures = "shown";
      let passes = 0;
      for (;;) {
        const { owed, look } = await surfaces(w);
        const held = look.result !== "proven";
        if (owed.length === 0) { expect(held, label).toBe(false); break; }
        expect(await mergeJob(w), `${label}: a held row puts the task on the due list`).toBe(1);
        const outcome = await reviewOwedTestsOfTask(w.deps, w.task, {});
        expect(outcome, `${label}: the pass never drops a task with a held row`).not.toBe("settled");
        passes += 1;
        expect(passes, `${label}: the hold ends within the attempts`).toBeLessThanOrEqual(VISION_REVIEW_ATTEMPTS_MAX);
      }
      expect(await mergeJob(w), label).toBe(0);
    }
  });
});

// REVIEW-PCV-2320: PCV made the proof alone decide whether a picture check keeps the task due (`reviewsStateOf` no longer falls back to the kept note). So a proof read that FAILS must still say "owed"
// (`reviewsOwedNow`), or a held row drops off the due list for good while the kept note still names it (the BV9W "every hold ends" invariant).
describe("PCV review: a proof read that fails keeps a held row's task due", () => {
  // Kills: `reviewsOwedNow` answering "not owed" when the proof cannot be read.
  it("the merge job cannot read the proof while a row is noted and held: the task is still put on the pass, and ends once the proof reads again", async () => {
    const w = world({ host: true });
    const workspace = await settledWithNothingNoted(w, "none");
    w.vision.pictures = "shown";
    // A pass notes the held row and is cut before it asks (another asker holds the claim): the note names it, nothing is read.
    const claim = testReviewClaimKey(workspace, FOLLOW_UP.digest, VISION_REVIEW_CHECK_ID);
    expect(await claimReview(w.deps, claim, "other-task")).toBeDefined();
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("waiting");
    expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("unsettled");
    await w.store.delete({ key: claim });
    // The proof every surface reads now fails (a seam of the description inputs throws).
    let failing = true;
    (w.deps as unknown as Record<string, unknown>)["secondReview"] = { prLines: () => { if (failing) throw new Error("read failed"); return []; } };
    await expect(descriptionInputsOf(w.deps, w.task, workflowOf(), FOLLOW_UP.digest)).rejects.toThrow();
    expect(await mergeJob(w), "a proof that cannot be read is owed: the task stays due").toBe(1);
    // Read again: the check is asked, settles, and nothing is due.
    failing = false;
    expect((await surfaces(w)).owed).toEqual([LOOK]);
    expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("reviewed");
    expect((await surfaces(w)).owed).toEqual([]);
    expect(await mergeJob(w)).toBe(0);
  });
});

// ---- OP-VISIONTEXT 1226 (beta, bv-01-fx #7): the picture check agreed and the task read "Ready to merge", while the pull request said "Not proven: the picture check hasn't finished" for good. The pass that asked the check read its
// answer onto the proof it had asked from, and that proof's "still owed" was only ever added to, never replaced.
describe("the pull request's text says what the picture check found, in the pass that asked it", () => {
  const PENDING = "the picture check hasn't finished";
  async function withRecord(w: ReturnType<typeof world>) {
    const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
    await w.store.put({ item: { ...pullRequestRecordKey(workspace, "fx-node", 49), entityType: "PULL_REQUEST", repositoryId: "fx-node", number: 49, body: "" } });
    await w.store.put({ item: { ...taskKey(taskId), entityType: "TASK", ...(w.task as Record<string, unknown>) } });
    return workspace;
  }
  const last = (w: ReturnType<typeof world>): string => w.bodies.at(-1) ?? "";

  it("the first verify asks the check and writes its answer, never that it is still running", async () => {
    const w = world({ host: true });
    const workspace = await withRecord(w);
    expect(await verifyPublishedChanges(w.deps, w.task)).toBe("verified");
    expect(w.vision.calls).toBe(1);
    expect(await visionReviewsState(w.deps, workspace, FOLLOW_UP.digest)).toBe("settled");
    expect(w.bodies).toHaveLength(1);
    expect(last(w)).toContain("The status page shows the service name");
    expect(last(w)).not.toContain(PENDING);
  });

  it("a check the new page fails is written as that, not as still running and not as proven", async () => {
    const w = world({ host: true });
    w.vision.answer = async () => JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_wrong", reason: "wrong_colour", region: null }, { id: "p2", verdict: "looks_wrong", reason: "wrong_colour", region: null }] });
    await withRecord(w);
    await verifyPublishedChanges(w.deps, w.task);
    expect(last(w)).not.toContain(PENDING);
    expect((await surfaces(w)).look).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
    expect(last(w)).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
  });

  it("a check that could not be asked yet (an outage) still reads as running: the hold is kept, not dropped", async () => {
    const w = world({ host: true });
    w.vision.answer = async () => { throw new Error("down"); };
    await withRecord(w);
    await verifyPublishedChanges(w.deps, w.task);
    expect((await surfaces(w)).owed).toEqual([LOOK]);
    expect(last(w)).toContain(PENDING);
  });

  it("reading the check again onto a proof already read equals reading it afresh, in every state", async () => {
    for (const state of ["owed", "agrees", "disagrees", "outage"] as const) {
      const w = world({ host: true });
      if (state === "outage") w.vision.answer = async () => { throw new Error("down"); };
      if (state === "disagrees") w.vision.answer = async () => VISION_AGREES.replace("looks_right", "looks_wrong");
      const workspace = await withRecord(w);
      const pictured: ProofContext = { ...proof, pictures: [PICTURE] };
      const first = await proofWithVisionAt(w.store, workspace, FOLLOW_UP.digest, pictured);
      expect(first?.visionOwed).toEqual([LOOK]);
      if (state !== "owed") await verifyPublishedChanges(w.deps, w.task);
      const fresh = await proofWithVisionAt(w.store, workspace, FOLLOW_UP.digest, pictured);
      const again = await proofWithVisionAt(w.store, workspace, FOLLOW_UP.digest, first);
      expect({ owed: again?.visionOwed, reads: again?.visionReads }, state).toEqual({ owed: fresh?.visionOwed, reads: fresh?.visionReads });
    }
  });
});
