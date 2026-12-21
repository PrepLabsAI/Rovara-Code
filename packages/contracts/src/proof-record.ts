// ONE-PLAN 1210 (PLAN.md section 5.5, Appendix A.4): the proof record. Code writes one per task; the task page, the pull request body and the GitHub check render it. Every claim (a
// requirement) links to its evidence, and the "Not checked" list says honestly what was not checked and why (P5). The level is DERIVED from the requirements (`proofLevelFor`), so
// "Ready to merge" beside "0 of 2 proven" cannot be rendered. Display contract, read TOLERANTLY (P4). Pure zod, browser-safe.
import { z } from "zod";
import { SignInMarkSchema, type SignInMark } from "./sign-in-mark.js";
import { TaskViewActionSchema, type TaskViewAction } from "./task-view-action.js";
import { TestReviewVerdictSchema, type TestReviewOutcome } from "./test-review-verdict.js";
import { BrowserTraceSchema, type BrowserTrace } from "./browser-evidence-trace.js";
import { listOf, maybe, shortText } from "./tolerant-read.js";

export const PROOF_LEVELS = ["proven", "partly_proven", "not_proven", "could_not_run"] as const;
export type ProofLevel = (typeof PROOF_LEVELS)[number];
export const REQUIREMENT_STATUSES = ["proven", "not_proven", "not_checked"] as const;
export type RequirementStatus = (typeof REQUIREMENT_STATUSES)[number];
/** `failing_before` only when a stored baseline exists (M6a); before that a failure reads "failed (not told apart from old failures)". */
export const CHECK_RESULTS = ["pass", "fail", "failing_before", "could_not_run"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];
export const EVIDENCE_KINDS = ["check", "picture", "file", "browser", "log", "link"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** A pointer to the evidence behind a claim: a passed check, a picture or browser assertion, a file read, a log. */
export type EvidenceRef = { kind: EvidenceKind; label: string; link: string };
export const EvidenceRefSchema: z.ZodType<EvidenceRef, unknown> = z.looseObject({ kind: z.enum(EVIDENCE_KINDS), label: shortText(120), link: z.string().max(2048) });

/** `testReview`: the independent review of a test Rovara wrote in its own change, kept with the requirement it was asked about: the three answers with their reasons, or that the review could not run (`failure`, a fixed word). */
export type ProofTestReview = TestReviewOutcome;

/**
 * HOW a requirement was proven (owner 2026-12-10): every "Proven" says it, on every surface, in the words of `PROVEN_BY_WORDS`. A real browser check run signed in, a real browser check run signed out, a test that renders as a role with a mocked
 * session ("sign-in simulated"), a plain test, or (the WEAKEST, last) reading the file's contents for a requirement about a document's or file's text. Written once by the code that proves the requirement, so the words
 * come from data. The order is strongest first. `browser-signed-in-standin` is a signed-in browser check that signed in through a Rovara stand-in for a hosted sign-in service (the requirement then carries `signIn`): weaker than a
 * real signed-in check, and it says so. `change-files` (DEEP-CHECK-1220 Issue 2d, owner 12-20) is a placement requirement shown by the change's own file list ("Proven: the change adds <path>", the path from `placedPaths`): it says only where a
 * file is, so it sits just above reading a file's contents, which stays the weakest. A reader built before it drops the unknown method, and the requirement then reads not proven (never a false Proven).
 */
export const PROVEN_BY = ["browser-signed-in", "browser-signed-in-standin", "browser-signed-out", "test-simulated-sign-in", "test", "prompt-check", "run-record", "change-files", "file-read"] as const;
export type ProvenBy = (typeof PROVEN_BY)[number];

/**
 * The four states a person meets on every surface (ONE-PLAN 1210 UX): Proven (how), Not proven (why), Couldn't check (why), Failed. Every internal state maps to one of them (`shownProofStateOf`, proof-words.ts); the internal codes
 * (`status`, the proof levels, the table's results) are unchanged. Defined here so the record can carry it; the words and the mapping are in proof-words.ts.
 * DEEP-CHECK 1220 Issue 3: a fifth, `checking`, is a requirement whose result is not in yet (its checks are still running, or the review or picture check it waits on has not landed). It is never a final outcome: Couldn't check is
 * said only once a check could not run. Its `status` stays what it was (never `proven`), so a reader that does not know `checking` (the tolerant read drops it) reads the status, never a false Proven; Merge counts it as it always did.
 */
export const PROOF_SHOWN_STATES = ["proven", "not_proven", "could_not_check", "failed", "checking"] as const;
export type ProofShownState = (typeof PROOF_SHOWN_STATES)[number];

export type ProofRequirement = {
  id: string; text: string; status: RequirementStatus; evidence: EvidenceRef[]; /** How it was proven; required for `proven` (a proven requirement that does not say how reads as not proven). */ provenBy?: ProvenBy | undefined; /** `change-files` only: the paths the change adds or edits that the placement requirement names (data for "Proven: the change adds <path>"). */ placedPaths?: string[] | undefined; /** `change-files` only: a named file was there before the change, so the change edits it ("Proven: the change edits <path>"). */ placedEdited?: true | undefined; /** How the signed-in check signed in, when one proved it (the stand-in mark is data, never a remembered sentence). */ signIn?: SignInMark | undefined; testReview?: ProofTestReview | undefined;
  /** The state a person reads, one of four (`PROOF_SHOWN_STATES`): `not_checked` and `not_proven` are both "Not proven" with their own reason; a check that could not run is "Couldn't check"; a check that failed is "Failed". Absent: read it from `status`. */
  state?: ProofShownState | undefined;
  /** Why it is not proven, could not be checked or failed, as one plain sentence, so the row carries its own reason (the pull request table does). Absent for a proven requirement. */
  reason?: string | undefined;
  /** Why an independent review of Rovara's test said no, in the reviewer's own words (one line, redacted again): a model's text, so a page draws it behind a fold marked as the AI reviewer's and never as the reason itself. Absent: none. */
  reviewerWords?: string | undefined;
  /** Notes beside the verdict, one fixed sentence each, that do not change it: "the page check couldn't run: the app did not start" (a page or signed-in check that could not run, set aside because a test or other evidence settled the requirement). Absent: none. */
  notes?: string[] | undefined;
  /**
   * The requirement waits on the independent review of Rovara's test (the rule's reason `review_not_asked`; its words, "Rovara's test is being reviewed", are for display only). Merge is refused while any requirement carries it, on every route
   * (`reviewPendingCount`): the structural signal, so no rewording of the sentence can switch the refusal off. Absent: not waiting.
   */
  reviewPending?: true | undefined;
  /**
   * BV9P: the requirement is held because its picture check has not finished (the rule's reason `picture_check_pending`). Always set WITH `reviewPending` (Merge is refused the same way); it only changes the words that say
   * what Rovara waits on (`mergePendingWordsOf`). Absent: not waiting on a picture check.
   */
  picturePending?: true | undefined;
  /** BV9W: the requirement is held because the independent review of its browser (measure) checks is still owed. Always set WITH `reviewPending`; only changes the words (`mergePendingWordsOf`). Absent: not waiting on it. */
  measurePending?: true | undefined;
  /**
   * The requirement is an implementation detail its parent's decision left out (owner 2026-12-14; the table's `ProofRow.implementationDetail`, set only beside the note "implementation detail: does not decide the parent"). Set only on a
   * requirement that is not proven and did not fail. The merge gate reads this flag, never the note (`mergeDecidingCounts`): such a row does not keep the pull request from "Ready to merge". Absent: it decides as any other.
   */
  implementationDetail?: true | undefined;
};
/** `coversNoRequirement`: a check that gave no verdict (it couldn't run, or was already failing) and that no requirement lists as evidence: in a repo with no CI Merge asks the person's tick for it (`mergeProofStandingOf`). Set only for those two results. */
export type ProofCheck = { name: string; command?: string | undefined; result: CheckResult; reason?: string | undefined; link: string; coversNoRequirement?: true | undefined;
  /** Notes beside the check, one fixed sentence each (`proofNote`, proof-notes.ts), at most 5. Absent: none. Same shape as `ProofRequirement.notes`. */
  notes?: string[] | undefined };
/**
 * What the page printed and requested during the before and the after visit, as the browser run kept it (`BrowserTracePair`: at most 8 console lines and 8 requests each side, redacted, the query never kept). Present only where the run
 * captured a trace; an older run, or a page that was not shown, has none, and the counts beside it are all there is.
 */
export type ProofPictureTrace = { before: BrowserTrace; after: BrowserTrace };
/**
 * A picture pair of one page. `trace`, `bytes`, `capturedAt` and `signedInAs` are ABSENT where the run did not record them (never a made-up value): `signedInAs` is the role the page was seen as, only when a signed-in check of the plan names one;
 * `bytes` is each picture's size; `capturedAt` is when the browser run took them. `failedRequests` is the trace's count when there is a trace, else 0 both sides with `trace` absent (not measured).
 */
export type ProofPicture = { page: string; before?: string | undefined; after: string; consoleErrors: { before: number; after: number }; failedRequests: { before: number; after: number }; signedInAs?: string | undefined; bytes?: { before: number; after: number } | undefined; capturedAt?: string | undefined; trace?: ProofPictureTrace | undefined };
export type NotCheckedItem = { what: string; why: string; fix?: TaskViewAction | undefined };
export type ProofCandidate = { repos: string[]; files: number; plus: number; minus: number; setupFilesExcluded: number };

/** How many requirements are in each of the four states a person reads. `total` counts EVERY numbered line of the plan (1, 1.1 and 2 are three), so the card's "covers all N", the proof and the pull request say one number. */
export type ProofShownCounts = { total: number; proven: number; notProven: number; couldNotCheck: number; failed: number;
  /** Requirements still being checked (DEEP-CHECK 1220 Issue 3): their results are not in yet. Absent: none (a record an older Code wrote never has it). The five always add up to `total`. */
  checking?: number | undefined };
/**
 * The proof summary box (ONE-PLAN 1210 mock 06): the four counts, one sentence on what changed and one on why it is, or is not, safe to merge. Built by Code from fixed parts and numbers (`proofSummaryLineOf`, proof-words.ts), never by a model.
 * `tone`: `safe` (every requirement proven, nothing failed), `check` (something could not be checked or is not proven: look before you merge) or `blocked` (a requirement or a check failed: Merge needs a reason).
 */
export type ProofSummaryLine = { counts: ProofShownCounts; changed?: string | undefined; safe: string; tone: "safe" | "check" | "blocked" };

/** The proof of one task (Appendix A.4's `ProofSummary`). `ProofRecord` is the same type under the name the build briefs use. */
/** The AI behaviour checks block as the record carries it: `PromptChecksView` (prompt-checks-view.ts), named loosely here so this browser-read module reaches no Node import. */
export type ProofPromptChecksBlock = { readonly state: "done" | "not_run" | "unplanned"; readonly withAnswers: boolean; readonly [key: string]: unknown };
export type ProofSummary = {
  level: ProofLevel;
  requirements: ProofRequirement[];
  checks: ProofCheck[];
  pictures: ProofPicture[];
  notChecked: NotCheckedItem[];
  candidate?: ProofCandidate | undefined;
  /** The summary box's counts and two sentences. Absent in a record an older Code wrote: a client then counts the requirements itself. */
  summary?: ProofSummaryLine | undefined;
  /**
   * PROMPT-CHECKS (review 1213, finish b): the AI behaviour checks' one-line verdict (`promptCheckLineOf`: counts and fixed words only, never an input, an answer or a reason), said by the done message in Slack and Linear beside the proof
   * line. Absent: the task ran no AI behaviour check.
   */
  aiBehaviour?: string | undefined;
  /**
   * X11: the test proof's lines, exactly as the pull request says them ("Test proof: 2 checks fail on the original code and pass now", "New tests did not prove the change: ..."), so the task page reads the same fact as the pull request and never
   * "none was shown to fail" beside a pull request that says two did. Absent: no test proof for this code.
   */
  testProof?: string[] | undefined;
  /**
   * PROMPT-CHECKS (the view contract's `proof.promptChecks`): the "AI behaviour checks" block under the Proof table, WITHOUT answers or inputs (`withAnswers: false`: counts, fixed words, the judge's name), so every reader of the record may see
   * it. Absent: no AI behaviour check ran or was due.
   */
  promptChecks?: ProofPromptChecksBlock | undefined;
  /**
   * CW 1220: set ONLY on the copy a task page is served while a fix round is building (the stage is before Verify and a candidate exists): the counts and rows are the PREVIOUS version's, which is being replaced. A reader that knows the
   * flag says so (`earlierVersionWords`); a reader that does not shows the record as it always did. Never stored, never part of the merge or the Check.
   */
  earlierVersion?: true | undefined;
};
export type ProofRecord = ProofSummary;

const count = z.number().int().nonnegative();
const beforeAfter = z.looseObject({ before: count, after: count });
const TestReviewSchema: z.ZodType<ProofTestReview, unknown> = z.union([z.object({ ran: z.literal(true), verdict: TestReviewVerdictSchema }).strict(), z.object({ ran: z.literal(false), failure: z.string().min(1).max(40) }).strict()]);
const RequirementSchema: z.ZodType<ProofRequirement, unknown> = z.looseObject({ id: z.string().min(1).max(128), text: shortText(500), status: z.enum(REQUIREMENT_STATUSES), evidence: listOf(EvidenceRefSchema, 20), provenBy: maybe(z.enum(PROVEN_BY)), placedPaths: maybe(z.array(shortText(200)).max(5)), placedEdited: maybe(z.literal(true)), signIn: maybe(SignInMarkSchema), testReview: maybe(TestReviewSchema), state: maybe(z.enum(PROOF_SHOWN_STATES)), reason: maybe(shortText(300)), reviewerWords: maybe(shortText(200)), notes: listOf(shortText(300), 5).transform((notes) => (notes.length === 0 ? undefined : notes)), reviewPending: maybe(z.literal(true)), picturePending: maybe(z.literal(true)), measurePending: maybe(z.literal(true)), implementationDetail: maybe(z.literal(true)) });
const CheckSchema: z.ZodType<ProofCheck, unknown> = z.looseObject({ name: shortText(120), command: maybe(shortText(1000)), result: z.enum(CHECK_RESULTS), reason: maybe(shortText(300)), link: z.string().max(2048), coversNoRequirement: maybe(z.literal(true)), notes: listOf(shortText(300), 5).transform((notes) => (notes.length === 0 ? undefined : notes)) });
const PictureTraceSchema: z.ZodType<ProofPictureTrace, unknown> = z.looseObject({ before: BrowserTraceSchema, after: BrowserTraceSchema });
const PictureSchema: z.ZodType<ProofPicture, unknown> = z.looseObject({
  page: shortText(300), before: maybe(z.string().max(2048)), after: z.string().max(2048), consoleErrors: beforeAfter, failedRequests: beforeAfter,
  signedInAs: maybe(shortText(80)), bytes: maybe(beforeAfter), capturedAt: maybe(z.string().max(64)), trace: maybe(PictureTraceSchema),
});
const NotCheckedSchema: z.ZodType<NotCheckedItem, unknown> = z.looseObject({ what: shortText(200), why: shortText(300), fix: maybe(TaskViewActionSchema) });
const ShownCountsSchema: z.ZodType<ProofShownCounts, unknown> = z.looseObject({ total: count, proven: count, notProven: count, couldNotCheck: count, failed: count, checking: maybe(count) });
export const SummaryLineSchema: z.ZodType<ProofSummaryLine, unknown> = z.looseObject({ counts: ShownCountsSchema, changed: maybe(shortText(300)), safe: shortText(400), tone: z.enum(["safe", "check", "blocked"]) });
const CandidateSchema: z.ZodType<ProofCandidate, unknown> = z.looseObject({ repos: listOf(z.string().max(256), 50), files: count, plus: count, minus: count, setupFilesExcluded: count });

/** Tolerant: a malformed requirement, check, picture or gap is dropped, not the whole proof. The level is required (a proof without a level is not a proof). */
export const ProofSummarySchema: z.ZodType<ProofSummary, unknown> = z.looseObject({
  level: z.enum(PROOF_LEVELS),
  requirements: listOf(RequirementSchema, 50),
  checks: listOf(CheckSchema, 100),
  pictures: listOf(PictureSchema, 30),
  notChecked: listOf(NotCheckedSchema, 50),
  candidate: maybe(CandidateSchema),
  summary: maybe(SummaryLineSchema),
  aiBehaviour: maybe(z.string().min(1).max(300)),
  testProof: listOf(shortText(300), 5).transform((lines) => (lines.length === 0 ? undefined : lines)),
  // Kept loose here (the view's own schema reaches the prompt-change detector, which is not browser-safe): a reader parses it with `PromptChecksViewSchema` (prompt-checks-view.ts).
  promptChecks: maybe(z.custom<ProofPromptChecksBlock>((value) => typeof value === "object" && value !== null && !Array.isArray(value))),
  earlierVersion: maybe(z.literal(true)),
});
export const ProofRecordSchema = ProofSummarySchema;

/** What a view shows when the proof it was sent does not read: nothing proven, nothing claimed. Never a false "proven". */
export const EMPTY_PROOF: ProofSummary = Object.freeze({ level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] });

/**
 * The level, derived from the requirements and the checks (section 5.5): every requirement proven is `proven`; some is `partly_proven`; none proven and no check could run
 * (or no check at all and nothing to prove) is `could_not_run`; otherwise `not_proven`. No requirements and at least one passing check, none failing, is still not `proven`:
 * a claim needs a requirement. A failed check always makes it `not_proven` (the change broke something), whatever else is proven: nothing is "Proven" or "Partly proven" beside a failing check.
 */
export function proofLevelFor(requirements: readonly Pick<ProofRequirement, "status">[], checks: readonly Pick<ProofCheck, "result">[]): ProofLevel {
  if (checks.some((check) => check.result === "fail")) return "not_proven";
  const proven = requirements.filter((requirement) => requirement.status === "proven").length;
  if (requirements.length > 0 && proven === requirements.length) return "proven";
  if (proven > 0) return "partly_proven";
  const ran = checks.some((check) => check.result !== "could_not_run");
  return ran ? "not_proven" : "could_not_run";
}
