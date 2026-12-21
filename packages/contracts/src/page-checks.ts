// Rung 2 of the zero-setup browser proof: page checks. A coding plan may carry `pageChecks`: assertions about a page of the running app that needs no sign-in, each linked to the requirement ids it proves. They are DATA, never code:
// a locator is a role and a name, or a text (the shapes of `getByRole` and `getByText`; no test id, no selector, no script), and an expectation is one of three fixed kinds. The executor evaluates them with Playwright's own locators on the
// base code and on the change in the run that already takes the pictures, and prints one verdict per assertion; no page text leaves the container.
//
// The proof rule (`pageCheckProofOf`) is a pure function, written to be read next to the scenario rule (`scenario-proof.ts`, L1): the same four results, the same reasons and sentences, the same anti-cheat rules.
//   1. Candidate: every assertion linked to the requirement passed on the change; one that failed is the requirement's failure; one with no verdict is "could not check".
//   2. Base: at least one positive assertion (`visible` or `text`) FAILED on the base commit in the same run. A page that does not exist on base (404 or 410) is a failed positive; an app or page that could not be reached on base is "could not check".
//   3. A negative assertion (`hidden`) never proves: it passes on the base build by nature, so it counts only beside a positive one that meets rule 2.
//   4. Naming: the positive assertion that carries the proof names what the requirement names: its role name, text or `equals` (three characters or more) appears in the requirement's own words and holds at least one MEANINGFUL
//      word (not a stop-word, not a generic word of any control, not a word of the page's own address, which the page shows by being there); when the requirement quotes a text, each quoted text is named by an assertion.
//   5. The assertions are the approved plan's, frozen with its digest. Nothing here reads one from anywhere else, and nothing here can change one.
// Browser-safe and pure: nothing here imports a Node module, reads a file or runs anything.
import { z } from "zod";
import { LEDGER_VERDICT_WORDS, type LedgerVerdictReason } from "./proof-ledger.js";
import { BROWSER_EVIDENCE_NOT_RUN_WORDS, BROWSER_EVIDENCE_ROUTES_MAX, isBrowserEvidenceRoute, type BrowserEvidenceAssertionResult } from "./browser-evidence.js";

/** Checks a plan may carry, expectations in one check, and assertions in one run (the executor's plan holds the same most). */
export const PAGE_CHECKS_MAX = 10;
export const PAGE_EXPECTATIONS_MAX = 5;
export const PAGE_ASSERTIONS_MAX = 20;
/** The most characters of a role name, a text or an `equals`. */
export const PAGE_TEXT_MAX = 120;

/** The roles `getByRole` takes. A fixed list, so a role is never a string the executor passes on unchecked. */
export const PAGE_CHECK_ROLES = [
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button", "caption", "cell", "checkbox", "code", "columnheader", "combobox", "complementary", "contentinfo", "definition", "deletion", "dialog",
  "directory", "document", "emphasis", "feed", "figure", "form", "generic", "grid", "gridcell", "group", "heading", "img", "insertion", "link", "list", "listbox", "listitem", "log", "main", "marquee", "math", "meter", "menu",
  "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "none", "note", "option", "paragraph", "presentation", "progressbar", "radio", "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar",
  "search", "searchbox", "separator", "slider", "spinbutton", "status", "strong", "subscript", "superscript", "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer", "toolbar", "tooltip", "tree",
  "treegrid", "treeitem",
] as const;
export type PageCheckRole = (typeof PAGE_CHECK_ROLES)[number];

/**
 * Deep check 12-20, issue 7: the roles whose accessible name always comes from their content (WAI-ARIA 1.2 "Name From: contents"; the list Playwright's `getByRole` uses, which the kit's axe-core agrees with for all of them). Every other
 * role takes a name only from its author (`aria-label`, `aria-labelledby`, a `<label>`), so `<p role="alert">Name is required</p>` has the name "" and a plan's `{ role: "alert", name: "Name is required" }` would never find it: a
 * false "fails on the change" on correct code. A role locator therefore reads (`pageRoleMatchesByText`): an element of the role whose accessible name meets `name`, or, for a role NOT on this list, an element of the role that has no
 * accessible name at all and whose text meets `name` (the same case rule, on its text content). An element its author named is matched by that name only, as ARIA says; an unnamed one is known by what it shows.
 */
export const PAGE_ROLES_NAMED_FROM_CONTENT = [
  "button", "cell", "checkbox", "columnheader", "gridcell", "heading", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "row", "rowheader", "switch", "tab", "tooltip", "treeitem",
] as const satisfies readonly PageCheckRole[];

/** Whether a role locator also matches an UNNAMED element of the role by its text (issue 7): true for every role whose name never comes from its content (`alert`, `status`, `dialog`, `region`, `log`, ...). */
export const pageRoleMatchesByText = (role: string): boolean => (PAGE_CHECK_ROLES as readonly string[]).includes(role) && !(PAGE_ROLES_NAMED_FROM_CONTENT as readonly string[]).includes(role);

/** One plain line of text: no control or invisible character, not blank, not padded. Measure checks (`page-measures.ts`) use the same. */
const NO_HIDDEN = /^[^\p{Cc}\p{Cf}]*$/u;
export const PagePlainTextSchema = z.string().min(1).max(PAGE_TEXT_MAX).regex(NO_HIDDEN, "one plain line").refine((value) => value === value.trim(), "no leading or trailing space");
const PlainText = PagePlainTextSchema;

/**
 * The letter-case rule of a locator, explicit and typed (W6: "SHIPPED" matched the old "shipped" because a locator could only match in any case). Neither: a part of the text, any case (Playwright's default, unchanged).
 * `caseSensitive: true`: a part of the text, exact letter case. `exact: true`: the whole text, exact letter case (implies `caseSensitive`). A text locator with either is held to the RENDERED text, so CSS `text-transform` counts;
 * a role locator's name is the accessible name (for a role that never takes its name from its content, an unnamed element of the role is matched by its text: `pageRoleMatchesByText`).
 */
const LocatorCaseRule = { caseSensitive: z.literal(true).optional(), exact: z.literal(true).optional() };

/** Where an assertion looks: an element by its role and name (`getByRole(role, { name })`), or any element by its text (`getByText(text)`), with the letter-case rule above. */
export const PageLocatorSchema = z.union([
  z.object({ role: z.enum(PAGE_CHECK_ROLES), name: PlainText, ...LocatorCaseRule }).strict(),
  z.object({ text: PlainText, ...LocatorCaseRule }).strict(),
]);
export type PageLocator = z.infer<typeof PageLocatorSchema>;

export const PAGE_EXPECTATION_KINDS = ["visible", "hidden", "text"] as const;
export type PageExpectationKind = (typeof PAGE_EXPECTATION_KINDS)[number];

/** One thing a page must show: `visible` (an element is shown), `hidden` (no such element is shown), or `text` (a shown element's text is exactly `equals`, spaces folded). `equals` goes with `text` and only with it. */
export const PageExpectationSchema = z.object({
  kind: z.enum(PAGE_EXPECTATION_KINDS),
  by: PageLocatorSchema,
  equals: PlainText.optional(),
}).strict().superRefine((value, context) => {
  if (value.kind === "text" && value.equals === undefined) context.addIssue({ code: "custom", path: ["equals"], message: "a text expectation says the text it expects" });
  if (value.kind !== "text" && value.equals !== undefined) context.addIssue({ code: "custom", path: ["equals"], message: "only a text expectation has equals" });
});
export type PageExpectation = z.infer<typeof PageExpectationSchema>;

/** A check's id in a plan: `pc1`, `pc2`... An assertion's id is the check's, a dot and its place: `pc1.1`. */
export const PAGE_CHECK_ID = /^pc[1-9][0-9]?$/u;
export const PAGE_ASSERTION_ID = /^pc[1-9][0-9]?\.[1-9]$/u;
const ClaimRefSchema = z.string().min(1).max(60);

/** The plan's member: one page, what it must show, and the requirements it proves. */
export const PageCheckSchema = z.object({
  id: z.string().regex(PAGE_CHECK_ID, "should be pc1, pc2 and so on"),
  proves: z.array(ClaimRefSchema).min(1).max(10),
  route: z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin"),
  expect: z.array(PageExpectationSchema).min(1).max(PAGE_EXPECTATIONS_MAX),
}).strict();
export type PageCheck = z.infer<typeof PageCheckSchema>;

/** The plan's `pageChecks`. At most `PAGE_CHECKS_MAX` checks on at most `BROWSER_EVIDENCE_ROUTES_MAX` pages, `PAGE_ASSERTIONS_MAX` expectations in all, each check once. */
export const PageChecksSchema = z.array(PageCheckSchema).min(1).max(PAGE_CHECKS_MAX).superRefine((checks, context) => {
  if (new Set(checks.map((check) => check.id)).size !== checks.length) context.addIssue({ code: "custom", message: "each page check id is used once" });
  if (new Set(checks.map((check) => check.route)).size > BROWSER_EVIDENCE_ROUTES_MAX) context.addIssue({ code: "custom", message: `page checks cover at most ${String(BROWSER_EVIDENCE_ROUTES_MAX)} pages` });
  if (checks.reduce((sum, check) => sum + check.expect.length, 0) > PAGE_ASSERTIONS_MAX) context.addIssue({ code: "custom", message: `page checks hold at most ${String(PAGE_ASSERTIONS_MAX)} expectations in all` });
});

/** One assertion as the executor takes it: a check's expectation with its own id and its page. */
export const PageAssertionSchema = z.object({
  id: z.string().regex(PAGE_ASSERTION_ID),
  route: z.string().refine(isBrowserEvidenceRoute, "a path on the app's own origin"),
  kind: z.enum(PAGE_EXPECTATION_KINDS),
  by: PageLocatorSchema,
  equals: PlainText.optional(),
}).strict().superRefine((value, context) => {
  if (value.kind === "text" && value.equals === undefined) context.addIssue({ code: "custom", path: ["equals"], message: "a text expectation says the text it expects" });
  if (value.kind !== "text" && value.equals !== undefined) context.addIssue({ code: "custom", path: ["equals"], message: "only a text expectation has equals" });
});
export type PageAssertion = z.infer<typeof PageAssertionSchema>;

/** The assertions of a plan's checks, flat, each with its own id (`pc1.1`) and its check's page. A check with more than nine expectations cannot be told apart by id; the schema allows five. */
export function pageAssertionsOf(checks: readonly PageCheck[]): PageAssertion[] {
  return checks.flatMap((check) => check.expect.map((expectation, index) => ({
    id: `${check.id}.${String(index + 1)}`, route: check.route, kind: expectation.kind, by: expectation.by, ...(expectation.equals === undefined ? {} : { equals: expectation.equals }),
  })));
}

/** The pages the assertions look at, each once, in the order the assertions name them. */
export function pageAssertionRoutes(assertions: readonly PageAssertion[]): string[] {
  return [...new Set(assertions.map((assertion) => assertion.route))];
}

/** The member of a run's outcome for these rows (a copy: ids and verdicts, nothing else), or nothing when the run was asked none. */
export const assertionRowsField = (rows: readonly PageAssertionOutcome[] | undefined): { assertions?: PageAssertionOutcome[] } => (rows === undefined ? {} : { assertions: rows.map((row) => ({ id: row.id, before: row.before, after: row.after })) });

/** A positive assertion says something IS there (`visible`, `text`). A negative one (`hidden`) says it is not. */
export const isPositivePageExpectation = (kind: PageExpectationKind): boolean => kind !== "hidden";

/** The words an assertion names, as the page would show them: its role name or text, and its `equals`. */
function namedTexts(assertion: Pick<PageAssertion, "by" | "equals">): string[] {
  return [...("name" in assertion.by ? [assertion.by.name] : [assertion.by.text]), ...(assertion.equals === undefined ? [] : [assertion.equals])];
}

const MIN_NAME_LENGTH = 3;
const normalised = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * Words that say nothing of the thing a requirement names: stop-words, and the words a requirement uses of any control or page. The same job as the generic-word lists of the other naming rules (`GENERIC_WORDS` of the test rule,
 * `GENERIC_TARGET_WORDS` of the scenario rule), kept here because this module is pure and imports neither. A name made only of these (`getByText("the")`, `getByRole("button", { name: "Add" })` for "adds a button") names nothing.
 */
export const PAGE_NAME_GENERIC_WORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "not", "are", "can", "see", "sees", "seen", "show", "shows", "shown", "user", "users", "page", "pages", "button", "buttons", "link", "links", "only", "when", "that", "this", "from", "have", "has",
  "should", "must", "able", "click", "clicks", "view", "views", "into", "onto", "their", "them", "any", "all", "its", "who", "own", "one", "new", "was", "were", "been", "will", "then", "than", "also", "each", "every", "both",
  "other", "some", "such", "what", "which", "while", "after", "before", "there", "here", "text", "title", "heading", "header", "footer", "section", "screen", "site", "app", "add", "adds", "added", "display", "displays", "displayed",
  "list", "form", "field", "menu", "main", "home", "item", "items", "content", "data", "label", "name", "contains", "contain", "includes", "include", "exists", "exist", "appears", "appear", "visible", "present", "available",
]);

const wordsOf = (text: string): string[] => normalised(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
const singularOf = (word: string): string => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word);

/** The words of a page's own address (`/orders/new`: orders, new): the page shows them by being there, so they never name a requirement about it. */
function routeWordsOf(route: string | undefined): ReadonlySet<string> {
  return new Set(wordsOf(route ?? "").flatMap((word) => [word, singularOf(word)]));
}

/** Whether a name holds a meaningful word: three characters or more, not a stop-word or generic word, not a word of the page's own address. */
function hasMeaningfulWord(text: string, routeWords: ReadonlySet<string>): boolean {
  return wordsOf(text).some((word) => word.length >= MIN_NAME_LENGTH && !PAGE_NAME_GENERIC_WORDS.has(word) && !routeWords.has(word) && !routeWords.has(singularOf(word)));
}

/** The texts a requirement quotes, between straight or curly double quotes. */
function quotedTextsOf(claimText: string): string[] {
  return [...claimText.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => normalised(match[1] ?? match[2] ?? "")).filter((text) => text.length > 0);
}

/** Whether every text the requirement quotes is named, exactly, by one of these positive assertions. A requirement that quotes nothing has nothing to match. */
function quotedTextsNamed(positives: ReadonlyArray<Pick<PageAssertion, "by" | "equals">>, claimText: string): boolean {
  const named = positives.flatMap(namedTexts).map(normalised);
  return quotedTextsOf(claimText).every((quoted) => named.includes(quoted));
}

/**
 * Whether one assertion names something the requirement says: its role name, text or `equals` (three characters or more) appears in the requirement's own words, any case, and holds a meaningful word (G8, 3.6): a name of stop-words,
 * generic words or the words of the page's own address (the page's own title on a page the base does not have) names nothing.
 */
function assertionNamesClaim(assertion: Pick<PageAssertion, "by" | "equals"> & { route?: string | undefined }, claim: string): boolean {
  const routeWords = routeWordsOf(assertion.route);
  return namedTexts(assertion).map(normalised).some((text) => text.length >= MIN_NAME_LENGTH && claim.includes(text) && hasMeaningfulWord(text, routeWords));
}

/**
 * Whether a set of assertions names what the requirement names (G8): some positive assertion's role name, text or `equals` (three characters or more, with a meaningful word in it) appears in the requirement's own words, any case. When the
 * requirement quotes a text, each quoted text must also be named, exactly, by a positive assertion: a requirement that says `"Export CSV"` is not met by a check of "Download". `route` is the page the assertions look at: its own words never name.
 */
export function pageAssertionsNameTheClaim(assertions: ReadonlyArray<Pick<PageAssertion, "kind" | "by" | "equals"> & { route?: string | undefined }>, claimText: string, route?: string): boolean {
  const positives = assertions.filter((assertion) => isPositivePageExpectation(assertion.kind));
  const claim = normalised(claimText);
  // An assertion that carries its own page (the executor's, and a signed-in check's) is judged against that page's words, so the signed-in rule is this rule.
  return quotedTextsNamed(positives, claimText) && positives.some((assertion) => assertionNamesClaim({ ...assertion, route: route ?? assertion.route }, claim));
}

/** The plan's checks that do not name the requirement they prove: the plan check can ask for a sharper requirement or a sharper check (the rule above would not count them). */
export function pageChecksNotNamingTheirClaims(checks: readonly PageCheck[], claims: ReadonlyArray<{ claimId: string; text: string }>): string[] {
  const textOf = new Map(claims.map((claim) => [claim.claimId, claim.text]));
  return checks.filter((check) => !check.proves.some((claimId) => {
    const text = textOf.get(claimId);
    return text !== undefined && pageAssertionsNameTheClaim(check.expect, text, check.route);
  })).map((check) => check.id);
}

// ---- the proof rule

export const PAGE_CHECK_PROOF_RESULTS = ["proven", "checked_not_proven", "failed", "could_not_check"] as const;
export type PageCheckProofResult = (typeof PAGE_CHECK_PROOF_RESULTS)[number];

/** Why a requirement has its result: a fixed code, so a sentence is never built from a page's, a check's or a requirement's own words. These are the scenario rule's codes (`SCENARIO_PROOF_REASONS`) that a page check can reach. */
export const PAGE_CHECK_PROOF_REASONS = ["failed_before_passes_now", "candidate_failed", "candidate_not_run", "passes_without_change", "negative_only", "does_not_name_requirement", "base_not_run", "needs_sign_in", "app_not_started", "no_page_to_open"] as const;
export type PageCheckProofReason = (typeof PAGE_CHECK_PROOF_REASONS)[number] | LedgerVerdictReason;

/** The fixed sentences: the same words the scenario rule uses for the same reasons. */
export const PAGE_CHECK_PROOF_WORDS: Readonly<Record<PageCheckProofReason, string>> = {
  failed_before_passes_now: "Browser check: failed before, passes now",
  candidate_failed: "Browser check: it fails on the change",
  candidate_not_run: "Browser check: the check did not run on the change",
  passes_without_change: "Not proven: it passes without the change",
  negative_only: "Not proven: the check only shows something is absent, and that is true without the change",
  does_not_name_requirement: "Not proven: the check does not name what the requirement names",
  base_not_run: "Couldn't check: the check did not run on the unchanged code",
  needs_sign_in: "Couldn't check: the page needs sign-in",
  // The browser run was never asked for, and the pack says why (`browserEvidenceNotRunLine`): the same fixed words, here beside the requirement.
  app_not_started: `Couldn't check: ${BROWSER_EVIDENCE_NOT_RUN_WORDS.app_not_started}`,
  no_page_to_open: `Couldn't check: ${BROWSER_EVIDENCE_NOT_RUN_WORDS.no_page_to_open}`,
  // P1: a planned check that no run took, and the ledger says why (`proof-ledger.ts`).
  ...LEDGER_VERDICT_WORDS,
};

/** What the executor said of one assertion on each side of the run. A missing row is `not_run`. */
export interface PageAssertionOutcome {
  id: string;
  before: BrowserEvidenceAssertionResult;
  after: BrowserEvidenceAssertionResult;
}

export interface PageCheckClaim { claimId: string; text: string }

export interface PageCheckProofInput {
  /** The approved plan's checks. */
  checks: readonly PageCheck[];
  claims: readonly PageCheckClaim[];
  /** The run's results, or undefined when no run took them. */
  results: readonly PageAssertionOutcome[] | undefined;
  /** Why no run took them, when the pack says so in a fixed reason that is about the check never being asked for: said beside each requirement instead of "did not run on the change". Used only when `results` is undefined. */
  notRun?: "app_not_started" | "no_page_to_open" | undefined;
}

export interface PageCheckProofVerdict {
  claimId: string;
  result: PageCheckProofResult;
  reason: PageCheckProofReason;
  /** The checks that carry the verdict: the ones that failed before and pass now for `proven`, every linked check otherwise. */
  checkIds: string[];
}

type PageCheckVerdictParts = { assertions: readonly PageAssertion[]; resultOf: (id: string) => PageAssertionOutcome };
const checkIdOf = (assertion: Pick<PageAssertion, "id">): string => assertion.id.slice(0, assertion.id.indexOf("."));

/** The witness rule (rules 2 and 4): a positive assertion that failed on the base and itself names the requirement, with each quoted text named by a positive of the same check. */
function verdictOfWitnesses(positives: readonly PageAssertion[], claim: { text: string }, resultOf: PageCheckVerdictParts["resultOf"]): { result: PageCheckProofResult; reason: PageCheckProofReason; checkIds?: string[] } {
  const witnesses = positives.filter((assertion) => resultOf(assertion.id).before === "fail");
  if (witnesses.length === 0) {
    const unchecked = positives.some((assertion) => resultOf(assertion.id).before !== "pass");
    return unchecked ? { result: "could_not_check", reason: "base_not_run" } : { result: "checked_not_proven", reason: "passes_without_change" };
  }
  // Rule 4 (G8): the witness itself must name what the requirement names (a sibling that passes on the base cannot lend it a name), and each text the requirement quotes must be named by a positive assertion of the same check.
  const naming = witnesses.filter((witness) => {
    const siblings = positives.filter((assertion) => checkIdOf(assertion) === checkIdOf(witness));
    return assertionNamesClaim(witness, normalised(claim.text)) && quotedTextsNamed(siblings, claim.text);
  });
  if (naming.length === 0) return { result: "checked_not_proven", reason: "does_not_name_requirement" };
  return { result: "proven", reason: "failed_before_passes_now", checkIds: [...new Set(naming.map(checkIdOf))] };
}

/** The verdict of one requirement from the assertions of the checks linked to it. */
function verdictOfClaim(claim: { claimId: string; text: string }, linkedIds: string[], parts: PageCheckVerdictParts): PageCheckProofVerdict {
  const { assertions, resultOf } = parts;
  const mine = assertions.filter((assertion) => linkedIds.includes(checkIdOf(assertion)));
  const verdict = (result: PageCheckProofResult, reason: PageCheckProofReason, checkIds: string[] = linkedIds): PageCheckProofVerdict => ({ claimId: claim.claimId, result, reason, checkIds });
  // Rule 1: every linked assertion passed on the change. A failure is the requirement's failure; a missing verdict is never read as a pass.
  // A signed-out visit that met a login page on the change says nothing about the change (never "it fails on the change").
  if (mine.some((assertion) => resultOf(assertion.id).after === "needs_sign_in")) return verdict("could_not_check", "needs_sign_in");
  if (mine.some((assertion) => resultOf(assertion.id).after === "fail")) return verdict("failed", "candidate_failed");
  if (mine.some((assertion) => resultOf(assertion.id).after !== "pass")) return verdict("could_not_check", "candidate_not_run");
  // Rule 3: with no positive assertion, the requirement has only a negative to stand on, and a negative passes on the base build by nature.
  const positives = mine.filter((assertion) => isPositivePageExpectation(assertion.kind));
  if (positives.length === 0) return verdict("checked_not_proven", "negative_only");
  const found = verdictOfWitnesses(positives, claim, resultOf);
  return verdict(found.result, found.reason, found.checkIds);
}

/** One verdict per claim that has at least one linked check, in the order of `claims`. A claim no check is linked to has no verdict here (a check of another kind carries it). */
export function pageCheckProofOf(input: PageCheckProofInput): PageCheckProofVerdict[] {
  const assertions = pageAssertionsOf(input.checks);
  const resultOf = (id: string): PageAssertionOutcome => input.results?.find((row) => row.id === id) ?? { id, before: "not_run", after: "not_run" };
  return input.claims.flatMap((claim) => {
    const linkedIds = input.checks.filter((check) => check.proves.includes(claim.claimId)).map((check) => check.id);
    if (linkedIds.length === 0) return [];
    const verdict = verdictOfClaim(claim, linkedIds, { assertions, resultOf });
    return input.results === undefined && input.notRun !== undefined && verdict.reason === "candidate_not_run" ? [{ ...verdict, reason: input.notRun }] : [verdict];
  });
}
