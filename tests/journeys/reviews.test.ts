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
import { REASON_WORDS, STATUS_LINES, WORKFLOW_BLOCK_REASONS, WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE, openReviewFindings, type WorkflowSnapshot } from "../../packages/contracts/src/index.js";
import { FIND_TESTS_NOTE } from "../../packages/broker/src/core/build-step/prompts.js";
import { createJourneyWorld, type JourneyWorld } from "./harness/hosted-core.js";
import { MAYA, bearerFor } from "../support/developer-task-broker.js";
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

/** The answer to every open finding as `action`, at the revision and candidate the owner saw. */
const answers = (flow: WorkflowSnapshot, action: "ACCEPT" | "FIX", note: string, count?: number) => ({ requestId: randomUUID(), expectedRevision: flow.revision, candidateDigest: flow.candidate!.digest,
  resolutions: openReviewFindings(flow).slice(0, count).map((finding) => ({ findingId: finding.findingId, action, note })) });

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

  it("a security finding is never advisory: the reviewer's advisory flag is ignored on it and it blocks, a code finding marked advisory does not; a tool token cannot accept it (the web page alone can), and the pull request says the owner accepted it", async () => {
    world = await createJourneyWorld();
    // Both reviewers mark their one finding advisory, two rounds running (Rovara sends the first back to coding itself; the same finding again is no progress, so it asks).
    const taskId = await reviewed(world, { CODE: [findings("Code", 1, { advisory: true })], SECURITY: [findings("Security", 1, { severity: "HIGH", advisory: true })] }, 2);
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, reason: flow.blockReason, decisions: sources(flow) }, "one automatic send-back, then the owner").toEqual({ stage: "REVIEW", state: "BLOCKED", reason: "the security review did not pass",
      decisions: ["undefined/APPROVE/TASK_OWNER", "AUTO_FIX/REQUEST_CHANGES/AGENTX"] });
    expect(askOf(world, taskId), "Rovara stopped because the fix round did not lower the must-fix count").toMatchObject({ reason: "no-progress", codes: ["review-findings"] });
    // task-workflow.ts:273-275 `findingBlocks`: "A security finding is never advisory: the flag is ignored on it". The code review's advisory finding is kept and does not block.
    expect(flow.reviews!.map((review) => `${review.role}:${review.status}:${String(review.findings.length)}`).sort()).toEqual(["CRITIC:PASS:1", "SECURITY:FINDINGS:1"]);
    const open = openReviewFindings(flow);
    expect(open.map((finding) => `${finding.role}: ${finding.text}`), "the only blocking finding is the security one").toEqual(["SECURITY: Security finding 1: line 1 is not trimmed."]);
    // A tool's token (the laptop's CLI, an AI tool) may not accept a security finding: refused in fixed words, nothing written (security-accept.ts:18-25; the developer route is always `api-token`: dev-routes.ts:512).
    const viaTool = await world.maya("POST", `/v1/dev/tasks/${taskId}/workflow/review-findings`, answers(flow, "ACCEPT", "Known."));
    expect({ status: viaTool.status, code: (viaTool.body.error as { code: string }).code, message: (viaTool.body.error as { message: string }).message }, "a tool's accept").toEqual({ status: 403, code: "FORBIDDEN", message: "Accepting a security finding needs the Rovara web page" });
    const untouched = await flowOf(world, taskId);
    expect({ revision: untouched.revision, accepted: untouched.acceptedFindings ?? [], state: untouched.state }, "nothing was written").toEqual({ revision: flow.revision, accepted: [], state: "BLOCKED" });
    // The task page's own route accepts it, with the owner's reason (dev-routes.ts:738-741, via "page"); the draft pull request is due.
    // ONE DOOR: the page's own route holds the door's rules, so without the tick it is refused and nothing is written.
    const noTick = await world.maya("POST", `/v1/app/tasks/${taskId}/review-findings`, answers(flow, "ACCEPT", "Known."));
    expect({ status: noTick.status, code: (noTick.body.error as { code?: string } | undefined)?.code }, "no tick").toEqual({ status: 400, code: "TASK_ACTION_NEEDS_INPUT" });
    expect((await flowOf(world, taskId)).acceptedFindings ?? [], "nothing was written").toEqual([]);
    const viaPage = await world.maya("POST", `/v1/app/tasks/${taskId}/review-findings`, { ...answers(flow, "ACCEPT", "Known."), securityAck: "accept_risk" });
    expect(viaPage.status, JSON.stringify(viaPage.body).slice(0, 300)).toBe(200);
    const accepted = await flowOf(world, taskId);
    expect({ stage: accepted.stage, state: accepted.state, last: sources(accepted).at(-1), reasons: (accepted.acceptedFindings ?? []).map((entry) => `${entry.role}:${entry.reason}`) }, "accepted by the owner on the page").toEqual({ stage: "PULL_REQUEST", state: "READY", last: "FINDINGS/APPROVE/TASK_OWNER", reasons: ["SECURITY:Known."] });
    const pullRequest = await world.publish();
    const body = pullRequest.draft.body ?? "";
    expect(body, "the pull request says the owner accepted it, who, and where").toContain("- [security] Security finding 1: line 1 is not trimmed. — accepted: Known. (by Maya Chen via the task page)");
    expect(body).toContain("Security review passed after the owner accepted its findings.");
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    world.proof.assertAllCore();
  }, 180_000);

  it("the action door accepts a security finding from the web page (K1, K4, K5): a reason and the tick are required, the confirm names the security finding, and the view records who accepted it and on what the pull request opens", async () => {
    world = await createJourneyWorld({ page: true });
    const taskId = await reviewed(world, { CODE: [], SECURITY: [findings("Security", 1, { severity: "HIGH" })] }, 2);
    const flow = await flowOf(world, taskId);
    const [finding] = openReviewFindings(flow);
    expect(finding!.role).toBe("SECURITY");
    const door = `/v1/dev/tasks/${taskId}/actions/findings.resolve`;
    const requestId = randomUUID();
    const values = { [finding!.findingId]: "ACCEPT", [`${finding!.findingId}#note`]: "Test fixture only; rotated before launch." };
    // The first press shows the confirm: it asks for the tick in the form, in Code's words, and writes nothing.
    const asked = await world.maya("POST", door, { requestId, values });
    expect(asked.status, JSON.stringify(asked.body).slice(0, 400)).toBe(200);
    expect(asked.body).toMatchObject({ confirm: expect.any(String) as string, confirmDigest: expect.any(String) as string });
    const tick = (asked.body.fields as Array<{ id: string; heading?: string; required?: boolean }> | undefined)?.find((field) => field.id === "security_ack");
    expect(tick, "the form asks for the tick").toMatchObject({ heading: "You are accepting a security finding", required: true });
    // Confirmed without the tick: refused, nothing written.
    const noTick = await world.maya("POST", door, { requestId, values, confirmed: true, confirmDigest: asked.body.confirmDigest });
    expect({ status: noTick.status, code: (noTick.body.error as { code: string }).code }).toEqual({ status: 400, code: "TASK_ACTION_NEEDS_INPUT" });
    expect((await flowOf(world, taskId)).acceptedFindings ?? []).toEqual([]);
    // K1 (review): the same person through the same door with the Rovara CLI's own token (a signed-in person, not the web app's client), tick and reason included, is not the page: the web app's client comes only from the verified
    // client's registration, never from a header the caller sends (an origin, a user agent or a made-up "web app" header). Refused in the fixed words, nothing written.
    const handler = world.handler;
    const asTool = async (body: unknown) => {
      const response = await handler({ version: "2.0", rawPath: door, rawQueryString: "", headers: { authorization: await bearerFor(MAYA), origin: "https://cloud.example.com", "user-agent": "Mozilla/5.0", "x-rovara-web-app": "true", "x-rovara-client": "web-app" }, body: JSON.stringify(body), requestContext: { requestId: randomUUID(), http: { method: "POST" } } });
      return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
    };
    const toolAsked = await asTool({ requestId: randomUUID(), values: { ...values, security_ack: "accept_risk", webApp: "true", via: "page" } });
    expect(toolAsked.status, JSON.stringify(toolAsked.body).slice(0, 400)).toBe(200);
    const tool = await asTool({ requestId: randomUUID(), values: { ...values, security_ack: "accept_risk", webApp: "true", via: "page" }, confirmed: true, confirmDigest: toolAsked.body.confirmDigest });
    expect({ status: tool.status, code: (tool.body.error as { code?: string } | undefined)?.code, said: JSON.stringify(tool.body).includes("A security finding is accepted on the Rovara task page.") }).toEqual({ status: 403, code: "TASK_ACTION_NEEDS_WEB", said: true });
    expect((await flowOf(world, taskId)).acceptedFindings ?? []).toEqual([]);
    // With the tick (the page's own client): accepted, the draft pull request is due, and the view's overrides say who and why.
    const done = await world.maya("POST", door, { requestId, values: { ...values, security_ack: "accept_risk" }, confirmed: true, confirmDigest: asked.body.confirmDigest });
    expect(done.status, JSON.stringify(done.body).slice(0, 400)).toBe(200);
    const after = await flowOf(world, taskId);
    expect({ stage: after.stage, state: after.state, accepted: (after.acceptedFindings ?? []).map((entry) => entry.role) }).toEqual({ stage: "PULL_REQUEST", state: "READY", accepted: ["SECURITY"] });
    const view = (await world.maya("GET", `/v1/dev/tasks/${taskId}`)).body.task as { view?: { overrides?: Array<{ kind: string; by: string; reason: string }> } };
    expect(view.view?.overrides).toEqual([expect.objectContaining({ kind: "security_finding_accept", by: "Maya Chen", reason: "Test fixture only; rotated before launch." })]);
    world.proof.assertAllCore();
  }, 180_000);

  it("PROGRESS GUARD: a fix round that lowers the must-fix count is sent back again by Rovara; one that lists as many (or more) is not: the owner is asked, with the reason, and nothing more is paid for", async () => {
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
    expect({ stage: flow.stage, state: flow.state, open: openReviewFindings(flow).length }, "the third round is blocked with the one problem left").toEqual({ stage: "REVIEW", state: "BLOCKED", open: 1 });
    expect(askOf(w, taskId), "the person is told why Rovara stopped (not the send-back limit)").toMatchObject({ reason: "no-progress", codes: ["review-findings"] });
    expect(sources(flow).filter((source) => source.startsWith("AUTO_FIX")), "no third send-back was made").toHaveLength(2);
    expect(operationsOf(w, "IMPLEMENT"), "three coding rounds and no fourth").toHaveLength(3);
    // The card the owner reads carries the reason in words.
    const standing = await standingOf(w, taskId);
    expect(standing.actions.length, "the owner has a move to make").toBeGreaterThan(0);
    w.proof.assertAllCore();
  }, 300_000);

  it("more blocking findings than Resolve findings takes (25: the code review's 20 and the security review's 5): a resolve of all of them and a resolve of 20 are both refused in words and move nothing, and Send back is the way on", async () => {
    world = await createJourneyWorld();
    // A reviewer's report keeps at most 20 findings: 20 from the code review and 5 from the security review, two rounds running (the second lists as many as the first: no progress, so the owner is asked).
    const taskId = await reviewed(world, { CODE: [findings("Code", 20)], SECURITY: [findings("Security", 5)] }, 2);
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state, reason: flow.blockReason }).toEqual({ stage: "REVIEW", state: "BLOCKED", reason: "the code and security reviews did not pass" });
    expect(openReviewFindings(flow), "25 blocking findings wait for the owner").toHaveLength(25);
    const refusal = (reply: { status: number; body: Record<string, unknown> }) => ({ status: reply.status, code: (reply.body.error as { code: string }).code, message: (reply.body.error as { message: string }).message });
    // The same two refusals on the laptop's route and on the task page's own route. The request's list holds at most 20 (task-workflow-node.ts:2698-2699) ...
    for (const route of [`/v1/dev/tasks/${taskId}/workflow/review-findings`, `/v1/app/tasks/${taskId}/review-findings`]) {
      expect(refusal(await world.maya("POST", route, answers(flow, "FIX", "", 25))), `all 25 on ${route.slice(0, 8)}`).toEqual({ status: 400, code: "CONFIG_INVALID", message: "resolutions: resolve at most 20 findings at once" });
      // ... and 20 of the 25 leaves five unanswered, which the move refuses by pointing at Send back (task-workflow-node.ts:2737).
      expect(refusal(await world.maya("POST", route, answers(flow, "FIX", "", 20))), `20 of 25 on ${route.slice(0, 8)}`).toEqual({ status: 400, code: "CONFIG_INVALID",
        message: "there are 25 blocking findings and Rovara resolves at most 20 at once; send the change back to coding instead" });
    }
    const unmoved = await flowOf(world, taskId);
    expect({ revision: unmoved.revision, state: unmoved.state, decisions: sources(unmoved).length, accepted: unmoved.acceptedFindings ?? [] }, "nothing moved, nothing was decided").toEqual({ revision: flow.revision, state: "BLOCKED", decisions: 2, accepted: [] });
    // Send back to coding takes any number of findings (the owner's words go with it); the coding step is due again.
    const sentBack = await world.maya("POST", `/v1/dev/tasks/${taskId}/workflow/send-back`, { requestId: randomUUID(), expectedRevision: flow.revision, instructions: "Trim every name." });
    expect(sentBack.status, JSON.stringify(sentBack.body).slice(0, 300)).toBe(200);
    const after = await flowOf(world, taskId);
    expect({ stage: after.stage, state: after.state, last: `${String(after.decisions.at(-1)?.source)}/${after.decisions.at(-1)?.reason}` }, "back to coding with the owner's words").toEqual({ stage: "IMPLEMENT", state: "RUNNING", last: "SEND_BACK/Trim every name." });
    world.proof.assertAllCore();
  }, 180_000);

  it("a finding the owner accepted is the owner's to decide again when the reviews raise it on new code: it is accepted for that code only, so the fixed code blocks again until the owner answers again", async () => {
    world = await createJourneyWorld();
    const [first, second] = findings("Code", 2) as [ReturnType<typeof findings>[number], ReturnType<typeof findings>[number]];
    // Round 2's review raises the same two code findings and the owner is asked (no progress).
    const taskId = await reviewed(world, { CODE: [[first, second]] }, 2);
    const flow = await flowOf(world, taskId);
    const open = openReviewFindings(flow);
    expect(open.map((finding) => finding.text)).toEqual([first.text, second.text]);
    // The owner accepts the first (a code finding: a tool's token may) and sends the second back to fix; the accept is recorded for THIS candidate (task-workflow-node.ts:2705, task-workflow.ts:301-308).
    const decided = await world.maya("POST", `/v1/dev/tasks/${taskId}/workflow/review-findings`, { requestId: randomUUID(), expectedRevision: flow.revision, candidateDigest: flow.candidate!.digest,
      resolutions: [{ findingId: open[0]!.findingId, action: "ACCEPT", note: "Callers already trim the name." }, { findingId: open[1]!.findingId, action: "FIX", note: "Trim it." }] });
    expect(decided.status, JSON.stringify(decided.body).slice(0, 300)).toBe(200);
    const fixing = await flowOf(world, taskId);
    expect({ stage: fixing.stage, state: fixing.state, accepted: (fixing.acceptedFindings ?? []).map((entry) => `${entry.candidateDigest === flow.candidate!.digest}:${entry.reason}`) }, "the fix is coding again; the accept belongs to the old code").toEqual({ stage: "IMPLEMENT", state: "RUNNING", accepted: ["true:Callers already trim the name."] });
    // The fix is new code; the reviews raise the accepted finding on it again (and not the fixed one).
    expect((await world.runStep("IMPLEMENT", code(3))).operation.status).toBe("SUCCEEDED");
    expect((await world.runStep("REVIEW", reviewerSteps({ CODE: [[first]] }))).operation.status).toBe("SUCCEEDED");
    const again = await flowOf(world, taskId);
    expect(again.candidate!.digest, "new code").not.toBe(flow.candidate!.digest);
    expect({ stage: again.stage, state: again.state, open: openReviewFindings(again).map((finding) => finding.text) }, "the accepted finding blocks the new code again").toEqual({ stage: "REVIEW", state: "BLOCKED", open: [first.text] });
    expect(world.harness.world.host.model.changeRequests.length, "nothing was sent to the code host").toBe(0);
    // Only the owner's new answer lets the new code through: accepted again, for the new candidate.
    const acceptedAgain = await world.maya("POST", `/v1/dev/tasks/${taskId}/workflow/review-findings`, answers(again, "ACCEPT", "Still fine: callers trim it."));
    expect(acceptedAgain.status, JSON.stringify(acceptedAgain.body).slice(0, 300)).toBe(200);
    const done = await flowOf(world, taskId);
    expect({ stage: done.stage, state: done.state, candidates: new Set((done.acceptedFindings ?? []).map((entry) => entry.candidateDigest)).size }, "two accepts, one per code").toEqual({ stage: "PULL_REQUEST", state: "READY", candidates: 2 });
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
    const noCheckPlan = planAnswer(planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health.", children: [{ id: "1.1", text: "The change is in health.txt, and tests/health.test.ts covers it." }] }] }),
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
    await planUntilCard(w, taskId, { plan: planAnswer(planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health.", children: [{ id: "1.1", text: "The change is in health.txt, and tests/health.test.ts covers it." }] }] }), { checks: { checks: [], none_reason: "The change is a data file that no project command exercises." } }) });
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
    await planUntilCard(w, noCheck, { plan: planAnswer(planDocument({ title: "Add the health endpoint", claims: [{ id: "1", text: "The service answers /health.", children: [{ id: "1.1", text: "The change is in health.txt, and tests/health.test.ts covers it." }] }] }), { checks: { checks: [], none_reason: "The change is a data file that no project command exercises." } }) });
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

  it("who may accept a review block's findings (owner decision G1206-256: only the people on the task): an org owner and a project admin who are not on its People list are refused and nothing is written; the task owner accepts", async () => {
    world = await createJourneyWorld();
    const taskId = await reviewed(world, { CODE: [findings("Code", 1)], SECURITY: [] }, 2);
    const flow = await flowOf(world, taskId);
    expect({ stage: flow.stage, state: flow.state }).toEqual({ stage: "REVIEW", state: "BLOCKED" });
    const page = `/v1/app/tasks/${taskId}/review-findings`;
    const orgOwner = world.addWebPerson({ name: "Olga Owner", subject: "olga", role: "owner", grant: "developer" });
    const admin = world.addWebPerson({ name: "Pat Admin", subject: "pat", role: "member", grant: "administrator" });
    // Neither may read a task whose People list does not name them (the one read rule), so each is told what a missing task tells them, on the page route and the token route alike; a reader who may see the task is
    // told the fixed words instead (task-actions-review-findings.test.ts).
    for (const [who, person] of [["an org owner not on People", orgOwner], ["a project admin not on People", admin]] as const) {
      for (const route of [page, `/v1/dev/tasks/${taskId}/workflow/review-findings`]) {
        const refused = await person.ask("POST", route, answers(flow, "ACCEPT", "Known."));
        expect({ status: refused.status, code: (refused.body.error as { code: string }).code }, `${who}: ${route}`).toEqual({ status: 404, code: "TASK_NOT_FOUND" });
      }
    }
    const untouched = await flowOf(world, taskId);
    expect({ revision: untouched.revision, accepted: untouched.acceptedFindings ?? [] }, "nothing was written").toEqual({ revision: flow.revision, accepted: [] });
    const accepted = await world.maya("POST", page, answers(flow, "ACCEPT", "Known."));
    expect(accepted.status, JSON.stringify(accepted.body).slice(0, 300)).toBe(200);
    const after = await flowOf(world, taskId);
    expect({ stage: after.stage, state: after.state, last: sources(after).at(-1) }, "accepted by the task owner").toEqual({ stage: "PULL_REQUEST", state: "READY", last: "FINDINGS/APPROVE/TASK_OWNER" });
    world.proof.assertAllCore();
  }, 180_000);
});
