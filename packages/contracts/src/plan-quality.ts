import { z } from "zod";
import { BROWSER_RUNNER_WORDS } from "./browser-runner-words.js";
import { CHECK_BASE_SHA_PLACEHOLDER } from "./check-base-sha.js";
import { E2E_DISPLAY_ASSERTION_KINDS } from "./e2e-view-node.js";
import { PLAN_ONE_SCREEN_MAX_CHARS, planTooBigSentence } from "./plan-one-screen.js";
import type { SignUpSetupProblem } from "./signed-in-sign-up-setup.js";

/**
 * Plan quality findings: what the broker's plan self-check says is wrong, or missing, in a coding plan that parsed.
 * A finding is fixed codes and IDs only; both of its sentences are built here from fixed text and those IDs, so model
 * text (a label, a command, an expected value) can never reach Slack or the next planner prompt through a finding.
 */

export const PLAN_QUALITY_CODES = [
  /** A requested target runs the app but the plan selects no stand-in service (mock) for it, though the planning context offers one. */
  "mock-missing-for-target",
  /** A scenario lists a component as real that the plan also mocks on the same target (approval refuses that). */
  "real-component-mocked",
  /** An AI navigation step may take more actions than the request (or the route) allows. */
  "agent-budget-exceeded",
  /** A claim that says something is hidden has no scenario asserting it is not visible. */
  "hidden-assertion-missing",
  /** The plan says no check applies, so its claims have no proof (shown to the owner; not worth an automatic revision). */
  "checks-waived",
  /** A claim or Not changing entry that no check proves. */
  "claim-not-covered",
  /** A claim of a task that changes more than documentation, proved only by checks that read files (never a Not changing entry). */
  "claim-static-only",
  /** A requirement about what code does, proved only by one-off programs on the command line (`node -e`, `python3 -c`), never by a test or a call. Shown on the card; the planner revises the plan once for it. */
  "claim-one-off-only",
  /** The plan (or the request) needs a step or assertion kind that this project revision does not offer. */
  "e2e-kind-unavailable",
  /** The plan (or the request) needs a target that cannot run application scenarios now. */
  "e2e-target-unavailable",
  /** A proposed check's command is of a form known to give the wrong answer. */
  "check-command-lint",
  /** A proposed check could not run on the unchanged code (written by the dry run). */
  "check-broken-on-base",
  /** A proposed check did not do on the unchanged code what the plan predicted (written by the dry run). */
  "check-base-mismatch",
  /** A scenario that proves a Not changing entry fails on the unchanged code (written by the grounding round). */
  "scenario-base-mismatch",
  /** A requirement about who may do or see something (a role or permission) has no claim that a person without it is refused when calling the action directly (the server, not the screen), and no explicit "no check, reads Not proven" for it. A hidden button is not a locked door. */
  "permission-server-claim-missing",
  /** The app starts and a requirement names a page that needs no sign-in, but no page check proves it (rung 2 has no producer if the planner never writes one). Shown on the card and never blocks; the planner revises the plan once for it. */
  "page-check-missing",
  /** A page check looks for nothing the requirement it proves names (or only for the page's own title or a common word), so it cannot prove it. Shown on the card and never blocks; the planner revises the plan once for it. */
  "page-check-not-naming",
  /**
   * BV3: a measure check (`pageMeasures`) the proof rule could never decide as planned: it names a colour word or a screen size the measure policy does not define (`unknown-term`), it is read at a width that none of the requirements it
   * proves names (`width-not-named`, B5), or a requirement names a width that none of its measure checks is read at (`width-not-checked`). Shown on the card and never blocks; the planner revises the plan once for it.
   */
  "page-measure-invalid",
  /**
   * The role-check rule (BV6 review finding 3): a member's `hidden` expectation is on a page where the admin's positive for the same requirement is not, so it contrasts nothing (the member could be refused a page the admin never
   * looked at). Shown on the card and never blocks; the planner revises the plan once for it.
   */
  "role-contrast-mismatch",
  /** A file the plan changes holds a prompt (by its path), but the plan has no `promptChecks` and no `noCheck` reason for the requirements: the change cannot be proved on the AI's behaviour. Shown on the card and never blocks; the planner revises the plan once for it. */
  "prompt-check-missing",
  /** A check runs a test file, and the plan creates every file that test could load: on the unchanged code the test cannot load, so the rule will say it needed new code and never prove the claim. Shown on the card, never revised by itself, never blocks. */
  "test-needs-new-files",
  /** The app signs in through its own sign-up form and the plan has signed-in checks, but no `signUpSetup` says how a role's test account is made. Shown on the card; the planner revises the plan once for it. */
  "sign-up-setup-missing",
  /** The plan's `signUpSetup` read, but cannot tell the roles apart or has no mail settings for a confirmation it asks for. Shown on the card; the planner revises the plan once for it. */
  "sign-up-setup-invalid",
  /** A level 1 requirement names a file path instead of what a person can see or do. Shown on the card, never blocks; the planner revises the plan once for it. */
  "claim-names-path",
  /** A requirement that says behaviour stays the same (a refactor, a move) is proved by a check the plan predicts will FAIL on the unchanged code. A test of unchanged behaviour passes there: its prediction should be "pass". Shown on the card; the planner revises the plan once for it. */
  "keep-claim-expects-fail",
  /**
   * A requirement that asks for a process ("run the whole suite and report it", "tell me...", "investigate...") is proved by a check that runs a test of the code. A test of the code does not run that process (trial 4 W7), so the plan must
   * prove it from the run itself (a run of the project's test suite) or leave it unlinked. Shown on the card; the planner revises the plan once for it.
   */
  "process-claim-test-linked",
  /** The plan is more than fits on one screen (about 1,500 characters): shown on the card, never blocks and is not revised by itself. */
  "plan-too-big",
  /**
   * Per-test proof (owner 2026-12-13): a claim a check that runs tests proves has no `provesTests` entry naming its own test, so Rovara cannot tie the claim to a test by name: the reviewer matches it instead, and the claim says so.
   * Shown on the card, never blocks and is not revised by itself (an older worker's plan parser would refuse the member).
   */
  "proves-tests-missing",
  /**
   * REVIEW PER REQUIREMENT (complete retest 1214, fix 2): a claim that names code structure (a file, "uses strings.Fields", "delegates to", "`__all__` gains", "the comment is updated") is linked to a check that runs a test of the
   * code. A behaviour test does not check how the code is written, so the review fails that claim (W3, W4, W5, X5, X9). Such a claim is a design note or a fact read from the file, not a test-proved requirement. Shown on the card;
   * the planner revises the plan once for it. Owner decision 1a (2026-12-14): the planner writes behaviour only, so this goes back BEFORE the owner sees the plan (revisable), and its one fix (move the requirement out: the file to
   * filesChanged, the how beside the requirement it serves; nothing the request asked for is deleted, PLAN ROWS 1227) leaves no `claim-not-covered`, `claim-static-only` or `claim-names-path` behind.
   */
  "implementation-claim-test-linked",
  /**
   * Issue 8b(i), owner 12-14: a claim that asks for a heading level, an exact order or a position in the markup ("a level-2 heading placed between the title and the table") is proved only by a check that runs a test. A page check cannot
   * assert a level or an order, and the visual naming rule cannot read a test that matches served markup, so it would read Not proven. A built-in file check that reads the markup proves it. Shown on the card; the planner revises once.
   */
  "structure-claim-test-linked",
  /**
   * Batch B2: a claim's kind tag (`PlanClaim.kind`) does not match the claim's own checks. A behaviour claim needs a check that runs code and fails today (or a browser, scenario or AI behaviour check); a keep claim a check that runs today's
   * tests, predicted to pass; a file-text claim a check that reads the file; a detail claim is a sub-claim whose parts are details too. Read from the plan's own links and predictions only, never from the claim's words. Shown on the card; the planner
   * revises the plan once. Its fix always includes a tag that matches the checks as they are, which no other finding reads, so it never sends the plan back and forth with another one.
   */
  "requirement-kind-mismatch",
  /**
   * DEEP-CHECK-1220 Issue 2 (owner 12-20): a requirement that the change's new tests are part of the project's own test run (`isRunInclusionRequirement`, or tagged `run-inclusion`) is mapped to a rule that can never prove it: tagged another kind,
   * tagged run-inclusion in words the run-record rule does not read, or named in proves by a check other than the project's own whole-suite run (a test of the code passes on the unchanged code too, or never loads there). Only the run record
   * shows it. Revisable (a must-fix, never a note); its fix is a tag, a wording and a link, which no other finding reads.
   */
  "run-inclusion-claim-mismapped",
  /**
   * DEEP-CHECK-1220 Issue 2d (owner 12-20): a requirement tagged `placement` names no file path, or is named in proves by a check (or a browser, scenario or AI behaviour check). Only the change's own file list shows where a file is; no check
   * can. Revisable (a must-fix, never a note).
   */
  "placement-claim-mismapped",
  /**
   * PLAN ROWS 1227 (A1): a requirement the planner tagged `detail` says where code goes or how it is built, which no test shows and the person did not ask for. Sent back to move out of the requirements, never to be deleted: the file goes in
   * `filesChanged`, the rest beside the requirement it serves. Revisable; its fix is a move, which no other finding reads.
   */
  "structure-claim-not-requirement",
  /**
   * PLAN ROWS 1227 (A1, the exception): a `detail` requirement names a place or a name that the person's own request names. The request asked for it, so it stays a requirement and must be checkable as one (a `placement` row of the file's path, or
   * a file-text row with a check). Revisable.
   */
  "asked-place-not-placement",
  /**
   * PLAN ROWS 1227 (C2): a requirement that says behaviour still works, is kept or stays as before is tagged `behaviour` (new behaviour: fails today). It is a keep: sent back to be tagged `keep` and to get a test that passes today. Revisable; it is
   * never to be dropped, and `keep-claim-dropped` says so when the revised plan no longer has it.
   */
  "keep-claim-tagged-new",
  /**
   * PLAN ROWS 1227: a requirement sent back for `keep-claim-tagged-new` is gone from the revised plan. Nothing the person asked for may vanish through a send-back: the owner is told. Not revisable (the one revision is spent).
   */
  "keep-claim-dropped",
  /**
   * PLAN ROWS 1227: the person's request names a file path, a name in code, a quoted text or a number with a unit that nothing in the plan mentions (no requirement, no file, no step, no check). A part of the request lost its row. Revisable: the
   * planner writes the part back; asked of a first plan only (a plan written after the owner's comments may have dropped it on purpose).
   */
  "request-part-lost",
] as const;
export type PlanQualityCode = (typeof PLAN_QUALITY_CODES)[number];

/** The forms of command `check-command-lint` knows. */
export const PLAN_QUALITY_LINTS = [
  "reads-code-text",
  "text-by-script",
  "grep-files-without-match-count",
  "grep-files-without-match",
  "grep-count-absence",
  "grep-absence",
  "grep-invert-match",
  "grep-count",
  "wc-line-count",
  "git-worktree-state",
  "base-sha-literal",
  "script-escaped-quote",
  "script-split-argument",
  "exit-ignores-match",
  "quoted-literal",
  "unverified-runner",
] as const;
export type PlanQualityLint = (typeof PLAN_QUALITY_LINTS)[number];

/** Why a target cannot run application scenarios, as the planning context names it (anything else reads as `runtime-unavailable`). */
export const PLAN_QUALITY_TARGET_REASONS = ["runtime-unavailable", "no-launch-recipe", "needs-project-contract", "runtime-not-ready", "no-source-identity", "no-account-definition", "not-offered", "no-browser-runner"] as const;
export type PlanQualityTargetReason = (typeof PLAN_QUALITY_TARGET_REASONS)[number];

/** Findings the planner can fix by writing the plan again; the others need a person (or a new project revision). */
const REVISABLE: Record<PlanQualityCode, boolean> = {
  "mock-missing-for-target": true,
  "real-component-mocked": true,
  "agent-budget-exceeded": true,
  "hidden-assertion-missing": true,
  "checks-waived": false,
  "claim-not-covered": true,
  "claim-static-only": true,
  "claim-one-off-only": true,
  "e2e-kind-unavailable": false,
  "e2e-target-unavailable": false,
  "check-command-lint": true,
  "check-broken-on-base": true,
  "check-base-mismatch": true,
  "scenario-base-mismatch": true,
  "permission-server-claim-missing": true,
  "page-check-missing": true,
  "page-check-not-naming": true,
  "page-measure-invalid": true,
  "role-contrast-mismatch": true,
  "prompt-check-missing": true,
  "test-needs-new-files": false,
  "sign-up-setup-missing": true,
  "sign-up-setup-invalid": true,
  "claim-names-path": true,
  "keep-claim-expects-fail": true,
  "process-claim-test-linked": true,
  "plan-too-big": false,
  "proves-tests-missing": false,
  "implementation-claim-test-linked": true,
  "structure-claim-test-linked": true,
  "requirement-kind-mismatch": true,
  "run-inclusion-claim-mismapped": true,
  "placement-claim-mismapped": true,
  "structure-claim-not-requirement": true,
  "asked-place-not-placement": true,
  "keep-claim-tagged-new": true,
  "keep-claim-dropped": false,
  "request-part-lost": true,
};

const FindingIds = z.array(z.string().min(1).max(120)).max(32).optional();
export const PlanQualityFindingSchema = z.object({
  code: z.enum(PLAN_QUALITY_CODES),
  revisable: z.boolean(),
  scenarioIds: FindingIds,
  targetIds: FindingIds,
  claimIds: FindingIds,
  checkIds: FindingIds,
  fixtureIds: FindingIds,
  /** The step or assertion kinds an `e2e-kind-unavailable` finding names. */
  kinds: FindingIds,
  lint: z.enum(PLAN_QUALITY_LINTS).optional(),
  /** The most actions an agent step may take (`agent-budget-exceeded`). */
  limit: z.number().int().min(1).max(100).optional(),
  /** How many claims and Not changing entries a `checks-waived` finding leaves without proof. */
  count: z.number().int().min(0).max(100_000).optional(),
  targetReason: z.enum(PLAN_QUALITY_TARGET_REASONS).optional(),
  /** T7b: the scenario steps a `scenario-base-mismatch` finding names: the scenario, the assertion kind that failed and, when the verification names it, the step. Fixed fields only. */
  steps: z.array(z.object({ scenarioId: z.string().min(1).max(120), assertionKind: z.enum(E2E_DISPLAY_ASSERTION_KINDS), stepIndex: z.number().int().min(0).max(1_000).optional(), /** What the plan itself expects (its own words, escaped, at most 80 characters); never the app's value. */ expected: z.string().min(1).max(80).optional() }).strict()).max(32).optional(),
  /** For the owner: one fixed sentence. */
  ownerSentence: z.string().min(1).max(1_000),
  /** For the planner's next prompt: one line from plan IDs and fixed text. */
  plannerLine: z.string().min(1).max(1_000),
}).strict();
export type PlanQualityFinding = z.infer<typeof PlanQualityFindingSchema>;

export type PlanQualityFindingInput = {
  code: PlanQualityCode;
  scenarioIds?: readonly string[];
  targetIds?: readonly string[];
  claimIds?: readonly string[];
  checkIds?: readonly string[];
  fixtureIds?: readonly string[];
  kinds?: readonly string[];
  lint?: PlanQualityLint;
  limit?: number;
  count?: number;
  targetReason?: PlanQualityTargetReason;
  /** `check-base-mismatch` only, and only in the planner's line (never stored as a member): what each check gave on the unchanged code, so the planner can tell which of its two statements is wrong. */
  observed?: Readonly<Record<string, "passed" | "failed">>;
  /** `page-check-missing` only, and only in the planner's line (never stored as a member): the app's pages, when the requirements name none. */
  pages?: readonly string[];
  /** `page-check-missing` only, and only in the planner's line: the planner was asked for measure checks too, so a requirement about how a page looks is a measure check, not `noCheck` "appearance". */
  measures?: boolean;
  steps?: ReadonlyArray<{ scenarioId: string; assertionKind: (typeof E2E_DISPLAY_ASSERTION_KINDS)[number]; stepIndex?: number; expected?: string }>;
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const SHOWN_IDS = 5;
const SHOWN_PAGES = 5;
/** IDs as words: an ID with odd characters shows as "(unnamed)"; past five, "and N more". */
/**
 * Review TP-2309 follow-up 1 (owner 12-20): the planner line of `run-inclusion-claim-mismapped` for a worker whose plan parser does not know the run-inclusion kind (it does not list "task.requirementKinds.v2" and would refuse a plan that
 * carried it). The same fix, without the new tag: the claim keeps no kind (the proof reads its words, `isRunInclusionRequirement`). `ids` is the line's own id list as written. The broker's delivery puts this line in place of the v2 one
 * (`withoutNewRequirementKindsText`); a `placement-claim-mismapped` line is dropped there (only a v2 plan can carry the placement tag).
 */
export function runInclusionLineWithoutNewKinds(ids: string): string {
  return `run-inclusion-claim-mismapped: ${ids} says the new tests are part of the project's own test run. A test of the code cannot show that (it passes, or cannot load, on today's code either way); Rovara shows it from the project's own test command, unchanged, listing passing tests from the new test file. Leave out \`kind\` and \`kindReason\` for each of these claims, word it as "The tests in <the new test file> run as part of the project's test command", name only the project's own test-suite check for it in proves (one of the project's checks, never a proposed one) or no check, and never change the project's test command or its config for it.`;
}

function idList(ids: readonly string[] | undefined): string {
  const safe = (ids ?? []).map((id) => (SAFE_ID.test(id) ? id : "(unnamed)"));
  if (safe.length === 0) return "(none)";
  return safe.length <= SHOWN_IDS ? safe.join(", ") : `${safe.slice(0, SHOWN_IDS).join(", ")} and ${safe.length - SHOWN_IDS} more`;
}

/** A claim ID as the owner reads it: `nc2` is the second Not changing entry. */
function claimWords(ids: readonly string[] | undefined): string {
  return idList(ids).replace(/\bnc([1-9][0-9]{0,2})\b/g, "Not changing $1");
}

/** The problems of a sign-up setup that read, as fixed words for the owner and for the planner. */
const SIGN_UP_PROBLEM_WORDS: Readonly<Record<SignUpSetupProblem, string>> = {
  role_missing: "a role the signed-in checks use has no setup",
  roles_not_told_apart: "two roles sign up through the form and neither has a command that sets its role, so they would be the same person",
  mail_missing: "a sign-up confirms by email but the plan names no mail settings",
  mail_unused: "mail settings are named but no sign-up confirms by email",
};
const SIGN_UP_PROBLEM_PLANNER: Readonly<Record<SignUpSetupProblem, string>> = {
  role_missing: "A role a signed-in check uses has no entry in `signUpSetup.roles`; add one for it.",
  roles_not_told_apart: "Two roles sign up through the form and neither has a `setRole` command, so a fresh sign-up gives both the app's default role. Give every role but one a `setRole` command, or make its account with how \"command\".",
  mail_missing: "A form sign-up has confirmByEmail true but `signUpSetup.mail` is missing. Name the setting or settings the app reads for its mail server (hostEnv and portEnv, or urlEnv), read from the repository.",
  mail_unused: "`signUpSetup.mail` is given but no sign-up has confirmByEmail true. Remove it, or set confirmByEmail on the sign-up that sends a mail.",
};

/**
 * HO-08 (owner rule, both sides): when the request names the test file the tests go in, the proof is that file's OWN run failing on the base code, never a file check on a code or test file. The plan check (rovara-code/critic.ts) asks
 * for exactly this and the plan self-check (`reads-code-text`, `claim-static-only` below) tells the planner the same, so "Ask for changes" can satisfy both: before, the plan check asked for "the file tests/run.sh contains ..." and the
 * self-check sent that very check back as a code-text read, three times over.
 */
export const REQUESTED_TEST_FILE_RULE = "When the request names the test file for the tests, put the new cases in that file and prove the new behaviour with a check that runs that file by its path, expectOnBase \"fail\"; never a file check on a code or test file, nor a requirement that names the file.";

const LINT_SENTENCES: Record<PlanQualityLint, { owner: string; planner: string }> = {
  "reads-code-text": {
    owner: "only reads the text of a code file, which does not show what the code does",
    planner: `only reads the text of a code file (a file check, grep, sed or awk), which does not show what the code does. Prove the claim by running it: a test run with the project's test runner on the test file (expectOnBase "fail"), or a call to the thing. A text check proves only a document, a comment, a constant or a Not changing line. ${REQUESTED_TEST_FILE_RULE}`,
  },
  "text-by-script": {
    owner: "proves a requirement about the text of a file with a script, which Rovara cannot show only reads it, so it cannot prove the text is there",
    planner: "proves a requirement about the text of a file (a line it must end with or hold, text it must not hold) with a script or program that runs code. Rovara can prove such a requirement only with its own file check: write it with `kind` \"file-ends-with\" (the last line of the file is exactly the text), \"file-contains\" or \"file-not-contains\", plus `cwd`, `path` and the exact `text`, and no `executable` or `args`",
  },
  "grep-files-without-match-count": {
    owner: "uses grep -L together with -c, which prints counts and gives an exit code that means different things on different systems",
    planner: "uses grep -L together with -c; this combination cannot test anything reliably",
  },
  "grep-files-without-match": {
    owner: "uses grep -L, whose exit code changed between grep versions, so it can pass or fail for the wrong reason",
    planner: "uses grep -L, whose exit code is not the same on every grep version",
  },
  "grep-count-absence": {
    owner: "counts matches with grep -c to prove that something is absent, but grep -c exits with failure when there are none",
    planner: "uses grep -c to test absence; grep -c exits 1 when the count is zero, so the check fails when the text is absent",
  },
  "grep-absence": {
    owner: "uses grep to prove that something is absent, but a plain grep passes only when the text is found",
    planner: "uses grep to test absence; grep passes only when the text is found",
  },
  "grep-invert-match": {
    owner: "uses grep -v, which passes whenever any other line exists, so it does not show that the text is absent",
    planner: "uses grep -v; it passes when any other line exists, which does not prove absence",
  },
  "grep-count": {
    owner: "uses grep -c, whose count the exit code ignores, so -q says the same thing more clearly",
    planner: "uses grep -c; the count is not used by the exit code, so use -q (or a file-contains check)",
  },
  "wc-line-count": {
    owner: "counts the lines of a file with wc -l, which counts newline characters, so a file whose last line has no newline at its end counts one line short",
    planner: "uses wc -l on a file; wc -l counts newline characters, so a last line without a newline is not counted. Count with awk (`awk 'END{exit NR==1?0:1}' file`) instead, which counts it",
  },
  "git-worktree-state": {
    owner: "reads the state of the working tree (git status, or git diff with no base commit), but Rovara commits the agent's change before it runs the checks, so the tree always looks clean and the check fails correct work",
    planner: `reads the working tree with git status, git diff or git ls-files --others and no base commit; Rovara commits the change before the checks run, so the tree is always clean. Compare with the base commit instead (\`git diff --name-only ${CHECK_BASE_SHA_PLACEHOLDER} HEAD\`: Rovara replaces ${CHECK_BASE_SHA_PLACEHOLDER} with the task's base commit) or use a file-contains check`,
  },
  "base-sha-literal": {
    owner: "types a 40-character commit id into a git command, but the plan cannot know the commit the task starts from, so a typed id is a guess and the check could fail correct work",
    planner: `types a 40-character commit id into a git command; you cannot know the task's base commit, so a typed id is a guess (a commit that does not exist makes the check fail). Write the base as ${CHECK_BASE_SHA_PLACEHOLDER} in the arguments instead: Rovara replaces it with the task's base commit when it runs the check, for example executable \`git\`, args \`diff\`, \`--quiet\`, \`${CHECK_BASE_SHA_PLACEHOLDER}\`, \`HEAD\`, \`--\`, \`.\`, \`:(exclude)README.md\``,
  },
  "script-escaped-quote": {
    owner: "has a backslash before a quote in an awk, python or node script, outside a string, so the program cannot read it and the check would stop with a syntax error instead of checking the change",
    planner: "has a backslash before a quote in an awk, python or node script, outside a string; arguments reach the program exactly as written, with no shell, so the program receives that backslash and stops with a syntax error. Write a quote as a plain quote in the argument (in the JSON, one escaped quote, never an escaped backslash followed by an escaped quote) and never shell-quote an argument",
  },
  "script-split-argument": {
    owner: "lists an awk, python or node program as several arguments, so the program receives only a piece of itself and the check would stop with a syntax error instead of checking the change",
    planner: "lists an awk, python or node program as several arguments (or the program's brackets or quotes do not close); arguments reach the program exactly as listed, with no shell, so it receives only a piece of itself and stops with a syntax error. Put the whole program in ONE argument, for example executable `python3`, args [\"-c\", \"import sys; sys.exit(0)\", \"README.md\"] (never [\"-c\", \"import\", \"sys;\", ...]), or executable `awk`, args [\"END{exit NR==1?0:1}\", \"README.md\"]",
  },
  "exit-ignores-match": {
    owner: "ends with a command (sed, awk, wc, head...) that succeeds whether or not the text is found, so it can pass without proving anything",
    planner: "ends with a command that exits 0 whether or not the text is found (sed, awk, wc, head, tail, cut, sort, jq without -e)",
  },
  "quoted-literal": {
    owner: "searches for text with a quote mark in it, but the quote style in source files (single, double or template) is not stable",
    planner: "searches for text with a quote mark in it; match the part without quotes instead",
  },
  "unverified-runner": {
    owner: "runs a test runner that this project's setup never installed or verified, so it may not exist where the check runs",
    planner: "runs a test runner (pytest, tox, nox...) that none of the project's verified test commands uses, so it may not be installed where the check runs. Run the project's own verified test command (listed in the checks instructions), or for tests written with unittest `python3 -m unittest <module>`; never a runner of your own",
  },
};

/**
 * #1673: what a person does about browser or API checks the project's setup does not offer. The CLI's `project setup-approve` is gone: a company project's browser testing
 * is decided on its Browser testing page by a company owner or admin (`rovara project add` cannot carry it, and "Re-check setup" only runs the setup and test commands again).
 */
const UPDATE_SETUP = "A company owner or admin can fix this on the project's Browser testing page. Then close and restart the task.";

const TARGET_REASON_SENTENCES: Record<PlanQualityTargetReason, string> = {
  "runtime-unavailable": `its runtime is not set up for this project revision. ${UPDATE_SETUP}`,
  "no-launch-recipe": `the project has no recipe that starts it. ${UPDATE_SETUP}`,
  "needs-project-contract": `its test accounts are not described by a project contract. ${UPDATE_SETUP}`,
  "runtime-not-ready": "its runtime is not ready now. Wait for the runtime to be qualified, then close and restart the task.",
  "no-source-identity": "its application has no package or project file that names it. Add one, then close and restart the task.",
  "no-account-definition": `no usable test account is registered for it. ${UPDATE_SETUP}`,
  "not-offered": `this project revision does not offer it. ${UPDATE_SETUP}`,
  // BROWSER-SKIP-HONESTY: the whole sentence is the fixed words (one table: browser-runner-words.ts), so it is said the same way on every surface.
  "no-browser-runner": BROWSER_RUNNER_WORDS.planWillNotRun,
};

/** The reason string the planning context gives, as one this module has a sentence for. */
export function planQualityTargetReason(reason: string | undefined): PlanQualityTargetReason {
  return (PLAN_QUALITY_TARGET_REASONS as readonly string[]).includes(reason ?? "") ? (reason as PlanQualityTargetReason) : "runtime-unavailable";
}

/** The owner's sentence for targets that cannot run: the fixed "no browser runner" words stand alone (BROWSER-SKIP-HONESTY), every other cause is a clause after the targets. */
function targetUnavailableOwner(targetReason: PlanQualityTargetReason | undefined, targets: string, reason: string): string {
  return targetReason === "no-browser-runner" ? `${reason} The checks planned for ${targets} will not run.` : `The browser or API checks cannot run on ${targets}: ${reason}`;
}

/**
 * The planner's line for `check-base-mismatch`. The result on the unchanged code is a fact the broker has, so when it is given the planner is told it, and which result its `expectOnBase` named
 * (expectOnBase is the result today, before the change: a check of new behaviour is "fail", a check that something stays is "pass").
 */
function baseMismatchPlannerLine(input: PlanQualityFindingInput): string {
  const known = (input.checkIds ?? []).filter((id) => input.observed?.[id] !== undefined);
  if (known.length === 0) return `check-base-mismatch: check ${idList(input.checkIds)} gave a different result on the unchanged code than its expectOnBase says. Correct expectOnBase or the check.`;
  const groups = (["failed", "passed"] as const).flatMap((result) => {
    const ids = known.filter((id) => input.observed?.[id] === result);
    return ids.length === 0 ? [] : [`check ${idList(ids)} ${result} on the unchanged code, but its expectOnBase says "${result === "passed" ? "fail" : "pass"}"`];
  });
  return `check-base-mismatch: ${groups.join("; ")}. expectOnBase is the result on the code as it is today, before your change. If a check is right, set its expectOnBase to what it gave; if the check is wrong, fix the check.`;
}

/** The two sentences for a check whose command a lint refused. */
function checkCommandLintSentences(input: PlanQualityFindingInput): { owner: string; planner: string } {
  const lint = LINT_SENTENCES[input.lint ?? "grep-absence"];
  // A typed commit id is fixed by naming the base with the variable, not by a file check.
  if (input.lint === "reads-code-text") return { owner: `The proposed check ${idList(input.checkIds)} ${lint.owner}.`, planner: `check-command-lint: check ${idList(input.checkIds)} ${lint.planner}.` };
  if (input.lint === "base-sha-literal" || input.lint === "unverified-runner") return { owner: `The proposed check ${idList(input.checkIds)} ${lint.owner}.`, planner: `check-command-lint: check ${idList(input.checkIds)} ${lint.planner}.` };
  return {
    owner: `The proposed check ${idList(input.checkIds)} ${lint.owner}. A file-contains or file-does-not-contain check says it exactly.`,
    planner: `check-command-lint: check ${idList(input.checkIds)} ${lint.planner}. For text in a document, a comment or a constant use a "file-contains" or "file-not-contains" check (kind, cwd, path, text) instead; what code does is proved by a test that runs.`,
  };
}

/** The planner's line for a page requirement with no page check: when the requirements name no page, it says it is about what a page of the app shows and names the app's pages. */
function pageCheckMissingPlannerLine(input: PlanQualityFindingInput): string {
  const about = input.pages === undefined || input.pages.length === 0 ? "names a page" : `is about what a page of the app shows (its pages: ${input.pages.slice(0, SHOWN_PAGES).join(", ")})`;
  return `page-check-missing: ${idList(input.claimIds)} ${about}, which needs no sign-in, and this project's app starts, but no \`pageChecks\` entry proves it. Add one: the page's path, and a positive expectation (visible or text) that names what the requirement says, taken from the repository, that fails on the code as it is today and passes after. ${input.measures === true ? "If the requirement is how something looks or sits (a colour, a size, a position, a fit at a screen size), add a `pageMeasures` entry instead; only a look that no number can decide gets `noCheck` with kind \"appearance\"." : "If the requirement is only how something looks (colour, spacing, size), give it `noCheck` with kind \"appearance\" instead."}`;
}

/** The fixed problem codes of `page-measure-invalid` (its `kinds`), and the planner's words for each. */
export const PAGE_MEASURE_PLAN_PROBLEMS = ["unknown-term", "width-not-named", "width-not-checked"] as const;
const PAGE_MEASURE_PROBLEM_WORDS: Readonly<Record<(typeof PAGE_MEASURE_PLAN_PROBLEMS)[number], string>> = {
  "unknown-term": "names a colour word or a screen size Rovara does not define (use an exact #rrggbb or one of the colour words, and phone, tablet or desktop)",
  "width-not-named": "is read at a width in px that no requirement it proves names (use phone, tablet or desktop, or the width the requirement itself names)",
  "width-not-checked": "proves a requirement that names a width in px, but no measure check of it is read at that width (give the check that width)",
};

/** The sentences of `page-measure-invalid`: fixed words with the plan's check and claim IDs and the fixed problem codes the plan check gave. */
function pageMeasureInvalidSentences(input: PlanQualityFindingInput): { owner: string; planner: string } {
  const problems = PAGE_MEASURE_PLAN_PROBLEMS.filter((problem) => (input.kinds ?? []).includes(problem));
  const subject = [input.checkIds === undefined || input.checkIds.length === 0 ? "" : `measure check ${idList(input.checkIds)}`, input.claimIds === undefined || input.claimIds.length === 0 ? "" : `requirement ${idList(input.claimIds)}`].filter((part) => part !== "").join(" and ");
  return {
    owner: `The browser measurement ${subject} cannot prove what it is planned to prove as written, so it would read "Couldn't check" or "Not proven".`,
    planner: `page-measure-invalid: ${subject}: ${problems.map((problem) => PAGE_MEASURE_PROBLEM_WORDS[problem]).join("; ")}.`,
  };
}

/** The sentences of the two sign-up setup findings (path b): fixed words, with the role names and the fixed problem codes the plan check gave. */
function signUpSetupSentences(input: PlanQualityFindingInput): { owner: string; planner: string } {
  if (input.code === "sign-up-setup-missing") {
    return {
      owner: `The app signs in through its own sign-up form, but the plan does not say how the test ${idList(input.kinds)} account is made, so its signed-in browser checks cannot run.`,
      planner: `sign-up-setup-missing: this project's app signs in through its own sign-up form, and the plan has signedInChecks, but \`signUpSetup\` has no setup for the ${idList(input.kinds)} role. Add \`signUpSetup\`: one entry in \`roles\` for each role a signed-in check uses, read from the repository: how: "form" with the sign-up page's path, its extra fields, confirmByEmail, and a setRole command that gives the account its role; or how: "command" with the app's own command that makes the account. A command is a program and its arguments (one holds {{email}}, and {{password}} and {{role}} may be used), run in the app's folder, never a real email, password or secret.`,
    };
  }
  const problems = (input.kinds ?? []) as SignUpSetupProblem[];
  return {
    owner: `The plan's sign-up setup cannot work as written: ${problems.map((kind) => SIGN_UP_PROBLEM_WORDS[kind] ?? "it is not usable").join("; ")}.`,
    planner: `sign-up-setup-invalid: ${problems.map((kind) => SIGN_UP_PROBLEM_PLANNER[kind] ?? "the setup is not usable").join(" ")}`,
  };
}

/**
 * What `request-part-lost` names, as words: a file path or a name in code as the person wrote it (only when it is plain path characters: an ID, never free text), a quoted text by its place among the request's quoted texts, a number by its
 * digits. Entries are `path:<x>`, `name:<x>`, `text:<n>` and `number:<digits>`.
 */
function lostPartWords(kinds: readonly string[] | undefined): string {
  const parts = (kinds ?? []).flatMap((entry) => {
    const at = entry.indexOf(":");
    const what = entry.slice(0, at);
    const value = entry.slice(at + 1);
    const safe = SAFE_ID.test(value) ? value : "(unnamed)";
    if (what === "path") return [`the file path ${safe}`];
    if (what === "name") return [`the name ${safe}`];
    if (what === "text") return [`the quoted text no. ${safe} (counting the quoted texts in the request from 1)`];
    if (what === "number") return [`the number ${safe} (with its unit)`];
    return [];
  });
  return parts.length === 0 ? "(none)" : parts.length <= SHOWN_IDS ? parts.join(", ") : `${parts.slice(0, SHOWN_IDS).join(", ")} and ${parts.length - SHOWN_IDS} more`;
}

/** PLAN ROWS 1227: the sentences of the five row checks, kept apart so `sentences` stays under the complexity limit. */
function rowSentences(input: PlanQualityFindingInput): { owner: string; planner: string } {
  switch (input.code) {
    case "structure-claim-not-requirement":
      return {
        owner: `${claimWords(input.claimIds)} says where code goes or how it is built, not what the code does or what a person sees, and the request did not ask for it. No test can show it, so the plan goes back to the planner to move it out of the requirements and keep what it says in the plan's files and notes.`,
        planner: `structure-claim-not-requirement: ${idList(input.claimIds)} says where code goes or how it is built, which no test can show and the request did not ask for, so it is not a requirement. Do not delete it and do not lose what it says: name the file in \`filesChanged\` (the path only, one entry per file), put the rest (where in the file, the helper, the layout) in the \`note\` of a \`sketch\` evidence item on the requirement it serves, and take it out of claims, of every proves list and of provesTests. If it really says what the code does or what a person sees, keep it, change its \`kind\` to "behaviour" and give it a test of its own.`,
      };
    case "asked-place-not-placement":
      return {
        owner: `${claimWords(input.claimIds)} names a place or a name that the request itself names, so it must stay a requirement that Rovara can check, and it is marked as a detail that nothing can prove. The plan goes back to the planner to mark it so it can be checked.`,
        planner: `asked-place-not-placement: ${idList(input.claimIds)} names a place or a name that the request itself names, so it stays a requirement and must be checkable as one: it must not be tagged "detail". If it asks where a file goes, tag it "placement": name the exact file path from the repository root and say nothing else (for example "The function is in repo/app/mathx.py"), with no check, and in no proves or provesTests list; put any finer layout (after which function, in what order) in the \`note\` of a \`sketch\` evidence item on the requirement it serves. If it asks for a name or a way of writing the code that is visible in a file, tag it "file-text" and prove it with a built-in file check that reads that file for exactly that text. If it asks for what the code does, tag it "behaviour" and give it a test. Never delete it.`,
      };
    case "keep-claim-tagged-new":
      return {
        owner: `${claimWords(input.claimIds)} says behaviour still works as it does today, but it is marked as new behaviour, which a test must show failing today. Behaviour that is kept passes today, so the plan goes back to the planner to mark it as one to keep and give it a test of today's behaviour.`,
        planner: `keep-claim-tagged-new: ${idList(input.claimIds)} says behaviour still holds, is kept or stays as before, but its \`kind\` is "behaviour" (new behaviour: a test that fails today). Do not delete it, and keep its ID. Change its \`kind\` to "keep" and prove it with a test of today's behaviour that passes before and after your change: give that check \`expectOnBase\` "pass", and name it for this claim in proves and provesTests (a part cannot lean on its parent's check; when the parent is new behaviour, make it a top-level claim of its own). If it also asks for something new, split it: the new part stays "behaviour" and the part that stays the same becomes a "keep" claim.`,
      };
    case "keep-claim-dropped":
      return {
        owner: `${claimWords(input.claimIds)} was sent back to be marked as behaviour that stays the same, and the revised plan no longer has it. Look at the plan before approving: nothing that was asked should disappear without you seeing it.`,
        planner: `keep-claim-dropped: ${idList(input.claimIds)} was sent back to be tagged "keep" and is gone from the plan. Put it back with its ID, tagged "keep".`,
      };
    case "request-part-lost": {
      const count = Math.max(1, input.kinds?.length ?? input.count ?? 1);
      return {
        owner: `The request names ${count === 1 ? "one thing" : `${String(count)} things`} (a file, a name in code, a quoted text or a number) that nothing in the plan mentions, so a part of what was asked may have no requirement. Look at the plan before approving.`,
        planner: `request-part-lost: the request names ${count === 1 ? "one thing" : `${String(count)} things`} that nothing in your plan mentions: ${lostPartWords(input.kinds)}. Write each one into the plan: a requirement for what it asks, its file in \`filesChanged\`, or a note beside the requirement it serves. A part of the request is never dropped.`,
      };
    }
    default:
      throw new Error(`not a row check: ${input.code}`);
  }
}

function sentences(input: PlanQualityFindingInput): { owner: string; planner: string } {
  switch (input.code) {
    case "mock-missing-for-target":
      return {
        owner: `The plan selects no stand-in service for ${idList(input.targetIds)}, though one is offered (${idList(input.fixtureIds)}). Its checks may call the real service.`,
        planner: `mock-missing-for-target: no mockFixtureRefs entry for target ${idList(input.targetIds)}; offered for it: ${idList(input.fixtureIds)}. Add one entry per target that runs the app.`,
      };
    case "real-component-mocked":
      return {
        owner: `On ${idList(input.targetIds)} the plan both uses a stand-in for ${idList(input.fixtureIds)} and requires the real one (${idList(input.scenarioIds)}). The approval will refuse that.`,
        planner: `real-component-mocked: target ${idList(input.targetIds)} has a mockFixtureRefs entry for ${idList(input.fixtureIds)}, and scenario ${idList(input.scenarioIds)} lists it in requiredRealComponentIds. Remove one of them.`,
      };
    case "agent-budget-exceeded":
      return {
        owner: `An AI navigation step in ${idList(input.scenarioIds)} may take more than ${String(input.limit ?? 8)} actions, which is the most allowed.`,
        planner: `agent-budget-exceeded: scenario ${idList(input.scenarioIds)} has an agent step with maxActions above ${String(input.limit ?? 8)}. Lower it to ${String(input.limit ?? 8)} or less.`,
      };
    case "hidden-assertion-missing":
      return {
        owner: `${claimWords(input.claimIds)} says something is hidden, but no check asserts that it is not visible.`,
        planner: `hidden-assertion-missing: ${idList(input.claimIds)} says something is hidden, but no scenario that proves it has a "visible" assertion with equals false. Add one for the account that must not see it.`,
      };
    case "checks-waived":
      return {
        owner: `The plan says no check applies, so ${String(input.count ?? 0)} claims have no proof.`,
        planner: `checks-waived: the plan says no check applies; ${String(input.count ?? 0)} claims and Not changing entries have no proof.`,
      };
    case "claim-not-covered":
      return {
        owner: `Nothing in the plan checks ${claimWords(input.claimIds)} by running the app or its code.`,
        planner: `claim-not-covered: ${idList(input.claimIds)} is proved by no check. Add a scenario (list it in scenarioProves) or a proposed check that runs code and names it in proves.`,
      };
    case "claim-static-only":
      return {
        owner: `${claimWords(input.claimIds)} is checked only by reading files, not by running the app or its code.`,
        planner: `claim-static-only: ${idList(input.claimIds)} is proved only by checks that read files. Add a scenario (list it in scenarioProves) or a proposed check that runs code. ${REQUESTED_TEST_FILE_RULE}`,
      };
    case "claim-one-off-only":
      return {
        owner: `${claimWords(input.claimIds)} is checked only by a one-off script, not by a test or a call to the running app, so it cannot read as proven.`,
        planner: `claim-one-off-only: ${idList(input.claimIds)} is proved only by one-off scripts (node -e, python3 -c), which show nothing about what code does. Write the check as a test in the project's test file and propose one check that runs it with the project's test runner (expectOnBase "fail"), list that check under every requirement the test covers, or prove it with a scenario or page check.`,
      };
    case "e2e-kind-unavailable": {
      const agent = (input.kinds ?? []).includes("agent");
      return {
        owner: agent
          ? "AI navigation steps are off for this project revision: its AI route is not approved. Close and restart the task without asking for them."
          : `This project revision cannot run ${idList(input.kinds)} checks. ${UPDATE_SETUP}`,
        planner: `e2e-kind-unavailable: ${idList(input.kinds)} is not offered by this project revision; write the scenario without it.`,
      };
    }
    case "e2e-target-unavailable": {
      const reason = TARGET_REASON_SENTENCES[input.targetReason ?? "runtime-unavailable"];
      return {
        owner: targetUnavailableOwner(input.targetReason, idList(input.targetIds), reason),
        planner: `e2e-target-unavailable: ${idList(input.targetIds)} cannot run application scenarios now; do not rely on it.`,
      };
    }
    case "check-command-lint": return checkCommandLintSentences(input);
    case "check-broken-on-base":
      return {
        owner: `The proposed check ${idList(input.checkIds)} could not run on the current code.`,
        planner: `check-broken-on-base: check ${idList(input.checkIds)} could not run on the unchanged code (broken command, not a failed assertion). Fix the command.`,
      };
    case "check-base-mismatch":
      return {
        owner: `The proposed check ${idList(input.checkIds)} did not do on the current code what the plan said it would.`,
        planner: baseMismatchPlannerLine(input),
      };
    case "scenario-base-mismatch": {
      // The assertion kinds are a fixed enum, so they are safe words; nothing the app showed or the plan wrote goes into a sentence.
      const kinds = [...new Set((input.steps ?? []).map((step) => step.assertionKind))];
      const which = kinds.length === 0 ? "" : ` (the ${kinds.join(", ")} check)`;
      // What the plan expected is the plan's own (escaped, bounded) words; what the app showed is never in a sentence.
      const expected = (input.steps ?? []).find((step) => step.expected !== undefined)?.expected;
      return {
        owner: `The current app does not behave as the plan assumes for ${idList(input.scenarioIds)}${which}, which should stay unchanged.${expected === undefined ? "" : ` The plan expects: ${expected}.`}`,
        planner: `scenario-base-mismatch: scenario ${idList(input.scenarioIds)}${which} fails on the unchanged app although it proves a Not changing entry. Correct its expected values from the current code.`,
      };
    }
    case "permission-server-claim-missing":
      return {
        owner: `${claimWords(input.claimIds)} is about who may do something, but the plan only proves what a person sees. It does not prove that someone without the role is refused when they call it directly.`,
        planner: `permission-server-claim-missing: ${idList(input.claimIds)} is a role or permission requirement. Plan it as two claims: (a) a person without the role does not see it (the screen) and (b) a person without the role is refused when they call it directly (the server or API). Add claim (b) with a check that calls the action as that person and expects a refusal (proofInWords "calls <action> as a member and expects a refusal", expectOnBase "fail"). If no check can prove (b), still add the claim and give it noCheck with kind "other" and a reason, so it reads Not proven.`,
      };
    case "page-check-missing":
      return {
        owner: `${claimWords(input.claimIds)} is about a page that needs no sign-in, and the app starts, but no browser check of that page is planned. Without one it is proved only if a test covers it.`,
        planner: pageCheckMissingPlannerLine(input),
      };
    case "prompt-check-missing":
      return {
        owner: `${claimWords(input.claimIds)} changes a prompt, but the plan has no AI behaviour check for it, so what the AI now says is not tested.`,
        planner: `prompt-check-missing: the plan changes a prompt file, and ${idList(input.claimIds)} is about what the app's AI does, but there is no \`promptChecks\` entry. Add up to 8 inputs (the new behaviour as \`proves\` cases that fail on the old prompt, and at least 2 \`guards\` cases for behaviour that must survive), each with pass rules, and the \`promptRunner\`. If no check can apply, give each requirement \`noCheck\` with a reason.`,
      };
    case "page-measure-invalid":
      return pageMeasureInvalidSentences(input);
    case "role-contrast-mismatch":
      return {
        owner: `For ${claimWords(input.claimIds)}, the check that the member does not see it looks at a different page from the one where the admin sees it, or reaches it by different steps or at another screen size, so it shows nothing about what the admin sees.`,
        planner: `role-contrast-mismatch: for ${idList(input.claimIds)}, the member's \`hidden\` expectation is not on the \`route\` of the admin's positive, or (a signed-in measure check) not after the same \`steps\` at the same \`viewport\`. Put the member's \`hidden\` on the same route as the admin's positive; in \`signedInMeasures\`, put it in a check with exactly the admin's steps and screen size, and the member's own positive in a separate check with no steps.`,
      };
    case "page-check-not-naming":
      return {
        owner: `The browser check ${idList(input.checkIds)} looks for nothing the requirement it proves names (the page's own title or a common word does not count), so it cannot prove it.`,
        planner: `page-check-not-naming: page check ${idList(input.checkIds)} has no positive expectation whose role name, text or equals is words of the requirement it proves (not the page's own title, not a common word). Name what the requirement names, taken from the repository.`,
      };
    case "test-needs-new-files":
      return {
        owner: `The test in check ${idList(input.checkIds)} loads only files this plan adds, so on the unchanged code it cannot load and cannot prove the claim: it will read "Checked, not proven". A test of something that already exists would.`,
        planner: `test-needs-new-files: the test run by check ${idList(input.checkIds)} loads only files this plan creates, so on the unchanged code it cannot load. Write it against something that exists today (the existing page, route or public function) so it loads on the old code and fails on the assertion.`,
      };
    case "keep-claim-expects-fail":
      return {
        owner: `${claimWords(input.claimIds)} says behaviour stays the same, but the check that proves it is planned to fail on the current code. A test of behaviour that stays the same passes there.`,
        planner: `keep-claim-expects-fail: ${idList(input.claimIds)} says behaviour stays the same (a refactor, a move), and every check that proves it has expectOnBase "fail". A test of unchanged behaviour passes on the code as it is today: write it against the current behaviour and set its expectOnBase to "pass".`,
      };
    case "process-claim-test-linked":
      return {
        owner: `${claimWords(input.claimIds)} asks for something to be run and reported, but a test of the code is planned as its proof. A test does not run that, so it cannot show it.`,
        planner: `process-claim-test-linked: ${idList(input.claimIds)} asks for a process (run something, report it, investigate, tell), and a check that runs a test of the code is named for it in proves. A test of the code cannot show a process. Name the project's own test-suite check for it (one of the project's checks, never a proposed one) or no check, never a unit test.`,
      };
    case "sign-up-setup-missing":
    case "sign-up-setup-invalid":
      return signUpSetupSentences(input);
    case "claim-names-path":
      return {
        owner: `${claimWords(input.claimIds)} names a file in the code instead of what a person can see or do.`,
        planner: `claim-names-path: ${idList(input.claimIds)} is a level 1 requirement that names a file path. Write it as what a person can see or do, with no file paths and no function names; the path belongs in \`filesChanged\` (a requirement that names a file and is linked to a test is sent back by implementation-claim-test-linked).`,
      };
    case "implementation-claim-test-linked":
      return {
        owner: `${claimWords(input.claimIds)} says how the code is written, not what it does, but a test of the code's behaviour is planned as its proof. A behaviour test does not check how the code is written, so its review cannot pass it. The plan goes back to the planner to state behaviour only.`,
        planner: `implementation-claim-test-linked: ${idList(input.claimIds)} states how the code is written (a file, a function or module used, a helper delegated to, an export list, a comment, where something sits) and a check that runs a test is named for it in proves. Requirements state behaviour only. Do not lose what it says: take it out of claims and of every proves list, name the file in \`filesChanged\` (the path only) and put the rest in the \`note\` of a \`sketch\` evidence item on the requirement it serves; when the request itself asks for that place or name, keep it as a requirement Rovara can check instead (a "placement" row naming the exact file path and nothing else, or a "file-text" row with a file check). If it hides behaviour, replace it with a requirement that states that behaviour and keep that one on the test. Do not move it to a file check (that reads as static-only) and do not leave it with no check (that reads as not covered). If taking it out leaves its parent with no parts, link the parent to the test.`,
      };
    case "structure-claim-test-linked":
      return {
        owner: `${claimWords(input.claimIds)} asks for a heading level, an exact order or a position on the page, but only a test run is planned as its proof. A browser check cannot check a level or an order, and a test of the page cannot show it, so a check that reads the file's markup is planned instead.`,
        planner: `structure-claim-test-linked: ${idList(input.claimIds)} asks for a heading level, an exact order or a position in the markup (a level-N heading, placed between, directly above or below, in this order), and only a check that runs a test proves it. Prove it with a built-in file check instead: \`kind\` \`file-contains\` with the \`path\` of the file that holds the markup and the exact \`text\` that shows the level or the order, and remove the claim from that test check's proves and from provesTests.`,
      };
    case "requirement-kind-mismatch":
      return {
        owner: `${claimWords(input.claimIds)} is tagged as one kind of requirement, but its checks prove another kind. The plan goes back to the planner to match the kind and the checks.`,
        planner: `requirement-kind-mismatch: the kind of ${idList(input.claimIds)} does not match its own checks. A "behaviour" claim needs a check that runs code and fails on today's code (expectOnBase "fail"), or a page, signed-in, scenario or AI behaviour check; a "keep" claim needs a check that runs today's tests and passes today (expectOnBase "pass"); a "file-text" claim needs a check that reads the file (a file check); a "detail" claim is only a sub-claim, and any part under it is a detail too. Change the kind to the one its checks show, or change its checks to prove the kind it has. The kind never makes a claim proven by itself.`,
      };
    case "run-inclusion-claim-mismapped":
      return {
        owner: `${claimWords(input.claimIds)} says the new tests are part of the project's own test run, but the plan maps it to a check that cannot show that. Only the project's own run of its test command shows it, so the plan goes back to the planner.`,
        planner: `run-inclusion-claim-mismapped: ${idList(input.claimIds)} says the new tests are part of the project's own test run. A test of the code cannot show that (it passes, or cannot load, on today's code either way); Rovara shows it from the project's own test command, unchanged, listing passing tests from the new test file. Give each of these claims \`kind\` "run-inclusion", word it as "The tests in <the new test file> run as part of the project's test command", name only the project's own test-suite check for it in proves (one of the project's checks, never a proposed one) or no check, and never change the project's test command or its config for it.`,
      };
    case "placement-claim-mismapped":
      return {
        owner: `${claimWords(input.claimIds)} says where a file goes, but the plan gives it a check or names no file path. Rovara shows where a file is from the change's own list of files, so the plan goes back to the planner.`,
        planner: `placement-claim-mismapped: ${idList(input.claimIds)} is tagged "placement". A placement claim names the exact file path from the repository root (for example "The tests are in test/clamp.test.js") and is proved only by the change's own list of files: remove it from every proves list, provesTests, page, signed-in, scenario and AI behaviour check, and name the path in its words. If it asks for more than where a file goes, it is not a placement: tag it as the kind its checks prove.`,
      };
    case "structure-claim-not-requirement":
    case "asked-place-not-placement":
    case "keep-claim-tagged-new":
    case "keep-claim-dropped":
    case "request-part-lost":
      return rowSentences(input);
    case "proves-tests-missing":
      return {
        owner: `${claimWords(input.claimIds)} is proved by a test run, but the plan does not name which test proves it, so the reviewer will match it to a test instead of Rovara matching it by name.`,
        planner: `proves-tests-missing: ${idList(input.claimIds)} is proved by a check that runs tests, but provesTests names no test for it. Give each of these claims its own new or changed test and name it in provesTests as file::name.`,
      };
    case "plan-too-big":
      return {
        owner: planTooBigSentence(),
        planner: `plan-too-big: the plan is about ${String(input.count ?? 0)} characters; a plan reads on one screen at ${String(PLAN_ONE_SCREEN_MAX_CHARS)}. Cut it down or split it into smaller tasks.`,
      };
  }
}

/** A finding for the given code and IDs, with its two sentences. */
export function planQualityFinding(input: PlanQualityFindingInput): PlanQualityFinding {
  const text = sentences(input);
  const ids = (name: "scenarioIds" | "targetIds" | "claimIds" | "checkIds" | "fixtureIds" | "kinds") => (input[name] === undefined ? {} : { [name]: [...input[name]] });
  return {
    code: input.code,
    revisable: REVISABLE[input.code],
    ...ids("scenarioIds"), ...ids("targetIds"), ...ids("claimIds"), ...ids("checkIds"), ...ids("fixtureIds"), ...ids("kinds"),
    ...(input.lint === undefined ? {} : { lint: input.lint }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(input.count === undefined ? {} : { count: input.count }),
    ...(input.targetReason === undefined ? {} : { targetReason: input.targetReason }),
    ...(input.steps === undefined ? {} : { steps: input.steps.map((step) => ({ ...step })) }),
    ownerSentence: text.owner,
    plannerLine: text.planner,
  };
}

/** The findings the planner can fix by writing the plan again. */
export function revisablePlanQualityFindings(findings: readonly PlanQualityFinding[]): PlanQualityFinding[] {
  return findings.filter((finding) => finding.revisable);
}
