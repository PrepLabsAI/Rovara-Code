// P4 (toolchain): which PHP a command runs with. Pure over the scan's own version entries (`readVersions`: `.php-version`, `.tool-versions` and mise, composer.json's `config.platform.php` and `require.php`) and over the PHP releases the machine carries.
//
// The rule is the JDK's (runtime-java.ts), because the repository's own words mean the same thing there:
//  1. A PIN (`.php-version`, `.tool-versions`, mise, composer.json `config.platform.php`; the highest when they differ) asks for that minor. If the machine carries it and every CONSTRAINT (`require.php`) allows it, that is the answer. If it does not,
//     the smallest carried release ABOVE it that every constraint allows runs the code (PHP keeps backward compatibility inside a major) and the record says `8.3 instead of 8.2`; with none, the answer is a refusal.
//  2. No pin: the default release (the image's) when every constraint allows it; else the newest carried release that does; else a refusal in words (`needs PHP >=8.5; Rovara offers PHP 8.3`).
// A text that is not a constraint this reader knows is ignored, never half applied (runtime-constraint.ts).
import type { ScanVersion } from "@preplabsai/rovara-code-api";
import { compareVersions, constraintOf, isPlainVersion, listed, minorOf, parseVersion, plainLabel, type Version } from "./runtime-constraint.js";

/** The PHP the image carries by default (environments/base/mise.toml; a contract test keeps them equal). */
export const DEFAULT_PHP = "8.3.37";
/** The programs of a PHP project; a refused PHP stops exactly the commands that start with one of them. */
export const PHP_PROGRAMS: ReadonlySet<string> = new Set(["php", "composer", "phpunit", "pest", "phpize", "php-cli"]);

export interface PhpChoice {
  /** The carried release (`8.3.37`) to run with; undefined for a refusal. */
  version?: string;
  /** What the run records: `8.3`, `8.3 instead of 8.2`, or `needs >=8.5`. */
  used: string;
  /** One fixed sentence (the part after `couldn't run: `) when the command cannot run. */
  refusal?: string;
}

/** The PHP for the entries of one folder. `offered` is the releases the machine carries (`["8.3.37"]`), any order; undefined when the folder names no PHP. */
export function choosePhp(versions: readonly Pick<ScanVersion, "tool" | "spec">[], offered: readonly string[]): PhpChoice | undefined {
  const entries = versions.filter((entry) => entry.tool === "php").map((entry) => entry.spec.trim());
  if (entries.length === 0) return undefined;
  const carried = offered.map((text) => parseVersion(text)).filter((version): version is Version => version !== undefined).sort(compareVersions);
  const pins = entries.filter(isPlainVersion).map((text) => parseVersion(text)!);
  const constraints = entries.filter((text) => !isPlainVersion(text)).map((text) => constraintOf(text)).filter((test): test is NonNullable<typeof test> => test !== undefined);
  // A constraint is read at the carried release itself, whatever patch the file's own version names.
  const allowed = (candidate: Version): boolean => constraints.every((test) => test(candidate));
  const pin = pins.length === 0 ? undefined : pins.reduce((best, version) => (compareVersions(version, best) > 0 ? version : best));
  // The words name what turned the run away: the pin when a carried release meets every constraint (`platform.php` 7.4 beside `>=7.4`: "needs PHP 7.4", never "needs PHP >=7.4" next to an 8.3 that meets it), else the constraint.
  const pinText = pin === undefined ? undefined : entries.find((text) => isPlainVersion(text) && compareVersions(parseVersion(text)!, pin) === 0);
  const refuse = (): PhpChoice => refusal(pinText !== undefined && carried.some(allowed) ? [pinText] : entries, carried);
  const choose = (candidate: Version | undefined, used: string): PhpChoice => (candidate === undefined ? refuse() : { version: candidate.join("."), used });
  if (pin !== undefined) {
    const exact = carried.find((candidate) => candidate[0] === pin[0] && candidate[1] === pin[1] && allowed(candidate));
    if (exact !== undefined) return choose(exact, minorOf(exact));
    const above = carried.find((candidate) => compareVersions(candidate, [pin[0], pin[1], 0]) > 0 && candidate[0] === pin[0] && allowed(candidate));
    return above === undefined ? refuse() : choose(above, `${minorOf(above)} instead of ${minorOf(pin)}`);
  }
  const fitting = carried.filter(allowed);
  const preferred = fitting.find((candidate) => candidate.join(".") === DEFAULT_PHP) ?? fitting[fitting.length - 1];
  return choose(preferred, preferred === undefined ? "" : minorOf(preferred));
}

function refusal(entries: readonly string[], carried: readonly Version[]): PhpChoice {
  const wanted = entries.find((text) => !isPlainVersion(text)) ?? entries[0] ?? "";
  const label = plainLabel(wanted);
  const offers = carried.length === 0 ? "this machine has no PHP of Rovara's" : `Rovara offers PHP ${listed([...new Set(carried.map(minorOf))])}`;
  return { used: `needs ${label}`, refusal: `needs PHP ${label}; ${offers}` };
}
