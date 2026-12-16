// L4-U5d: the words said to the person who replied in a Slack thread whose task the core owns (`core-host/chat-thread-input.ts`): privately, except the typed-decision and answers-taken words, which the thread sees (`slack-ingress.ts`). Fixed: nothing in them comes from the reply, the task or a model.
// Kept in a file of its own (constants only) so the ingress, which runs apart from the broker, can read them without loading it. The broker answers a CODE (`ThreadInputNotice`); the ingress maps it to these words.

import { CHANGES_SENT_WORDS, REVIEW_LIMIT_WORDS, decisionGateOf, decisionNoneWords, decisionTypedWords, planNoteSavedWords } from "../core/notifier/plan-note-words.js";

/** The words of a notice; the plan-note and decision ones carry the task's page when the broker named it (a plain https address, checked again here). */
export function threadInputWordsOf(notice: ThreadInputNotice, link?: unknown, gate?: unknown): string {
  const page = typeof link === "string" ? link : undefined;
  if (notice === "decision_none" || notice === "decision_queued") return decisionNoneWords(page, notice === "decision_queued");
  return notice === "plan_note_saved" ? planNoteSavedWords(page, decisionGateOf(gate)) : notice === "decision_typed" ? decisionTypedWords(page, decisionGateOf(gate)) : THREAD_INPUT_WORDS[notice];
}

/** What the broker says happened to a reply in a core task's thread, besides `captured`, `duplicate`, `refused` and `small_talk`. Only these are read; anything else is not a notice. */
export const THREAD_INPUT_NOTICES = ["answers_saved", "plan_note_saved", "decision_typed", "decision_none", "decision_queued", "note_saved", "changes_asked", "not_allowed", "answers_unclear", "rate_limited", "review_limit", "not_saved", "already_started", "pull_request_open", "mention_to_answer", "task_closed", "status_answer"] as const;
export type ThreadInputNotice = typeof THREAD_INPUT_NOTICES[number];

export const THREAD_INPUT_WORDS: Readonly<Record<ThreadInputNotice, string>> = {
  answers_saved: "Thanks. I gave your answers to the task, and it is planning again.",
  plan_note_saved: planNoteSavedWords(),
  decision_typed: decisionTypedWords(),
  // A typed decision word from the task's owner while no plan waits (beta 2026-12-15: on a queued task it got no answer at all): nothing was decided, and where the plan will be decided.
  decision_none: decisionNoneWords(),
  decision_queued: decisionNoneWords(undefined, true),
  note_saved: "Saved for the next step.",
  changes_asked: CHANGES_SENT_WORDS,
  not_allowed: "Only the person who owns this task can add to it from Slack. Ask them, or open the task page.",
  answers_unclear: "This task is waiting for answers. Reply with one numbered line for each question, like `1. a` or `2. your own words`, or say `your call`. You can also answer on the task page.",
  rate_limited: "You have sent a lot of messages to this task in the last hour. Wait a little, then try again.",
  review_limit: REVIEW_LIMIT_WORDS,
  not_saved: "I couldn't save this reply for the task. It may be closed, or it already has as many replies as I keep.",
  already_started: "Already started.",
  // A plain reply while the task waits for answers: said once per thread (a person talking in the thread must not answer for the task by accident).
  mention_to_answer: "This task is waiting for answers. Mention @Rovara in this thread to answer, or answer on the task page.",
  // The task is closed (ended): said plainly instead of "couldn't save".
  task_closed: "This task is closed. Start a new request to continue.",
  // "@Rovara what's the status?": the broker says the status line (fixed words from the task's state); this is the fallback where it sent none.
  status_answer: "Rovara is working on this task. Open the task page for where it stands.",
  // The task's pull request is open and nothing is running: the website's words (`TASK_MESSAGE_WORDS.pullRequestOpen`), so Slack never says "closed or full" for it.
  pull_request_open: "The pull request is open and nothing is running, so Rovara has no next step to read a message. To ask for changes, comment on the pull request on GitHub: Rovara reads the comments and asks you which to fix.",
};

/**
 * SLACK-UX-1207: what a repeated Quick, Full, Start or Answer word hears once the choice is taken (told once an hour per thread and task, privately). The path is the one the task runs on, the link its page in the app; each only where known.
 * The link is a plain https address: anything else is left out, so a reply of the broker can never put markup or another kind of address into the notice.
 */
export function alreadyStartedWords(started: { path?: unknown; link?: unknown } | undefined): string {
  const path = started?.path === "QUICK" ? "Quick" : started?.path === "FULL" ? "Full" : undefined;
  const link = typeof started?.link === "string" && started.link.length <= 400 && /^https:\/\/[^\s<>|]+$/u.test(started.link) ? started.link : undefined;
  return `Already started${path === undefined ? "" : ` on ${path}`}.${link === undefined ? "" : ` Open the task: <${link}>`}`;
}

export const isThreadInputNotice = (value: unknown): value is ThreadInputNotice => typeof value === "string" && (THREAD_INPUT_NOTICES as readonly string[]).includes(value);
