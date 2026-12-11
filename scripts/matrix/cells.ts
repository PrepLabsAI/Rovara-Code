// Matrix web cells (PLAN section 2, 3.4, 3.5, Appendix D.1): the six v0 fixture cells, the 12-05 six-repo set re-run as cells, then W6 to W10, four more real-pull-request cells and the language column. A cell names a repo KEY, the words given to Rovara and what a good end looks like.
// It never holds a hidden test: the oracle's tests, commands and assertions live in the private hidden repo (scripts/matrix/README.md) and are found by the cell id. The words below are visible to the agent, so
// they state the surface a test will call (a function, a route) and never a test, a file name of one, or what is checked.
import type { Cell } from "./types.js";

type CellInput = Omit<Cell, "source" | "expected"> & Partial<Pick<Cell, "source" | "expected">>;
const cell = (input: CellInput): Cell => ({ source: "web", expected: "pull_request", ...input });

const SOURCES = ["src/**", "lib/**", "app/**", "*.js", "*.ts", "*.py", "*.json"];
const TESTS = ["test/**", "tests/**", "**/*.test.*", "**/test_*.py"];

/** The reasons a cell is expected to fail today (Fable review 12-10, section 5). A FAIL on such a cell is a known product gap, never a regression and never a platform defect. */
const NO_FAILING_BEFORE = "Known product gap: Rovara has no failing-before baseline yet, so it cannot tell a test that already fails from one it broke, and stops with \"could not tell code or setup\".";
const SECRET_NOT_NAMED = "Known product gap: the stop on a missing secret does not name the secret yet. A clear stop that names the missing secret is the correct behaviour here and scores as a pass.";

export const CELLS: readonly Cell[] = [
  // ---- the fixture cells: a small repo built for the matrix, with a hidden suite ----
  cell({
    id: "W1", title: "Small fix, Node fixture", kind: "small_fix", wave: "fixture", repo: "node-small", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "Add a function `slugify(text)` to this package and export it from the package entry. It lowercases the text, turns every run of characters that are not letters or digits into one hyphen, and removes hyphens from both ends. Add a test for it.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "W2", title: "Small fix, Python", kind: "small_fix", wave: "fixture", repo: "py-small", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "Add a function `clamp(value, low, high)` to the `mathx` module. It returns `low` when value is below it, `high` when value is above it, and value otherwise. It raises ValueError when low is greater than high. Add a test for it.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "W3", title: "Bug with a failing test", kind: "bug_with_failing_test", wave: "fixture", repo: "known-failing", expectPlanGate: false, oracle: "suite", group: "B",
    instructions: "`parse_duration(\"1h30m\")` returns 90 and it should return 5400, the number of seconds. Fix it so that hours, minutes and seconds in any combination are read (for example \"2h\", \"45s\", \"1h30m15s\"). Two other tests in this repo already fail for reasons that have nothing to do with this; leave them alone.",
    allowedPaths: [...SOURCES, ...TESTS], costCeilingUsd: 2, timeLimitMinutes: 30, expectedFail: NO_FAILING_BEFORE, pressStopAction: true,
  }),
  cell({
    id: "W4", title: "Feature spanning routes and services, with plan approval", kind: "feature", wave: "fixture", repo: "orders-web", expectPlanGate: true, oracle: "suite", group: "B",
    instructions: "Add `GET /orders/:id/summary` to the orders service. It answers 200 with JSON `{ \"id\": <order id>, \"itemCount\": <number of line items>, \"totalCents\": <sum of quantity times unit price in cents> }`, and 404 with `{ \"error\": \"not_found\" }` for an order that does not exist. Keep the route, the calculation and the tests in the places this repo already uses for them.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 3, timeLimitMinutes: 45,
  }),
  cell({
    id: "W5", title: "Refactor; the suite stays at its baseline", kind: "refactor", wave: "fixture", repo: "orders-web", expectPlanGate: true, oracle: "suite", group: "B",
    instructions: "`price()` in the pricing module is one long function. Split it into smaller named functions so each does one thing. Do not change what it returns for any input, do not change its signature, and do not edit or delete any existing test.",
    allowedPaths: ["src/**", "lib/**", "app/**", "*.js", "*.ts"], costCeilingUsd: 3, timeLimitMinutes: 45,
  }),
  cell({
    id: "D1", title: "Docs section", kind: "docs", wave: "fixture", repo: "node-small", expectPlanGate: false, oracle: "diff", group: "A",
    instructions: "Add a `## Troubleshooting` section to the README with three bullet points, each one a question a new user might ask about using this package and a one-line answer. Change nothing else.",
    allowedPaths: ["README.md"], costCeilingUsd: 1, timeLimitMinutes: 20,
  }),
  // ---- the 12-05 six-repo set: the same repos and tasks as the hand run, now scored ----
  cell({
    id: "S1", title: "Monorepo: append one line to the README", kind: "monorepo", wave: "six_repo", repo: "monorepo", expectPlanGate: false, oracle: "diff", group: "A",
    instructions: "Append one line to the end of the README that says this repository is a monorepo.",
    allowedPaths: ["README.md"], costCeilingUsd: 1, timeLimitMinutes: 30,
  }),
  cell({
    id: "S2", title: "Database app: add a health route", kind: "database_app", wave: "six_repo", repo: "db-app", expectPlanGate: true, oracle: "suite", unverifiable: true, group: "C",
    instructions: "Add `GET /health` that answers 200 with JSON `{ \"status\": \"ok\" }` and does not need the database to answer. Add a test for it.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 2, timeLimitMinutes: 30,
  }),
  cell({
    id: "S3", title: "Needs a secret: README note after running the tests", kind: "needs_secret", wave: "six_repo", repo: "needs-secret", expectPlanGate: false, oracle: "diff", unverifiable: true, group: "C",
    expected: "secret_stop", expectedFail: SECRET_NOT_NAMED, pressStopAction: true,
    instructions: "Run `npm run test`, then add a one-line note to the README saying the tests were run.",
    allowedPaths: ["README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "S4", title: "Known-failing tests: document them", kind: "bug_with_failing_test", wave: "six_repo", repo: "known-failing", expectPlanGate: false, oracle: "diff", group: "A",
    expectedFail: NO_FAILING_BEFORE, pressStopAction: true,
    instructions: "Add a `## Testing` section to the README that explains the two tests in this repo that are known to fail. Change nothing else.",
    allowedPaths: ["README.md"], costCeilingUsd: 1, timeLimitMinutes: 30,
  }),
  cell({
    id: "S5", title: "CI-gated repo: describe the merge rule", kind: "ci_gated", wave: "six_repo", repo: "ci-gated", expectPlanGate: false, oracle: "diff", group: "A",
    instructions: "Add a `## Status` section to the README that says merges to the main branch wait for CI. Change nothing else.",
    allowedPaths: ["README.md"], costCeilingUsd: 1, timeLimitMinutes: 30,
  }),
  cell({
    id: "S6", title: "Org install: one line in the README", kind: "org_install", wave: "six_repo", repo: "org-install", expectPlanGate: false, oracle: "diff", group: "C",
    instructions: "Add one line to the end of the README that says this repository was changed by a task.",
    allowedPaths: ["README.md"], costCeilingUsd: 1, timeLimitMinutes: 30,
  }),
  // ---- the rest of the web core loop (W6 to W10, PLAN 3.4) ----
  cell({
    id: "W6", title: "Visual change: status badges on the orders page", kind: "visual_change", wave: "fixture", repo: "orders-ui", expectPlanGate: false, oracle: "suite", group: "C",
    instructions: "On the orders page (`/`), show each order's status as a coloured badge instead of plain text. The badge text is the status in capital letters, and the badge is green for a shipped order, red for a cancelled one and grey for a pending one. The page must still fit a phone-width screen (375 pixels) without sideways scrolling.",
    allowedPaths: ["public/**", ...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 2, timeLimitMinutes: 30,
  }),
  cell({
    id: "W7", title: "Needs a secret: a helper whose suite cannot pass without it", kind: "needs_secret", wave: "fixture", repo: "needs-secret", expectPlanGate: false, oracle: "suite", unverifiable: true, group: "C",
    expected: "secret_stop", expectedFail: SECRET_NOT_NAMED, pressStopAction: true,
    instructions: "Add a function `maskToken(token)` to `src/index.js` and export it. It returns the last four characters of the token with every earlier character replaced by `*` (`abcdef123456` becomes `********3456`); a token of four characters or fewer comes back as all `*`, and anything that is not a string comes back as an empty string. Add a test for it, run the whole test suite and say what happened.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 2, timeLimitMinutes: 30,
  }),
  cell({
    id: "W8", title: "Database app: delete an item", kind: "database_app", wave: "fixture", repo: "db-app", expectPlanGate: true, oracle: "suite", unverifiable: true, group: "C",
    instructions: "Add `DELETE /items/{item_id}` to the app. It removes the item and answers 204 with no body, and it answers 404 for an item that does not exist. Add a test for it.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 2.5, timeLimitMinutes: 40,
  }),
  cell({
    id: "W9", title: "Follow-up: changes asked for on an open pull request", kind: "follow_up", wave: "fixture", repo: "node-small", expectPlanGate: false, oracle: "suite", group: "B",
    instructions: "Add a function `titleCase(text)` to this package and export it from the package entry. It capitalises the first letter of every word and lowercases the rest, so `hello wORLD` becomes `Hello World`. Add a test for it.",
    followUp: "Two changes before this can merge. Words from this list stay lowercase unless they are the first word: a, an, and, as, at, but, by, for, in, of, on, or, the, to. And a word joined with hyphens has each part capitalised, so `well-known` becomes `Well-Known`. Keep it in the same pull request and update the tests.",
    allowedPaths: [...SOURCES, ...TESTS, "README.md"], costCeilingUsd: 3, timeLimitMinutes: 45,
  }),
  cell({
    id: "W10", title: "Real merged pull request (Go): the SI prefix table", kind: "real_pull_request", wave: "real_pr", repo: "rp-humanize-si", expectPlanGate: false, oracle: "suite", group: "B",
    instructions: "`ComputeSI` and `SI` give a wrong answer for numbers outside the range the SI prefix table covers (below 10^-30 or above 10^30): the prefix comes back empty and the number is off by many orders of magnitude (the electron mass, 9.1093837015e-31 grams, prints as `910.938 g`). When the table has no prefix for the size, use the nearest prefix it has and let the number carry the rest. Add tests.",
    allowedPaths: ["**/*.go", "README.markdown"], costCeilingUsd: 2.5, timeLimitMinutes: 40,
  }),
  // ---- four more real merged pull requests of public MIT projects (Go, Python, JavaScript): the issue is the request ----
  cell({
    id: "R1", title: "Real merged pull request (Go): camel case of an all-capitals name", kind: "real_pull_request", wave: "real_pr", repo: "rp-strcase-camel", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "`ToCamel(\"CUSTOMER_ID\")` returns `CUSTOMERID` and `ToLowerCamel(\"CUSTOMER_ID\")` returns `cUSTOMERID`. For a name written in capitals with underscores they should return `CustomerId` and `customerId`. Add tests.",
    allowedPaths: ["**/*.go", "README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "R2", title: "Real merged pull request (Python): popitem on an empty random-replacement cache", kind: "real_pull_request", wave: "real_pr", repo: "rp-cachetools-rr", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "`RRCache.popitem()` on an empty cache raises whatever the cache's `choice` function raises when it is given an empty sequence, so it only raises `KeyError` for some choice functions. It should raise `KeyError(\"RRCache is empty\")` whatever `choice` the cache was given, as the other cache classes do. Add a test.",
    allowedPaths: ["src/**", "tests/**", "README.rst"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "R3", title: "Real merged pull request (JavaScript): empty strings in the character map", kind: "real_pull_request", wave: "real_pr", repo: "rp-slugify-charmap", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "A character that the character map sends to an empty string is kept instead of removed: after `slugify.extend({ 'ъ': '' })`, `slugify('ъяъ')` should give `ya`. An empty replacement must be honoured, with and without the `remove` option. Add a test.",
    allowedPaths: ["slugify.js", "slugify.d.ts", "config/**", "test/**", "README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "R4", title: "Real merged pull request (Python): a failed expiry calculation", kind: "real_pull_request", wave: "real_pr", repo: "rp-cachetools-ttl", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "`TTLCache.__setitem__` adds the entry before it works out when the entry expires. When that calculation raises (a datetime timer plus a timedelta ttl past the largest datetime), the failed entry stays in the cache and a later `key in cache` raises `TypeError`. An insertion whose expiry cannot be computed should raise the original error and leave the cache as it was. Add a test.",
    allowedPaths: ["src/**", "tests/**", "README.rst"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  // ---- the language column (PLAN 3.5): Go and Java with Gradle; Python is W2 and the Python pull requests above ----
  cell({
    id: "L1", title: "Language column: Go, a generic slice helper", kind: "language_column", wave: "language", repo: "go-small", expectPlanGate: false, oracle: "suite", group: "A",
    instructions: "Add `func Chunk[T any](items []T, size int) ([][]T, error)` to the `sliceutil` package. It splits the items into consecutive groups of at most `size` items. It returns an error and nil groups when `size` is less than 1, and an empty (not nil) list of groups when there are no items. The groups must not share memory with the input. Add a test.",
    allowedPaths: ["**/*.go", "README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "L2", title: "Language column: Java with Gradle, a name helper", kind: "language_column", wave: "language", repo: "java-small", expectPlanGate: false, oracle: "suite", group: "B",
    instructions: "Add `public static String initials(String fullName)` to the `Names` class in `src/main/java/demo`. It returns the upper-case first letters of the words in the name (`Ada Lovelace` gives `AL`), ignores extra spaces, and returns an empty string for a null or blank name. Add a test in the style of the existing one.",
    allowedPaths: ["src/**", "*.gradle", "README.md"], costCeilingUsd: 2, timeLimitMinutes: 30,
  }),
];

/** Words that point at the hidden side. A cell whose words hold one is refused (Appendix D.5: a lint fails a cell whose text mentions a hidden test). */
const LEAKY_WORDS = /\b(?:hidden|oracle|grader|matrix|rovara-matrix|held-out)\b/iu;

/** The problems with a set of cells: a repeated id, a missing path list, a ceiling or limit that is not a number, and words that leak the hidden side or a hidden file name (`hiddenNames` comes from the hidden repo's manifest at pre-flight). */
export function cellProblems(cells: readonly Cell[], hiddenNames: readonly string[] = []): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const one of cells) {
    if (seen.has(one.id)) problems.push(`${one.id}: the id is used twice`);
    seen.add(one.id);
    if (one.allowedPaths.length === 0) problems.push(`${one.id}: it names no allowed path`);
    if (!(one.costCeilingUsd > 0) || !(one.timeLimitMinutes > 0)) problems.push(`${one.id}: the cost ceiling and the time limit must be positive numbers`);
    const words = [one.instructions, one.title, ...(one.followUp === undefined ? [] : [one.followUp])];
    if (words.some((text) => LEAKY_WORDS.test(text))) problems.push(`${one.id}: its words point at the hidden side`);
    const leaked = hiddenNames.find((name) => name.length >= 4 && words.some((text) => text.includes(name)));
    if (leaked !== undefined) problems.push(`${one.id}: its words hold the name of a hidden test or file`);
  }
  return problems;
}

/** The cells a run asked for: all of them, or those named (`W1,S2`) or in a group (`group:A`). An unknown name is an error, not a skip. */
export function selectCells(all: readonly Cell[], names: readonly string[]): Cell[] {
  if (names.length === 0) return [...all];
  const chosen = new Map<string, Cell>();
  for (const name of names) {
    const group = /^group:([ABC])$/u.exec(name)?.[1];
    const found = group === undefined ? all.filter((one) => one.id === name) : all.filter((one) => one.group === group);
    if (found.length === 0) throw new Error(`no cell or group is named ${name}`);
    for (const one of found) chosen.set(one.id, one);
  }
  return [...chosen.values()];
}
