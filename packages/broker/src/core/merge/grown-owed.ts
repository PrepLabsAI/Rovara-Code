// TIER-GROWTH-MERGE: what a change that GREW after its plan still owes before it may merge, as ONE pure reader that the merge view, the press, the task's standing and the session summary all use, so they cannot disagree.
//
// A change whose diff rates above the level its plan was made at (`flow.grewAfterBuild`) may merge only once the code and security reviews of the higher level ran on the CURRENT head of its pull requests: the tier review
// record for that head (`recordTierReview`), written by the tier pass (`tier-checks.ts`) after it ran both reviews on that head. The normal flow's own review step does NOT stand in for it: it has no level of its own and ran
// before the head was known to have grown. A growth is sticky (the tier never goes down), so a send-back that shrinks the change does not lower the bar: the owed reviews are of the higher level, and the hold clears once
// they are on the record for the head, whatever its size. Nothing is derived that could go stale: the record is for a head, and a new head has none.
import { GROWTH_WORDS, type FlowQuickCheck, type MergeTrackingItem, type WorkflowFlow, type WorkflowSnapshot } from "@agentx/contracts";
import { higherLevel, tierReviewRecorded, type TierLevel } from "../decisions/change-tier.js";
import { boundCommits } from "./change-tier-read.js";

/** How many times a review that could not run is run on one head before only a new push runs it again (a spending-limit stop is not counted: it is run again, for free, until the limit lets it through). */
export const REVIEW_RUNS_MAX = 3;

/** The words a grown tier's review is recorded under for a head: `review level=standard head=<sha>`. */
export const reviewAttempt = (level: TierLevel, head: string): string => `review level=${level} head=${head}`;

/** What a review attempt that did not run says it was stopped by: `did not run (unavailable, cap)`. */
export const failureKindsOf = (detail: string): string[] => /did not run \(([^)]*)\)/u.exec(detail)?.[1]?.split(", ") ?? [];

/** The reviewer gave no answer (or no model fitted, or a limit stopped it): it is asked again by itself. */
const NO_ANSWER_KINDS: ReadonlySet<string> = new Set(["unavailable", "refused", "cap"]);
/**
 * OP 1229: the separate token of an attempt whose answer could not be read and can hold no must-fix (`GrownReviewResult.askAgain`), as `limit=` is: the failure kind stays `malformed`, so an older build reads the record as it always did. An
 * attempt without it (one that could hold a must-fix, or one recorded before the token) waits for a person.
 */
export const ASK_AGAIN_TOKEN = "ask=again";
/** Whether every review of this attempt that did not run is one Rovara asks again by itself (at most `REVIEW_RUNS_MAX` runs): it was not answered, or its answer could not be read and can hold no must-fix. */
export const askedAgainByItself = (detail: string): boolean => {
  const kinds = failureKindsOf(detail);
  return kinds.length > 0 && kinds.every((kind) => NO_ANSWER_KINDS.has(kind) || (kind === "malformed" && detail.includes(`; ${ASK_AGAIN_TOKEN}`)));
};

/**
 * Whose limit (or which spend stop) a review that did not run was stopped by, read from the attempt's detail (`... did not run (cap); runs=0; limit=day`). The failure KIND stays the one word `cap` for every one of them, as
 * it always was, so an older build that reads this record sees the same limit stop and re-runs it for free; `limit=` is a separate token an older build never looks at (the record's shape is unchanged). No token: the task's own.
 */
export type CapLimit = "task" | "project" | "day" | "spend_unknown" | "no_room" | "room_short";
const CAP_LIMITS: readonly string[] = ["task", "project", "day", "spend_unknown", "no_room", "room_short"];
export const capLimitOf = (detail: string): CapLimit => {
  const word = /\blimit=([a-z_]+)/u.exec(detail)?.[1] ?? "task";
  return (CAP_LIMITS.includes(word) ? word : "task") as CapLimit;
};

/** The pull requests that are still open, as the facts this reader needs of each. */
export type OpenHead = Pick<MergeTrackingItem, "repositoryId" | "number" | "headSha">;

/** The level a grown change owes the reviews of: the highest it reached. */
export const owedLevelOfFlow = (flow: WorkflowFlow | undefined): TierLevel | undefined => {
  const grew = flow?.grewAfterBuild;
  return grew === undefined ? undefined : higherLevel(grew.to, flow?.tier?.level ?? grew.to);
};
export const owedLevelOf = (workflow: WorkflowSnapshot | undefined): TierLevel | undefined => owedLevelOfFlow(workflow?.flow);

/**
 * A change that "grew" only because a document line is not plain prose (a command, a link, markup the docs route does not clear): every reason the tier holds is a document reason. It did not grow in size, so the person is
 * told what is in it, not that "this change grew". The reviews owed are the same; only the words differ.
 */
export const growthIsDocsOnly = (flow: WorkflowFlow | undefined): boolean => {
  const reasons = flow?.tier?.reasons ?? [];
  return reasons.length > 0 && reasons.every((reason) => DOCS_ONLY_REASONS.has(reason.code));
};
const DOCS_ONLY_REASONS: ReadonlySet<string> = new Set(["docs_not_plain", "docs_unread", "docs_include"]);

/** What the person reads and how the task stands while the reviews are owed. */
export interface GrowthOwed {
  level: TierLevel;
  /** `reviewing`: the reviews are being run (or will be). `needs_you`: they cannot run, or found something, so a person has to act. */
  state: "reviewing" | "needs_you";
  /** The fixed sentence (the one words table): what the merge view says and what the press refuses with. */
  words: string;
  /** The short reason a pill or a status line carries. */
  reason: string;
  next: string;
  /** The task's spending limit is what stopped them. */
  cap?: true;
  /** A person's Retry of the reviews can help here (they could not run, or the task's count of reviewer calls is used up): the move `task.retry-reviews` is offered. Never where they found problems, a limit or the model stopped them, or this version used its own calls. */
  retry?: true;
  /** The reviews could not run on this version and are asked again by themselves: the words say so and why (the state stays `reviewing`: nobody has to act yet). */
  couldNotRun?: true;
}

/** The step line of a task that owes these reviews (the session list and the attention card): running, could not run (asked again by itself), or needs a person. */
export const growthStepOf = (owed: Pick<GrowthOwed, "level" | "state" | "couldNotRun">): string =>
  owed.couldNotRun === true ? `The ${owed.level} reviews could not run; trying again` : owed.state === "reviewing" ? `Running the ${owed.level} reviews` : `The ${owed.level} reviews need you`;

const attemptsOn = (checks: readonly FlowQuickCheck[], head: string | undefined): FlowQuickCheck[] =>
  head === undefined ? [] : checks.filter((check) => /^(?:check )?review level=/u.test(check.detail ?? "") && (check.detail ?? "").includes(` head=${head}`));

/**
 * What a grown change still owes at its open pull requests' current heads, or undefined when nothing is owed (it never grew, or the higher level's reviews are on the record for these heads, written only by the tier pass). Read from the workflow and what merge tracking last read; it asks nothing of the code host.
 */
export function growthOwedOf(workflow: WorkflowSnapshot | undefined, items: ReadonlyArray<OpenHead & { state: MergeTrackingItem["state"] }>): GrowthOwed | undefined {
  const flow = workflow?.flow;
  const level = owedLevelOf(workflow);
  if (workflow === undefined || flow === undefined || level === undefined) return undefined;
  const open = items.filter((item) => item.state === "open");
  if (open.length === 0) return undefined;
  const head = boundCommits(open.map((item) => ({ repositoryId: item.repositoryId, headSha: item.headSha }))).headSha;
  if (tierReviewRecorded(flow, level, head)) return undefined;
  const docs = growthIsDocsOnly(flow);
  const reviewing: GrowthOwed = { level, state: "reviewing", words: docs ? GROWTH_WORDS.docsRunning(level) : GROWTH_WORDS.running(level), reason: docs ? GROWTH_WORDS.docsRunningReason(level) : GROWTH_WORDS.runningReason(level), next: GROWTH_WORDS.nextRunning };
  const latest = attemptsOn(flow.quickChecks ?? [], head).at(-1);
  return latest === undefined ? reviewing : afterAttempt(level, latest.detail ?? "", reviewing);
}

/** The words and next step of a review stopped by a limit or a spend that could not be read: each says its own cause. */
function capStuck(level: TierLevel, limit: CapLimit, stuck: (words: string, reason: string, next?: string, extra?: { cap?: true }) => GrowthOwed): GrowthOwed {
  const next = limit === "day" ? GROWTH_WORDS.nextDayLimit : limit === "project" ? GROWTH_WORDS.nextRaiseProjectLimit : limit === "spend_unknown" ? GROWTH_WORDS.nextSpendUnknown : GROWTH_WORDS.nextRaiseLimit;
  return stuck(GROWTH_WORDS.cap(level, limit), GROWTH_WORDS.short.cap(level, limit), next, { cap: true });
}

/** What the latest attempt on this head says: problems found, the limit, a review that cannot run, or an outage that is run again. */
function afterAttempt(level: TierLevel, detail: string, reviewing: GrowthOwed): GrowthOwed {
  // `words` is the full sentence (the merge view and the press); `reason` is the short one the headline, the pill and the status line carry beside the next step (the headline's room holds both: it was cut off mid-sentence).
  const stuck = (words: string, reason: string, next: string = GROWTH_WORDS.nextNeedsYou, extra: { cap?: true; retry?: true } = {}): GrowthOwed => ({ level, state: "needs_you", words, reason, next, ...extra });
  const kinds = failureKindsOf(detail);
  const mustFix = Number(/\b(\d+) must be fixed/u.exec(detail)?.[1] ?? "0");
  if (mustFix > 0) return stuck(GROWTH_WORDS.foundProblems(level), GROWTH_WORDS.short.foundProblems(level));
  if (kinds.length === 0) return reviewing;
  if (kinds.includes("task_call_limit")) return stuck(GROWTH_WORDS.taskCallLimit(level), GROWTH_WORDS.short.taskCallLimit(), GROWTH_WORDS.nextTaskCallLimit, { retry: true });
  if (kinds.includes("call_limit")) return stuck(GROWTH_WORDS.callLimit(level), GROWTH_WORDS.short.callLimit());
  if (kinds.includes("unsupported")) return stuck(GROWTH_WORDS.unsupported(level), GROWTH_WORDS.short.unsupported(level), GROWTH_WORDS.nextUnsupported);
  if (kinds.includes("no_reviewer")) return stuck(GROWTH_WORDS.noReviewer(level), GROWTH_WORDS.short.noReviewer(level), GROWTH_WORDS.nextNoReviewer);
  if (kinds.every((kind) => kind === "cap")) return capStuck(level, capLimitOf(detail), stuck);
  const outage = askedAgainByItself(detail);
  const runs = Number(/\bruns=(\d+)/u.exec(detail)?.[1] ?? "1");
  const why = whyOf(kinds, detail);
  if (outage && runs < REVIEW_RUNS_MAX) return { ...reviewing, words: GROWTH_WORDS.retrying(level, why), reason: GROWTH_WORDS.retryingReason(level), next: GROWTH_WORDS.nextTryingAgain, couldNotRun: true };
  return notRun(level, kinds, outage || kinds.includes("malformed") ? why : undefined, stuck);
}

/** The reviews that did not run and are not asked again by themselves: why (where it can be said), and whether a person's Retry can help. */
function notRun(level: TierLevel, kinds: readonly string[], why: string | undefined, stuck: (words: string, reason: string, next?: string, extra?: { retry?: true }) => GrowthOwed): GrowthOwed {
  // A reviewer that did not answer, or answered in a shape that could not be read, can answer next time; a change too large or empty for the reviewers cannot (it is a new version that helps then).
  const retryHelps = kinds.every((kind) => kind === "unavailable" || kind === "refused" || kind === "malformed");
  const reason = kinds.includes("malformed") ? GROWTH_WORDS.short.unreadable(level) : GROWTH_WORDS.short.couldNotRun(level);
  return stuck(GROWTH_WORDS.couldNotRun(level, why), reason, retryHelps ? GROWTH_WORDS.nextRetry : GROWTH_WORDS.nextNewVersion, retryHelps ? { retry: true } : {});
}

/** Why a review did not run, in the person's words: where the pass stopped (`why=<phase>`), else what the reviewer's failure kind says. */
function whyOf(kinds: readonly string[], detail: string): string {
  const phase = /\bwhy=([a-z_]+)/u.exec(detail)?.[1];
  return GROWTH_WORDS.why[phase ?? (kinds.includes("malformed") ? "unreadable" : kinds.includes("refused") ? "refused" : "reviewer")] ?? GROWTH_WORDS.why["reviewer"]!;
}
