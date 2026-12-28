// CLEAN-COPY TEST TOOLS (deep check 1227): the package NAMES a clean side really has installed, read from its own environment after every install step ran.
//
// WHY NAMES: a build or dependency file the change edits can bring a package a new test needs (a pytest plugin, a test library, a test extra), and the original code's side then lacks it: the new test fails there for the missing package, which is no
// failure of the old CODE. No file format is parsed to find that out (a requirements file that includes another, a test extra under any table, an `-e .[test]` line whose extra is declared in setup.cfg): the two sides are asked what they have.
// A side that has every name the candidate has can credit the change; a side that lacks one cannot. Versions are not compared (a plain version bump keeps its credit), and the project's own package is not a difference.

/** What a side has installed: its package names (normalised, the project's own package left out), or "unreadable" when the list could not be read. */
export type InstalledNames = { state: "read"; names: readonly string[]; /** `name==version` of every name (absent: not kept): compared only where no build file changed and no guard run was made. */ versions?: readonly string[] } | { state: "unreadable" };

/** A package name as the packaging rules compare it: lower case, every run of `-`, `_` and `.` one `-`. */
export const normalisedName = (name: string): string => name.toLowerCase().replace(/[-_.]+/gu, "-");

const trimEnd = (path: string): string => (path.length > 1 ? path.replace(/\/+$/u, "") : path);

/**
 * The names in the output of a list command: the folder it ran in on the first line (`pwd -P`), then the packages as JSON (`uv pip list --format json`, `pip list --format json`). The project's own package is the editable install whose
 * location is that folder: it is left out, so renaming or re-versioning it is no difference. Anything else (no folder, not JSON, an entry without a name) is "unreadable", never an empty list.
 */
export function installedNamesOf(stdout: string): InstalledNames {
  const cut = stdout.indexOf("\n");
  if (cut < 0) return { state: "unreadable" };
  const folder = trimEnd(stdout.slice(0, cut).trim());
  let listed: unknown;
  try { listed = JSON.parse(stdout.slice(cut + 1)); } catch { return { state: "unreadable" }; }
  if (folder === "" || !Array.isArray(listed)) return { state: "unreadable" };
  const names = new Set<string>();
  const versions = new Set<string>();
  for (const entry of listed as unknown[]) {
    const row = entry as { name?: unknown; editable_project_location?: unknown } | null;
    if (row === null || typeof row !== "object" || typeof row.name !== "string" || row.name === "") return { state: "unreadable" };
    if (typeof row.editable_project_location === "string" && trimEnd(row.editable_project_location) === folder) continue;
    names.add(normalisedName(row.name));
    versions.add(`${normalisedName(row.name)}==${typeof (row as { version?: unknown }).version === "string" ? (row as { version: string }).version : ""}`);
  }
  return { state: "read", names: [...names].sort(), versions: [...versions].sort() };
}

/** A list with every entry tied to its repository (one repository's packages never stand for another's: a tool missing in one is not hidden by the same name in another). */
export function inRepository(list: InstalledNames, repoPath: string): InstalledNames {
  if (list.state === "unreadable") return list;
  const tie = (entry: string): string => `${repoPath}\u0000${entry}`;
  return { state: "read", names: list.names.map(tie), ...(list.versions === undefined ? {} : { versions: list.versions.map(tie) }) };
}

/** Several lists as one: every name of every list; unreadable when any is. */
export function combinedNames(lists: readonly InstalledNames[]): InstalledNames {
  const names = new Set<string>();
  const versions = new Set<string>();
  for (const list of lists) {
    if (list.state === "unreadable") return list;
    for (const name of list.names) names.add(name);
    for (const version of list.versions ?? []) versions.add(version);
  }
  return { state: "read", names: [...names].sort(), ...(lists.every((list) => list.state === "read" && list.versions !== undefined) ? { versions: [...versions].sort() } : {}) };
}
