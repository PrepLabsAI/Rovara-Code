// SLACK-UX-1208 review probes: the card now lives in the "Looking at this..." message, so its timestamp is the saved choice's `messageTs`. These pin that the timestamp is only where the card is
// shown, never what a press is bound to: a press is bound to its thread, its choice and its requester, so the same choice and message pressed from another thread or channel starts nothing. They also
// pin an edit Slack applied but answered with an error (a timeout): the fallback card and the edited line never both stay with live buttons.
import { describe, expect, it } from "vitest";
import { WORKFLOW_PATH_QUICK_ACTION, routedChoiceId, workflowChoiceKey, type SlackRequestMessage, type SlackThread } from "../../packages/contracts/src/index.js";
import { createChoiceOffer, routeSlackRequest, type RequestRoutingDependencies, type RoutingMessageEditor } from "../../packages/slack-service/src/request-routing.js";
import { createDynamoWorkflowChoiceStore, startChosenWorkflow, type SlackWorkflowStartInput } from "../../packages/broker/src/aws/slack-workflow-choice.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { StrictSlackWeb } from "../support/strict-slack.js";

const THREAD: SlackThread = { teamId: "T0BSHLLUGBD", channelId: "C0123456789", threadTs: "1695500000.000001" };
const REQUESTER = "U0123456789";
const message: SlackRequestMessage = { version: 1, eventId: "Ev0000001208", thread: THREAD, userId: REQUESTER, text: "Fix the login typo", receivedAt: "2026-12-08T12:00:00.000Z" };

function world(options: { updateAppliesThenThrows?: boolean } = {}) {
  const db = new FakeDynamoDb();
  const slack = new StrictSlackWeb({ briefLimit: 1_200 });
  const live = new Set<string>();
  const log = () => undefined;
  const post = async (thread: SlackThread, text: string, blocks?: unknown[]) => {
    const ts = slack.post({ channel: thread.channelId, threadTs: thread.threadTs, text, ...(blocks === undefined ? {} : { blocks }) }).ts;
    live.add(ts);
    return ts;
  };
  const update = async (thread: SlackThread, ts: string, text: string, blocks?: unknown[]) => {
    slack.update({ channel: thread.channelId, ts, text, blocks: blocks ?? [] });
    if (options.updateAppliesThenThrows === true) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
  };
  const editor: RoutingMessageEditor = { post: async (thread, text) => post(thread, text), update, remove: async (_thread, ts) => { live.delete(ts); } };
  const offer = createChoiceOffer({ documentClient: db, tableName: "threads", log, post, update });
  const deps: RequestRoutingDependencies = { editor, offer, notify: async (thread, text, blocks) => { await post(thread, text, blocks); }, finish: async () => undefined, log,
    route: async () => ({ kind: "small_change", outcome: "ok" }) };
  const store = createDynamoWorkflowChoiceStore({ documentClient: db, tableName: "threads" });
  /** The text and buttons each message still in the thread shows last. */
  const shown = () => [...live].map((ts) => {
    const last = [...slack.timeline].reverse().find((entry) => entry.ts === ts);
    const blocks = (last?.blocks ?? []) as Array<{ type: string; elements?: Array<{ action_id?: string }> }>;
    return { ts, buttons: blocks.filter((block) => block.type === "actions").flatMap((block) => (block.elements ?? []).map((element) => element.action_id ?? "")) };
  });
  return { db, slack, deps, store, shown };
}

describe("the card's message is not what a press is bound to", () => {
  it("the same choice and message pressed from another thread, channel or workspace starts nothing; the requester's own press starts once", async () => {
    const w = world();
    await routeSlackRequest(message, w.deps);
    const lookingTs = w.slack.posts[0]!.ts;
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ messageTs: lookingTs, userId: REQUESTER });
    const started: SlackWorkflowStartInput[] = [];
    const deps = { store: w.store, startWorkflow: async (input: SlackWorkflowStartInput) => { started.push(input); } };
    const choiceId = routedChoiceId(message.eventId);
    for (const thread of [{ ...THREAD, threadTs: lookingTs }, { ...THREAD, channelId: "C0999999999" }, { ...THREAD, teamId: "T0OTHERTEAM" }]) {
      expect(await startChosenWorkflow(deps, { thread, userId: REQUESTER, workflowPath: "QUICK", choiceId, messageTs: lookingTs })).toBe("none");
    }
    // Another choice ID on the right thread is not this card's.
    expect(await startChosenWorkflow(deps, { thread: THREAD, userId: REQUESTER, workflowPath: "QUICK", choiceId: routedChoiceId("Ev0000009999"), messageTs: lookingTs })).toBe("none");
    expect(started).toEqual([]);
    // A press naming some other message still edits the card the choice recorded, never the named one.
    const edits: Array<{ ts: string }> = [];
    const pressed = await startChosenWorkflow({ ...deps, updateQuestion: async (edit) => { edits.push(edit); } }, { thread: THREAD, userId: REQUESTER, workflowPath: "QUICK", choiceId, messageTs: "1695500999.000009" });
    expect(pressed).toBe("started");
    expect(started).toHaveLength(1);
    expect(edits.map((edit) => edit.ts)).toEqual([lookingTs]);
  });
});

describe("an edit Slack applied but answered with an error", () => {
  it("leaves exactly one message with live buttons, and the saved choice names that one", async () => {
    const w = world({ updateAppliesThenThrows: true });
    await routeSlackRequest(message, w.deps);
    const withButtons = w.shown().filter((entry) => entry.buttons.includes(WORKFLOW_PATH_QUICK_ACTION));
    expect(withButtons).toHaveLength(1);
    expect(w.db.get(workflowChoiceKey(THREAD).pk, "META")).toMatchObject({ messageTs: withButtons[0]!.ts });
  });
});
