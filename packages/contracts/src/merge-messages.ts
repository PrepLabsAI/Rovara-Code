// Merge-not-ready words (browser-safe): fixed texts a person reads when a pull request is not ready to merge, plus the few constants those texts are built from.
// This module has NO imports on purpose: `merge-ask.ts` (and so `task-view`) is part of the BROWSER contracts graph, and `rovara-code.ts` pulls in evidence, evals and node-only code. `rovara-code.ts` re-exports everything here.
// `tests/contract/contracts-web-entry.test.ts` and `tests/unit/merge-messages-browser-safe.test.ts` keep that true.

/** The reasons Rovara is not taking a draft pull request out of draft itself (`ReadyHoldSchema` in rovara-code.ts reads this list). */
export const READY_HOLD_REASONS = ["autonomy_suggest", "autonomy_unreadable", "autonomy_no_company", "head_not_rovara", "mark_ready_refused"] as const;
/** The shape of `ReadyHold` (rovara-code.ts), written out so this file needs no import. */
export type ReadyHoldWords = { reason: (typeof READY_HOLD_REASONS)[number]; detail?: string | undefined };

/**
 * TE-B2 (honest CI states): the CI states a person is told in words, never silently counted as a pass. `none`: nothing ever ran on the pull request and its head defines no workflows. `unreadable`: the checks could
 * not be read for a whole wait (a missing `checks: read`, or a list that fails). The words are shared by the task page, the milestones, the merge refusals and the pull request's first line (the evidence level
 * `no_ci` / `ci_not_readable` says the same, see `ciEvidenceLevel`).
 */
export const CI_STATE_WORDS = {
  none: "No CI on this repository",
  unreadable: "CI not readable",
  /** TE-B5: the base branch requires a check that no app has reported on this head, so it can never pass: the repository's settings name a check nothing runs. */
  required_missing: "A required check has not reported",
} as const;
/**
 * Why a settled `none` was read (owner 2026-12-27). Absent: the repository has no workflow files, so there is no CI at all ("No CI on this repository"). `nothing_ran`: the repository HAS workflow files (or they could not
 * be read) but a whole wait passed after the push and nothing reported on this pull request ("No CI ran on this pull request"): said of what happened, never of the repository, and never a CI pass. It is a stored fact beside
 * `ci`, not a seventh state, so a build that does not know it still reads `none` (an unknown enum value would make that build read no row at all).
 */
export const NO_CI_REASONS = ["nothing_ran"] as const;
export type NoCiReason = (typeof NO_CI_REASONS)[number];
/** The words for a settled `none`, true of the reason: the repository has no CI, or CI never ran on this pull request. */
export const CI_NOTHING_RAN_WORDS = "No CI ran on this pull request";
export const ciNoneWords = (reason?: NoCiReason): string => (reason === "nothing_ran" ? CI_NOTHING_RAN_WORDS : CI_STATE_WORDS.none);
/** MARK-READY (owner 2026-11-30): what is said wherever a pull request has no CI at all and Rovara took it (or keeps it) on its own checks: the task page, the timeline, the "Rovara" Check, the merge card. Starts with `CI_STATE_WORDS.none` (or, for `nothing_ran`, `CI_NOTHING_RAN_WORDS`: see `noCiOwnChecksWords`). */
export const NO_CI_OWN_CHECKS_WORDS = `${CI_STATE_WORDS.none}: only Rovara's own checks ran.`;
export const noCiOwnChecksWords = (reason?: NoCiReason): string => `${ciNoneWords(reason)}: only Rovara's own checks ran.`;
/**
 * What a task's headline adds where a pull request has no CI (the whole aside, then shorter ones for a headline with no room for it): the repository has none, or nothing ran on this pull request (`nothing_ran`). Every builder of the
 * headline adds one of these with `withNoCiAside`, and the merge ask, which writes the headline anew, carries over the one it finds (`noCiAsideKindOf`).
 */
const NO_CI_ASIDES: Readonly<Record<"no_ci" | NoCiReason, readonly string[]>> = {
  no_ci: ["No CI in this repo · Rovara's checks only", "No CI in this repo"],
  nothing_ran: [`${CI_NOTHING_RAN_WORDS} · Rovara's checks only`, CI_NOTHING_RAN_WORDS, "No CI ran"],
};
export type NoCiAsideKind = keyof typeof NO_CI_ASIDES;
/** The headline with the aside, added whole or not at all: a cut one reads "Rovara's..." with the rest gone. The longest aside that fits `max` characters; the words alone where none does. */
export const withNoCiAside = (words: string, kind: NoCiAsideKind, max: number): string => NO_CI_ASIDES[kind].map((aside) => `${words}${words === "" ? "" : " "}${aside}.`).find((whole) => [...whole].length <= max) ?? words;
/** Which aside a headline ends with; undefined for one with none. */
export const noCiAsideKindOf = (headline: string): NoCiAsideKind | undefined => (["no_ci", "nothing_ran"] as const).find((kind) => NO_CI_ASIDES[kind].some((aside) => headline.endsWith(`${aside}.`)));
/** The one line an open pull request's description carries once a whole wait passed and nothing ran on it (owner 2026-12-27). */
export const PULL_REQUEST_NO_CI_RAN_LINE = noCiOwnChecksWords("nothing_ran");
/** Where an admin sees and changes the company's maximum autonomy (the agent guardrails' `maxAutonomy`): the card on the company Settings page. */
export const MAY_DO_WHERE = "Admin, then Settings, What Rovara may do";

/** The exact texts of `MERGE_NOT_READY` (409). Words for a person: nothing here carries a title, a comment or a log. */
export const MERGE_NOT_READY_MESSAGES = {
  needsOtherApproval: (requester: string): string => `This pull request needs an approval from someone other than ${requester}.`,
  needsWriteApproval: (repository: string): string => `This pull request needs an approval on GitHub from someone who can write to ${repository}.`,
  linkGithub: "Link your GitHub account so Rovara can tell your approval from a reviewer's.",
  /** Nobody owns the task now (its creator left the company and no one holds it), so an approval cannot be told from the owner's. Stable: the hosted merge says it for exactly that case. */
  noOwner: "This task has no owner right now, so Rovara can't tell an approval from the owner's. Someone has to take over the task on its People page first.",
  presserApproved: "You approved this pull request, so someone else must press Merge.",
  checks: "Checks haven't passed on the latest code.",
  conflicted: (base: string): string => `The branch conflicts with ${base}. I'm resolving it.`,
  baseChanged: (branch: string): string => `The pull request's base changed to ${branch}. Change it back or close the task.`,
  draft: "The pull request is still a draft.",
  /** MARK-READY: a draft that has no CI to wait for. Rovara takes it out of draft itself once its own checks and reviews pass (not at autonomy "suggest", not while a hold applies); until then, or for good, a person may mark it ready on GitHub. */
  draftNoCi: `${NO_CI_OWN_CHECKS_WORDS} The pull request is still a draft: Rovara marks it ready once its own checks and reviews pass, or you can mark it ready on GitHub.`,
  /** The same, where the repository has workflow files but nothing ran on this pull request (`nothing_ran`). */
  draftNoCiRan: `${noCiOwnChecksWords("nothing_ran")} The pull request is still a draft: Rovara marks it ready once its own checks and reviews pass, or you can mark it ready on GitHub.`,
  /**
   * G1204-168: why a draft is a draft, in words that say what is true and what to do next (the pull request always opens as a draft, since a person merges; Rovara marks it ready itself once its own conditions hold). Each says
   * the person may mark it ready for review yourself (that never merges it). Said instead of "The pull request is still a draft." where the tracking facts tell which of these it is.
   */
  draftSettling: "The pull request is a draft while Rovara checks whether this repository has CI to wait for (it looks for a few minutes after its push). Rovara marks it ready itself once that is settled, or you can mark it ready for review yourself.",
  draftChecksRunning: "The pull request is a draft while the repository's checks run. Rovara marks it ready once they pass, or you can mark it ready for review yourself.",
  draftChecksFailing: "Checks are failing on the pull request, so it stays a draft while Rovara works on them. Once they pass Rovara marks it ready.",
  draftOwnChecks: "The pull request is a draft until Rovara has marked it ready: it does so once its own checks and reviews have passed on the latest code. You can mark it ready for review yourself if you have looked at it.",
  /** MARK-READY: a draft Rovara would take out of draft but a known reason holds (recorded on the tracking item). Said instead of the general words above, which stay for a draft nothing holds yet. */
  readyHeld: (hold: ReadyHoldWords): string => {
    switch (hold.reason) {
      case "autonomy_suggest": return `Rovara can't mark the pull request ready: what Rovara may do is set to Suggest only, so it only proposes. A company admin can change that under ${MAY_DO_WHERE}. You can also mark it ready on GitHub.`;
      case "autonomy_unreadable": return `Rovara can't mark the pull request ready: it couldn't read what Rovara may do (${MAY_DO_WHERE}) just now. It will try again, or you can mark it ready on GitHub.`;
      case "autonomy_no_company": return "Rovara can't mark the pull request ready: this task isn't tied to a company on this install, so Rovara can't tell how much it may do on its own. Trying again won't change that, but you can mark it ready on GitHub.";
      case "head_not_rovara": return "Rovara can't mark the pull request ready: the latest commit on its branch isn't one Rovara recorded pushing. You can mark it ready on GitHub.";
      case "mark_ready_refused": return `Rovara tried to mark the pull request ready but GitHub refused: ${hold.detail ?? "it did not say why"}. You can mark it ready on GitHub.`;
    }
  },
  /** MARK-READY: a ready pull request with no CI, where Merge needs a CI pass (the hosted Merge button): say what is true instead of "Checks haven't passed". */
  noCi: `${CI_STATE_WORDS.none}, and Rovara's own checks and reviews haven't all passed on the latest code, so Rovara can't merge it.`,
  /** A person pushed after Rovara's checks and reviews ran: they did not run on this code. */
  noCiNewHead: `${CI_STATE_WORDS.none}, and Rovara's own checks and reviews did not run on the latest code (someone pushed after they ran). Send it back to Rovara to check it again, or merge it on GitHub.`,
  /** `nothing_ran`: the same two refusals for a repository that has workflow files none of which ran on this pull request. */
  noCiRan: `${CI_NOTHING_RAN_WORDS}, and Rovara's own checks and reviews haven't all passed on the latest code, so Rovara can't merge it.`,
  noCiNewHeadRan: `${CI_NOTHING_RAN_WORDS}, and Rovara's own checks and reviews did not run on the latest code (someone pushed after they ran). Send it back to Rovara to check it again, or merge it on GitHub.`,
  /** TE-B2: the checks could not be read for a whole wait. Rovara always reads CI before merging (there is no setting to skip it), so the two ways out are a Checks grant on the GitHub app, or merging on GitHub. Cloud adds the link. */
  ciNotReadable: "Rovara can't read this repo's CI results. Ask a GitHub org owner to give the Rovara app 'Checks' access, or merge this pull request on GitHub.",
  /** TE-B5: a required check has not reported. */
  requiredMissing: `${CI_STATE_WORDS.required_missing}: the base branch requires a check that nothing has run on this code. Add it, or ask an admin to take it off the branch's required list.`,
  notOpen: "The pull request isn't open.",
  changing: "I'm still changing this pull request.",
  /** The review of the pull request's comments is done and the owner has not decided yet: nothing is being changed. */
  waitingForDecision: "Waiting for your decision on the review feedback.",
  repository: (repository: string, reason: string): string => `${repository}'s pull request isn't ready yet: ${reason}`,
  // Not in the plan's list; the plan has no word for these states.
  changesRequested: "A reviewer asked for changes on this pull request.",
  staleApproval: "The approval was for earlier code. This pull request needs a new approval.",
  behind: (base: string): string => `The branch is behind ${base}, and GitHub needs it up to date. I'm bringing it up to date; press Merge again when that is done.`,
  /** A branch that is behind a base GitHub needs it up to date with, on a task whose changes need browser or API checks: Rovara does not merge the base in for it (the merged code could not be checked again), so the person does. */
  behindByHand: (base: string): string => `The branch is behind ${base}, and GitHub needs it up to date. This task's changes need browser or API checks, so I won't merge the base in myself: update the branch on GitHub, then press Merge again, or send the task back.`,
  /** The base branch was merged into the pull request: the merged code is a new candidate that needs its checks and reviews again before the task waits for the merge. */
  baseMerged: "The base branch was merged into this pull request, so the merged code needs its checks and reviews again before it can be merged.",
  taskClosed: "This task is closed.",
  presserLostRight: "You can no longer merge this task, so nothing was merged.",
  notTrackedYet: "Rovara is still loading this pull request from GitHub, so it can't check it yet. Try again in a minute.",
  /** GitHub's own branch rule holds the pull request (beta trial 4: Merge answered "That isn't available" for a pull request GitHub blocked on a required review). Plain words, never a way around it: a person gets it approved on GitHub. */
  hostNeedsReview: "GitHub needs an approving review before this can merge. Rovara never works around GitHub's rules, so get it approved on GitHub.",
  hostBlocked: "GitHub is holding this pull request with a branch rule, so it can't merge yet. Rovara never works around GitHub's rules: open the pull request to see what it needs.",
  notMerged: (repository: string, reason: string): string => `${repository} didn't merge: ${reason}. Check it on GitHub, then press Merge again.`,
  /** An approval a press already used and did not give back (that press may have merged, or its outcome is unknown): say what happened and what to do. */
  approvalUsed: "An earlier press already used this approval, and it may have merged. Check the pull request on GitHub; if it is not merged, approve it again and press Merge.",
  changedAfterConfirm: "The pull request changed after you confirmed. Check it and press Merge again.",
  halfMerged: (merged: string, failed: string, reason: string): string => `${merged} merged, but ${failed} didn't: ${reason}. Merge it on GitHub or press Merge again.`,
  /** Where the repository has a CODEOWNERS file that covers changed paths, a code owner has to approve (owner decision 2026-10-27). `owners` are the logins and teams, as the file names them. */
  needsCodeOwner: (owners: string): string => `A code owner has to approve the files this pull request changes (${owners}).`,
  codeOwnersUnreadable: "Rovara couldn't read this repository's code owners, so it can't tell whether a code owner approved. Try again in a minute.",
  riskChanged: (level: "low" | "medium" | "high"): string => `The risk of this pull request is now ${level}. Check it and press Merge again.`,
} as const;
