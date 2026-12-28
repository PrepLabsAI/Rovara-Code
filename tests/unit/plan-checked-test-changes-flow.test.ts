// Plan-checked test changes, through the real review step on the task flow's fakes: the REVIEW start asks the code reviewer the question about the unplanned changes still open on this code, and the REVIEW end reads
// the answers: a yes is recorded and highlighted and clears the question, a no (or no answer) blocks the review with a finding the normal review loop returns to coding. Nothing is asked for code with no open question.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  WorkflowSnapshotSchema, autoFixDecision, unansweredTestChangeList, type WorkflowProgram, classifyBlockedWorkflow, openReviewFindings, resolveWorkflowReviewFindings, submitWorkflowReview, workflowFindingFingerprint, reviewQuestionsOf, sendBackProblems, workflowAutomaticRetryDecision, workflowFindingProblem, workflowResolveFindingsOffered, workflowSendBackOffered,
  createCandidateManifest, createWorkflowSnapshot, wholeTaskSpendUsd, type AutoFixBudget, type WorkflowSnapshot, type WorkflowTestChanges,
} from "@agentx/contracts";
import { rebuiltTestChanges } from "../../packages/broker/src/core/build-step/test-change-gate.js";
import { workflowPullRequestStatusLines } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { blockedWhyOf } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { recordReviewed } from "../../packages/broker/src/core/build-step/results.js";
import { startReview } from "../../packages/broker/src/core/build-step/start.js";
import { developerCharge, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness, type Harness } from "../support/task-flow-harness.js";
import { COMPANY, plain } from "../support/second-review-world.js";

const NOW = "2026-12-03T10:00:00.000Z";
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const workspaceId = "0f1d2c3b-4a59-4687-8695-a4b3c2d1e0f9";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);

const asked: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, basis: "plan", asked: [{ test: "tests/test_importer.py", change: "remove", stated: "The request removes the importer." }] };

function workflowAt(testChanges: WorkflowTestChanges | undefined): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }),
    stage: "REVIEW", state: "WAITING", candidate: code,
    checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
    ...(testChanges === undefined ? {} : { testChanges }),
  });
}

/** A task waiting for its reviews, its workspace ready. */
async function seeded(testChanges: WorkflowTestChanges | undefined): Promise<Harness> {
  const h = createHarness({ companyId: COMPANY, audit: "recording" });
  await h.registerProject();
  await putTask(h, workflowAt(testChanges));
  await freed(h);
  return h;
}

async function putTask(h: Harness, workflow: WorkflowSnapshot): Promise<void> {
  await h.store.put({ item: {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", taskId, companyId: COMPANY, developerId: "local-owner", provider: "local-owner", developerName: "Local owner", client: "test", project: "payments", title: "Add a retry flag",
    workspaceId, ownerKey: "local-owner", conversationId: randomUUID(), startingRevision: 1, charge: plain(developerCharge({ companyId: COMPANY, developerId: "local-owner" })), shared: false, createdAt: NOW, updatedAt: NOW, workflow: plain(workflow),
  } });
}

/** The workspace with no operation running on it (what the review's end leaves in the real flow), so another review may start. */
async function freed(h: Harness): Promise<void> {
  await h.store.put({ item: { ...workspaceKey(COMPANY, workspaceId), entityType: "WORKSPACE", id: workspaceId, companyId: COMPANY, orgId: COMPANY, ownerKey: "local-owner", projectName: "payments", projectRevision: 1, status: "READY", activeOperationId: null, fence: 1,
    workspaceProject: "payments", workspaceCreatedAt: NOW, createdAt: NOW, updatedAt: NOW } });
}

async function started(h: Harness, options: { retry?: boolean } = {}): Promise<OperationRecord> {
  const row = { taskId, workflowRevision: (await readTask(h.deps, taskId))!.workflow!.revision };
  const reviews = async (): Promise<OperationRecord[]> => (await workspaceOperations(h.deps, workspaceId)).filter((entry) => entry.workflowMode === "REVIEW");
  const before = new Set((await reviews()).map((entry) => entry.id));
  expect(await startReview(h.deps, row, options)).toBe("STARTED");
  const [operation] = (await reviews()).filter((entry) => !before.has(entry.id));
  return operation!;
}

const budget = (): AutoFixBudget => ({ enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(0.5), roundEstimateUsd: 0.3, capUsd: 15 } });
const MARKER = /TEST-CHANGE|did not answer/iu;

const report = (role: "CRITIC" | "SECURITY", operationId: string, more: Record<string, unknown> = {}) => ({
  operationId, candidateDigest: code.digest, role, provider: "anthropic", version: "claude-opus-5-5", status: "PASS", findings: [], readOnly: true, recordedAt: NOW, ...more,
});

/** The REVIEW operation ends; the code review reports these findings. */
async function ends(h: Harness, operation: OperationRecord, findings: Array<Record<string, unknown>>, model: Record<string, unknown> = {}) {
  const result = {
    workflowCandidateRepositories: code.repositories,
    workflowReviews: [report("CRITIC", operation.id, { findings, status: findings.some((finding) => finding["advisory"] !== true) ? "FINDINGS" : "PASS", ...model }), report("SECURITY", operation.id)],
  };
  const task = (await readTask(h.deps, taskId))!;
  await recordReviewed(h.deps, task, operation, { status: "SUCCEEDED", outcome: { kind: "reviewed", result } as never });
  return (await readTask(h.deps, taskId))!.workflow!;
}

describe("plan-checked test changes in the review step", () => {
  it("asks the code reviewer about the unplanned changes still open on this code, with the test named and how to answer", async () => {
    const h = await seeded(asked);
    const operation = await started(h);
    const prompt = JSON.stringify(operation.dispatch.payload);
    expect(prompt).toContain("TEST-CHANGE-YES");
    expect(prompt).toContain("tests/test_importer.py");
    expect(prompt).toContain("The request removes the importer.");
  });

  it("asks nothing when no test change is open for this code", async () => {
    for (const record of [undefined, { turnGiven: true, candidateDigest: code.digest }, { ...asked, candidateDigest: "f".repeat(64) }]) {
      const operation = await started(await seeded(record));
      expect(JSON.stringify(operation.dispatch.payload)).not.toContain("TEST-CHANGE");
    }
  });

  it("a yes passes the review, records the change as accepted with the reviewer's reason, and the question is closed", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), [{ text: "TEST-CHANGE-YES: tests/test_importer.py :: the request removes the importer", origin: "INTRODUCED", advisory: true }]);
    expect(workflow.stage).not.toBe("IMPLEMENT");
    expect(workflow.state).not.toBe("BLOCKED");
    expect(workflow.testChanges?.accepted).toEqual([{ test: "tests/test_importer.py", change: "remove", why: "the request removes the importer" }]);
    expect(workflow.testChanges?.asked).toBeUndefined();
    expect(workflow.reviews?.find((review) => review.role === "CRITIC")?.status).toBe("PASS");
  });

  it("a no is a blocking finding: the normal review loop sends the code back to coding; nothing is accepted", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), [{ text: "TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it", origin: "INTRODUCED" }]);
    const critic = workflow.reviews?.find((review) => review.role === "CRITIC");
    expect(critic?.status).toBe("FINDINGS");
    expect(critic?.findings?.[0]).toMatchObject({ origin: "INTRODUCED" });
    expect(workflow.testChanges?.accepted).toBeUndefined();
    // The normal review loop takes it from here: the code goes back to the coder.
    expect([workflow.stage, workflow.state]).toEqual(["IMPLEMENT", "READY"]);
  });

  it("no answer is not a finding about the code: the code review is one that gave no answer, the task waits blocked (not sent back to coding), and nothing is accepted", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), []);
    const critic = workflow.reviews?.find((review) => review.role === "CRITIC");
    expect(critic).toMatchObject({ status: "UNKNOWN", failureReason: "RESPONSE_MISSING", findings: [] });
    expect([workflow.stage, workflow.state]).toEqual(["REVIEW", "BLOCKED"]);
    expect(workflow.testChanges?.accepted).toBeUndefined();
    // The change stays open on this code, so any review of it asks again.
    expect(workflow.testChanges?.asked).toEqual(asked.asked);
    // Plain words, and the move that works: the stop says what Rovara could not check and offers the review again, never "fix the code".
    expect(workflow.blockStop?.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", fixer: "rovara", action: { id: "step.retry", label: "Retry the review" } });
    expect(workflow.blockStop?.stop.cause).toBe("Rovara could not check whether the changed test `tests/test_importer.py` still tests the same thing: the code review gave no answer to that question. Retry the review to ask again.");
    const why = blockedWhyOf({ workflow });
    expect(why).toMatchObject({ kind: "step_failed", actions: ["step.retry", "plan.change"], reason: workflow.blockStop?.stop.cause });
    expect(JSON.stringify([workflow.reviews, workflow.blockStop, why])).not.toMatch(MARKER);
  });

  it("silence is asked again by itself, as a retry of the review that could not run: not a send-back to the coder, and bounded to one", async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), []);
    expect(autoFixDecision(workflow, {}, budget())).toMatchObject({ action: "RETRY", stage: "REVIEW", codes: ["review-run-failed"] });
    // Rovara's one retry for this code used, the next silence asks the person (the same count as any review that could not run).
    const retried = workflowAutomaticRetryDecision(workflow, { expectedRevision: workflow.revision, stage: "REVIEW", reason: "A review stopped before it finished.", spend: budget().spend, now: NOW });
    const used = WorkflowSnapshotSchema.parse({ ...workflow, decisions: [...workflow.decisions, retried] });
    expect(autoFixDecision(used, {}, budget())).toMatchObject({ action: "ASK", reason: "retry-limit" });
  });

  it("the review asked again puts the same question to the reviewer, and a yes then lets it through", async () => {
    const h = await seeded(asked);
    await ends(h, await started(h), []);
    await freed(h);
    const again = await started(h, { retry: true });
    expect(JSON.stringify(again.dispatch.payload)).toContain("tests/test_importer.py");
    expect(JSON.stringify(again.dispatch.payload)).toContain("TEST-CHANGE-YES");
    const workflow = await ends(h, again, [{ text: "TEST-CHANGE-YES: tests/test_importer.py :: the request removes the importer", origin: "INTRODUCED", advisory: true }]);
    expect(workflow.reviews?.find((review) => review.role === "CRITIC")?.status).toBe("PASS");
    expect(workflow.testChanges?.accepted).toEqual([{ test: "tests/test_importer.py", change: "remove", why: "the request removes the importer" }]);
    expect(workflow.testChanges?.asked).toBeUndefined();
    expect(workflow.stage).not.toBe("IMPLEMENT");
    expect(workflow.state).not.toBe("BLOCKED");
  });

  it("a no, and then the review run again on the same code (the person's Retry on a blocked review), is asked again: a rerun cannot pass the change unasked", async () => {
    const h = await seeded(asked);
    const refused = await ends(h, await started(h), [{ text: "TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it", origin: "INTRODUCED" }]);
    expect(refused.testChanges?.asked).toEqual(asked.asked);
    // The send-back limit is used, so Rovara asks the person; the person retries the review on the same code.
    await putTask(h, WorkflowSnapshotSchema.parse({ ...refused, stage: "REVIEW", state: "BLOCKED", blockReason: "the code review did not pass", revision: refused.revision + 1 }));
    await freed(h);
    const again = await started(h, { retry: true });
    expect(JSON.stringify(again.dispatch.payload)).toContain("tests/test_importer.py");
    expect(JSON.stringify(again.dispatch.payload)).toContain("TEST-CHANGE-YES");
  });

  it("a no reads as a plain sentence naming the test and the reason, wherever the finding is shown", async () => {
    const h = await seeded(asked);
    const refused = await ends(h, await started(h), [{ text: "**TEST-CHANGE-NO:** `tests/test_importer.py` :: the request does not remove it", origin: "INTRODUCED" }]);
    const workflow = WorkflowSnapshotSchema.parse({ ...refused, stage: "REVIEW", state: "BLOCKED", blockReason: "the code review did not pass" });
    const why = blockedWhyOf({ workflow });
    expect(why).toMatchObject({ kind: "review_block", findings: [{ title: "The removed test `tests/test_importer.py` does not follow from the request: the request does not remove it.", role: "code" }] });
    expect(JSON.stringify([workflow.reviews, why])).not.toMatch(MARKER);
  });

  it("a record an older build stored (the marker and its stand-in reason) is still said plainly on the page", async () => {
    const h = await seeded(undefined);
    const workflow = await ends(h, await started(h), []);
    const old = WorkflowSnapshotSchema.parse({ ...workflow, stage: "REVIEW", state: "BLOCKED", reviews: workflow.reviews!.map((review) => (review.role === "CRITIC"
      ? { ...review, status: "FINDINGS", findings: [{ text: "TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer", origin: "INTRODUCED" }] } : review)) });
    const why = blockedWhyOf({ workflow: old });
    expect(why).toMatchObject({ kind: "review_block", findings: [{ title: "Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing: the code review gave no answer to that question." }] });
    expect(JSON.stringify(why)).not.toMatch(MARKER);
  });

  it("a review for code with no open question is recorded exactly as before", async () => {
    const h = await seeded(undefined);
    const workflow = await ends(h, await started(h), []);
    expect(workflow.testChanges).toBeUndefined();
    expect(workflow.reviews?.find((review) => review.role === "CRITIC")?.status).toBe("PASS");
  });
});

// ---- the review the questions reach, the way out of a silent review, and the answers a person gives

const owner = "a".repeat(64);
const silentAsked: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, basis: "plan", asked: [{ test: "test/notes.test.js", change: "update" }] };
const blockedAt = (workflow: WorkflowSnapshot): WorkflowSnapshot => WorkflowSnapshot_(workflow, { stage: "REVIEW", state: "BLOCKED", blockReason: "the code review did not pass" });
function WorkflowSnapshot_(workflow: WorkflowSnapshot, change: Record<string, unknown>): WorkflowSnapshot { return WorkflowSnapshotSchema.parse({ ...workflow, ...change }); }
const criticOf = (workflow: WorkflowSnapshot) => workflow.reviews?.find((review) => review.role === "CRITIC");
const resolveInput = (workflow: WorkflowSnapshot, action: "ACCEPT" | "FIX") => ({
  requestId: randomUUID(), expectedRevision: workflow.revision, candidateDigest: code.digest,
  resolutions: openReviewFindings(workflow).map((finding) => ({ findingId: finding.findingId, action, note: action === "ACCEPT" ? "the person looked at it" : "" })),
});

describe("the question reaches the code review, by number", () => {
  it("the review operation's prompt carries the numbered question as a block for the code review only, and the sign-in question for both", async () => {
    const h = await seeded(asked);
    const operation = await started(h);
    const prompt = String((operation.dispatch.payload as { prompt?: string }).prompt);
    const blocks = reviewQuestionsOf(prompt);
    const forCode = blocks.filter((block) => block.roles.includes("CRITIC")).map((block) => block.text).join("\n");
    const forSecurity = blocks.filter((block) => block.roles.includes("SECURITY")).map((block) => block.text).join("\n");
    expect(forCode).toContain('1. removed "tests/test_importer.py"');
    expect(forCode).toContain("TEST-CHANGE-YES: <number> :: <why>");
    expect(forSecurity).not.toContain("TEST-CHANGE");
    expect(forSecurity).toContain("sign-in");
  });
});

describe("the sign-in question answered with a plain no", () => {
  it("is no finding: a correct task is not blocked by 'LOGIN-BYPASS: none', and a real answer still blocks", async () => {
    const h = await seeded(undefined);
    const none = await ends(h, await started(h), [{ text: "LOGIN-BYPASS: none", origin: "INTRODUCED" }, { text: "LOGIN-BYPASS: No.", origin: "INTRODUCED" }]);
    expect([none.stage, none.state]).toEqual(["PULL_REQUEST", "READY"]);
    expect(criticOf(none)).toMatchObject({ status: "PASS", findings: [] });
    const g = await seeded(undefined);
    const real = await ends(g, await started(g), [{ text: "LOGIN-BYPASS: src/auth.ts adds a debug flag that skips sign-in", origin: "INTRODUCED", file: "src/auth.ts" }, { text: "LOGIN-BYPASS: none", origin: "INTRODUCED" }]);
    // The real answer is a finding like any other: the change goes back to coding, it is not opened.
    expect(real.stage).not.toBe("PULL_REQUEST");
    expect(criticOf(real)?.findings.map((finding) => finding.text)).toEqual(["LOGIN-BYPASS: src/auth.ts adds a debug flag that skips sign-in"]);
  });
  it("a no that goes on to a real problem is never dropped: the change is not opened", async () => {
    const h = await seeded(undefined);
    const told = await ends(h, await started(h), [{ text: "LOGIN-BYPASS: none. Passwords are now written to the log in plain text.", origin: "INTRODUCED" }]);
    expect(told.stage).not.toBe("PULL_REQUEST");
    expect(criticOf(told)?.findings.map((finding) => finding.text)).toEqual(["LOGIN-BYPASS: none. Passwords are now written to the log in plain text."]);
  });
});

describe("silence is asked again, then gets the way out every blocked review has", () => {
  /** The first review is silent, Rovara's own retry is silent, and then a person presses Retry the review. */
  async function silentRounds(rounds: 1 | 2 | 3, model: Record<string, unknown> = {}) {
    const h = await seeded(silentAsked);
    let workflow = await ends(h, await started(h), [], model);
    for (let round = 2; round <= rounds; round += 1) {
      await freed(h);
      if (round === 2) {
        const decision = workflowAutomaticRetryDecision(workflow, { expectedRevision: workflow.revision, stage: "REVIEW", reason: "A review stopped before it finished.", spend: budget().spend, now: NOW });
        await putTask(h, WorkflowSnapshotSchema.parse({ ...workflow, decisions: [...workflow.decisions, decision] }));
        workflow = await ends(h, await started(h, { retry: true, automaticDecision: decision } as never), [], model);
      } else {
        workflow = await ends(h, await started(h, { retry: true }), [], model);
      }
    }
    return { h, workflow };
  }

  it("the first run, and Rovara's own retry, give the code review that gave no answer; nothing is sent to coding and no finding is made", async () => {
    for (const rounds of [1, 2] as const) {
      const { workflow } = await silentRounds(rounds);
      expect(criticOf(workflow)).toMatchObject({ status: "UNKNOWN", failureReason: "RESPONSE_MISSING", findings: [] });
      expect(openReviewFindings(workflow)).toEqual([]);
    }
  });

  it("after a person's own Retry is silent too, Rovara says what it could not check as a finding the person accepts or sends back: the coder is not sent back by Rovara", async () => {
    const { workflow } = await silentRounds(3);
    // The findings are the stop: no "could not run" stop is kept beside them.
    expect(workflow.blockStop).toBeUndefined();
    const words = "Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing: the code review gave no answer to that question.";
    expect(criticOf(workflow)).toMatchObject({ status: "FINDINGS", findings: [{ text: words, origin: "INTRODUCED" }] });
    expect(JSON.stringify(workflow.reviews)).not.toMatch(MARKER);
    const blocked = blockedAt(workflow);
    expect(openReviewFindings(blocked).map((finding) => finding.text)).toEqual([words]);
    expect(workflowResolveFindingsOffered(blocked)).toBe(true);
    expect(workflowSendBackOffered(blocked)).toBe(true);
    // Rovara asks the person, never the coder, for it.
    expect(classifyBlockedWorkflow(blocked)).toEqual([{ class: "person", code: "review-unusable" }]);
    expect(autoFixDecision(blocked, {}, budget())).toMatchObject({ action: "ASK", reason: "needs-a-person" });
  });

  it("a person's Retry is the last round even when Rovara never retried by itself: the way out is offered after it, not another Retry", async () => {
    const h = await seeded(silentAsked);
    let workflow = await ends(h, await started(h), []);
    expect(criticOf(workflow)).toMatchObject({ status: "UNKNOWN", failureReason: "RESPONSE_MISSING" });
    // No automatic retry was recorded (Rovara was not allowed to, or its allowance was spent): the person presses Retry the review, and the reviewer is silent again.
    await freed(h);
    workflow = await ends(h, await started(h, { retry: true }), []);
    expect(criticOf(workflow)).toMatchObject({ status: "FINDINGS", findings: [{ origin: "INTRODUCED" }] });
    const blocked = blockedAt(workflow);
    expect(workflowSendBackOffered(blocked)).toBe(true);
    expect(workflowResolveFindingsOffered(blocked)).toBe(true);
    expect(autoFixDecision(blocked, {}, budget())).toMatchObject({ action: "ASK", reason: "needs-a-person" });
  });

  it("accepting it lets the change go on, and the pull request lists the acceptance with the test named; it does not stand for any later code", async () => {
    const { workflow } = await silentRounds(3);
    const blocked = blockedAt(workflow);
    const done = resolveWorkflowReviewFindings(blocked, resolveInput(blocked, "ACCEPT"), { actorId: owner }, { now: NOW });
    expect([done.stage, done.state]).toEqual(["PULL_REQUEST", "READY"]);
    const lines = workflowPullRequestStatusLines(done).join("\n");
    expect(lines).toContain("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing");
    expect(lines).toContain("accepted: the person looked at it");
    expect(lines).not.toMatch(MARKER);
    // Only for this code: the acceptance is not a reviewer's yes kept for later code, and the record still holds the change as unchecked.
    expect(done.testChanges?.accepted).toBeUndefined();
    expect(done.acceptedFindings?.every((entry) => entry.candidateDigest === code.digest)).toBe(true);
  });

  it("sending it back to coding tells the coder in plain words, with no marker", async () => {
    const { workflow } = await silentRounds(3);
    const text = sendBackProblems(blockedAt(workflow)).map((problem) => problem.text).join("\n");
    expect(text).toContain("Rovara could not check whether the changed test `test/notes.test.js`");
    expect(text).not.toMatch(MARKER);
  });

  it("a code review by a model that is not rated to block gives notes only, so silence passes with a visible note", async () => {
    const { workflow } = await silentRounds(1, { version: "an-unrated-model-9" });
    expect(criticOf(workflow)?.status).toBe("FINDINGS");
    expect(criticOf(workflow)?.findings[0]?.text).toContain("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing");
    expect([workflow.stage, workflow.state]).toEqual(["PULL_REQUEST", "READY"]);
    expect(workflowPullRequestStatusLines(workflow).join("\n")).toContain("Rovara could not check whether the changed test `test/notes.test.js`");
  });
});

describe("what a person accepted answers for, and for which code", () => {
  const sentence = "Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing: the code review gave no answer to that question.";
  const accepted = (candidateDigest: string, text = sentence) => [{ candidateDigest, role: "CRITIC" as const, fingerprint: "f".repeat(64), text, reason: "looked at it", actorId: owner, at: NOW }];
  const open = (acceptedFindings: ReturnType<typeof accepted>) => unansweredTestChangeList({ testChanges: silentAsked, candidate: code, reviews: [], acceptedFindings }).map((entry) => entry.test);

  it("an acceptance on this code answers for its test, and an acceptance made on other code does not (it never carries over)", () => {
    expect(open([])).toEqual(["test/notes.test.js"]);
    expect(open(accepted(code.digest))).toEqual([]);
    expect(open(accepted("e".repeat(64)))).toEqual(["test/notes.test.js"]);
    expect(open(accepted(code.digest, "TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer"))).toEqual([]);
    expect(open(accepted(code.digest, "A name is unclear"))).toEqual(["test/notes.test.js"]);
  });
});

describe("more unanswered changes than a report can hold", () => {
  const many: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, basis: "plan", asked: Array.from({ length: 25 }, (_, at) => ({ test: `test/t${String(at).padStart(2, "0")}.test.js`, change: "update" as const })) };

  it("shows the ones not yet accepted first, so every one is shown in the end and nothing passes unseen", async () => {
    const h = await seeded(many);
    let workflow = await ends(h, await started(h), []);
    expect(criticOf(workflow)?.status).toBe("UNKNOWN");
    // A person's Retry is the last round: 20 notes fit in the report, 5 changes are still unseen.
    await freed(h);
    workflow = await ends(h, await started(h, { retry: true }), []);
    const shown = (criticOf(workflow)?.findings ?? []).map((finding) => finding.text);
    expect(shown).toHaveLength(20);
    expect(shown.every((text) => text.startsWith("Rovara could not check whether the changed test"))).toBe(true);
    // Accepting what is shown does not settle the 5 that were not: the task stays at the review with the could-not-check stop.
    const first = blockedAt(workflow);
    const held = resolveWorkflowReviewFindings(first, resolveInput(first, "ACCEPT"), { actorId: owner }, { now: NOW });
    expect([held.stage, held.state]).toEqual(["REVIEW", "BLOCKED"]);
    expect(held.blockStop?.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN" });
    expect(held.blockStop?.stop.params).toMatchObject({ tests: 5 });
    // The next review (the person's Retry) is silent again: the five unseen come first, nothing already accepted takes their room.
    await putTask(h, held);
    await freed(h);
    workflow = await ends(h, await started(h, { retry: true }), []);
    const next = (criticOf(workflow)?.findings ?? []).map((finding) => finding.text);
    expect(next).toHaveLength(5);
    expect(new Set([...shown, ...next]).size).toBe(25);
    const second = blockedAt(workflow);
    const done = resolveWorkflowReviewFindings(second, resolveInput(second, "ACCEPT"), { actorId: owner }, { now: NOW });
    expect([done.stage, done.state]).toEqual(["PULL_REQUEST", "READY"]);
    expect(done.acceptedFindings).toHaveLength(25);
  });
});

describe("accepting other findings does not settle a changed test nobody answered", () => {
  const two = (asked: WorkflowTestChanges) => async () => {
    const h = await seeded(asked);
    const workflow = await ends(h, await started(h), [{ text: "The retry never stops", origin: "INTRODUCED", file: "src/a.ts", line: 3 }]);
    return blockedAt(workflow);
  };

  it("the real finding is accepted, the silent change is still open: the task stays at the review with the could-not-check stop, and a retry of the review asks again", async () => {
    const blocked = await two(silentAsked)();
    expect(workflowResolveFindingsOffered(blocked)).toBe(true);
    const held = resolveWorkflowReviewFindings(blocked, resolveInput(blocked, "ACCEPT"), { actorId: owner }, { now: NOW });
    expect([held.stage, held.state]).toEqual(["REVIEW", "BLOCKED"]);
    expect(held.acceptedFindings).toHaveLength(1);
    expect(held.blockStop?.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", action: { id: "step.retry" } });
    expect(held.blockStop?.stop.cause).toContain("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing");
    expect(held.testChanges?.asked).toEqual(silentAsked.asked);
    expect(autoFixDecision(held, {}, budget())).toMatchObject({ action: "RETRY", stage: "REVIEW", codes: ["review-run-failed"] });
  });

  /** The person accepted the real finding (the change is held for the unanswered test); Rovara's own retry then runs the review again, which repeats that finding and is silent again. */
  async function repeatedAfterAccept(model: Record<string, unknown> = {}) {
    const h = await seeded(silentAsked);
    const repeated = [{ text: "The retry never stops", origin: "INTRODUCED", file: "src/a.ts", line: 3 }];
    const first = blockedAt(await ends(h, await started(h), repeated, model));
    const held = resolveWorkflowReviewFindings(first, resolveInput(first, "ACCEPT"), { actorId: owner }, { now: NOW });
    const decision = workflowAutomaticRetryDecision(held, { expectedRevision: held.revision, stage: "REVIEW", reason: "A review stopped before it finished.", spend: budget().spend, now: NOW });
    await putTask(h, WorkflowSnapshotSchema.parse({ ...held, decisions: [...held.decisions, decision] }));
    await freed(h);
    return { workflow: await ends(h, await started(h, { retry: true, automaticDecision: decision } as never), repeated, model), held };
  }

  it("a finding the person accepted, repeated by the next review that is silent again, does not let the change through: the same could-not-check stop, and nothing goes back to coding for it", async () => {
    const { workflow } = await repeatedAfterAccept();
    expect([workflow.stage, workflow.state]).toEqual(["REVIEW", "BLOCKED"]);
    expect(workflow.blockReason).toBe("the code review did not pass");
    expect(workflow.blockStop?.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", action: { id: "step.retry" } });
    expect(workflow.blockStop?.stop.cause).toContain("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing");
    expect(workflow.testChanges?.asked).toEqual(silentAsked.asked);
    expect(classifyBlockedWorkflow(workflow).map((entry) => entry.code)).toEqual(["review-run-failed"]);
  });

  it("a code review that reads as a pass is held by a changed test nobody answered, whatever the review says, with nothing sent back to coding", async () => {
    const { workflow } = await repeatedAfterAccept();
    const waiting = WorkflowSnapshotSchema.parse({ ...workflow, state: "WAITING", reviews: (workflow.reviews ?? []).filter((review) => review.role === "SECURITY") });
    const passed = submitWorkflowReview(waiting, { ...criticOf(workflow)!, status: "PASS", findings: [] }, NOW);
    expect([passed.stage, passed.state]).toEqual(["REVIEW", "BLOCKED"]);
    expect(passed.blockStop?.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN" });
  });

  it("a review a person asked for starts even when Rovara's own automatic starts for this code are used up, and counts as a person's", async () => {
    const capped = WorkflowSnapshotSchema.parse({ ...workflowAt(silentAsked), reviewStarts: { candidateDigest: code.digest, sameChange: 99, total: 99 } });
    for (const options of [{ retry: true }, { manual: { requestId: randomUUID(), note: "Recheck", extra: [] as string[] } }] as Array<Parameters<typeof startReview>[2]>) {
      const h = await seeded(undefined);
      await putTask(h, capped);
      expect(await startReview(h.deps, { taskId, workflowRevision: capped.revision }, options)).toBe("STARTED");
      expect((await readTask(h.deps, taskId))!.workflow!.reviewStarts).toMatchObject({ sameChange: 1, total: 1 });
    }
  });

  it("a held change is no round of findings in a program: it stays at the review, and the reason names the code review alone", async () => {
    const program: WorkflowProgram = { steps: [{ id: "plan", kind: "plan" }, { id: "plan_critic", kind: "plan_critic" }, { id: "build", kind: "build" }, { id: "check", kind: "check" }, { id: "review", kind: "review", reviewers: ["code", "security"], onFindings: { backTo: "build", maxRounds: 3 } }, { id: "pull_request", kind: "pull_request" }] };
    const finding = { text: "The retry never stops", origin: "INTRODUCED" as const, file: "src/a.ts", line: 3 };
    const accepted = [{ candidateDigest: code.digest, role: "CRITIC" as const, fingerprint: workflowFindingFingerprint("CRITIC", finding), text: finding.text, reason: "the person looked at it", actorId: owner, at: NOW }];
    const waiting = WorkflowSnapshotSchema.parse({ ...workflowAt(silentAsked), program, programStepId: "review", acceptedFindings: accepted });
    const security = report("SECURITY", randomUUID());
    const withSecurity = submitWorkflowReview(waiting, security, NOW);
    const held = submitWorkflowReview(withSecurity, report("CRITIC", randomUUID(), { status: "FINDINGS", findings: [finding] }), NOW);
    expect([held.stage, held.state]).toEqual(["REVIEW", "BLOCKED"]);
    expect(held.blockReason).toBe("the code review did not pass");
    expect(held.programRounds).toBeUndefined();
    expect(held.blockStop?.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN" });
  });

  it("a code review by a model whose findings are notes only is not held by it", async () => {
    const { workflow } = await repeatedAfterAccept();
    const waiting = WorkflowSnapshotSchema.parse({ ...workflow, state: "WAITING", reviews: (workflow.reviews ?? []).filter((review) => review.role === "SECURITY") });
    const notes = submitWorkflowReview(waiting, { ...criticOf(workflow)!, version: "an-unrated-model-9", status: "PASS", findings: [], reviewGate: "v1" }, NOW);
    expect([notes.stage, notes.state]).toEqual(["PULL_REQUEST", "READY"]);
  });

  it("a no the person accepts is a change they decided about: it does not hold the task, and an unaccepted one is still theirs to decide", async () => {
    const h = await seeded(asked);
    const refusedWorkflow = blockedAt(await ends(h, await started(h), [{ text: "TEST-CHANGE-NO: 1 :: the request does not remove it", origin: "INTRODUCED" }]));
    expect(openReviewFindings(refusedWorkflow).map((finding) => finding.text)).toEqual(["The removed test `tests/test_importer.py` does not follow from the request: the request does not remove it."]);
    const done = resolveWorkflowReviewFindings(refusedWorkflow, resolveInput(refusedWorkflow, "ACCEPT"), { actorId: owner }, { now: NOW });
    expect([done.stage, done.state]).toEqual(["PULL_REQUEST", "READY"]);
  });

  it("the stop never names a test that another code's record asked about", async () => {
    const blocked = await two(silentAsked)();
    const elsewhere = WorkflowSnapshotSchema.parse({ ...blocked, testChanges: { ...silentAsked, candidateDigest: "f".repeat(64) } });
    const held = resolveWorkflowReviewFindings(elsewhere, resolveInput(elsewhere, "ACCEPT"), { actorId: owner }, { now: NOW });
    expect([held.stage, held.state]).toEqual(["PULL_REQUEST", "READY"]);
  });
});

describe("the person's note on a finding they send back, and the length of what they accept", () => {
  it("a stored answer is found again where the note was written for it: the coder is told it, and the page lists it, in the same plain words", async () => {
    const h = await seeded(undefined);
    const workflow = blockedAt(await ends(h, await started(h), [{ text: "TEST-CHANGE-NO: test/a.test.js :: the assertion was deleted", origin: "INTRODUCED", file: "test/a.test.js", line: 7 }]));
    const [open] = openReviewFindings(workflow);
    const listed = workflowFindingProblem(open!.role, open!);
    expect(sendBackProblems(workflow).some((problem) => problem.source === listed.source && problem.text === listed.text)).toBe(true);
  });

  it("an answer stored with a long reason is cut to what an accepted finding may hold, and accepting it works", async () => {
    const h = await seeded(undefined);
    const workflow = blockedAt(await ends(h, await started(h), [{ text: `TEST-CHANGE-NO: test/a.test.js :: ${"x".repeat(560)}`, origin: "INTRODUCED" }]));
    expect(openReviewFindings(workflow)[0]!.text.length).toBeLessThanOrEqual(600);
    expect(() => resolveWorkflowReviewFindings(workflow, resolveInput(workflow, "ACCEPT"), { actorId: owner }, { now: NOW })).not.toThrow();
  });
});

describe("a record an older build left, put back before the reviews that held it are dropped", () => {
  const oldFinding = (text: string) => ({ operationId: randomUUID(), candidateDigest: code.digest, role: "CRITIC", provider: "anthropic", version: "claude-opus-5-5", status: "FINDINGS", findings: [{ text, origin: "INTRODUCED" }], readOnly: true, recordedAt: NOW });
  async function afterOld(text: string, more: Record<string, unknown> = {}) {
    const h = createHarness({ companyId: COMPANY, audit: "recording" });
    await h.registerProject();
    // What an older build left: the answers stripped from the record, the review that refused them still stored.
    await putTask(h, WorkflowSnapshotSchema.parse({ ...workflowAt({ turnGiven: true, candidateDigest: code.digest, basis: "plan" }), stage: "REVIEW", state: "BLOCKED", blockReason: "the code review did not pass", reviews: [oldFinding(text)], ...more }));
    await freed(h);
    const operation = await started(h, { retry: true });
    return { operation, task: (await readTask(h.deps, taskId))!.workflow! };
  }

  it("a refusal the older build stored in its marker words is asked again, by number, and kept open on this code", async () => {
    const { operation, task } = await afterOld("TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer");
    expect(task.testChanges?.asked).toEqual([{ test: "test/notes.test.js", change: "update" }]);
    expect(String((operation.dispatch.payload as { prompt?: string }).prompt)).toContain('1. changed "test/notes.test.js"');
  });

  it("a refusal in this build's words keeps its kind of change; a skip that needed a reason goes where it can never be accepted, and is not asked", async () => {
    const removed = await afterOld("The removed test `tests/test_importer.py` does not follow from the request: the request does not remove it.");
    expect(removed.task.testChanges?.asked).toEqual([{ test: "tests/test_importer.py", change: "remove" }]);
    const skipped = await afterOld("The skipped test `test/s.test.js` does not follow from the request: a skip needs a stated reason and none was given.");
    expect(skipped.task.testChanges?.unacceptable).toEqual([{ test: "test/s.test.js", change: "skip" }]);
    expect(skipped.task.testChanges?.asked).toBeUndefined();
    expect(String((skipped.operation.dispatch.payload as { prompt?: string }).prompt)).not.toContain("TEST-CHANGE-YES");
  });

  it("nothing is put back for a finding the person accepted, or for a finding that is not a refusal of a changed test", async () => {
    const text = "TEST-CHANGE-NO: test/notes.test.js :: weak";
    const fingerprint = workflowFindingFingerprint("CRITIC", { text });
    const accepted = await afterOld(text, { acceptedFindings: [{ candidateDigest: code.digest, role: "CRITIC", fingerprint, text, reason: "looked at it", actorId: owner, at: NOW }] });
    expect(accepted.task.testChanges?.asked).toBeUndefined();
    const other = await afterOld("The changed test `x.test.js` still tests the same thing");
    expect(other.task.testChanges?.asked).toBeUndefined();
  });

  it("a record made for other code is not rebuilt from reviews of this code", async () => {
    const stale = { turnGiven: true, candidateDigest: "f".repeat(64), basis: "plan" as const };
    const workflow = WorkflowSnapshotSchema.parse({ ...workflowAt(stale), stage: "REVIEW", state: "BLOCKED", blockReason: "the code review did not pass", reviews: [oldFinding("TEST-CHANGE-NO: test/notes.test.js :: weak")] });
    expect(rebuiltTestChanges(workflow)).toBeUndefined();
    const current = WorkflowSnapshotSchema.parse({ ...workflow, testChanges: { ...stale, candidateDigest: code.digest } });
    expect(rebuiltTestChanges(current)?.asked).toEqual([{ test: "test/notes.test.js", change: "update" }]);
  });

  it("nothing is put back for another code's record, and the stop never names a test that record asked about", async () => {
    const elsewhere = { ...silentAsked, candidateDigest: "f".repeat(64) };
    const h = await seeded(elsewhere);
    const operation = await started(h);
    expect(JSON.stringify(operation.dispatch.payload)).not.toContain("TEST-CHANGE");
    const workflow = await ends(h, operation, []);
    expect(workflow.testChanges).toEqual(elsewhere);
    expect(criticOf(workflow)?.status).toBe("PASS");
    const stop = submitWorkflowReview(WorkflowSnapshotSchema.parse({ ...workflowAt(elsewhere), state: "WAITING" }), report("CRITIC", randomUUID(), { status: "UNKNOWN", failureReason: "RESPONSE_MISSING" }), NOW);
    expect(stop.blockStop?.stop.cause).toBe("The code review could not run: the reviewer gave no answer.");
  });
});
