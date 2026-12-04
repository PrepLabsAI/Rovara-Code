// "Test the tests" on its own: Rovara decides when to plant small mistakes in the changed lines and see whether the tests notice (mutation on the changed lines). Owner design 2026-12-03:
//   - the project setting `mutationCheck` is "auto" (the default), "always" or "off";
//   - Auto runs it when the change touches a risky area (money, sign-in, permissions, security, data deletion or migrations, found from paths, identifiers and diff content), when the plan or the reviewer
//     rated the change high risk, or when the change adds new logic with few new test assertions; otherwise it is skipped as "Not needed: low-risk change";
//   - it is kept cheap: the changed lines only, at most 8 planted mistakes, a time cap, and a skip ("Skipped: not enough budget left") when the task's remaining budget cannot cover it.
// This file is the PURE half: the setting, the decision, the words and the shapes the worker and the broker share. It reads nothing and runs nothing; the worker runs the check (worker/verification/auto-mutation*.ts).
import { z } from "zod";

// ---- the project setting

export const MUTATION_CHECK_SETTINGS = ["auto", "always", "off"] as const;
export const MutationCheckSettingSchema = z.enum(MUTATION_CHECK_SETTINGS);
export type MutationCheckSetting = z.infer<typeof MutationCheckSettingSchema>;
/** What a project that never chose has. */
export const DEFAULT_MUTATION_CHECK_SETTING: MutationCheckSetting = "auto";
/** The setting a record names, else the default. Anything else (an unreadable value) reads as the default too: a setting that cannot be read never turns the check off. */
export const mutationCheckOf = (settings: { mutationCheck?: MutationCheckSetting | undefined } | undefined): MutationCheckSetting => settings?.mutationCheck ?? DEFAULT_MUTATION_CHECK_SETTING;
/** How strict a setting is (more checking is stricter); changing to a lower number is loosening. */
const STRICTNESS: Readonly<Record<MutationCheckSetting, number>> = { off: 0, auto: 1, always: 2 };
/** Whether `next` checks less than `current`: always to auto, or either to off. The same rule as the other settings: a loosening change is made from the website's own client only. */
export const mutationCheckLoosens = (current: MutationCheckSetting, next: MutationCheckSetting): boolean => STRICTNESS[next] < STRICTNESS[current];

/** The line How we work shows on the Check step for the setting (the control to change it is the website's, a Cloud follow-up). */
export function mutationCheckLine(setting: MutationCheckSetting): string {
  if (setting === "off") return "Test the tests: Off. Rovara does not plant mistakes to see whether the tests notice.";
  if (setting === "always") return "Test the tests: Always. Rovara plants up to 8 small mistakes in the changed lines and checks the tests notice, on every change.";
  return "Test the tests: Auto. Rovara plants up to 8 small mistakes in the changed lines when a change touches money, sign-in, permissions, security or data deletion, is rated high risk, or adds new logic with few new test assertions.";
}

// ---- the caps (kept cheap)

/** The most planted mistakes in one run, chosen across the changed hunks. */
export const MUTATION_AUTO_MAX_MUTANTS = 8;
/** The whole run's time cap, copies and test runs together. */
export const MUTATION_AUTO_TOTAL_MS = 5 * 60_000;
/** One test run's cap on a planted mistake. */
export const MUTATION_AUTO_RUN_MS = 60_000;
/** Less time than this left in the round is "not enough budget left". */
export const MUTATION_AUTO_MIN_MS = 60_000;
/** The builder gets ONE extra turn for survivors, and the check runs once more after it. */
export const MUTATION_AUTO_EXTRA_TURNS = 1;
/** New logic: at least this many added non-test code lines... */
export const MUTATION_NEW_LOGIC_MIN_LINES = 10;
/** ...with fewer than one new test assertion for every this many of them. */
export const MUTATION_LINES_PER_ASSERTION = 10;
/** What the extra builder turn is counted at in the Start quote's "up to": model calls at the build stage's rates (estimate service). The test runs are compute, not model spend. */
export const MUTATION_EXTRA_UP_TO_CALLS = 3;
/** The expected extra cost when no rates are known (the quote cannot price the stage): dollars. */
export const MUTATION_FALLBACK_EXTRA_USD = 0.5;

// ---- the words

export const MUTATION_WORDS = {
  off: "Off for this project",
  lowRisk: "Not needed: low-risk change",
  noBudget: "Skipped: not enough budget left",
  unsupported: "Not run: unsupported file type",
  noMutants: "Not run: no safe changed lines to change",
  noTestCommand: "Not run: no test command found",
  baselineFailed: "Not run: the tests did not pass on a clean copy",
  unstable: "Not run: the tests were not stable",
  timedOut: "Not run: the check ran out of time",
  unreadable: "Not run: the changed code could not be read safely",
  tooLarge: "Not run: the repository is too large to copy",
  noResults: "Not run: no planted mistake gave a usable result",
  noSafePlace: "Not run: no safe place to run the planted mistakes",
  workerOld: "Not run: worker doesn't support it yet",
} as const;

// ---- risky areas, found from paths, identifiers and the added lines

export type MutationArea = "money" | "sign-in" | "permissions" | "security" | "data deletion" | "migrations";

/**
 * The paths that make a change risky: the same set `assessRisk` uses (broker `core/proof/risk.ts`, a test pins that the two agree), so Rovara has one idea of a sensitive path. Matched on the whole path, lower-cased,
 * written with `/`, so a directory name is a whole path segment.
 */
export const MUTATION_SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)(migrations|auth|authn|authz|security|oauth|saml|sso|jwt|crypto|permissions|credentials|payments|billing|secrets|iam|infra|terraform|cdk)(\/|$)/,
  /(^|\/)\.github\/workflows(\/|$)/,
  /(^|\/)codeowners$/,
  /(^|\/)\.rovara\/(playbook|project)\.(ya?ml|json)$/,
  /(^|\/)\.github\/(settings\.ya?ml|rulesets?(\/|$)|branch[-_]protection[^/]*)$/,
  /\.(sql|tf)$/,
  /(^|\/)dockerfile$/,
];
const SENSITIVE_NAME_WORDS: ReadonlySet<string> = new Set(["auth", "authn", "authz", "security", "oauth", "saml", "sso", "jwt", "crypto", "permissions", "credentials", "secrets", "iam"]);
const DOCUMENT_EXTENSIONS = /\.(md|mdx|markdown|txt|rst|adoc)$/u;
const normalizedPath = (path: string): string => path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "").toLowerCase();

/** Whether a path is sensitive (a sensitive folder or file name; documents about a topic are not code for it). */
export function isMutationSensitivePath(path: string): boolean {
  const value = normalizedPath(path);
  if (MUTATION_SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(value))) return true;
  const name = value.split("/").at(-1) ?? "";
  return !DOCUMENT_EXTENSIONS.test(name) && name.split(/[-_.]/u).some((word) => SENSITIVE_NAME_WORDS.has(word));
}

/** The words of an identifier or a line: camelCase, snake_case, kebab-case and dotted names split, lower-cased. */
export function mutationWordsOf(text: string): string[] {
  return text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u).filter((word) => word !== "");
}

const AREA_WORDS: ReadonlyArray<readonly [MutationArea, ReadonlySet<string>]> = [
  ["money", new Set(["payment", "payments", "billing", "invoice", "invoices", "refund", "refunds", "charge", "charges", "checkout", "subscription", "subscriptions", "price", "prices", "pricing", "currency", "tax", "taxes", "ledger", "payout", "payouts", "wallet", "money", "cents", "stripe", "paypal"])],
  ["sign-in", new Set(["auth", "authn", "authenticate", "authenticated", "authentication", "login", "logout", "signin", "signup", "password", "passwords", "passwd", "credential", "credentials", "jwt", "oauth", "saml", "sso", "otp", "mfa", "2fa"])],
  ["permissions", new Set(["permission", "permissions", "authz", "authorize", "authorized", "authorization", "rbac", "acl", "acls", "privilege", "privileges", "entitlement", "entitlements", "isadmin", "admin", "admins", "role", "roles", "superuser"])],
  ["security", new Set(["security", "secret", "secrets", "encrypt", "encrypted", "encryption", "decrypt", "decryption", "crypto", "csrf", "xss", "sanitize", "sanitizer", "hmac"])],
  ["migrations", new Set(["migrate", "migrates", "migration", "migrations"])],
];
const DELETE_VERBS: ReadonlySet<string> = new Set(["delete", "deletes", "destroy", "purge", "truncate", "drop", "erase", "wipe"]);
const DELETE_NOUNS: ReadonlySet<string> = new Set(["table", "tables", "database", "db", "user", "users", "account", "accounts", "customer", "customers", "tenant", "tenants", "record", "records", "row", "rows", "data", "bucket", "volume", "backup", "backups", "collection", "schema"]);

/** The risky areas a line of added code names, by its words. Pure; nothing about the line is kept. */
export function mutationAreasOfLine(line: string): MutationArea[] {
  const words = mutationWordsOf(line);
  if (words.length === 0) return [];
  const found: MutationArea[] = [];
  for (const [area, set] of AREA_WORDS) if (words.some((word) => set.has(word))) found.push(area);
  if (words.some((word) => DELETE_VERBS.has(word)) && words.some((word) => DELETE_NOUNS.has(word))) found.push("data deletion");
  return found;
}

// ---- which files are tests, which are code, and what is an assertion

const TEST_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|spec|specs|e2e)(\/|$)/u,
  /\.(test|spec)\.[a-z0-9]+$/u,
  /_test\.(go|py|rb|exs?|rs|cc|cpp|c)$/u,
  /(^|\/)test_[^/]+\.py$/u,
  /(^|\/)[^/]*(test|tests|spec)\.(java|kt|scala|cs|swift|php)$/u,
];
export const isMutationTestPath = (path: string): boolean => TEST_PATH_PATTERNS.some((pattern) => pattern.test(normalizedPath(path)));
const CODE_EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx|py|go|java|kt|kts|rs|rb|php|cs|swift|scala|c|cc|cpp|h|hpp|ex|exs|sh)$/u;
export const isMutationCodePath = (path: string): boolean => CODE_EXTENSIONS.test(normalizedPath(path));
const ASSERTION_LINE = /(?:\b(?:expect|assert\w*|require|should|verify|check|ok|equal|deepEqual|toBe\w*|toEqual\w*|toThrow\w*|toHaveBeen\w*|assertEquals?|assertThat|XCTAssert\w*)\s*[.(]|\bassert\b|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|\bself\.assert\w*\s*\(|\bpytest\.raises\b|\bwith\s+raises\b|\.should\b|\bassert_\w+\s*[!(])/u;
/** Whether a line of a test file asserts something (a language-agnostic read: the common assertion words and call shapes). */
export const isMutationAssertionLine = (line: string): boolean => ASSERTION_LINE.test(line);
const COMMENT_ONLY = /^\s*(?:\/\/|#|\*|\/\*|\*\/|--|<!--|;)/u;
/** Whether a line of added code is logic: not blank and not only a comment. */
export const isMutationCodeLine = (line: string): boolean => line.trim() !== "" && !COMMENT_ONLY.test(line);

// ---- the decision

export type MutationTrigger = "always" | "risky_area" | "rated_high_risk" | "new_logic_few_tests";

/** One changed file as the worker read it from the diff (the exact lines of the candidate, never the agent's own account). */
export interface MutationChangeFile {
  path: string;
  /** Added, non-blank, non-comment lines of code in the file (the hunks' lines). */
  addedCodeLines: number;
  /** Added lines that assert something (counted in test files only). */
  addedAssertions: number;
  /** The added lines' words, for the risky-area read: at most `MUTATION_ADDED_TEXT_MAX` characters; never shown. */
  addedText?: string | undefined;
}
export const MUTATION_ADDED_TEXT_MAX = 40_000;

export interface MutationDecisionInput {
  setting: MutationCheckSetting;
  files: readonly MutationChangeFile[];
  /** The plan or the code reviewer rated this change high risk (the broker reads it from the task's own records). */
  ratedHighRisk?: boolean | undefined;
  /** What is left to spend: dollars left under the task's limit, what the extra builder turn is expected to cost, and the time left in the round. Any that is unknown does not block. */
  budget?: { remainingUsd?: number | undefined; expectedExtraUsd?: number | undefined; timeLeftMs?: number | undefined } | undefined;
}

export type MutationDecision =
  | { run: true; triggers: MutationTrigger[]; areas: MutationArea[] }
  | { run: false; reason: "off" | "low_risk" | "no_budget"; sentence: string };

/** Whether the remaining budget cannot cover the check: the money left is under the expected extra cost, or less than a minute is left. A figure that is not a finite non-negative number is unknown, and unknown does not block. */
export function mutationBudgetShort(budget: MutationDecisionInput["budget"]): boolean {
  if (budget === undefined) return false;
  const known = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value >= 0;
  if (known(budget.remainingUsd) && known(budget.expectedExtraUsd) && budget.remainingUsd < budget.expectedExtraUsd) return true;
  return known(budget.timeLeftMs) && budget.timeLeftMs < MUTATION_AUTO_MIN_MS;
}

/** The areas a sensitive path names (lower-cased, `/`-separated): its area words, migrations, else security (an infra or secrets path names no narrower area). */
function sensitivePathAreas(path: string): MutationArea[] {
  const words = mutationWordsOf(path);
  const found: MutationArea[] = AREA_WORDS.filter(([, set]) => words.some((word) => set.has(word))).map(([area]) => area);
  if (/(^|\/)migrations(\/|$)|\.sql$/u.test(path)) found.push("migrations");
  return found.length === 0 ? ["security"] : found;
}

/** The risky areas of one changed source file: a sensitive path, a code file whose own name names an area, and the added lines of a code file that name one. */
function riskyAreasOfFile(file: MutationChangeFile, risky: Set<MutationArea>): void {
  const path = normalizedPath(file.path);
  if (isMutationSensitivePath(file.path)) for (const area of sensitivePathAreas(path)) risky.add(area);
  // Only code names a risky area by its name or its lines (a document that explains the login is not the login).
  if (!isMutationCodePath(file.path)) return;
  // A code file whose own name names a risky area (`src/billing.ts`, `login.py`, `delete_account.go`) is that area even when its changed lines name nothing: a `>` changed in billing.ts is money code.
  for (const area of mutationAreasOfLine(path.replace(/\.[^./]+$/u, ""))) risky.add(area);
  if (file.addedText !== undefined) for (const line of file.addedText.slice(0, MUTATION_ADDED_TEXT_MAX).split("\n")) for (const area of mutationAreasOfLine(line)) risky.add(area);
}

/** Whether the change adds new logic with few new test assertions: enough added code lines outside tests, and fewer than one new assertion for every `MUTATION_LINES_PER_ASSERTION` of them. */
function newLogicFewTests(files: readonly MutationChangeFile[]): boolean {
  const lines = files.filter((file) => !isMutationTestPath(file.path) && isMutationCodePath(file.path)).reduce((sum, file) => sum + file.addedCodeLines, 0);
  const assertions = files.filter((file) => isMutationTestPath(file.path)).reduce((sum, file) => sum + file.addedAssertions, 0);
  return lines >= MUTATION_NEW_LOGIC_MIN_LINES && assertions * MUTATION_LINES_PER_ASSERTION < lines;
}

/** When the check runs. Pure: the setting, the change's own facts and what budget is left decide it; no model text does. */
export function decideMutationCheck(input: MutationDecisionInput): MutationDecision {
  if (input.setting === "off") return { run: false, reason: "off", sentence: MUTATION_WORDS.off };
  const triggers: MutationTrigger[] = [];
  if (input.setting === "always") triggers.push("always");
  // A risky area: only code that is not a test counts (a test of billing is not billing code).
  const risky = new Set<MutationArea>();
  for (const file of input.files) if (!isMutationTestPath(file.path)) riskyAreasOfFile(file, risky);
  if (risky.size > 0) triggers.push("risky_area");
  if (input.ratedHighRisk === true) triggers.push("rated_high_risk");
  if (newLogicFewTests(input.files)) triggers.push("new_logic_few_tests");
  if (triggers.length === 0) return { run: false, reason: "low_risk", sentence: MUTATION_WORDS.lowRisk };
  if (mutationBudgetShort(input.budget)) return { run: false, reason: "no_budget", sentence: MUTATION_WORDS.noBudget };
  return { run: true, triggers, areas: [...risky] };
}

// ---- what the broker sends the worker

/**
 * The coding run's `mutationCheck` payload (only when the project's setting is auto or always; "off" sends nothing). The worker decides from the diff it reads itself and these facts, which only the broker has.
 * Sent only to a worker whose /ping lists `task.mutationCheck.v1`.
 */
export const MutationCheckPayloadSchema = z.object({
  setting: z.enum(["auto", "always"]),
  /** The plan or the code reviewer rated the change high risk. */
  ratedHighRisk: z.literal(true).optional(),
  /** Dollars left under the task's limit (absent: unknown, which never blocks the check). */
  remainingUsd: z.number().finite().min(0).max(1_000_000).optional(),
  /** What the extra builder turn is expected to cost, in dollars (the estimate service's figure). */
  expectedExtraUsd: z.number().finite().min(0).max(1_000_000).optional(),
}).strict();
export type MutationCheckPayload = z.infer<typeof MutationCheckPayloadSchema>;
export const MUTATION_CHECK_FEATURE = "task.mutationCheck.v1";

// ---- what the worker reports and the pull request and the task show

/** The sentence a finished run says, or one of the fixed words. Nothing else is accepted: what a person reads is made from words Rovara wrote. */
const FIXED_WORDS: ReadonlySet<string> = new Set(Object.values(MUTATION_WORDS));
const RAN_SENTENCE = /^[0-8] of [1-8] planted mistakes? caught$/u;
const isReportSentence = (text: string): boolean => FIXED_WORDS.has(text) || RAN_SENTENCE.test(text);
const SURVIVOR_SENTENCE = /^(?:Changing `([^`\s]{1,15})` to `([^`\s]{1,15})`|Negating an if condition|Changing a value) on ([\p{L}\p{N}_@.+/ -]{1,160}):\d{1,7} was not caught by any test$/u;
const QUOTABLE_TOKEN = /^(?:===|!==|==|!=|<=|>=|<|>|&&|\|\||\+|-|\*|\/|%|and|or|true|false|True|False|\d{1,15})$/u;
/** One survivor line as `survivorSentence` writes it: the shape, with the quoted tokens from the fixed table. */
export function isSurvivorSentence(text: string): boolean {
  const match = SURVIVOR_SENTENCE.exec(text);
  return match !== null && text.length <= 240 && (match[1] === undefined || (QUOTABLE_TOKEN.test(match[1]) && QUOTABLE_TOKEN.test(match[2]!)));
}
const ReportSentence = z.string().min(1).max(240).refine(isReportSentence, "a sentence Rovara wrote");
const SurvivorLine = z.string().min(1).max(240).refine(isSurvivorSentence, "a survivor sentence Rovara wrote");
export const MutationCheckReportSchema = z.object({
  /** The code the report is about: the broker uses it only for exactly the candidate it recorded. */
  candidateDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  /** `ran`: planted mistakes were run. `skipped`: Rovara decided not to (a fixed reason). `not_run`: it decided to, and could not. */
  status: z.enum(["ran", "skipped", "not_run"]),
  /** The one line a person reads: "6 of 8 planted mistakes caught", "Not needed: low-risk change", and so on. */
  sentence: ReportSentence,
  triggers: z.array(z.enum(["always", "risky_area", "rated_high_risk", "new_logic_few_tests"])).max(4),
  caught: z.number().int().min(0).max(MUTATION_AUTO_MAX_MUTANTS),
  counted: z.number().int().min(0).max(MUTATION_AUTO_MAX_MUTANTS),
  /** Planted mistakes no test noticed, after the one extra turn, one line each. */
  survivors: z.array(SurvivorLine).max(MUTATION_AUTO_MAX_MUTANTS),
  /** The builder was given its one extra turn for survivors. */
  extraTurn: z.boolean(),
}).strict().superRefine((report, context) => {
  if (report.caught > report.counted) context.addIssue({ code: "custom", path: ["caught"], message: "caught is at most counted" });
});
export type MutationCheckReport = z.infer<typeof MutationCheckReportSchema>;

/** The words for a finished run. */
export const mutationRanSentence = (caught: number, counted: number): string => `${caught} of ${counted} planted ${counted === 1 ? "mistake" : "mistakes"} caught`;

const SAFE_PATH = /^[\p{L}\p{N}_@.+/ -]{1,160}$/u;

/** One survivor as a sentence: "Changing `>` to `>=` on billing.ts:42 was not caught by any test". The file is shown only when its name is plain; the tokens only from the fixed table. */
export function survivorSentence(input: { path: string; line: number; operator: string; original: string; replacement: string }): string {
  const place = `${SAFE_PATH.test(input.path) ? input.path : "a changed file"}:${Number.isSafeInteger(input.line) && input.line > 0 ? input.line : 0}`;
  const quote = (token: string) => `\`${token}\``;
  const what = input.operator === "condition" ? "Negating an if condition"
    : QUOTABLE_TOKEN.test(input.original) && QUOTABLE_TOKEN.test(input.replacement) ? `Changing ${quote(input.original)} to ${quote(input.replacement)}`
    : "Changing a value";
  return `${what} on ${place} was not caught by any test`;
}

/** The lines the pull request and the task page show under "Test strength": the one sentence, then each survivor. */
export function testStrengthLines(report: MutationCheckReport): string[] {
  return [report.sentence, ...report.survivors];
}

/**
 * What the builder reads for its ONE extra turn: the surviving planted mistakes, and what to do about them. The sentences are the report's own (fixed words and plain tokens); nothing from a test log goes in.
 */
export function mutationFeedbackText(survivors: readonly string[]): string {
  return [
    "Rovara planted small mistakes in the lines you changed and ran the tests. Some were not caught by any test, so the tests do not prove those lines work.",
    "You have one more turn. Strengthen the tests so each of these would fail: add or tighten an assertion that depends on the exact behaviour of that line. Do not change the code under test unless a test shows a real bug. Never delete or weaken a test.",
    "Run the tests again, then finish. Rovara plants the mistakes once more after this turn. End your final message with the Rovara result line, as before.",
    "",
    ...survivors.slice(0, MUTATION_AUTO_MAX_MUTANTS).map((sentence) => `- ${sentence}`),
  ].join("\n");
}

/** What a workflow keeps of its "Test strength" when its checks are recorded again: the report for the same code, nothing for other code. Spread into the new snapshot. */
export function testStrengthKept(report: MutationCheckReport | undefined, candidateChanged: boolean): { testStrength?: MutationCheckReport } {
  return report === undefined || candidateChanged ? {} : { testStrength: report };
}

/** Whether a coding run's payload may carry `mutationCheck`: a coding run alone. Adds the issue when it does not. */
export function addMutationModeIssue(payload: { mutationCheck?: unknown; workflowMode?: string | undefined }, context: { addIssue(issue: { code: "custom"; path: string[]; message: string }): void }): void {
  if (payload.mutationCheck !== undefined && payload.workflowMode !== "IMPLEMENT") context.addIssue({ code: "custom", path: ["mutationCheck"], message: "the mutation check is a coding run setting" });
}
