import type { TestProofControlRun, TestProofItem } from "./test-proof.js";
import { testReviewFailureWords, testReviewPasses, type TestReviewOutcome } from "./test-review-verdict.js";
import { argumentLiterals, codeOf, literalFrom, statementsOf } from "./test-source-literals.js";

/**
 * The proof rule for a requirement carried by a test in the task's own change ("Rung 1" of the zero-setup design). A pure function: it reads no file, no store and no clock.
 *
 * The worker's TESTPROOF already runs the change's new or changed tests on the original code and says, per check, what happened there. That verdict is informational for the check's own
 * result and stays so. What changes is the proof LEVEL of the requirement a check is linked to (`plan.checks.proves`):
 *
 *  T1. The check passed on the candidate. A failure there fails the claim; no result is "could not check".
 *  T2. TESTPROOF measured the test FAILING on the original code (`proves_change`): an assertion that failed, or the test's own failure to find code the change added (`new_code_missing_on_old`: a test of a new function
 *      calls it, and it is not there; beta 1212). Any other load failure (`load_failure_on_old`, `test_missing_on_old`: a package that is missing, a file that does not parse, a name nobody added) never proves: a test of a
 *      brand-new component fails to load whatever it asserts. A failure TESTPROOF could not tell (`unrecognized_failure_on_old`), a timeout, a stop or no proof at all is "could not check".
 *      Rules 3 (ONE-PROOF-PATH P3): `failed_on_old` (the runner's report shows the test ran on the original code and failed) and `needs_change_to_load` (it could not build or load there while the original code's own tests ran green,
 *      so only the change's non-test files make it load; a changed build file was ruled out by a run with the change's build files) are `proves_change` too, and still need the review (T6). `old_code_does_not_build` (the original
 *      code's own tests do not build or pass here, so its failure says nothing about the change) is "could not check".
 *      A test that passed on the original code too proves nothing ("it passes without the change"), except for a requirement the plan marks to KEEP (`keepsBehaviour`, the plan's "Passes today, must keep passing"): there a test
 *      that passes before and after IS the proof that behaviour is unchanged (`test_unchanged_passes_both`), and (N4, 12-14) the ONLY one: a test that failed or could not load on the original code never shows it (`test_keep_not_shown`, `keepReading`). BINDING: this is the one reading of TESTPROOF for a requirement a Rovara-written test carries; the table's older
 *      "the suite passed and the tests could not load there" reading no longer proves it. ONE WEAK LINK BLOCKS: the checks linked to a claim are read one by one and the claim is as proven as its weakest
 *      (a test that also passes without the change makes the claim "checked, not proven" even when another linked check does fail on the original code).
 *  T3. Weakening blocks: a skip that rose among the tests the change did not touch, or a test that ran on the original code and is gone from the new run (TestProofWeakening), is "checked, not
 *      proven". A check TESTPROOF could not compare says nothing here: only a weakening it MEASURED blocks.
 *  T4. (Visual requirements only, and only where a screen is what the test looks at: a changed test uses a DOM or browser query API, or the requirement names a screen (a page, a route, or a part only a screen has: a dashboard, button, badge, dialog...). A node:assert, unittest or Go test of a function
 *      that "shows" a text has no DOM to query, so it is read by T1 to T3 and T6 like any other test; beta 1212 trial 2.) Rule N, names the thing: a changed test file names what the requirement names inside a role, text, label or test-id query or an expectation (a quoted text of
 *      the requirement, else a word of three letters or more that is not a generic one) and imports a source file the change touched.
 *  T5. (Visual requirements only, where T4 applies.) A negative alone never proves: "member does not see it" passes on the original code. The naming test file needs a positive expectation or query beside it.
 *  T5b. (Refusal requirements only, `isRefusalRequirement`: "a member is refused when they call it directly", the server half of a permission requirement; an input "refused with an error" is a plain failure, not a refusal.) The changed test must call the action as a member
 *      and expect a refusal (a role word and a refusal expectation, in a file that imports a source file the change touched). It is proven only when that test also fails on the original code and passes now (T1 to T3),
 *      and only with the review (T6). A test that renders the screen does not prove it, and this test does not prove the screen's half ("a member does not see it"), which is proven separately by T4 and T5.
 *  T6. (Every requirement a test Rovara wrote carries.) The independent review (`test-review-verdict.ts`): a separate model call, not the builder, answers three questions about the test, and all three
 *      must pass. A failed question is "Not proven: Rovara's test didn't pass review (<fixed sentence for that question>)". Not yet asked is `review_not_asked` (the caller asks, then runs the rule again); a review that could not
 *      run is `review_not_checked` (`review_not_set_up` when the install has no reviewer, meter or model for it), never proven. The coder wrote both the code and the test, so someone else reads the test.
 *
 * Only a requirement that a check carrying Rovara's own tests is linked to has a verdict here: a check with no changed test behind it (the project's existing tests, CI, a linter) is none of this rule's
 * business and its proof is unchanged (the proof table's own reading).
 *
 * Reading the test source is best effort and fails safe: whatever it cannot tell, it does not count as naming or as a positive expectation, so the claim reads "checked, not proven" and
 * never over-proves. A requirement about access (a handler refuses a member) is not visual: it needs T1 to T3 only, since "refused" is itself an assertion that fails on the original code.
 */

export const TEST_REQUIREMENT_REASONS = [
  "test_failed_before_passes_now",
  "test_unchanged_passes_both",
  "test_unchanged_prediction_wrong",
  "test_failed_now",
  "test_not_run",
  "test_passes_without_change",
  "test_needed_new_code",
  "test_keep_not_shown",
  "test_keep_needed_new_code",
  "test_old_run_unclear",
  "test_old_code_does_not_build",
  "test_weakened_existing",
  "test_does_not_name_requirement",
  "test_not_about_the_change",
  "test_negative_only",
  "test_not_a_refusal",
  "test_not_among_new",
  "no_pictures_to_judge",
  "review_not_asked",
  "review_not_checked",
  "review_not_set_up",
  "review_failed",
] as const;
export type TestRequirementReason = (typeof TEST_REQUIREMENT_REASONS)[number];

/** The fixed sentences. Each is plain words with no test, claim or file text in it. */
export const TEST_REQUIREMENT_WORDS: Readonly<Record<TestRequirementReason, string>> = {
  test_failed_before_passes_now: "Test in the change: failed before, passes now",
  test_unchanged_passes_both: "Test in the change: behaviour unchanged, passes before and after",
  test_unchanged_prediction_wrong: "Test in the change: behaviour unchanged, passes before and after (the plan expected it to fail before)",
  test_failed_now: "Test in the change: it fails on the change",
  test_not_run: "Couldn't check: the test did not run on the change",
  test_passes_without_change: "Not proven: the test also passes without the change",
  test_needed_new_code: "Not proven: on the unchanged code the test could not load, so it did not show the requirement failing",
  test_keep_not_shown: "Not proven: the behaviour should stay the same, but the test did not pass on the unchanged code, so it does not show it unchanged",
  // E2E 1215: a requirement worded as one to keep whose test needed the new code to load or run on the unchanged code: the test says nothing about the old behaviour, so staying the same is not shown. Held like test_keep_not_shown.
  test_keep_needed_new_code: "Not proven: the behaviour should stay the same, but the test needed the new code, so staying the same is not shown",
  test_old_run_unclear: "Couldn't check: the run on the unchanged code gave no clear answer",
  test_old_code_does_not_build: "Couldn't check: the project's own tests do not build or pass on the unchanged code here, so its failure says nothing about the change",
  test_weakened_existing: "Not proven: the change weakened an existing test",
  test_does_not_name_requirement: "Not proven: the test does not name what the requirement names",
  test_not_about_the_change: "Not proven: the test does not use the code the change touched",
  test_negative_only: "Not proven: the test only shows something is absent, and that is true without the change",
  test_not_a_refusal: "Not proven: no test calls the action as a member and expects a refusal",
  // The rule says this only when the change added or changed tests that it reads one by one and none of them has the name the plan gave this requirement's test (a check with no such test is read as a whole): said as that, never as "the linked test was not added".
  test_not_among_new: "Not proven: none of the tests the change added or changed has the name the plan gave this requirement's test, so it was not shown failing before the change",
  // The plan says a person judges the requirement from before and after pictures, and the browser run took none: said as that, never as a fault of the test.
  no_pictures_to_judge: "Couldn't check: there are no pictures to judge this from",
  // Not a failure and not a gap: the review is on its way and this reading is replaced when it lands (beta 1213 X9: the page first said "Couldn't check: nobody has reviewed", then the verdict). Said as what is happening.
  review_not_asked: "Rovara's test is being reviewed",
  review_not_checked: "Couldn't check: Rovara's test could not be reviewed",
  review_not_set_up: "Couldn't check: Rovara's test review isn't set up for this project",
  /** The start of the sentence; `testRequirementSentence` adds the reviewer's one line. */
  review_failed: "Not proven: Rovara's test didn't pass review",
};

export type TestRequirementResult = "proven" | "checked_not_proven" | "failed" | "could_not_check";

export interface TestRequirementClaim {
  claimId: string;
  text: string;
  /** The requirement is about what a person sees: rules T4 to T6 apply. */
  visual: boolean;
  /** The requirement is the server half of a permission requirement (a member is refused when calling the action): rules T5b and T6 apply instead of T4 and T5. */
  refusal?: boolean | undefined;
  /** The requirement asks for a PROCESS ("run the whole suite and report it", "tell me why..."): see `isProcessRequirement`. No test of the code proves it, so this rule gives it no verdict (the run record may, `run-record-proof.ts`). */
  process?: boolean | undefined;
  /** The plan marks the requirement as one to keep ("Passes today, must keep passing": every check that proves it is predicted to pass on the unchanged code): a test that passes before and after proves it. */
  keepsBehaviour?: boolean | undefined;
  /** `keepsBehaviour` holds although the plan predicted a linked check would FAIL on the unchanged code: the requirement says behaviour stays the same, and that check was measured passing there (the plan's prediction was wrong, not the test). Said on the verdict. */
  predictionWrong?: boolean | undefined;
  /**
   * Batch P (P3, owner D3, C3d): the keep reading came from the planner's `keep` tag, not the words. The words' veto (`asksForNewBehaviour`: "as they do NOW") is then not applied here: the proof table reads a tagged plan twice and keeps
   * this reading's Proven only where the independent reviewer read the requirement as `keep` too (`proof-table.ts` `ruleVerdictsOf`), else the words' strict reading stands.
   */
  keepTagged?: true | undefined;
  /** The plan says no check can prove the requirement and a person judges it from before and after pictures (`noCheck` kind `appearance`), or only a page check of its own can prove it, and no check or test of the plan names it directly (`judgedOnlyFromPictures`, proof-table.ts). With no pictures, a visual test that does not name it reads "couldn't check: no pictures", not a fault of the test. */
  judgedFromPictures?: boolean | undefined;
  /**
   * Issue 8a (12-14): a page check the plan links to THIS requirement (its own `proves`, never a parent's or a child's) read Proven on Rovara's own run: a positive assertion that names the requirement failed on the unchanged code and
   * passes now (`pageCheckProofOf` verdict `proven` / `failed_before_passes_now`). The page check looked at the screen for it, so the visual naming rule (T4, T5: "the test does not name it / is not about the change / only says what is
   * absent") gives way for this requirement only. Nothing else does: the linked test must still fail before and pass now (T1 to T3), show no weakening, and pass its own review (T6).
   */
  pageProven?: boolean | undefined;
}

/**
 * A requirement that says behaviour stays as it is (a refactor, a move, a rename: "unchanged", "the same output", "keeps working"). Only with this reading may a test the plan predicted to FAIL on the unchanged code, and that
 * was measured PASSING there, be read as the keep-behaviour case (`keepsBehaviour` in the proof table): a requirement that asks for something new never is, whatever the prediction. Pure text; a false match only reads a pass-before-and-after test as
 * the proof of an unchanged behaviour, still behind the independent review of the test.
 */
const KEEP_BEHAVIOUR_TEXT = /\b(?:unchanged|unaltered|identical|preserv\w*|as before|(?:no|without any) (?:changes?|difference|differences) (?:in|to|of) (?:the )?(?:behaviou?r|output|results?|responses?|logic)|(?:same|identical) (?:behaviou?r|outputs?|results?|responses?|answers?|values?|logic)|(?:keeps?|continues? to|still) (?:work|behave|return|produce|pass|answer|respond)\w*|(?:stays?|remains?) (?:the same|unchanged|as (?:it|they) (?:is|are|was|were))|behaviou?r\b[^.\n]{0,30}\b(?:stays?|remains?|is kept|kept)\b)/iu;
/**
 * Words that ask for something new ("adds", "now", "also", "instead", "no longer", "fixes"). A requirement that says some behaviour stays AND asks for something new ("the API is unchanged but adds a `total` field") is not a requirement
 * to keep: a test of it that passes on the unchanged code does not exercise the new part, so it never reads as the keep case (it stays "the test also passes without the change").
 */
const ASKS_FOR_NEW_TEXT = /\b(?:adds?|added|adding|new|newly|now|also|additionally|introduc\w*|instead|no longer|fix(?:es|ed)?)\b/iu;
export const asksForNewBehaviour = (text: string): boolean => ASKS_FOR_NEW_TEXT.test(text);
/**
 * "Unchanged" that describes OUTPUT or data, not behaviour to keep (E2E 1215, cell X3: "A text of at most max_chars characters comes back unchanged", "Unit tests cover unchanged, truncated ... cases"): a function that returns its input as it is,
 * or a test case where the input is not altered. These shapes are taken out of the text before the keep words are looked for; "behaviour is unchanged", "existing X is unchanged", "stays the same", "keeps working as before" and the rest
 * still read as keep. Only these narrow shapes are released, so a requirement to keep never reads as new by this.
 */
const OUTPUT_UNCHANGED_TEXT = /\b(?:comes?\s+back|(?:is|are)\s+(?:returned|given\s+back|passed\s+back)|returns?|returned|gives?\s+back|pass(?:es)?\s+through)\b[^.\n;,]{0,40}?\bunchanged\b|\bunchanged\s+(?:inputs?|texts?|strings?|values?|data)\b|\bcover\w*\s+(?:the\s+)?unchanged\b[^.\n]{0,80}?\bcases?\b/giu;
/**
 * Combined review 1215 (FALSE PROVEN): words that say the "unchanged" output is TODAY's output, kept for callers ("the API returns the existing payload unchanged", "other requests still pass through unchanged", "otherwise the
 * response comes back unchanged"). With any of them the output shapes above are not released: the requirement keeps its keep reading, so a test that failed on the unchanged code reads "not shown unchanged", never Proven.
 */
const KEEP_CONTEXT_TEXT = /\b(?:existing|still|current(?:ly)?|today'?s?|previous(?:ly)?|prior|old|legacy|other|others|otherwise|unless|without|callers?|clients?|consumers?|backwards?[\s-]compat\w*|regress\w*)\b/iu;
const keepWordsText = (text: string): string => (KEEP_CONTEXT_TEXT.test(text) ? text : text.replace(OUTPUT_UNCHANGED_TEXT, " "));
export const isKeepBehaviourRequirement = (text: string): boolean => KEEP_BEHAVIOUR_TEXT.test(keepWordsText(text)) && !asksForNewBehaviour(text);

/** What a requirement is about, from its own words and, for the plan card's sentence ("calls <action> as a member and expects a refusal"), the planner's proof sentence. Pure text; never a model. */
const REFUSAL_SENTENCE = /\bexpects? a refusal\b/iu;
const REFUSAL_WORDS = /\b(?:refused|refuses|rejected|rejects|denied|denies|blocked)\b|\bcalls? (?:it |the \w+ )?directly\b|\b(?:cannot|can't|may not|must not) (?:call|invoke|use|run|export|delete|edit)\b/iu;
/** A refusal that is about permission whatever else the text says. */
const PERMISSION_REFUSAL = /\b(?:forbidden|unauthori[sz]ed|403|401)\b/iu;
/**
 * The words that make a plain refusal word a permission one: who may do it, access, sign-in or ownership ("unauthenticated requests are rejected", "a user cannot delete another user's comment", "calling it directly is
 * refused"). "Refused with an error" (an invalid argument raises) names none of them.
 */
const PERMISSION_CONTEXT = /\b(?:permissions?|access|authori[sz]\w*|(?:un)?authenticat\w*|allowed|privileges?|anonymous|logged[- ]out|signed[- ]out|not (?:logged|signed) in|credentials?|tenants?|directly|without (?:an? )?(?:valid )?(?:token|session|login|api key)|(?:auth|access|bearer|session) tokens?|another (?:user|member|account|team|organi[sz]ation)|other (?:users?|members?|accounts?|teams?|organi[sz]ations?)|someone else)\b/iu;
const ABSENCE_TEXT = /\b(?:does not|doesn't|do not|don't|cannot|can't|no longer|never) (?:see|show|display|appear|render)\b|\bnot (?:visible|shown|displayed)\b|\bhidden\b/iu;
/**
 * A requirement that names a screen: a page, screen, route or URL, a part only a screen has (a dashboard, a button, a badge, a dialog...), a path such as `/orders`, or the root path ("on /", "`/`"). A unit test of a function
 * that returns text never proves what such a screen shows: T4 still asks for a test that names it.
 */
const PAGE_NAMED_TEXT = /\b(?:pages?|screens?|routes?|urls?|dashboards?|buttons?|banners?|badges?|menus?|dialogs?|modals?|icons?|tooltips?|toolbars?|sidebars?|navbars?|ui|user interface)\b|(?<![\w/])\/[a-z][\w-]*(?:\/[\w-]+)*(?![\w/])|\b(?:on|at|visit(?:s|ing)?|open(?:s|ing)?|load(?:s|ing)?)\s+\/(?=$|[\s.,;:)!?])|`\/`/iu;
/** A test that looks at a screen: a DOM or browser query or expectation. A test of a function that returns text has none of these. */
/** Exported for the broker: a changed test that looks at a screen keeps the screen rule on (`screenRuleApplies`). */
export const UI_TEST_API = /\b(?:(?:get|query|find)(?:All)?By(?:Role|Text|LabelText|Label|PlaceholderText|Placeholder|Title|AltText|DisplayValue|TestId)|toHaveTextContent|toBeInTheDocument|toBeVisible|toContainText|toHaveAccessibleName|toHaveText|hasText|page\.(?:goto|locator)|cy\.(?:get|contains|visit)|querySelector(?:All)?|getElementsBy\w+|getElementById|screen\.\w+)\b/u;
const VISUAL_TEXT = /\b(?:see|sees|seen|show|shows|shown|display|displays|displayed|visible|appear|appears|render|renders|button|buttons|page|pages|screen|screens|label|labels|banner|menu|menus|link|links|column|columns|heading|headings|tab|tabs|dialog|modal|icon|badge|text)\b/iu;
const ROLE_TEXT = /\b(?:members?|admins?|administrators?|owners?|viewers?|guests?|roles?|permissions?|signed[- ]in|sign-in|logged[- ]in)\b/iu;

/**
 * The server half of a permission requirement (plan-side requirement (b)): the planner's proof sentence says "expects a refusal", or the requirement's own words are about being refused or about calling the action
 * directly. A requirement that says something is NOT SEEN is the screen's half (a), never this.
 */
export function isRefusalRequirement(text: string, proofSentence?: string): boolean {
  if (proofSentence !== undefined && REFUSAL_SENTENCE.test(proofSentence)) return true;
  if (ABSENCE_TEXT.test(text)) return false;
  return PERMISSION_REFUSAL.test(text) || (REFUSAL_WORDS.test(text) && (ROLE_TEXT.test(text) || PERMISSION_CONTEXT.test(text)));
}

// A requirement that is ONLY "the tests pass": a short line that starts with the tests (or the run of them), says they pass and goes on at most to name how ("with pnpm test", "in the core package"). A line that says anything more
// ("Tests pass and the endpoint returns 404", "Test tokens passed to the API are rejected", "The server runs without tests") is a requirement about behaviour, and a run proves it only as it proves any other.
const TEST_WORDS = String.raw`(?:[\w-]+(?:'s)?\s+){0,4}(?:tests?|test\s+suites?|specs?)`;
const SUITE_PASS_REQUIREMENT = new RegExp(String.raw`^(?:${TEST_WORDS}\s+(?:(?:all|still|now|also)\s+)*(?:pass(?:es)?|succeed(?:s|ed)?|(?:is|are)\s+green)|(?:run|runs|running)\s+${TEST_WORDS}|(?:run|runs|running)\s+[\w:./ -]{1,40}\s+and\s+(?:it\s+|they\s+)?(?:pass(?:es)?|succeed(?:s|ed)?))(?:\s+(?:with|using|via|in|on|for)\s+[^.;,]{1,60})?[.!]?$`, "iu");
// Review 2160: a line that also names a gate the test suite does not run ("Lint and tests pass", "Typecheck and tests pass", "Build and tests succeed") is not one: the run of the suite would show only half of it.
const OTHER_GATE = /\b(?:lint\w*|eslint|ruff|flake8|mypy|pyright|type-?check\w*|types|tsc|builds?|compil\w*|format\w*|prettier|ci)\b/iu;
/**
 * A requirement that says only that the project's tests pass ("Tests pass with pnpm test", "Core package tests pass", "Existing tests still pass"). Fable 1213B P0-1: it is judged by the run record alone, like a suite-run requirement
 * (`isWholeSuiteRequirement`): only the project's own verified whole-suite run, unchanged and showing tests passed, with no test removed or skipped by the change, can show it. A check the plan proposed never proves it.
 */
export const isSuitePassRequirement = (text: string): boolean => text.trim().length <= 100 && SUITE_PASS_REQUIREMENT.test(text.trim()) && !OTHER_GATE.test(text);

// ---- a requirement that asks for a PROCESS, not for behaviour (FALSE PROVEN 1213, trial 4 cell W7)
/**
 * A requirement that asks for something to be DONE and told ("the whole test suite is run and reported", "investigate why the build is slow", "tell me what failed") is about a process, not behaviour a test of the code can show. Trial 4 W7:
 * "the whole test suite is run and reported" read Proven by a unit test of an unrelated function while the suite itself failed. Only the run's own record can show it (`run-record-proof.ts`).
 *
 * CONSERVATIVE: only these shapes count, and plain behaviour wording never does ("the API reports an error when the id is missing", "the tool prints the results" are behaviour):
 *  1. it opens with an order to run, investigate or tell: "Run the full suite and report", "Investigate why...", "Tell me...", "Report the results", "Let me know...";
 *  2. a check, test or build is the whole subject and is run, in the passive: "the test suite is run", "all tests are run and reported" ("tests are run in parallel" is how CI behaves, not a process);
 *  3. a run and its report in one claim, with no subject or the agent as subject: "the agent runs the tests and reports the result" ("the scheduler runs the tests and reports..." is a product's behaviour).
 * A line that sends the report or message to a person or system of the product ("Report the error to Sentry", "Explain why it failed in the error message") is behaviour, never a process.
 * A line that only says the tests pass ("Tests pass with pnpm test", `isSuitePassRequirement`) is the suite-pass requirement, not a process requirement (the plan check's process lint and its note are not for it), but it is judged by the same
 * run-record rule (`isRunRecordRequirement`). Pure text. A false match moves a requirement from "proven by a test" to Couldn't check or Not proven; only `isWholeSuiteRequirement` (narrower still) can read "shown by the run", and only from the
 * project's own whole-suite run.
 */
const RUN_OBJECT = String.raw`(?:test\s+suites?|tests?|specs?|suites?|linters?|lint|type-?checks?|type\s+checker|builds?|ci|pipeline|checks?)`;
/** The run objects that are the project's TEST SUITE: only a process about running these can be shown by the run of the suite (`isSuiteRunRequirement`). */
const SUITE_OBJECT = String.raw`(?:test\s+suites?|tests?|specs?|suites?)`;
const ASK_LEAD = String.raw`(?:investigate|look\s+into|find\s+out|tell\s+me|let\s+me\s+know|diagnose|report\s+(?:back\s+)?(?:on\s+|what\s+|whether\s+|how\s+|if\s+|why\s+|the\s+(?:results?|findings?|outcome|status|failures?)\b)|summari[sz]e\s+(?:the\s+)?(?:results?|findings?|outcome|failures?)|explain\s+(?:why|what|how|whether))`;
const leadOf = (object: string) => new RegExp(String.raw`^(?:please\s+)?(?:run|re-?run|execute)\b[^.\n]{0,60}\b${object}\b`, "iu");
// Passive, the run object the whole subject and nothing after but "and reported" or how: "The whole test suite is run and reported", "All tests are run with pnpm test". "Tests are run in parallel", "The linter is run in CI and fails on warnings"
// and "CI is run for pull requests" say how a project's CI behaves (behaviour of the change), so they are not process requirements.
const passiveOf = (object: string) => new RegExp(String.raw`^(?:the\s+|all\s+(?:of\s+)?(?:the\s+)?)?(?:(?:whole|full|entire|complete|project'?s?|existing|unit|integration)\s+)*${object}\s+(?:is|are|gets?|get|be|was|were)\s+(?:run|re-?run|executed)(?:\s+and\s+(?:then\s+)?(?:its\s+|their\s+|the\s+)?(?:results?\s+|outcome\s+)?(?:(?:is|are)\s+)?(?:reported|shared|summari[sz]ed))?(?:\s+(?:with|using|via)\s+(?:npm|pnpm|yarn|bun|npx|uv|pytest|python3?|go|cargo|make|mvn|gradlew?|\.\/[\w./-]+|vitest|jest|mocha|rspec|tox|nox|dotnet|deno)\b[^.;,]{0,40})?[.!]?$`, "iu");
// A run and its report in one claim, with no subject or the agent as the subject: "The agent runs the tests and reports the result". "The scheduler runs the tests and reports the result" is a product's behaviour.
const runAndReportOf = (object: string) => new RegExp(String.raw`^(?:(?:the\s+)?(?:agent|ai|assistant|coder|developer|builder|rovara|you)\s+)?(?:run|runs|ran|execute[sd]?|executes)\b[^.\n]{0,60}\b${object}\b[^.\n]{0,40}\band\s+(?:then\s+)?(?:reports?|reported|tells?|told|summari[sz]es?|summari[sz]ed|shares?|shared)\b`, "iu");
const PROCESS_LEAD = new RegExp(String.raw`^(?:please\s+)?${ASK_LEAD}`, "iu");
const PROCESS_SHAPES = [leadOf(RUN_OBJECT), PROCESS_LEAD, passiveOf(RUN_OBJECT), runAndReportOf(RUN_OBJECT)];
const SUITE_RUN_SHAPES = [leadOf(SUITE_OBJECT), passiveOf(SUITE_OBJECT), runAndReportOf(SUITE_OBJECT), /^(?:please\s+)?report\s+(?:back\s+)?(?:on\s+)?the\s+results?\s+of\s+(?:the\s+)?(?:(?:whole|full|entire|complete)\s+)?(?:test\s+suites?|tests|suites?)\b/iu];
// Words that tell a product's behaviour, not a task for the agent: the report or the message goes to a person or a system of the product ("Report the error to Sentry", "Explain why the request failed in the error message").
const TO_THE_PRODUCT = /\b(?:to|in|into|on|via)\s+(?:the\s+|a\s+|an\s+)?(?:dashboard|slack|sentry|ui|page|screen|users?|customers?|api|endpoint|response|(?:error\s+)?message|logs?|webhook|channel|server|database|toast|banner|modal|e-?mail)\b/iu;
// An ask to find something out: the run of the suite never shows that it was done.
const ASK_ONLY = /^(?:please\s+)?(?:investigate|look\s+into|find\s+out|diagnose|explain|tell\s+me|let\s+me\s+know)\b|\bwhy\b/iu;
export function isProcessRequirement(text: string): boolean {
  const line = text.trim();
  return !isSuitePassRequirement(line) && !TO_THE_PRODUCT.test(line) && PROCESS_SHAPES.some((shape) => shape.test(line));
}
/**
 * A process requirement that asks for the project's TEST SUITE to be run (and reported): "The whole test suite is run and reported", "Run the full test suite and report what happened". Only such a requirement can be shown by the run record (a run of
 * the project's own whole suite that passed). Any other process ("Investigate why the build is slow", "Tell me which tests fail", "Run the linter and report") is one the run of the suite does not show: it reads Couldn't check.
 */
export function isSuiteRunRequirement(text: string): boolean {
  const line = text.trim();
  return isProcessRequirement(line) && !ASK_ONLY.test(line) && SUITE_RUN_SHAPES.some((shape) => shape.test(line));
}

// ---- a requirement that the change's new tests are part of the project's own test run (DEEP-CHECK-1220 Issue 2, owner 12-20)
/**
 * "The clamp tests run as part of the project's test command", "The new tests are picked up by the test suite", "npm test runs the new tests": a requirement that the tests the change adds are INCLUDED in the project's own run. No test of the
 * code can show it (a test does not show that a file is picked up by a glob), so it is a run-record requirement (`isRunRecordRequirement`): only the project's unchanged test command, run on the change and listing passing tests from the test file
 * the change added, shows it (`run-record-proof.ts`, rule R7). CONSERVATIVE: the tests are the whole subject, the project's run (its test command, run, script or suite, or a named runner command) the whole object, and nothing else is asked
 * ("... and cover negative numbers" is behaviour, never this). A false match only moves a requirement to the run-record rule, which reads Proven from that one measured fact or else Couldn't check or Not proven.
 */
const INCLUSION_SUBJECT = String.raw`(?:the\s+|all\s+(?:of\s+)?(?:the\s+)?)?(?:[\w-]+(?:'s)?\s+){0,4}(?:tests?|specs?|test\s+(?:files?|cases?))(?:\s+(?:in|from|of)\s+\x60?[\w./-]{1,120}\x60?)?`;
const INCLUSION_TARGET = String.raw`(?:(?:the|its|this)\s+)?(?:(?:project'?s?|repo(?:sitory)?'?s?|package'?s?|existing|default|main|regular|normal|usual|standard|whole|full|own)\s+)*(?:(?:unit\s+)?test\s+(?:commands?|runs?|scripts?|suites?|targets?|tasks?)|suites?|\x60?(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|pytest|go\s+test|cargo\s+test|make\s+test)\x60?)`;
// A named command is one of the plain test commands, back-quoted or not: never any back-quoted words (review TP-2309: "run in `npm run test:integration`" or "`make lint`" is not the project's test command, which is all R7 reads).
const INCLUSION_TAIL = String.raw`(?:\s+(?:too|as\s+well|also|automatically))?[.!]?`;
const INCLUSION_BE = String.raw`(?:(?:are|is|get|gets|will\s+be|must\s+be|should\s+be|be)\s+)?`;
const RUN_INCLUSION_SHAPES = [
  new RegExp(String.raw`^${INCLUSION_SUBJECT}\s+${INCLUSION_BE}(?:(?:run|ran|executed|included|picked\s+up|collected|discovered)\s+)?(?:as\s+)?(?:a\s+)?part\s+of\s+${INCLUSION_TARGET}${INCLUSION_TAIL}$`, "iu"),
  new RegExp(String.raw`^${INCLUSION_SUBJECT}\s+${INCLUSION_BE}(?:run|runs|ran|executed|included|picked\s+up|collected|discovered)\s+(?:in|into|by|with|under|when|whenever)\s+${INCLUSION_TARGET}(?:\s+(?:runs?|is\s+run))?${INCLUSION_TAIL}$`, "iu"),
  new RegExp(String.raw`^${INCLUSION_TARGET}\s+(?:now\s+|also\s+)?(?:runs|includes|picks\s+up|collects|executes)\s+${INCLUSION_SUBJECT}${INCLUSION_TAIL}$`, "iu"),
];
export function isRunInclusionRequirement(text: string): boolean {
  const line = text.trim();
  return line.length <= 200 && !isSuitePassRequirement(line) && !isProcessRequirement(line) && RUN_INCLUSION_SHAPES.some((shape) => shape.test(line));
}

/** ONE rule for "the suite passed / ran" (Fable 1213B P0-1): a suite-pass or a suite-run requirement. Only the project's own verified whole-suite run in the run record can show it (`run-record-proof.ts`). */
export const isWholeSuiteRequirement = (text: string): boolean => isSuitePassRequirement(text) || isSuiteRunRequirement(text);
/** A requirement the run record alone judges: a process (`isProcessRequirement`), a suite-pass line or a run-inclusion line (`isRunInclusionRequirement`). A test of the code, or any check the plan proposed, is never its evidence. */
export const isRunRecordRequirement = (text: string): boolean => isProcessRequirement(text) || isSuitePassRequirement(text) || isRunInclusionRequirement(text);

/** A requirement about what a person sees or does not see on a screen. A refusal requirement is not one. */
export function isVisualRequirement(text: string, proofSentence?: string): boolean {
  return !isRefusalRequirement(text, proofSentence) && VISUAL_TEXT.test(text);
}

/**
 * The requirement's own words name a role or a permission. ONE-PLAN 1210 UX: this word match alone no longer labels a proof "sign-in simulated" ("The owner field is required" is not about who may do what): the proof table also requires the
 * plan's permission split (`permissionKindOf`: the claim is a permission requirement, a not-visible or refused half) before it says so.
 */
export const simulatesSignIn = (claimText: string): boolean => ROLE_TEXT.test(claimText);

export interface TestRequirementCheckResult {
  /** The plan's check id. */
  checkId: string;
  status: "PASS" | "FAILED" | "UNKNOWN";
}

/** A TESTPROOF item, under the plan's check id (the caller maps `readiness:<n>` to it, as the proof table does). */
export type TestRequirementItem = Pick<TestProofItem, "verdict" | "reason"> & {
  checkId: string;
  /** `test`: one item per test, from the report the check wrote on both sides (`test` is its id, `file::name`). Absent or `check`: one verdict for the whole check. */
  granularity?: "check" | "test" | undefined;
  test?: string | undefined;
};

/** What TESTPROOF measured of a check's untouched tests (`TestProofWeakening`), under the plan's check id. */
export interface TestRequirementWeakening {
  checkId: string;
  skippedBefore: number;
  skippedAfter: number;
  absentOnNewCount: number;
}

export interface ChangedTestSource {
  path: string;
  /** The file's text on the candidate, cut to a sane size by the caller. */
  source: string;
}

export interface TestRequirementInput {
  claims: readonly TestRequirementClaim[];
  /** The plan's `checks.proves`: check id to the claim ids it proves. */
  checkProves: Readonly<Record<string, readonly string[]>>;
  checkResults: readonly TestRequirementCheckResult[];
  proofItems: readonly TestRequirementItem[];
  weakening: readonly TestRequirementWeakening[];
  /** The test files the change added or changed. */
  changedTests: readonly ChangedTestSource[];
  /** The non-test files the change touched. */
  changedSources: readonly string[];
  /** The independent review's answer for each requirement on each test check, under `testReviewKeyForRequirement(checkId, claimId)` (`reviewRovaraTest` answers per requirement id). A requirement with no entry was not asked. */
  reviews: Readonly<Record<string, TestReviewOutcome | undefined>>;
  /**
   * PER-TEST PROOF (owner 2026-12-13): the plan's links from a requirement to its own tests (`checks.provesTests`): a test file, a test name or `file::name`. A requirement with links is judged by the items of ITS tests only, so an extra new test that passes
   * on both sides never sinks another requirement, and a requirement whose linked test did not change reads "not among the new tests". A requirement with none (or a check with no per-test report) is read as before, by the whole check, and says it was matched by the reviewer.
   */
  testLinks?: Readonly<Record<string, readonly string[]>> | undefined;
  /**
   * The proof is stamped with the rules but no review (and no test text) is kept for this code yet, or it could not be kept: the rules that read the test's text (T4, T5, T5b) cannot be judged, so they are left to the
   * review, and a claim that passed T1 to T3 reads "review not asked", never Proven. Fails closed: this only ever lowers a reading.
   */
  reviewPending?: boolean | undefined;
  /** The browser run took no picture for this code (its pack says why). Only changes how a requirement that is judged from pictures reads (`judgedFromPictures`). */
  noPictures?: boolean | undefined;
  /**
   * Batch P (P2, DEEP-DIVE-PROVEN-RATE C3b/C3c): TESTPROOF's control runs (C: the ORIGINAL code with its OWN tests, read per test beside head's own report H), under the plan's check ids (`testRequirementControlRunsOf`). Read only for a
   * requirement to keep (`keepShownByControl`); never for any other requirement, and never as a proof without the review.
   */
  controlRuns?: readonly TestRequirementControlRun[] | undefined;
  /** The changed test files each check ran, by check id (`check-test-files.ts`). A rule that reads the test's text reads the files of the requirement's own checks, never another check's. A check that is not here is not known: every file is read for it. */
  checkTestFiles?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The checks with none of the change's test files to be reviewed on (they ran none of them, or it cannot be said which): a review of one that was not kept has nothing to read, so it is not waited for. */
  checksWithNoTests?: readonly string[] | undefined;
  /** The checks the plan check doubted: none of them has tests that let another check's missing review go (`checksToReview`), and none is let go itself. */
  doubtedChecks?: readonly string[] | undefined;
  /** For a doubted check, the requirements its doubts are about, ANSWERED ones too (a doubt that names none is about them all). A doubted check that is not here is doubted for every requirement. */
  doubtedFor?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The checks KNOWN to have run at least one of the change's own test files (`changedTestsRunBy`, by their own report or by what their command names). A whole suite, or a check nothing is known of, is not here. */
  checksWithOwnTests?: readonly string[] | undefined;
  /** Those of them KNOWN to have run at least one test of the change itself (`checksRunningNewTests`): not only a helper the change touched, or an old case picked out of a changed file. */
  checksWithNewTests?: readonly string[] | undefined;
}

/** One control run under the plan's check id: the parts of `TestProofControlRun` the keep reading uses. */
export type TestRequirementControlRun = Pick<TestProofControlRun, "after" | "tests" | "keptPassed" | "controlFailedCount" | "unrelatedFailuresSameOnHead" | "regressedCount"> & Partial<Pick<TestProofControlRun, "keptPassedCount" | "headPassedCount">> & { checkId: string };

/** The proof's control runs under the plan's check ids (`planCheckIdOf` maps `readiness:<n>`); a run whose check id does not map is left out (it speaks for no check of the plan). */
export function testRequirementControlRunsOf(runs: ReadonlyArray<Omit<TestRequirementControlRun, "checkId"> & { checkId: string }> | undefined, planCheckIdOf: (checkId: string) => string | undefined): TestRequirementControlRun[] {
  return (runs ?? []).flatMap((run) => {
    const checkId = planCheckIdOf(run.checkId);
    return checkId === undefined ? [] : [{ checkId, after: run.after, tests: run.tests, keptPassed: [...run.keptPassed], controlFailedCount: run.controlFailedCount, ...(run.unrelatedFailuresSameOnHead === true ? { unrelatedFailuresSameOnHead: true as const } : {}), ...(run.regressedCount === undefined ? {} : { regressedCount: run.regressedCount }), ...(run.keptPassedCount === undefined ? {} : { keptPassedCount: run.keptPassedCount }), ...(run.headPassedCount === undefined ? {} : { headPassedCount: run.headPassedCount }) }];
  });
}

/**
 * C3b: what ONE control run says of a requirement to keep. `shown`: the run's reports were both read and trusted (`tests` "read"), C PASSED as a whole, and at least one test id passed in C AND in H, in no test file the change touched
 * (`keptPassed`, P1), and, for a requirement with plan links to its own tests, one the links name. That is "the old code with its own tests passed these tests, and head passes the very same tests": the behaviour is shown unchanged (still
 * behind the review). `not_shown`: the trusted reports show some of the ORIGINAL code's own tests of this check failing there (and not the same failures on head, D5), or a test that passed there failing on head (`regressedCount`): the
 * behaviour was not passing today, or head changed it, so it is never
 * shown unchanged. Undefined: the run says nothing (no trusted per-test report, a timeout, an unknown end, no shared passing test, failures that are the same on head): the check is read from TESTPROOF's items as before.
 */
export type ControlKeepReading = { shown: true; tests: string[] } | { shown: false };
export function controlKeepReadingOf(run: TestRequirementControlRun, links: readonly string[] | undefined): ControlKeepReading | undefined {
  if (run.tests !== "read") return undefined;
  if (run.after === "failed") return run.controlFailedCount > 0 && run.unrelatedFailuresSameOnHead !== true ? { shown: false } : undefined;
  if (run.after !== "passed") return undefined;
  // Combine review (P1 `regressedCount`): a test that passed on the old code and fails on head is behaviour head did not keep (or a runner that exits 0 with failing tests): never shown unchanged. A run that does not say (an older
  // writer) shows nothing kept, so the check is read from TESTPROOF's items as before.
  if (run.regressedCount === undefined) return undefined;
  if (run.regressedCount > 0) return { shown: false };
  const linked = links === undefined || links.length === 0 ? run.keptPassed : run.keptPassed.filter((test) => links.some((link) => testMatchesLink(test, link)));
  const tests = [...new Set(linked.filter((test) => test.trim() !== ""))];
  return tests.length > 0 ? { shown: true, tests } : undefined;
}

/**
 * The control reading of one plan check for one requirement to keep, over every control run mapped to it: `not_shown` if any run shows it so, `shown` only when every run that says anything shows it (with the tests of all of them),
 * else undefined. The one function the rule (`measuredVerdict`), the proof table and the review's inputs (`test-review-run.ts`) read, so they never disagree on which checks a keep requirement is shown by.
 */
export function keepShownByControl(controlRuns: readonly TestRequirementControlRun[] | undefined, checkId: string, links: readonly string[] | undefined): ControlKeepReading | undefined {
  const readings = (controlRuns ?? []).filter((run) => run.checkId === checkId).flatMap((run) => controlKeepReadingOf(run, links) ?? []);
  if (readings.length === 0) return undefined;
  if (readings.some((reading) => !reading.shown)) return { shown: false };
  return { shown: true, tests: [...new Set(readings.flatMap((reading) => (reading.shown ? reading.tests : [])))] };
}

/** The plan checks some trusted control run shows a requirement to keep by (`keepShownByControl` with no link): what the proof table adds to "passed on the unchanged code" for a requirement the rule has PROVEN to keep (after the review). */
export const controlKeptChecksOf = (controlRuns: readonly TestRequirementControlRun[] | undefined): Set<string> =>
  new Set((controlRuns ?? []).map((run) => run.checkId).filter((checkId) => keepShownByControl(controlRuns, checkId, undefined)?.shown === true));

export interface TestRequirementVerdict {
  claimId: string;
  result: TestRequirementResult;
  reason: TestRequirementReason;
  checkIds: string[];
  /** The review this verdict rests on, kept on the proof record: present when a review ran or could not run. */
  review?: TestReviewOutcome | undefined;
  /** Set on a verdict read from the whole check, not from the requirement's own tests (no link, or no per-test report): the review matched the requirement to the test, not a test name. Said beside the verdict. */
  matchedByReviewer?: true | undefined;
}

/** The sentence of a verdict: the fixed one, and for a review that failed, the reviewer's own one line. */
export function testRequirementSentence(verdict: Pick<TestRequirementVerdict, "reason" | "review">): string {
  if (verdict.reason === "review_failed" && verdict.review?.ran === true && !testReviewPasses(verdict.review.verdict)) return testReviewFailureWords(verdict.review.verdict);
  return TEST_REQUIREMENT_WORDS[verdict.reason];
}

// ---- reading a test's source (best effort, fails safe)

/** Calls whose string arguments name what the test looks for. The role argument of `getByRole` is not a name; its `name:` option is. Found in the code of a statement (`codeOf`), read to their first closing bracket that is code (`argumentLiterals`). */
const NAME_CALL = /\b(?:(?:get|query|find)(?:All)?By(?:Text|LabelText|Label|PlaceholderText|Placeholder|Title|AltText|DisplayValue|TestId)|toHaveTextContent|toHaveText|toContainText|toHaveAccessibleName|toHaveValue|hasText)\s*\(/gu;
const ROLE_NAME = /\bname\s*:\s*/gu;
const NEGATION = /\.not\.|\bnot\s*\.|toBeNull|toBeUndefined|toBeHidden|toBeFalsy|toHaveCount\(\s*0\s*\)|toHaveLength\(\s*0\s*\)|not_to|assert\s+not\b|assertNot|assertFalse|\.toBe\(\s*false\s*\)/u;
const POSITIVE_QUERY = /\b(?:get|find)(?:All)?By(?:Role|Text|LabelText|Label|PlaceholderText|TestId|Title|DisplayValue|AltText)\b/u;
const POSITIVE_MATCHER = /toBeInTheDocument|toBeVisible|toHaveTextContent|toHaveText\b|toContainText|toHaveAccessibleName|toBeEnabled|toBeAttached|toHaveValue|toBeTruthy|toBeDefined|toHaveLength\(\s*[1-9]/u;

/** Words a requirement uses of any control, which say nothing of the one it names. */
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "not", "are", "can", "see", "sees", "seen", "show", "shows", "shown", "user", "users", "page", "pages", "button", "buttons", "link", "links", "only", "when",
  "that", "this", "from", "have", "has", "should", "must", "able", "click", "clicks", "view", "views", "into", "onto", "their", "them", "any", "all", "its", "who", "own", "one", "new",
]);

const normalised = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
const singular = (word: string) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word);

function quotedTextsOf(claimText: string): string[] {
  return [...claimText.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => normalised(match[1] ?? match[2] ?? "")).filter((text) => text.length > 0);
}

/** The name-bearing literals of a statement: arguments of a text, label or test-id query or matcher, and a `name:` option, each read as a whole string (`test-source-literals.ts`). */
function namingLiteralsOf(statement: string): string[] {
  const code = codeOf(statement);
  const literals: string[] = [];
  for (const match of code.matchAll(NAME_CALL)) literals.push(...argumentLiterals(statement, match.index + match[0].length));
  for (const match of code.matchAll(ROLE_NAME)) {
    const text = literalFrom(statement, match.index + match[0].length);
    if (text !== undefined) literals.push(text);
  }
  return literals.map(normalised);
}

function literalNames(literal: string, claim: TestRequirementClaim, quoted: readonly string[]): boolean {
  if (quoted.length > 0) return quoted.some((text) => literal.includes(text));
  const claimWords = new Set(wordsOf(claim.text).filter((word) => word.length >= 3 && !GENERIC_WORDS.has(word)).flatMap((word) => [word, singular(word)]));
  return wordsOf(literal.replace(/[-_]+/gu, " ")).some((word) => word.length >= 3 && !GENERIC_WORDS.has(word) && (claimWords.has(word) || claimWords.has(singular(word))));
}

/** Whether a statement is a positive look for the named thing: not negated, and either an expectation of presence or a `get`/`find` query (which throws when the thing is absent). */
function isPositive(statement: string): boolean {
  if (NEGATION.test(statement)) return false;
  return POSITIVE_QUERY.test(statement) || POSITIVE_MATCHER.test(statement);
}

/** How a test file stands to a claim: which statements name what it names, and whether one of them is positive. */
function namingOf(file: ChangedTestSource, claim: TestRequirementClaim, quoted: readonly string[]): { names: boolean; positive: boolean } {
  let names = false;
  let positive = false;
  for (const statement of statementsOf(file.source)) {
    if (!namingLiteralsOf(statement).some((literal) => literalNames(literal, claim, quoted))) continue;
    names = true;
    if (isPositive(statement)) positive = true;
  }
  return { names, positive };
}

const stemOf = (path: string): string => {
  const parts = path.replace(/\.[^./]+$/u, "").split("/");
  const last = parts[parts.length - 1] ?? "";
  return last === "index" ? (parts[parts.length - 2] ?? "") : last;
};

/** The modules a test file imports, as the last segment of each specifier. */
function importedStemsOf(source: string): Set<string> {
  const stems = new Set<string>();
  for (const match of source.matchAll(/(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/gu)) stems.add(stemOf(match[1] ?? ""));
  for (const match of source.matchAll(/^\s*(?:from|import)\s+([\w.]+)/gmu)) stems.add((match[1] ?? "").split(".").pop() ?? "");
  return stems;
}

const importsChangedSource = (file: ChangedTestSource, changedSources: readonly string[]): boolean => {
  const stems = importedStemsOf(file.source);
  return changedSources.some((path) => stemOf(path) !== "" && stems.has(stemOf(path)));
};

// ---- the verdict

type Verdict = Omit<TestRequirementVerdict, "claimId" | "checkIds">;
const verdictOf = (result: TestRequirementResult, reason: TestRequirementReason): Verdict => ({ result, reason });

/**
 * The checks linked to the claim that carry Rovara's own tests: TESTPROOF (the worker, which saw the change's own test files) has an item for the check that is not "not a test runner". A linter, a type check, the
 * project's existing suite with no new test behind it and CI have no such item, so a claim only they prove keeps the proof it has today.
 * FAIL CLOSED (Fable 1213 A1): the worker's measurement is what puts a check under the rule, NOT the broker's own list of changed test files. When the code host's list is empty or misses the test (an `e2e/` file, a colocated
 * `*_test.rb`, a list that came back empty), the claim is still judged here, and with no test to read it needs the independent review (T6) and never reads Proven without it.
 */
function backedChecksOf(claim: TestRequirementClaim, input: TestRequirementInput): string[] {
  const keeps = keepsOf(claim);
  return Object.entries(input.checkProves)
    .filter(([checkId, claimIds]) => claimIds.includes(claim.claimId) && (input.proofItems.some((item) => item.checkId === checkId && item.verdict !== "not_applicable") || (keeps && keepShownByControl(input.controlRuns, checkId, input.testLinks?.[claim.claimId]) !== undefined)))
    .map(([checkId]) => checkId);
}

/**
 * Whether the rule reads a requirement as one to keep. The same guard as the plan reading, kept here so no caller can lift it: a requirement that asks for something new is never one to keep, whatever the prediction.
 * C3c (W6): a requirement to keep is also judged here by a check with no item of its own (a run of the project's suite with no new test in it) when a trusted control run shows it (`keepShownByControl`, in `backedChecksOf`):
 * passed in C and in H by test id, then the review. Without one, such a check is none of this rule's business, as before.
 */
/** The plan's keep reading as the rule takes it: the words' veto (`asksForNewBehaviour`) applies unless the reading is the planner's keep tag (P3: the table then needs the reviewer's own `keep` for a Proven). */
const keepsOf = (claim: Pick<TestRequirementClaim, "keepsBehaviour" | "text" | "keepTagged">): boolean => claim.keepsBehaviour === true && (claim.keepTagged === true || !asksForNewBehaviour(claim.text));
/** `keepsOf`, for the review's inputs (`test-review-run.ts`): kept tests are sent only for a requirement the rule itself reads as one to keep, so the review never judges tests the rule does not read the row from. */
export const ruleReadsAsKeep = keepsOf;

/** How one TESTPROOF item reads, weakest last (a measurement against the claim is weaker than no answer): the one reading of what the test did on the original code (T2). */
const ITEM_ORDER = ["strong", "unclear", "old_code_does_not_build", "needed_new_code", "keep_needed_new_code", "keep_not_shown", "passes_without_change"] as const;
type ItemReading = (typeof ITEM_ORDER)[number];
function itemReading(item: TestRequirementItem): ItemReading {
  if (item.verdict === "proves_change") return "strong";
  if (item.verdict === "could_not_run_on_old" && (item.reason === "load_failure_on_old" || item.reason === "test_missing_on_old")) return "needed_new_code";
  if (item.verdict === "could_not_run_on_old" && item.reason === "old_code_does_not_build") return "old_code_does_not_build";
  if (item.verdict === "does_not_prove") return "passes_without_change";
  return "unclear";
}
const ITEM_VERDICT: Readonly<Record<Exclude<ItemReading, "strong">, Verdict>> = {
  needed_new_code: { result: "checked_not_proven", reason: "test_needed_new_code" },
  keep_needed_new_code: { result: "checked_not_proven", reason: "test_keep_needed_new_code" },
  keep_not_shown: { result: "checked_not_proven", reason: "test_keep_not_shown" },
  unclear: { result: "could_not_check", reason: "test_old_run_unclear" },
  old_code_does_not_build: { result: "could_not_check", reason: "test_old_code_does_not_build" },
  passes_without_change: { result: "checked_not_proven", reason: "test_passes_without_change" },
};

/**
 * T1 to T3: what the linked checks and TESTPROOF say, for any requirement. The checks are read one by one and the WEAKEST wins: one check that also passes without the change (or could not be told, or needed the
 * new code to load) keeps the claim from Proven, whatever another linked check measured. Only when every item measured an assertion failing on the original code does the claim go on (to T3, T4 to T6).
 */
function measuredVerdict(claimId: string, checkIds: readonly string[], input: TestRequirementInput, keeps: boolean): Verdict | undefined {
  const status = (checkId: string) => input.checkResults.find((result) => result.checkId === checkId)?.status;
  if (checkIds.some((checkId) => status(checkId) === "FAILED")) return verdictOf("failed", "test_failed_now");
  if (checkIds.some((checkId) => status(checkId) !== "PASS")) return verdictOf("could_not_check", "test_not_run");
  // C3b: for a requirement to keep, a check a trusted control run SHOWS it by (passed in C and in H, same test ids, none the change touched) is read from that run, not from TESTPROOF's items: those hold the change's new tests run on the
  // original code (B), which say nothing of the behaviour to keep (L1: a Go package whose new test file does not compile there). One whose control run shows the original code's own tests failing reads "not shown unchanged", whatever B says.
  const control = keeps ? controlReadingsOf(claimId, checkIds, input) : new Map<string, ControlKeepReading>();
  const itemChecks = checkIds.filter((checkId) => control.get(checkId)?.shown !== true);
  // Review P2 1216: the requirement's OWN linked tests in a check its control run shows still speak when one failed on the original code by an assertion (B, per test): the behaviour that test names was different there, so the check
  // is never shown unchanged by the requirement's other, kept tests. A linked test that could not build or load there (L1) says nothing here, as with no link.
  // Review of #2334: one that RAN there and stopped at code the change added (`new_code_missing_on_old`, now read per test) never reached what it says of the behaviour, and it may hold a changed result: it blocks too, as it did when it read `failed_on_old`.
  const linkedOnOld = [...control].flatMap(([checkId, reading]) => (reading.shown ? linkedTestItemsOf(input.testLinks?.[claimId], input.proofItems, checkId) ?? [] : [])).filter((item) => item.verdict === "proves_change").map(keepReading);
  const { items: claimItems, scopedChecks } = itemsOfClaim(claimId, itemChecks, input);
  const items = keeps ? keepItemsOf(claimItems, scopedChecks) : claimItems;
  // The requirement's linked tests are none of the new ones in every check read per test: its own test did not change, so it was never shown failing before. A check read as a whole beside it never stands in for the missing
  // test (review 12-13: otherwise the whole check's measurement proved a requirement whose named test never changed). A check shown by its control run is not read per test here (it is shown by its own tests).
  if (scopedChecks.length > 0 && !items.some((item) => scopedChecks.includes(item.checkId))) return verdictOf("checked_not_proven", "test_not_among_new");
  // A linked check with no item says nothing about the original code: that is no measurement, never a proof (a check read per test has its own items above; a check its control run reads has that reading).
  const unmeasured = itemChecks.filter((checkId) => !scopedChecks.includes(checkId) && !items.some((item) => item.checkId === checkId) && control.get(checkId) === undefined);
  const readings: ItemReading[] = [...items.map((item) => (keeps ? keepReading(item) : itemReading(item))), ...[...control.values()].map((reading): ItemReading => (reading.shown ? "strong" : "keep_not_shown")), ...linkedOnOld];
  const weakest = ITEM_ORDER.slice().reverse().find((reading) => readings.includes(reading));
  if (unmeasured.length > 0 && (weakest === undefined || weakest === "strong")) return ITEM_VERDICT.unclear;
  if (weakest !== undefined && weakest !== "strong") return ITEM_VERDICT[weakest];
  if (weakest === undefined) return ITEM_VERDICT.unclear;
  const weakened = input.weakening.some((entry) => checkIds.includes(entry.checkId) && (entry.skippedAfter > entry.skippedBefore || entry.absentOnNewCount > 0));
  return weakened ? verdictOf("checked_not_proven", "test_weakened_existing") : undefined;
}

/**
 * N4 (PROVEN-RATE-ANALYSIS-1214, cells W10 and X1, owner-approved): a requirement to KEEP behaviour ("numbers inside the range give the same results as before") is shown only by tests that PASSED on the unchanged code and pass now.
 * A test that failed there, or could not build or load there (`needs_change_to_load`: X1's existing tests in a class that did not compile on the old code read so), shows the old code behaving differently or not at all, never that the
 * behaviour stayed: it reads "not shown unchanged", never a proof, and never goes to the review. A passing test is still read through the review (it must exercise the behaviour and not be weakened by the change), and a skip that
 * rose or a test the change removed (T3) still blocks.
 */
function keepReading(item: TestRequirementItem): ItemReading {
  if (item.verdict === "does_not_prove") return item.reason === "passed_on_old" ? "strong" : "unclear";
  // E2E 1215 (X3): a test that failed on the old code ONLY because the function, route or module it tests is new in this change never ran the behaviour there, so it never says the behaviour changed: it needed the new code (still
  // not proven, and its own reason, `test_keep_needed_new_code`, so a keep row it holds is never let go as a detail). An assertion that failed there, or an existing test that needed the change to load (X1), still reads "not shown unchanged".
  if (item.verdict === "proves_change" && item.reason === "new_code_missing_on_old") return "keep_needed_new_code";
  const reading = item.verdict === "proves_change" ? "keep_not_shown" : itemReading(item);
  return reading === "needed_new_code" ? "keep_needed_new_code" : reading;
}

/** C3b: the control reading of each linked check of a requirement to keep that has one (`keepShownByControl`, with the requirement's own test links). */
function controlReadingsOf(claimId: string, checkIds: readonly string[], input: TestRequirementInput): Map<string, ControlKeepReading> {
  return new Map(checkIds.flatMap((checkId) => {
    const reading = keepShownByControl(input.controlRuns, checkId, input.testLinks?.[claimId]);
    return reading === undefined ? [] : [[checkId, reading] as const];
  }));
}

/**
 * N4: the items a requirement to keep is read from. A check read per test that is NOT linked to the requirement's own tests holds the change's new tests too (W10: `go test ./...` with the new out-of-range test beside the existing
 * in-range ones), and a new test failing on the old code says nothing about the behaviour to keep: only the check's tests that passed on the old code and pass now speak for it, when there are any. A linked test, and a check read as a
 * whole, speak as they are (a whole check that failed on the old code cannot show which tests passed there: not shown).
 */
function keepItemsOf(items: readonly TestRequirementItem[], scopedChecks: readonly string[]): TestRequirementItem[] {
  const byCheck = new Map<string, TestRequirementItem[]>();
  for (const item of items) byCheck.set(item.checkId, [...(byCheck.get(item.checkId) ?? []), item]);
  return [...byCheck.entries()].flatMap(([checkId, checkItems]) => {
    if (scopedChecks.includes(checkId)) return checkItems;
    const passing = checkItems.filter((item) => item.granularity === "test" && item.verdict === "does_not_prove" && item.reason === "passed_on_old");
    return passing.length > 0 ? passing : checkItems;
  });
}

/** The paths of the change's test files, as the rule reads them (`changeHolds`). */
const changedPathsOf = (input: Pick<TestRequirementInput, "changedTests">): string[] => input.changedTests.map((file) => file.path);

/** Whether a test id (`file::name`) is one a plan link names: the same id, a test file, or a test name (a file link may be a path suffix). */
export function testMatchesLink(testId: string, link: string, changedPaths?: readonly string[]): boolean {
  // A JUnit 5 report names a Java test `name()`, a plan link may not: the trailing empty brackets are not part of the name on either side.
  const plain = (text: string): string => text.trim().replace(/^\.\//u, "").replace(/\(\)$/u, "");
  const wanted = plain(link);
  if (wanted === "") return false;
  const id = plain(testId);
  const at = id.indexOf("::");
  const file = at < 0 ? "" : id.slice(0, at);
  const name = at < 0 ? id : id.slice(at + 2);
  if (wanted.includes("::")) return id === wanted || id.endsWith(`/${wanted}`) || sourceLinkMatches(file, name, wanted, changedPaths);
  return name === wanted || file === wanted || file.endsWith(`/${wanted}`) || wholeSourceFileHolds(file, wanted, changedPaths);
}

/** The source files of the languages whose test ids name a class or package, not a file (JUnit's `demo/CalcTest`, Go's import path): a plan link may still name the file. */
const CLASS_SOURCE = /\.(?:java|kt|groovy|scala)$/u;
const GO_TEST_SOURCE = /(?:^|\/)[^/]+_test\.go$/u;
const RUST_SOURCE = /\.rs$/u;
/** The folder a JVM build keeps one language's sources in (`src/test/java`, `src/integrationTest/kotlin`): the package path starts right after it. */
const CLASS_SOURCE_ROOT = /(?:^|\/)(?:java|kotlin|groovy|scala)$/u;

/**
 * Issue 2 (12-14): a `file::name` link that names the test's SOURCE file, for a test id that names its class or package instead. The names must be equal, and the link's file (without its extension) must END in the id's whole class
 * path (`src/test/java/demo/CalcTest.java` and `demo/CalcTest`): a class of the same name in another package never matches. A one-word class path (no package) is matched only when the link names no folder either, so a link to
 * `src/demo/CalcTest.java` never picks a default-package `CalcTest`. Go: the link's folder must end the id's import path (`pkg/calc_test.go` and `example.com/mod/pkg`); a link with no folder (the module's root package) never
 * matches, since the module path is not known here. A match only lets a requirement see its own test's measurement: it still needs `proves_change` and a passed review.
 */
function sourceLinkMatches(idFile: string, idName: string, link: string, changedPaths: readonly string[] | undefined): boolean {
  const at = link.indexOf("::");
  const linkFile = link.slice(0, at);
  const linkName = link.slice(at + 2);
  if (idFile === "" || linkName !== idName || idFile.includes("::") || !changeHolds(changedPaths, linkFile)) return false;
  if (GO_TEST_SOURCE.test(linkFile)) return goSourceMatches(idFile, linkFile);
  if (CLASS_SOURCE.test(linkFile) || RUST_SOURCE.test(linkFile)) return classSourceMatches(idFile, linkFile);
  return false;
}

/**
 * A link to a whole Java, Kotlin, Groovy or Scala test FILE (`src/test/java/demo/CalcGcdTest.java`, no `::name`): the tests it holds are the ids of its class, `demo/CalcGcdTest::name` (a nested class, `demo/CalcGcdTest$Zero`, is
 * declared in the same file). The same package-and-class rule as a `file::name` link (`classSourceMatches`): the link's path must END in the id's package and class after nothing but a source root, so a class of the same name in
 * another package never matches. A link with no folder (`CalcGcdTest.java`) names no package and matches nothing, and so does any other kind of file (Go's id is a package, which cannot say which file; a Rust or JS link keeps the
 * exact rule): unsure is no match, as before. A match only lets a requirement see its own test's measurement: it still needs `proves_change` and a passed review.
 */
function wholeSourceFileHolds(idFile: string, link: string, changedPaths: readonly string[] | undefined): boolean {
  if (!CLASS_SOURCE.test(link) || !link.includes("/") || !changeHolds(changedPaths, link)) return false;
  return classSourceMatches(idFile.replace(/\$.*$/u, ""), link);
}

/**
 * A test id of a JVM or Go test names a class or a package, never the module or the file, so the same class path can be in two modules of one repository. A source link (a whole file, or `file::name`) therefore speaks only for a test
 * file the change really holds: the path it names is one of the change's test files, or the end of one (a link may leave out the module), or the other way round. A link to a file the change did not touch never stands for another module's
 * class of the same name. The change's files not given, or none (their sources were not read): the rule as it was. Only where a link NAMES the tests that prove a requirement: the check that a requirement's linked test failed on the original
 * code (`linkedOnOld`) keeps the wider read, for a test the change did not touch can still be the one that blocks.
 */
function changeHolds(changedPaths: readonly string[] | undefined, linkFile: string): boolean {
  if (changedPaths === undefined || changedPaths.length === 0) return true;
  return changedPaths.some((path) => path === linkFile || path.endsWith(`/${linkFile}`) || linkFile.endsWith(`/${path}`));
}

/** Go: the link's folder must end the id's import path; a link with no folder never matches (see sourceLinkMatches). */
function goSourceMatches(idFile: string, linkFile: string): boolean {
  const folder = linkFile.includes("/") ? linkFile.slice(0, linkFile.lastIndexOf("/")) : "";
  return folder !== "" && (idFile === folder || idFile.endsWith(`/${folder}`));
}

/** JVM and Rust: the id's class path ends the link's path, after nothing but a source root (see sourceLinkMatches). */
function classSourceMatches(idFile: string, linkFile: string): boolean {
  const bare = linkFile.replace(CLASS_SOURCE, "").replace(RUST_SOURCE, "");
  // The id's class path ends the link's path (a package path: one word only when the link names no folder either), or the link's file names the class and the id ends in it (as a class-relative link does).
  // Review 1214: what is left of the link's path before the class path must be a source root (`src/test/java`, `app/src/test/kotlin`), never more package folders: `src/test/java/com/acme/demo/CalcTest.java` is the class
  // `com.acme.demo.CalcTest` and never matches `demo/CalcTest`, another package. A layout with another root does not match (Not proven, never a wrong test).
  if (bare === idFile || (!bare.includes("/") && idFile.endsWith(`/${bare}`))) return true;
  if (!idFile.includes("/") || !bare.endsWith(`/${idFile}`)) return false;
  const root = bare.slice(0, bare.length - idFile.length - 1);
  return RUST_SOURCE.test(linkFile) || CLASS_SOURCE_ROOT.test(root);
}

/**
 * The TESTPROOF items that speak for ONE requirement (per-test proof): for a requirement with plan links to its own tests, the per-test items of its linked tests in each check the worker read per test (`scopedChecks`: they may
 * have none, which is "not among the new tests"); every other check (no link, or no per-test report) speaks as a whole, as before.
 */
function itemsOfClaim(claimId: string, checkIds: readonly string[], input: TestRequirementInput): { items: TestRequirementItem[]; scopedChecks: string[] } {
  const items: TestRequirementItem[] = [];
  const scopedChecks: string[] = [];
  for (const checkId of checkIds) {
    const linked = linkedTestItemsOf(input.testLinks?.[claimId], input.proofItems, checkId, changedPathsOf(input));
    if (linked === undefined) { items.push(...input.proofItems.filter((item) => item.checkId === checkId && item.verdict !== "not_applicable")); continue; }
    scopedChecks.push(checkId);
    items.push(...linked);
  }
  return { items, scopedChecks };
}

/**
 * The per-test items of ONE check that speak for a requirement with plan links (`links`): the new or changed tests of that check the links name (possibly none: "not among the new tests"). Undefined when the check is read as a
 * whole for it: the requirement has no link, or the check wrote no per-test report. The rule (T1 to T3) and the review (T6) read the same tests through this one function.
 */
export function linkedTestItemsOf(links: readonly string[] | undefined, items: readonly TestRequirementItem[], checkId: string, changedPaths?: readonly string[]): TestRequirementItem[] | undefined {
  const perTest = items.filter((item) => item.checkId === checkId && item.verdict !== "not_applicable" && item.granularity === "test" && item.test !== undefined);
  if (links === undefined || links.length === 0 || perTest.length === 0) return undefined;
  return perTest.filter((item) => links.some((link) => testMatchesLink(item.test!, link, changedPaths)));
}

/**
 * Where the review's answer for ONE requirement on one check is kept (per-test proof 1213; every requirement since REVIEW PER REQUIREMENT 1214): the reviewer answers each requirement it is shown by its id, and the answer is kept
 * under this key, so no answer ever stands for a requirement it was not given. A requirement read from its own linked tests is reviewed on its own, told exactly which tests are its proof.
 */
export const testReviewKeyForRequirement = (checkId: string, claimId: string): string => `check:${checkId}#claim:${claimId}`;

/** T4 and T5: a visual requirement's test has to name the thing, be about the change and hold a positive expectation. */
function visualVerdict(claim: TestRequirementClaim, input: TestRequirementInput): Verdict | undefined {
  // Rule N reads DOM queries: with no screen to look at (a unit test of a function) and no page or route named, there is nothing for it to read, and the test stands on T1 to T3 and the review.
  if (!PAGE_NAMED_TEXT.test(claim.text) && !input.changedTests.some((file) => UI_TEST_API.test(file.source))) return undefined;
  const quoted = quotedTextsOf(claim.text);
  const naming = input.changedTests.map((file) => ({ file, ...namingOf(file, claim, quoted) })).filter((entry) => entry.names);
  if (naming.length === 0) return verdictOf("checked_not_proven", "test_does_not_name_requirement");
  const aboutChange = naming.filter((entry) => importsChangedSource(entry.file, input.changedSources));
  if (aboutChange.length === 0) return verdictOf("checked_not_proven", "test_not_about_the_change");
  return aboutChange.some((entry) => entry.positive) ? undefined : verdictOf("checked_not_proven", "test_negative_only");
}

const MEMBER_ROLE = /\b(?:members?|viewers?|guests?|non[- ]?admins?|unprivileged|read[- ]?only|regular user|basic user)\b/iu;
const REFUSAL_EXPECTATION = /\b(?:403|401|forbidden|unauthori[sz]ed|permission[_ ]denied|not[_ ]allowed|refus\w*|denied|rejects?\b|toThrow|assertRaises|pytest\.raises|to_raise|expect_err|ErrorKind::|status(?:Code)?\)?\s*\.?(?:toBe|toEqual|==)\s*\(?\s*4(?:01|03))/iu;

/**
 * T5b: a refusal requirement's test calls the action as a member and expects a refusal, in a changed test file that is about the change (imports a source file the change touched). The role word and the refusal
 * expectation are read from the test's own text; whatever cannot be read does not count (the claim reads "checked, not proven"). The fail-before and pass-after measurement (T1 to T3) already ran.
 */
function refusalVerdict(input: TestRequirementInput): Verdict | undefined {
  const aboutChange = input.changedTests.filter((file) => importsChangedSource(file, input.changedSources));
  const asMemberRefused = aboutChange.some((file) => MEMBER_ROLE.test(file.source) && REFUSAL_EXPECTATION.test(file.source));
  return asMemberRefused ? undefined : verdictOf("checked_not_proven", "test_not_a_refusal");
}

/** The kept failures of a review that mean the install cannot review at all (no reviewer to call, no meter to price the call, no model the checking stage may use): "isn't set up", never "nobody has reviewed". */
export const REVIEW_NOT_SET_UP_FAILURES: ReadonlySet<string> = new Set(["no_reviewer", "no_meter", "no_model"]);

/**
 * The key a review of one test check was kept under before REVIEW PER REQUIREMENT (1214): one verdict for every requirement the check covered, whether it was shown them or not. It is NEVER read as a requirement's review
 * (`reviewVerdict` reads `testReviewKeyForRequirement` only), and a row that still holds one is older than `TEST_REVIEW_RULES_VERSION` and is asked again. Kept only so a reader can name what an old row held.
 */
export const testReviewKey = (checkId: string): string => `check:${checkId}`;

/** The review of a check for a requirement: the one kept, or, where the check ran none of the change's tests (`checksWithNoTests`) and no control run shows the requirement on it, that there is nothing to review (never asked, never kept). */
function reviewOfCheck(claim: TestRequirementInput["claims"][number], checkId: string, input: TestRequirementInput): TestReviewOutcome | undefined {
  return input.reviews[testReviewKeyForRequirement(checkId, claim.claimId)] ?? (nothingToReview(claim, checkId, input) ? { ran: false, failure: "empty" } : undefined);
}
const nothingToReview = (claim: TestRequirementInput["claims"][number], checkId: string, input: TestRequirementInput): boolean =>
  input.checksWithNoTests?.includes(checkId) === true && !(keepsOf(claim) && keepShownByControl(input.controlRuns, checkId, input.testLinks?.[claim.claimId])?.shown === true);

/**
 * The checks whose review decides the requirement: every one, less an undoubted check with nothing to review and no answer kept, where another undoubted check has tests of its own to review (the project's suite beside the check that names
 * the new test). It says nothing of those tests, so it does not cancel them; it must still have passed (`measuredVerdict` reads every check). An answer that was kept, whatever it says, and a review still owed always count, but for the one
 * case of a requirement to keep in `standsAsideForOwnTests`.
 */
function checksToReview(claim: TestRequirementInput["claims"][number], checkIds: readonly string[], input: TestRequirementInput): readonly string[] {
  const aside = standsAsideForOwnTests(claim, checkIds, input);
  return checksWithSomethingToReview(claim, checkIds.filter((checkId) => !aside.has(checkId)), input);
}

const outcomeOf = (claim: TestRequirementInput["claims"][number], checkId: string, input: TestRequirementInput): boolean | undefined => {
  const review = input.reviews[testReviewKeyForRequirement(checkId, claim.claimId)];
  return review?.ran === true ? testReviewPasses(review.verdict) : undefined;
};

/**
 * Whether every control run of a check MEASURED that it ran only tests the change did not touch, and that all of them still pass: both reports read, the old code's run passed, no test that passed there fails now, and each test that
 * passes now also passed there in a file the change left alone (`keptPassedCount` equals `headPassedCount`). No control run, or one that does not say, is no.
 */
function measuredOldTestsOnly(checkId: string, input: TestRequirementInput): boolean {
  const runs = (input.controlRuns ?? []).filter((run) => run.checkId === checkId);
  return runs.length > 0 && runs.every((run) => run.after === "passed" && run.tests === "read" && run.regressedCount === 0 && run.keptPassedCount !== undefined && run.keptPassedCount > 0 && run.keptPassedCount === run.headPassedCount);
}

/**
 * Owner 2026-12-30, requirements to KEEP only: the checks whose FAILED review does not count, because they ran none of the change's own tests and another check that did run them passed its review for this requirement. A narrow old check
 * (two existing cases) often covers a requirement in part; a review that says so is no word against the change's own characterization tests. The one that passed must have no doubt about THIS requirement, answered or not (a doubt that names only
 * others is not about it); the one standing aside must have none at all, and the one standing aside is only let go on measurements: old tests
 * alone, all still passing (`measuredOldTestsOnly`), and compared for weakened tests (`weakening` has an entry for it). `measuredVerdict` still reads it as every check: a failed run, a regression or a weakened test blocks as before. A review
 * still owed, or one that could not run, counts as before.
 */
function standsAsideForOwnTests(claim: TestRequirementInput["claims"][number], checkIds: readonly string[], input: TestRequirementInput): ReadonlySet<string> {
  // A reviewer that read the requirement as something other than one to keep disputes this very reading.
  const disputed = checkIds.some((checkId) => { const review = input.reviews[testReviewKeyForRequirement(checkId, claim.claimId)]; return review?.ran === true && (review.verdict.kind ?? "keep") !== "keep"; });
  if (!keepsOf(claim) || disputed) return new Set();
  const undoubted = checkIds.filter((checkId) => input.doubtedChecks?.includes(checkId) !== true);
  const ranOwn = (checkId: string): boolean => input.checksWithOwnTests?.includes(checkId) === true;
  // A command that names a changed test file, or its folder, may still have run old tests alone (`-t "old case"`, a folder where only a fixture or a helper is new): it must be known to have run a test of the change.
  const doubtedHere = (checkId: string): boolean => !undoubted.includes(checkId) && input.doubtedFor?.[checkId]?.includes(claim.claimId) !== false;
  if (!checkIds.some((checkId) => !doubtedHere(checkId) && input.checksWithNewTests?.includes(checkId) === true && !measuredOldTestsOnly(checkId, input) && outcomeOf(claim, checkId, input) === true)) return new Set();
  return new Set(undoubted.filter((checkId) => outcomeOf(claim, checkId, input) === false && !ranOwn(checkId) && measuredOldTestsOnly(checkId, input) && input.weakening.some((entry) => entry.checkId === checkId)));
}

/** The checks left once those with nothing to review are taken out (see `checksToReview`). */
function checksWithSomethingToReview(claim: TestRequirementInput["claims"][number], checkIds: readonly string[], input: TestRequirementInput): readonly string[] {
  const undoubted = checkIds.filter((checkId) => input.doubtedChecks?.includes(checkId) !== true);
  if (undoubted.every((checkId) => nothingToReview(claim, checkId, input))) return checkIds;
  return checkIds.filter((checkId) => !undoubted.includes(checkId) || !nothingToReview(claim, checkId, input) || input.reviews[testReviewKeyForRequirement(checkId, claim.claimId)] !== undefined);
}

/**
 * T6: the independent review of every test check linked to the requirement. Every other rule has to pass first, so a test that fails them is never paid for a review. The weakest review wins: a review that failed, then one
 * that could not run, then one not asked yet; only when every linked test passed its review is the requirement Proven.
 */
function reviewVerdict(claim: TestRequirementInput["claims"][number], checkIds: readonly string[], input: TestRequirementInput, provenReason: TestRequirementReason): { verdict: Verdict; review?: TestReviewOutcome } {
  // REVIEW PER REQUIREMENT (1214): a requirement answers only through the answer the reviewer gave for ITS id, on each of its checks: never another requirement's answer, never a check's shared verdict, never an older row's.
  // A requirement the reviewer was not shown, or did not answer, has no entry here and reads "not asked" or "couldn't check", never Proven.
  const reviews = checkIds.map((checkId) => reviewOfCheck(claim, checkId, input));
  const failed = reviews.find((review) => review?.ran === true && !testReviewPasses(review.verdict));
  if (failed !== undefined) return { verdict: verdictOf("checked_not_proven", "review_failed"), review: failed };
  const notRun = reviews.find((review) => review?.ran === false);
  if (notRun?.ran === false) return { verdict: verdictOf("could_not_check", REVIEW_NOT_SET_UP_FAILURES.has(notRun.failure) ? "review_not_set_up" : "review_not_checked"), review: notRun };
  const passed = reviews[0];
  if (passed === undefined || reviews.some((review) => review === undefined)) return { verdict: verdictOf("could_not_check", "review_not_asked") };
  return { verdict: verdictOf("proven", provenReason), review: passed };
}

/** The changed test files a requirement's own checks ran; every one of them where one of its checks is not known. */
function testsOfChecks(input: TestRequirementInput, checkIds: readonly string[]): readonly ChangedTestSource[] {
  const ran = checkIds.map((checkId) => input.checkTestFiles?.[checkId]);
  return ran.some((files) => files === undefined) ? input.changedTests : input.changedTests.filter((file) => ran.some((files) => files!.includes(file.path)));
}

/** The verdict a refusal or a visual requirement decides before any review is asked (none while the review is pending, or for any other requirement). */
function kindVerdict(claim: TestRequirementInput["claims"][number], whole: TestRequirementInput, checkIds: readonly string[]): Verdict | undefined {
  if (whole.reviewPending === true) return undefined;
  const input = { ...whole, changedTests: testsOfChecks(whole, checkIds) };
  if (claim.refusal === true) return refusalVerdict(input);
  if (!claim.visual) return undefined;
  // Issue 8a: a proven page check of this very requirement already showed the screen change; only the visual naming rule gives way (the measurement above and the review below still decide).
  if (claim.pageProven === true) return undefined;
  const visual = visualVerdict(claim, input);
  // A requirement a person judges from pictures, with no picture taken: a visual test that does not name it is not the finding, the missing pictures are. A test that passes the visual rule is read as before.
  return claim.judgedFromPictures === true && input.noPictures === true && visual?.result === "checked_not_proven" ? verdictOf("could_not_check", "no_pictures_to_judge") : visual;
}

/** The reason a reviewed test proves the requirement: it failed before and passes now, or (a requirement to keep) behaviour is unchanged, with the plan's wrong prediction said. */
const provenReasonOf = (claim: TestRequirementInput["claims"][number], unchanged: boolean): TestRequirementReason =>
  !unchanged ? "test_failed_before_passes_now" : claim.predictionWrong === true ? "test_unchanged_prediction_wrong" : "test_unchanged_passes_both";

/**
 * One verdict per claim that a check carrying Rovara's own tests is linked to, in the order of `claims`. Any other claim has none here (its proof is the proof table's own reading). The checks of one
 * claim are judged together: the claim is only as proven as its weakest link (`measuredVerdict`), and a failure of any is the claim's failure.
 */
export function testRequirementProofOf(input: TestRequirementInput): TestRequirementVerdict[] {
  const verdicts: TestRequirementVerdict[] = [];
  for (const claim of input.claims) {
    // A requirement that asks for a process is none of this rule's business: a test of the code does not run it (the run record shows it, or nothing does).
    if (claim.process === true) continue;
    const checkIds = backedChecksOf(claim, input);
    if (checkIds.length === 0) continue;
    const keeps = keepsOf(claim);
    const reviewed = checksToReview(claim, checkIds, input);
    const early = measuredVerdict(claim.claimId, checkIds, input, keeps) ?? kindVerdict(claim, input, reviewed);
    const { items, scopedChecks } = itemsOfClaim(claim.claimId, checkIds, input);
    // A requirement to keep reads "behaviour unchanged" when a linked test passed on the original code; one a linked test failed on there reads as any other.
    const unchanged = keeps && (items.some((item) => item.verdict === "does_not_prove") || checkIds.some((checkId) => keepShownByControl(input.controlRuns, checkId, input.testLinks?.[claim.claimId])?.shown === true));
    const decided = early === undefined ? reviewVerdict(claim, reviewed, input, provenReasonOf(claim, unchanged)) : { verdict: early };
    // Read from the whole check (no link, or no per-test report) rather than from the requirement's own tests: the review matched the requirement to the test, and it says so.
    const byReviewer = decided.verdict.result === "proven" && checkIds.some((checkId) => !scopedChecks.includes(checkId));
    verdicts.push({ claimId: claim.claimId, ...decided.verdict, checkIds, ...(decided.review === undefined ? {} : { review: decided.review }), ...(byReviewer ? { matchedByReviewer: true as const } : {}) });
  }
  return verdicts;
}
