// SLACK-ADAPTER-ACK-1208: the routing of a plain @mention on the hosted path (Slack through the channel API, which beta and prod run), wired to the built-in Slack adapter's commands. The adapter can post a
// message and answer its timestamp (`post_message`) and edit it (`update_message`), so this path says "Looking at this..." at once and edits that same message into the card, the answer or the notice,
// exactly as Slack's own queue does (request-routing.ts). The adapter has no delete command: a line that was not edited into anything is edited into a short fixed notice instead of being taken away.
import type { SlackThread } from "@agentx/contracts";
import { createChoiceOffer, type RequestRoutingDependencies, type RoutingMessageEditor } from "./request-routing.js";
import { createAnswerDoor, type AnswerChoices, type AnswerDoor, type AnswerDoorApi } from "./slack-answer-door.js";
import type { SlackAdapterClient } from "./slack-adapter-client.js";
import type { ServiceLog } from "./processor.js";

/** What a "Looking at this..." line is edited into when nothing else was said in it (the reply is in another message of the thread). The adapter cannot delete a message. */
export const ROUTE_LOOKING_DONE_TEXT = "Looked at this. See the reply in this thread.";

/** The "Looking at this..." message on the adapter: posted and edited by its commands; `remove` edits it into the fixed notice, since the adapter cannot delete. */
export function adapterRoutingEditor(client: Pick<SlackAdapterClient, "post" | "update">): RoutingMessageEditor {
  return {
    post: (thread, text) => client.post(thread, text),
    update: (thread, ts, text, blocks) => client.update(thread, ts, text, blocks),
    // As a section block, so the edit replaces any blocks the message already shows (an edit Slack applied but answered with an error may have made it a card): chat.update keeps blocks it is not given.
    remove: (thread, ts) => client.update(thread, ts, ROUTE_LOOKING_DONE_TEXT, [{ type: "section", text: { type: "mrkdwn", text: ROUTE_LOOKING_DONE_TEXT } }]),
  };
}

export interface AdapterRoutingWiring {
  client: SlackAdapterClient;
  documentClient: { send(command: unknown): Promise<unknown> };
  tableName: string;
  api(message: { thread: SlackThread; userId: string }): AnswerDoorApi;
  choices: AnswerChoices;
  log: ServiceLog;
}

/**
 * The answer door for the adapter path: it posts and edits through the adapter, so it edits the answer into the routing's "Looking at this..." line (and, for a request the router did not
 * acknowledge, posts its own "Looking..." line when an answer takes more than a moment, as on Slack's own queue).
 */
export function adapterAnswerDoor(wiring: Pick<AdapterRoutingWiring, "client" | "api" | "choices" | "log">): AnswerDoor {
  const editor = adapterRoutingEditor(wiring.client);
  return createAnswerDoor({
    api: wiring.api,
    post: (thread, text, blocks) => wiring.client.post(thread, text, blocks),
    update: (thread, ts, text, blocks) => wiring.client.update(thread, ts, text, blocks),
    remove: (thread, ts) => editor.remove(thread, ts),
    choices: wiring.choices,
    log: wiring.log,
  });
}

/** What a routed request needs on the adapter path, other than its classifier and its finish: the editor says "Looking at this..." at once, and the card, the answer and the notices are edited into it. */
export function adapterRoutingDependencies(wiring: AdapterRoutingWiring): Required<Pick<RequestRoutingDependencies, "editor" | "offer" | "notify" | "justAnswer">> {
  return {
    editor: adapterRoutingEditor(wiring.client),
    offer: createChoiceOffer({
      documentClient: wiring.documentClient, tableName: wiring.tableName, log: wiring.log,
      post: (thread, text, blocks) => wiring.client.post(thread, text, blocks),
      update: (thread, ts, text, blocks) => wiring.client.update(thread, ts, text, blocks),
    }),
    notify: async (thread, text, blocks) => { await wiring.client.post(thread, text, blocks); },
    justAnswer: adapterAnswerDoor(wiring),
  };
}
