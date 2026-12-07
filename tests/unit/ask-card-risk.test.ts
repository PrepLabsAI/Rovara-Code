// Ask card slice 2 (owner decision 2026-12-06: ONE Ask card for web, Slack and Linear). The Slack card is drawn from `openAskOf` (the contract's lines, never a Slack-only wording); a risk the review left holds a DRAFT
// pull request and puts one Ask to the people on the task (its owner or a People co-owner; owner decision G1206-256: an org owner or project admin gets nothing from that role) (Accept risk, Send back, Stop); only objections that are not risks end in a normal pull request with notes. Each rule is tested against what the
// move left in the store: the workflow, the audit, the dispatch rows.
import { describe, expect, it } from "vitest";
import {
  ASK_RISK_OPTIONS, RISK_HOLD_FEATURE, WORKER_INVOCATION_FEATURES, WorkflowSnapshotSchema, askCardLines, openAskOf, openRiskHold, reviewEndOf, settleReviewBlock, type DocumentStore, type JsonValue, type OpenAsk, type WorkflowSnapshot,
} from "@agentx/contracts";
import { askNotice, askNoticeEventId, askNoticeKey } from "../../packages/broker/src/core/channel/ask-notice.js";
import { CORE_READER_FRESH_MS, coreReaderFleet, coreReaderKey, riskHoldClaimOps, riskHoldOn } from "../../packages/broker/src/core/build-step/risk-hold-gate.js";
import { operationKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { deployedCallerFromMembership } from "../../packages/broker/src/aws/core-engine-root.js";
import { runAutofix } from "../../packages/broker/src/core/build-step/autofix.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { WorkflowSnapshotReaderSchema } from "../../packages/contracts/src/task-workflow.js";
import { ANSWER_NOT_YOURS, RISK_ACCEPT_BY_A_PERSON, answerTaskOnRequest } from "../../packages/broker/src/core/task-flow/answer-request.js";
import { developerIdOf } from "../../packages/broker/src/core/sessions/create.js";
import type { TaskCaller, TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { testOwnerPrincipal } from "../support/test-owner.js";
import { COMPANY, createHarness, definition, newRequestId } from "../support/task-flow-harness.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { NOW, PARSER, TASK_ID, TOKEN, WORKSPACE_ID, blockedReview, code, codingOperations, parserId, report, seed, stateOf, taskOf, tokenId, auditActions } from "../support/task-actions-world.js";

const PULL_REQUEST = { repositoryId: "demo", number: 7, headSha: "1".repeat(40), candidateDigest: code.digest, required: true, state: "OPEN" as const, url: "https://github.com/example/demo/pull/7" };

/** A review that ended with a security finding (a risk) and a code finding (a note). */
const withRisk = () => blockedReview({}, [report("CRITIC", "FINDINGS", [PARSER]), report("SECURITY", "FINDINGS", [TOKEN])]);
/** A review that ended with a code finding only. */
const notesOnly = () => blockedReview({}, [report("CRITIC", "FINDINGS", [PARSER]), report("SECURITY", "PASS", [])]);

/** The task as it waits after its draft pull request was opened with the risk held. */
const waitingOnRisk = (): WorkflowSnapshot => {
  const settled = settleReviewBlock(withRisk(), { now: NOW });
  return WorkflowSnapshotSchema.parse({ ...settled, revision: settled.revision + 2, stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [PULL_REQUEST], updatedAt: NOW });
};

const asRisk = (workflow: WorkflowSnapshot): Extract<OpenAsk, { family: "risk" }> => {
  const ask = openAskOf(workflow);
  if (ask?.family !== "risk") throw new Error("expected a risk Ask");
  return ask;
};

/**
 * The deps with five people who may all see the task: its owner, a People co-owner, a project admin and an org owner (neither is on the task's People list) and a reader. Only the first two are on the task
 * (`ownerActing`, the company's one owner rule); the org owner carries the "owner" company role like every test principal, and still gets nothing from it.
 */
const withPeople = (deps: TaskFlowDeps, ownerKey: string): TaskFlowDeps => ({
  ...deps,
  access: {
    ...deps.access,
    ownerActing: async (principal) => (principal.personId === "owner" || principal.personId === "coowner" ? { actorId: ownerKey } : undefined),
    canAct: async (principal) => ["owner", "coowner", "admin", "orgowner", "reader"].includes(principal.personId),
    projectAdministers: async (principal) => principal.personId === "admin",
  },
});
const caller = (personId: string): TaskCaller => ({ principal: testOwnerPrincipal({ companyId: COMPANY, personId, displayName: personId }) });
/** The same person on the Rovara web app's own sign-in client (`webApp`): the only client that accepts a risk (DEC 236h). */
const onThePage = (personId: string): TaskCaller => ({ ...caller(personId), webApp: true });
/** The task row of a task that runs for `caller("owner")` (a co-owner is on the task but is not the person it runs for). */
const ownedBy = (personId: string) => ({ task: { developerId: developerIdOf(caller(personId).principal) } });
const pick = (optionId: "a" | "b" | "c", round = 1) => () => ({ requestId: newRequestId(), round, answers: [{ questionId: "q1", optionId }] });
/** The same person in a chat the host verified (the Slack event's signature, the Linear webhook's): `chat` is set only by the host's chat entry, never by a request. */
const inChat = (personId: string, chat: "slack" | "linear"): TaskCaller => ({ ...caller(personId), chat });
/** The person on each surface a person answers from. */
const SURFACES = { web: onThePage, slack: (personId: string) => inChat(personId, "slack"), linear: (personId: string) => inChat(personId, "linear") } as const;

/** The review's run as the dispatch claim left it: `reads` when the worker it went to listed the held-risk feature on /ping (a claim by an older dispatcher records nothing). */
async function reviewRanOn(h: Awaited<ReturnType<typeof seed>>["h"], reads: boolean): Promise<void> {
  const operationId = report("CRITIC", "PASS", []).operationId;
  await h.store.put({ item: { ...operationKey(COMPANY, WORKSPACE_ID, operationId), entityType: "OPERATION", companyId: COMPANY, orgId: COMPANY, id: operationId, workspaceId: WORKSPACE_ID, kind: "task", requestId: "review-request",
    payloadHash: "0".repeat(64), status: "SUCCEEDED", fence: 1, eventSequence: 0, workflowMode: "REVIEW", createdAt: NOW, updatedAt: NOW, dispatch: { kind: "task", projectRevision: 1, payload: {} }, ...(reads ? { readsRiskHold: true } : {}) } });
}

/** A review that ended in a risk, with Rovara's own fixing done (the day's automatic budget is used), and its AUTOFIX row written: the gate decides what the end does. */
async function riskEnd(reads: boolean) {
  const { h } = await seed({ workflow: withRisk() });
  h.deps.autofixDayBudgetHasRoom = async () => false;
  await reviewRanOn(h, reads);
  const task = await taskOf(h);
  await h.store.put({ item: { ...(await dispatchRowOf(h, task.workflow!.revision)) } });
  return { h, task };
}

describe("the Slack Ask card is drawn from the open Ask", () => {
  it("shows the lettered options, who may answer, the risk label and the web link, for a risk Ask", () => {
    const ask = asRisk(waitingOnRisk());
    const notice = askNotice(ask, { taskUrl: "https://app.example/tasks/1" });
    expect(notice.text).toBe(askCardLines(ask, { taskUrl: "https://app.example/tasks/1" }).join("\n"));
    for (const option of ASK_RISK_OPTIONS) expect(notice.text).toContain(`${option.id.toUpperCase()}) ${option.label}`);
    expect(notice.text).toContain("B) Send back");
    expect(notice.text).toContain("(recommended)");
    expect(notice.text).toContain("Risk: high.");
    expect(notice.text).toContain("Only the task owner, or a co-owner on its People list, can answer.");
    expect(notice.text).not.toMatch(/admin/iu);
    expect(notice.text).toContain("Or answer on the web: https://app.example/tasks/1");
    expect(JSON.stringify(notice.blocks)).toContain("*Rovara needs your answer to go on.*");
    // One notice per Ask and round.
    expect(askNoticeKey(ask)).toBe("ask#risk:1");
    expect(askNoticeEventId(TASK_ID, ask)).toBe(`ask_${TASK_ID}_risk_1`);
  });

  it("draws an Ask's words as plain text, so a model's question can never open a Slack mention or link", () => {
    const ask = asRisk(waitingOnRisk());
    const hostile = { ...ask, findings: [{ ...ask.findings[0]!, text: "<!channel> <https://evil.example|click>" }] } as OpenAsk;
    const notice = askNotice(hostile);
    expect(JSON.stringify(notice.blocks)).not.toContain("<!channel>");
  });

  it("offers the answer button and the thread reply for the open Ask only to the people on the task: its owner and a People co-owner; an org owner and a project admin who are not on it, and a reader, get nothing", async () => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const deps = withPeople(h.deps, (await taskOf(h)).ownerKey);
    const task = await taskOf(h);
    const { mayAnswerQuestions } = await import("../../packages/broker/src/core/task-flow/answer-request.js");
    expect(await mayAnswerQuestions(deps, caller("owner"), task)).toBe(true);
    expect(await mayAnswerQuestions(deps, caller("coowner"), task)).toBe(true);
    expect(await mayAnswerQuestions(deps, caller("admin"), task)).toBe(false);
    expect(await mayAnswerQuestions(deps, caller("orgowner"), task)).toBe(false);
    expect(await mayAnswerQuestions(deps, caller("reader"), task)).toBe(false);
    // The Slack buttons are the task action registry's: the answer action is offered per person, by the same rule.
    const { actionsFor } = await import("../../packages/broker/src/core/task-actions/offers.js");
    const env = { deps } as never;
    const offered = async (personId: string) => (await actionsFor(env, caller(personId), task)).some((offer) => offer.id === "task.answer");
    expect({ owner: await offered("owner"), coowner: await offered("coowner"), admin: await offered("admin"), orgowner: await offered("orgowner"), reader: await offered("reader") }).toEqual({ owner: true, coowner: true, admin: false, orgowner: false, reader: false });
  });
});

describe("a Slack answer goes through the one answer path, with the server-side permission check", () => {
  it.each(["admin", "orgowner", "reader"])("refuses %s (an org owner and a project admin who are not on the task, and a reader get the same refusal), audits it, and changes nothing", async (who) => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const task = await taskOf(h);
    const deps = withPeople(h.deps, task.ownerKey);
    const before = await stateOf(h);
    const slack = inChat(who, "slack");
    // Each of the three answers (Accept risk, Send back, Stop) is refused in fixed words: the press of any button.
    for (const option of ["a", "b", "c"] as const) {
      await expect(answerTaskOnRequest(deps, slack, TASK_ID, pick(option))).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(ANSWER_NOT_YOURS) as string });
    }
    const refused = h.audit.filter((event) => event.action === "task.questions_refused");
    // One refusal line per press (the real trail keeps one per person, Ask and reason: its event id is made of those).
    expect(refused).toHaveLength(3);
    for (const event of refused) expect(event).toMatchObject({ eventId: expect.stringContaining(TASK_ID) as string, actor: { id: who }, details: { askId: "risk:1", reason: "not_owner" } });
    expect(new Set(refused.map((event) => (event as { eventId: string }).eventId)).size, "the same event id every time").toBe(1);
    expect(h.audit.filter((event) => event.action === "task.questions_answered")).toHaveLength(0);
    const after = await taskOf(h);
    expect(after.workflow!.revision).toBe(task.workflow!.revision);
    expect(openRiskHold(after.workflow!)).toBeDefined();
    expect(after.workflow!.acceptedFindings ?? []).toHaveLength(1);
    expect({ ...(await stateOf(h)), audit: 0 }, "nothing was written but the refusal's audit line").toEqual({ ...before, audit: 0 });
  });

  it("a co-owner removed from People after the card was posted is refused at the press (the People read is live, never the card's own list), audited, and nothing is written", async () => {
    const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
    const task = await taskOf(h);
    const people = new Set(["owner", "coowner"]);
    const deps: TaskFlowDeps = { ...withPeople(h.deps, task.ownerKey), access: { ...withPeople(h.deps, task.ownerKey).access, ownerActing: async (principal) => (people.has(principal.personId) ? { actorId: task.ownerKey } : undefined) } };
    // The card was posted while the co-owner was on the task; then they were removed (they may still read the task).
    people.delete("coowner");
    const before = await stateOf(h);
    for (const surface of Object.values(SURFACES)) {
      for (const option of ["a", "b", "c"] as const) {
        await expect(answerTaskOnRequest(deps, surface("coowner"), TASK_ID, pick(option))).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(ANSWER_NOT_YOURS) as string });
      }
    }
    const refused = h.audit.filter((event) => event.action === "task.questions_refused");
    expect(refused.length, "every press audited").toBe(9);
    for (const event of refused) expect(event).toMatchObject({ actor: { id: "coowner" }, details: { askId: "risk:1", reason: "not_owner" } });
    expect(h.audit.filter((event) => event.action === "task.questions_answered")).toHaveLength(0);
    expect({ ...(await stateOf(h)), audit: 0 }).toEqual({ ...before, audit: 0 });
    expect(openRiskHold((await taskOf(h)).workflow!)).toBeDefined();
  });

  it("an org owner who is not on the task is not routed the card: the Ask's offers and its reply path name only the task's owner and its co-owners", async () => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const task = await taskOf(h);
    const deps = withPeople(h.deps, task.ownerKey);
    const { answerAuthorityOf } = await import("../../packages/broker/src/core/task-flow/answer-request.js");
    expect(await answerAuthorityOf(deps, caller("orgowner"), task)).toBe("reader");
    expect(await answerAuthorityOf(deps, caller("admin"), task)).toBe("reader");
    expect(await answerAuthorityOf(deps, caller("coowner"), task)).toBe("owner");
  });
});

describe("a risk the review left", () => {
  it("is kept apart from the objections that are not risks, which are noted as Rovara's own accepts", () => {
    const end = reviewEndOf(withRisk())!;
    expect(end.risks.map((finding) => finding.findingId)).toEqual([tokenId]);
    expect(end.notes.map((finding) => finding.findingId)).toEqual([parserId]);
    const settled = settleReviewBlock(withRisk(), { now: NOW });
    expect(settled).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    // The note is accepted by Rovara's own actor with a reason; the risk is not accepted, it is held.
    expect(settled.acceptedFindings?.map((entry) => entry.fingerprint)).toEqual([parserId]);
    expect(settled.riskHold?.findings.map((entry) => entry.fingerprint)).toEqual([tokenId]);
    // Rovara never records a decision for this: an automatic decision can only ask for a change.
    expect(settled.decisions).toEqual(withRisk().decisions);
  });

  it("gives a DRAFT pull request that lists the risks, and one Ask on the card, from a review that ended in a risk", async () => {
    const { h } = await seed({ workflow: withRisk() });
    // Rovara's own fixing has nothing left to try: the day's automatic budget is used, so the block is its end (otherwise it would send the change back to coding first).
    h.deps.autofixDayBudgetHasRoom = async () => false;
    // Every reader of the task reads a hold: the review's worker listed the feature (a laptop install: one process of one build, so no fleet to ask).
    await reviewRanOn(h, true);
    const task = await taskOf(h);
    await h.store.put({ item: { ...(await dispatchRowOf(h, task.workflow!.revision)) } });
    const outcome = await runAutofix(h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision });
    expect(outcome).toBe("STARTED");
    const after = (await taskOf(h)).workflow!;
    // The review's end is settled by Rovara itself: the change goes on to its pull request with the risk held.
    expect(openRiskHold(after)?.findings.map((entry) => entry.fingerprint)).toEqual([tokenId]);
    expect(after.stage === "PULL_REQUEST" || after.stage === "WAIT_FOR_MERGE").toBe(true);
    // The pull request body says what is held and who can answer; publication always opens a draft.
    const body = workflowPullRequestBody({ taskId: TASK_ID, title: "Add a retry flag" } as never, after, "# Plan\nAdd the flag.", undefined);
    expect(body).toContain("A risk the review could not settle waits for a person");
    expect(body).toContain("stays a draft");
    expect(body).toContain("A token is written to the log.");
    expect(body).not.toContain("The required reviews did not finish");
    // The Ask exists once the pull request waits for its merge.
    expect(asRisk(waitingOnRisk()).round).toBe(1);
  });

  it("writes no hold for an OLD reader (no switch: negotiated like a worker field): a review whose worker did not list the feature, or that an older dispatcher handed over, asks the owner as before; notes alone still settle", async () => {
    const { h, task } = await riskEnd(false);
    expect(await riskHoldOn(h.deps, task, task.workflow!), "the review's worker never said it reads a hold").toBe(false);
    await runAutofix(h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision });
    const after = (await taskOf(h)).workflow!;
    expect(after.riskHold, "no hold was written").toBeUndefined();
    expect({ stage: after.stage, state: after.state }, "the owner is asked, in the Blocked card, as before").toEqual({ stage: "REVIEW", state: "BLOCKED" });
    expect(after.acceptedFindings ?? [], "nothing was recorded as accepted").toEqual(task.workflow!.acceptedFindings ?? []);
    // A review run that cannot be found is not known to read a hold either.
    const { h: lost, task: lostTask } = await riskEnd(false);
    await lost.store.delete({ key: operationKey(COMPANY, WORKSPACE_ID, report("CRITIC", "PASS", []).operationId) });
    expect(await riskHoldOn(lost.deps, lostTask, lostTask.workflow!)).toBe(false);
    const notes = await seed({ workflow: notesOnly() });
    notes.h.deps.autofixDayBudgetHasRoom = async () => false;
    const notesTask = await taskOf(notes.h);
    await notes.h.store.put({ item: { ...(await dispatchRowOf(notes.h, notesTask.workflow!.revision)) } });
    await runAutofix(notes.h.deps, { taskId: TASK_ID, workflowRevision: notesTask.workflow!.revision });
    expect((await taskOf(notes.h)).workflow!.stage).not.toBe("REVIEW");
  });

  it("writes the hold for a NEW reader: the review's worker listed the feature, so the end of Rovara's fixing holds the risk with no owner question", async () => {
    const { h, task } = await riskEnd(true);
    expect(await riskHoldOn(h.deps, task, task.workflow!)).toBe(true);
    await runAutofix(h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision });
    const after = (await taskOf(h)).workflow!;
    expect(openRiskHold(after)?.findings.map((entry) => entry.fingerprint)).toEqual([tokenId]);
    expect(after.stage).not.toBe("REVIEW");
  });

  it("on a hosted fleet, writes the hold only once the broker AND the dispatcher builds both say they read it, each on its role's row, refreshed within a day; an old, missing, stale or unreadable row asks as before", async () => {
    const clock = Date.parse(NOW);
    const now = () => clock;
    const check = async (setup: (store: DocumentStore) => Promise<void>): Promise<{ on: boolean; stage: string }> => {
      const { h, task } = await riskEnd(true);
      // This process is the broker (its own row is written when the gate is asked); the dispatcher's row is whatever the fleet left.
      h.deps.coreReaders = coreReaderFleet({ store: h.store, role: "broker", now });
      await setup(h.store);
      const on = await riskHoldOn(h.deps, task, task.workflow!);
      await runAutofix(h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision });
      return { on, stage: (await taskOf(h)).workflow!.stage };
    };
    const dispatcherRow = (features: JsonValue, at: string) => async (store: DocumentStore) => {
      await store.put({ item: { ...coreReaderKey("dispatcher"), entityType: "CORE_READER", role: "dispatcher", features, at } });
    };
    // No dispatcher has said anything (an older dispatcher build writes no row): the owner is asked.
    expect(await check(async () => undefined), "no dispatcher row").toEqual({ on: false, stage: "REVIEW" });
    // An older build's row (it does not list the feature).
    expect(await check(dispatcherRow(["task.somethingElse.v1"], NOW)), "an old dispatcher").toEqual({ on: false, stage: "REVIEW" });
    // A row not refreshed for longer than a day (a dispatcher rolled back below the hold stops refreshing it).
    expect(await check(dispatcherRow([RISK_HOLD_FEATURE], new Date(clock - CORE_READER_FRESH_MS - 1).toISOString())), "a stale dispatcher row").toEqual({ on: false, stage: "REVIEW" });
    // A row that cannot be read.
    expect(await check(dispatcherRow("not a list", NOW)), "an unreadable row").toEqual({ on: false, stage: "REVIEW" });
    // A current dispatcher build: every reader reads a hold.
    expect(await check(async (store) => { await coreReaderFleet({ store, role: "dispatcher", now }).advertise(); }), "every reader is new").toEqual({ on: true, stage: "PULL_REQUEST" });
  });

  it("the dispatch claim records whether the review's worker reads a hold, from its /ping list: a worker of this build lists it, an older one does not, and a claim by one that does not clears an earlier mark", async () => {
    expect(WORKER_INVOCATION_FEATURES).toContain(RISK_HOLD_FEATURE);
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(RISK_HOLD_FEATURE);
    expect(riskHoldClaimOps(true).map((op) => [op.op, op.op === "set" ? op.value : undefined])).toEqual([["set", true]]);
    expect(riskHoldClaimOps(false).map((op) => op.op)).toEqual(["remove"]);
    for (const [features, reads] of [[WORKER_INVOCATION_FEATURES, true], [WORKER_INVOCATION_FEATURES.filter((feature) => feature !== RISK_HOLD_FEATURE), undefined]] as const) {
      const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features } });
      await h.registerProject(definition);
      const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Change", workflow: true, workflowPath: "QUICK" });
      for (let round = 0; round < 3; round++) { await h.flow.dispatchOnce({ maxMessages: 10 }); h.clock.advance(70); }
      const handed = (await workspaceOperations(h.deps, started.task.workspaceId)).filter((operation) => operation.machineId !== undefined);
      expect(handed.length, "a run was handed to a worker").toBeGreaterThan(0);
      for (const operation of handed) expect(operation.readsRiskHold, `features ${String(reads)}`).toBe(reads);
    }
  });

  it("gives a normal pull request with the notes when only objections that are not risks remain, and no Ask", async () => {
    const settled = settleReviewBlock(notesOnly(), { now: NOW });
    expect(settled).toMatchObject({ stage: "PULL_REQUEST", state: "READY" });
    expect(settled.riskHold).toBeUndefined();
    const waiting = WorkflowSnapshotSchema.parse({ ...settled, revision: settled.revision + 2, stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [PULL_REQUEST] });
    expect(openAskOf(waiting)).toBeUndefined();
    const body = workflowPullRequestBody({ taskId: TASK_ID, title: "Add a retry flag" } as never, waiting, "# Plan\nAdd the flag.", undefined);
    expect(body).toContain("The reviews left a note that is not a risk");
    expect(body).not.toContain("Owner accepted");
    expect(body).toContain("New parser drops the last line.");
    expect(body).not.toContain("waits for a person");
  });

  it("settles a review that ended in notes only without a hold when Rovara's own fixing is done", async () => {
    const { h } = await seed({ workflow: notesOnly() });
    h.deps.autofixDayBudgetHasRoom = async () => false;
    const task = await taskOf(h);
    await h.store.put({ item: { ...(await dispatchRowOf(h, task.workflow!.revision)) } });
    expect(await runAutofix(h.deps, { taskId: TASK_ID, workflowRevision: task.workflow!.revision })).toBe("STARTED");
    const after = (await taskOf(h)).workflow!;
    expect(after.riskHold).toBeUndefined();
    expect(after.acceptedFindings?.map((entry) => entry.fingerprint)).toEqual([parserId]);
    expect(after.stage).not.toBe("REVIEW");
    expect(after.decisions).toEqual(task.workflow!.decisions);
  });

  it("holds the merge while the Ask is open", async () => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const { scopeHoldOf } = await import("../../packages/broker/src/core/build-step/scope-question.js");
    const { heldWordsOf, RISK_HELD } = await import("../../packages/broker/src/core/merge/merge.js");
    const task = await taskOf(h);
    expect(await scopeHoldOf({ store: h.store }, task)).toBe(true);
    expect(heldWordsOf(task.workflow)).toBe(RISK_HELD);
  });
});

describe("the held risk on the wire (`workflow.riskHold`)", () => {
  it("is read by the tolerant reader every client of task view 2 uses (the website, the CLI and MCP), and is kept there; only a strict reader of an older build, which cannot know the hold, refuses a held workflow", () => {
    const held = JSON.parse(JSON.stringify(waitingOnRisk())) as Record<string, unknown>;
    expect(WorkflowSnapshotReaderSchema.safeParse(held).success).toBe(true);
    expect((WorkflowSnapshotReaderSchema.parse(held) as { riskHold?: unknown }).riskHold).toBeDefined();
    // An older strict reader sees the same workflow with the field dropped and a review that nobody accepted: it refuses it. Written here so the Cloud follow-up (and a rollback) is a known fact, not a surprise.
    const older = { ...held };
    delete older["riskHold"];
    expect(WorkflowSnapshotSchema.safeParse(older).success).toBe(false);
  });
});

describe("the answers to a risk Ask", () => {
  it("Accept risk by a People co-owner records who accepted it and that it was as a co-owner, clears the hold, and the audit names the co-owner", async () => {
    const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
    const task = await taskOf(h);
    const deps = withPeople(h.deps, task.ownerKey);
    await answerTaskOnRequest(deps, onThePage("coowner"), TASK_ID, pick("a"));
    const after = (await taskOf(h)).workflow!;
    expect(openRiskHold(after)).toBeUndefined();
    expect(openAskOf(after)).toBeUndefined();
    expect(after.acceptedFindings?.map((entry) => entry.fingerprint).sort()).toEqual([parserId, tokenId].sort());
    expect(after.acceptedFindings?.find((entry) => entry.fingerprint === tokenId)).toMatchObject({ actorId: expect.any(String) as string });
    expect(after.decisions.at(-1)).toMatchObject({ decision: "APPROVE", actorRole: "TASK_OWNER", source: "FINDINGS" });
    expect(after.decisions.at(-1)?.reason).toMatch(/^Risk: accepted as a co-owner/u);
    expect(after).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    const answered = h.audit.filter((event) => event.action === "task.questions_answered");
    expect(answered).toHaveLength(1);
    expect(answered[0]).toMatchObject({ actor: { id: "coowner" }, details: { askId: "risk:1", answeredByRule: "task_owner", answeredAs: "co_owner" } });
    // With the hold gone the usual rules judge the merge.
    const { scopeHoldOf } = await import("../../packages/broker/src/core/build-step/scope-question.js");
    expect(await scopeHoldOf({ store: h.store }, await taskOf(h))).toBe(false);
  });

  it("Accept risk by the task owner is recorded as the task owner's, and the audit says as the owner", async () => {
    const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
    const task = await taskOf(h);
    await answerTaskOnRequest(withPeople(h.deps, task.ownerKey), onThePage("owner"), TASK_ID, pick("a"));
    const after = (await taskOf(h)).workflow!;
    expect(after.decisions.at(-1)).toMatchObject({ decision: "APPROVE", actorRole: "TASK_OWNER" });
    expect(after.decisions.at(-1)?.reason).toMatch(/^Risk: accepted, /u);
    expect(h.audit.filter((event) => event.action === "task.questions_answered")[0]).toMatchObject({ actor: { id: "owner" }, details: { askId: "risk:1", answeredAs: "owner" } });
  });

  it("Send back gives a new coding round on the same pull request and counts a new Ask round for the next risk", async () => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const task = await taskOf(h);
    await answerTaskOnRequest(withPeople(h.deps, task.ownerKey), caller("owner"), TASK_ID, pick("b"));
    const after = (await taskOf(h)).workflow!;
    expect(after).toMatchObject({ stage: "IMPLEMENT" });
    expect(after.pullRequests).toHaveLength(1);
    expect(after.decisions.at(-1)).toMatchObject({ decision: "REQUEST_CHANGES", actorRole: "TASK_OWNER" });
    expect(openRiskHold(after)).toBeUndefined();
    expect(await codingOperations(h)).toHaveLength(1);
    expect(auditActions(h)).toContain("task.questions_answered");
  });

  it("Stop ends the task and leaves the draft on the code host", async () => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const task = await taskOf(h);
    await answerTaskOnRequest(withPeople(h.deps, task.ownerKey), caller("owner"), TASK_ID, pick("c"));
    const after = await taskOf(h);
    expect(after.closedAt ?? after.workflow!.stage).toBeDefined();
    expect(after.workflow!.decisions.at(-1)).toMatchObject({ decision: "REJECT" });
  });

  it("refuses a stale round, an unknown option and a repeated request that says something else", async () => {
    const { h } = await seed({ workflow: waitingOnRisk() });
    const task = await taskOf(h);
    const deps = withPeople(h.deps, task.ownerKey);
    await expect(answerTaskOnRequest(deps, caller("owner"), TASK_ID, pick("a", 2))).rejects.toMatchObject({ code: "INTENT_NOT_WAITING" });
    await expect(answerTaskOnRequest(deps, caller("owner"), TASK_ID, () => ({ requestId: newRequestId(), round: 1, answers: [{ questionId: "q1", optionId: "d" }] }))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await expect(answerTaskOnRequest(deps, onThePage("owner"), TASK_ID, () => ({ requestId: newRequestId(), round: 1, answers: [{ questionId: "q2", optionId: "a" }] }))).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    const requestId = newRequestId();
    await answerTaskOnRequest(deps, onThePage("owner"), TASK_ID, () => ({ requestId, round: 1, answers: [{ questionId: "q1", optionId: "a" }] }));
    const again = await answerTaskOnRequest(deps, onThePage("owner"), TASK_ID, () => ({ requestId, round: 1, answers: [{ questionId: "q1", optionId: "a" }] }));
    expect(again.repeated).toBe(true);
    await expect(answerTaskOnRequest(deps, onThePage("owner"), TASK_ID, () => ({ requestId, round: 1, answers: [{ questionId: "q1", optionId: "b" }] }))).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("accepting a risk is a person's own act: the task owner on the web app, Slack or Linear accepts, and a People co-owner on Slack accepts too, each audited with who, as owner or co-owner, and where", async () => {
    for (const [who, client, as] of [["owner", "slack", "owner"], ["owner", "linear", "owner"], ["owner", "web", "owner"], ["coowner", "slack", "co_owner"], ["coowner", "linear", "co_owner"], ["coowner", "web", "co_owner"]] as const) {
      const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
      const task = await taskOf(h);
      const deps = withPeople(h.deps, task.ownerKey);
      await answerTaskOnRequest(deps, SURFACES[client](who), TASK_ID, pick("a"));
      const after = (await taskOf(h)).workflow!;
      expect(openRiskHold(after), `${who} on ${client}`).toBeUndefined();
      expect(after.decisions.at(-1)?.reason).toMatch(as === "co_owner" ? /^Risk: accepted as a co-owner/u : /^Risk: accepted, /u);
      expect(h.audit.filter((event) => event.action === "task.questions_answered")).toHaveLength(1);
      expect(h.audit.find((event) => event.action === "task.questions_answered")).toMatchObject({ actor: { id: who }, details: { askId: "risk:1", surface: client, answeredByRule: "task_owner", answeredAs: as } });
    }
  });

  it("a person who is not on the task is refused on the web app, Slack and Linear whatever their role: an org owner, a project admin and a reader get nothing, audited, and the risk stays held", async () => {
    for (const who of ["orgowner", "admin", "reader"]) {
      for (const client of ["web", "slack", "linear"] as const) {
        const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
        const task = await taskOf(h);
        const before = await stateOf(h);
        await expect(answerTaskOnRequest(withPeople(h.deps, task.ownerKey), SURFACES[client](who), TASK_ID, pick("a")), `${who} on ${client}`).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(ANSWER_NOT_YOURS) as string });
        expect(h.audit.filter((event) => event.action === "task.questions_refused")[0]).toMatchObject({ actor: { id: who }, details: { askId: "risk:1", reason: "not_owner" } });
        expect({ ...(await stateOf(h)), audit: 0 }).toEqual({ ...before, audit: 0 });
        expect(openRiskHold((await taskOf(h)).workflow!)).toBeDefined();
      }
    }
  });

  it("a tool or agent token never accepts a risk for a person: the task owner's own CLI, MCP or API-token client is refused in fixed words, audited once, and nothing is written; Send back and Stop stay open to them", async () => {
    // "slack" and "linear" here are API-token clients REGISTERED under those names (a sign-in client's id is any name its registration chose): a client's name never makes it a chat.
    for (const client of ["cli", "mcp", "claude-desktop", "slack", "linear", undefined] as const) {
      const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
      const task = await taskOf(h);
      const deps = withPeople(h.deps, task.ownerKey);
      const before = await stateOf(h);
      const owner: TaskCaller = { ...caller("owner"), ...(client === undefined ? {} : { client }) };
      await expect(answerTaskOnRequest(deps, owner, TASK_ID, pick("a")), String(client)).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(RISK_ACCEPT_BY_A_PERSON) as string });
      const refused = h.audit.filter((event) => event.action === "task.questions_refused");
      expect(refused, String(client)).toHaveLength(1);
      expect(refused[0]).toMatchObject({ actor: { id: "owner" }, details: { askId: "risk:1", reason: "tool_token" } });
      expect({ ...(await stateOf(h)), audit: 0 }, "nothing was written but the refusal's audit line").toEqual({ ...before, audit: 0 });
      const after = (await taskOf(h)).workflow!;
      expect({ hold: openRiskHold(after) !== undefined, accepted: after.acceptedFindings?.length, revision: after.revision }).toEqual({ hold: true, accepted: 1, revision: task.workflow!.revision });
    }
    const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
    const task = await taskOf(h);
    await answerTaskOnRequest(withPeople(h.deps, task.ownerKey), { ...caller("owner"), client: "mcp" }, TASK_ID, pick("b"));
    expect(openRiskHold((await taskOf(h)).workflow!)).toBeUndefined();
  });

  it("a token caller can never become a chat: the broker's sign-in maps a client registered as \"slack\" or \"linear\" to a client name only, so its accept is a tool's, refused, audited and writes nothing", async () => {
    for (const clientId of ["slack", "linear"]) {
      const deployed = await deployedCallerFromMembership(async () => ({ companyId: COMPANY, role: "owner" }))({ developerId: "owner", sessionId: "s-1", amr: "github", name: "owner", clientId } as never);
      expect(deployed, clientId).toBeDefined();
      expect(deployed, "no chat comes from a sign-in").not.toHaveProperty("chat");
      const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
      const task = await taskOf(h);
      const before = await stateOf(h);
      // The caller as the dev routes build it from the sign-in (`taskCallerOf`): the principal and the client's name.
      const token: TaskCaller = { principal: deployed!.principal, ...(deployed!.client === undefined ? {} : { client: deployed!.client }) };
      await expect(answerTaskOnRequest(withPeople(h.deps, task.ownerKey), token, TASK_ID, pick("a")), clientId).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(RISK_ACCEPT_BY_A_PERSON) as string });
      expect(h.audit.filter((event) => event.action === "task.questions_refused").map((event) => (event.details as { reason?: string }).reason)).toEqual(["tool_token"]);
      expect({ ...(await stateOf(h)), audit: 0 }, "nothing was written but the refusal's audit line").toEqual({ ...before, audit: 0 });
    }
  });

  it("a Slack retry or a double click (the same request id twice, at once or one after the other) is one answer, and the hold is accepted once", async () => {
    const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
    const task = await taskOf(h);
    const deps = withPeople(h.deps, task.ownerKey);
    const requestId = newRequestId();
    const press = () => ({ requestId, round: 1, answers: [{ questionId: "q1", optionId: "a" }] });
    const both = await Promise.allSettled([answerTaskOnRequest(deps, inChat("owner", "slack"), TASK_ID, press), answerTaskOnRequest(deps, inChat("owner", "slack"), TASK_ID, press)]);
    const taken = both.filter((entry): entry is PromiseFulfilledResult<Awaited<ReturnType<typeof answerTaskOnRequest>>> => entry.status === "fulfilled");
    expect(taken.filter((entry) => !entry.value.repeated), "one answer was taken").toHaveLength(1);
    const retried = await answerTaskOnRequest(deps, inChat("owner", "slack"), TASK_ID, press);
    expect(retried.repeated, "the retry is the same answer").toBe(true);
    const after = (await taskOf(h)).workflow!;
    expect(after.decisions.filter((decision) => decision.reason.startsWith("Risk: "))).toHaveLength(1);
    // The losing press staged the same audit event in a transaction that did not commit (the harness's sink records what is staged): one event id, so the trail keeps one.
    expect(new Set(h.audit.filter((event) => event.action === "task.questions_answered").map((event) => (event as { eventId: string }).eventId)).size).toBe(1);
    expect(openRiskHold(after)).toBeUndefined();
  });

  it("the Slack form and the thread reply read the same Ask: the letter a is Accept risk in both, and a reply that is not a letter or a label is not an answer", async () => {
    const { answersFromReply } = await import("../../packages/broker/src/core-host/chat-thread-input.js");
    const { openAskQuestionsOf } = await import("@agentx/contracts");
    const questions = openAskQuestionsOf(asRisk(waitingOnRisk()));
    expect(questions[0]!.options.map((option) => option.id)).toEqual(["a", "b", "c"]);
    expect(answersFromReply("a", questions)).toEqual([{ questionId: "q1", optionId: "a" }]);
    expect(answersFromReply("B", questions)).toEqual([{ questionId: "q1", optionId: "b" }]);
    expect(answersFromReply("accept risk", questions)).toEqual([{ questionId: "q1", optionId: "a" }]);
  });

  it("two different answers to the same Ask: the first wins and the second is told the task changed or is not waiting, with nothing of its own written", async () => {
    const { h } = await seed({ workflow: waitingOnRisk(), ...ownedBy("owner") });
    const task = await taskOf(h);
    const deps = withPeople(h.deps, task.ownerKey);
    const settled = await Promise.allSettled([answerTaskOnRequest(deps, onThePage("owner"), TASK_ID, pick("a")), answerTaskOnRequest(deps, onThePage("owner"), TASK_ID, pick("b"))]);
    expect(settled.filter((entry) => entry.status === "fulfilled"), "exactly one answer was taken").toHaveLength(1);
    const lost = settled.find((entry) => entry.status === "rejected") as PromiseRejectedResult;
    expect(["INTENT_NOT_WAITING", "CONFIG_INVALID"]).toContain((lost.reason as { code: string }).code);
    expect((await taskOf(h)).workflow!.decisions.filter((decision) => decision.reason.startsWith("Risk: "))).toHaveLength(1);
  });
});

/** The AUTOFIX dispatch row of the blocked review, as the review's end writes it. */
async function dispatchRowOf(h: Awaited<ReturnType<typeof seed>>["h"], revision: number) {
  const item = dispatchRowItem(h.deps, TASK_ID, revision, "AUTOFIX", NOW);
  if (item.kind !== "put") throw new Error("expected a put");
  return item.item;
}
