// UX lane I (1211): what a person is told when they reply or comment while a plan waits for review. The reply is saved as a note for the next step, and it does NOT change the plan: the plan changes only through
// Ask for changes on the Rovara page. One sentence for Slack and Linear, so the two never say different things. Constants only (the Slack ingress reads it apart from the broker).

import type { PlanCardKind } from "@agentx/contracts";

/** A plain https address, or nothing: a link in these words is never anything else. */
const pageOf = (url: string | undefined): string | undefined => (url !== undefined && url.length <= 400 && /^https:\/\/[^\s<>|]+$/u.test(url) ? url : undefined);

/** "Saved as a note. It doesn't change the plan; use Ask for changes on the Rovara page: <link>", with the step it was said at ("the requirements", "the design", "the plan"). */
export function planNoteSavedWords(url?: string, gate?: PlanCardKind): string {
  const link = pageOf(url);
  return `Saved as a note. It doesn't change ${gateWhat(gate)}; use Ask for changes on the Rovara page${link === undefined ? "." : `: ${link}`}`;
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
 * ONE table of what a typed "approve" or "reject" can be about (the step a task waits on for a decision). A Full task is decided three times (its requirements, its design, its coding plan); a Quick task once (its plan). `what` is the
 * words for the document in a sentence ("does not decide the design"); the page link is the same for all. The keys are the plan card's own kinds (`PlanCardKind`), so a new kind is a compile error here until it has its words.
 */
export const DECISION_GATE_WORDS: Readonly<Record<PlanCardKind, { what: string }>> = {
  requirements: { what: "the requirements" },
  design: { what: "the design" },
  plan: { what: "the plan" },
};
/** The step a typed decision word was said at, or undefined for anything that is not one of the table's keys (a value read from another process is checked, never trusted). */
export const decisionGateOf = (value: unknown): PlanCardKind | undefined => (typeof value === "string" && Object.hasOwn(DECISION_GATE_WORDS, value) ? (value as PlanCardKind) : undefined);
/** "the plan" when the step is not known: the words a thread said before the table existed. */
const gateWhat = (gate: PlanCardKind | undefined): string => DECISION_GATE_WORDS[gate ?? "plan"].what;

/**
 * A typed "approve" or "reject" at a document gate: a typed reply decides nothing in a chat, so it is told exactly where the decision is made, by the gate it was said at (requirements, design or plan; a Quick task has only the plan).
 * The Rovara page always decides, so it is named with its link. No button is named: whether a message shows one depends on the document (a high risk plan, one that needs an acceptance or a higher limit, has none in the chat), and the
 * words must not promise one that is not there (beta 2026-12-15 read "use the buttons" on a message that showed none).
 */
export function decisionTypedWords(url?: string, gate?: PlanCardKind): string {
  const link = pageOf(url);
  return `Nothing was approved or rejected: a typed reply does not decide ${gateWhat(gate)}. ${link === undefined ? "Decide on the Rovara page." : `Decide on the Rovara page: ${link}`}`;
}

/**
 * A typed "approve" or "reject" from the task's owner while NO document waits (beta 2026-12-15: on a queued task the word got no answer at all): nothing was decided, and the person is told why (the task still waits in line to start, or
 * nothing is waiting for a decision now) and where a document will be decided once it is ready, with the task's page.
 */
export function decisionNoneWords(url?: string, queued = false): string {
  const link = pageOf(url);
  const why = queued ? "this task is still waiting in line to start, so there is nothing to approve yet" : "nothing is waiting for a decision in this task right now";
  return `Nothing was approved or rejected: ${why}. When the requirements, the design or the plan is ready it is posted in this thread, and you decide it on the Rovara page${link === undefined ? "." : `: ${link}`}`;
}

/** Whether a reply is only a decision word ("approve", "approved", "reject", with at most "it", "this" or "please" after it). */
export const isDecisionWord = (text: string): boolean => /^\s*(?:approved?|reject(?:ed)?)(?:\s+(?:it|this|the plan|please))?\s*[.!]*\s*$/iu.test(text);
