// The words a ticket hears of a task that waits in its person's queue, or was stopped at the re-check instead. Everyone on the ticket reads them, so a stopped line never carries an amount.
import { QUEUED_PLAIN_WORDS } from "@agentx/contracts";
import { LIMIT_CHANGED_PLAIN, queueStoppedWithoutAmounts } from "../task-flow/task-queue-read.js";
import { inertTicketTitle, plainHttpsLink } from "./text.js";

/** The words a ticket hears of a task that waits in its person's queue and was not told why: the plain queued sentence (`QUEUED_PLAIN_WORDS`). A task whose answer said why is told that sentence instead ("Queued (2nd in line). ...", `queuedWords`). */
export const TICKET_QUEUED_WORDS = QUEUED_PLAIN_WORDS;
/** Whether a `started` milestone's text is a queued sentence: the plain one, or "Queued (2nd in line). ..." (the update handler writes these exact sentences, cleaned; any other text is the ordinary started line). */
export const isTicketQueuedWords = (text: string | undefined): boolean => text === TICKET_QUEUED_WORDS || (text !== undefined && /^Queued \(\d+(?:st|nd|rd|th) in line\)\. /u.test(text));
export const TICKET_QUEUE_STOPPED_PREFIX = "Didn't start";
/** The closing words of a "didn't start" post: that nothing was spent (not an amount, so safe for everyone), and where the rest is (the amounts are on the task's page, for the people who may see them). */
export const QUEUE_STOPPED_OPEN_TASK = "Nothing was spent. Open the task to see details.";
/** Code's reason a queued task was stopped, as a line may carry it: no control characters or markup, one space between words, at most 300 characters, no closing full stop. Undefined when nothing is left. */
export function cleanQueueReason(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  const clean = Array.from(reason.replace(/[\p{Cc}\p{Cf}<>@[\]`*_~#|!]/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 300).join("").replace(/[.\s]+$/u, "");
  return clean === "" ? undefined : clean;
}

/**
 * The words a shared place (a chat thread, a ticket) is told when a queued task did not start. Everyone in that place reads it, including people who may not see money, so it never carries an amount: the known limit
 * sentence is told without its two amounts, any other reason with an amount says only that a limit changed. The amounts stay on the task's page, for the viewers who may see them.
 */
export function queueStoppedSharedWords(reason: string | undefined): string {
  const plain = reason === undefined ? undefined : cleanQueueReason(queueStoppedWithoutAmounts(reason));
  const safe = plain !== undefined && /\$/u.test(plain) ? LIMIT_CHANGED_PLAIN : plain;
  return `${TICKET_QUEUE_STOPPED_PREFIX}${safe === undefined ? "" : `: ${safe}`}. ${QUEUE_STOPPED_OPEN_TASK}`;
}

/** The queue lines as the ticket reads them: Rovara's sentence (the reason is cleaned of markup and kept short), the task's title and, for a task that did not start, the link to its page. Everyone on the ticket reads it, so a stopped line never carries an amount. */
export function queueTicketText(queue: { kind: "queued" | "stopped"; text: string }, title: string, link: string | undefined): string {
  const text = queue.kind === "stopped" && queue.text.includes("$") ? queueStoppedSharedWords(LIMIT_CHANGED_PLAIN) : queue.text;
  const clean = Array.from(text.replace(/[\p{Cc}\p{Cf}<>@[\]`*_~#|!]/gu, " ").replace(/\s+/gu, " ").trim()).slice(0, 400).join("");
  const page = queue.kind === "stopped" && link !== undefined ? plainHttpsLink(link) : undefined;
  return `${clean}\n"${inertTicketTitle(title)}"${page === undefined ? "" : `\n${page}`}`;
}

/** The queue line of a queued task whose own words are not the queue sentences: its headline as the one queue sentence ("Queued." and the reason). */
export const QUEUED_WORDS_OF = (headline: string): string => (headline.trim() === "" ? TICKET_QUEUED_WORDS : headline);
