import { describe, expect, it } from "vitest";
import { ChannelEventSchema, StopError, parseTaskView, proofLine, stopOf, type TaskView } from "@agentx/contracts";
import {
  LINEAR_HEARTBEAT_MS, createNotifier, channelMessageSink, decideNotices, renderAck, renderLinearActivity, renderMessage, renderStopNotice, renderWebLine, seenOf, statusWordOf, stopNoticeText, stopWordsOf, typedStopOf,
  type Binding, type Notice, type Seen, type Sink,
} from "../../packages/broker/src/core/notifier/index.js";

// ONE-PLAN 1210 (lane sources, PLAN.md 5.6, 7.9 and Appendix C.7): the one notifier. The same task view is the same status word, headline and action on every surface; the action never dies with its decoration;
// the ack names the task; a failure after the ack is a typed stop; the notifier decides what to post where.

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
const stopped = at({
  version: 5, stage: "build", status: "stopped", headline: "The install needs NPM_TOKEN for a private registry.", move: { who: "you" },
  stop: { code: "SECRET_MISSING", params: { secret: "NPM_TOKEN" }, cause: "The install needs NPM_TOKEN for a private registry.", fixer: "requester", action: { id: "secret.add", label: "Add it", allowed: true } },
  action: { id: "secret.add", label: "Add it", allowed: true },
});
const done = at({
  version: 9, stage: "done", status: "done", outcome: "merged", headline: "Merged: pull request #8.", move: { who: "nobody" }, secondary: [], cost: { spentUsd: 0.62, limitUsd: 5 },
  prs: [{ repo: "orders", url: "https://github.example/o/orders/pull/8", number: 8, state: "merged", checks: "pass" }],
  proof: { level: "proven", requirements: [{ id: "r1", text: "x", status: "proven", evidence: [] }, { id: "r2", text: "y", status: "proven", evidence: [] }, { id: "r3", text: "z", status: "proven", evidence: [] }], checks: [], pictures: [], notChecked: [{ what: "app", why: "needs a key" }, { what: "ci", why: "none" }] },
});
const ctx = { taskUrl: "https://app.rovara.example/s/ses_1" };

describe("one view, one set of words: every surface renders the same status word, headline and action", () => {
  it.each([["working", base], ["needs you", needsPlan], ["stopped", stopped], ["done", done]] as const)("%s", (_name, view) => {
    const chat = renderMessage(view, ctx);
    const web = renderWebLine(view);
    const linear = renderLinearActivity(view, ctx);
    expect(chat.status).toBe(statusWordOf(view));
    expect(web.status).toBe(chat.status);
    expect(web.headline).toBe(view.headline);
    expect(chat.headline).toBe(view.headline);
    expect(web.actionId).toBe(view.action?.id);
    expect(chat.actionId).toBe(view.action?.id);
    expect(chat.text).toContain(`${statusWordOf(view)}: ${view.headline}`);
    const linearText = linear.type === "action" ? linear.parameter : linear.body;
    expect(linearText).toContain(view.headline.slice(0, 30));
  });

  it("the done word carries the outcome; the proof line is honest about what was not checked", () => {
    expect(statusWordOf(done)).toBe("Done · Merged");
    const chat = renderMessage(done, ctx);
    // UX lane I: the proof line is the proof record's own words (level, then how): a record whose requirements carry no evidence reads "Couldn't check", never "Proven" (the old line counted the requirements' own status).
    expect(JSON.stringify(chat.parts)).toContain("Couldn't check: no check could run for 3 requirements.");
    expect(JSON.stringify(chat.parts)).not.toContain("Proven 3 of 3");
    // A channel is read by everyone in it: no dollar figures, the cost is on the task page.
    expect(JSON.stringify(chat.parts)).not.toContain("$");
    expect(chat.text).not.toContain("$");
  });

  it("UX lane I: no surface a channel or a ticket shows carries a dollar figure, and the end message never says 'checks passed' beside a proof record that says otherwise", () => {
    for (const view of [base, needsPlan, stopped, done]) {
      const chat = renderMessage(view, ctx);
      const linear = renderLinearActivity(view, ctx);
      expect(JSON.stringify(chat), view.status).not.toContain("$");
      expect(JSON.stringify(linear), view.status).not.toContain("$");
    }
    const notProven = at({ ...done, proof: { level: "not_proven", requirements: [{ id: "r1", text: "x", status: "not_proven", evidence: [] }], checks: [], pictures: [], notChecked: [] } });
    const said = JSON.stringify([renderMessage(notProven, ctx), renderLinearActivity(notProven, ctx)]);
    // Whatever the record says, in the one set of words, on both surfaces.
    expect(said).toContain(proofLine(notProven.proof));
    expect(said).not.toMatch(/checks passed|Proven 3 of 3/u);
  });

  it("UX lane I: Linear cannot approve, so the plan's card says plainly where to", () => {
    const linear = renderLinearActivity(needsPlan, ctx);
    const text = linear.type === "action" ? linear.parameter : linear.body;
    expect(text).toContain("Approve on the Rovara page: https://app.rovara.example/s/ses_1");
  });

  it("Linear types: working is an action, needs you an elicitation, done a response, stopped an error", () => {
    expect(renderLinearActivity(base, ctx)).toMatchObject({ type: "action", action: "Planning" });
    expect(renderLinearActivity(needsPlan, ctx).type).toBe("elicitation");
    expect(renderLinearActivity(done, ctx)).toMatchObject({ type: "response" });
    expect(renderLinearActivity(stopped, ctx)).toMatchObject({ type: "error" });
    expect(renderLinearActivity(at({ status: "waiting", headline: "Waiting on Dana to approve." }), ctx).type).toBe("thought");
  });
});

describe("the action never dies with its decoration (P2)", () => {
  const long = "d".repeat(2_000);
  const view = at({ ...needsPlan, headline: long.slice(0, 140), stop: undefined });
  it("a long headline and a long reason still leave the Approve button (a registry action is a press button with the task and the version)", () => {
    const message = renderMessage({ ...view, proof: { ...view.proof, notChecked: [{ what: long, why: long }] } }, ctx);
    const actions = message.parts.find((part) => part.type === "actions");
    expect(actions).toBeDefined();
    const buttons = actions!.type === "actions" ? actions!.actions : [];
    expect(buttons[0]).toMatchObject({ type: "button", actionId: "rovara_task:plan.approve", label: "Approve plan", style: "primary" });
    expect(JSON.parse((buttons[0] as { value: string }).value)).toEqual({ t: TASK, r: 2, d: "a".repeat(64) });
    expect(buttons.some((b) => b.type === "link")).toBe(true);
  });

  it("an action a chat cannot press (add a secret) is a link to the task page, never dropped; with no page address the words say where to go", () => {
    const withPage = renderMessage(stopped, { ...ctx, pageLinkFor: (a) => `https://app.rovara.example/s/ses_1/setup?fix=${a.id}` });
    expect(JSON.stringify(withPage.parts)).toContain("setup?fix=secret.add");
    const noPage = renderMessage(stopped, {});
    expect(noPage.text).toContain("To add it, open the task in Rovara.");
  });

  it("an action the reader may not take is said with its reason, not shown as a dead button", () => {
    const view2 = at({ ...needsPlan, action: { id: "task.merge", label: "Merge", allowed: false, whyNot: "Only an admin can merge here." } });
    const message = renderMessage(view2, ctx);
    expect(message.text).toContain("Merge: Only an admin can merge here.");
    expect(JSON.stringify(message.parts)).not.toContain("rovara_task:task.merge");
  });

  it("a text that is cut is counted, never hidden", () => {
    const message = renderMessage(at({ ...stopped, stop: { ...stopped.stop!, cause: "c".repeat(5_000) } }), ctx);
    expect(message.shortened).toBeGreaterThan(0);
  });

  it("a confirm sentence on the action asks the surface to show it first (n: 1)", () => {
    const view3 = at({ ...needsPlan, action: { id: "task.close", label: "Close", allowed: true, confirm: "This closes the task.", binding: { revision: 2 } } });
    const buttons = (renderMessage(view3, ctx).parts.find((p) => p.type === "actions") as { actions: Array<{ value?: string; style?: string }> }).actions;
    expect(JSON.parse(buttons[0]!.value!)).toEqual({ t: TASK, r: 2, n: 1 });
    expect(buttons[0]!.style).toBe("danger");
  });
});

describe("the ack names the task (no 'Got it' without one)", () => {
  it("Slack: title, project, estimate and limit, and Open task and Stop", () => {
    const ack = renderAck(base, ctx);
    expect(ack.text).toBe('On it: "Add CSV export to the orders page" · Orders web Estimate $0.40-0.90, limit $5.00.');
    const buttons = (ack.parts.find((p) => p.type === "actions") as { actions: Array<{ label: string }> }).actions.map((b) => b.label);
    expect(buttons).toEqual(["Stop", "Open task"]);
  });
});

describe("a failure after the ack is a typed stop with a cause and an action", () => {
  it("a StopError keeps its code; a refusal by code is NOT_ALLOWED; anything else is PLATFORM_ERROR with a reference and no guess at its words", () => {
    expect(typedStopOf(new StopError("SECRET_MISSING", { secret: "NPM_TOKEN" })).cause).toBe(stopOf("SECRET_MISSING", { secret: "NPM_TOKEN" }).cause);
    const generic = typedStopOf(new Error("ECONNRESET to 10.0.0.1"), { incidentSeed: "evt_abc" });
    expect(generic.code).toBe("PLATFORM_ERROR");
    expect(generic.incidentRef).toMatch(/^INC-[0-9A-F]{8}$/u);
    expect(generic.cause).not.toContain("ECONNRESET");
    expect(typedStopOf(new Error("x"), { incidentSeed: "evt_abc" }).incidentRef).toBe(generic.incidentRef);
  });

  it("every stop code has a cause and a working action word, and the chat sentence carries both", () => {
    for (const code of ["SECRET_MISSING", "SERVICE_MISSING", "INSTALL_FAILED", "REPO_ACCESS_LOST", "NETWORK_BLOCKED", "PRIVATE_NETWORK_NEEDED", "COMPANY_LIMIT_REACHED", "AI_NOT_SET_UP", "MODEL_UNAVAILABLE", "MODEL_BAD_ANSWER", "PROVIDER_ERROR", "RATE_LIMITED", "CHECK_FAILING_NEW", "REVIEW_COULD_NOT_RUN", "CHECKS_COULD_NOT_RUN", "CI_FAILING_AFTER_FIXES", "MERGE_CONFLICT", "BRANCH_PROTECTED", "CI_AWAITING_APPROVAL", "ACCOUNT_NOT_LINKED", "NOT_ALLOWED", "NO_PROGRESS", "PLATFORM_ERROR"] as const) {
      const words = stopWordsOf(code);
      expect(words.cause.length).toBeGreaterThan(10);
      expect(words.action.label.length).toBeGreaterThan(1);
    }
    const stop = typedStopOf(new StopError("ACCOUNT_NOT_LINKED"));
    // A person Rovara does not know yet is asked to link their account, with the link labelled so (never "Waiting on the person who asked" and "Open the task").
    expect(stopNoticeText(stop, { linkUrl: "https://app.rovara.example/link/abc", format: "slack" })).toBe(`Stopped: ${stopOf("ACCOUNT_NOT_LINKED").cause} <https://app.rovara.example/link/abc|Link your account>`);
    expect(renderStopNotice(stop, { linkUrl: "https://app.rovara.example/link/abc" }).parts).toHaveLength(2);
    expect(renderStopNotice(stop).parts).toHaveLength(1);
  });
});

describe("decideNotices: the one decision", () => {
  const seenAt = (view: TaskView, now = 1_000): Seen => seenOf(view, now);

  it("Slack: the first sight is the ack; a change edits the one status message; entering Needs you also posts a new reply (so the thread notifies)", () => {
    const first = decideNotices({ prev: undefined, next: base, target: "slack", ctx, now: 1 });
    expect(first.map((n) => [n.mode, n.why])).toEqual([["post", "ack"]]);
    const gate = decideNotices({ prev: seenAt(base), next: needsPlan, target: "slack", ctx, now: 2 });
    expect(gate.map((n) => [n.mode, n.why])).toEqual([["edit", "change"], ["post", "loud"]]);
    expect(gate[0]!.key).toBe(first[0]!.key);
    expect(gate[1]!.key).not.toBe(gate[0]!.key);
  });

  it("Slack: a change of cost alone says nothing, and the same or an older version says nothing twice", () => {
    expect(decideNotices({ prev: seenAt(needsPlan), next: at({ ...needsPlan, version: 3, cost: { spentUsd: 0.2, limitUsd: 5 } }), target: "slack", ctx, now: 3 })).toEqual([]);
    expect(decideNotices({ prev: seenAt(needsPlan), next: needsPlan, target: "slack", ctx, now: 3 })).toEqual([]);
  });

  it("Slack: working progress edits only, Done and Stopped post a new reply", () => {
    const building = at({ version: 3, stage: "build", headline: "Building." });
    expect(decideNotices({ prev: seenAt(needsPlan), next: building, target: "slack", ctx, now: 4 }).map((n) => n.mode)).toEqual(["edit"]);
    expect(decideNotices({ prev: seenAt(building), next: stopped, target: "slack", ctx, now: 5 }).map((n) => n.mode)).toEqual(["edit", "post"]);
    expect(decideNotices({ prev: seenAt(building), next: done, target: "slack", ctx, now: 5 }).map((n) => n.mode)).toEqual(["edit", "post"]);
  });

  it("Linear: the first sight is a thought (the ack); each change is one typed activity; a quiet Working task gets a heartbeat before Linear marks it stale", () => {
    const first = decideNotices({ prev: undefined, next: base, target: "linear", ctx, now: 1 });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ target: "linear", why: "ack", activity: { type: "thought" } });
    const change = decideNotices({ prev: seenAt(base), next: needsPlan, target: "linear", ctx, now: 2 });
    expect(change).toHaveLength(1);
    expect(change[0]).toMatchObject({ activity: { type: "elicitation" } });
    const quiet = seenAt(base, 0);
    expect(decideNotices({ prev: quiet, next: base, target: "linear", ctx, now: LINEAR_HEARTBEAT_MS - 1 })).toEqual([]);
    const beat = decideNotices({ prev: quiet, next: base, target: "linear", ctx, now: LINEAR_HEARTBEAT_MS });
    expect(beat).toHaveLength(1);
    expect(beat[0]).toMatchObject({ why: "heartbeat", activity: { type: "thought" } });
    // Heartbeat is only for Working.
    expect(decideNotices({ prev: seenAt(needsPlan, 0), next: needsPlan, target: "linear", ctx, now: LINEAR_HEARTBEAT_MS * 3 })).toEqual([]);
  });

  it("Linear: a task that is already stopped on first sight is acked and then told as an error", () => {
    const first = decideNotices({ prev: undefined, next: stopped, target: "linear", ctx, now: 1 });
    expect(first.map((n) => (n.target === "linear" ? n.activity.type : ""))).toEqual(["thought", "error"]);
  });

  it("Web: only the loud moments make a notice, with the same word, headline and action", () => {
    expect(decideNotices({ prev: seenAt(base), next: at({ version: 3, stage: "build" }), target: "web", ctx, now: 1 })).toEqual([]);
    const [notice] = decideNotices({ prev: seenAt(base), next: stopped, target: "web", ctx, now: 1 }) as Array<Extract<Notice, { target: "web" }>>;
    expect(notice!.line).toEqual({ status: "Stopped", headline: stopped.headline, actionId: "secret.add", actionLabel: "Add it" });
  });
});

describe("createNotifier: one notifier decides, sends, and never goes silent about a failure", () => {
  function world(views: TaskView[]) {
    let index = 0;
    const sent: Array<{ kind: string; ref: string; notice: Notice; eventId: string }> = [];
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const store = new Map<string, Seen>();
    const failing = new Set<string>();
    const sink = (kind: string): Sink => ({ async send(binding, notice, meta) { if (failing.has(kind)) throw new Error("down"); sent.push({ kind, ref: binding.ref, notice, eventId: meta.eventId }); } });
    const bindings: Binding[] = [
      { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx },
      { kind: "linear", ref: "ses-1", sessionId: "ses-1", ctx },
      { kind: "web", ref: "u_1", personId: "u_1", sessionId: "s_1", role: "owner", ctx },
    ];
    const notifier = createNotifier({
      viewOf: async () => views[Math.min(index, views.length - 1)],
      bindings: async () => bindings,
      seen: { read: async (taskId, b) => store.get(`${taskId}/${b.kind}/${b.ref}`), write: async (taskId, b, seen) => { store.set(`${taskId}/${b.kind}/${b.ref}`, seen); } },
      sinks: { slack: sink("slack"), linear: sink("linear"), web: sink("web") },
      now: () => 1_000, log: (event, fields) => logs.push({ event, fields }),
    });
    return { notifier, sent, logs, failing, next: () => { index += 1; } };
  }

  it("a change reaches every place with the same status word and headline; a second notify of the same view sends nothing", async () => {
    const w = world([base, needsPlan]);
    expect(await w.notifier.notify(TASK)).toMatchObject({ sent: 2, failed: 0, skipped: 0 });
    expect(w.sent.map((s) => s.kind)).toEqual(["slack", "linear"]);
    expect(await w.notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 0, skipped: 0 });
    w.next();
    const result = await w.notifier.notify(TASK);
    expect(result).toMatchObject({ sent: 4, failed: 0, skipped: 0 });
    expect(w.sent.slice(2).map((s) => [s.kind, s.notice.mode])).toEqual([["slack", "edit"], ["slack", "post"], ["linear", "activity"], ["web", "feed"]]);
    const eventIds = w.sent.map((s) => s.eventId);
    expect(new Set(eventIds).size).toBe(eventIds.length);
  });

  it("a sink that fails is logged and owed again; the other places still hear; nothing throws to the change that caused it", async () => {
    const w = world([base, needsPlan]);
    w.failing.add("linear");
    const first = await w.notifier.notify(TASK);
    expect(first).toMatchObject({ sent: 1, failed: 1, skipped: 0 });
    expect(w.logs.some((l) => l.event === "notifier.sink_failed" && l.fields["target"] === "linear")).toBe(true);
    w.failing.delete("linear");
    const second = await w.notifier.notify(TASK);
    expect(second.sent).toBe(1);
    expect(w.sent.filter((s) => s.kind === "linear")).toHaveLength(1);
  });

  it("a task with no readable view says nothing", async () => {
    const notifier = createNotifier({ viewOf: async () => undefined, bindings: async () => [], seen: { read: async () => undefined, write: async () => undefined }, sinks: {}, now: () => 1, log: () => undefined });
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 0, skipped: 1 });
  });

  it("a view that cannot be read at all is a counted failure, not an exception", async () => {
    const logs: string[] = [];
    const notifier = createNotifier({ viewOf: async () => { throw new Error("db"); }, bindings: async () => [], seen: { read: async () => undefined, write: async () => undefined }, sinks: {}, now: () => 1, log: (event) => logs.push(event) });
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 1, skipped: 0 });
    expect(logs).toEqual(["notifier.read_failed"]);
  });

  it("the chat sink builds a valid channel event whose key is the status message's (so an edit replaces it)", async () => {
    const events: unknown[] = [];
    const sink = channelMessageSink({ deliver: async (event) => { events.push(event); } }, "slack", () => Date.parse("2026-12-10T20:00:00Z"));
    const [notice] = decideNotices({ prev: undefined, next: base, target: "slack", ctx, now: 1 });
    await sink.send({ kind: "slack", ref: "r", conversation: { channel: "slack", tenant: "T0AAAAAAA", space: "C0AAAAAAA", thread: "1700000000.000001" } }, notice!, { eventId: "evt_abcdefghijklmnopqrstuvwx", taskId: "t" });
    const parsed = ChannelEventSchema.safeParse(events[0]);
    expect(parsed.success ? [] : parsed.error.issues).toEqual([]);
    expect((events[0] as { data: { key: string } }).data.key).toBe(`status:${TASK}`);
  });
});

describe("a task view read tolerantly still renders", () => {
  it("a view with a malformed decoration keeps its action in the message", () => {
    const view = parseTaskView({ ...needsPlan, cost: { spentUsd: "lots" }, proof: { level: "bogus" }, prs: [{ repo: "" }], headline: "h".repeat(400) })!;
    const message = renderMessage(view, ctx);
    expect(message.actionId).toBe("plan.approve");
    expect(JSON.stringify(message.parts)).toContain("rovara_task:plan.approve");
  });
});
