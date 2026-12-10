// Matrix v0's twelve web cells (PLAN section 2, Appendix D.1): six fixture cells, then the 12-05 six-repo set re-run as cells. A cell names a repo KEY, the words given to Rovara and what a good end looks like.
// It never holds a hidden test: the oracle's tests, commands and assertions live in the private hidden repo (scripts/matrix/README.md) and are found by the cell id. The words below are visible to the agent, so
// they state the surface a test will call (a function, a route) and never a test, a file name of one, or what is checked.
import type { Cell } from "./types.js";

type CellInput = Omit<Cell, "source" | "expected"> & Partial<Pick<Cell, "source" | "expected">>;
const cell = (input: CellInput): Cell => ({ source: "web", expected: "pull_request", ...input });

const SOURCES = ["src/**", "lib/**", "app/**", "*.js", "*.ts", "*.py", "*.json"];
const TESTS = ["test/**", "tests/**", "**/*.test.*", "**/test_*.py"];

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
    allowedPaths: [...SOURCES, ...TESTS], costCeilingUsd: 2, timeLimitMinutes: 30,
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
    instructions: "Run `npm run test`, then add a one-line note to the README saying the tests were run.",
    allowedPaths: ["README.md"], costCeilingUsd: 1.5, timeLimitMinutes: 30,
  }),
  cell({
    id: "S4", title: "Known-failing tests: document them", kind: "bug_with_failing_test", wave: "six_repo", repo: "known-failing", expectPlanGate: false, oracle: "diff", group: "A",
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
    if (LEAKY_WORDS.test(one.instructions) || LEAKY_WORDS.test(one.title)) problems.push(`${one.id}: its words point at the hidden side`);
    const leaked = hiddenNames.find((name) => name.length >= 4 && (one.instructions.includes(name) || one.title.includes(name)));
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
