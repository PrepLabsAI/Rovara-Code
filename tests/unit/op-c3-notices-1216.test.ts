// Batch C, lane C3 (DEEP-CHECK-E2E-AB sections 4 and 5): notices and Slack words, tested as RULES over every kind, never as the cases of one run.
//   1. "Ready to merge" and "Review needed" are two kinds of notice: a change from one to the other is a new loud reply; the same kind again says nothing (dedupe per kind).
//   2. A stopped task's words say the status word once and the typed cause once, for every stop code, on Slack, Linear and the web.
//   3. A pointer ("see the message below") is sent only after the very reply it points at is in the thread, named by key, and never because another writer's message came first.
//   4. A typed approve says which step it was said at, from one table; the table has a row for every step the plan card has.
//   5. The Slack request router says the gateway's typed refusal in the chat's own words; only an unknown fault is "couldn't check this request just now".
import { describe, expect, it } from "vitest";
import {
  PLAN_CARD_KINDS, SLACK_MODEL_WORDS, STOP_CODES, SPEND_LIMIT_STATES, UNCHECKED_OF_REFUSAL, limitStopOf, suggestionCardMessage, suggestionCardText, REQUEST_SUGGESTIONS, isUncheckedSuggestion,
  type ModelRefusal, type TaskView, type TypedStop,
} from "@agentx/contracts";
import {
  createNotifier, decideNotices, documentSeenStore, renderAck, renderLinearActivity, renderMessage, renderWebLine, seenOf, typedStopFor,
  type Binding, type Notice, type Sink,
} from "../../packages/broker/src/core/notifier/index.js";
import { mergeAskKindOf } from "../../packages/broker/src/core/notifier/decide.js";
import {
  DECISION_GATE_WORDS, decisionGateOf, decisionNoneWords, decisionTypedWords, planNoteSavedWords,
} from "../../packages/broker/src/core/notifier/plan-note-words.js";
import { THREAD_INPUT_NOTICES, threadInputWordsOf } from "../../packages/broker/src/aws/slack-thread-input-words.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";

const TASK = "11111111-2222-4333-8444-555555555555";
const PAGE = "https://app.rovara.example/s/ses_1";
const person = { id: "u_1", name: "Dana" };
const base: TaskView = {
  id: TASK, version: 1, project: { id: "p_1", name: "Orders web" }, source: { kind: "slack", requestedBy: person }, asked: "add a CSV export button", title: "Add CSV export to the orders page",
  stage: "build", status: "working", headline: "Building the change.", move: { who: "rovara" }, secondary: [],
  proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-10T12:00:00.000Z",
} as unknown as TaskView;
const at = (over: Partial<TaskView>): TaskView => ({ ...base, ...over });

// ---- 1. Ready to merge vs Review needed ----------------------------------------------------------------------------------------------------------------------------------------------------------

const MERGE = { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 3 } };
/** A pull request that waits to be merged: `ready` (one press merges: the merge ask table's `oneTap`) or `review` (every other state of the table). */
const mergeView = (version: number, kind: "ready" | "review" | "none"): TaskView => at({
  version, stage: "pull_request", status: "needs_you", move: { who: "you" }, action: MERGE, wait: { code: "READY_TO_MERGE", role: "task owner" },
  headline: kind === "ready" ? "Ready to merge" : "Review needed: 0 of 1 requirements proven.",
  ...(kind === "none" ? {} : { mergeAsk: { state: kind === "ready" ? "proven" : "none", ask: "x", oneTap: kind === "ready", openLabel: "Review and merge" } }),
});
const slackCtx = { taskUrl: PAGE, mention: "<@U1>" };
const slackOf = (notices: Notice[]) => notices.filter((n): n is Extract<Notice, { target: "slack" }> => n.target === "slack");
const loudOf = (notices: Notice[]) => slackOf(notices).filter((n) => n.why === "loud");

describe("Ready to merge is its own kind of notice, and each kind is said once", () => {
  it("the kind comes from the merge ask only: ready when one press merges, review for everything else, none for a view that asks no merge", () => {
    expect(mergeAskKindOf(mergeView(2, "ready"))).toBe("ready");
    expect(mergeAskKindOf(mergeView(2, "review"))).toBe("review");
    // A pull request not read yet is never Ready.
    expect(mergeAskKindOf(mergeView(2, "none"))).toBe("review");
    expect(mergeAskKindOf(at({ status: "needs_you", wait: { code: "PLAN_APPROVAL" } as never }))).toBeUndefined();
    expect(mergeAskKindOf(at({ status: "working" }))).toBeUndefined();
  });

  it.each(["slack", "web"] as const)("%s: Review needed, then Ready to merge, is a NEW loud notice with its own key (and back again is another)", (target) => {
    const review = mergeView(2, "review");
    const ready = mergeView(3, "ready");
    const told = seenOf(review, 1);
    const toReady = decideNotices({ prev: told, next: ready, target, ctx: slackCtx, now: 2, role: "owner" });
    const loud = target === "slack" ? loudOf(toReady) : toReady.filter((n) => n.target === "web" && n.why === "loud");
    expect(loud).toHaveLength(1);
    expect(loud[0]!.key).toContain("ready");
    const toReview = decideNotices({ prev: seenOf(ready, 3), next: mergeView(4, "review"), target, ctx: slackCtx, now: 4, role: "owner" });
    const back = target === "slack" ? loudOf(toReview) : toReview.filter((n) => n.target === "web" && n.why === "loud");
    expect(back).toHaveLength(1);
    expect(back[0]!.key).toContain("review");
    expect(back[0]!.key).not.toBe(loud[0]!.key);
  });

  it("dedupe per kind: the same kind at a later version (the counts moved, CI turned green) edits the status line and posts nothing loud", () => {
    for (const kind of ["ready", "review"] as const) {
      const first = mergeView(2, kind);
      const later = { ...mergeView(3, kind), headline: `${mergeView(3, kind).headline} (updated)` };
      const notices = decideNotices({ prev: seenOf(first, 1), next: later, target: "slack", ctx: slackCtx, now: 2 });
      expect(loudOf(notices), kind).toEqual([]);
      expect(slackOf(notices).map((n) => n.mode), kind).toEqual(["edit"]);
    }
  });

  it("the first sight of a Ready view says one loud reply, and the status line points at exactly that reply's key", () => {
    const notices = decideNotices({ prev: seenOf(at({}), 1), next: mergeView(2, "ready"), target: "slack", ctx: slackCtx, now: 2 });
    const [pointer] = slackOf(notices).filter((n) => n.mode === "edit");
    const [reply] = loudOf(notices);
    expect(pointer!.points).toBe(reply!.key);
  });

  it("a `Seen` written before the kind was kept, or by a place not told of the merge ask, is no move: a deploy never repeats a notice already told", () => {
    const old = { ...seenOf(mergeView(2, "review"), 1) };
    delete (old as { ask?: unknown }).ask;
    const notices = decideNotices({ prev: old, next: mergeView(3, "ready"), target: "slack", ctx: slackCtx, now: 2 });
    expect(loudOf(notices)).toEqual([]);
  });

  it("a place told before the kind was kept learns it on its first quiet pass, so the first Ready after a deploy is still said once (and the pass itself says nothing)", async () => {
    const sent: Array<{ why: string; key: string }> = [];
    const sink: Sink = { async send(_b, notice) { await Promise.resolve(); if (notice.target === "slack") sent.push({ why: notice.why, key: notice.key }); } };
    const binding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx: slackCtx };
    const seen = documentSeenStore(new MemoryDocumentStore(), () => 1_000);
    const told = seenOf(mergeView(2, "review"), 1, { overrides: "-" });
    delete (told as { ask?: unknown }).ask;
    await seen.write(TASK, binding, told);
    const timeline = [mergeView(2, "review"), mergeView(3, "ready")];
    let step = 0;
    const notifier = createNotifier({ viewOf: async () => timeline[step], bindings: async () => [binding], seen, sinks: { slack: sink }, now: () => 1_000, log: () => undefined });
    for (step = 0; step < timeline.length; step += 1) await notifier.notify(TASK);
    expect((await seen.read(TASK, binding))?.ask).toBe("ready");
    expect(sent.filter((entry) => entry.why === "loud").map((entry) => entry.key)).toEqual([`reply:${TASK}:needs_you:READY_TO_MERGE/ready:3`]);
  });

  it("another gate's notices are unchanged by the kind (a plan waiting, a stop, done)", () => {
    const plan = at({ version: 2, status: "needs_you", stage: "plan", wait: { code: "PLAN_APPROVAL" } as never, headline: "The plan is ready for your approval." });
    const noticed = decideNotices({ prev: seenOf(base, 1), next: plan, target: "slack", ctx: slackCtx, now: 2 });
    expect(loudOf(noticed)).toHaveLength(1);
    expect(loudOf(noticed)[0]!.key).toBe(`reply:${TASK}:needs_you:PLAN_APPROVAL:2`);
    expect(seenOf(plan, 1).ask).toBeUndefined();
  });

  it("replay: a task goes Review needed, Ready (a follow-up fixed it), then stays Ready as CI settles; the thread hears exactly two loud replies", async () => {
    const sent: Array<{ mode: string; why: string; key: string }> = [];
    const sink: Sink = { async send(_b, notice) { await Promise.resolve(); if (notice.target === "slack") sent.push({ mode: notice.mode, why: notice.why, key: notice.key }); } };
    const binding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx: slackCtx };
    const seen = documentSeenStore(new MemoryDocumentStore(), () => 1_000);
    const timeline = [at({ version: 1 }), mergeView(2, "review"), { ...mergeView(3, "review"), headline: "Review needed: 0 of 2 requirements proven." }, mergeView(4, "ready"), { ...mergeView(5, "ready"), headline: "Ready to merge (CI green)" }];
    let step = 0;
    const notifier = createNotifier({ viewOf: async () => timeline[step], bindings: async () => [binding], seen, sinks: { slack: sink }, now: () => 1_000, log: () => undefined });
    for (step = 0; step < timeline.length; step += 1) await notifier.notify(TASK);
    const loud = sent.filter((entry) => entry.why === "loud");
    expect(loud.map((entry) => entry.key)).toEqual([`reply:${TASK}:needs_you:READY_TO_MERGE/review:2`, `reply:${TASK}:needs_you:READY_TO_MERGE/ready:4`]);
  });
});

// ---- 2. Stop words: the status word once, the cause once --------------------------------------------------------------------------------------------------------------------------------------------

const PARAMS = { model: "Claude Sonnet 5.5", secret: "NPM_TOKEN", check: "Unit tests", host: "example.com", service: "Postgres", role: "CRITIC", reason: "TIMEOUT", state: "reached" };
/** The view the task read builds for a stop: its headline is "Stopped." and the cause, CLIPPED to the headline's own length ("…"), the case that said the cause twice. */
const stoppedView = (stop: TypedStop): TaskView => {
  const full = `Stopped. ${stop.cause}`;
  const headline = [...full].length > 140 ? `${[...full].slice(0, 139).join("")}…` : full;
  return at({ version: 3, status: "stopped", headline, move: { who: "you" }, stop, action: stop.action });
};
const count = (text: string, part: string): number => text.split(part).length - 1;
const allStops: Array<[string, TypedStop]> = [
  ...STOP_CODES.map((code): [string, TypedStop] => [code, typedStopFor(code, PARAMS, { incidentSeed: "evt_1" })]),
  ...SPEND_LIMIT_STATES.flatMap((limit): Array<[string, TypedStop]> => { const stop = limitStopOf({ limit }); return stop === undefined ? [] : [[`limit:${limit}`, stop]]; }),
  ...(["customer_source", "customer_source_held", "rovara_allowance"] as const).map((limit): [string, TypedStop] => [`limit:${limit}`, limitStopOf({ limit })!]),
];

describe("a stopped task says the status word once and its typed cause once, on every surface", () => {
  it("the table has a stop of every code and every limit kind", () => {
    expect(allStops.length).toBeGreaterThanOrEqual(STOP_CODES.length + SPEND_LIMIT_STATES.length);
  });

  it.each(allStops)("%s: Slack says Stopped once and the cause once, with no clipped copy beside the full one", (_name, stop) => {
    const view = stoppedView(stop);
    const message = renderMessage(view, { taskUrl: PAGE });
    expect(count(message.text, "Stopped"), message.text).toBe(1);
    expect(message.text.startsWith(`Stopped: ${stop.cause}`)).toBe(true);
    expect(count(message.text, stop.cause)).toBe(1);
    expect(message.text).not.toContain("Stopped. ");
    expect(message.text).not.toContain("…");
    // The same in the parts a chat draws: no section repeats another.
    const sections = message.parts.flatMap((part) => (part.type === "section" ? [part.text] : []));
    expect(new Set(sections).size).toBe(sections.length);
  });

  it.each(allStops)("%s: the ack of a task first seen already stopped says it once too (its status line is the typed cause, not the clipped headline)", (_name, stop) => {
    const ack = renderAck(stoppedView(stop), { taskUrl: PAGE });
    const status = ack.parts.flatMap((part) => (part.type === "context" ? [part.text] : []));
    expect(status).toEqual([`Stopped: ${stop.cause}`]);
  });

  it.each(allStops)("%s: Linear and the web say it once too", (_name, stop) => {
    const view = stoppedView(stop);
    const linear = renderLinearActivity(view, { taskUrl: PAGE });
    const body = linear.type === "action" ? linear.parameter : linear.body;
    expect(count(body, "Stopped"), body).toBe(1);
    expect(count(body, stop.cause)).toBe(1);
    const web = renderWebLine(view);
    expect(web.status).toBe("Stopped");
    expect(web.headline).toBe(stop.cause);
    expect(`${web.status}: ${web.headline}`).not.toContain("Stopped. ");
  });

  it("a stop with several tries and a reference says them after the cause, never the cause again", () => {
    const stop = { ...typedStopFor("PLATFORM_ERROR", {}, { incidentSeed: "evt_1" }), attempts: 3 } as TypedStop;
    const message = renderMessage(stoppedView(stop), { taskUrl: PAGE });
    expect(message.text).toContain("Tried 3 times.");
    expect(count(message.text, stop.cause)).toBe(1);
  });

  it("a view that is not stopped keeps saying its headline", () => {
    expect(renderMessage(at({ status: "needs_you", headline: "A question is waiting." }), {}).text).toBe("Needs you: A question is waiting.");
    expect(renderWebLine(at({ headline: "Building the change." })).headline).toBe("Building the change.");
  });
});

// ---- 3. The pointer is tied to its target ---------------------------------------------------------------------------------------------------------------------------------------------------------------

describe("a pointer is sent only after the reply it points at is in the thread (replay of a recorded thread)", () => {
  const binding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx: slackCtx };
  const intake = at({ version: 1, status: "queued", stage: "plan", headline: "Queued." });
  const started = at({ version: 2, status: "working", stage: "plan", headline: "Planning the change." });
  const questions = at({ version: 3, status: "needs_you", stage: "plan", wait: { code: "QUESTION" } as never, headline: "Rovara has questions." });

  function replay(options: { sink?: (log: string[]) => Sink; holdLoud?: boolean } = {}) {
    const wrote: string[] = [];
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const sink: Sink = options.sink?.(wrote) ?? { async send(_b, notice) { await Promise.resolve(); if (notice.target === "slack") wrote.push(`${notice.mode}:${notice.why}:${notice.key}${notice.points === undefined ? "" : ` -> ${notice.points}`}`); } };
    const store = new MemoryDocumentStore();
    const seen = documentSeenStore(store, () => 1_000);
    // Another run took the loud reply first: every claim of a loud reply is refused to this one.
    const sees = options.holdLoud === true ? { ...seen, claim: async (task: string, bound: Binding, key: string) => (key.startsWith("reply:") ? false : (await seen.claim!(task, bound, key))) } : seen;
    let step = 0;
    const timeline = [intake, started, questions];
    const notifier = createNotifier({ viewOf: async () => timeline[step], bindings: async () => [binding], seen: sees, sinks: { slack: sink }, now: () => 1_000, log: (event, fields) => logs.push({ event, fields }) });
    return { wrote, logs, run: async () => { for (step = 0; step < timeline.length; step += 1) await notifier.notify(TASK); } };
  }

  it("every pointer comes after a loud reply with the key it points at", async () => {
    const w = replay();
    await w.run();
    const posted = new Set<string>();
    for (const line of w.wrote) {
      const [head, target] = line.split(" -> ");
      if (target !== undefined) expect(posted.has(target), `${line} came before its reply`).toBe(true);
      if (head!.startsWith("post:loud:")) posted.add(head!.slice("post:loud:".length));
    }
    expect([...posted]).toEqual([`reply:${TASK}:needs_you:QUESTION:3`]);
  });

  it("a reply taken by another run is not this run's to point at: no pointer is sent from here", async () => {
    const w = replay({ holdLoud: true });
    await w.run();
    expect(w.wrote.filter((line) => line.includes("->"))).toEqual([]);
    expect(w.wrote.filter((line) => line.startsWith("post:loud:"))).toEqual([]);
  });

  it("a reply refused for good leaves no pointer: the status line says the whole message itself", async () => {
    const texts: string[] = [];
    const w = replay({ sink: () => ({ async send(_b, notice) {
      if (notice.target !== "slack") return;
      if (notice.why === "loud") throw Object.assign(new Error("gone"), { code: "is_archived" });
      texts.push(notice.message.text);
    } }) });
    await w.run();
    expect(texts.filter((text) => text.includes("see the message below"))).toEqual([]);
    expect(texts.some((text) => text.includes(questions.headline))).toBe(true);
  });

  it("every post and edit is logged with its code and key", async () => {
    const w = replay();
    await w.run();
    const sentLogs = w.logs.filter((entry) => entry.event === "notifier.slack_sent");
    expect(sentLogs.length).toBe(w.wrote.length);
    const loud = sentLogs.find((entry) => entry.fields["why"] === "loud");
    expect(loud?.fields).toMatchObject({ code: "QUESTION", key: `reply:${TASK}:needs_you:QUESTION:3` });
    expect(sentLogs.find((entry) => entry.fields["mode"] === "edit" && entry.fields["points"] !== undefined)?.fields).toMatchObject({ points: `reply:${TASK}:needs_you:QUESTION:3`, code: "QUESTION" });
  });
});

// ---- 4. Gate-aware typed approve words, from one table ------------------------------------------------------------------------------------------------------------------------------------------

describe("a typed approve says which step it was said at, from one table", () => {
  it("the table has exactly the plan card's kinds", () => {
    expect(Object.keys(DECISION_GATE_WORDS).sort()).toEqual([...PLAN_CARD_KINDS].sort());
  });

  it.each(PLAN_CARD_KINDS)("%s: the typed-approve words and the note words name that step, once, with the page", (gate) => {
    const what = DECISION_GATE_WORDS[gate].what;
    const typed = decisionTypedWords(PAGE, gate);
    expect(typed).toBe(`Nothing was approved or rejected: a typed reply does not decide ${what}. Decide on the Rovara page: ${PAGE}`);
    expect(count(typed, what)).toBe(1);
    // No button is promised: whether the message shows one depends on the document.
    expect(typed).not.toMatch(/button|press|Approve on the plan message/iu);
    const note = planNoteSavedWords(PAGE, gate);
    expect(note).toContain(`It doesn't change ${what}`);
    // Every other step's words are absent.
    for (const other of PLAN_CARD_KINDS.filter((kind) => kind !== gate)) expect(typed).not.toContain(DECISION_GATE_WORDS[other].what);
  });

  it("the words are the same through the Slack ingress path for every notice that carries a step, and unknown steps read as the plan", () => {
    for (const gate of PLAN_CARD_KINDS) {
      expect(threadInputWordsOf("decision_typed", PAGE, gate)).toBe(decisionTypedWords(PAGE, gate));
      expect(threadInputWordsOf("plan_note_saved", PAGE, gate)).toBe(planNoteSavedWords(PAGE, gate));
    }
    for (const odd of [undefined, "nonsense", 7, null, {}, "__proto__", "toString"]) {
      expect(decisionGateOf(odd)).toBeUndefined();
      expect(threadInputWordsOf("decision_typed", PAGE, odd)).toBe(decisionTypedWords(PAGE, "plan"));
    }
  });

  it("with no page address the words still say where to decide, and never a link", () => {
    for (const gate of PLAN_CARD_KINDS) {
      expect(decisionTypedWords(undefined, gate)).toBe(`Nothing was approved or rejected: a typed reply does not decide ${DECISION_GATE_WORDS[gate].what}. Decide on the Rovara page.`);
      expect(decisionTypedWords("http://insecure.example", gate)).not.toContain("http");
    }
  });

  it("while nothing waits (a task in line, or any other step) the words name the steps that will ask, never one plan", () => {
    for (const queued of [true, false]) {
      const words = decisionNoneWords(PAGE, queued);
      expect(words).toContain("Nothing was approved or rejected");
      for (const gate of PLAN_CARD_KINDS) expect(words).toContain(DECISION_GATE_WORDS[gate].what);
      expect(words).toContain(PAGE);
    }
  });

  it("every notice of the closed list says its words (no row is missing)", () => {
    for (const notice of THREAD_INPUT_NOTICES) expect(threadInputWordsOf(notice, PAGE, "design").length, notice).toBeGreaterThan(10);
  });
});

// ---- 5. The Slack request router says the typed refusal ---------------------------------------------------------------------------------------------------------------------------------------------

const REFUSALS = Object.keys(SLACK_MODEL_WORDS) as ModelRefusal[];
describe("the request card says the gateway's typed refusal in the chat's own words", () => {
  it("every refusal kind has a row, and a plain fault is the only one that says 'just now'", () => {
    expect(Object.keys(UNCHECKED_OF_REFUSAL).sort()).toEqual([...REFUSALS].sort());
    for (const refusal of REFUSALS) {
      const suggestion = UNCHECKED_OF_REFUSAL[refusal];
      expect(REQUEST_SUGGESTIONS).toContain(suggestion);
      expect(isUncheckedSuggestion(suggestion)).toBe(true);
      const text = suggestionCardText(suggestion);
      expect(text.startsWith("I couldn't check this request"), refusal).toBe(true);
      expect(text.endsWith("Choose how to handle it.\n• *Just answer*: I reply here and change no code.\n• *Quick*: I write a short coding plan for you to approve, then code it, run the checks and reviews, and open a pull request.\n• *Full*: I write requirements, then a design, then a coding plan, and you approve each one before any code changes.")).toBe(true);
      if (refusal === "unavailable") expect(text).toContain("just now");
      else expect(text, refusal).not.toContain("just now");
    }
  });

  it.each(REFUSALS.filter((refusal) => !["sourceUnsupported", "byoModel", "byoRefused", "unavailable"].includes(refusal)))("%s: the card says the chat's own sentence for it, once", (refusal) => {
    const text = suggestionCardText(UNCHECKED_OF_REFUSAL[refusal]);
    expect(text).toContain(SLACK_MODEL_WORDS[refusal]);
    expect(count(text, SLACK_MODEL_WORDS[refusal])).toBe(1);
  });

  it("the own-AI-account stop says it is paused until an owner or admin chooses Continue, and still offers Just answer, Quick and Full", () => {
    const card = suggestionCardMessage({ choiceId: "c1", requesterId: "U1", suggestion: UNCHECKED_OF_REFUSAL.sourceStopped });
    expect(card.text).toContain("until a company owner or admin chooses Continue");
    expect(card.text).not.toContain("just now");
    const buttons = (card.blocks.find((block) => block["type"] === "actions") as { elements: Array<{ text: { text: string } }> }).elements.map((element) => element.text.text);
    expect(buttons).toEqual(["Just answer", "Quick", "Full"]);
    // No path is marked as the suggestion (nothing was classified).
    expect(JSON.stringify(card.blocks)).not.toContain("\"style\":\"primary\"");
  });
});
