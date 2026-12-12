// L4-U5d: the words said privately to the person who replied in a Slack thread whose task the core owns (`core-host/chat-thread-input.ts`). Fixed: nothing in them comes from the reply, the task or a model.
// Kept in a file of its own (constants only) so the ingress, which runs apart from the broker, can read them without loading it. The broker answers a CODE (`ThreadInputNotice`); the ingress maps it to these words.

import { CHANGES_ASKED_WORDS, REVIEW_LIMIT_WORDS, planNoteSavedWords } from "../core/notifier/plan-note-words.js";

/** The words of a notice; the plan-note one carries the task's page when the broker named it (a plain https address, checked again here). */
export function threadInputWordsOf(notice: ThreadInputNotice, link?: unknown): string {
  return notice === "plan_note_saved" ? planNoteSavedWords(typeof link === "string" ? link : undefined) : THREAD_INPUT_WORDS[notice];
}

/** What the broker says happened to a reply in a core task's thread, besides `captured`, `duplicate`, `refused` and `small_talk`. Only these are read; anything else is not a notice. */
export const THREAD_INPUT_NOTICES = ["answers_saved", "plan_note_saved", "note_saved", "changes_asked", "not_allowed", "answers_unclear", "rate_limited", "review_limit", "not_saved", "already_started", "pull_request_open"] as const;
export type ThreadInputNotice = typeof THREAD_INPUT_NOTICES[number];

export const THREAD_INPUT_WORDS: Readonly<Record<ThreadInputNotice, string>> = {
  answers_saved: "Thanks. I gave your answers to the task, and it is planning again.",
  plan_note_saved: planNoteSavedWords(),
  note_saved: "Saved for the next step.",
  changes_asked: CHANGES_ASKED_WORDS,
  not_allowed: "Only the person who owns this task can add to it from Slack. Ask them, or open the task page.",
  answers_unclear: "This task is waiting for answers. Reply with one numbered line for each question, like `1. a` or `2. your own words`, or say `your call`. You can also answer on the task page.",
  rate_limited: "You have sent a lot of messages to this task in the last hour. Wait a little, then try again.",
  review_limit: REVIEW_LIMIT_WORDS,
  not_saved: "I couldn't save this reply for the task. It may be closed, or it already has as many replies as I keep.",
  already_started: "Already started.",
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
