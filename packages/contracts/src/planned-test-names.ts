// The plan's test names as a coding run is given them: a section the broker adds after the plan's Markdown copy (in the prompt, and in the plan the worker is sent as its own field). The coder reads it, and the worker reads it back
// to know which tests the plan names for which requirement, and which requirements KEEP behaviour: their tests pass on the code as it was before the change, so they are never asked to fail there. Written and read here, so the two
// sides cannot differ. An older worker shows the coder the same words and reads nothing back. Nothing here is evidence: it orders lists and words prompts.

/** The heading of the section. */
export const PLANNED_TEST_NAMES_HEADING = "Tests named for each requirement";
const KEEP_MARK = " (keep)";
const NO_TEST_NAMED = "no test named";
/** Said last when no requirement of this run needs a test that fails on the original code. */
const ONLY_KEEP_LINE = "Every requirement this run writes tests for is marked (keep).";

/** The requirements that keep behaviour, by claim id. `only`: this run writes tests for no other kind. */
export interface KeepRows { ids: readonly string[]; only: boolean }
export interface PlannedRequirement { id: string; keep: boolean; tests: string[] }
export interface PlannedTests { requirements: PlannedRequirement[]; onlyKeep: boolean }

/** A name as a Markdown code span that holds it exactly: the fence is one backtick longer than the longest run inside it, so nothing in the name can close it. */
function quoted(name: string): string {
  const fence = "`".repeat(1 + Math.max(0, ...(name.match(/`+/gu) ?? []).map((run) => run.length)));
  const space = name.startsWith("`") || name.endsWith("`") ? " " : "";
  return `${fence}${space}${name}${space}${fence}`;
}

/** The names in a list of code spans (`quoted`). */
function namesIn(list: string): string[] {
  return [...list.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/gu)].map((match) => { const name = match[2]!; return /^ (?:`.*|.*`) $/u.test(name) ? name.slice(1, -1) : name; });
}

/** The lines of the section, one a requirement. The ids and names are one line each already. */
export function plannedTestLines(planned: PlannedTests): string[] {
  return [
    ...planned.requirements.map((entry) => `- Requirement ${entry.id}${entry.keep ? KEEP_MARK : ""}: ${entry.tests.length === 0 ? NO_TEST_NAMED : entry.tests.map(quoted).join(", ")}`),
    ...(planned.onlyKeep ? [ONLY_KEEP_LINE] : []),
  ];
}

/** The section read back from a plan's Markdown (the last one: the broker adds it at the end); no requirement when there is none. */
export function plannedTestsIn(markdown: string | undefined): PlannedTests {
  const heading = `\n## ${PLANNED_TEST_NAMES_HEADING}\n`;
  const at = (markdown ?? "").lastIndexOf(heading);
  if (markdown === undefined || at < 0) return { requirements: [], onlyKeep: false };
  const lines = markdown.slice(at + heading.length).split(/\n## /u, 1)[0]!.split("\n");
  const requirements = lines.flatMap((line): PlannedRequirement[] => {
    const read = /^- Requirement (.{1,200}?)( \(keep\))?: (`.*|no test named)$/u.exec(line);
    return read === null ? [] : [{ id: read[1]!, keep: read[2] !== undefined, tests: namesIn(read[3]!) }];
  });
  return { requirements, onlyKeep: lines.includes(ONLY_KEEP_LINE) && requirements.some((entry) => entry.keep) };
}

/** The plan without the word that the run writes tests of behaviour to keep alone: for a run that is also given a person's own words, which may ask for more than the plan. The marks and the names stay. */
export function withoutOnlyKeep(markdown: string): string {
  const at = markdown.lastIndexOf(`\n${ONLY_KEEP_LINE}\n`);
  return at < 0 ? markdown : `${markdown.slice(0, at)}${markdown.slice(at + ONLY_KEEP_LINE.length + 1)}`;
}

/** Every test the plan names, those of requirements to keep first: the order the kept tests are written in starts with them (`kept-test-order.ts`). */
export const plannedLinksOf = (planned: PlannedTests): string[] => [...new Set([...planned.requirements.filter((entry) => entry.keep), ...planned.requirements.filter((entry) => !entry.keep)].flatMap((entry) => entry.tests))];
