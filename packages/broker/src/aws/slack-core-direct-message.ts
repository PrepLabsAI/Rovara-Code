// A direct message to Rovara in Slack (the `message.im` event), for a task the core owns (`CoreTaskEntry.directMessage`, core-host/chat-direct-message.ts). The ingress has already judged what it can alone (the signature, the speaker is a person and
// not Rovara's own bot, an edit or a deletion or any other subtype is not read, the Slack account is a linked member of the workspace's company); this asks the core, as that linked person, and the core judges the rest: which task it is
// about (a reply in a task card's thread in that direct message, or the person's only running task), and whether the person may message it (the owner rule of every message). A refusal is an answer, never a throw; a throw means nothing was
// saved and Slack sends it again. `words` are fixed sentences for the ingress to say in the direct message: nothing in them comes from the message.
import { SLACK_CHANNEL } from "@agentx/contracts";
import type { CoreEntryCaller, CoreTaskEntry } from "./engine-boundary.js";
import type { ThreadInputNotice } from "./slack-thread-input-words.js";

/** What the broker answers the ingress for a direct message: the outcome the ingress already reads for a thread reply, the notice code for a refusal or a save, or fixed `words` when no task was chosen. */
export interface SlackDirectMessageAnswer {
  outcome: "captured" | "duplicate" | "refused" | "small_talk" | "words";
  notice?: ThreadInputNotice;
  words?: string;
}

/** Said when this deployment cannot take a direct message (no core entry, or none that reads one). Fixed words. */
export const DIRECT_MESSAGES_UNAVAILABLE_WORDS = "I can't take direct messages here yet. Open the task in Rovara to message it.";

export interface CoreDirectMessageInput {
  teamId: string;
  channelId: string;
  userId: string;
  /** The message's own time (its id in Slack). */
  messageTs: string;
  /** The thread it was typed in, when it is a reply. */
  threadTs?: string | undefined;
  text: string;
  /** The company the workspace belongs to. Throws, or answers nothing, when it belongs to none. */
  companyOf: () => Promise<string | undefined>;
  /** The Slack person's linked Rovara person (throws for one who is not linked). */
  caller: () => Promise<{ developerId: string; sessionId: string; name: string }>;
}

export async function coreDirectMessage(entry: CoreTaskEntry | undefined, input: CoreDirectMessageInput): Promise<SlackDirectMessageAnswer> {
  if (entry?.directMessage === undefined) return { outcome: "words", words: DIRECT_MESSAGES_UNAVAILABLE_WORDS };
  let company: string | undefined;
  try { company = await input.companyOf(); } catch { company = undefined; }
  if (company === undefined) return { outcome: "refused", notice: "not_allowed" };
  let caller: CoreEntryCaller;
  try {
    const linked = await input.caller();
    caller = { developerId: linked.developerId, sessionId: linked.sessionId, name: linked.name };
  } catch { return { outcome: "refused", notice: "not_allowed" }; }
  const inThread = input.threadTs !== undefined && input.threadTs !== input.messageTs;
  const result = await entry.directMessage(caller, {
    conversation: { channel: SLACK_CHANNEL, tenant: input.teamId, space: input.channelId, thread: inThread ? input.threadTs! : input.messageTs },
    actor: { channel: SLACK_CHANNEL, tenant: input.teamId, userId: input.userId },
    messageId: input.messageTs, text: input.text, inThread,
  });
  if (result.outcome === "words") return { outcome: "words", words: result.words };
  return { outcome: result.result.outcome, ...("notice" in result.result ? { notice: result.result.notice } : {}) };
}
