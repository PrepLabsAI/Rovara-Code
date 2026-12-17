// P4 (toolchain): which Ruby a command runs with. Pure over the scan's own version entries (`readVersions`: `.ruby-version`, `.tool-versions` and mise, the Gemfile's `ruby` line, Gemfile.lock's `RUBY VERSION`) and over the Ruby releases the machine carries.
//
// A Ruby minor is not interchangeable with the next (a lock file's native gems are built for one ABI, and 3.4 changed what 3.3 code may print), so unlike PHP and Java a pin is met EXACTLY at the minor, or refused in words:
//  1. A PIN (`.ruby-version`, a lock file's RUBY VERSION, an exact Gemfile `ruby`, `.tool-versions`, mise; the highest when they differ) asks for that minor. A carried release of that minor that every CONSTRAINT (`ruby ">= 3.2"`, `~> 3.3`) allows is the answer;
//     the patch is the machine's (`3.4.13` for a pin of `3.4.9`). Otherwise the answer is a refusal.
//  2. No pin: the default release (the image's) when every constraint allows it; else the newest carried release that does; else a refusal.
// Known limit: Bundler itself enforces a Gemfile's `ruby "3.3.5"` (or `ruby file: ".ruby-version"`) to the PATCH, so a run on the carried 3.3.14 ends with Bundler's own message ("Your Ruby version is 3.3.14, but your Gemfile specified 3.3.5") and the check
// reads as couldn't-run. The picker works at the minor; it never edits the repository's Gemfile to make the patch agree.
import type { ScanVersion } from "@preplabsai/rovara-code-api";
import { compareVersions, constraintOf, isPlainVersion, listed, minorOf, parseVersion, plainLabel, type Version } from "./runtime-constraint.js";

/** The Ruby the image carries by default (environments/base/mise.toml; a contract test keeps them equal). */
export const DEFAULT_RUBY = "3.4.13";
/** The programs of a Ruby project; a refused Ruby stops exactly the commands that start with one of them. */
export const RUBY_PROGRAMS: ReadonlySet<string> = new Set(["ruby", "gem", "bundle", "bundler", "rake", "rspec", "rails", "irb", "erb", "minitest"]);

export interface RubyChoice {
  /** The carried release to run with (`3.4.13`); undefined for a refusal. */
  version?: string;
  /** What the run records: `3.4`, or `needs 3.2`. */
  used: string;
  refusal?: string;
}

/** The Ruby for the entries of one folder. `offered` is the releases the machine carries (`["3.3.14", "3.4.13"]`), any order; undefined when the folder names no Ruby. */
export function chooseRuby(versions: readonly Pick<ScanVersion, "tool" | "spec">[], offered: readonly string[]): RubyChoice | undefined {
  const entries = versions.filter((entry) => entry.tool === "ruby").map((entry) => entry.spec.trim());
  if (entries.length === 0) return undefined;
  const carried = offered.map((text) => parseVersion(text)).filter((version): version is Version => version !== undefined).sort(compareVersions);
  const pins = entries.filter(isPlainVersion).map((text) => parseVersion(text)!);
  const constraints = entries.filter((text) => !isPlainVersion(text)).map((text) => constraintOf(text)).filter((test): test is NonNullable<typeof test> => test !== undefined);
  const allowed = (candidate: Version): boolean => constraints.every((test) => test(candidate));
  const pin = pins.length === 0 ? undefined : pins.reduce((best, version) => (compareVersions(version, best) > 0 ? version : best));
  const refusal = (): RubyChoice => {
    const wanted = (pin === undefined ? entries.find((text) => !isPlainVersion(text)) ?? entries[0] : minorOf(pin)) ?? "";
    const label = plainLabel(wanted);
    const offers = carried.length === 0 ? "this machine has no Ruby of Rovara's" : `Rovara offers Ruby ${listed([...new Set(carried.map(minorOf))])}`;
    return { used: `needs ${label}`, refusal: `needs Ruby ${label}; ${offers}` };
  };
  if (pin !== undefined) {
    const exact = carried.filter((candidate) => candidate[0] === pin[0] && candidate[1] === pin[1] && allowed(candidate)).pop();
    return exact === undefined ? refusal() : { version: exact.join("."), used: minorOf(exact) };
  }
  const fitting = carried.filter(allowed);
  const preferred = fitting.find((candidate) => candidate.join(".") === DEFAULT_RUBY) ?? fitting[fitting.length - 1];
  return preferred === undefined ? refusal() : { version: preferred.join("."), used: minorOf(preferred) };
}

/** The bundler a Gemfile.lock was made with (`BUNDLED WITH`), when the folder's entries carry it: Bundler 2.3 and later would otherwise try to install exactly that version before it runs a command. */
export const bundlerOf = (versions: readonly Pick<ScanVersion, "tool" | "spec">[]): string | undefined => versions.find((entry) => entry.tool === "bundler")?.spec;
