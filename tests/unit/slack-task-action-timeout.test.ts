// SLACK-ACTION-TIMEOUT-1208: on beta an owner pressed Approve on a plan; Slack said "I couldn't take that. Press the button again." while the approval HAD landed (the interactivity Lambda gave up on the broker after 2.8 s with an AbortError, the broker
// finished). A call that timed out says nothing about the move, so: a press that opens no form is handed on after Slack has its answer and waits longer; what is still not known is never answered with "press again"; and a repeat press is the
// same request. The press handler is driven here with a fake core that can be slow, fail or refuse; the real core's repeat is in tests/contract/slack-task-actions-press.test.ts.
import { describe, expect, it, vi } from "vitest";
import type { ActionResult } from "@agentx/contracts";
import {
  isHandedOffTaskAction, pressKeyOf, taskActionPressHandler, taskActionSubmission, type TaskActionPressDeps,
} from "../../packages/broker/src/aws/slack-task-actions.js";
import { TASK_ACTION_FORM, TASK_ACTION_MAYBE_TAKEN_WORDS, TASK_ACTION_REPLAYED_WORDS, TASK_ACTION_UNCONFIRMED_WORDS, taskActionRefusalWords } from "../../packages/broker/src/plugins/channel/slack/task-actions.js";

const TASK = "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6";
const DIGEST = "a".repeat(64);
const THREAD = { teamId: "T0BSHLLUGBD", channelId: "C0123456789", threadTs: "1695500000.000777" };
const PRESS_ID = "rovara_task:plan.approve";

const press = (overrides: Record<string, unknown> = {}, value: Record<string, unknown> = { t: TASK, r: 4, d: DIGEST }) => ({
  actionId: PRESS_ID, value: JSON.stringify(value), userId: "U0OWNER0001", userTeamId: THREAD.teamId, workspaceTeamId: THREAD.teamId, enterpriseId: "", userEnterpriseId: "",
  requestStartedAt: Date.now(), thread: THREAD, messageTs: "1695500001.000002", messageText: "The plan is ready.", responseUrl: "https://hooks.slack.com/x", triggerId: "T1", actionTs: "1695500002.000003", ...overrides,
});

type Ask = TaskActionPressDeps["ask"];
const abort = (): Error => Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
const done: ActionResult = { status: "started" };
const refused = (reason: string, writes: "none" | "maybe" = "none"): ActionResult => ({ status: "refused", code: "TASK_ACTION_NOT_OFFERED" as never, reason: reason as never, writes });

/** A fake core: `answers` are taken in order (a function throws or answers); every perform is kept with the wait it was given. */
function world(answers: Array<(press: Parameters<Ask>[0], timeoutMs: number) => Promise<ActionResult> | ActionResult>, options: { handOff?: TaskActionPressDeps["handOff"] } = {}) {
  const asked: Array<{ requestKey: string; timeoutMs: number; mode: string }> = [];
  const said: Array<{ text: string; blocks?: unknown[] | undefined }> = [];
  const updated: string[] = [];
  const logged: string[] = [];
  const queue = [...answers];
  const deps: TaskActionPressDeps = {
    ask: vi.fn(async (asking: Parameters<Ask>[0], timeoutMs: number) => {
      asked.push({ requestKey: asking.mode === "perform" ? asking.requestKey : "", timeoutMs, mode: asking.mode });
      const next = queue.shift() ?? (() => done);
      return { mode: "perform" as const, result: await next(asking, timeoutMs) };
    }),
    isCoreTask: async () => true, openView: async () => "V0", updateView: async () => undefined,
    respondEphemeral: async (_url, text, blocks) => { said.push({ text, blocks }); }, update: async (card) => { updated.push(card.text); },
    log: (event) => { logged.push(event); }, ...(options.handOff === undefined ? {} : { handOff: options.handOff }),
  };
  return { deps, asked, said, updated, logged, handler: taskActionPressHandler(deps) };
}
const texts = (w: { said: Array<{ text: string }> }): string[] => w.said.map((entry) => entry.text);

describe("a press that opens no form is handed on, so Slack has its answer before the core is asked", () => {
  it("hands the press to the asynchronous half and asks the core nothing while Slack waits", async () => {
    const handedOn: unknown[] = [];
    const w = world([], { handOff: async (action) => { handedOn.push(action); } });
    const action = press();
    await w.handler.handle(action);
    expect(handedOn).toEqual([action]);
    expect(w.asked).toEqual([]);
    expect(w.said).toEqual([]);
    expect(w.logged).toContain("interaction.handed_off");
  });

  it("takes the handed-on press with the longer wait, and the card says Done", async () => {
    const w = world([() => done]);
    await w.handler.handleHandedOff(press());
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.timeoutMs).toBeGreaterThan(2_800);
    expect(w.updated).toHaveLength(1);
    expect(w.updated[0]).toContain("Done in Slack");
    expect(w.said).toEqual([]);
  });

  it("takes the press at once when it cannot be handed on (the hand-over failed), as before", async () => {
    const w = world([() => done], { handOff: async () => { throw new Error("the invoke was refused"); } });
    await w.handler.handle(press());
    expect(w.asked).toHaveLength(1);
    expect(w.updated).toHaveLength(1);
    expect(w.logged).toContain("task_action.hand_off_failed");
  });

  it("still opens a form while Slack waits: a button that needs a dialog is never handed on (its trigger lives seconds)", async () => {
    const handOff = vi.fn(async () => undefined);
    const opened: string[] = [];
    const w = world([], { handOff });
    w.deps.openView = async () => { opened.push("open"); return "V0"; };
    w.deps.ask = vi.fn(async () => ({ mode: "describe" as const, description: { status: "ok" as const, label: "Approve", spec: { fields: [] }, binding: { revision: 4 } } }));
    await taskActionPressHandler(w.deps).handle(press({}, { t: TASK, r: 4, d: DIGEST, n: 1 }));
    expect(opened).toEqual(["open"]);
    expect(handOff).not.toHaveBeenCalled();
  });

  it("a press handed on whose core wants a form the card did not name gets a button that opens it (the first press's trigger is gone), never 'press again' on the same button", async () => {
    const w = world([() => refused("needs_input")]);
    await w.handler.handleHandedOff(press({ requestStartedAt: Date.now() - 5_000 }));
    expect(w.updated).toEqual([]);
    expect(w.said).toHaveLength(1);
    const button = JSON.stringify(w.said[0]!.blocks);
    expect(button).toContain(PRESS_ID);
    expect(JSON.parse(String((w.said[0]!.blocks as Array<{ elements?: Array<{ value?: string }> }>)[1]!.elements![0]!.value))).toMatchObject({ t: TASK, r: 4, d: DIGEST, n: 1 });
  });
});

describe("a call to the core that is slow or fails says nothing about the move: the person is never told to press again", () => {
  it("a core that is waited out while Slack waits: 'still confirming', not 'press the button again'; the outcome is the task's own thread update", async () => {
    const w = world([() => { throw abort(); }]);
    await w.handler.handle(press());
    expect(texts(w)).toEqual([TASK_ACTION_UNCONFIRMED_WORDS]);
    expect(texts(w)[0]).not.toMatch(/^I couldn't take that/u);
    expect(w.updated).toEqual([]);
    expect(w.logged).toContain("task_action.outcome_unknown");
  });

  it("a core that is waited out in the longer wait is not asked again at once (it is busy, not gone): still confirming, one ask", async () => {
    const w = world([() => { throw abort(); }, () => done]);
    await w.handler.handleHandedOff(press());
    expect(texts(w)).toEqual([TASK_ACTION_UNCONFIRMED_WORDS]);
    expect(w.asked).toHaveLength(1);
  });

  it("a call that failed outright is asked once more with the SAME request key, so the engine takes the move at most once; the answer is the outcome", async () => {
    const w = world([() => { throw new Error("the broker did not take the press"); }, () => done]);
    await w.handler.handleHandedOff(press());
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1]!.requestKey).toBe(w.asked[0]!.requestKey);
    expect(w.asked[1]!.requestKey).not.toBe("");
    expect(w.updated).toHaveLength(1);
    expect(w.said).toEqual([]);
  });

  it("an answer that says the move is no longer offered, after a first ask that never answered, may be the first ask having been taken: it says so, and does not blame the task for moving on", async () => {
    const w = world([() => { throw new Error("the broker did not take the press"); }, () => refused("not_offered")]);
    await w.handler.handleHandedOff(press());
    expect(texts(w)).toEqual([TASK_ACTION_MAYBE_TAKEN_WORDS]);
    expect(texts(w)[0]).not.toBe(taskActionRefusalWords("not_offered"));
  });

  it("a second ask that also fails: still confirming", async () => {
    const w = world([() => { throw new Error("a"); }, () => { throw new Error("b"); }]);
    await w.handler.handleHandedOff(press());
    expect(texts(w)).toEqual([TASK_ACTION_UNCONFIRMED_WORDS]);
  });

  it("an answer the broker gave that is not a press's answer is not known to be 'not taken' either", async () => {
    const w = world([]);
    w.deps.ask = vi.fn(async () => ({ mode: "describe" as const, description: { status: "refused" as const, code: "TASK_NOT_FOUND" as never, reason: "not_found" as const } }));
    await taskActionPressHandler(w.deps).handleHandedOff(press());
    expect(texts(w)).toEqual([TASK_ACTION_UNCONFIRMED_WORDS]);
  });

  it("a form's submit whose move was waited out closes with 'still confirming', never 'press the button again'", async () => {
    let performs = 0;
    const deps: TaskActionPressDeps = {
      ask: vi.fn(async (asking: Parameters<Ask>[0]) => {
        if (asking.mode === "describe") return { mode: "describe" as const, description: { status: "ok" as const, label: "Approve", spec: { fields: [] }, binding: { revision: 4, digest: DIGEST } } };
        performs += 1;
        throw abort();
      }),
      isCoreTask: async () => true, openView: async () => "V0", updateView: async () => undefined, respondEphemeral: async () => undefined, update: async () => undefined,
    };
    const metadata = JSON.stringify({ a: "plan.approve", t: TASK, r: 4, d: DIGEST, s: THREAD.teamId, h: THREAD.channelId, ts: THREAD.threadTs, u: "U0OWNER0001", w: THREAD.teamId, m: "1.2" });
    const answer = await taskActionSubmission(deps)({ user: { id: "U0OWNER0001", team_id: THREAD.teamId }, view: { callback_id: TASK_ACTION_FORM, id: "V9", private_metadata: metadata, state: { values: {} } } }) as { response_action: string; view: unknown };
    expect(performs).toBe(1);
    expect(answer.response_action).toBe("update");
    expect(JSON.stringify(answer.view)).toContain(TASK_ACTION_UNCONFIRMED_WORDS);
    expect(JSON.stringify(answer.view)).not.toContain("Press the button again");
  });
});

describe("a real refusal still shows its reason, in the longer wait and while Slack waits", () => {
  it.each([["not_yours"], ["over_limit"], ["needs_web"]])("%s is told to the presser alone, with its own words, and the card is untouched", async (reason) => {
    for (const handedOff of [false, true]) {
      const w = world([() => refused(reason)]);
      await (handedOff ? w.handler.handleHandedOff(press()) : w.handler.handle(press()));
      expect(texts(w), `${reason} handedOff=${String(handedOff)}`).toEqual([taskActionRefusalWords(reason as never, "none", "plan.approve")]);
      expect(w.updated).toEqual([]);
    }
  });

  it("a repeat that the core answers as replayed says plainly that it was already done", async () => {
    const w = world([() => ({ status: "replayed" })]);
    await w.handler.handleHandedOff(press());
    expect(texts(w)).toEqual([TASK_ACTION_REPLAYED_WORDS]);
    expect(w.updated).toEqual([]);
  });
});

describe("a double press is one request", () => {
  it("is the same request key for the same card, button, person and what the card named, whenever the click was (Slack's own time of it is not part of it)", async () => {
    const w = world([() => done, () => refused("not_offered")]);
    await w.handler.handleHandedOff(press({ actionTs: "1695500002.000003" }));
    await w.handler.handleHandedOff(press({ actionTs: "1695500009.000009" }));
    expect(w.asked[0]!.requestKey).toBe(w.asked[1]!.requestKey);
    // The second click is told, plainly, that it was not needed; the card was changed once.
    expect(w.updated).toHaveLength(1);
    expect(texts(w)).toEqual([taskActionRefusalWords("not_offered")]);
  });

  it("differs by card, by button, by person and by what the card named, so a different press is never taken for a repeat", () => {
    const base = { messageTs: "1.1", actionId: PRESS_ID, userId: "U1" };
    const key = (over: Partial<typeof base> = {}, named: { revision: number; digest?: string } = { revision: 4, digest: DIGEST }) => pressKeyOf({ ...base, ...over }, { id: "plan.approve", ...named });
    expect(new Set([key(), key({ messageTs: "1.2" }), key({ actionId: "rovara_task:plan.reject" }), key({ userId: "U2" }), key({}, { revision: 5, digest: DIGEST }), key({}, { revision: 4, digest: "b".repeat(64) })]).size).toBe(6);
    expect(key().length).toBeLessThan(400);
  });
});

describe("a Stop names no revision, so its key keeps the click (a later Stop on the same card is a new stop, never a replay of the first)", () => {
  const STOP_ID = "rovara_task:task.stop";
  const stopPress = (actionTs: string) => press({ actionId: STOP_ID, actionTs }, { t: TASK, r: 0 });

  it("two clicks of one Stop button are two requests; a plan button's two clicks stay one", () => {
    const base = { messageTs: "1.1", actionId: STOP_ID, userId: "U1" };
    expect(pressKeyOf({ ...base, actionTs: "2.1" }, { id: "task.stop", revision: 0 })).not.toBe(pressKeyOf({ ...base, actionTs: "2.2" }, { id: "task.stop", revision: 0 }));
    expect(pressKeyOf({ ...base, actionId: PRESS_ID, actionTs: "2.1" }, { id: "plan.approve", revision: 4, digest: DIGEST }))
      .toBe(pressKeyOf({ ...base, actionId: PRESS_ID, actionTs: "2.2" }, { id: "plan.approve", revision: 4, digest: DIGEST }));
  });

  it("a later Stop on the same card reaches the core as a new request", async () => {
    const w = world([() => ({ status: "done", said: "Nothing was running." }), () => done]);
    await w.handler.handleHandedOff(stopPress("1695500002.000003"));
    await w.handler.handleHandedOff(stopPress("1695500900.000009"));
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1]!.requestKey).not.toBe(w.asked[0]!.requestKey);
  });

  it("the second look at ONE Stop click keeps its key, so the engine stops at most once", async () => {
    const w = world([() => { throw new Error("the broker did not take the press"); }, () => done]);
    await w.handler.handleHandedOff(stopPress("1695500002.000003"));
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1]!.requestKey).toBe(w.asked[0]!.requestKey);
  });
});

describe("the handed-on press is only ever what Slack's interactivity handed on", () => {
  it("recognises its own event and nothing an HTTP request or another hand-off could be", () => {
    const event = { source: "agentx.slack-interactivity", action: "take-task-action", press: press() };
    expect(isHandedOffTaskAction(event)).toBe(true);
    expect(isHandedOffTaskAction({ ...event, requestContext: {} })).toBe(false);
    expect(isHandedOffTaskAction({ ...event, action: "start-chosen-workflow" })).toBe(false);
    expect(isHandedOffTaskAction({ ...event, press: { ...press(), responseUrl: "https://example.test/x" } })).toBe(false);
    expect(isHandedOffTaskAction({ ...event, press: { ...press(), userId: "not a user" } })).toBe(false);
    expect(isHandedOffTaskAction({ ...event, press: undefined })).toBe(false);
    expect(isHandedOffTaskAction(null)).toBe(false);
  });
});
