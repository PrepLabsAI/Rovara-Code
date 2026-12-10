// How a task's pull request is told to people while it opens. Rovara always opens it as a draft (a person merges), and then marks it ready for review itself once its checks settle
// (docs/pull-requests.md, MARK-READY and G1204-168), or a person does where the project's autonomy is "suggest" or a hold applies. So "opening a draft pull request" was only true for the first
// minutes: the pull request people find on GitHub is usually ready for review. Every surface that says how a pull request opens says it with these words.

/** Said after "Opening a pull request.": what its state is at first and when that changes. */
export const PULL_REQUEST_STARTS_AS_DRAFT_WORDS = "It starts as a draft. Rovara marks it ready for review once its checks pass; the task page says why if it stays a draft.";

/** The same, as the second half of a sentence that says the pull request is open (the link comes first). */
export const PULL_REQUEST_READY_LATER_WORDS = "It starts as a draft. Rovara marks it ready for review once its checks pass; the task page says why if it stays a draft. Review it and merge it on GitHub.";
