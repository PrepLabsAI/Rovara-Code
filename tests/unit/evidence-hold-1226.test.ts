import { FOLLOW_UP, HEAD, IDS, PAGE_PLAN, PENDING, DISAGREES, VISION_AGREES, drain, followUpCutOff, files, inputsOf, live, lookRow, pullRequest, taskId, workflowOf, world } from "../support/evidence-hold-world-1226.js";
import { NOT_PROVEN_WHY_WORDS } from "@agentx/contracts";
import type { WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { reviewOwedTestsOfTask, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_QUIET_MS, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { testReviewsKey } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { ORG } from "../support/service-host.js";
import { readProofOfTask, requirementProofOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { createPullRequestVerdictSource } from "../../packages/broker/src/core/build-step/pull-request-verdict.js";
import { proofOfTaskInputs, watchedProofInputs } from "../../packages/broker/src/core/build-step/proof-inputs.js";
import { endHeldTestReviews } from "../../packages/broker/src/core/build-step/owed-reviews.js";
import { describe, expect, it } from "vitest";
/** A plan with a measure check too: the pictures after each visit's steps are an input this plan gives a use. */
const MEASURE_PLAN = { ...PAGE_PLAN, pageMeasures: [{ id: "pm1", proves: ["3"], route: "/status", viewport: { preset: "phone" }, expect: [{ kind: "style", by: { text: "service name" }, property: "background-color", test: { op: "colourIs", colour: { hex: "#16a34a" } } }] }] };

describe("a failed read of an input of the proof is never 'no evidence'", () => {
  // Kills: `descriptionInputsOf` reading the pictures unwatched: the row the picture check disagreed with lost its lowering and read Proven (the reviewer's case).
  it("pictures that cannot be read after the picture check disagreed hold the row, and the same read that works lowers it", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    const before = await inputsOf(w);
    expect(before?.readsFailed).toBeUndefined();
    expect(lookRow(before)).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
    w.vision.pictures = "fault";
    const during = await inputsOf(w);
    expect(during?.readsFailed).toBe(true);
    expect(lookRow(during)?.result).not.toBe("proven");
    // The hold is the read's own answer: it ends with the next read that works.
    w.vision.pictures = "shown";
    const after = await inputsOf(w);
    expect(after?.readsFailed).toBeUndefined();
    expect(lookRow(after)).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
  });

  // Kills: the same unwatched reads in a task that has ended (the held rows read "Couldn't check", never Proven).
  it("an ended task is held by a failed read too", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    const ended = { ...workflowOf(), pullRequests: [{ ...pullRequest, state: "MERGED" }] } as unknown as WorkflowSnapshot;
    w.vision.pictures = "fault";
    const during = await inputsOf(w, ended);
    expect(during?.readsFailed).toBe(true);
    expect(lookRow(during, ended)?.result).not.toBe("proven");
  });

  // Kills: `requirementProofOf` and the Check verdict counting from a proof whose input could not be read.
  it("the task page's counts and the Check's verdict say nothing while an input cannot be read, and speak again once it can", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    const input = { task: { orgId: ORG, taskId }, repositoryId: "fx-node", number: 49, headSha: HEAD } as never;
    expect(await requirementProofOf(w.deps, w.task, workflowOf())).toMatchObject({ total: 3, proven: 2 });
    expect(await createPullRequestVerdictSource(w.deps)(input)).toBeDefined();
    w.vision.pictures = "fault";
    expect(await requirementProofOf(w.deps, w.task, workflowOf())).toBeUndefined();
    expect(await createPullRequestVerdictSource(w.deps)(input)).toBeUndefined();
    w.vision.pictures = "shown";
    expect(await requirementProofOf(w.deps, w.task, workflowOf())).toMatchObject({ total: 3, proven: 2 });
    expect(await createPullRequestVerdictSource(w.deps)(input)).toBeDefined();
  });

  // Kills: any input read left out of the one watch (every reader of `plan-input.ts` and the design review's context swallows its own failure). The plan is handed in: the plan-less world reads no page verdict at all.
  it.each([
    ["page verdicts", "pageAssertionsOf", "browserEvidence"],
    ["the browser run's reason", "notRunOf", "browserEvidence"],
    ["the checks' ledger", "ledgerOf", "browserEvidence"],
    ["the pictures after each step", "statePicturesOf", "browserEvidence"],
    ["the design review's context", "proofContext", "designReview"],
  ])("%s that cannot be read hold every requirement", async (_name, method, seam) => {
    const w = world({ host: true }); await live(w);
    const read = async () => (await watchedProofInputs(w.deps, (watched, failures) => proofOfTaskInputs(watched, w.task, workflowOf(), FOLLOW_UP.digest, { plan: { structured: MEASURE_PLAN } as never, failures }))).value;
    const deps = w.deps as unknown as Record<string, Record<string, unknown>>;
    if (seam === "browserEvidence") deps[seam]![method] = async () => undefined;
    expect((await read())?.readsFailed).toBeUndefined();
    const was = deps[seam]![method];
    deps[seam]![method] = async () => { throw new Error("down"); };
    const during = await read();
    expect(during?.readsFailed).toBe(true);
    expect(lookRow(during)?.result).not.toBe("proven");
    deps[seam]![method] = was;
    expect((await read())?.readsFailed).toBeUndefined();
  });

  // Kills: a hold made for an input that simply does not exist (none taken, no seam, nothing kept): that is no failure, and a task is never held for ever by it.
  it("no pictures taken, no browser seam and no design review are not failures", async () => {
    const w = world({ host: true }); await live(w);
    w.vision.pictures = "none";
    expect((await inputsOf(w))?.readsFailed).toBeUndefined();
    const deps = w.deps as unknown as Record<string, unknown>;
    delete deps["browserEvidence"]; delete deps["designReview"];
    const bare = await inputsOf(w);
    expect(bare?.readsFailed).toBeUndefined();
    expect(bare?.testReviewOwed).toBeUndefined();
  });

  // Kills: the all-or-nothing record reading differently from the description (one gather, one watch).
  it("the all-or-nothing record and the description fail on the same read", async () => {
    const w = world({ host: true }); await live(w);
    await verifyPublishedChanges(w.deps, w.task);
    expect((await readProofOfTask(w.deps, w.task, workflowOf())).kind).toBe("read");
    w.vision.pictures = "fault";
    expect((await readProofOfTask(w.deps, w.task, workflowOf())).kind).toBe("unread");
    expect((await inputsOf(w))?.readsFailed).toBe(true);
  });

  // Kills: the sweep asking an owed review of the pictures, or giving up, from a proof whose picture read failed (the check would find no picture; the end would keep a final "couldn't check" for rows only the read hid).
  it("a proof that could not be read ends nothing and asks no picture check", async () => {
    const w = world({ host: true }); await live(w);
    const workspace = await followUpCutOff(w);
    const settled = await inputsOf(w);
    expect(await endHeldTestReviews(w.deps, workspace, workflowOf(), { ...settled, testReviewOwed: IDS }, files), "the same rows held by the table itself are ended").toBeGreaterThan(0);
    await w.store.delete({ key: testReviewsKey(workspace, FOLLOW_UP.digest) });
    await followUpCutOff(w);
    w.vision.pictures = "fault";
    const held = await inputsOf(w);
    expect(held?.readsFailed).toBe(true);
    expect(await endHeldTestReviews(w.deps, workspace, workflowOf(), held, files)).toBe(0);
    w.advance(TEST_REVIEW_GIVE_UP_MS + TEST_REVIEW_QUIET_MS + 1);
    await reviewOwedTestsOfTask(w.deps, w.task, {});
    expect(w.vision.calls).toBe(0);
    // No requirement was kept as a final "couldn't check" (the end), and the task is not marked as ended: the hold is the read's, not the review's.
    expect(JSON.stringify((await w.store.get(testReviewsKey(workspace, FOLLOW_UP.digest)))?.["reviews"])).not.toContain("gave_up");
    expect((await w.store.get(verifiedFilesKey(workspace, FOLLOW_UP.digest)))?.["testReviewGaveUp"]).toBeUndefined();
  });
});

describe("the pull request's text is written from the settled state, and never left older", () => {
  // Kills: the first verify writing a text while an input cannot be read (a text without the picture check's lowering), and then the text never catching up once the read works.
  it("no text is written from a proof that could not be read; the next pass writes it from the read that works", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    w.vision.pictures = "fault";
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.bodies).toEqual([]);
    expect(await l.pending()).toEqual([49]);
    w.vision.pictures = "shown";
    await drain(w);
    expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(l.body()).not.toContain(PENDING);
    expect(await l.pending()).toEqual([]);
  });

  // Kills: the first verify noting the text as owed only AFTER the ask and the write (a stop between keeping the answer and writing the text left the older text for good).
  it("the first verify notes the text as owed before it asks the picture check", async () => {
    const w = world({ host: true }); const l = await live(w);
    let owedAtAsk: unknown = "never asked";
    w.vision.answer = async () => { owedAtAsk = await l.pending(); return VISION_AGREES; };
    await verifyPublishedChanges(w.deps, w.task);
    expect(w.vision.calls).toBe(1);
    expect(owedAtAsk).toEqual([49]);
    expect(await l.pending()).toEqual([]);
  });

  // Kills: the merge job's first verify clearing the owed text after it wrote an older one than the review pass (the pass settled and rewrote while the job was between its read and its write).
  it("the merge job's older text, written after the pass wrote the new one, is rewritten", async () => {
    const w = world({ host: true }); w.vision.answer = DISAGREES; const l = await live(w);
    await verifyPublishedChanges(w.deps, w.task, undefined, { reviewsOwed: async () => { expect(await reviewOwedTestsOfTask(w.deps, w.task, {})).toBe("reviewed"); expect(l.body()).not.toContain(PENDING); } });
    // The job then wrote its text, read before the pass kept its answer.
    expect(await l.pending()).not.toEqual([]);
    await drain(w);
    expect(l.body()).toContain(NOT_PROVEN_WHY_WORDS.picture_check_disagrees);
    expect(l.body()).not.toContain(PENDING);
    expect(await l.pending()).toEqual([]);
  });
});
