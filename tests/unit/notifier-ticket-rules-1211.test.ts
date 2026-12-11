// ONE-PLAN 1211: the rules the ticket thread kept from before it moved onto the one notifier, held one by one against the Linear sink's comment mode (what the level allows of a tracker and a task, what is written is inert and redacted,
// the limits, a write that never fails the task, only the ticket the task started from, and the contract's defaults). The world is tests/support/ticket-notifier-world.ts.
import { describe, expect, it } from "vitest";
import { TrackerWriteRefusedError, change, intakeItemIdOf, intakeItemKey, ticketUpdateCallsKey, type TaskLogEntry, type Tracker } from "@agentx/contracts";
import { answerEntriesOf, approvalEntryOf, planSummaryEntryOf, pullRequestEntryOf, questionEntriesOf, readTaskLog } from "../../packages/broker/src/core/task-log/index.js";
import { renderRoot } from "../../packages/broker/src/core/ticket-updates/thread-render.js";
import { readIntakeItem } from "../../packages/broker/src/core/intake/store.js";
import { THREAD_ROOT_EDITS_PER_HOUR, THREAD_ROOT_EDITS_PER_TASK, THREAD_ROOT_EDIT_GAP_MS } from "../../packages/broker/src/core/notifier/ticket-sink.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { FAKE_TRACKER_KIND, FakeTracker } from "../../packages/broker/src/plugins/fake/tracker.js";
import { COMPANY } from "../support/task-flow-harness.js";
import { InternalFake, ticketWorld, type TicketWorld } from "../support/ticket-notifier-world.js";

const QUESTIONS = [{ id: "q1", text: "Cap value?", options: [{ id: "a", label: "20,000" }, { id: "b", label: "50,000" }] }];
const PR = { repository: "demo", number: 7, url: "https://github.com/example/demo/pull/7" };
const fakeToken = (): string => `${["gh", "p_"].join("")}${"A1b2".repeat(9)}`;
const STARTED = (w: TicketWorld) => [{ kind: "comment", item: "T-1", value: 'Rovara started work on this ticket: "Refunds fail".', key: `ticket_update:${w.taskId}:started`, requirePrivate: true }];
const questionsAt = (w: TicketWorld, round = 1) => questionEntriesOf({ round, at: w.at(), questions: QUESTIONS });
const answersAt = (w: TicketWorld, by = "Ana Ruiz", round = 1) => answerEntriesOf({ round, at: w.at(), by, surface: "slack", questions: QUESTIONS, answers: [{ questionId: "q1", optionId: "a" }] });
const root = (w: TicketWorld): string => w.comments().find((write) => /:thread_root$/u.test(write.key ?? ""))!.value;
const threadRow = (w: TicketWorld) => w.h.store.get({ pk: `DEVTASK#${w.taskId}`, sk: "TICKET_THREAD" });

describe("what the level allows of this tracker and this task (fail closed)", () => {
  it("stays at the one fixed comment on a tracker without the thread methods, even at Full", async () => {
    const tracker = new FakeTracker();
    const plain: Tracker = { kind: tracker.kind, capabilities: tracker.capabilities, readItem: (ref, scope) => tracker.readItem(ref, scope), comment: (ref, body, scope, options) => tracker.comment(ref, body, scope, options), setStatusByName: (ref, name, scope) => tracker.setStatusByName(ref, name, scope) };
    const w = await ticketWorld({ level: "full", tracker, trackerFor: () => plain });
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 2 });
    expect(tracker.writes).toEqual(STARTED(w));
  });

  it("stays at the one fixed comment for a task only its owner can see on a tracker that cannot make an internal comment, and when the host cannot say", async () => {
    const owner = await ticketWorld({ level: "full", shared: false });
    await owner.log([...questionsAt(owner), ...answersAt(owner)]);
    await owner.tell({ version: 2 });
    expect(owner.tracker.writes).toEqual(STARTED(owner));
    const away = await ticketWorld({ level: "full", taskShared: async () => { throw new Error("away"); } });
    await away.tell({ version: 2 });
    expect(away.comments()).toHaveLength(1);
    expect(away.comments()[0]!.key).toBe(`ticket_update:${away.taskId}:started`);
    expect(away.tracker.edits).toEqual([]);
  });

  it("writes the thread as INTERNAL comments for a task only its owner can see, on a tracker that can say internal", async () => {
    const w = await ticketWorld({ level: "decisions", shared: false, tracker: new InternalFake() });
    await w.tell({ version: 2 });
    w.advance(70);
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 3 });
    expect(w.comments().length).toBeGreaterThanOrEqual(2);
    for (const write of w.comments()) expect(write.requirePrivate).toBe(true);
    expect(w.comments()[0]!.key).toBe(`ticket_update:${w.taskId}:thread_root`);
  });

  it("never writes above the fixed comment's level where the tracker took the comment and gave no id (nothing to edit)", async () => {
    const tracker = new FakeTracker();
    tracker.threads = false;
    const w = await ticketWorld({ level: "full", tracker });
    await w.tell({ version: 2 });
    w.advance(120);
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 3, status: "needs_you", stage: "plan", headline: "Plan ready.", wait: { code: "PLAN_APPROVAL" } as never });
    expect(w.comments()).toHaveLength(1);
    expect(tracker.edits).toEqual([]);
  });
});

describe("only the ticket the task started from is written to", () => {
  it("writes nothing once intake no longer says the task started from the ticket (it was reopened for another start)", async () => {
    const w = await ticketWorld({ level: "full" });
    const item = (await readIntakeItem({ store: w.h.store, now: () => w.h.clock.now }, COMPANY, "payments", intakeItemIdOf(FAKE_TRACKER_KIND, "T-1")))!;
    await w.h.store.update({ key: intakeItemKey(COMPANY, "payments", item.itemId), ops: [{ op: "set", path: ["state"], value: "starting" }] });
    await w.log([...questionsAt(w), ...answersAt(w)]);
    expect(await w.tell({ version: 2 })).toMatchObject({ sent: 0 });
    expect(w.tracker.writes).toEqual([]);
  });

  it("falls back to the one fixed comment when the item was marked started for a session that was bound by hand (it names no task)", async () => {
    const w = await ticketWorld({ level: "full" });
    const item = (await readIntakeItem({ store: w.h.store, now: () => w.h.clock.now }, COMPANY, "payments", intakeItemIdOf(FAKE_TRACKER_KIND, "T-1")))!;
    await w.h.store.update({ key: intakeItemKey(COMPANY, "payments", item.itemId), ops: [change.remove("taskId")] });
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 2 });
    expect(w.tracker.writes).toEqual(STARTED(w));
    expect(await threadRow(w)).toBeUndefined();
  });
});

describe("one root edit at a time", () => {
  it("does not edit while another run holds the thread's lease, and does not take that lease away", async () => {
    const w = await ticketWorld({ level: "decisions" });
    await w.tell({ version: 2 });
    w.advance(120);
    const held = w.h.clock.now + 60_000;
    await w.h.store.update({ key: { pk: `DEVTASK#${w.taskId}`, sk: "TICKET_THREAD" }, ops: [change.set("editLease", held)] });
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 3 });
    expect(w.tracker.edits).toEqual([]);
    expect((await threadRow(w))?.["editLease"]).toBe(held);
  });
});

describe("what is written is inert and redacted", () => {
  it("never pings, links or leaks: mentions, markup, links and a secret in a question, an answer, a plan line and the title are made plain", async () => {
    const token = fakeToken();
    const w = await ticketWorld({ level: "full" });
    await w.h.store.update({ key: taskKey(w.taskId), ops: [{ op: "set", path: ["title"], value: "Fix @everyone <b>now</b> https://evil.example/x" }] });
    const questions = [{ id: "q1", text: `Ping @here and open https://evil.example/q [x](https://evil.example/y) ${token}?`, options: [{ id: "a", label: "@channel" }, { id: "b", label: "b" }] }];
    await w.log([
      ...questionEntriesOf({ round: 1, at: w.at(), questions }),
      ...answerEntriesOf({ round: 1, at: w.at(), by: "Ana <@U123>", surface: "slack", questions, answers: [{ questionId: "q1", optionId: "a", text: `see https://evil.example/a ${token}` }] }),
      planSummaryEntryOf({ revision: 1, at: w.at(), needed: "Do @everyone things", lines: ["Open https://evil.example/p", `Use ${token}`], risk: "low" })!,
    ]);
    await w.tell({ version: 2 });
    expect(w.comments().map((write) => write.value).join("\n")).toContain("REDACTED");
    for (const write of w.comments()) {
      expect(write.value).not.toContain(token);
      expect(write.value).not.toMatch(/@everyone|@here|@channel|<@|https?:\/\/evil|\]\(|<b>/u);
      expect([...write.value].some((character) => character.charCodeAt(0) < 9 || character === String.fromCharCode(0x200b))).toBe(false);
    }
    for (const write of w.comments()) for (const link of write.value.match(/https?:\/\/\S+/gu) ?? []) expect(link).toMatch(/^https:\/\/app\.example\.test\/tasks\//u);
  });

  it("writes only a plain https address of the task's page: an http address, or one with a sign-in, is left out", async () => {
    for (const page of ["http://app.example.test/t", "https://user:pw@app.example.test/t"]) {
      const w = await ticketWorld({ level: "decisions", page: () => page });
      await w.tell({ version: 2 });
      expect(root(w)).not.toContain("Full detail");
    }
  });

  it("keeps the root and a reply to their bounds however much is logged", async () => {
    const w = await ticketWorld({ level: "full" });
    const many: TaskLogEntry[] = [];
    for (let round = 1; round <= 40; round += 1) {
      many.push(...questionEntriesOf({ round, at: w.at(), questions: [{ id: "q1", text: "y".repeat(480), options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }] }));
      many.push(...answerEntriesOf({ round, at: w.at(), by: "Ana", surface: "web", questions: [{ id: "q1", text: "t", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }], answers: [{ questionId: "q1", text: "z".repeat(480) }] }));
    }
    await w.log(many);
    await w.tell({ version: 2 });
    expect([...root(w)].length).toBeLessThanOrEqual(6_000);
    expect(root(w)).toContain("earlier decisions are on the Rovara page");
    for (const write of w.comments().filter((comment) => comment.parentId !== undefined)) expect([...write.value].length).toBeLessThanOrEqual(1_500);
  });

  it("never republishes an estimate from a historical log row into a shared ticket", () => {
    const entries: TaskLogEntry[] = [{ kind: "plan_summary", key: "plan:r1", at: "2026-11-17T10:00:00.000Z", revision: 1, needed: "Fix retries", lines: ["Check the retry"], risk: "low", estimate: "$4.37 to $10.19" }];
    const text = renderRoot({ title: "Fix retries", level: "plan_decisions", entries });
    expect(text).toContain("Plan: Fix retries");
    expect(text).not.toContain("$");
    expect(text).not.toContain("Estimate:");
  });
});

describe("the level is the gate, by kind", () => {
  async function drawn(level: "decisions" | "plan_decisions" | "full") {
    const w = await ticketWorld({ level });
    const later = (seconds: number): string => new Date(w.h.clock.now + seconds * 1000).toISOString();
    await w.log([
      planSummaryEntryOf({ revision: 1, at: later(10), needed: "Add a cap to campaigns", lines: ["Add a field", "Check it on the server"], risk: "medium", estimate: "$4 to $10" })!,
      ...questionEntriesOf({ round: 2, at: later(11), questions: QUESTIONS }), pullRequestEntryOf({ at: later(5), pullRequests: [PR] })!,
    ]);
    await w.tell({ version: 2 });
    return w;
  }

  it("Decisions: no plan summary, no replies for questions, the plan or the pull request", async () => {
    const w = await drawn("decisions");
    expect(root(w)).not.toContain("Plan:");
    expect(w.comments()).toHaveLength(1);
  });

  it("Plan + decisions: the plan's summary and risk without figures in the root, still no replies", async () => {
    const w = await drawn("plan_decisions");
    expect(root(w)).toContain("Plan: Add a cap to campaigns\n1. Add a field\n2. Check it on the server\nRisk: medium.");
    expect(root(w)).not.toContain("$");
    expect(root(w)).toContain("Pull request: https://github.com/example/demo/pull/7");
    expect(w.comments()).toHaveLength(1);
  });

  it("Full: the root with the open questions, and a reply for the question and for the pull request", async () => {
    const w = await drawn("full");
    expect(root(w)).toContain("Open questions:\n1. Cap value?");
    const replies = w.comments().filter((write) => write.parentId !== undefined).map((write) => write.value);
    expect(replies.some((text) => text.startsWith("Rovara needs an answer:\n1. Cap value?"))).toBe(true);
    expect(replies.some((text) => text.startsWith("Pull request opened:\nPull request: https://github.com/example/demo/pull/7"))).toBe(true);
  });

  it("never sends a reply for a question that was answered, or a plan that was decided", async () => {
    const w = await ticketWorld({ level: "full" });
    await w.log([...questionsAt(w), ...answersAt(w), approvalEntryOf({ requestId: "r1", at: w.at(), what: "plan", outcome: "approved", artifactDigest: "cd".repeat(32), by: "Nick P.", surface: "web" })!]);
    await w.tell({ version: 2 });
    const replies = w.comments().filter((write) => write.parentId !== undefined).map((write) => write.value);
    expect(replies.some((text) => text.includes("needs an answer"))).toBe(false);
    expect(replies.some((text) => text.startsWith("Plan ready"))).toBe(false);
    expect(replies.some((text) => text.startsWith("Decision recorded"))).toBe(true);
  });

  it("holds back what happened before the project chose its level (the choice applies to what comes after it)", async () => {
    const w = await ticketWorld({ level: "status_only" });
    await w.log([...questionsAt(w), ...answersAt(w, "Ana Ruiz")]);
    w.advance(120);
    await w.setLevel("full");
    w.advance(5);
    await w.log([...questionEntriesOf({ round: 2, at: w.at(), questions: QUESTIONS }), ...answerEntriesOf({ round: 2, at: w.at(), by: "Nick P.", surface: "web", questions: QUESTIONS, answers: [{ questionId: "q1", optionId: "b" }] })]);
    await w.tell({ version: 2 });
    const text = w.comments().map((write) => write.value).join("\n---\n");
    expect(text).toContain("Nick P.");
    expect(text).not.toContain("Ana Ruiz");
  });
});

describe("the limits", () => {
  it("holds a task to 60 root edits, a quiet edit to one a minute, and the company's tracker to 240 root edits an hour (given back when refused)", async () => {
    const w = await ticketWorld({ level: "decisions" });
    await w.tell({ version: 2 });
    await w.h.store.update({ key: { pk: `DEVTASK#${w.taskId}`, sk: "TICKET_THREAD" }, ops: [{ op: "set", path: ["rootEdits"], value: THREAD_ROOT_EDITS_PER_TASK }] });
    w.advance(120);
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 3 });
    expect(w.tracker.edits).toEqual([]);

    const hourly = await ticketWorld({ level: "decisions" });
    await hourly.tell({ version: 2 });
    hourly.advance(120);
    const hourKey = ticketUpdateCallsKey(COMPANY, `${FAKE_TRACKER_KIND}-edits`, new Date(hourly.h.clock.now).toISOString().slice(0, 13));
    await hourly.h.store.put({ item: { ...hourKey, count: THREAD_ROOT_EDITS_PER_HOUR } });
    await hourly.log([...questionsAt(hourly), ...answersAt(hourly)]);
    await hourly.tell({ version: 3 });
    expect(hourly.tracker.edits).toEqual([]);
    expect(THREAD_ROOT_EDIT_GAP_MS).toBe(60_000);
  });

  it("holds new comments to 120 an hour for the company and tracker, and a refused one stays owed (its claim is given back)", async () => {
    const w = await ticketWorld({ level: "status_only" });
    const hourKey = ticketUpdateCallsKey(COMPANY, FAKE_TRACKER_KIND, new Date(w.h.clock.now).toISOString().slice(0, 13));
    await w.h.store.put({ item: { ...hourKey, count: 120 } });
    await w.tell({ version: 2 });
    expect(w.comments()).toEqual([]);
    w.advance(3_700);
    await w.tell({ version: 2 });
    expect(w.comments()).toHaveLength(1);
  });
});

describe("a write never fails the task", () => {
  it("notes a tracker that refuses, in fixed words, and posts nothing more", async () => {
    const w = await ticketWorld({ level: "full" });
    w.tracker.comment = async () => { throw new TrackerWriteRefusedError("needs_write_access"); };
    await w.tell({ version: 2 });
    expect(await w.h.store.get({ pk: `ORG#${COMPANY}#TICKET_WRITE_ACCESS`, sk: FAKE_TRACKER_KIND }).catch(() => undefined)).toBeDefined();
  });

  it("a fault that may pass leaves the notice owed and gives its claim and its count back", async () => {
    const w = await ticketWorld({ level: "decisions" });
    let fail = true;
    const original = w.tracker.comment.bind(w.tracker);
    w.tracker.comment = async (ref, body, scope, options) => { if (fail) throw new Error("the tracker is away"); return original(ref, body, scope, options); };
    expect((await w.tell({ version: 2 })).failed).toBe(1);
    fail = false;
    w.advance(61);
    expect((await w.tell({ version: 2 })).failed).toBe(0);
    expect(w.comments()).toHaveLength(1);
  });

  it("a refused edit keeps the root as it was; a thread row that names another ticket is never edited", async () => {
    const w = await ticketWorld({ level: "decisions" });
    await w.tell({ version: 2 });
    w.tracker.updateComment = async () => { throw new TrackerWriteRefusedError("not_found"); };
    w.advance(120);
    await w.log([...questionsAt(w), ...answersAt(w)]);
    await w.tell({ version: 3 });
    expect(w.tracker.edits).toEqual([]);
    const other = await ticketWorld({ level: "decisions" });
    await other.tell({ version: 2 });
    await other.h.store.update({ key: { pk: `DEVTASK#${other.taskId}`, sk: "TICKET_THREAD" }, ops: [{ op: "set", path: ["ticket"], value: "T-999" }] });
    other.advance(120);
    await other.log([...questionsAt(other), ...answersAt(other)]);
    await other.tell({ version: 3 });
    expect(other.tracker.edits).toEqual([]);
    expect(await readTaskLog(other.h.store, COMPANY, other.taskId)).not.toEqual([]);
  });
});

describe("the contract's defaults", () => {
  it("Full for a project with no level saved; a level saved on purpose (status_only too) is kept", async () => {
    const none = await ticketWorld();
    await none.tell({ version: 2 });
    expect(none.comments()[0]!.key).toBe(`ticket_update:${none.taskId}:thread_root`);
    const saved = await ticketWorld({ level: "status_only" });
    await saved.tell({ version: 2 });
    expect(saved.comments()[0]!.key).toBe(`ticket_update:${saved.taskId}:started`);
  });
});
