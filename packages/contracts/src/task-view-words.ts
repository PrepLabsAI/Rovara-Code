// ONE-PLAN 1210 (PLAN.md section 5.3): the words the task view adds to the words table (`task-words.ts`): what a headline says for a task that is over, how a stop opens, and the one sentence a reader who may not act is told.
// Fixed words, never task content. Code only: a surface draws the headline Code serves, it never words one. Pure data, browser-safe.

export const VIEW_WORDS = {
  /** What a task that is over says: merged, answered (no code change was needed) or closed by a person. */
  done: { merged: "Merged. This task is complete.", answered: "Answered. No code change was needed.", closed: "Closed. Nothing more is needed." },
  /** A stop's headline is this, then its cause. */
  stoppedPrefix: "Stopped.",
  /** The line a reader who may not press the stop's button is told (the button stays, turned off, with this as its reason). */
  notYours: "Only the task owner or an admin can do this.",
  /** The label of the retry button a reader who may not act still sees (turned off). */
  retryLabel: "Retry",
  /** The label of the close button a reader who may not act still sees (turned off), for a stop whose only way on is to close the task and start again. */
  closeLabel: "Close the task",
  /** What the task's own owner is told when a stop has no button for them right now (the move is theirs, so it is never "only the owner can"). */
  notNow: "This can't be done from here right now.",
} as const;

/** The most characters a stop's cause carries (the typed stop's own limit). */
export const VIEW_STOP_CAUSE_MAX = 300;
