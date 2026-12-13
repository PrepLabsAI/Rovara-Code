// AUTO-SERVICES, what the task's own record says, for the plan card: the `test_services` group of `card.alsoApproving` (JOURNEY-CODE's contract, one group per kind: what approving the plan ALSO covers, so a person is never
// surprised by a service or a command they were not shown). Pure: it reads the task's record (`readAutoServices`) and nothing else. It is informational ("Nothing to approve."): what is derived here reaches nothing outside
// the run's own sealed network, and a migration command is the known tool's plain form, run in the sealed round only (auto-services.ts). The card's builder list (`ALSO_APPROVING_BUILDERS`, core/task-view/also-approving.ts, on
// JOURNEY-CODE's branch) calls this once that branch is merged; this file holds the words and the limits so the group is the same wherever it is drawn.
import type { AutoRecord } from "./auto-services.js";

/** The group's shape, as JOURNEY-CODE's contract states it: 1 to 8 lines of at most 240 characters, one `after` line. */
export interface TestServicesAlsoApproving { kind: "test_services"; title: string; lines: string[]; after: string }

export const TEST_SERVICES_GROUP_TITLE = "Test services Rovara starts for the checks";
export const TEST_SERVICES_GROUP_AFTER = "Rovara starts these for the checks. Nothing to approve.";
const LINES_MAX = 8;
const LINE_MAX = 240;
const clip = (text: string): string => text.replace(/\s+/gu, " ").trim().slice(0, LINE_MAX);

const startedLine = (dependency: AutoRecord["dependencies"][number]): string => {
  if (dependency.backing.kind === "emulated") return clip(`${dependency.name}: Rovara local AWS, a local copy of ${dependency.backing.awsServices.join(", ")} (no AWS account is used)`);
  return clip(`${dependency.name}: a ${dependency.family} database or service from Rovara's image list, started fresh for each round`);
};

/** The group for a task's record, or undefined when the task has nothing to say (no record, or nothing started and nothing left out). Started services first, then what was left out (the record's fixed notes), then the migration command. */
export function testServicesAlsoApproving(record: AutoRecord | undefined): TestServicesAlsoApproving | undefined {
  if (record === undefined) return undefined;
  const started = record.dependencies.map(startedLine);
  const leftOut = record.notes.map((note) => clip(`Left out: ${note}`));
  const migrate = record.migrate === undefined ? [] : [clip(`Runs before the checks, in a sealed round only, in ${record.migrate.cwd}: ${record.migrate.line} (found through ${record.migrate.file})`)];
  const all = [...started, ...migrate, ...leftOut];
  if (all.length === 0) return undefined;
  // The migration command and the services come first; if there are too many lines, the left-out ones are what is cut (the count says so).
  const lines = all.length <= LINES_MAX ? all : [...all.slice(0, LINES_MAX - 1), clip(`and ${String(all.length - (LINES_MAX - 1))} more`)];
  return { kind: "test_services", title: TEST_SERVICES_GROUP_TITLE, lines, after: TEST_SERVICES_GROUP_AFTER };
}
