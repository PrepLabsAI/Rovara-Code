// SMOKE-FIX 1227: an ENDED task (merged, closed, released) whose picture check never ran read "Still checking" for good. The row held for its picture check (`picture_check_pending`) was never ended by
// `withEndedReviews` (only a test review that was never asked was), and a browser check waiting on its review (`review_not_asked` of the page or signed-in kind, the record's `measurePending`) was held for good the same way.
// Owner rule (approved 2026-12-27): such a row reads "Couldn't check", in plain words (the picture check did not run), is pending on no surface and is never Proven. A row whose picture check DID run keeps its own result, and
// an OPEN task is unchanged (still held, Merge still refused). The whole Code path runs (the merge job's verify, the reviews pass, the proof every surface reads), on the owed-reviews world of BV9W.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_PROOF_WORDS, VISION_HELD_WORDS, VISION_NOT_RUN_WORDS, canonicalPlanJson, mergeAskOf, mergeProofRefusal, mergeProofStandingOf, picturePendingCount, proofLineForChannels, reviewPendingCount,
  type PageMeasureCheck, type PageMeasureRun, type PlanDocument,
} from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { descriptionContextOf, descriptionInputsOf, publishedDiffKey, reviewOwedTestsOfTask, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { TierReviewNoRetry, TierReviewUnsupported } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { finalProofOf } from "../../packages/broker/src/core/merge/proof-store.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { workflowPullRequestBody, workflowPullRequestCheckVerdict } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { withEndedReviews } from "../../packages/broker/src/core/proof/review-owed.js";
import type { ProofRow, ProofTable } from "../../packages/broker/src/core/proof/proof-table.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { planDocument } from "../support/plan-documents.js";
import { ORG } from "../support/service-host.js";

const badge = { text: "SHIPPED", caseSensitive: true } as const;
const MEASURED = "The order status shows SHIPPED on a green badge";
const LOOK = "The order page looks tidy";

/** A visible-only check (no canary): the invariant's grid runs on a fixed measure run, so it runs on every machine. */
const VISIBLE_CHECKS: PageMeasureCheck[] = [{ id: "pm1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: badge }] }];
const FIXED_RUN: PageMeasureRun = { schemaVersion: "page-measure-run/v1", policyId: DEFAULT_PAGE_MEASURE_POLICY.id, outcomes: [{ id: "pm1.1", viewport: { width: 1280, height: 720 }, before: { result: "fail", reads: [{ type: "absent", what: "element" }, { type: "absent", what: "element" }] }, after: { result: "pass", reads: [{ type: "flag", value: true }, { type: "flag", value: true }] } }] } as never;
/** Claim 1 is measured; claim 2 is a look row a person judges from the pictures (PCV: never asked, no read can change its result). */
const planOf = (checks: PageMeasureCheck[]): PlanDocument => planDocument({ claims: [{ id: "1", text: MEASURED }, { id: "2", text: LOOK }], decisions: [], pageMeasures: checks, noCheck: { "2": { kind: "appearance", reason: "how it looks" } } as never });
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

  /** What every surface reads now: the rows held (the record's pending flag, as Merge reads it), the rows the picture check still owes, the measured row, Merge's ask and refusal, the channels' line, the pull request's text, the Check and the stored final proof. */
  const surfaces = async () => {
    const inputs = await descriptionInputsOf(deps, task as never, task.workflow, CODE.digest);
    const proof = inputs.proof;
    const table = proofParts(task.workflow, proof)!.table;
    const summary = buildProofSummary({ table, checkResults: [] });
    const measured = table.rows.find((row) => row.claimId === "1");
    const record = summary.requirements.find((requirement) => requirement.id === "1");
    const context = descriptionContextOf(inputs, { changedFiles: { files: [], complete: true }, mergeOrderLines: [], lessonsUsed: undefined });
    return {
      held: reviewPendingCount(summary), pictureHeld: picturePendingCount(summary), pictureOwed: proof?.visionOwed ?? [], measuredReason: measured?.ruleVerdict?.reason, measuredWords: measured?.ruleVerdict?.words, measuredResult: measured?.result,
      measuredStatus: record?.status, measuredState: record?.state, measuredShownReason: record?.reason, refusal: mergeProofRefusal(mergeProofStandingOf(summary), {}), standing: mergeProofStandingOf(summary), rows: table.rows, summary, ask: mergeAskOf(summary),
      line: proofLineForChannels(summary), body: workflowPullRequestBody(task, task.workflow, inputs.plan?.text, undefined, context), verdict: workflowPullRequestCheckVerdict(task, task.workflow, inputs.plan?.text, context), final: finalProofOf(summary, { taskWaits: true }),
    };
  };
  /** The merge job's verify: how many times it put the task on the review pass's due list. */
  const mergeJob = async (): Promise<number> => {
    let due = 0;
    await verifyPublishedChanges(deps, task as never, undefined, { reviewsOwed: async () => { due += 1; } });
    return due;
  };
  const pass = (endsAt?: number) => reviewOwedTestsOfTask(deps, task as never, endsAt === undefined ? {} : { endsAt });
  /** The task ends (merged, its pull request merged or closed, closed, released), as it would while a review is owed. */
  const ended = (how: "merged" | "closed" | "pull-request-closed" | "released" | "stage-merged") => {
    const edit = task.workflow as unknown as { stage: string; pullRequests: Array<{ state: string }> };
    if (how === "closed") (task as { closedAt?: string }).closedAt = new Date(clock).toISOString();
    // A finished task's release, as the store writes it: only ever at a finished stage (`releaseFinishedTask`).
    else if (how === "released") { (task as { releasedAt?: string }).releasedAt = new Date(clock).toISOString(); edit.stage = "MERGED"; }
    else if (how === "stage-merged") edit.stage = "MERGED";
    else { for (const entry of edit.pullRequests) entry.state = how === "merged" ? "MERGED" : "CLOSED"; if (how === "merged") edit.stage = "MERGED"; }
  };
  return { deps, task, store, workspace, calls, reply, surfaces, ended, mergeJob, pass, advance: (ms: number) => { clock += ms; }, nowMs: () => clock };
}


const ENDINGS = ["merged", "closed", "pull-request-closed", "released", "stage-merged"] as const;
const COULDNT_PICTURE = VISION_NOT_RUN_WORDS;
const plan = planOf(VISIBLE_CHECKS);

/** A task whose measured row is Proven by its browser check and held for its picture check: the measure review agreed, the picture check was tried once and failed (an outage), the pass is not run again before the task ends. */
async function heldForPicture(vision: "host_down" | "agrees" | "disagrees" = "host_down") {
  const w = await world({ plan, run: FIXED_RUN, vision });
  expect(await w.pass()).toBe("reviewed");
  return w;
}

/** Everything a person or a machine reads, for a row that is final: nothing pending, nothing Proven, no "still checking" in any words. */
function expectFinalCouldntCheck(s: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["surfaces"]>>, label: string): void {
  const everything = [s.line, s.body, s.verdict?.heading ?? "", JSON.stringify(s.summary), JSON.stringify(s.ask)].join("\n");
  expect(everything, label).not.toMatch(/Still checking|⚠ Checking|hasn't finished|being reviewed/u);
  expect(s.held, label).toBe(0);
  expect(s.pictureHeld, label).toBe(0);
  expect(s.standing.reviewPending ?? 0, label).toBe(0);
  expect(s.standing.picturePending ?? 0, label).toBe(0);
  expect(s.standing.measurePending ?? 0, label).toBe(0);
  expect(s.refusal?.kind, label).not.toBe("pending");
  expect(s.summary.requirements.some((requirement) => requirement.reviewPending === true || requirement.picturePending === true || requirement.measurePending === true || requirement.state === "checking"), label).toBe(false);
  expect(s.ask.state, label).not.toBe("checking");
  expect(s.final, label).toBe(true);
  expect(s.measuredState, label).toBe("could_not_check");
  expect(s.measuredStatus, label).not.toBe("proven");
  expect(s.measuredResult, label).not.toBe("proven");
}

describe("an ended task whose picture check never ran", () => {
  // Kills: the live bug: a merged or closed task whose measured row was held for its picture check read "Still checking" for good (the hold had no end once the pass stopped asking).
  it.each(ENDINGS)("%s: the held row reads Couldn't check, in words that say the picture check did not run, on every surface", async (how) => {
    const w = await heldForPicture();
    const open = await w.surfaces();
    // Open: still held, Merge still refused, still Checking.
    expect(open).toMatchObject({ measuredReason: "picture_check_pending", measuredWords: VISION_HELD_WORDS, measuredResult: "passed", measuredState: "checking", pictureOwed: ["1"] });
    expect(open.held).toBeGreaterThan(0);
    expect(open.pictureHeld).toBe(1);
    expect(open.refusal?.kind).toBe("pending");
    expect(open.ask.state).toBe("checking");
    w.ended(how);
    const s = await w.surfaces();
    expectFinalCouldntCheck(s, how);
    expect(s).toMatchObject({ measuredReason: "picture_check_not_run", measuredWords: COULDNT_PICTURE, measuredShownReason: "the picture check did not run" });
    expect(s.ask.state).toBe("could_not_check");
    expect(s.body).toContain("picture check did not run");
    expect(s.line).not.toMatch(/proven/iu);
  });

  // Kills: the pass changing the answer after the end (the result would flip from Couldn't check to a read, a model call, a write): it asks nothing for an ended task, whatever runs afterwards.
  it.each(ENDINGS)("%s: nothing is asked, written or flipped afterwards", async (how) => {
    const w = await heldForPicture();
    const paid = { ...w.calls };
    w.ended(how);
    const before = await w.surfaces();
    for (let i = 0; i < 3; i += 1) { w.advance(3_600_000); await w.mergeJob(); expect(await w.pass(), how).toBe("not_verified"); }
    expect(w.calls, "no model call").toEqual(paid);
    const after = await w.surfaces();
    expect({ reason: after.measuredReason, result: after.measuredResult, state: after.measuredState, held: after.held }).toEqual({ reason: before.measuredReason, result: before.measuredResult, state: before.measuredState, held: before.held });
    expectFinalCouldntCheck(after, `${how}, later`);
  });

  // Kills: a row whose picture check DID run being read over by the end: it keeps its own result (an agreeing read stays Proven; one that disagrees stays Not proven, its own words), exactly as on an open task.
  it.each([["agrees", "proven"], ["disagrees", "passed"]] as const)("a row whose picture check ran (%s) keeps its own result when the task ends", async (vision, result) => {
    const w = await heldForPicture(vision);
    const open = await w.surfaces();
    expect(open).toMatchObject({ held: 0, measuredResult: result });
    w.ended("merged");
    const s = await w.surfaces();
    expect(s).toMatchObject({ held: 0, measuredResult: result, measuredReason: open.measuredReason, measuredState: open.measuredState });
    expect(s.rows.find((row) => row.claimId === "1")?.vision?.signal).toBe(vision === "agrees" ? "agrees" : "disagrees");
    expect(JSON.stringify(s.summary)).not.toContain("did not run");
  });

  // Kills: an ended task that was never given a pass at all (the merge job never put it on the list): its held rows must end by the same rule, not wait for a pass that will not come.
  it.each(ENDINGS)("%s before any pass ever ran: the measured row waiting on its browser review reads Couldn't check, not Checking", async (how) => {
    const w = await world({ plan, run: FIXED_RUN });
    const open = await w.surfaces();
    expect(open).toMatchObject({ measuredReason: "review_not_asked", measuredState: "checking", standing: expect.objectContaining({ measurePending: 1 }) as unknown });
    w.ended(how);
    const s = await w.surfaces();
    expectFinalCouldntCheck(s, how);
    expect(s).toMatchObject({ measuredReason: "review_gave_up", measuredWords: PAGE_MEASURE_PROOF_WORDS.review_gave_up, measuredShownReason: "the browser check could not be reviewed" });
    expect(s.summary.requirements.find((requirement) => requirement.id === "1")?.reviewPending).toBeUndefined();
  });

  // Kills: `releasedAt` read as an end: a parked task whose workspace could not be prepared again keeps it for good, and its Retry goes on with the pull request open (`task-flow-parked-volumes.test.ts`). Its picture check is still asked and settles the row.
  it("a task that only gave its place back (a failed preparation) and goes on is open: held, asked again, and Proven when the picture check agrees", async () => {
    const w = await heldForPicture();
    (w.task as { releasedAt?: string }).releasedAt = new Date(w.nowMs()).toISOString();
    expect(await w.surfaces()).toMatchObject({ measuredReason: "picture_check_pending", measuredState: "checking", refusal: expect.objectContaining({ kind: "pending" }) as unknown });
    w.reply.vision = "agrees";
    w.advance(3_600_000);
    expect(await w.pass()).toBe("reviewed");
    expect(await w.surfaces()).toMatchObject({ held: 0, measuredResult: "proven" });
  });

  // Kills: an OPEN task changing, and the open task's own "code never verified" rule (testReviewNeverAsked) ending a picture check or a browser review that a later verify can still ask.
  it("an open task is unchanged, and so is a table read while only the tests' own never-asked end applies", async () => {
    const w = await heldForPicture();
    const s = await w.surfaces();
    expect(s).toMatchObject({ measuredReason: "picture_check_pending", measuredState: "checking" });
    expect(s.refusal?.kind).toBe("pending");
    const table = { rows: s.rows, notTested: [] } as unknown as ProofTable;
    // The tests' own end on an open task (`testsEnded` only): the picture hold and a browser review owed are left exactly as they are.
    expect(withEndedReviews(table, true, false)).toBe(table);
    expect(withEndedReviews(table, false, false)).toBe(table);
    const ended = withEndedReviews(table, true, true);
    expect(ended.rows.find((row: ProofRow) => row.claimId === "1")?.ruleVerdict?.reason).toBe("picture_check_not_run");
    expect(ended.rows.filter((row: ProofRow) => row.claimId !== "1")).toEqual(table.rows.filter((row: ProofRow) => row.claimId !== "1"));
  });
});
