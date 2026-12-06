// journey-gate: 14
// Journey 14: reviews in depth (D1-PLAN 5.3, G-B). The behaviours of the old suite tests/integration/workflow-e2e/05-reviews.test.ts that no other journey holds, on the real core and the real worker:
// a review that cannot finish (its answer unreadable, its time up) and the owner's Retry; a security finding is never advisory; more blocking findings than Resolve findings takes; a finding the owner accepted
// that the reviews raise again on new code; a change too large to show the reviewers in full; a review run that returns one report of two; reviews that cannot be started; an older issue in an untouched file. D1 deletes 05-reviews.test.ts when this lands. Every expectation is what the code does TODAY (file and line in the
// comments), seen the way the owner sees it: the task read, the owner's own routes, the pull request's body. See briefs/arch-cleanup/A1-9-DONE.md for what the old suite held that the core does not.
//
// What the core does that the old suite did not know: a review that FOUND problems is sent back to coding by Rovara itself twice per approved plan (contracts workflow-autofix.ts:353, task-workflow.ts:659) before
// the owner is asked, so a finding reaches the owner on the third review of a task. The PROGRESS GUARD (workflow-autofix.ts `reviewMadeNoProgress`, owner decision 2026-12-06) ends that sooner: when the second review lists no fewer
// must-fix problems than the first (a problem that comes back counts once), Rovara asks at once, with the reason `no-progress`, so a finding that keeps coming back reaches the owner on the SECOND review. Each case therefore runs
// the real coding and review steps twice where it needs the owner to decide (a round that fixes some of the problems is a different case: see tests/unit/review-progress-guard.test.ts).
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { REASON_WORDS, STATUS_LINES, WORKFLOW_BLOCK_REASONS, WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE, openAskOf, openReviewFindings, type WorkflowSnapshot } from "../../packages/contracts/src/index.js";
import { FIND_TESTS_NOTE } from "../../packages/broker/src/core/build-step/prompts.js";
import { createJourneyWorld, type JourneyWorld } from "./harness/hosted-core.js";
import { findings, reviewerSteps, type ReviewerScript } from "./harness/reviews.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { planUntilCard, startTask } from "./harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

/** The coding step of round `round`: the worker's real bash tool writes health.txt, with different content each round so each round is new code (a new candidate). */
const code = (round: number) => [fauxAssistantMessage([fauxToolCall("bash", { command: `printf round${String(round)} > repo/demo/health.txt` })], { stopReason: "toolUse" }), fauxAssistantMessage("I changed the health file.")];

/** What the owner reads of the task: the workflow the web page is drawn from (the developer route's task read; its reviews, findings, decisions and block reason). */
async function flowOf(w: JourneyWorld, taskId: string): Promise<WorkflowSnapshot> {
  const read = await w.maya("GET", `/v1/dev/tasks/${taskId}`);
  expect(read.status, JSON.stringify(read.body).slice(0, 300)).toBe(200);
  return (read.body.task as { workflow: WorkflowSnapshot }).workflow;
}
/** What the owner reads of the task's standing (F2-B): the status line (state, reason, next) and the pill with the moves offered, from the task read. */
async function standingOf(w: JourneyWorld, taskId: string) {
  const read = await w.maya("GET", `/v1/dev/tasks/${taskId}`);
  expect(read.status, JSON.stringify(read.body).slice(0, 300)).toBe(200);
  const task = read.body.task as { statusView: { state: string; reason?: string; next?: string }; standing: { pill: { words: string }; actions: Array<{ id: string }> } };
  return { status: task.statusView, pill: task.standing.pill.words, actions: task.standing.actions.map((action) => action.id) };
}
/** What Rovara recorded about why it stopped and asked the owner (the ask card's record on the task row). */
const askOf = (w: JourneyWorld, taskId: string) => (w.harness.db.get(`DEVTASK#${taskId}`, "META") as { autofixAsk?: { reason: string; codes: string[]; workflowRevision: number } } | undefined)?.autofixAsk;
const operationsOf = (w: JourneyWorld, mode: string) => w.harness.db.find((row) => row.entityType === "OPERATION" && row.workflowMode === mode).map((row) => String(row.status));
const sources = (workflow: WorkflowSnapshot) => workflow.decisions.map((decision) => `${String(decision.source)}/${decision.decision}/${decision.actorRole}`);

/** Start a task, take it to the approved plan, and run the coding and review steps `rounds` times (each round's review answers by `script`); the reviews of the last round are what the owner reads. */
async function reviewed(w: JourneyWorld, script: ReviewerScript, rounds = 1): Promise<string> {
  const taskId = await startTask(w);
  await planUntilCard(w, taskId);
  await w.approvePlan(taskId);
  for (let round = 1; round <= rounds; round += 1) {
    const built = await w.runStep("IMPLEMENT", code(round));
    expect(built.operation.status, String(built.operation.error)).toBe("SUCCEEDED");
    const review = await w.runStep("REVIEW", reviewerSteps(script));
    expect(review.operation.status, String(review.operation.error)).toBe("SUCCEEDED");
  }
  return taskId;
}

/** The owner's Retry of the blocked reviews, as the web page sends it: the revision and the candidate it showed (manual-review.ts:46-53 refuses any other). */
const retryReviews = (w: JourneyWorld, taskId: string, flow: WorkflowSnapshot, overrides: { expectedRevision?: number } = {}) => w.maya("POST", `/v1/dev/tasks/${taskId}/workflow/retry`,
  { requestId: randomUUID(), instructions: "Run the reviews again.", expectedRevision: overrides.expectedRevision ?? flow.revision, candidateDigest: flow.candidate!.digest });

describe("journey 14: reviews in depth", () => {
  it("a code review whose answer cannot be read blocks the task and says so, nothing goes to the code host, Rovara does not retry by itself, and the owner's Retry runs the reviews again on the same code and opens the pull request", async () => {
    world = await createJourneyWorld();
    // The reviewer answers in prose, and again in prose when the worker asks for JSON (a prose answer is two calls).
    const taskId = await reviewed(world, { CODE: ["PROSE", "PROSE"] });
    const blocked = await flowOf(world, taskId);
    // The owner reads: the reviews are blocked, the code review has no verdict (UNKNOWN, INVALID_JSON), the security review passed.
    expect({ stage: blocked.stage, state: blocked.state, reason: blocked.blockReason }, "what the owner reads").toEqual({ stage: "REVIEW", state: "BLOCKED", reason: "the code review did not pass" });
    expect(blocked.reviews!.map((review) => `${review.role}:${review.status}:${String(review.failureReason)}`).sort(), "which review could not finish").toEqual(["CRITIC:UNKNOWN:INVALID_JSON", "SECURITY:PASS:undefined"]);
    expect(openReviewFindings(blocked), "no finding to resolve: the review gave none").toEqual([]);
    // An unreadable answer is a review nobody can use, so it asks the owner at once: Rovara does not rerun it by itself (workflow-autofix.ts:230-246, class `person`; only a timeout or a lost run is retried).
    expect({ reason: askOf(world, taskId)?.reason, codes: askOf(world, taskId)?.codes }, "Rovara asked, not retried").toEqual({ reason: "needs-a-person", codes: ["review-unusable"] });
    expect(sources(blocked), "no automatic decision was taken").toEqual(["undefined/APPROVE/TASK_OWNER"]);
    expect(operationsOf(world, "REVIEW"), "one review run so far").toEqual(["SUCCEEDED"]);
    expect({ pullRequests: world.harness.world.host.model.changeRequests.length, publishRuns: world.harness.db.find((row) => row.entityType === "OPERATION" && row.kind === "publish").length }, "nothing was sent to the code host").toEqual({ pullRequests: 0, publishRuns: 0 });
    // A Retry that was drawn for an older revision is refused in words and changes nothing; the page's own fence (manual-review.ts:52).
    const stale = await retryReviews(world, taskId, blocked, { expectedRevision: blocked.revision - 1 });
    expect({ status: stale.status, code: (stale.body.error as { code: string }).code, message: (stale.body.error as { message: string }).message }, "a stale Retry").toEqual({ status: 409, code: "IDEMPOTENCY_CONFLICT", message: "the review retry is stale; refresh the task and use its current candidate and revision" });
    expect((await flowOf(world, taskId)).revision, "nothing moved").toBe(blocked.revision);
    // The owner presses Retry: the reviews run again on the SAME code (the candidate does not change), no coding runs, and now the reviewer answers.
    const retried = await retryReviews(world, taskId, blocked);
    expect(retried.status, JSON.stringify(retried.body).slice(0, 300)).toBe(200);
    const again = await world.runStep("REVIEW", reviewerSteps({}));
    expect(again.operation.status, String(again.operation.error)).toBe("SUCCEEDED");
    const passed = await flowOf(world, taskId);
    expect({ stage: passed.stage, state: passed.state, sameCode: passed.candidate!.digest === blocked.candidate!.digest }, "the retry passed on the same code").toEqual({ stage: "PULL_REQUEST", state: "READY", sameCode: true });
    expect(operationsOf(world, "IMPLEMENT"), "Retry reviews wrote no code").toEqual(["SUCCEEDED"]);
    await world.publish();
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    world.proof.assertAllCore();
  }, 180_000);

  it("a security review that runs out of time is retried once by Rovara itself, and when it runs out of time again the owner is asked and Retry opens the pull request", async () => {
    // The worker's review time limit, short (as the old suite's reviewMs did); the faux security reviewer never answers until it is stopped.
    world = await createJourneyWorld({ workerTimeouts: { reviewMs: 1500 } });
    const taskId = await reviewed(world, { SECURITY: ["HANG"] });
    // A timeout is a hiccup, so Rovara reruns the reviews once by itself (workflow-autofix.ts:228 TIMEOUT is transient; :354 the retry limit is 1, task-workflow.ts:661).
    const retrying = await flowOf(world, taskId);
    expect({ stage: retrying.stage, state: retrying.state, decisions: sources(retrying) }, "Rovara reran the reviews by itself").toEqual({ stage: "REVIEW", state: "RUNNING", decisions: ["undefined/APPROVE/TASK_OWNER", "AUTO_RETRY/REQUEST_CHANGES/AGENTX"] });
    const second = await world.runStep("REVIEW", reviewerSteps({ SECURITY: ["HANG"] }));
    expect(second.operation.status, String(second.operation.error)).toBe("SUCCEEDED");
    const blocked = await flowOf(world, taskId);
    expect({ stage: blocked.stage, state: blocked.state, reason: blocked.blockReason }, "what the owner reads").toEqual({ stage: "REVIEW", state: "BLOCKED", reason: "the security review did not pass" });
    expect(blocked.reviews!.map((review) => `${review.role}:${review.status}:${String(review.failureReason)}`).sort(), "the security review ran out of time, the code review passed").toEqual(["CRITIC:PASS:undefined", "SECURITY:UNKNOWN:TIMEOUT"]);
    expect({ reason: askOf(world, taskId)?.reason, codes: askOf(world, taskId)?.codes }, "the one automatic retry is used, so the owner is asked").toEqual({ reason: "retry-limit", codes: ["review-run-failed"] });
    expect(world.harness.world.host.model.changeRequests.length, "nothing was sent to the code host").toBe(0);
    const retried = await retryReviews(world, taskId, blocked);
    expect(retried.status, JSON.stringify(retried.body).slice(0, 300)).toBe(200);
    expect((await world.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    expect(await flowOf(world, taskId), "the retry passed").toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    await world.publish();
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(operationsOf(world, "IMPLEMENT"), "no code was rewritten").toEqual(["SUCCEEDED"]);
    world.proof.assertAllCore();
  }, 180_000);

  it("a security finding is never advisory: the reviewer's advisory flag is ignored on it, a code finding marked advisory does not block; when Rovara's own fixing is done the security finding is a RISK, so the pull request is a draft that lists it and the task owner is asked on the Ask card (accepting it is the owner's, logged with the role)", async () => {
    world = await createJourneyWorld();
    // Both reviewers mark their one finding advisory, two rounds running (Rovara sends the first back to coding itself; the same finding again is no progress, so it asks).
    const taskId = await reviewed(world, { CODE: [findings("Code", 1, { advisory: true })], SECURITY: [findings("Security", 1, { severity: "HIGH", advisory: true })] }, 2);
    const flow = await flowOf(world, taskId);
    // One automatic send-back; the same finding again is no progress, so Rovara's own move at the end of its fixing comes: the risk is held for a person (never accepted by Rovara), the change goes on to its draft pull request, and no decision is taken for it.
    expect({ stage: flow.stage, state: flow.state, decisions: sources(flow) }, "one automatic send-back, then the risk is held").toEqual({ stage: "PULL_REQUEST", state: "READY",
      decisions: ["undefined/APPROVE/TASK_OWNER", "AUTO_FIX/REQUEST_CHANGES/AGENTX"] });
    expect(askOf(world, taskId), "Rovara does not stop to ask in its own words: the Ask card is the question").toBeUndefined();
    // task-workflow.ts `findingBlocks`: "A security finding is never advisory: the flag is ignored on it". The code review's advisory finding is kept and does not block.
    expect(flow.reviews!.map((review) => `${review.role}:${review.status}:${String(review.findings.length)}`).sort()).toEqual(["CRITIC:PASS:1", "SECURITY:FINDINGS:1"]);
    expect(flow.riskHold?.findings.map((finding) => `${finding.role}: ${finding.text}`), "the held risk is the security one").toEqual(["SECURITY: Security finding 1: line 1 is not trimmed."]);
    expect(flow.acceptedFindings ?? [], "nobody accepted it").toEqual([]);
    const pullRequest = await world.publish();
    const body = pullRequest.draft.body ?? "";
    expect(body, "the pull request lists the risk and says it waits for a person").toContain("- [security] Security finding 1: line 1 is not trimmed.");
    expect(body).toContain("waits for a person");
    expect(body).toContain("stays a draft");
    expect(body).not.toContain("accepted: ");
    const waiting = await flowOf(world, taskId);
    expect(waiting).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(openAskOf(waiting), "the Ask card asks for Accept risk, Send back or Stop").toMatchObject({ family: "risk", round: 1, policy: { kind: "risk", risk: "high", who: "task_owner" } });
    // A stale form changes nothing; the task owner's answer accepts the risk, and the record says who and in what role.
    const stale = await world.maya("POST", `/v1/dev/tasks/${taskId}/answers`, { requestId: randomUUID(), round: 2, answers: [{ questionId: "q1", optionId: "a" }] });
    expect(stale.status, JSON.stringify(stale.body).slice(0, 300)).toBe(409);
    const answered = await world.maya("POST", `/v1/dev/tasks/${taskId}/answers`, { requestId: randomUUID(), round: 1, answers: [{ questionId: "q1", optionId: "a" }] });
    expect(answered.status, JSON.stringify(answered.body).slice(0, 300)).toBe(200);
    const accepted = await flowOf(world, taskId);
    expect({ hold: accepted.riskHold, last: sources(accepted).at(-1), accepted: (accepted.acceptedFindings ?? []).map((entry) => entry.role), ask: openAskOf(accepted) }, "accepted by the task owner").toEqual({ hold: undefined,
      last: "FINDINGS/APPROVE/TASK_OWNER", accepted: ["SECURITY"], ask: undefined });
    world.proof.assertAllCore();
  }, 180_000);

  it("PROGRESS GUARD: a fix round that lowers the must-fix count is sent back again by Rovara; one that lists as many (or more) is not: Rovara's fixing ends there and nothing more is paid for", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await startTask(w);
    await planUntilCard(w, taskId);
    await w.approvePlan(taskId);
    // Round 1: the code review finds three problems. Round 2: the fix left one (fewer: progress), so Rovara sends it back again by itself. Round 3: the fix left one again (not fewer: no progress).
    const rounds: ReviewerScript[] = [{ CODE: [findings("Code", 3)] }, { CODE: [findings("Code", 1)] }, { CODE: [findings("Code", 1)] }];
    for (const [index, script] of rounds.entries()) {
      expect((await w.runStep("IMPLEMENT", code(index + 1))).operation.status).toBe("SUCCEEDED");
      expect((await w.runStep("REVIEW", reviewerSteps(script))).operation.status).toBe("SUCCEEDED");
      if (index === 1) {
        const second = await flowOf(w, taskId);
        expect({ stage: second.stage, state: second.state, decisions: sources(second) }, "the second round lowered the count, so Rovara sent it back a second time").toEqual({ stage: "IMPLEMENT", state: "RUNNING",
          decisions: ["undefined/APPROVE/TASK_OWNER", "AUTO_FIX/REQUEST_CHANGES/AGENTX", "AUTO_FIX/REQUEST_CHANGES/AGENTX"] });
        expect(askOf(w, taskId), "nothing was asked while there was progress").toBeUndefined();
      }
    }
    const flow = await flowOf(w, taskId);
    // The third round made no progress, so Rovara's own fixing ends there (no third send-back): the one problem left is a code objection that is not a risk, so it is left as a note and the change goes on to its pull request.
    expect({ stage: flow.stage, state: flow.state, open: openReviewFindings(flow).length, notes: (flow.acceptedFindings ?? []).length }, "the third round ends Rovara's fixing with the one problem left as a note").toEqual({ stage: "PULL_REQUEST", state: "READY", open: 0, notes: 1 });
    expect(askOf(w, taskId), "no question in Rovara's own words").toBeUndefined();
    expect(sources(flow).filter((source) => source.startsWith("AUTO_FIX")), "no third send-back was made").toHaveLength(2);
    expect(operationsOf(w, "IMPLEMENT"), "three coding rounds and no fourth").toHaveLength(3);
    w.proof.assertAllCore();
  }, 300_000);

  it("more blocking findings than Resolve findings takes (25: the code review's 20 and the security review's 5): at the end of Rovara's fixing the 20 code findings are notes on the pull request and the 5 security findings are held as risks, so nothing waits on a list the owner cannot resolve in one go", async () => {
    world = await createJourneyWorld();
    // A reviewer's report keeps at most 20 findings: 20 from the code review and 5 from the security review, two rounds running (the second lists as many as the first: no progress, so Rovara's fixing ends).
    const taskId = await reviewed(world, { CODE: [findings("Code", 20)], SECURITY: [findings("Security", 5)] }, 2);
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, notes: (flow.acceptedFindings ?? []).length, risks: flow.riskHold?.findings.length }, "20 notes, 5 risks held").toEqual({ stage: "PULL_REQUEST", state: "READY", notes: 20, risks: 5 });
    expect((flow.acceptedFindings ?? []).every((entry) => entry.role === "CRITIC"), "only the code findings are notes").toBe(true);
    const pullRequest = await world.publish();
    const body = pullRequest.draft.body ?? "";
    expect(body).toContain("5 risks the review could not settle wait for a person");
    expect(body).toContain("The reviews left 20 notes that are not risks");
    world.proof.assertAllCore();
  }, 180_000);

  it("a review that ends in objections that are not risks gives a normal pull request with the notes, and no question: the findings are Rovara's notes, the pull request says so (never that the owner accepted them), and nothing is held", async () => {
    world = await createJourneyWorld();
    const [first, second] = findings("Code", 2) as [ReturnType<typeof findings>[number], ReturnType<typeof findings>[number]];
    // Round 2's review raises the same two code findings (no progress), and Rovara's own fixing is done.
    const taskId = await reviewed(world, { CODE: [[first, second]] }, 2);
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, hold: flow.riskHold, notes: (flow.acceptedFindings ?? []).map((entry) => entry.text) }, "the two findings are notes").toEqual({ stage: "PULL_REQUEST", state: "READY", hold: undefined,
      notes: [first.text, second.text] });
    expect(sources(flow), "no decision was taken for the notes").toEqual(["undefined/APPROVE/TASK_OWNER", "AUTO_FIX/REQUEST_CHANGES/AGENTX"]);
    const pullRequest = await world.publish();
    const body = pullRequest.draft.body ?? "";
    expect(body).toContain("The reviews left 2 notes that are not risks");
    expect(body).toContain(first.text);
    expect(body).not.toContain("Owner accepted");
    const waiting = await flowOf(world, taskId);
    expect({ stage: waiting.stage, state: waiting.state, ask: openAskOf(waiting) }, "no question: the pull request just waits").toEqual({ stage: "WAIT_FOR_MERGE", state: "WAITING", ask: undefined });
    world.proof.assertAllCore();
  }, 240_000);

  it("a change too large to show the reviewers in full is said to the owner and in the pull request: both reviews are marked partial, and the pull request tells the reviewer to read the rest by hand", async () => {
    world = await createJourneyWorld();
    const taskId = await startTask(world);
    await planUntilCard(world, taskId);
    await world.approvePlan(taskId);
    // The reviewers are shown at most 120,000 bytes of the change (worker verification/review.ts:621); the coding step may hand over at most 200,000 (broker services/callbacks.ts:74,160: a bigger change fails
    // the coding step, see A1-9-DONE.md). A file of 3,000 lines is in between.
    // The file goes through the worker's real write tool, its whole content in the model's tool call (as the old suite's 5.12 wrote it through the model's edits), so the run's event log is under test too.
    const bigFile = `${Array.from({ length: 3000 }, (_, index) => `export const line${String(index)} = 1; // ${"x".repeat(30)}`).join("\n")}\n`;
    const built = await world.runStep("IMPLEMENT", [fauxAssistantMessage([fauxToolCall("write", { path: "repo/demo/big.ts", content: bigFile })], { stopReason: "toolUse" }), fauxAssistantMessage("I added the big file.")]);
    expect(built.operation.status, String(built.operation.error)).toBe("SUCCEEDED");
    // Old 5.12's guard: the run's event log stayed small, no event near DynamoDB's 400 KB item limit and no streamed copy of every prefix of the big write (operation events: task-flow/keys.ts:15-16).
    const events = world.harness.db.find((item) => typeof item.sk === "string" && item.sk.startsWith("EVENT#")).map((item) => Buffer.byteLength(JSON.stringify(item), "utf8"));
    expect(events.length, "the run's events are stored").toBeGreaterThan(0);
    expect(Math.max(...events), "no event near the item limit").toBeLessThan(80 * 1024);
    expect(events.reduce((total, size) => total + size, 0), "no streamed copy of the big write").toBeLessThan(512 * 1024);
    const size = statSync(join(world.repository, "big.ts")).size;
    expect(size, "the file is more than the reviewers are shown and less than the coding step can hand over").toBeGreaterThan(120_000);
    expect(size + 3_000, "with the diff's one marker per line, under what the coding step can hand over").toBeLessThan(200_000);
    expect((await world.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, partial: flow.reviews!.map((review) => `${review.role}:${review.status}:${String(review.partialDiff)}`).sort() }, "the reviews passed, and both saw part of the change").toEqual({ stage: "PULL_REQUEST", state: "READY", partial: ["CRITIC:PASS:true", "SECURITY:PASS:true"] });
    const pullRequest = await world.publish();
    const body = pullRequest.draft.body ?? "";
    expect(body, "the pull request's summary").toContain("**The reviews saw only part of the change.**");
    // workflow-pull-request-body.ts:198-209 and pull-request-feedback-section.ts:208.
    expect(body, "the pull request's reviewer instruction").toContain("The change was too large to show the reviewers in full, so the reviews covered only part of it. Review the rest by hand.");
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    world.proof.assertAllCore();
  }, 180_000);

  it("a review run that returns only one of its two reports is said to be incomplete: Rovara reruns it once by itself, then asks, and Retry runs the reviews again on the same code with no new coding", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await startTask(w);
    await planUntilCard(w, taskId);
    await w.approvePlan(taskId);
    // The worker's result for the review step reaches the real route with the security report missing (an older or odd worker); every other result passes untouched.
    const dropSecurity = (body: Record<string, unknown>): Record<string, unknown> => {
      const result = body.result as { workflowReviews?: Array<{ role: string }> } | undefined;
      return result?.workflowReviews === undefined ? body : { ...body, result: { ...result, workflowReviews: result.workflowReviews.filter((review) => review.role !== "SECURITY") } };
    };
    w.tamperWithResults(dropSecurity);
    expect((await w.runStep("IMPLEMENT", code(1))).operation.status).toBe("SUCCEEDED");
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    expect(w.tampered.count, "the worker's review result did lose a report on its way").toBeGreaterThan(0);
    // A missing report is a hiccup, not a verdict (workflow-autofix.ts:233, `review-not-run` is transient): Rovara reruns the reviews once by itself, and that one is incomplete too.
    const rerun = await flowOf(w, taskId);
    expect({ stage: rerun.stage, state: rerun.state, decisions: sources(rerun) }, "Rovara reran the reviews").toEqual({ stage: "REVIEW", state: "RUNNING", decisions: ["undefined/APPROVE/TASK_OWNER", "AUTO_RETRY/REQUEST_CHANGES/AGENTX"] });
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    const blocked = await flowOf(w, taskId);
    // build-step/results.ts:394-398: exactly the reviews the step asks for; anything else blocks with these words, and no review of the run is kept.
    expect({ stage: blocked.stage, state: blocked.state, reason: blocked.blockReason, kept: blocked.reviews ?? [] }, "what the owner reads").toEqual({ stage: "REVIEW", state: "BLOCKED", reason: WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE, kept: [] });
    expect({ reason: askOf(w, taskId)?.reason, codes: askOf(w, taskId)?.codes }, "the one automatic retry is used, so the owner is asked").toEqual({ reason: "retry-limit", codes: ["review-not-run"] });
    expect({ pullRequests: w.harness.world.host.model.changeRequests.length, publishRuns: w.harness.db.find((row) => row.entityType === "OPERATION" && row.kind === "publish").length }, "nothing was sent to the code host").toEqual({ pullRequests: 0, publishRuns: 0 });
    // The worker is whole again; the owner's Retry runs both reviews on the same candidate and both reports are the new run's.
    w.tamperWithResults(undefined);
    const retried = await retryReviews(w, taskId, blocked);
    expect(retried.status, JSON.stringify(retried.body).slice(0, 300)).toBe(200);
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    const passed = await flowOf(w, taskId);
    const latest = w.harness.db.find((row) => row.entityType === "OPERATION" && row.workflowMode === "REVIEW").sort((left, right) => Number(left.eventSequence) - Number(right.eventSequence)).at(-1)!;
    expect({ stage: passed.stage, state: passed.state, sameCode: passed.candidate!.digest === blocked.candidate!.digest, roles: passed.reviews!.map((review) => `${review.role}:${review.operationId === latest.id}`).sort() },
      "both reports, from the retry, on the same code").toEqual({ stage: "PULL_REQUEST", state: "READY", sameCode: true, roles: ["CRITIC:true", "SECURITY:true"] });
    expect(operationsOf(w, "IMPLEMENT"), "no code was rewritten").toEqual(["SUCCEEDED"]);
    expect(operationsOf(w, "REVIEW"), "three review runs: two incomplete, one whole").toEqual(["SUCCEEDED", "SUCCEEDED", "SUCCEEDED"]);
    await w.publish();
    expect(w.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    w.proof.assertAllCore();
  }, 180_000);

  it("reviews that cannot be started (the table throttles every write that starts them) are said to be so once Rovara gives up, with Retry; and Retry works once the table answers", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await startTask(w);
    await planUntilCard(w, taskId);
    await w.approvePlan(taskId);
    // Every write that would start the reviews' run is throttled, for as long as the table refuses.
    const stopRefusing = w.refuseWrites((request) => request.includes('"workflowMode":{"S":"REVIEW"}'));
    expect((await w.runStep("IMPLEMENT", code(1))).operation.status).toBe("SUCCEEDED");
    // The first start failed: the reviews are due again, and no review run exists.
    const waiting = await flowOf(w, taskId);
    expect({ stage: waiting.stage, state: waiting.state, reviewRuns: operationsOf(w, "REVIEW") }, "the reviews are due, not started").toEqual({ stage: "REVIEW", state: "WAITING", reviewRuns: [] });
    // The recovery sweep tries again with a growing wait, then gives up and says so (the sweep is the deployment's own schedule; the clock is the world's).
    let trying: Awaited<ReturnType<typeof standingOf>> | undefined;
    for (let sweep = 0; sweep < 12 && (await flowOf(w, taskId)).state === "WAITING"; sweep += 1) {
      w.harness.world.clock.advance(16 * 60_000);
      await w.harness.runtime.flow.sweepOnce();
      // After the first failed retry and while the sweep still has attempts left (F2-B): the owner reads Waiting with the table's fixed words, is asked nothing, and the storage error's text is not shown.
      if (sweep === 0 && (await flowOf(w, taskId)).state === "WAITING") trying = await standingOf(w, taskId);
    }
    expect({ state: trying?.status.state, reason: trying?.status.reason, pill: trying?.pill, retry: trying?.actions.includes("task.review") }, "still trying: waiting, nobody is asked").toEqual({ state: "checking", reason: REASON_WORDS.waitStartReviews, pill: "Waiting", retry: false });
    expect(JSON.stringify(trying), "the storage error is not shown while trying").not.toContain("ProvisionedThroughputExceededException");
    const gaveUp = await flowOf(w, taskId);
    // stage-machine.ts:457-466 (F2-B): after DISPATCH_ROW_ATTEMPTS_MAX failed starts the row is given up and the owner reads the table's fixed words (WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart: "Rovara could not start the reviews. Press Retry.");
    // the storage error's own text stays in the dispatch row and the log, never in what a person reads.
    expect({ stage: gaveUp.stage, state: gaveUp.state, reason: gaveUp.blockReason }, "what the owner reads once Rovara gives up").toEqual({ stage: "REVIEW", state: "BLOCKED", reason: WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart });
    expect(gaveUp.blockReason, "the raw storage text is not what the owner reads").not.toMatch(/DynamoDB|ProvisionedThroughput/u);
    const gaveUpStanding = await standingOf(w, taskId);
    expect(gaveUpStanding, "Needs you, in the table's words, with Retry offered").toMatchObject({ status: { state: "needs_you", reason: STATUS_LINES.reviewsCouldNotStart.reason, next: STATUS_LINES.reviewsCouldNotStart.next }, pill: "Needs you" });
    expect(gaveUpStanding.actions, "Retry reviews is offered").toContain("task.review");
    expect(JSON.stringify(gaveUpStanding), "no raw storage text anywhere in what the owner reads").not.toMatch(/DynamoDB|ProvisionedThroughput/u);
    expect({ reviewRuns: operationsOf(w, "REVIEW"), pullRequests: w.harness.world.host.model.changeRequests.length }, "nothing ran, nothing was sent to the code host").toEqual({ reviewRuns: [], pullRequests: 0 });
    // The table answers again; the owner's Retry starts the reviews, which run on the same code and open the pull request.
    stopRefusing();
    const retried = await retryReviews(w, taskId, gaveUp);
    expect(retried.status, JSON.stringify(retried.body).slice(0, 300)).toBe(200);
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    const passed = await flowOf(w, taskId);
    expect({ stage: passed.stage, state: passed.state, sameCode: passed.candidate!.digest === gaveUp.candidate!.digest }).toEqual({ stage: "PULL_REQUEST", state: "READY", sameCode: true });
    await w.publish();
    expect(w.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    w.proof.assertAllCore();
  }, 180_000);

  it("an older issue in a file the change never touched is noted and does not block, and the pull request says how many earlier issues were noted", async () => {
    world = await createJourneyWorld();
    // The reviewer reports a PRE_EXISTING issue in a file that is not in the change: it stays PRE_EXISTING (worker verification/review.ts:648-657) and never blocks (task-workflow.ts:273-275).
    const taskId = await reviewed(world, { CODE: [[{ text: "farewell takes an untyped name.", origin: "PRE_EXISTING", severity: "LOW", file: "repo/demo/farewell.ts", line: 1 }]] });
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, open: openReviewFindings(flow), reviews: flow.reviews!.map((review) => `${review.role}:${review.status}:${String(review.findings.length)}`).sort() }, "noted, not blocking").toEqual({ stage: "PULL_REQUEST", state: "READY", open: [], reviews: ["CRITIC:PASS:1", "SECURITY:PASS:0"] });
    expect(sources(flow), "Rovara did not send it back").toEqual(["undefined/APPROVE/TASK_OWNER"]);
    const pullRequest = await world.publish();
    // workflow-pull-request-body.ts:201: "N earlier issue(s) noted".
    expect((pullRequest.draft.body ?? "").split("\n"), "the pull request's reviews line").toContain("Reviews: code review passed; security review passed; 1 earlier issue noted");
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    world.proof.assertAllCore();
  }, 180_000);

  it("a too-large change is refused: a change whose diff is over 200,000 bytes cannot be handed over, the coding step fails with the artifact refusal, the task reads blocked at coding, and no review runs (KNOWN LIMIT: LARGE-CHANGE-REFUSAL gives it a stable code and a Needs you; then these expectations flip)", async () => {
    world = await createJourneyWorld();
    const taskId = await startTask(world);
    await planUntilCard(world, taskId);
    await world.approvePlan(taskId);
    // 4,000 lines of 61 bytes: a diff of about 247,000 bytes. The worker posts the diff as the artifact `workspace.diff`; the broker takes at most PLAN_MAX_BYTES = 200,000 of any artifact (services/callbacks.ts:74,148-160).
    const tooBig = String.raw`printf ok > repo/demo/health.txt && node -e 'const fs=require("fs");fs.writeFileSync("repo/demo/big.ts",Array.from({length:4000},(_,i)=>"export const line"+i+" = 1; // "+"x".repeat(30)).join("\n")+"\n")'`;
    const built = await world.runStep("IMPLEMENT", [fauxAssistantMessage([fauxToolCall("bash", { command: tooBig })], { stopReason: "toolUse" }), fauxAssistantMessage("I added the big file.")]);
    // TODAY: the run FAILED with the broker's own refusal inside the worker's error text (HTTP 400, CONFIG_INVALID, "the artifact is too large"); there is no code of its own for it and the owner is not told what to do.
    expect(built.operation.status, "the coding run failed").toBe("FAILED");
    expect(String(built.operation.error), "with the artifact refusal").toMatch(/\/artifacts HTTP 400: .*"code":"CONFIG_INVALID".*"message":"the artifact is too large"/u);
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, reason: flow.blockReason, reviews: flow.reviews ?? [] }, "what the owner reads: blocked at coding in generic words").toEqual({ stage: "IMPLEMENT", state: "BLOCKED", reason: "The build step failed.", reviews: [] });
    expect({ reviewRuns: operationsOf(world, "REVIEW"), pullRequests: world.harness.world.host.model.changeRequests.length }, "nothing was reviewed or sent").toEqual({ reviewRuns: [], pullRequests: 0 });
    world.proof.assertAllCore();
  }, 180_000);

  it("a blocked review (its answer unreadable) is Needs you for the owner: the status line says the review could not finish and to retry it, Retry reviews is offered; the task read's own block reason is still the generic one, and the owner's decision list holds no card for it", async () => {
    world = await createJourneyWorld();
    const taskId = await reviewed(world, { CODE: ["PROSE", "PROSE"] });
    const read = (await world.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { status: string; workflow: WorkflowSnapshot };
    // The workflow's own block reason is unchanged (the review never gave a verdict; its failure reason, INVALID_JSON, is on the review), and the task's status reads SUCCEEDED while it waits for the owner at the reviews.
    expect({ status: read.status, stage: read.workflow.stage, state: read.workflow.state, reason: read.workflow.blockReason, failure: read.workflow.reviews!.find((review) => review.role === "CRITIC")?.failureReason },
      "the task read").toEqual({ status: "SUCCEEDED", stage: "REVIEW", state: "BLOCKED", reason: "the code review did not pass", failure: "INVALID_JSON" });
    // F2-B: what the owner is told is the table's words, Needs you, with Retry reviews offered (an unfinished review: no send back, no stop).
    const standing = await standingOf(world, taskId);
    expect({ status: standing.status, pill: standing.pill }, "the owner is told why a person is needed").toEqual({ status: { state: "needs_you", reason: STATUS_LINES.reviewCouldNotFinish.reason, next: STATUS_LINES.reviewCouldNotFinish.next, nextOthers: STATUS_LINES.reviewCouldNotFinish.nextOthers }, pill: "Needs you" });
    expect(standing.actions, "Retry reviews is offered").toContain("task.review");
    // The owner's list of decisions waiting for them does not hold it (the ask is recorded on the task row only).
    const cards = await world.maya("GET", "/v1/app/decisions");
    expect(cards.status).toBe(200);
    expect((cards.body.cards as Array<{ taskId?: string }>).filter((card) => card.taskId === taskId), "no decision card for the blocked review").toEqual([]);
    expect(cards.body.total, "nothing waits in the owner's list").toBe(0);
    expect(askOf(world, taskId), "the ask exists only on the task row").toMatchObject({ reason: "needs-a-person", codes: ["review-unusable"] });
    world.proof.assertAllCore();
  }, 180_000);

  it("a REVIEW-ONLY task (the approved plan names no automated check) whose review run returns one report of two: the same incomplete-reviews block, the task says it is checked by review only, and Retry opens a pull request that says so", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await startTask(w);
    // Review only is not a task kind or a start option: any task started the usual way is one when its approved plan names no check and the project selects none (contracts task-workflow.ts:786-788
    // `workflowIsReviewOnly`; the core runs it in build-step/start.ts:409-418, results.ts:195-297). The plan says why it has no check (`none_reason`).
    const noCheckPlan = planAnswer(planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health. The change is in health.txt, and tests/health.test.ts covers it." }] }),
      { checks: { checks: [], none_reason: "The change is a data file that no project command exercises." } });
    await planUntilCard(w, taskId, { plan: noCheckPlan });
    await w.approvePlan(taskId);
    const dropSecurity = (body: Record<string, unknown>): Record<string, unknown> => {
      const result = body.result as { workflowReviews?: Array<{ role: string }> } | undefined;
      return result?.workflowReviews === undefined ? body : { ...body, result: { ...result, workflowReviews: result.workflowReviews.filter((review) => review.role !== "SECURITY") } };
    };
    w.tamperWithResults(dropSecurity);
    expect((await w.runStep("IMPLEMENT", code(1))).operation.status).toBe("SUCCEEDED");
    const review = await flowOf(w, taskId);
    // No check ran and none was asked for: the task is on to the reviews, recorded as review only.
    expect({ reviewOnly: (review.verification as { reviewOnly?: boolean } | undefined)?.reviewOnly, results: review.verification?.results.length, none: review.checkPolicy?.noneReason }, "recorded as review only").toEqual({ reviewOnly: true, results: 0, none: "The change is a data file that no project command exercises." });
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    expect(w.tampered.count, "the worker's review result did lose a report on its way").toBeGreaterThan(0);
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    const blocked = await flowOf(w, taskId);
    // Today's words are the same as for any task (the Slack thread's "No automated check applied, and the reviews couldn't finish" is not the task read's; workflow-messages.ts:529 is the old thread's).
    expect({ stage: blocked.stage, state: blocked.state, reason: blocked.blockReason, reviewOnly: (blocked.verification as { reviewOnly?: boolean } | undefined)?.reviewOnly }, "what the owner reads").toEqual({ stage: "REVIEW", state: "BLOCKED",
      reason: WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE, reviewOnly: true });
    expect({ reason: askOf(w, taskId)?.reason, codes: askOf(w, taskId)?.codes }, "Rovara asked after its one retry").toEqual({ reason: "retry-limit", codes: ["review-not-run"] });
    expect(w.harness.world.host.model.changeRequests.length, "nothing was sent to the code host").toBe(0);
    w.tamperWithResults(undefined);
    const retried = await retryReviews(w, taskId, blocked);
    expect(retried.status, JSON.stringify(retried.body).slice(0, 300)).toBe(200);
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    expect(await flowOf(w, taskId), "the retry passed on the same code").toMatchObject({ stage: "PULL_REQUEST", state: "READY", candidate: { digest: blocked.candidate!.digest } });
    const pullRequest = await w.publish();
    // pull-request-layout.ts and risk.ts: a task with nothing run says in its pull request, at the top, that it is not verified, why, and that it was checked by review only.
    const body = pullRequest.draft.body ?? "";
    expect(body, "the pull request says it is review only").toContain("## Not verified: no tests ran");
    expect(body).toContain("No tests ran on this change, so it was checked by review only.");
    expect(body).toContain("**Not verified: no tests ran.** Rovara found no tests or checks it could run for this change and the builder ran none");
    expect(body).toContain("Why: The change is a data file that no project command exercises.");
    expect(operationsOf(w, "IMPLEMENT"), "no code was rewritten").toEqual(["SUCCEEDED"]);
    w.proof.assertAllCore();
  }, 180_000);

  /** A coding step whose builder wrote a test file and ran it itself, the one thing Rovara reruns when no check is selected. `passes` picks whether that test ends well. */
  const codeWithOwnTest = (passes: boolean) => {
    const body = passes ? "()=>{}" : "()=>{throw new Error('broken')}";
    // Two calls, one after the other: Rovara only records a test command that is a call of its own (a chain with a write in it is not one).
    const write = `printf round1 > repo/demo/health.txt && printf "require('node:test')('health',${body})" > repo/demo/health.test.js`;
    return [fauxAssistantMessage([fauxToolCall("bash", { command: write })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxToolCall("bash", { command: "node --test repo/demo/health.test.js" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("I changed the health file and ran a test for it.")];
  };
  const noCheckTask = async (w: JourneyWorld, builder: ReturnType<typeof codeWithOwnTest>) => {
    const taskId = await startTask(w);
    await planUntilCard(w, taskId, { plan: planAnswer(planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health. The change is in health.txt, and tests/health.test.ts covers it." }] }), { checks: { checks: [], none_reason: "The change is a data file that no project command exercises." } }) });
    await w.approvePlan(taskId);
    expect((await w.runStep("IMPLEMENT", builder)).operation.status).toBe("SUCCEEDED");
    expect((await w.runStep("REVIEW", reviewerSteps({}))).operation.status).toBe("SUCCEEDED");
    return taskId;
  };

  it("never quietly unverified: a task with no selected check is checked by rerunning the test the builder found and ran, and its pull request says so", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await noCheckTask(w, codeWithOwnTest(true));
    const flow = await flowOf(w, taskId);
    const verification = flow.verification as { reviewOnly?: boolean; results: unknown[]; agentRerun?: Array<{ command: string; status: string }> } | undefined;
    expect({ reviewOnly: verification?.reviewOnly, results: verification?.results.length }, "still no selected check").toEqual({ reviewOnly: true, results: 0 });
    expect(verification?.agentRerun, "Rovara reran the builder's own test commands, and it passed").toEqual([{ command: expect.stringContaining("node --test") as unknown, status: "PASS" }]);
    expect(flow).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    const body = (await w.publish()).draft.body ?? "";
    expect(body).toContain("Checked by rerunning the tests Rovara found and ran: ");
    expect(body).toContain("node --test");
    expect(body, "a rerun that passed is not called unverified").not.toContain("Not verified");
    w.proof.assertAllCore();
  }, 180_000);

  it("never quietly unverified: the builder of a task with no selected check is told to find and run the repository's tests, and the builder of a task with checks is not", async () => {
    world = await createJourneyWorld();
    const w = world;
    const noCheck = await startTask(w);
    await planUntilCard(w, noCheck, { plan: planAnswer(planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health. The change is in health.txt, and tests/health.test.ts covers it." }] }), { checks: { checks: [], none_reason: "The change is a data file that no project command exercises." } }) });
    await w.approvePlan(noCheck);
    const told = String(((await w.dispatchOnly("IMPLEMENT")).invocation.payload as unknown as { prompt: string }).prompt);
    expect(told).toContain(FIND_TESTS_NOTE);
    w.proof.assertAllCore();
  }, 180_000);

  it("never quietly unverified: a task whose plan selects a check gets the coding prompt it always had", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await startTask(w);
    await planUntilCard(w, taskId);
    await w.approvePlan(taskId);
    const told = String(((await w.dispatchOnly("IMPLEMENT")).invocation.payload as unknown as { prompt: string }).prompt);
    expect(told).not.toContain(FIND_TESTS_NOTE);
    w.proof.assertAllCore();
  }, 180_000);

  it("never quietly unverified: a rerun that fails is on the pull request as a warning and is not called verified", async () => {
    world = await createJourneyWorld();
    const w = world;
    const taskId = await noCheckTask(w, codeWithOwnTest(false));
    const verification = (await flowOf(w, taskId)).verification as { agentRerun?: Array<{ command: string; status: string }> } | undefined;
    expect(verification?.agentRerun, "the rerun failed").toEqual([{ command: expect.stringContaining("node --test") as unknown, status: "FAILED" }]);
    const body = (await w.publish()).draft.body ?? "";
    expect(body).toContain("Not verified: none of the tests Rovara found and ran passed on its rerun");
    expect(body).not.toContain("Checked by rerunning the tests Rovara found and ran");
    w.proof.assertAllCore();
  }, 180_000);

  it("who may answer the Ask a held risk raises (owner decision G1206-256: only the people on the task): an org owner and a project admin who are not on its People list are refused and nothing is written; the task owner accepts", async () => {
    world = await createJourneyWorld();
    // A security finding is a risk: when Rovara's own fixing is done it is held, and the draft pull request waits on the Ask card.
    const taskId = await reviewed(world, { SECURITY: [findings("Security", 1, { severity: "HIGH" })] }, 2);
    await world.publish();
    const flow = await flowOf(world, taskId);
    const ask = openAskOf(flow);
    expect({ stage: flow.stage, state: flow.state, family: ask?.family }).toEqual({ stage: "WAIT_FOR_MERGE", state: "WAITING", family: "risk" });
    const route = `/v1/dev/tasks/${taskId}/answers`;
    const accept = () => ({ requestId: randomUUID(), round: ask!.round, answers: [{ questionId: "q1", optionId: "a" }] });
    const orgOwner = world.addWebPerson({ name: "Olga Owner", subject: "olga", role: "owner", grant: "developer" });
    const admin = world.addWebPerson({ name: "Pat Admin", subject: "pat", role: "member", grant: "administrator" });
    // Neither may read a task whose People list does not name them (the one read rule), so each is told what a missing task tells them; a reader who may see the task is refused in fixed words instead (ask-card-risk.test.ts).
    for (const [who, person] of [["an org owner not on People", orgOwner], ["a project admin not on People", admin]] as const) {
      const refused = await person.ask("POST", route, accept());
      expect({ status: refused.status, code: (refused.body.error as { code: string }).code }, who).toEqual({ status: 404, code: "TASK_NOT_FOUND" });
    }
    const untouched = await flowOf(world, taskId);
    expect({ revision: untouched.revision, hold: untouched.riskHold !== undefined, accepted: untouched.acceptedFindings ?? [] }, "nothing was written").toEqual({ revision: flow.revision, hold: true, accepted: [] });
    const accepted = await world.maya("POST", route, accept());
    expect(accepted.status, JSON.stringify(accepted.body).slice(0, 300)).toBe(200);
    const after = await flowOf(world, taskId);
    expect({ hold: after.riskHold, last: sources(after).at(-1) }, "accepted by the task owner").toEqual({ hold: undefined, last: "FINDINGS/APPROVE/TASK_OWNER" });
    world.proof.assertAllCore();
  }, 180_000);
});
