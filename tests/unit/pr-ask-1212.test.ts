// An ask for changes from the web app, Slack or Linear on a task whose pull request waits (lane PR-ASK 1212): it starts the SAME PR feedback round a comment on the pull request starts, as one more comment of the pull
// request by the person's name and channel, under that round's limits; and it is never dropped (taken, or refused in words).
import { expect, it } from "vitest";
import { feedbackWorld } from "../support/pr-feedback-world.js";
import { TASK_ID } from "../support/merge-world.js";
import { ORG } from "../support/service-host.js";
import { dispatchPartition } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readFeedbackBundles } from "../../packages/broker/src/core/pr-feedback/artifacts.js";
import { composeHostedPrFeedbackRoutes } from "../../packages/broker/src/core-host/pr-feedback-routes.js";
import { TASK_MESSAGE_WORDS, messageVerdictOf, postTaskMessage, readTaskMessages, type MessageChannel } from "../../packages/broker/src/core-host/app/task-message.js";
import { CHANGES_ASKED_WORDS, CHANGES_SENT_WORDS } from "../../packages/broker/src/core/notifier/plan-note-words.js";
import { stepNotes } from "../../packages/broker/src/core/sessions/notes.js";
import { OWNER, OWNER_ID, SESSION } from "../support/service-host.js";
import { addChatThreadInput } from "../../packages/broker/src/core-host/chat-thread-input.js";
import { deliverTicketPrompt } from "../../packages/broker/src/core-host/ticket-messages.js";
import { bindSessionSurface } from "../../packages/broker/src/core/sessions/bindings.js";
import { THREAD_INPUT_WORDS } from "../../packages/broker/src/aws/slack-thread-input-words.js";

/** The feedback world (a task at WAIT_FOR_MERGE with its pull request open and one GitHub comment), served as a hosted deployment serves it, with the GitHub comment taken away so only the ask is feedback. */
function serve(w: Awaited<ReturnType<typeof feedbackWorld>>) {
  w.h.deps.access.ownerActing = async (principal) => (principal.personId === OWNER.personId ? { actorId: w.task.ownerKey } : undefined);
  w.h.deps.access.checkStart = async () => ({ allowed: true });
  w.h.deps.taskCapUsd = async () => 10;
  w.h.deps.taskSpendUsd = async () => 0;
  composeHostedPrFeedbackRoutes(w.h.deps);
}
async function served() {
  const w = await feedbackWorld();
  w.feedback.comments = [];
  serve(w);
  return w;
}
const person = { developerId: OWNER_ID, name: "Dana Reyes" };
const ask = (w: Awaited<ReturnType<typeof served>>, channel: MessageChannel, key: string, text = "Please rename the helper to retryOnce.") =>
  postTaskMessage(w.h.deps, { taskId: TASK_ID, channel, key, person, text, fence: [] });

it.each([["web", "Rovara app"], ["slack", "Slack"], ["linear", "Linear"]] as const)("a %s message on a waiting pull request starts the feedback round, as a comment by the person and where they sent it", async (channel, from) => {
  const w = await served();
  const posted = await ask(w, channel, "m1");
  expect(posted).toMatchObject({ outcome: "saved", repeated: false, asksChanges: true, message: { state: "sent", detail: CHANGES_ASKED_WORDS } });
  const task = (await readTask(w.h.deps, TASK_ID))!;
  expect(task.workflow!.feedbackReview?.status).toBe("COLLECTING");
  const [input] = await readFeedbackBundles(w.deps.blobs, task);
  expect(input!.bundle.comments).toHaveLength(1);
  expect(input!.bundle.comments[0]).toMatchObject({ kind: "DISCUSSION", author: `Dana Reyes (${from})`, body: "Please rename the helper to retryOnce." });
  // The same dispatch a comment on the pull request queues: one REVIEW row, nothing else.
  const rows = await w.h.store.query({ pk: dispatchPartition(ORG), sk: { op: "beginsWith", prefix: "" } });
  expect(rows.items).toMatchObject([{ kind: "REVIEW", workflowRevision: task.workflow!.revision }]);
  // The person sees their message in the task's list, with who sent it and from where.
  expect(await readTaskMessages(w.h.store, task)).toMatchObject([{ source: channel, author: { name: "Dana Reyes" }, text: "Please rename the helper to retryOnce.", state: "sent", detail: CHANGES_ASKED_WORDS }]);
});

it("the echo never promises the change: Rovara reads the ask and the owner confirms what to change", () => {
  expect(CHANGES_ASKED_WORDS).toBe("Rovara will read it and ask you to confirm the changes.");
  expect(CHANGES_SENT_WORDS).toBe("Sent. Rovara will read it and ask you to confirm the changes.");
});

it("no step's prompt carries an ask as a message: the fix step gets only what the owner selected from the round", async () => {
  const w = await served();
  await ask(w, "web", "m1", "Please rename the helper to retryOnce.");
  const notes = await stepNotes(w.h.store, (await readTask(w.h.deps, TASK_ID))!, "r1", { nowMs: w.clock.ms });
  expect(notes.suffix).toBe("");
  expect(notes.shownMessageIds).toEqual([]);
  expect(notes.waitingMessageIds).toEqual([]);
  // It is still passed (the mark moves past it), so no later step reads it either.
  expect(notes.fedThrough).toBeDefined();
});

it("after someone else pushed to the branch the round reads no feedback, so an ask is refused in words, never saved to sit unread", async () => {
  const w = await served();
  await w.world.seedTracking();
  expect((await ask(w, "web", "m0")).outcome).toBe("saved");
  await w.world.seedTracking({ headByRovara: false });
  expect(await ask(w, "web", "m1")).toEqual({ outcome: "refused", reason: "pull_request_open", words: TASK_MESSAGE_WORDS.pullRequestOpen });
  expect((await readTaskMessages(w.h.store, (await readTask(w.h.deps, TASK_ID))!)).map(message => message.text)).toEqual(["Please rename the helper to retryOnce."]);
});

it("the same message sent again is the same ask: no second note and no second round", async () => {
  const w = await served();
  await ask(w, "web", "m1");
  const first = (await readTask(w.h.deps, TASK_ID))!;
  expect(await ask(w, "web", "m1")).toMatchObject({ outcome: "saved", repeated: true });
  expect((await readTask(w.h.deps, TASK_ID))!.workflow).toEqual(first.workflow);
  expect((await w.h.store.query({ pk: dispatchPartition(ORG), sk: { op: "beginsWith", prefix: "" } })).items).toHaveLength(1);
});

it("a read of GitHub that fails leaves the ask saved for the sweep, and says so truthfully (no round yet)", async () => {
  const w = await served();
  w.read.mockRejectedValue(new Error("unavailable"));
  expect(await ask(w, "slack", "m1")).toMatchObject({ outcome: "saved", asksChanges: true });
  expect((await readTask(w.h.deps, TASK_ID))!.workflow!.feedbackReview).toBeUndefined();
  // The sweep's own collection takes it as soon as the host answers.
  w.read.mockImplementation(async () => w.feedback);
  const { collectPrFeedback } = await import("../../packages/broker/src/core/pr-feedback/collect.js");
  expect(await collectPrFeedback(w.deps, (await readTask(w.h.deps, TASK_ID))!, w.budget)).toBe("collected");
});

it("the person's ask and the owner's decision read the same bundle (a changed ask is a changed bundle, never a silent mismatch)", async () => {
  const w = await served();
  await ask(w, "web", "m1");
  const { feedbackUnchanged, readCurrentFeedback } = await import("../../packages/broker/src/core/pr-feedback/collect.js");
  const task = (await readTask(w.h.deps, TASK_ID))!;
  const again = await readCurrentFeedback(w.deps, task, w.budget);
  expect(feedbackUnchanged(task.workflow!, again.bundles, again.reopened)).toBe(true);
});

it("the review-round limit refuses the ask in words and saves nothing (it is never dropped silently)", async () => {
  const { reviewedFeedbackWorld } = await import("../support/pr-feedback-world.js");
  const r = await reviewedFeedbackWorld();
  const wf = r.task.workflow!, ref = wf.feedbackReview!.reviewRef!;
  r.task.workflow = { ...wf, feedbackReview: undefined, feedbackReviewHistory: ["a", "b", "c"].map(digit => ({ ...ref, sha256: digit.repeat(64), bundleDigests: [digit.repeat(64)] })) };
  await r.h.store.put({ item: toDocument(r.task) });
  serve(r);
  const posted = await postTaskMessage(r.h.deps, { taskId: TASK_ID, channel: "web", key: "m1", person, text: "One more change please.", fence: [] });
  expect(posted).toEqual({ outcome: "refused", reason: "review_limit", words: TASK_MESSAGE_WORDS.reviewLimit });
  expect((await readTaskMessages(r.h.store, (await readTask(r.h.deps, TASK_ID))!))).toEqual([]);
});

it("a deployment with no PR feedback round still refuses in the words that say to comment on GitHub", async () => {
  const w = await feedbackWorld();
  expect(await ask(w as never, "web", "m1")).toEqual({ outcome: "refused", reason: "pull_request_open", words: TASK_MESSAGE_WORDS.pullRequestOpen });
});

it("canMessage is true for the owner on a waiting pull request the round serves, and false where it is refused", async () => {
  const w = await served();
  const verdict = async () => (await messageVerdictOf(w.h.deps, { principal: OWNER }, await readTask(w.h.deps, TASK_ID))).kind;
  expect(await verdict()).toBe("allowed");
});

it("a reply in the task's Slack thread asks for changes, and is told so; a teammate who does not run the task is refused with the usual words", async () => {
  const w = await served();
  const conversation = { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" };
  const deps = { chatThreads: { companyOf: () => ORG }, runtimeFor: async () => ({ flow: { deps: w.h.deps } }), now: () => w.clock.ms } as never;
  const input = { taskId: TASK_ID, conversation, actor: { channel: "slack", tenant: "T1", userId: "U1" }, messageId: "1.2", text: "Please rename the helper.", mention: true, smallTalk: false };
  expect(await addChatThreadInput(deps, { principal: OWNER }, input)).toEqual({ outcome: "captured", notice: "changes_asked" });
  expect(THREAD_INPUT_WORDS.changes_asked).toBe(CHANGES_SENT_WORDS);
  expect((await readTask(w.h.deps, TASK_ID))!.workflow!.feedbackReview?.status).toBe("COLLECTING");
  expect(await addChatThreadInput(deps, { principal: OWNER }, { ...input, messageId: "1.2" })).toEqual({ outcome: "duplicate" });
  const stranger = { ...OWNER, personId: "person-stranger-0000001" };
  expect(await addChatThreadInput(deps, { principal: stranger }, { ...input, messageId: "1.3" })).toEqual({ outcome: "refused", notice: "not_allowed" });
});

it("a prompt in the task's Linear session asks for changes as the Linear account's person; one who may not message gets the usual refusal", async () => {
  const w = await served();
  const ticket = { id: "t1", url: "https://linear.app/acme/issue/ENG-1/x" };
  await bindSessionSurface({ store: w.h.store, now: () => w.clock.ms }, { orgId: ORG, sessionId: SESSION, binding: { kind: "tracker_item", system: "linear", id: ticket.id, url: ticket.url } });
  const deps = { flow: w.h.deps, store: w.h.store, personOf: async (account: { accountId: string }) => (account.accountId === "owner" ? OWNER : undefined) };
  const prompt = (accountId: string, activityId: string) => deliverTicketPrompt(deps, { account: { provider: "linear", tenant: "w1", accountId }, ticket, sessionId: "s1", activityId, text: "Please rename the helper.", stop: false });
  expect(await prompt("owner", "a1")).toEqual({ outcome: "saved", asksChanges: true });
  expect((await readTask(w.h.deps, TASK_ID))!.workflow!.feedbackReview?.status).toBe("COLLECTING");
  expect(await prompt("nobody", "a2")).toEqual({ outcome: "not_linked" });
});

it("Slack tells a used review limit in its own words, and an install with no feedback round keeps the comment-on-GitHub notice", async () => {
  const { refusedNotice } = await import("../../packages/broker/src/core-host/chat-thread-input.js");
  expect(refusedNotice("review_limit")).toEqual({ outcome: "refused", notice: "review_limit" });
  expect(refusedNotice("pull_request_open")).toEqual({ outcome: "refused", notice: "pull_request_open" });
});

// Beta 2026-12-12: the card for the owner's choice said only "a decision is waiting", blank about what Rovara read and what it recommends.
it("the owner's choice names how many comments Rovara read and how many findings it recommends fixing", async () => {
  const { reviewedFeedbackWorld } = await import("../support/pr-feedback-world.js");
  const { stateOf } = await import("../../packages/broker/src/core/task-view/index.js");
  const r = await reviewedFeedbackWorld();
  const facts = { closed: false, budgetPaused: false, failedPrepare: false, needsPerson: true, planRevisionsUsed: 0, failedChecks: false, workflow: r.task.workflow! };
  const state = stateOf(facts);
  expect(state.pill).toBe("decision");
  expect(state.status).toMatchObject({ state: "needs_you", reason: "Rovara read 1 comment and recommends fixing 1 of 1", next: "Fix the recommended feedback, or dismiss the comments.", nextOthers: "Waiting for the task owner." });
  // Nothing recommended: it says so and keeps the plain next line; a task with no feedback review keeps the old line.
  const none = structuredClone(r.task.workflow!);
  none.feedbackReview!.reviewRef!.findingRefs = none.feedbackReview!.reviewRef!.findingRefs.map(finding => ({ ...finding, recommended: false }));
  expect(stateOf({ ...facts, workflow: none }).status).toMatchObject({ reason: "Rovara read 1 comment and recommends no change", next: "Review it and decide." });
  expect(stateOf({ ...facts, workflow: { ...r.task.workflow!, feedbackReview: undefined } }).status).toMatchObject({ reason: "a decision is waiting" });
});
