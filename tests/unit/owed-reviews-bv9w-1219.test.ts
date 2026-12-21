// BV9W (review BVW F1, the BV9P F2 shape for both kinds): the reviews owed beside the test reviews, the independent review of the plan's measure checks and the picture check, share one mechanism (`owed-reviews.ts`):
//   - a row a surface holds on one of them always has its task due (the merge job's note and the reviews pass read the held rows from the proof every surface reads);
//   - every hold ends: an answer, a final failure, its attempts, or its own time, the end a final "couldn't check" with NO paid call, and the pending flag (Merge refused) drops.
// The whole Code path runs: the merge job's verify (`verifyPublishedChanges` with a due list), the reviews pass (`reviewOwedTestsOfTask`) and the proof every surface reads (`descriptionInputsOf` -> the Proof table -> the record).
// Scenarios A and B of REVIEW-BVW-2300 F1 run on a measure run taken by a real Chromium (both sides and the canary), as BVW's own end-to-end test takes it.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS, BROWSER_EVIDENCE_FEATURE, DEFAULT_PAGE_MEASURE_POLICY, MERGE_PROOF_WORDS, PAGE_MEASURES_FEATURE, PAGE_MEASURE_PROOF_WORDS, browserEvidenceCheck, canonicalPlanJson, decodeBrowserEvidenceUpload,
  mergePendingWordsOf, mergeProofStandingOf, reviewPendingCount, type BrowserEvidenceCaptured, type BrowserEvidenceRecipe, type PageMeasureCheck, type PageMeasureRun, type PlanDocument,
} from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { runBrowserEvidence } from "../../packages/verifier/src/executor/browser-evidence.js";
import { createChromiumEvidenceDriver, startProjectApp, type ProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";
import { saveStageBrowserEvidence } from "../../packages/worker/src/browser-evidence-stage.js";
import type { BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";
import { browserEvidencePart, withoutUnsupportedPageMeasures } from "../../packages/broker/src/core/build-step/browser-evidence-part.js";
import { pageMeasuresDigestOf, pageMeasuresDigestOfDispatch, withPageMeasuresDigest } from "../../packages/broker/src/core/proof/page-checks-digest.js";
import { pageMeasureRunOfPack } from "../../packages/broker/src/core/proof/browser-evidence-view.js";
import { descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, TEST_REVIEW_GIVE_UP_MS, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { ensureRow, TEST_REVIEW_ATTEMPTS_MAX } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { pageMeasureReviewDigestOf, pageMeasureReviewsKey } from "../../packages/broker/src/core/proof/kept-page-measure-reviews.js";
import { VISION_REVIEW_ATTEMPTS_MAX, visionRequirementDigest, visionReviewsKey } from "../../packages/broker/src/core/build-step/vision-review.js";
import { TierReviewNoRetry, TierReviewUnsupported } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { planDocument } from "../support/plan-documents.js";
import { chromiumMustBeInstalledOnCi, haveChromium, skipWithoutChromium } from "../support/chromium-required.js";
import { ORG } from "../support/service-host.js";

chromiumMustBeInstalledOnCi();
const FIXTURE = join(process.cwd(), "tests/fixtures/page-measure-app");
const badge = { text: "SHIPPED", caseSensitive: true } as const;
const MEASURED = "The order status shows SHIPPED on a green badge";
const LOOK = "The order page looks tidy";
/** BVW's measured colour check (the canary guards its style assertion): measured by the real Chromium in scenarios A and B. */
const COLOUR_CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }, { kind: "style", by: badge, property: "background-color", test: { op: "colourIs", colour: { hex: "#16a34a" } } }] }];
/** A visible-only check (no canary): the invariant's grid runs on a fixed measure run, so it runs on every machine. */
const VISIBLE_CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }] }];
const FIXED_RUN: PageMeasureRun = { schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, before: { result: "fail", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] }, after: { result: "pass", reads: [{ type: "flag", value: true }, { type: "flag", value: true }] } }] } as never;
/** Claim 1 is measured; claim 2 is a look row a person judges from the pictures (PCV: never asked, no read can change its result). */
const planOf = (checks: PageMeasureCheck[]): PlanDocument => planDocument({ claims: [{ id: "1", text: MEASURED }, { id: "2", text: LOOK }], decisions: [], pageMeasures: checks, noCheck: { "2": { kind: "appearance", reason: "how it looks" } } as never });
const recipe: BrowserEvidenceRecipe = { startCommand: "npm run start", port: 4321, routes: [{ path: "/", files: ["**"] }], mask: [] };
const CODE = createCandidateManifest([{ repositoryId: "fx-web", commitSha: "e".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const now = "2026-12-19T10:00:00.000Z";
const PICTURE = { page: "/", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } };
const FILES = [{ path: "src/page.html", status: "modified", patch: "@@ -1 +1 @@\n+<span class=badge>SHIPPED</span>", additions: 1, deletions: 0 }];

function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}

/** A workflow whose latest plan is APPROVED for exactly its digest, and the reader that serves it. */
function approved(plan: PlanDocument) {
  const text = canonicalPlanJson(plan);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const artifact = { id: "11111111-1111-4111-8111-111111111111", type: "plan", version: 1, sha256, producer: "agentx-worker-untrusted", objectKey: "plans/p.json", createdAt: now, format: "structured" };
  const decision = { requestId: "44444444-4444-4444-8444-444444444444", workflowRevision: 1, decision: "APPROVE", actorId: "a".repeat(64), actorRole: "TASK_OWNER", reason: "Approved.", artifactDigest: sha256, at: now };
  return { workflow: { artifacts: [artifact], decisions: [decision] }, artifacts: { get: async (key: string) => (key === "plans/p.json" ? new TextEncoder().encode(text) : undefined) } };
}
const SUITE = { id: "proposed-1", label: "The project's tests pass", command: { cwd: "fx-web", executable: "npm", args: ["test"], timeoutSeconds: 120 } };
function workflowOf(taskId: string, plan: PlanDocument): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), ...approved(plan).workflow,
    stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    pullRequests: [{ repositoryId: "fx-web", number: 49, url: "https://github.com/acme/fx-web/pull/49", headSha: "e".repeat(40), candidateDigest: CODE.digest, required: true, state: "OPEN" }],
  });
}

type MeasureReply = "agrees" | "host_down" | "no_retry_outage";
type VisionReply = "agrees" | "no_vision_model" | "disagrees" | "host_down" | "malformed";
/** p1 is the OLD picture, p2 the NEW one: the new one looks as the look row asks. */
const VISION_AGREES = JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_wrong", reason: "wrong_colour", region: null }, { id: "p2", verdict: "looks_right", reason: "matches_requirement", region: null }] });
/** The NEW picture looks wrong: the picture check disagrees. */
const VISION_DISAGREES = JSON.stringify({ pictures: [{ id: "p1", verdict: "looks_wrong", reason: "wrong_colour", region: null }, { id: "p2", verdict: "looks_wrong", reason: "wrong_colour", region: null }] });

/** One task at a verified, open code, its reviews left to the review pass (Lane R), the measure run kept for it and its pictures read. */
async function world(options: { plan: PlanDocument; run: PageMeasureRun; measure?: MeasureReply; vision?: VisionReply; measureAnswers?: readonly string[] }) {
  const store = new MemoryDocumentStore();
  const taskId = randomUUID();
  const calls = { measure: 0, vision: 0 };
  const reply = { measure: options.measure ?? "agrees", vision: options.vision ?? "agrees" };
  let clock = Date.parse(now);
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", {
    kind: "fake",
    getChangeRequest: async () => ({ state: "open", headRevision: "e".repeat(40), body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web/pull/49" } }),
    changedFiles: async () => ({ files: FILES }),
    updateChangeRequest: async () => undefined,
  } as never);
  const definition = { repositories: [{ name: "fx-web", url: "https://github.com/acme/fx-web", host: { kind: "fake" } }] };
  const deps = {
    store, companyId: ORG, now: () => new Date(clock), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: registry, projects: { revision: async () => ({ definition }) }, artifacts: approved(options.plan).artifacts,
    browserEvidence: { linesOf: async () => [], picturesOf: async () => [PICTURE], pictureBytesOf: async () => jpeg(1280, 720), pageMeasureRunOf: async () => options.run },
    tierReviewCall: async ({ purpose }: { purpose: string }) => {
      if (purpose === "vision_review") {
        calls.vision += 1;
        if (reply.vision === "no_vision_model") throw new TierReviewUnsupported();
        if (reply.vision === "host_down") throw new Error("the model host is down");
        if (reply.vision === "malformed") return "not json";
        return reply.vision === "disagrees" ? VISION_DISAGREES : VISION_AGREES;
      }
      calls.measure += 1;
      if (reply.measure === "host_down") throw new Error("the model host is down");
      if (reply.measure === "no_retry_outage") throw new TierReviewNoRetry();
      return JSON.stringify({ answers: (options.measureAnswers ?? ["1"]).map((id) => ({ id, agrees: true, reason: "the badge is what the requirement names" })) });
    },
    tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, companyId: ORG, workspaceId: "ws-bv9w", project: "fx-web", startingRevision: 1, title: "Green shipped badge", workflow: workflowOf(taskId, options.plan) };
  await store.put({ item: { ...workspaceKey(ORG, task.workspaceId), entityType: "WORKSPACE", companyId: ORG } });
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  await store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: now, files: [{ repository: "fx-web", path: "src/page.html", added: 1, removed: 0 }], testReviewsByPass: true } });
  await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-web"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-web", number: 49, headSha: "e".repeat(40), complete: true, files: FILES, facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });

  /** What every surface reads now: the rows held (the record's pending flag, as Merge reads it), the rows the picture check still owes, the measured row's reason, and Merge's refusal words. */
  const surfaces = async () => {
    const proof = (await descriptionInputsOf(deps, task as never, task.workflow, CODE.digest)).proof;
    const table = proofParts(task.workflow, proof)!.table;
    const summary = buildProofSummary({ table, checkResults: [] });
    const measured = table.rows.find((row) => row.claimId === "1");
    const record = summary.requirements.find((requirement) => requirement.id === "1");
    return { held: reviewPendingCount(summary), pictureOwed: proof?.visionOwed ?? [], measuredReason: measured?.ruleVerdict?.reason, measuredResult: measured?.result, measuredStatus: record?.status, refusal: mergePendingWordsOf(mergeProofStandingOf(summary)), standing: mergeProofStandingOf(summary), rows: table.rows };
  };
  /** The merge job's verify: how many times it put the task on the review pass's due list. */
  const mergeJob = async (): Promise<number> => {
    let due = 0;
    await verifyPublishedChanges(deps, task as never, undefined, { reviewsOwed: async () => { due += 1; } });
    return due;
  };
  const pass = (endsAt?: number) => reviewOwedTestsOfTask(deps, task as never, endsAt === undefined ? {} : { endsAt });
  return { deps, task, store, workspace, calls, reply, surfaces, mergeJob, pass, advance: (ms: number) => { clock += ms; }, nowMs: () => clock };
}
type World = Awaited<ReturnType<typeof world>>;

/** The test reviews' state: none owed, settled (a kept row with nothing owed), or ended by W9/D2. */
async function testReviews(w: World, state: "none" | "settled" | "gave_up"): Promise<void> {
  if (state === "none") return;
  await ensureRow(w.deps, w.workspace, CODE.digest, []);
  if (state === "gave_up") await w.store.update({ key: verifiedFilesKey(w.workspace, CODE.digest), ops: [{ op: "set", path: ["testReviewGaveUp"], value: true }] as never });
}
/** A measure-review row an earlier pass kept: "not asked" after this many attempts (each an outage). */
async function measureRow(w: World, plan: PlanDocument, attempts: number): Promise<void> {
  await w.store.put({ item: { ...pageMeasureReviewsKey(w.workspace, CODE.digest), entityType: "PAGE_MEASURE_REVIEWS", candidateDigest: CODE.digest, measuresDigest: pageMeasureReviewDigestOf(plan)!, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, attempts, verdicts: [{ status: "not_asked", claimId: "1" }], owedSince: now, reviewedAt: now } });
}
/** A picture-check row an earlier pass kept: the look row asked once, cut short by the pass's end. */
async function pictureRow(w: World): Promise<void> {
  const words = visionRequirementDigest(LOOK);
  await w.store.put({ item: { ...visionReviewsKey(w.workspace, CODE.digest), entityType: "VISION_REVIEWS", candidateDigest: CODE.digest, reviewedAt: now, owedSince: now, reads: { "2": { ran: false, failure: "cut_short" } }, asked: { "2": words }, attempts: { "2": 1 }, owed: { "2": words } } });
}

describe("BV9W: over every state, a held row always has its task due, and every hold ends", () => {
  const plan = planOf(VISIBLE_CHECKS);
  // The reviewers at their worst (the measure reviewer down on every call, no vision model) and at their best: either way, each state ends within the attempts.
  for (const replies of [{ measure: "no_retry_outage", vision: "no_vision_model" }, { measure: "agrees", vision: "agrees" }] as const) {
    it(`reviewers: measure ${replies.measure}, picture ${replies.vision}`, async () => {
      for (const tests of ["none", "settled", "gave_up"] as const) for (const measure of [0, 1, TEST_REVIEW_ATTEMPTS_MAX] as const) for (const picture of [false, true]) {
        const label = `tests ${tests} / measure attempts ${String(measure)} / picture row ${String(picture)}`;
        const w = await world({ plan, run: FIXED_RUN, ...replies });
        await testReviews(w, tests);
        if (measure > 0) await measureRow(w, plan, measure);
        if (picture) await pictureRow(w);
        let passes = 0;
        for (;;) {
          const now_ = await w.surfaces();
          const holding = now_.held > 0 || now_.pictureOwed.length > 0;
          if (!holding) break;
          expect(await w.mergeJob(), `${label}: a held row puts the task on the due list`).toBe(1);
          expect(await w.pass(), `${label}: the pass never drops a task with a held row`).not.toBe("settled");
          passes += 1;
          expect(passes, `${label}: every hold ends within the attempts (and one end with no call)`).toBeLessThanOrEqual(Math.max(TEST_REVIEW_ATTEMPTS_MAX, VISION_REVIEW_ATTEMPTS_MAX) + 1);
        }
        const end = await w.surfaces();
        expect(end.held, label).toBe(0);
        // A row whose attempts were already used ends with no call, whatever the reviewer would say now.
        expect(end.measuredReason, label).toBe(replies.measure === "agrees" && measure < TEST_REVIEW_ATTEMPTS_MAX ? "failed_before_passes_now" : "review_gave_up");
        // Owner 2026-12-19: a row proven by its measured check (its page shown at its screen size) was picture-checked before it reads Proven (an agreeing read here).
        if (end.measuredReason === "failed_before_passes_now") expect(end.rows.find((row) => row.claimId === "1")?.vision?.signal, label).toBe("agrees");
        // Nothing held, nothing due for it (with no test review at all, the merge job still notes the code for W9's own bounded end of the test reviews, as before).
        if (tests !== "none") expect(await w.mergeJob(), `${label}: nothing held, nothing due`).toBe(0);
        // The reviewer is paid at most its attempts; the end itself makes no call.
        expect(w.calls.measure, label).toBeLessThanOrEqual(replies.measure === "agrees" ? Math.min(1, TEST_REVIEW_ATTEMPTS_MAX - measure) : TEST_REVIEW_ATTEMPTS_MAX - measure);
        // The picture check is one call per row with pictures, each at most its attempts: the look row 2 and (owner 2026-12-19, the check fully on) the measured row 1, whose check's page the run shows.
        expect(w.calls.vision, label).toBeLessThanOrEqual(VISION_REVIEW_ATTEMPTS_MAX * 2);
      }
    }, 120_000);
  }

  it("Merge's words while a measure review is owed name the browser checks; with a test review also pending they name both", async () => {
    const w = await world({ plan, run: FIXED_RUN });
    const before = await w.surfaces();
    expect(before.measuredReason).toBe("review_not_asked");
    expect(before.standing).toMatchObject({ reviewPending: 1, measurePending: 1 });
    expect(before.refusal).toBe("Rovara is still checking the browser checks; try again in a few minutes.");
    expect(mergePendingWordsOf({ reviewPending: 2, measurePending: 1 })).toBe("Rovara is still checking the tests and browser checks; try again in a few minutes.");
    expect(mergePendingWordsOf({ reviewPending: 3, measurePending: 1, picturePending: 1 })).toBe("Rovara is still checking the tests, screenshots and browser checks; try again in a few minutes.");
    expect(mergePendingWordsOf({ reviewPending: 1 })).toBe(MERGE_PROOF_WORDS.reviewPending);
  });

  it("the give-up path makes no paid call: a review that never has time to start ends at its own time", async () => {
    const w = await world({ plan, run: FIXED_RUN });
    await testReviews(w, "settled");
    // Every pass is already at its end: nothing is started (Batch TR), the reviews stay owed and the task due.
    expect(await w.pass(w.nowMs())).toBe("waiting");
    expect((await w.surfaces()).held).toBe(1);
    expect(await w.mergeJob()).toBe(1);
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    expect(await w.pass(w.nowMs())).toBe("reviewed");
    expect(w.calls).toEqual({ measure: 0, vision: 0 });
    const end = await w.surfaces();
    expect(end.held).toBe(0);
    expect(end.pictureOwed).toEqual([]);
    expect(end.measuredReason).toBe("review_gave_up");
  });

  // Review BV9W M8: an ask that writes the row must keep the time the review was first owed; restarting it on every outage would push its own end out by a give-up time per attempt.
  it("an ask keeps the time the review was first owed: its own time is not restarted by an outage, and ends it with no call", async () => {
    const w = await world({ plan, run: FIXED_RUN, measure: "no_retry_outage" });
    await testReviews(w, "settled");
    await measureRow(w, plan, 1);
    w.advance(60_000);
    expect(await w.pass()).toBe("reviewed");
    const row = await w.store.get(pageMeasureReviewsKey(w.workspace, CODE.digest)) as unknown as { attempts: number; owedSince: string };
    expect(row).toMatchObject({ attempts: 2, owedSince: now });
    const paid = w.calls.measure;
    w.advance(TEST_REVIEW_GIVE_UP_MS - 60_000);
    await w.pass();
    expect(w.calls.measure, "the end at its own time makes no call").toBe(paid);
    expect((await w.surfaces()).measuredReason).toBe("review_gave_up");
  });

  it("the test reviews' end (W9/D2) asks a measure review whose own time is not past, and ends one whose own time is past with no call", async () => {
    for (const ownTimePast of [false, true]) {
      const w = await world({ plan, run: FIXED_RUN });
      if (ownTimePast) await measureRow(w, plan, 1);
      // The code was verified long ago: the next look at it is the test reviews' end.
      w.advance(TEST_REVIEW_GIVE_UP_MS);
      await w.pass();
      expect(w.calls.measure, `own time past: ${String(ownTimePast)}`).toBe(ownTimePast ? 0 : 1);
      expect((await w.surfaces()).measuredReason).toBe(ownTimePast ? "review_gave_up" : "failed_before_passes_now");
    }
  });
});

// ---- Owner decision 2026-12-19 (REVIEW-BV9W-2303 F2): the picture check is fully on, so a row proven only by measured browser checks is picture-checked too (its check's page, at its check's screen size). It may only
// hold or lower that row, never raise it, and its hold runs through the same owed-review mechanism: due while held, and it always ends.
describe("Owner 2026-12-19: the picture check covers a row proven by measured browser checks", () => {
  const plan = planOf(VISIBLE_CHECKS);
  /** One pass that asks the measure review and leaves the picture check owed (an unpaid outage), so the row is seen held on the picture check alone. */
  async function heldOnPictures(w: World): Promise<void> {
    await testReviews(w, "settled");
    w.reply.vision = "host_down";
    expect(await w.pass()).not.toBe("settled");
    expect(w.calls.measure).toBe(1);
    const held = await w.surfaces();
    expect(held.measuredResult, "measured and reviewed, but held for its picture check").toBe("passed");
    expect(held.measuredReason).toBe("picture_check_pending");
    expect(held.pictureOwed).toContain("1");
    expect(held.standing).toMatchObject({ reviewPending: 1, picturePending: 1 });
    expect(held.refusal).toBe("Rovara is still checking the screenshots; try again in a few minutes.");
    expect(await w.mergeJob(), "a held row puts the task on the due list").toBe(1);
  }

  it("a measure-proven row with pictures is owed a picture read; a measure row at a screen size no picture is taken at is not", async () => {
    const w = await world({ plan, run: FIXED_RUN });
    // PCV: the look row "2" (a person judges it; no read can change its result) is never owed a read.
    expect((await w.surfaces()).pictureOwed).toEqual(["1"]);
    const phone = await world({ plan: planOf([{ ...VISIBLE_CHECKS[0]!, viewport: { preset: "phone" } }]), run: FIXED_RUN });
    expect((await phone.surfaces()).pictureOwed, "the run's pictures are desktop: they do not show the phone screen the check measured").toEqual([]);
  });

  it("held, then checked: an agreeing read keeps it Proven", async () => {
    const w = await world({ plan, run: FIXED_RUN });
    await heldOnPictures(w);
    w.reply.vision = "agrees";
    await w.pass();
    const end = await w.surfaces();
    expect(end).toMatchObject({ measuredResult: "proven", measuredReason: "failed_before_passes_now", measuredStatus: "proven", held: 0, pictureOwed: [] });
    expect(end.rows.find((row) => row.claimId === "1")?.vision?.signal).toBe("agrees");
    expect(await w.mergeJob(), "nothing held, nothing due").toBe(0);
  });

  it("held, then checked: a disagreeing read lowers it to checked, not proven (never failed)", async () => {
    const w = await world({ plan, run: FIXED_RUN });
    await heldOnPictures(w);
    w.reply.vision = "disagrees";
    await w.pass();
    const end = await w.surfaces();
    expect(end).toMatchObject({ measuredResult: "passed", held: 0, pictureOwed: [] });
    expect(end.measuredStatus).not.toBe("proven");
    const row = end.rows.find((entry) => entry.claimId === "1")!;
    expect(row.notProvenWhy).toBe("picture_check_disagrees");
    expect(row.ruleVerdict?.result).toBe("checked_not_proven");
    expect(await w.mergeJob()).toBe(0);
  });

  it("a failure ends with the row as measured: no vision model (its attempts), an answer that does not read (final at once), its own time (no call)", async () => {
    for (const failure of ["no_vision_model", "malformed", "own_time"] as const) {
      const w = await world({ plan, run: FIXED_RUN });
      await heldOnPictures(w);
      const paid = w.calls.vision;
      let passes = 0;
      if (failure === "own_time") { w.advance(TEST_REVIEW_GIVE_UP_MS); await w.pass(); expect(w.calls.vision, "the end at its own time makes no call").toBe(paid); }
      else {
        w.reply.vision = failure;
        while ((await w.surfaces()).pictureOwed.length > 0) { await w.pass(); passes += 1; expect(passes, failure).toBeLessThanOrEqual(VISION_REVIEW_ATTEMPTS_MAX); }
      }
      const end = await w.surfaces();
      expect(end, failure).toMatchObject({ measuredResult: "proven", measuredReason: "failed_before_passes_now", measuredStatus: "proven", held: 0, pictureOwed: [] });
      expect(await w.mergeJob(), failure).toBe(0);
    }
  });

  it("mixed holds: a row held on its screenshots beside a row still waiting on its browser-check review name both, and each ends", async () => {
    // Claim 1 is measured at desktop (pictured) and already reviewed; claim 3 is measured on a phone screen (no picture of it) and its review is still owed.
    const checks: PageMeasureCheck[] = [VISIBLE_CHECKS[0]!, { id: "pm2", proves: ["3"], route: "/", viewport: { preset: "phone" }, expect: [{ kind: "visible", by: badge }] }];
    const mixed = planDocument({ claims: [{ id: "1", text: MEASURED }, { id: "2", text: LOOK }, { id: "3", text: "The order status shows SHIPPED on a phone" }], decisions: [], pageMeasures: checks, noCheck: { "2": { kind: "appearance", reason: "how it looks" } } as never });
    const phoneOutcome = { ...FIXED_RUN.outcomes[0]!, id: "pm2.1", viewport: { width: 375, height: 812 } };
    const run = { ...FIXED_RUN, outcomes: [...FIXED_RUN.outcomes, phoneOutcome] } as PageMeasureRun;
    const w = await world({ plan: mixed, run, measureAnswers: ["3"] });
    await testReviews(w, "settled");
    await w.store.put({ item: { ...pageMeasureReviewsKey(w.workspace, CODE.digest), entityType: "PAGE_MEASURE_REVIEWS", candidateDigest: CODE.digest, measuresDigest: pageMeasureReviewDigestOf(mixed)!, policyId: DEFAULT_PAGE_MEASURE_POLICY.id, attempts: 1, owedSince: now, reviewedAt: now,
      verdicts: [{ status: "reviewed", claimId: "1", reviewerId: "page-check-review:test/reviewer", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, verdict: "agrees", checkIds: ["pm1"] }, { status: "not_asked", claimId: "3" }] } });
    const before = await w.surfaces();
    expect(before.pictureOwed, "PCV: claim 3's phone screen has no picture of its state; the look row 2 is never asked").toEqual(["1"]);
    expect(before.rows.find((row) => row.claimId === "3")?.ruleVerdict?.reason).toBe("review_not_asked");
    expect(before.measuredReason).toBe("picture_check_pending");
    expect(before.standing).toMatchObject({ reviewPending: 2, picturePending: 1, measurePending: 1 });
    expect(before.refusal).toBe("Rovara is still checking the screenshots and browser checks; try again in a few minutes.");
    expect(await w.mergeJob()).toBe(1);
    await w.pass();
    const end = await w.surfaces();
    expect(end).toMatchObject({ held: 0, pictureOwed: [], measuredResult: "proven" });
    expect(end.rows.find((row) => row.claimId === "3")?.result).toBe("proven");
    expect(await w.mergeJob()).toBe(0);
  });
});

// ---- Scenarios A and B of REVIEW-BVW-2300 F1, on a measure run taken by a real Chromium.

let browser: Browser | undefined;
beforeAll(async () => { if (haveChromium) browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});
const driverFor = (port: number) => {
  const apps = new Map<string, ProjectApp>();
  return createChromiumEvidenceDriver({
    browser: browser!, origin: `http://127.0.0.1:${String(port)}`,
    app: {
      async start(side) {
        const started = await startProjectApp({ command: `"${process.execPath}" ../../page-checks-app/server.mjs`, cwd: join(FIXTURE, side), port, readyPath: "/health", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        if (started.status === "ready") apps.set(side, started.app);
        return started.status;
      },
      async stop(side) { await apps.get(side)?.stop(); apps.delete(side); },
    },
  });
};
/** BVW's own path: the broker's dispatch of the approved plan's measure checks, the worker's stage with the real capture, and the broker's keep of the run for exactly this code and these checks. */
async function chromiumRun(plan: PlanDocument): Promise<PageMeasureRun> {
  const { workflow, artifacts } = approved(plan);
  const part = await browserEvidencePart({ keepEvidence: (async () => undefined), artifacts, browserEvidence: { recipe: async () => recipe, linesOf: async () => [] } }, { taskId: "t1" } as never, "CHECKS", workflow as never);
  const stored: Record<string, unknown> = { workflowMode: "CHECKS", ...part.payload };
  const delivered = structuredClone(stored);
  withoutUnsupportedPageMeasures(delivered, [BROWSER_EVIDENCE_FEATURE, PAGE_MEASURES_FEATURE], () => undefined);
  let upload: Uint8Array | undefined;
  await saveStageBrowserEvidence({
    recipe, pageMeasures: delivered["browserEvidencePageMeasures"] as PageMeasureCheck[] | undefined, repositories: [], candidate: [], rootPath: "/nowhere", runners: { kind: "local" } as never, sandboxName: undefined,
    dependencies: {
      browserEvidenceSink: async (bytes: Uint8Array) => { upload = bytes; },
      collectBrowserEvidence: async (input: Pick<BrowserEvidenceWorkInput, "pageMeasures">) => runBrowserEvidence({ isolation: "sandbox", routes: ["/"], notShown: [], moreNotShown: 0, maskSelectors: [...BROWSER_EVIDENCE_DEFAULT_MASK_SELECTORS], driver: driverFor(await freePort()), ...(input.pageMeasures === undefined ? {} : { measures: input.pageMeasures }) }),
    },
    discardReports: async () => undefined, docker: undefined, signal: new AbortController().signal, budgetMs: 120_000, progress: async () => undefined,
  });
  const captured: BrowserEvidenceCaptured = decodeBrowserEvidenceUpload(upload!);
  const bound = withPageMeasuresDigest(captured, pageMeasuresDigestOfDispatch(stored));
  const ref = (seed: string) => ({ kind: "jpeg" as const, sha256: seed.repeat(64), bytes: 500, retentionClass: "evidence-std" as const });
  const { check } = browserEvidenceCheck({ isolation: "sandbox", durationMs: 1, routes: [{ route: "/", status: "shown", before: ref("a"), after: ref("b"), consoleErrors: { before: 0, after: 0 } }], notShown: [], moreNotShown: 0, ...(bound.measureRun === undefined ? {} : { measureRun: bound.measureRun, measureRunFor: bound.measureRunFor! }) });
  const run = pageMeasureRunOfPack({ status: "v2", pack: { candidate: { digest: CODE.digest }, producer: { isolation: "sandbox" }, checks: [check], notTested: [] } } as never, CODE.digest, pageMeasuresDigestOf(COLOUR_CHECKS));
  return run!;
}

describe.skipIf(skipWithoutChromium)("REVIEW-BVW-2300 F1, on a real Chromium measure run", () => {
  const plan = planOf(COLOUR_CHECKS);
  let run: PageMeasureRun;
  beforeAll(async () => {
    run = await chromiumRun(plan);
    expect(run.outcomes.map((row) => [row.id, row.before.result, row.after.result, row.canary])).toEqual([["pm1.1", "fail", "pass", undefined], ["pm1.2", "fail", "pass", "caught"]]);
  }, 180_000);

  // Kills: three attempts read as settled with the row still "not asked" (the pending flag never drops; Merge refused for good).
  it("A: the reviewer host is down for every pass: three paid attempts, then a final 'couldn't check' with no call, and Merge is no longer held", async () => {
    const w = await world({ plan, run, measure: "host_down" });
    await testReviews(w, "settled");
    const outcomes: string[] = [];
    for (let look = 0; look < 5; look += 1) {
      const held = (await w.surfaces()).held;
      if (held > 0) expect(await w.mergeJob(), `look ${String(look)}: held, so due`).toBe(1);
      outcomes.push(await w.pass());
    }
    // Three attempts (each a call and its one retry before anything was sent), then the end with no call; then nothing owed.
    expect(outcomes.slice(0, TEST_REVIEW_ATTEMPTS_MAX + 1)).toEqual(["reviewed", "reviewed", "reviewed", "reviewed"]);
    expect(outcomes.at(-1)).toBe("settled");
    expect(w.calls.measure).toBe(TEST_REVIEW_ATTEMPTS_MAX * 2);
    const end = await w.surfaces();
    expect(end.measuredReason).toBe("review_gave_up");
    expect(end.measuredResult).not.toBe("proven");
    expect(end.held, "the pending flag dropped: Merge is not held").toBe(0);
    const row = await w.store.get(pageMeasureReviewsKey(w.workspace, CODE.digest)) as unknown as { verdicts: Array<{ status: string }>; attempts: number };
    expect(row.verdicts.map((verdict) => verdict.status)).toEqual(["gave_up"]);
    expect(PAGE_MEASURE_PROOF_WORDS.review_gave_up).toBe("Couldn't check: the browser check could not be reviewed");
    expect(await w.mergeJob()).toBe(0);
  }, 120_000);

  // Kills: the pass answering "settled" once the test reviews settled, with the measure review cut by an outage in that same pass (never asked again).
  it("B: the test reviews settle and the measure call has an outage in the same pass: the task stays due and the next pass asks it again (Proven)", async () => {
    const w = await world({ plan, run, measure: "no_retry_outage" });
    // The pass that asks the test reviews and the measure review together: the tests settle, the measure call is out (attempt 1).
    await testReviews(w, "settled");
    expect(await w.pass()).toBe("reviewed");
    const between = await w.surfaces();
    expect(between.measuredReason).toBe("review_not_asked");
    expect(between.held).toBe(1);
    expect(await w.mergeJob(), "the held row keeps the task due").toBe(1);
    w.reply.measure = "agrees";
    expect(await w.pass()).toBe("reviewed");
    const end = await w.surfaces();
    expect(end.measuredResult).toBe("proven");
    expect(end.held).toBe(0);
    expect(w.calls.measure).toBe(2);
    expect(await w.mergeJob()).toBe(0);
  }, 120_000);
});
