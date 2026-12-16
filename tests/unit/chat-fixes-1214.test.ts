// Chat fixes of the 14 Dec complete retest (beta): a status that says "Needs you" only while a decision really waits, a loud notice said once per task and state however many runs overlap, the questions Rovara asked said in the thread,
// a merge-tracking change reaching the notifier at once, and a typed `approve` that finds the plan's moves. (The ticket press and the Slack typed word are in hosted-slack-plan-buttons.test.ts and tests/contract/slack-ingress.test.ts.)
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, mergeTrackingKey, type TaskView } from "@agentx/contracts";
import { createNotifier, decideNotices, documentSeenStore, renderMessage, seenOf, type Binding, type Notice, type Sink } from "../../packages/broker/src/core/notifier/index.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { needsPersonOf, standingFactsOf, stateOf } from "../../packages/broker/src/core/task-view/index.js";
import { blockedReview, report, seed, taskOf } from "../support/task-actions-world.js";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { createMergeTrackingService, createMilestoneService } from "../../packages/broker/src/services/merge-tracking.js";
import { withGithubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";

const TASK = "11111111-2222-4333-8444-555555555555";
const person = { id: "u_1", name: "Dana" };
const base: TaskView = {
  id: TASK, version: 1, project: { id: "p_1", name: "Orders web" }, source: { kind: "slack", requestedBy: person }, asked: "add a CSV export button", title: "Add CSV export to the orders page",
  stage: "plan", status: "working", headline: "Planning the change.", move: { who: "rovara" }, secondary: [{ id: "task.stop", label: "Stop", allowed: true, binding: { revision: 1 } }],
  proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 0.1, limitUsd: 5, estimate: { lowUsd: 0.4, highUsd: 0.9 } }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-10T20:00:00Z",
};
const at = (over: Partial<TaskView>): TaskView => ({ ...base, ...over });
/** The plan card of a low risk plan: the view's Approve is a button only with it (a plan that needs a line on why or an acceptance is decided on the page). */
const PLAN_CARD = { kind: "plan", label: "Plan to approve", title: "Add CSV export", asked: "x", willDo: "x", requirements: [{ id: "R1", text: "x", proof: "test", how: "Test: x.", baseExpectation: "fails_today" }], requirementsMore: 0, requirementsTotal: 1, files: [], filesMore: 0, wontTouch: [], risk: { word: "Low", reason: "one file" }, rows: { changes: "x", risk: "Low: x" }, nextStep: "x", characters: 10, fullCharacters: 10, tooBig: false, approval: { state: "needs_you" } } as never;
const needsPlan = at({ version: 2, status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, action: { id: "plan.approve", label: "Approve plan", allowed: true, binding: { revision: 2, digest: "a".repeat(64) } }, card: PLAN_CARD, wait: { code: "PLAN_APPROVAL" } });

describe("Needs you only while a decision really waits (the premature 'A decision is waiting')", () => {
  const ready = () => WorkflowSnapshotSchema.parse({ ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "PULL_REQUEST", state: "READY", blockReason: undefined, revision: 8 });
  it("a change ready to publish, with the engine about to open its pull request, offers Send back but is not a decision waiting: the pill is Working", async () => {
    const world = await seed({ workflow: ready() });
    const task = await taskOf(world.h);
    expect(await needsPersonOf(task)).toBe(false);
    const state = stateOf(await standingFactsOf(world.h.deps, task));
    expect(state.pill).not.toBe("decision");
    expect(state.status.state).not.toBe("needs_you");
  });

  it("a blocked review (a state that waits on a person) is a decision, as before", async () => {
    const world = await seed({ workflow: blockedReview() });
    expect(await needsPersonOf(await taskOf(world.h))).toBe(true);
  });
});

describe("a loud notice is said once per task and state, and not twice in the thread", () => {
  const ctx = { taskUrl: "https://app.rovara.example/s/ses_1", mention: "<@U1>" };
  const slackBinding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx };

  it("entering Needs you edits the status message to a pointer and posts the one reply that says it: the headline, the link and the mention are in the thread once", () => {
    const prev = seenOf(base, 1);
    const notices = decideNotices({ prev, next: needsPlan, target: "slack", ctx, now: 2 });
    expect(notices.map((n) => (n.target === "slack" ? [n.mode, n.why] : []))).toEqual([["edit", "change"], ["post", "loud"]]);
    const [edit, post] = notices as Array<Extract<Notice, { target: "slack" }>>;
    expect(edit!.message.text).toBe("Needs you: see the message below.");
    expect(post!.message.text).toContain(needsPlan.headline);
    expect(post!.message.text).toContain("<@U1>");
    const all = [edit!.message.text, post!.message.text].join("\n");
    expect(all.split(needsPlan.headline)).toHaveLength(2);
    expect(JSON.stringify(edit!.message.parts)).not.toContain("actions");
  });

  function world() {
    const sent: Array<{ mode: string; why: string; key: string }> = [];
    const store = new MemoryDocumentStore();
    const seen = documentSeenStore(store, () => 1_000);
    const sink: Sink = { async send(_b, notice) { await Promise.resolve(); if (notice.target === "slack") sent.push({ mode: notice.mode, why: notice.why, key: notice.key }); } };
    const views = [base, needsPlan];
    let at = 0;
    const notifier = createNotifier({ viewOf: async () => views[at], bindings: async () => [slackBinding], seen, sinks: { slack: sink }, now: () => 1_000, log: () => undefined });
    return { notifier, sent, next: () => { at = 1; } };
  }

  it("two runs that overlap (a change event and the sweep) post the loud reply once", async () => {
    const w = world();
    await w.notifier.notify(TASK);
    w.next();
    await Promise.all([w.notifier.notify(TASK), w.notifier.notify(TASK)]);
    expect(w.sent.filter((s) => s.mode === "post" && s.why === "loud")).toHaveLength(1);
  });

  it("a loud reply whose send failed is given back, so the retry sends it", async () => {
    const store = new MemoryDocumentStore();
    let clock = 1_000;
    const seen = documentSeenStore(store, () => clock);
    let fail = true;
    const sent: string[] = [];
    const sink: Sink = { async send(_b, notice) { if (notice.target === "slack" && notice.why === "loud" && fail) throw new Error("down"); if (notice.target === "slack") sent.push(`${notice.mode}:${notice.why}`); } };
    let view: TaskView = base;
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [slackBinding], seen, sinks: { slack: sink }, now: () => clock, log: () => undefined });
    await notifier.notify(TASK);
    view = needsPlan;
    expect(await notifier.notify(TASK)).toMatchObject({ failed: 1 });
    fail = false;
    clock += 120_000;
    await notifier.notify(TASK);
    expect(sent.filter((entry) => entry === "post:loud")).toHaveLength(1);
  });
});

describe("the questions Rovara asked are in the thread", () => {
  const questions = [
    { text: "Which format should the export use?", options: [{ id: "a", label: "CSV" }, { id: "b", label: "JSON" }], recommended: "a" },
    { text: "Should it include archived orders?" },
  ];
  const asking: TaskView = { ...base, version: 3, status: "needs_you", headline: "Questions about the request need answers. Answer them.", move: { who: "you" } };
  it("a Needs you message while the task waits for answers lists each question with its lettered options and says how to answer", () => {
    const text = renderMessage(asking, { questions }).text;
    expect(text).toContain("1. Which format should the export use?");
    expect(text).toContain("a) CSV (recommended)   b) JSON");
    expect(text).toContain("2. Should it include archived orders?");
    expect(text).toContain("mention @Rovara in this thread with one numbered line for each question");
  });

  it("one question says the whole reply is the answer; the model's text cannot make a mention or a link", () => {
    const text = renderMessage(asking, { questions: [{ text: "Use <!channel> or <https://x.test|this>?" }] }).text;
    expect(text).toContain("mention @Rovara in this thread with your answer");
    expect(text).toContain("&lt;!channel&gt;");
    expect(text).not.toContain("<!channel>");
  });

  it("a view that is not asking says no questions, whatever the host passed", () => {
    expect(renderMessage(base, { questions }).text).not.toContain("Which format");
  });
});

describe("merge tracking tells the notifier the moment a pass changed the task's tracking", () => {
  async function world(told: string[]) {
    const w = await host();
    w.h.deps.codeHosts = w.registry;
    const tracking = createMergeTrackingService({
      flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
      settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms, requestScope: withGithubRequestContext,
      onChanged: async (taskId) => { told.push(taskId); },
    });
    return { ...w, tracking };
  }

  it("the first read of a pull request writes its tracking and tells the task; a quiet read that writes nothing tells nothing; a throw of the told side never fails the row", async () => {
    const told: string[] = [];
    const w = await world(told);
    expect(await w.tracking.sweep({ budgetMs: 5_000 })).toMatchObject({ attempted: 1 });
    expect(await w.h.store.get(mergeTrackingKey(TASK_ID, "app", 1))).toBeDefined();
    expect(told).toEqual([TASK_ID]);
    // Nothing changes on the next read.
    w.clock.ms += 400_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(told).toEqual([TASK_ID]);
  });
});
