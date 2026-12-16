// P4 (toolchain): one small reader of the version constraints a PHP, Ruby or .NET repository writes, shared by runtime-php.ts, runtime-ruby.ts and runtime-dotnet.ts. Composer writes `^8.2`, `~8.2.1`, `>=8.3`, `8.3.*`, `^8.1 || ^8.2`,
// `>=8.1 <8.4`; Bundler's Gemfile writes `>= 3.2`, `~> 3.2.0`, `3.3.5`. All of them are read as a list of alternatives, each an AND of comparators. Pure; nothing is installed or run, and a text it cannot read is "no constraint" (`undefined`),
// never a guess: the choosers then leave the machine's default and the run records nothing.

/** A version as numbers (`8.3.37` is [8, 3, 37]); a missing part is 0. */
export type Version = readonly [number, number, number];

const PART = /^\d{1,4}$/u;

/** `8`, `8.3`, `8.3.37`, `ruby-3.3.5`, `php-8.3.1`, `3.3.5p100`, `v8.3`: the numbers, or undefined (`jruby-9.4` is another engine, not a version of this one). */
export function parseVersion(text: string): Version | undefined {
  const cleaned = text.trim().replace(/^(?:ruby-|php-|v)(?=\d)/u, "").replace(/p\d+$/u, "").replace(/(?:-[A-Za-z0-9.+-]+)$/u, "");
  const parts = cleaned.split(".");
  if (parts.length < 1 || parts.length > 4 || !parts.every((part, index) => PART.test(part) || (index > 0 && part === "*"))) return undefined;
  const numbers = parts.filter((part) => part !== "*").map(Number);
  return [numbers[0] ?? 0, numbers[1] ?? 0, numbers[2] ?? 0];
}

export const compareVersions = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** `major.minor` of a version. */
export const minorOf = (version: Version): string => `${String(version[0])}.${String(version[1])}`;

/** How many parts of a version text were written (`8` is 1, `8.3` is 2, `8.3.1` is 3), not counting `*`. */
const writtenParts = (text: string): number => text.trim().replace(/^[^\d]*/u, "").split(".").filter((part) => /^\d/u.test(part)).length;

type Comparator = (candidate: Version) => boolean;

/** One word of a constraint (`^8.2`, `>=8.3`, `~> 3.2.0`, `8.3.*`, `3.3.5`) as a test, or undefined when it is not one this reader knows. */
function comparatorOf(word: string): Comparator | undefined {
  const match = /^(\^|~>|~|>=|<=|!=|==|=|>|<)?\s*(.+)$/u.exec(word.trim());
  if (match === null) return undefined;
  const operator = match[1] ?? "";
  const body = match[2]!.trim();
  if (body === "*" || body === "x") return () => true;
  const wildcard = /^(\d{1,4})(?:\.(\d{1,4}))?\.(?:\*|x)$/u.exec(body);
  const version = wildcard === null ? parseVersion(body) : [Number(wildcard[1]), Number(wildcard[2] ?? 0), 0] as const;
  if (version === undefined) return undefined;
  const parts = wildcard === null ? writtenParts(body) : wildcard[2] === undefined ? 1 : 2;
  const upper = (bump: 0 | 1): Version => (bump === 0 ? [version[0] + 1, 0, 0] : [version[0], version[1] + 1, 0]);
  if (wildcard !== null) return (candidate) => compareVersions(candidate, version) >= 0 && compareVersions(candidate, parts === 1 ? upper(0) : upper(1)) < 0;
  switch (operator) {
    case "^": return (candidate) => compareVersions(candidate, version) >= 0 && compareVersions(candidate, version[0] > 0 ? upper(0) : version[1] > 0 ? upper(1) : [0, 0, version[2] + 1]) < 0;
    // Composer's `~8.2` is `>=8.2 <9.0` and `~8.2.1` is `>=8.2.1 <8.3.0`; Bundler's `~> 3.2` is `>=3.2 <4.0` and `~> 3.2.0` is `>=3.2.0 <3.3.0`: one reading, by how many parts were written.
    case "~": case "~>": return (candidate) => compareVersions(candidate, version) >= 0 && compareVersions(candidate, parts >= 3 ? upper(1) : upper(0)) < 0;
    case ">=": return (candidate) => compareVersions(candidate, version) >= 0;
    // Composer and RubyGems pad a short version with zeros for every comparison (`<=8.3` is `<=8.3.0`, so 8.3.37 is above it; `>8.3` holds for 8.3.1; `!=3.3` excludes 3.3.0 alone).
    case "<=": return (candidate) => compareVersions(candidate, version) <= 0;
    case ">": return (candidate) => compareVersions(candidate, version) > 0;
    case "<": return (candidate) => compareVersions(candidate, version) < 0;
    case "!=": return (candidate) => compareVersions(candidate, version) !== 0;
    // A bare or `=` version: exact at the written precision (`8.3` is any 8.3.x, `8.3.1` is exactly that).
    default: return (candidate) => (parts >= 3 ? compareVersions(candidate, version) === 0 : parts === 2 ? candidate[0] === version[0] && candidate[1] === version[1] : candidate[0] === version[0]);
  }
}

/** The constraint as a test, or undefined when any word of it cannot be read (an unread constraint is never half applied). */
export function constraintOf(text: string): Comparator | undefined {
  const alternatives = text.split(/\s*\|\|?\s*/u).map((alternative) => alternative.trim()).filter((alternative) => alternative !== "");
  if (alternatives.length === 0) return undefined;
  const tests: Comparator[][] = [];
  for (const alternative of alternatives) {
    // Words are separated by a comma or white space; an operator may be followed by a space (`>= 3.2`, `~> 3.2.0`).
    const words = alternative.replace(/(\^|~>|~|>=|<=|!=|==|=|>|<)\s+/gu, "$1").split(/[\s,]+/u).filter((word) => word !== "");
    const parsed = words.map(comparatorOf);
    if (words.length === 0 || parsed.some((test) => test === undefined)) return undefined;
    tests.push(parsed as Comparator[]);
  }
  return (candidate) => tests.some((all) => all.every((test) => test(candidate)));
}

/** True when `text` is a plain version (`8.3`, `8.3.1`, `ruby-3.3.5`, `3.3.5p100`) and not a constraint. */
export const isPlainVersion = (text: string): boolean => parseVersion(text) !== undefined && !/[\^~<>=!*|, ]/u.test(text.trim());

/** `8.3 and 8.4`, `8.3`, `8.3, 8.4 and 8.5`. */
export const listed = (items: readonly string[]): string => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]!}`);

/**
 * A constraint as a short plain label for a refusal sentence and for the run's recorded toolchain (`needs >=8.5`): the broker accepts only letters, numbers and `. ; , < > = -` and space in a recorded value (REPORTED_TOOLCHAIN), and a sentence the
 * worker prints should not carry a repository's own text verbatim. `^8.2` reads as `>=8.2 <9.0` and `~8.2.1` / `~> 3.3.0` as `>=8.2.1 <8.3` / `>=3.3.0 <3.4` (the range the comparator above applies, so a refusal never names a
 * bound the offered release meets), `||` as `or`, `*` as `x`; anything else outside that set is dropped; at most 40 characters.
 */
export function plainLabel(text: string): string {
  const ranged = text.replace(/(\^|~>|~)\s*(\d{1,4})(?:\.(\d{1,4}))?(?:\.(\d{1,4}))?/gu, (_whole, operator: string, major: string, minor: string | undefined, patch: string | undefined) => {
    const [x, y] = [Number(major), Number(minor ?? 0)];
    const lower = [major, minor, patch].filter((part) => part !== undefined).join(".");
    const upper = operator === "^" ? (x > 0 ? `${String(x + 1)}.0` : y > 0 ? `0.${String(y + 1)}` : `0.0.${String(Number(patch ?? 0) + 1)}`) : patch !== undefined ? `${String(x)}.${String(y + 1)}` : `${String(x + 1)}.0`;
    return `>=${lower} <${upper}`;
  });
  const label = ranged.replace(/\s*\|\|?\s*/gu, " or ").replace(/(?:\^|~>|~)\s*/gu, ">=").replace(/!=\s*/gu, "not ").replace(/\*/gu, "x").replace(/[^0-9A-Za-z.<>=, -]/gu, "").replace(/\s+/gu, " ").trim().slice(0, 40).trim();
  return label === "" ? "a version" : label;
}
