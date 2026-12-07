// The Ask card in a chat thread (owner decision 2026-12-06: ONE Ask card for web, Slack and Linear): the message that puts an open Ask (`openAskOf`) to the people in the thread the task was started from. It is the contract's own
// lines (`askCardLines`: lettered options, what each leads to, the recommended one and why, the risk label, who may answer, the link to the web), made one section for the chat. It draws nothing of its own and decides nothing:
// the "Answer" button is the task action registry's (`task.answer`, added by `withTaskActions`), a reply in the thread is `addChatThreadInput`'s, and both end in `answerTaskOnRequest`, which judges who may answer and audits a refusal.
import { askCardLines, type OpenAsk } from "@agentx/contracts";

/** The claim key and the event id of an Ask's notice: one per Ask and round, so an Ask is put to the thread once and the next round's is a new message. */
export const askNoticeKey = (ask: Pick<OpenAsk, "family" | "round">): string => `ask#${ask.family}:${String(ask.round)}`;
export const askNoticeEventId = (taskId: string, ask: Pick<OpenAsk, "family" | "round">): string => `ask_${taskId}_${ask.family}_${String(ask.round)}`;

/** Slack's own control characters, made plain: a model's question can never open a mention or a link. */
const safe = (line: string): string => line.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** The notice of an open Ask: the fallback text and one section holding the same lines (the heading in bold). */
export function askNotice(ask: OpenAsk, input: { taskUrl?: string | undefined } = {}): { text: string; blocks: unknown[] } {
  const lines = askCardLines(ask, input);
  const text = lines.join("\n");
  const [heading, ...rest] = lines.map(safe);
  return { text, blocks: [{ type: "section", text: { type: "mrkdwn", text: [`*${heading ?? ""}*`, ...rest].join("\n").slice(0, 2_900) } }] };
}
