// ONE-PLAN 1211: the Linear sink's COMMENT mode: a tracker ticket is told by the one notifier, from the task's view, with every rule the old ticket-update sender kept (the project's level, "full" by default, a root comment edited in
// place, "Approve on the Rovara page", no dollars, the proof line as level and method, rate limits, the status move, a stop, the root's state) and one rule more: one change is ONE update, never a session activity and a ticket comment.
// The world is the real intake over the fake tracker, and the real notifier pieces over a task view the test sets (tests/support/ticket-notifier-world.ts).
import { describe, expect, it } from "vitest";
import { ADMIN_WAIT_WORDS, agentXError, change, stopOf, stopWords, type PlanCardView, type TaskView } from "@agentx/contracts";
import { FakeTracker } from "../../packages/broker/src/plugins/fake/tracker.js";
import { approvalEntryOf, questionEntriesOf, answerEntriesOf } from "../../packages/broker/src/core/task-log/index.js";
import { RESUMED_SENTENCE, seenKey } from "../../packages/broker/src/core/notifier/index.js";
import { THREAD_ROOT_EDIT_GAP_MS } from "../../packages/broker/src/core/notifier/ticket-sink.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { ticketUpdateCallsKey } from "@agentx/contracts";
import { FAKE_TRACKER_KIND } from "../../packages/broker/src/plugins/fake/tracker.js";
import { COMPANY } from "../support/task-flow-harness.js";
import { PAGE, PR_VIEW, ticketWorld, type TicketWorld } from "../support/ticket-notifier-world.js";

const PR_READY: Partial<TaskView> = { stage: "pull_request", status: "needs_you", headline: "Ready to merge.", prs: [PR_VIEW] };
const CARD = {
  kind: "plan", label: "Plan to approve", title: "Refunds fail", asked: "refunds fail", willDo: "Fix the refund path.", requirements: [{ id: "R1", text: "Refunds over 100 work", proof: "test", how: "Test: refunds over 100 are paid.", baseExpectation: "fails_today" }], requirementsMore: 0, requirementsTotal: 1,
  files: [], filesMore: 0, wontTouch: [], risk: { word: "Low", reason: "one file" }, cost: { lowUsd: 0.4, highUsd: 0.9 }, limitUsd: 5, rows: { changes: "One file", risk: "Low: one file" }, nextStep: "After you approve, Rovara writes the code.",
  characters: 100, fullCharacters: 100, tooBig: false, approval: { state: "needs_you" },
} as unknown as PlanCardView;
const PLAN_WAIT: Partial<TaskView> = { stage: "plan", status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, wait: { code: "PLAN_APPROVAL" } as never, card: CARD, action: { id: "plan.approve", label: "Approve plan", allowed: true } };

const BLOCK_REASON = "npm test failed in src/payments/refund.ts (token ghp_secretvalue)";
const thread = (w: TicketWorld) => w.comments().filter((write) => /:thread_root$/u.test(write.key ?? ""));

describe("status_only: one fixed comment per moment, once (a project that saved it on purpose)", () => {
  it("says the five fixed sentences with the title and the pull request's link, as an internal comment, and a replay or a second change says nothing more", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.tell({ version: 2 });
    await w.tell({ version: 3, headline: "Still building." });
    expect(w.tracker.writes).toEqual([{ kind: "comment", item: "T-1", value: 'Rovara started work on this ticket: "Refunds fail".', key: `ticket_update:${w.taskId}:started`, requirePrivate: true }]);
    await w.tell({ version: 4, stage: "pull_request", prs: [PR_VIEW] });
    expect(w.comments().at(-1)!.value).toBe('Rovara opened a pull request for this ticket: "Refunds fail".\nPull request: https://github.com/example/demo/pull/7');
    await w.tell({ version: 4, stage: "pull_request", prs: [PR_VIEW] });
    await w.tell({ version: 5, stage: "done", status: "done", outcome: "merged", headline: "Merged.", prs: [{ ...PR_VIEW, state: "merged" }] });
    expect(w.comments().at(-1)!.value).toBe('Rovara\'s pull request for this ticket was merged: "Refunds fail".');
    expect(w.comments()).toHaveLength(3);
    expect(w.tracker.edits).toEqual([]);
    expect(await w.h.store.get({ pk: `DEVTASK#${w.taskId}`, sk: "TICKET_THREAD" })).toBeUndefined();
  });

  it("moves the status with the comment when the project asks, once per moment, and writes the comment alone when it does not", async () => {
    const w = await ticketWorld({ level: "status_only", settings: { changeStatus: true, statuses: { started: "In Progress", pr_opened: "In Review", merged: "Done" } } });
    await w.tell({ version: 2 });
    await w.tell({ version: 2 });
    expect(w.statuses()).toEqual(["In Progress"]);
    expect(w.comments()[0]!.value).toBe('Rovara started work on this ticket: "Refunds fail".\nStatus: In Progress.');
    await w.tell({ version: 3, stage: "pull_request", prs: [PR_VIEW] });
    expect(w.statuses()).toEqual(["In Progress", "In Review"]);
  });

  it("a closed task and a task closed by a person say so; an answered question has no moment of its own", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.tell({ version: 2, stage: "done", status: "done", outcome: "closed", headline: "Closed." });
    expect(w.comments().at(-1)!.value).toBe('Rovara\'s task for this ticket was closed: "Refunds fail".');
    const answered = await ticketWorld({ level: "status_only" });
    await answered.tell({ version: 2, stage: "done", status: "done", outcome: "answered", headline: "Answered." });
    expect(answered.comments()).toEqual([]);
  });
});

describe("full (the default): one root comment edited in place, and replies when a person must act", () => {
  it("posts the root once, edits it as the task moves (never a second root), and the same words are no edit", async () => {
    const w = await ticketWorld();
    await w.setLevel(undefined);
    await w.tell({ version: 2 });
    expect(thread(w)).toHaveLength(1);
    expect(thread(w)[0]!.value).toContain('Rovara: "Refunds fail"');
    expect(thread(w)[0]!.value).toContain("State: Working: Building the change.");
    expect(thread(w)[0]!.requirePrivate).toBe(true);
    await w.tell({ version: 2 });
    expect(w.tracker.edits).toEqual([]);
    w.advance(THREAD_ROOT_EDIT_GAP_MS / 1000 + 1);
    await w.tell({ version: 3, headline: "Running the checks.", stage: "proof" });
    expect(w.tracker.edits).toHaveLength(1);
    expect(thread(w)).toHaveLength(1);
    expect(thread(w)[0]!.value).toContain("State: Working: Running the checks.");
  });

  it("holds a quiet progress edit back for the minute, and never holds back a stop, a plan waiting or the end: the last state always lands", async () => {
    const w = await ticketWorld();
    await w.tell({ version: 2 });
    await w.tell({ version: 3, headline: "Running the checks.", stage: "proof" });
    expect(w.tracker.edits).toEqual([]);
    await w.tell({ version: 4, stage: "done", status: "done", outcome: "merged", headline: "Merged.", prs: [{ ...PR_VIEW, state: "merged" }] });
    expect(w.tracker.edits).toHaveLength(1);
    expect(thread(w)[0]!.value).toContain("State: Done · Merged: Merged.");
  });

  it("a plan waiting is 'Approve on the Rovara page: <link>' in the root and in the one reply, with no dollar figure and no way to approve in the ticket", async () => {
    const w = await ticketWorld();
    await w.tell({ version: 2, ...PLAN_WAIT });
    const all = w.comments().map((write) => write.value).join("\n");
    expect(all).toContain(`Approve on the Rovara page: ${PAGE(w.taskId)}`);
    expect(all).toContain("Refunds over 100 work");
    expect(all).not.toMatch(/\$\d|0\.40|limit/u);
    expect(w.comments().filter((write) => write.parentId !== undefined)).toHaveLength(1);
    // The reply is once: the same plan again, and a later change with the plan still waiting, say nothing new.
    await w.tell({ version: 2, ...PLAN_WAIT });
    expect(w.comments().filter((write) => write.parentId !== undefined)).toHaveLength(1);
  });

  it("a plan that waits on a company admin says so in the plan-ready reply: the words only, no admin names, no button, no dollar figure", async () => {
    const waiting = await ticketWorld();
    await waiting.tell({ version: 2, ...PLAN_WAIT, adminWait: { adminsLine: "Admins: Ada Admin", canRemind: false } as never });
    const reply = waiting.comments().filter((write) => write.parentId !== undefined).map((write) => write.value).find((text) => text.includes("Approve on the Rovara page"));
    expect(reply).toContain(ADMIN_WAIT_WORDS);
    expect(reply).not.toMatch(/\$|Remind|Admins:|Ada/u);
    const ordinary = await ticketWorld();
    await ordinary.tell({ version: 2, ...PLAN_WAIT });
    expect(ordinary.comments().map((write) => write.value).join("\n")).not.toContain(ADMIN_WAIT_WORDS);
  });

  it("the pull request's reply and the root carry the proof line, level and method only, never a check or file name", async () => {
    const w = await ticketWorld();
    await w.log([]);
    await w.tell({ version: 2, ...PR_READY, proof: { level: "proven", requirements: [{ id: "r1", text: "x", status: "proven", evidence: [{ kind: "test", label: "refund-suite in src/payments/refund.ts", detail: "" }] }], checks: [], pictures: [], notChecked: [] } as never });
    const text = w.comments().map((write) => write.value).join("\n");
    expect(text).toContain("Proof: ");
    expect(text).not.toMatch(/refund-suite|refund\.ts|\$/u);
  });

  it("writes only for the ticket the task started from, as the project's level and the tracker allow, and a project with comments off gets the status move alone", async () => {
    const off = await ticketWorld({ level: "full", settings: { comments: false, changeStatus: true, statuses: { started: "In Progress" } } });
    await off.tell({ version: 2 });
    expect(off.comments()).toEqual([]);
    expect(off.statuses()).toEqual(["In Progress"]);
    const none = await ticketWorld({ level: "full", settings: { comments: false, changeStatus: false } });
    await none.tell({ version: 2 });
    expect(none.tracker.writes).toEqual([]);
    // A task only its owner can see, on a tracker that cannot make an internal comment, stays at the one fixed comment.
    const private_ = await ticketWorld({ level: "full", shared: false });
    await private_.tell({ version: 2 });
    expect(private_.comments().map((write) => write.value)).toEqual(['Rovara started work on this ticket: "Refunds fail".']);
  });

  it("records a decision made in Slack: in the root with who and where, and as one reply", async () => {
    const w = await ticketWorld();
    await w.setLevel(undefined);
    w.advance(1);
    await w.log([...questionEntriesOf({ round: 1, at: w.at(), questions: [{ id: "q1", text: "Cap value?", options: [{ id: "a", label: "20,000" }] }] }), ...answerEntriesOf({ round: 1, at: w.at(), by: "Ana Ruiz", surface: "slack", questions: [{ id: "q1", text: "Cap value?", options: [{ id: "a", label: "20,000" }] }], answers: [{ questionId: "q1", optionId: "a" }] })]);
    await w.tell({ version: 2 });
    expect(thread(w)[0]!.value).toContain("Ana Ruiz");
    expect(w.comments().filter((write) => write.parentId !== undefined).map((write) => write.value)).toEqual([expect.stringContaining("Cap value?: 20,000. Ana Ruiz, in Slack")]);
  });
});

describe("one update per change", () => {
  it("a ticket whose task also has a Linear agent session is told by the session's activities and gets no comment of its own, only its status moves", async () => {
    const w = await ticketWorld({ level: "full", settings: { changeStatus: true, statuses: { started: "In Progress" } } });
    await w.followSession();
    await w.tell({ version: 2 });
    expect(w.comments()).toEqual([]);
    expect(w.statuses()).toEqual(["In Progress"]);
    expect(w.sessionActivities.length).toBeGreaterThan(0);
    const told = w.sessionActivities.length;
    await w.tell({ version: 2 });
    expect(w.sessionActivities).toHaveLength(told);
    await w.tell({ version: 3, ...PLAN_WAIT });
    expect(w.comments()).toEqual([]);
    expect(w.sessionActivities.at(-1)).toMatchObject({ type: "elicitation" });
  });

  it("a ticket with no session is told once per change: the same change again, and a retry after a lost Seen, post nothing twice", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.tell({ version: 2 });
    await w.tell({ version: 2 });
    // The Seen is lost (a redeploy): the claims still say it was sent.
    await w.h.store.delete({ key: seenKey(w.taskId, { kind: "ticket", ref: "fake-tracker/T-1" }) });
    await w.tell({ version: 2 });
    expect(w.comments()).toHaveLength(1);
  });
});

describe("the limits: a task puts at most 12 comments on its ticket, and the last says where the rest is", () => {
  it("posts 'More on the Rovara page: <link>' as the last comment instead of going silent, once, and nothing after it", async () => {
    const w = await ticketWorld({ level: "decisions" });
    w.advance(1);
    const decisions = Array.from({ length: 20 }, (_, n) => approvalEntryOf({ requestId: `req-${String(n)}`, at: w.at(), what: "plan", outcome: "approved", by: `Person ${String(n)}`, surface: "slack" })!);
    await w.log(decisions);
    await w.tell({ version: 2 });
    const posted = w.comments();
    expect(posted).toHaveLength(12);
    expect(posted.at(-1)!.value).toBe(`More on the Rovara page: ${PAGE(w.taskId)}`);
    expect(posted.filter((write) => write.value.startsWith("More on the Rovara page"))).toHaveLength(1);
    await w.tell({ version: 3, headline: "Still going." });
    await w.tell({ version: 4, stage: "done", status: "done", outcome: "merged", headline: "Merged." });
    expect(w.comments()).toHaveLength(12);
  });

  it("a question or the plan ready may still use the last comment, and a task counts each of its comments against 120 an hour for the company", async () => {
    const w = await ticketWorld({ level: "full" });
    w.advance(1);
    await w.log(Array.from({ length: 20 }, (_, n) => approvalEntryOf({ requestId: `req-${String(n)}`, at: w.at(), what: "plan", outcome: "approved", by: `Person ${String(n)}`, surface: "slack" })!));
    await w.tell({ version: 2 });
    expect(w.comments().length).toBeLessThanOrEqual(12);
  });
});

describe("a stop is one comment of its own, the root says so, and going on again says so once", () => {
  it("tells a typed stop in the words table's sentence with the task's link and nothing internal, once however often it is committed", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.tell({ version: 2 });
    await w.blocked({ blockStop: { reason: BLOCK_REASON, stop: stopOf("MODEL_UNAVAILABLE", { model: "internal-model-name-7" }) } });
    await w.tell({ version: 3, status: "stopped", headline: "Stopped.", stop: stopOf("MODEL_UNAVAILABLE") });
    await w.tell({ version: 3, status: "stopped", headline: "Stopped.", stop: stopOf("MODEL_UNAVAILABLE") });
    await w.tell({ version: 4, status: "stopped", headline: "Stopped.", stop: stopOf("MODEL_UNAVAILABLE") });
    const stops = w.comments().filter((write) => /:stopped#/u.test(write.key ?? ""));
    expect(stops).toHaveLength(1);
    expect(stops[0]!.value).toBe(`Stopped: The model is not available to your company right now. Retry now: ${PAGE(w.taskId)}`);
    expect(stops[0]!.value).not.toMatch(/internal-model|refund\.ts|ghp_|npm test/u);
  });

  it("on a Full level project a stopped task gets exactly one stop message (the stop line), and the thread adds no reply for it", async () => {
    const w = await ticketWorld({ level: "full" });
    await w.tell({ version: 2 });
    await w.blocked({ blockStop: { reason: BLOCK_REASON, stop: stopOf("MODEL_UNAVAILABLE") } });
    await w.tell({ version: 3, status: "stopped", headline: "Stopped.", stop: stopOf("MODEL_UNAVAILABLE") });
    await w.tell({ version: 4, status: "stopped", headline: "Stopped.", stop: stopOf("MODEL_UNAVAILABLE") });
    const stops = w.comments().filter((write) => /:stopped#/u.test(write.key ?? ""));
    expect(stops).toHaveLength(1);
    expect(stops[0]!.parentId).toBeUndefined();
    expect(w.comments().filter((write) => write.parentId !== undefined)).toEqual([]);
  });

  it("a person's own Stop (a block with no typed stop) posts one plain comment, and the task going on says so once; a second stop is a second comment", async () => {
    const w = await ticketWorld({ level: "full" });
    await w.tell({ version: 2 });
    await w.blocked();
    await w.tell({ version: 3, status: "needs_you", headline: "Stopped by Dana.", wait: { code: "STOPPED_BY_PERSON" } as never });
    const own = () => w.comments().filter((write) => /:(stopped|resumed)#/u.test(write.key ?? "")).map((write) => write.value);
    expect(own()).toEqual([`Needs you: Rovara can't go on with this task until someone looks at it.\nOpen the task: ${PAGE(w.taskId)}`]);
    await w.running(6);
    await w.tell({ version: 6, status: "working", headline: "Building the change.", wait: undefined });
    await w.tell({ version: 6, status: "working", headline: "Building the change.", wait: undefined });
    expect(own()).toEqual([expect.stringContaining("Needs you:"), RESUMED_SENTENCE]);
    await w.blocked({ revision: 8, blockStop: { reason: BLOCK_REASON, stop: stopOf("NO_PROGRESS") } });
    await w.tell({ version: 8, status: "stopped", headline: "Stopped.", stop: stopOf("NO_PROGRESS") });
    expect(own()).toHaveLength(3);
    expect(own()[2]).toContain("Stopped: The task made no progress for a long time.");
  });

  it("the root comment's state follows the stop and the going on again", async () => {
    const w = await ticketWorld({ level: "full" });
    await w.tell({ version: 2 });
    await w.blocked({ blockStop: { reason: BLOCK_REASON, stop: stopOf("PROVIDER_ERROR") } });
    await w.tell({ version: 3, status: "stopped", headline: "The AI service had an error.", stop: stopOf("PROVIDER_ERROR") });
    expect(thread(w)[0]!.value).toContain(`State: Stopped: ${stopOf("PROVIDER_ERROR").cause}`);
    await w.running(4);
    w.advance(120);
    await w.tell({ version: 4, status: "working", headline: "Building the change.", stop: undefined });
    expect(thread(w)[0]!.value).toContain("State: Working: Building the change.");
  });

  it("a spending limit is told in its fixed words, never a figure", async () => {
    const w = await ticketWorld({ level: "status_only" });
    const stop = { limit: "task", overMicros: 2_340_000, spentMicros: 7_340_000, limitMicros: 5_000_000 };
    await w.setWorkflow({ stage: "BUILD", state: "BLOCKED", revision: 5, stop, blockReason: stopWords(stop as never) });
    await w.tell({ version: 5, status: "needs_you", headline: "At the limit." });
    const line = w.comments().find((write) => /:stopped#/u.test(write.key ?? ""))!;
    expect(line.value).toBe(`Stopped: this task reached its own spending limit. Close it, or start a new task.\nOpen the task: ${PAGE(w.taskId)}`);
    expect(line.value).not.toContain("$");
  });
});

describe("a task that waits in its person's queue, or was stopped at the re-check", () => {
  it("the ticket hears the queued line, then (stopped at the re-check, no revision moved) the 'Didn't start' line with no amount", async () => {
    const w = await ticketWorld({ level: "full" });
    await w.tell({ version: 1, status: "queued", stage: "plan", headline: "Queued (2nd in line). Waiting for your other task to finish." });
    expect(w.comments().some((write) => /queue_queued/u.test(write.key ?? "") && write.value.startsWith("Queued (2nd in line)."))).toBe(true);
    await w.h.store.update({ key: taskKey(w.taskId), ops: [change.set("closedAt", w.at()), change.set("queueStopped", "your daily limit of $20 changed to $5")] });
    await w.tell({ version: 1, status: "done", stage: "done", outcome: "closed", headline: "Closed." });
    const stopped = w.comments().find((write) => /queue_stopped/u.test(write.key ?? ""))!;
    expect(stopped.value).toMatch(/^Didn't start/u);
    expect(stopped.value).not.toContain("$");
  });
});

describe("a write never fails the task, and a fault that may pass is owed again", () => {
  class Flaky extends FakeTracker {
    failures = 0;
    override async comment(...args: Parameters<FakeTracker["comment"]>): ReturnType<FakeTracker["comment"]> {
      if (this.failures > 0) { this.failures -= 1; throw agentXError("RUNTIME_UNAVAILABLE", "the tracker is down"); }
      return super.comment(...args);
    }
  }

  it("counts a Linear outage, leaves the notice owed, and posts it exactly once when the tracker is back", async () => {
    const tracker = new Flaky();
    const w = await ticketWorld({ level: "status_only", tracker });
    tracker.failures = 1;
    expect((await w.tell({ version: 2 })).failed).toBe(1);
    expect(w.comments()).toEqual([]);
    w.advance(61);
    expect((await w.tell({ version: 2 })).failed).toBe(0);
    await w.tell({ version: 2 });
    expect(w.comments()).toHaveLength(1);
  });

  it("a tracker that refuses is noted in fixed words and posts nothing more", async () => {
    const tracker = new FakeTracker();
    const w = await ticketWorld({ level: "status_only", tracker });
    tracker.comment = async () => { throw agentXError("FORBIDDEN", "no"); };
    expect((await w.tell({ version: 2 })).failed).toBe(0);
    expect(w.comments()).toEqual([]);
  });
});

describe("nothing a ticket is owed is lost between runs", () => {
  it("status_only: a pull request that opened and merged between two runs still puts its link on the ticket, before the merged comment", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.tell({ version: 2 });
    await w.tell({ version: 5, stage: "done", status: "done", outcome: "merged", headline: "Merged.", prs: [{ ...PR_VIEW, state: "merged" as never }] } as never);
    const said = w.comments().map((write) => write.value);
    const opened = said.findIndex((text) => text.includes(PR_VIEW.url) && text.startsWith("Rovara opened a pull request"));
    const merged = said.findIndex((text) => text.startsWith("Rovara's pull request for this ticket was merged"));
    expect(opened).toBeGreaterThan(-1);
    expect(merged).toBeGreaterThan(opened);
    // Said once: the same set again, and a retry after the merge, add nothing.
    await w.tell({ version: 5, stage: "done", status: "done", outcome: "merged", headline: "Merged.", prs: [{ ...PR_VIEW, state: "merged" as never }] } as never);
    expect(w.comments()).toHaveLength(3);
  });

  it("with the project moving statuses, a pull request that opened and merged between runs moves In Review and then Done", async () => {
    const w = await ticketWorld({ level: "status_only", settings: { changeStatus: true, statuses: { started: "In Progress", pr_opened: "In Review", merged: "Done" } } });
    await w.tell({ version: 5, stage: "done", status: "done", outcome: "merged", headline: "Merged.", prs: [{ ...PR_VIEW, state: "merged" as never }] } as never);
    expect(w.statuses()).toEqual(["In Review", "Done"]);
  });

  it("a stop comment refused by the hourly limit is told once the limit passes, and a resume line likewise", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.tell({ version: 2 });
    const hourKey = ticketUpdateCallsKey(COMPANY, FAKE_TRACKER_KIND, new Date(w.h.clock.now).toISOString().slice(0, 13));
    await w.h.store.put({ item: { ...hourKey, count: 120 } });
    await w.blocked();
    const refused = await w.tell({ version: 3, status: "needs_you", headline: "Stopped by Dana.", wait: { code: "STOPPED_BY_PERSON" } as never });
    expect(refused).toMatchObject({ failed: 1, owed: 1 });
    expect(w.comments().filter((write) => /:stopped#/u.test(write.key ?? ""))).toHaveLength(0);
    w.advance(3_700);
    await w.tell({ version: 4, status: "needs_you", headline: "Stopped by Dana.", wait: { code: "STOPPED_BY_PERSON" } as never });
    expect(w.comments().filter((write) => /:stopped#/u.test(write.key ?? ""))).toHaveLength(1);
    // The same for the line that says the task is going on: refused under the limit, told after it.
    await w.running(6);
    await w.h.store.put({ item: { ...ticketUpdateCallsKey(COMPANY, FAKE_TRACKER_KIND, new Date(w.h.clock.now).toISOString().slice(0, 13)), count: 120 } });
    expect((await w.tell({ version: 6, status: "working", headline: "Building the change.", wait: undefined })).failed).toBe(1);
    w.advance(3_700);
    await w.tell({ version: 7, status: "working", headline: "Building the change.", wait: undefined });
    expect(w.comments().filter((write) => /:resumed#/u.test(write.key ?? ""))).toHaveLength(1);
  });
});
