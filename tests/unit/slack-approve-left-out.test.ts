// SLACK-NOTINPLAN-1202: a plan that leaves parts of the request out is approved in Slack through a box: "Approve this plan?", what the plan leaves out (each ask and why), one required tick box, Approve and Cancel. The box is drawn
// from what Code describes (the registry's form); the acceptance goes to the same gate as the web's, for the exact plan digest the card named. A plan that leaves nothing out keeps one-click Approve.
import { describe, expect, it, vi } from "vitest";
import type { ActionDescription, ActionResult, InputSpec } from "@agentx/contracts";
import { taskActionPressHandler, taskActionSubmission, type TaskActionPressDeps } from "../../packages/broker/src/aws/slack-task-actions.js";
import { taskActionModal, valuesOfSubmission, TASK_ACTION_FORM } from "../../packages/broker/src/plugins/channel/slack/task-actions.js";

const TASK = "8b579b4b-eaa7-4bf2-87bf-6da86b97c9e6";
const DIGEST = "a".repeat(64);
const THREAD = { teamId: "T0BSHLLUGBD", channelId: "C0123456789", threadTs: "1695500000.000777" };
const LEFT_OUT: InputSpec = { fields: [{
  kind: "choice", id: "left_out_ack", label: "Left out of this plan", required: true, checkbox: true, heading: "This plan leaves out:",
  lines: ["Add the dashboard: not asked for in this repository.", "Rename the table: it needs a migration."], options: [{ value: "yes", label: "I accept that these parts are left out" }],
}] };
const blocksOf = (view: Record<string, unknown>): Array<Record<string, unknown>> => view["blocks"] as Array<Record<string, unknown>>;
const textOf = (value: unknown): string => JSON.stringify(value);

const press = (value: Record<string, unknown> = { t: TASK, r: 4, d: DIGEST, n: 1 }) => ({
  actionId: "rovara_task:plan.approve", value: JSON.stringify(value), userId: "U0OWNER0001", userTeamId: THREAD.teamId, workspaceTeamId: THREAD.teamId, enterpriseId: "", userEnterpriseId: "",
  requestStartedAt: Date.now(), thread: THREAD, messageTs: "1695500001.000002", messageText: "The plan is ready.", responseUrl: "https://hooks.slack.test/x", triggerId: "T1",
});

/** A fake core: describes with `spec`, and answers a perform by `perform`. */
function world(spec: InputSpec, title: string | undefined, perform: (values: Record<string, unknown>, binding: { revision: number; digest?: string }) => ActionResult) {
  const views: Array<{ id: string; view: Record<string, unknown> }> = [];
  const performed: Array<{ values: Record<string, unknown>; binding: { revision: number; digest?: string } }> = [];
  const updated: Array<{ text: string }> = [];
  const deps: TaskActionPressDeps = {
    ask: vi.fn(async (press: Parameters<TaskActionPressDeps["ask"]>[0]) => {
      const binding = press.binding as { revision: number; digest?: string };
      if (press.mode === "describe") {
        const description: ActionDescription = { status: "ok", label: "Approve", ...(title === undefined ? {} : { title }), spec, binding };
        return { mode: "describe" as const, description };
      }
      performed.push({ values: press.values ?? {}, binding });
      return { mode: "perform" as const, result: perform(press.values ?? {}, binding) };
    }),
    isCoreTask: async () => true,
    openView: async (_trigger, view) => { views.push({ id: "V0", view }); return "V0"; },
    updateView: async (id, view) => { views.push({ id, view }); },
    respondEphemeral: async () => undefined,
    update: async (card) => { updated.push({ text: card.text }); },
  };
  return { deps, views, performed, updated };
}
const submissionOf = (shown: Record<string, unknown>, selected: Array<{ value: string }> | undefined) => ({
  user: { id: "U0OWNER0001", team_id: THREAD.teamId },
  view: { callback_id: TASK_ACTION_FORM, id: "V9", private_metadata: shown["private_metadata"], state: { values: selected === undefined ? {} : { "f:left_out_ack": { v: { type: "checkboxes", selected_options: selected } } } } },
});

describe("the box Approve opens on a plan that leaves parts out", () => {
  it("is titled 'Approve this plan?', lists each left-out item above one required tick box, and offers Approve and Cancel", () => {
    const view = taskActionModal({ label: "Approve", title: "Approve this plan?", spec: LEFT_OUT, context: { a: "plan.approve", t: TASK, r: 4, d: DIGEST, s: THREAD.teamId, h: THREAD.channelId, ts: THREAD.threadTs, u: "U0OWNER0001", w: THREAD.teamId, m: "1.2" } });
    expect(view).toMatchObject({ type: "modal", title: { text: "Approve this plan?" }, submit: { text: "Approve" }, close: { text: "Cancel" } });
    const [said, tick] = blocksOf(view) as [Record<string, unknown>, Record<string, unknown>];
    expect(textOf(said)).toContain("This plan leaves out:");
    expect(textOf(said)).toContain("Add the dashboard: not asked for in this repository.");
    expect(textOf(said)).toContain("Rename the table: it needs a migration.");
    expect(tick).toMatchObject({ type: "input", optional: false, element: { type: "checkboxes", options: [{ text: { text: "I accept that these parts are left out" }, value: "yes" }] } });
  });

  it("reads a ticked box as 'yes' and an unticked one as nothing, so the core is told only what the person did", () => {
    expect(valuesOfSubmission(submissionOf({}, [{ value: "yes" }]).view)).toEqual({ left_out_ack: "yes" });
    expect(valuesOfSubmission(submissionOf({}, []).view)).toEqual({});
  });

  it("opens at once on the press, asks the core to describe, and shows the list; the form is the plan's own digest's", async () => {
    const w = world(LEFT_OUT, "Approve this plan?", () => ({ status: "started" }));
    await taskActionPressHandler(w.deps).handle(press());
    expect(w.views.map((entry) => entry.id)).toEqual(["V0", "V0"]);
    const shown = w.views.at(-1)!.view;
    expect(shown).toMatchObject({ callback_id: TASK_ACTION_FORM, title: { text: "Approve this plan?" } });
    expect(textOf(shown)).toContain("Rename the table: it needs a migration.");
    expect(JSON.parse(String(shown["private_metadata"]))).toMatchObject({ a: "plan.approve", t: TASK, r: 4, d: DIGEST });
  });

  it("submit with the box ticked sends the approve WITH the acceptance for that exact digest, and the card says it was approved", async () => {
    const w = world(LEFT_OUT, "Approve this plan?", (values) => (values["left_out_ack"] === "yes" ? { status: "started" } : { status: "refused", code: "TASK_ACTION_NEEDS_INPUT" as never, reason: "needs_input", writes: "none" }));
    await taskActionPressHandler(w.deps).handle(press());
    const answer = await taskActionSubmission(w.deps)(submissionOf(w.views.at(-1)!.view, [{ value: "yes" }]));
    expect(answer).toEqual({ response_action: "clear" });
    expect(w.performed).toEqual([{ values: { left_out_ack: "yes" }, binding: { revision: 4, digest: DIGEST } }]);
    expect(w.updated).toHaveLength(1);
  });

  it("UX lane I: approving through the box says the same thing in the thread as the one-click button: 'Approved by <person>, building now.'; a refusal or a repeat says nothing", async () => {
    const posted: string[] = [];
    const w = world(LEFT_OUT, "Approve this plan?", () => ({ status: "started" }));
    const deps: TaskActionPressDeps = { ...w.deps, post: async (message) => { posted.push(message.text); } };
    await taskActionPressHandler(deps).handle(press());
    expect(await taskActionSubmission(deps)(submissionOf(w.views.at(-1)!.view, [{ value: "yes" }]))).toEqual({ response_action: "clear" });
    expect(posted).toEqual(["Approved by <@U0OWNER0001>, building now."]);
    const refused = world(LEFT_OUT, "Approve this plan?", () => ({ status: "refused", code: "TASK_ACTION_STALE" as never, reason: "stale", writes: "none" }));
    const refusedDeps: TaskActionPressDeps = { ...refused.deps, post: async (message) => { posted.push(message.text); } };
    await taskActionPressHandler(refusedDeps).handle(press());
    await taskActionSubmission(refusedDeps)(submissionOf(refused.views.at(-1)!.view, [{ value: "yes" }]));
    expect(posted).toHaveLength(1);
  });

  it("an approve without the tick is not made: the core is not asked to perform it as accepted, and the form is shown again with its title", async () => {
    const w = world(LEFT_OUT, "Approve this plan?", (values) => (values["left_out_ack"] === "yes" ? { status: "started" } : { status: "refused", code: "TASK_ACTION_NEEDS_INPUT" as never, reason: "needs_input", writes: "none" }));
    await taskActionPressHandler(w.deps).handle(press());
    const answer = await taskActionSubmission(w.deps)(submissionOf(w.views.at(-1)!.view, undefined)) as { response_action: string; view: Record<string, unknown> };
    expect(w.performed.every((entry) => entry.values["left_out_ack"] === undefined)).toBe(true);
    expect(answer.response_action).toBe("update");
    expect(answer.view).toMatchObject({ title: { text: "Approve this plan?" } });
    expect(textOf(answer.view)).toContain("Fill in what is needed");
    expect(w.updated).toEqual([]);
  });

  it("a plan that changed since the card (a stale digest) is refused in plain words telling the person to use the latest message; nothing is approved", async () => {
    const w = world(LEFT_OUT, "Approve this plan?", () => ({ status: "refused", code: "TASK_ACTION_STALE" as never, reason: "stale", writes: "none" }));
    await taskActionPressHandler(w.deps).handle(press());
    const answer = await taskActionSubmission(w.deps)(submissionOf(w.views.at(-1)!.view, [{ value: "yes" }])) as { response_action: string; view: Record<string, unknown> };
    expect(answer.response_action).toBe("update");
    expect(textOf(answer.view)).toContain("This card is out of date. Use the latest message in this thread.");
    expect(w.updated).toEqual([]);
  });

  it("a stale digest is also refused while the box would open: the core answers a refusal instead of a form, so no list is shown for an old card", async () => {
    const views: Array<Record<string, unknown>> = [];
    const deps: TaskActionPressDeps = {
      ask: vi.fn(async () => ({ mode: "describe" as const, description: { status: "refused" as const, code: "TASK_ACTION_STALE" as never, reason: "stale" as const } })),
      isCoreTask: async () => true, openView: async (_t, view) => { views.push(view); return "V0"; }, updateView: async (_id, view) => { views.push(view); },
      respondEphemeral: async () => undefined, update: async () => undefined,
    };
    await taskActionPressHandler(deps).handle(press());
    expect(textOf(views.at(-1))).toContain("This card is out of date.");
    expect(textOf(views.at(-1))).not.toContain("Rename the table");
  });

  it("a plan that leaves nothing out keeps one-click Approve: no form, no list, the press goes straight to the core and the card says Done", async () => {
    const w = world({ fields: [] }, undefined, () => ({ status: "started" }));
    await taskActionPressHandler(w.deps).handle(press({ t: TASK, r: 4, d: DIGEST }));
    expect(w.views).toEqual([]);
    expect(w.performed).toEqual([{ values: {}, binding: { revision: 4, digest: DIGEST } }]);
    expect(w.updated).toHaveLength(1);
    const plain = taskActionModal({ label: "Approve", spec: { fields: [] }, context: { a: "plan.approve", t: TASK, r: 4, s: "T", h: "C", ts: "1.2", u: "U", w: "T", m: "1.2" } });
    expect(plain).toMatchObject({ title: { text: "Approve" } });
    expect(textOf(plain)).not.toContain("leaves out");
  });

  it("review: a submission by anyone other than the person who opened the box (or from another workspace) is dropped before the core is asked", async () => {
    const w = world(LEFT_OUT, "Approve this plan?", () => ({ status: "started" }));
    await taskActionPressHandler(w.deps).handle(press());
    const shown = w.views.at(-1)!.view;
    const calls = (w.deps.ask as ReturnType<typeof vi.fn>).mock.calls.length;
    for (const user of [{ id: "U0SOMEONE01", team_id: THREAD.teamId }, { id: "U0OWNER0001", team_id: "T0OTHER0001" }]) {
      expect(await taskActionSubmission(w.deps)({ ...submissionOf(shown, [{ value: "yes" }]), user })).toEqual({ response_action: "clear" });
    }
    expect((w.deps.ask as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
    expect(w.performed).toEqual([]);
    expect(w.updated).toEqual([]);
  });

  it("review: a double submit of the same box is one request (same request key, so the gate answers the second as a repeat) and the card is updated once", async () => {
    let made = 0;
    const w = world(LEFT_OUT, "Approve this plan?", () => (++made === 1 ? { status: "started" } : { status: "replayed" }));
    await taskActionPressHandler(w.deps).handle(press());
    const sent = submissionOf(w.views.at(-1)!.view, [{ value: "yes" }]);
    expect(await taskActionSubmission(w.deps)(sent)).toEqual({ response_action: "clear" });
    expect(await taskActionSubmission(w.deps)(sent)).toEqual({ response_action: "clear" });
    const keys = (w.deps.ask as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as { mode: string; requestKey?: string }).filter((call) => call.mode === "perform").map((call) => call.requestKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(w.updated).toHaveLength(1);
  });

  it("review: list lines are escaped for Slack's markup, so plan text cannot ping the channel or add a link", () => {
    const spec: InputSpec = { fields: [{ ...(LEFT_OUT.fields[0] as Extract<InputSpec["fields"][number], { kind: "choice" }>), lines: ["<!channel> <https://evil.test|click> & <@U0SOMEONE01>"] }] };
    const view = taskActionModal({ label: "Approve", title: "Approve this plan?", spec, context: { a: "plan.approve", t: TASK, r: 4, d: DIGEST, s: THREAD.teamId, h: THREAD.channelId, ts: THREAD.threadTs, u: "U0OWNER0001", w: THREAD.teamId, m: "1.2" } });
    const said = JSON.stringify(blocksOf(view)[0]);
    expect(said).not.toContain("<!channel>");
    expect(said).not.toContain("<https://");
    expect(said).not.toContain("<@U0");
    expect(said).toContain("&lt;!channel&gt;");
  });
});
