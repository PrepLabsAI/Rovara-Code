// UX lane I (1211): what a person is told when they reply or comment while a plan waits for review. The reply is saved as a note for the next step, and it does NOT change the plan: the plan changes only through
// Ask for changes on the Rovara page. One sentence for Slack and Linear, so the two never say different things. Constants only (the Slack ingress reads it apart from the broker).

/** A plain https address, or nothing: a link in these words is never anything else. */
const pageOf = (url: string | undefined): string | undefined => (url !== undefined && url.length <= 400 && /^https:\/\/[^\s<>|]+$/u.test(url) ? url : undefined);

/** "Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page: <link>". */
export function planNoteSavedWords(url?: string  ): string {
  const link = pageOf(url);
  return `Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page${link === undefined ? "." : `: ${link}`}`;
}

/** "Approve on the Rovara page: <link>": Linear cannot approve a plan, so its card and its session say where. */
export const approveOnPageWords = (url?: string  ): string => {
  const link = pageOf(url);
  return `Approve on the Rovara page${link === undefined ? "." : `: ${link}`}`;
};

/** UX lane PR-ASK (1212): what a person is told when they ask for changes on a task whose pull request waits. Rovara reviews the ask first and the owner confirms what to change (the PR feedback round), so it never promises the change. */
export const CHANGES_ASKED_WORDS = "Rovara will read it and ask you to confirm the changes.";
/** The same in a chat (Slack, Linear), where nothing else says it was sent: the web page's echo reads the same ("Sent. " and the message's `detail`). */
export const CHANGES_SENT_WORDS = `Sent. ${CHANGES_ASKED_WORDS}`;
/** The same, when the review limit of the PR feedback round is used (`WORKFLOW_FEEDBACK_AUTO_REVIEW_ROUNDS_MAX`): the ask is refused in words, never dropped. */
export const REVIEW_LIMIT_WORDS = "Rovara has already reviewed changes on this pull request as many times as it starts on its own. Change it on GitHub, or merge it as it is.";

/**
 * A typed "approve" or "reject" in a plan's thread: a typed reply decides nothing in a chat, so it is told exactly where the decision is made. The Rovara page always decides, so it comes first, with its link; the plan message's Approve button is
 * named only as "when it shows one" (a plan that needs a reason, an acceptance or a higher limit has no Approve button in the chat, only a link: beta 2026-12-15 read "use the buttons" on a message that showed none).
 */
export function decisionTypedWords(url?: string): string {
  const link = pageOf(url);
  return `Nothing was approved or rejected: a typed reply does not decide a plan. ${link === undefined ? "Decide on the Rovara page" : `Decide on the Rovara page: ${link}`} (or press Approve on the plan message in this thread, when it shows that button).`;
}

/**
 * A typed "approve" or "reject" from the task's owner while NO plan waits (beta 2026-12-15: on a queued task the word got no answer at all): nothing was decided, and the person is told why (the task still waits in line to start, or no plan waits
 * for a decision now) and where the plan will be decided once it is ready, with the task's page.
 */
export function decisionNoneWords(url?: string, queued = false): string {
  const link = pageOf(url);
  const why = queued ? "this task is still waiting in line to start, so there is no plan to approve yet" : "no plan is waiting for a decision in this task right now";
  return `Nothing was approved or rejected: ${why}. When a plan is ready it is posted in this thread, and you decide it on the Rovara page${link === undefined ? "." : `: ${link}`}`;
}

/** Whether a reply is only a decision word ("approve", "approved", "reject", with at most "it", "this" or "please" after it). */
export const isDecisionWord = (text: string): boolean => /^\s*(?:approved?|reject(?:ed)?)(?:\s+(?:it|this|the plan|please))?\s*[.!]*\s*$/iu.test(text);
