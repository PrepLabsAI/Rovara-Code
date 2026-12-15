// ONE-PLAN 1211, the fixes of the notifier's review (N1 to N6): the Slack Approve button carries what the door judges (so a press from the notifier's own message is accepted), a change at the SAME version is told, the plan's document
// link is said again, a late older edit never leaves stale words, and the mention is the task's current owner.
import { vi, describe, expect, it } from "vitest";
import { TaskActionValueSchema, TrackerWriteRefusedError, agentXError, WorkflowSnapshotSchema, createWorkflowSnapshot, stopOf, type MessagePart, type PlanCardView, type TaskView } from "@agentx/contracts";
import { performRegistryAction, type ActionCaller, type ActionEnv, type PlanHost } from "../../packages/broker/src/core/task-actions/index.js";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { taskStandingFor, assembleTaskView } from "../../packages/broker/src/core/task-view/index.js";
import { RETRY_ATTEMPTS_MAX, createNotifier, decideNotices, documentSeenStore, isPermanentRefusal, renderMessage, retryWaitMs, seenOf, type Binding, type Notice, type Sink } from "../../packages/broker/src/core/notifier/index.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { OWNER_KEY, NOW, TASK_ID, seed, taskOf } from "../support/task-actions-world.js";

const asker = "local-owner";
const waiting = () => {
  const base = createWorkflowSnapshot({ taskId: TASK_ID, ownerId: OWNER_KEY, now: NOW, definitionVersion: "1.1.0" });
  const plan = { id: "plan-1", type: "plan", version: 1, sha256: "a".repeat(64), producer: "agentx-worker-untrusted", objectKey: `tasks/${TASK_ID}/plan-1.md`, createdAt: NOW };
  return WorkflowSnapshotSchema.parse({ ...base, stage: "PLAN_REVIEW", state: "WAITING", revision: 4, artifacts: [plan] });
};
const hostedAccess = () => ({ ...createOwnerTaskAccess(), canAct: async () => true, ownerActing: async (principal: { personId: string }, task: { ownerKey: string }) => (principal.personId === asker ? { actorId: task.ownerKey } : undefined), projectAdministers: async () => false });
const card = (over: Record<string, unknown> = {}): PlanCardView => ({
  kind: "plan", label: "Plan to approve", title: "Add a retry flag", asked: "add a retry flag", willDo: "Add the flag.", requirements: [{ id: "R1", text: "A retry flag exists", proof: "test", how: "Test: the flag retries.", baseExpectation: "fails_today" }], requirementsMore: 0, requirementsTotal: 1,
  files: [], filesMore: 0, wontTouch: [], risk: { word: "Low", reason: "one file" }, rows: { changes: "One file", risk: "Low: one file" }, nextStep: "After you approve, Rovara writes the code.",
  characters: 100, fullCharacters: 100, tooBig: false, approval: { state: "needs_you" }, ...over,
}) as unknown as PlanCardView;

const buttonsOf = (parts: readonly MessagePart[]) => parts.flatMap((part) => (part.type === "actions" ? part.actions : []));

describe("N1: a press of the Approve button the notifier posted is accepted by the door", () => {
  async function world() {
    const w = await seed({ workflow: waiting(), access: hostedAccess() });
    const decide = vi.fn(async () => ({ status: "decided" as const }));
    const plan: PlanHost = { facts: async () => ({ risk: "low", riskReasons: [], reasonRequired: false }), decide };
    const env: ActionEnv = { deps: w.h.deps, options: {}, plan };
    const caller: ActionCaller = { principal: { ...w.h.owner.principal, personId: asker, roles: [] }, companyRole: "member" };
    const task = await taskOf(w.h);
    const standing = (await taskStandingFor(env, caller, task))!;
    const view = (over: Partial<TaskView> = {}): TaskView => ({ ...assembleTaskView(task, standing.view, { prChecks: standing.prChecks }), card: card(), ...over });
    return { w, env, caller, view, decide };
  }

  it("the button's value is what the door judges (the task, the revision and the digest the offer was shown), and the press decides", async () => {
    const { env, caller, view, decide } = await world();
    const message = renderMessage(view());
    const approve = buttonsOf(message.parts).find((button) => button.type === "button" && button.actionId === "rovara_task:plan.approve");
    expect(approve).toBeDefined();
    const value = TaskActionValueSchema.parse(JSON.parse((approve as { value: string }).value));
    expect(value).toMatchObject({ t: TASK_ID, r: 4, d: "a".repeat(64) });
    const result = await performRegistryAction(env, caller, { actionId: "plan.approve", taskId: value.t, binding: { revision: value.r, ...(value.d === undefined ? {} : { digest: value.d }) }, requestKey: "n1-press", via: "slack" });
    expect(result).toEqual({ status: "started" });
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("without the digest the door refuses (the old button): the view's version alone was never enough", async () => {
    const { env, caller, decide } = await world();
    const result = await performRegistryAction(env, caller, { actionId: "plan.approve", taskId: TASK_ID, binding: { revision: 4 }, requestKey: "n1-old", via: "slack" });
    expect(result).toMatchObject({ status: "refused", reason: "stale" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("a high risk plan, a plan that leaves parts out, one with a required box, or one with no card, has no Approve button: the words link to the page (the old card never offered one)", async () => {
    const { view } = await world();
    for (const over of [
      { card: card({ risk: { word: "High", reason: "opens a door" } }) },
      { card: card({ notInPlan: ["Rename the table: it needs a migration."] }) },
      { card: card({ approval: { state: "needs_you", fields: [{ id: "limit_ack", kind: "tick", label: "Accept the run limit", required: true, value: "10" }] } }) },
      { card: undefined },
    ]) {
      const message = renderMessage(view(over), { taskUrl: "https://app.example.test/s/ses_1" });
      const buttons = buttonsOf(message.parts);
      expect(buttons.some((button) => button.type === "button" && button.actionId === "rovara_task:plan.approve")).toBe(false);
      expect(buttons.some((button) => button.type === "link")).toBe(true);
    }
  });

  it("a button that needs a form or a confirm says so, so the surface opens its dialog at once", async () => {
    const { view } = await world();
    const message = renderMessage({ ...view(), secondary: [{ id: "task.close", label: "Close", allowed: true, binding: { revision: 4 }, needsDialog: true }] });
    const close = buttonsOf(message.parts).find((button) => button.type === "button" && button.actionId === "rovara_task:task.close");
    expect(JSON.parse((close as { value: string }).value)).toEqual({ t: TASK_ID, r: 4, n: 1 });
  });
});

const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const base: TaskView = {
  id: TASK, version: 3, project: { id: "p_1", name: "Orders web" }, source: { kind: "slack", requestedBy: { id: "u_1", name: "Dana" } }, asked: "add a CSV export button", title: "Add CSV export",
  stage: "build", status: "working", headline: "Building the change.", move: { who: "rovara" }, secondary: [],
  proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "", updatedAt: "2026-12-11T10:00:00.000Z",
};
const at = (over: Partial<TaskView>): TaskView => ({ ...base, ...over });
const told = (view: TaskView, next: TaskView, target: "slack" | "linear" = "slack"): Notice[] => decideNotices({ prev: seenOf(view, 0), next, target, ctx: {}, now: 1 });

describe("N2: a change at the SAME version is told", () => {
  it("a queued task stopped at its re-check (its workflow revision does not move), a budget pause, a closed task and a pull request's CI are each told", () => {
    const queued = at({ status: "queued", stage: "plan", headline: "Queued." });
    expect(told(queued, at({ status: "done", stage: "done", outcome: "closed", headline: "Closed." }))).toHaveLength(2);
    expect(told(base, at({ status: "stopped", headline: "Paused at the spending limit.", stop: stopOf("PROVIDER_ERROR") })).map((n) => n.why)).toEqual(["change", "loud"]);
    const withPr = at({ stage: "pull_request", prs: [{ repo: "orders", url: "https://github.example/o/orders/pull/8", number: 8, state: "open", checks: "pending" }] });
    const red = at({ ...withPr, prs: [{ ...withPr.prs[0]!, checks: "fail" }] });
    expect(told(withPr, red)).toHaveLength(1);
    expect(told(withPr, red, "linear")).toHaveLength(1);
  });

  it("the same view again, or an older one, says nothing", () => {
    expect(told(base, at({}))).toEqual([]);
    expect(told(base, at({ version: 2, headline: "Older words." }))).toEqual([]);
  });

  it("a Seen written before pull requests were kept is not a change by itself", () => {
    const withPr = at({ prs: [{ repo: "orders", url: "https://github.example/o/orders/pull/8", number: 8, state: "open", checks: "pass" }] });
    const old = { ...seenOf(withPr, 0), prs: undefined };
    expect(decideNotices({ prev: old, next: withPr, target: "slack", ctx: {}, now: 1 })).toEqual([]);
  });
});

describe("N4: the plan's document link is in the plan message", () => {
  it("a message about a plan carries 'The plan: <link>' (the Canvas made for it, or its page), and a message with no plan card does not", () => {
    const url = "https://example.slack.com/docs/F0123456789";
    const withCard = renderMessage(at({ status: "needs_you", stage: "plan", card: card(), headline: "The plan is ready." }), { documentUrl: url });
    expect(withCard.text).toContain(`The plan: ${url}`);
    expect(JSON.stringify(withCard.parts)).toContain(url);
    expect(renderMessage(at({}), { documentUrl: url }).text).not.toContain(url);
    expect(renderMessage(at({ card: card() }), { documentUrl: "http://insecure.example/plan" }).text).not.toContain("insecure");
  });

  it("RR1214-6: the link is labelled by what the card is: the requirements, the design or the plan", () => {
    const url = "https://example.slack.com/docs/F0123456789";
    const line = (kind: "requirements" | "design" | "plan") => renderMessage(at({ status: "needs_you", stage: "plan", card: card({ kind, label: `${kind} to approve` }), headline: "Ready." }), { documentUrl: url }).text;
    expect(line("requirements")).toContain(`The requirements: ${url}`);
    expect(line("requirements")).not.toContain("The plan:");
    expect(line("design")).toContain(`The design: ${url}`);
    expect(line("plan")).toContain(`The plan: ${url}`);
  });

  it("the notifier asks the host for the document only for a message about a plan that is about to be sent, and a failure leaves the message owed", async () => {
    const sent: string[] = [];
    const sink: Sink = { send: async (_binding, notice) => { if (notice.target === "slack") sent.push(notice.message.text); } };
    const asked: string[] = [];
    let fail = true;
    const store = new MemoryDocumentStore();
    const binding: Binding = { kind: "slack", ref: "room", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" } };
    let view = at({ version: 1 });
    const clock = { ms: 0 };
    const notifier = createNotifier({
      viewOf: async () => view, bindings: async () => [binding], seen: documentSeenStore(store, () => clock.ms), sinks: { slack: sink }, now: () => clock.ms, log: () => undefined,
      enrich: async (v) => { asked.push(v.id); if (fail) throw new Error("canvas down"); return { documentUrl: "https://example.slack.com/docs/F1" }; },
    });
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 1 });
    expect(asked).toEqual([]);
    view = at({ version: 2, status: "needs_you", stage: "plan", card: card(), headline: "The plan is ready." });
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 1 });
    fail = false;
    clock.ms += 61_000;
    expect(await notifier.notify(TASK)).toMatchObject({ failed: 0 });
    // The reply that carries the plan's link goes first; the status line that points at it follows.
    expect(sent.some((text) => text.includes("The plan: https://example.slack.com/docs/F1"))).toBe(true);
  });
});

describe("N5: two runs for one task never leave the older words last", () => {
  it("an older run whose edit lands after the newer run's sends the newest words again, so they are last", async () => {
    const store = new MemoryDocumentStore();
    const landed: string[] = [];
    let gate: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { gate = resolve; });
    let first = true;
    const sink: Sink = {
      send: async (_binding, notice) => {
        if (notice.target !== "slack") return;
        const text = notice.message.text;
        // The first run's first message is delayed until the second run has finished.
        if (first && text.includes("Old words")) { first = false; await held; }
        landed.push(text);
      },
    };
    const binding: Binding = { kind: "slack", ref: "room", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" } };
    let view = at({ version: 2, headline: "Start words." });
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [binding], seen: documentSeenStore(store, () => 0), sinks: { slack: sink }, now: () => 0, log: () => undefined });
    await notifier.notify(TASK);
    landed.length = 0;
    view = at({ version: 3, headline: "Old words." });
    const older = notifier.notify(TASK);
    await new Promise((resolve) => setTimeout(resolve, 5));
    view = at({ version: 4, headline: "New words." });
    await notifier.notify(TASK);
    gate!();
    await older;
    expect(landed.at(-1)).toContain("New words.");
  });
});

describe("a failed delivery is retried with a growing wait, and not for ever", () => {
  const binding: Binding = { kind: "slack", ref: "room", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" } };
  function world(sendError: () => Error | undefined) {
    const store = new MemoryDocumentStore();
    const clock = { ms: 1_000_000 };
    const attempts: string[] = [];
    const logs: string[] = [];
    let view = at({ version: 1 });
    const sink: Sink = { send: async (_binding, notice) => { attempts.push(notice.target === "slack" ? notice.message.text : ""); const error = sendError(); if (error !== undefined) { throw error; } } };
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [binding], seen: documentSeenStore(store, () => clock.ms), sinks: { slack: sink }, now: () => clock.ms, log: (event) => { logs.push(event); } });
    return { notifier, clock, attempts, logs, set: (over: Partial<TaskView>) => { view = at(over); } };
  }

  it("waits out a backoff between tries (owed, nothing sent), tries at once for a newer view, and gives up after its attempts: dropped, settled, never sent again", async () => {
    const w = world(() => new Error("slack is down"));
    expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 1, owed: 1 });
    expect(w.attempts).toHaveLength(1);
    // Inside the wait: nothing is tried, and the place is still owed.
    expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 0, owed: 1, sent: 0 });
    expect(w.attempts).toHaveLength(1);
    // A change of the task is tried at once.
    w.set({ version: 2, headline: "Newer words." });
    await w.notifier.notify(TASK);
    expect(w.attempts).toHaveLength(2);
    let dropped = 0;
    for (let round = 0; round < RETRY_ATTEMPTS_MAX + 2 && dropped === 0; round += 1) {
      w.clock.ms += 3_700_000;
      dropped = (await w.notifier.notify(TASK)).dropped ?? 0;
    }
    expect(dropped).toBe(1);
    expect(w.logs).toContain("notifier.gave_up");
    const tried = w.attempts.length;
    w.clock.ms += 3_700_000;
    expect(await w.notifier.notify(TASK)).toMatchObject({ sent: 0, owed: 0 });
    expect(w.attempts).toHaveLength(tried);
    // The wait doubles, up to an hour.
    expect([1, 2, 3, 7, 8].map(retryWaitMs)).toEqual([60_000, 120_000, 240_000, 3_600_000, 3_600_000]);
  });

  it("a delivery that goes through clears the retry state, so the next failure starts again", async () => {
    let fail = true;
    const w = world(() => (fail ? new Error("down") : undefined));
    await w.notifier.notify(TASK);
    fail = false;
    w.clock.ms += 120_000;
    expect(await w.notifier.notify(TASK)).toMatchObject({ sent: 1, failed: 0, owed: 0 });
  });

  it("a refusal that will not pass (an archived channel, a refused token, a 4xx answer) is settled at once: logged, never retried, and the rest of the notices still go", async () => {
    for (const refusal of [Object.assign(new Error("slack: is_archived"), { code: "is_archived" }), agentXError("FORBIDDEN", "no"), new TrackerWriteRefusedError("needs_write_access")]) {
      const w = world(() => refusal);
      expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 0, owed: 0, sent: 0 });
      expect(w.logs).toContain("notifier.sink_refused");
      expect(w.attempts).toHaveLength(1);
      w.clock.ms += 3_700_000;
      await w.notifier.notify(TASK);
      expect(w.attempts).toHaveLength(1);
    }
    expect(isPermanentRefusal(new Error("socket hang up"))).toBe(false);
    expect(isPermanentRefusal(agentXError("RUNTIME_UNAVAILABLE", "down"))).toBe(false);
  });
});
