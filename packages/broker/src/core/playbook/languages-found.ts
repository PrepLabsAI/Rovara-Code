// How we work: the languages Rovara found in a project's repositories. Pure over the free scan of each repository (SCAN), which names an ecosystem per folder (`ecosystems`) and the tool versions the repository's own files pin (`versions`). Nothing is
// guessed: a repository the scan could not read names no language, and a version is said only when the files name one plain number ("3.12", "20"); a range such as ">=3.10,<3.13" is not a version, so the language is named without it.
import type { ScanRepo } from "@preplabsai/rovara-code-api";

/** The name each scanner ecosystem goes by on the page; an ecosystem that is not a language (a tool the scanner also reads) is left out. */
const LANGUAGE_NAMES: Readonly<Record<string, string>> = { node: "Node", python: "Python", java: "Java", go: "Go", rust: "Rust", dotnet: ".NET", ruby: "Ruby", php: "PHP" };
const PLAIN_VERSION = /^\d{1,4}(?:\.\d{1,4}){0,2}$/u;
/** The most languages the page lists. */
export const LANGUAGES_FOUND_MAX = 12;

/** The one plain version the scan's files pin for a language's tool, or none. */
const pinnedVersions = (scan: ScanRepo, tool: string): string[] => scan.versions.filter((version) => version.tool === tool && PLAIN_VERSION.test(version.spec.trim())).map((version) => version.spec.trim());

/** Each language the scans found, in the order the repositories were scanned, with its version where the files pin one plain number: "Python 3.12", "Node 20", "Go". Empty when none was found or no scan could be read. */
export function languagesFoundOf(scans: readonly ScanRepo[] | undefined): string[] {
  const found = new Map<string, Set<string>>();
  for (const scan of scans ?? []) {
    for (const ecosystem of scan.ecosystems) {
      const name = LANGUAGE_NAMES[ecosystem.id];
      if (name === undefined) continue;
      const versions = found.get(name) ?? new Set<string>();
      for (const version of pinnedVersions(scan, ecosystem.id)) versions.add(version);
      found.set(name, versions);
    }
  }
  return [...found].flatMap(([name, versions]) => (versions.size === 0 ? [name] : [...versions].map((version) => `${name} ${version}`))).slice(0, LANGUAGES_FOUND_MAX);
}
