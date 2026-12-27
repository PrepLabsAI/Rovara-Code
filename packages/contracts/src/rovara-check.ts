// TE-B4: the one "Rovara" Check on a pull request's head (testing plan O48). Pure and browser-safe.
//
// `rovaraCheckOf` turns what Rovara knows about one head into the Check's status, conclusion and words. The conclusion is a fixed table, in this order (the first that applies wins):
//   1. a Rovara problem, or Rovara's checks did not run                -> neutral   (a Rovara fault must never block a customer's merge)
//   2. the full suite after the draft failed                           -> failure
//   3. CI not readable                                                 -> neutral
//   4. the full suite is still running                                 -> in_progress
//   5. the full suite could not run                                    -> neutral
//   6. the merge standing of the proof (owner 2026-12-14; the SAME standing the merge card and the door read, `mergeProofStateOf`):
//        every behaviour proven (a task whose only unproven rows are implementation details counts), no failing rerun, and no CI problem -> success ("Proven 6 of 6 by Rovara's checks", plus "; no CI on this repository" with no CI, or "; no CI ran on this pull request" where the repository has workflow files and nothing reported)
//        a test review still pending (the standing is "checking": the card says "Checking", not final) -> in_progress ("Rovara is still checking the tests"; past ROVARA_CHECK_STALE_MS, neutral "could not finish in time")
//        the pull request is not ready as the card reads it right now (a conflict, a change requested, a draft, a review still asked), or the code host's own merge rules hold the pull request (the card says "GitHub is holding this"), or anything else (unproven, couldn't check, a requirement or check failed, no proof record or one that cannot be read), or a proven head whose CI is not passing -> neutral ("Review needed: 2 of 6 proven")
//   7. nothing judged yet (Rovara is still working on the head)        -> in_progress
// Green is Ready to merge and nothing else: the repository's CI passing never makes an unproven head green, and a repository with no CI never keeps a proven one grey. Red is only a failed full suite.
// An in-progress Check older than `ROVARA_CHECK_STALE_MS`, or one whose task Rovara stopped following, is neutral ("Rovara could not finish"): a required check must not hang.
// GitHub counts `success`, `neutral` and `skipped` as passing for a required check, and `failure` as blocking.
//
// L4-C B4: with a `verdict` (the pull request's verdict object, rendered by the broker: `prVerdictOf`) the Check's text says the same words as the description: it starts with the verdict's lines and its "Check these before you approve"
// list, then the three parts above (Change proof, Your CI, Full suite), which are the gate. The title is the gate's own sentence (the counts above), never the verdict's heading. The verdict never changes the conclusion: the table above is the only thing that does.
//
// Every word is fixed. Input is checked at runtime: anything that does not fit is a fixed
// neutral refusal that echoes nothing, never a throw and never a guess.
import { z } from "zod";
import { MERGE_PROOF_STATES, mergeProofStateOf } from "./merge-ask.js";
import { NO_CI_REASONS } from "./merge-messages.js";
import { MERGE_PENDING_KINDS, mergePendingTitleOf, pendingKindsOf, type MergePendingKind } from "./merge-proof-rules.js";
import type { ProofSummary } from "./proof-record.js";
import type { ChangeRequestStatus } from "./plugins/code-host.js";

/** The Check's name on the code host. One Check of this name per head, from Rovara's own App. */
export const ROVARA_CHECK_NAME = "Rovara";
/** GitHub's limit for a Check's summary and for its text. */
export const ROVARA_CHECK_TEXT_MAX = 65_535;
/** The longest title written (code points). */
export const ROVARA_CHECK_TITLE_MAX = 200;
/** An in-progress Check older than this is neutral: no Rovara step on one head takes longer (the full-suite follow-up's own limit is the same four hours). */
export const ROVARA_CHECK_STALE_MS = 4 * 3_600_000;

export const ROVARA_CHECK_PROBLEMS = ["rovara_problem", "not_run"] as const;
export const ROVARA_CHECK_FULL_SUITE = ["not_needed", "pending", "passed", "failed", "not_run"] as const;
const CI_STATES = ["none", "pending", "passing", "failing", "unreadable", "required_missing"] as const;
const CI_MODES = ["sandbox_only", "their_ci_watch", "their_ci_fix", "rovara_real_run"] as const;
const COUNT = z.number().int().min(0).max(1_000_000);
/** The counts a title says (from the merge standing's own counts): absent where the proof could not be read. */
const ProofCountsSchema = z.object({
  total: COUNT, proven: COUNT, couldNotCheck: COUNT, failed: COUNT, failedChecks: COUNT, noResultChecks: COUNT,
  detailsNotProven: COUNT.optional(),
  /** BV9W: what a "checking" standing waits on, when it is not the tests alone (the screenshots, the browser checks, or several): the title names it. Absent: the tests alone, or not checking. */
  pendingKinds: z.array(z.enum(MERGE_PENDING_KINDS)).min(1).max(MERGE_PENDING_KINDS.length).optional(),
}).strict();
const CLOCK = z.number().int().min(0).max(8_640_000_000_000_000);

const RovaraCheckInputSchema = z.object({
  proof: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("not_judged") }).strict(),
    /** The merge standing of the head's proof (`rovaraProofOf`): the state the merge card and the door read, with its counts. `counts` absent: the proof could not be read; `noRecord`: the task has none; `notReady`: the pull request is not ready to merge as the card reads it right now (a conflict, a change requested, a draft, a review still asked, not open), whatever the proof says. */
    z.object({ kind: z.literal("standing"), state: z.enum(MERGE_PROOF_STATES), counts: ProofCountsSchema.optional(), noRecord: z.literal(true).optional(), notReady: z.literal(true).optional() }).strict(),
  ]),
  problem: z.enum(ROVARA_CHECK_PROBLEMS).optional(),
  ci: z.enum(CI_STATES),
  /** Why `ci` is `none`, when it is "CI never ran on this pull request" and not "no CI on this repository" (the tracking item's `ciNoneReason`). Absent: as before. */
  noCiReason: z.enum(NO_CI_REASONS).optional(),
  ciMode: z.enum(CI_MODES),
  fullSuite: z.enum(ROVARA_CHECK_FULL_SUITE),
  /** When Rovara first saw this head (the Check's clock for "could not finish"). */
  firstSeenAtMs: CLOCK,
  nowMs: CLOCK,
  /** Rovara stopped following this pull request's task (closed, released, gone). */
  stopped: z.boolean().optional(),
  /** A newer commit replaced this head: its run is finished as neutral, whatever else the input says (it is never a merge decision; the newest head carries the result). */
  superseded: z.boolean().optional(),
  /** Never quietly unverified: Rovara reran the tests the builder found and ran, and not all of them passed (`failed`: none did; `partly`: some did). Absent: no rerun, or every test passed. Such a head is never "Ready". */
  agentRerun: z.enum(["failed", "partly"]).optional(),
  /** L4-C B4: the verdict of the pull request's code, rendered (inert, one markdown line each). Absent: the Check is what it was. */
  verdict: z.unknown().optional(),
}).strict();

/** The verdict as the Check takes it, checked on its own: one that does not fit is left out (the Check is then what it was), never a reason to refuse the whole input or to change a conclusion. */
const VerdictSchema = z.object({
  resultKind: z.string().min(1).max(60),
  heading: z.string().min(1).max(ROVARA_CHECK_TITLE_MAX).regex(/^[^\p{Cc}\p{Cf}<]*$/u),
  body: z.array(z.string().max(2_000).regex(/^[^\p{Cc}<]*$/u)).max(600),
}).strict();
export type RovaraCheckVerdict = z.infer<typeof VerdictSchema>;

export type RovaraCheckInput = Omit<z.input<typeof RovaraCheckInputSchema>, "verdict"> & { verdict?: RovaraCheckVerdict | undefined };
export type RovaraCheckProblem = (typeof ROVARA_CHECK_PROBLEMS)[number];
export type RovaraCheckFullSuite = (typeof ROVARA_CHECK_FULL_SUITE)[number];
export type RovaraCheckConclusion = "success" | "failure" | "neutral";

/** What the code host is asked to show. `conclusion` is present exactly when `status` is `completed`. */
export interface RovaraCheckPayload {
  status: "in_progress" | "completed";
  conclusion?: RovaraCheckConclusion;
  title: string;
  summary: string;
  text: string;
}

const COULD_NOT_FINISH = "Rovara could not finish";
/** The Check's title while a test review of the head's proof is still pending (in progress, never a result). */
export const CHECKING_TESTS_TITLE = "Rovara is still checking the tests";
/** BV9P: the Check's title while only the picture check of the head's proof is still owed (in progress, never a result). */
export const CHECKING_SCREENSHOTS_TITLE = "Rovara is still checking the screenshots";
/** The in-progress title for these counts: the screenshots' when every pending requirement waits only on the picture check, else the tests'. */
const checkingTitleOf = (counts: MergePendingKind | undefined): string => (counts === undefined ? CHECKING_TESTS_TITLE : mergePendingTitleOf(counts));
/** The stored mark of what a checking standing waits on: only when it is not the tests alone (a stored test-review hold reads exactly as before). */
const pendingMarkOf = (counts: MergePendingKind): { pendingKinds?: ReturnType<typeof pendingKindsOf> } => {
  const kinds = pendingKindsOf(counts);
  return kinds.length === 1 && kinds[0] === "tests" ? {} : { pendingKinds: kinds };
};
/** The title of a head's run that a newer commit replaced (finished neutral once, never a merge decision). */
export const SUPERSEDED_CHECK_TITLE = "A newer commit replaced this one";
/** G1204-100: said above the verdict while the Check is in progress, so a verdict heading such as "Rovara's checks passed" is never read as the gate's final result. */
export const CHECK_STILL_RUNNING_WORDS = "Still running: this is what Rovara's own checks showed so far. The result is not final.";

const PROBLEM_TITLES: Readonly<Record<RovaraCheckProblem, string>> = Object.freeze({
  rovara_problem: "Rovara had a problem with this change (it does not block the merge)",
  not_run: "Rovara's checks did not run on this change (it does not block the merge)",
});
const CI_WORDS: Readonly<Record<(typeof CI_STATES)[number], string>> = Object.freeze({
  none: "No CI ran on this pull request.",
  pending: "Your CI is still running.",
  passing: "Your CI passed.",
  failing: "Your CI is failing.",
  unreadable: "Rovara could not read your CI.",
  required_missing: "A required check has not reported.",
});
const FULL_SUITE_WORDS: Readonly<Record<RovaraCheckFullSuite, string>> = Object.freeze({
  not_needed: "",
  pending: "The full suite is running after the draft.",
  passed: "The full suite passed.",
  failed: "The full suite failed.",
  not_run: "The full suite did not run.",
});

/** What the Check says of a rerun of the builder's own tests that did not all pass: a warning (neutral), never "Ready", whatever the customer's CI said. */
const AGENT_RERUN_CHECK_WORDS: Readonly<Record<"failed" | "partly", string>> = Object.freeze({
  failed: "Rovara's test run failed",
  partly: "Rovara's test run partly failed",
});

const agentRerunLines = (rerun: "failed" | "partly" | undefined): string[] => (rerun === undefined ? [] : [AGENT_RERUN_CHECK_WORDS[rerun]]);

/** The merge standing of a head's proof as the Check takes it (`rovaraProofOf`). */
export type RovaraCheckProofStanding = Extract<RovaraCheckInput["proof"], { kind: "standing" }>;
type Standing = RovaraCheckProofStanding;
const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** The sentence a head's proof standing says, in one voice for the title and the "Change proof" part: "Proven 6 of 6 by Rovara's checks", "Review needed: 2 of 6 proven". Fixed words and numbers only. */
function standingWords(proof: Standing): string {
  const counts = proof.counts;
  if (counts === undefined) return proof.noRecord === true ? "Review needed: Rovara has no proof record for this change" : "Review needed: Rovara has not finished reading the proof";
  switch (proof.state) {
    case "proven": {
      const details = counts.detailsNotProven ?? 0;
      return `Proven ${String(counts.proven)} of ${String(counts.total)} by Rovara's checks${details > 0 ? `; ${String(details)} implementation ${plural(details, "detail", "details")} not proven (does not decide the merge)` : ""}`;
    }
    case "checking": return `Review needed: ${checkingTitleOf(counts)}`;
    case "failed": return counts.failed > 0 ? `Review needed: ${String(counts.failed)} of ${String(counts.total)} ${plural(counts.total, "requirement", "requirements")} failed` : `Review needed: ${String(counts.failedChecks)} ${plural(counts.failedChecks, "check", "checks")} failed`;
    case "could_not_check":
      return counts.couldNotCheck > 0 ? `Review needed: Rovara couldn't check ${String(counts.couldNotCheck)} of ${String(counts.total)}` : `Review needed: all ${String(counts.total)} proven, but ${String(counts.noResultChecks)} ${plural(counts.noResultChecks, "check", "checks")} gave no result`;
    case "none": return counts.total === 0 ? "Review needed: the plan names no requirement, so nothing is proven" : `Review needed: 0 of ${String(counts.total)} proven`;
    case "partly": return `Review needed: ${String(counts.proven)} of ${String(counts.total)} proven`;
    case "host_blocked": return "Review needed: the code host is holding this pull request";
  }
}

/** Said after a proven head's words when the pull request is not ready to merge as the card reads it now (a conflict, a change requested, a draft, a review still asked, or not open): never green. */
const NOT_READY_TAIL = "the pull request is not ready to merge yet (a conflict, a requested change or review, or a draft)";

/** Where a proven head's CI stands in the title, when it is not passing (the head is then not Ready: the Check is a warning, never green). */
const CI_NOT_PASSING_TAIL: Readonly<Partial<Record<(typeof CI_STATES)[number], string>>> = Object.freeze({
  pending: "your CI is still running",
  failing: "your CI is failing",
  required_missing: "a required check has not reported",
});

/**
 * The result for a head whose proof was judged: the merge standing decides (green only where the card reads Ready to merge). A rerun of the builder's own tests that failed is never a green "Ready", even where the customer's CI passed
 * (a warning: neutral; the customer's branch rule decides what blocks). With no CI (or a project checked in Rovara's sandbox by its own choice) Rovara's checks are the only testing, and the title says so.
 */
function standingResult(proof: Standing, input: { ci: (typeof CI_STATES)[number]; noCiReason?: (typeof NO_CI_REASONS)[number] | undefined; ciMode: (typeof CI_MODES)[number]; rerun: "failed" | "partly" | undefined }): { conclusion: RovaraCheckConclusion; title: string } {
  const words = standingWords(proof);
  if (proof.state !== "proven" || proof.counts === undefined) return { conclusion: "neutral", title: words };
  if (input.rerun !== undefined) return { conclusion: "neutral", title: `${AGENT_RERUN_CHECK_WORDS[input.rerun]} (it does not block the merge)` };
  const notPassing = CI_NOT_PASSING_TAIL[input.ci];
  if (notPassing !== undefined) return { conclusion: "neutral", title: `${words}, but ${notPassing} (it does not block the merge)` };
  if (proof.notReady === true) return { conclusion: "neutral", title: `${words}, but ${NOT_READY_TAIL} (it does not block the merge)` };
  const only = input.ci === "none" ? (input.noCiReason === "nothing_ran" ? "; no CI ran on this pull request" : "; no CI on this repository") : input.ciMode === "sandbox_only" ? "; checked in Rovara's sandbox only" : "";
  return { conclusion: "success", title: `${words}${only}` };
}

/**
 * The proof input the Check takes, from the proof record read the way the merge card and the door read it (`mergeProofStateOf`: the same standing, so GitHub, the card and the door never disagree). `undefined` proof: it could not be read
 * (`noRecord`: the task has none). `noCi`: the repository has no CI (`mergeNoCiOf`). `hostHold`: the code host's own rules hold the pull request (`mergeHostHoldOf`). `notReady`: the pull request is not ready to merge as the card reads it now (`pullRequestMergeableOf`, the live reading, never the "was once marked ready" stamp).
 */
export function rovaraProofOf(proof: ProofSummary | undefined, options: { noCi?: boolean | undefined; noRecord?: boolean | undefined; hostHold?: boolean | undefined; notReady?: boolean | undefined } = {}): Standing {
  const read = mergeProofStateOf(proof, { noCi: options.noCi });
  const { counts } = read;
  // The code host's own merge rules hold the pull request: the card says "GitHub is holding this" (never "Ready to merge") and the door offers no Merge, so the Check is not green either (`mergeAskOf`: a test review still pending, or a failed requirement, keeps its own state).
  const state = options.hostHold === true && read.state !== "checking" && read.state !== "failed" ? "host_blocked" as const : read.state;
  const notReady = options.notReady === true ? { notReady: true as const } : {};
  if (counts === undefined) return { kind: "standing", state, ...(options.noRecord === true ? { noRecord: true as const } : {}), ...notReady };
  return { kind: "standing", state, ...notReady, counts: { total: counts.total, proven: counts.proven, couldNotCheck: counts.couldNotCheck, failed: counts.failed, failedChecks: counts.failedChecks, noResultChecks: counts.noResultChecks, ...((counts.detailsNotProven ?? 0) > 0 ? { detailsNotProven: counts.detailsNotProven! } : {}), ...(read.state === "checking" ? pendingMarkOf(counts) : {}) } };
}
/** The proof input of a head whose proof could not be read at all (no source, or a read that failed): never green. */
export const ROVARA_PROOF_UNREAD: Standing = Object.freeze({ kind: "standing" as const, state: "could_not_check" as const });

const refusal = (): RovaraCheckPayload => finish({ status: "completed", conclusion: "neutral", title: COULD_NOT_FINISH, lines: ["Rovara could not work out a result for this head, so it does not block the merge."] });

function titled(text: string): string {
  const points = Array.from(text);
  return points.length <= ROVARA_CHECK_TITLE_MAX ? text : `${points.slice(0, ROVARA_CHECK_TITLE_MAX - 1).join("")}…`;
}
function bounded(text: string): string {
  return text.length <= ROVARA_CHECK_TEXT_MAX ? text : `${text.slice(0, ROVARA_CHECK_TEXT_MAX - 1)}…`;
}
function finish(input: { status: RovaraCheckPayload["status"]; conclusion?: RovaraCheckConclusion; title: string; lines: string[]; sections?: Array<{ heading: string; lines: string[] }>; verdictLines?: string[] }): RovaraCheckPayload {
  const sections = (input.sections ?? []).filter((section) => section.lines.length > 0);
  const text = [...input.lines, ...(input.verdictLines === undefined || input.verdictLines.length === 0 ? [] : ["", ...input.verdictLines]), ...sections.flatMap((section) => ["", `**${section.heading}**`, ...section.lines.map((line) => `- ${line}`)]), "", "Open in Rovara for the details and the actions (re-run)."].join("\n");
  return {
    status: input.status, ...(input.status === "completed" && input.conclusion !== undefined ? { conclusion: input.conclusion } : {}),
    title: titled(input.title), summary: bounded(input.lines.join("\n")), text: bounded(text),
  };
}

function proofLines(proof: z.infer<typeof RovaraCheckInputSchema>["proof"]): string[] {
  return proof.kind === "not_judged" ? ["Not judged yet."] : [`${standingWords(proof)}.`];
}

/** The Check for one head. Never throws: input that does not fit is a fixed neutral refusal. */
export function rovaraCheckOf(raw: RovaraCheckInput): RovaraCheckPayload {
  const parsed = RovaraCheckInputSchema.safeParse(raw);
  if (!parsed.success) return refusal();
  const input = parsed.data;
  if (input.superseded === true) return finish({ status: "completed", conclusion: "neutral", title: SUPERSEDED_CHECK_TITLE, lines: [SUPERSEDED_CHECK_TITLE, "Rovara checks the newest commit of this pull request, so this one does not block the merge."] });
  const sections = [
    { heading: "Change proof", lines: proofLines(input.proof) },
    { heading: "Your CI", lines: input.ciMode === "sandbox_only" ? ["This project is checked in Rovara's sandbox only, by its own choice."] : [CI_WORDS[input.ci]] },
    { heading: "Full suite", lines: input.fullSuite === "not_needed" ? [] : [FULL_SUITE_WORDS[input.fullSuite]] },
    { heading: "Rovara's test run", lines: agentRerunLines(input.agentRerun) },
  ];
  const checkedVerdict = VerdictSchema.safeParse(input.verdict);
  const verdict = input.verdict === undefined || !checkedVerdict.success ? undefined : checkedVerdict.data;
  // The verdict is said in the text whatever the conclusion; the title is always the gate's own sentence.
  const verdictLines = verdict === undefined ? undefined : [`**${verdict.heading}**`, ...verdict.body];
  const done = (conclusion: RovaraCheckConclusion, title: string): RovaraCheckPayload =>
    finish({ status: "completed", conclusion, title, lines: [title], sections, ...(verdictLines === undefined ? {} : { verdictLines }) });
  const running = (title: string): RovaraCheckPayload => {
    if (input.stopped === true) return done("neutral", `${COULD_NOT_FINISH}: Rovara stopped following this pull request`);
    if (input.nowMs - input.firstSeenAtMs > ROVARA_CHECK_STALE_MS) return done("neutral", `${COULD_NOT_FINISH} in time (it does not block the merge)`);
    return finish({ status: "in_progress", title, lines: [title], sections, ...(verdictLines === undefined ? {} : { verdictLines: [CHECK_STILL_RUNNING_WORDS, ...verdictLines] }) });
  };

  if (input.problem !== undefined) return done("neutral", PROBLEM_TITLES[input.problem]);
  if (input.fullSuite === "failed") return done("failure", FULL_SUITE_WORDS.failed);
  if (input.ci === "unreadable") return done("neutral", "CI not readable: Rovara won't merge until it can read this repo's CI results. Ask a GitHub org owner to give the Rovara app 'Checks' access, or merge this pull request on GitHub");
  if (input.fullSuite === "pending") return running("Draft checked; full suite running");
  if (input.fullSuite === "not_run") return done("neutral", "Full suite not run (it does not block the merge)");
  if (input.proof.kind === "standing") {
    // W9: a test review still pending is not a result: the Check is in progress exactly while the card says "Checking" (card final <=> Check completed). It ends like every in-progress Check: past `ROVARA_CHECK_STALE_MS`
    // it is neutral "could not finish in time", and the card then says "couldn't finish" (`personMergeView`).
    if (input.proof.state === "checking") return running(checkingTitleOf(input.proof.counts));
    const result = standingResult(input.proof, { ci: input.ci, noCiReason: input.noCiReason, ciMode: input.ciMode, rerun: input.agentRerun });
    return done(result.conclusion, result.title);
  }
  return running("Rovara is checking this change");
}

/**
 * The status without Rovara's own Check, so the Check is never read as the customer's CI (no fix loop on Rovara's own failure, no wait on itself when a person makes it required).
 * Dropped: a check named "Rovara" whose source is Rovara's own App; a required entry named "Rovara" that names Rovara's own App; and one that names no source, only while Rovara's own Check is on the head
 * (so a customer's own job called "Rovara" is still waited for when Rovara has not posted). A check with no source is never taken for ours.
 * Without a known source the status is returned as it is (the same object).
 */
export function withoutOwnRovaraCheck(status: ChangeRequestStatus, ownSource: string | undefined): ChangeRequestStatus {
  if (ownSource === undefined || ownSource.length === 0) return status;
  const ours = (check: ChangeRequestStatus["checks"][number]): boolean => check.name === ROVARA_CHECK_NAME && check.source === ownSource;
  const ownPresent = status.checks.some(ours);
  const checks = status.checks.filter((check) => !ours(check));
  const requiredChecks = status.requiredChecks.filter((entry) => !(entry.name === ROVARA_CHECK_NAME && (entry.source === ownSource || (entry.source === undefined && ownPresent))));
  if (checks.length === status.checks.length && requiredChecks.length === status.requiredChecks.length) return status;
  return { ...status, checks, requiredChecks, targetHasRequiredChecks: status.targetHasRequiredChecks && (requiredChecks.length > 0 || checks.some((check) => check.required)) };
}
