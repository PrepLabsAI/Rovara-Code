// PR-5, step 3: which JDK a command runs with. Pure over the scan's own version entries (`readVersions`: exact pins `17`, levels `>=11`, and the Gradle wrapper's version) and over the JDK majors the machine carries.
//
// The rule (docs: briefs one-plan-1210/VERSION-PICKER-DESIGN-1212.md section 8):
//  1. A PIN (`.java-version`, `.sdkmanrc`, `.tool-versions`, mise, `JavaLanguageVersion.of`, `jvmToolchain`; the highest when they differ) asks for that major. If the machine carries it, that is the answer. If it does not, the
//     smallest carried major ABOVE it runs the code (a build for 17 almost always compiles on 21) and the record says `21 instead of 17`; with none above it, or a pin below 8 (no carried JDK compiles for it), the answer is a refusal.
//  2. No pin: the default JDK (21) when it meets the highest LEVEL (`maven.compiler.release`, `sourceCompatibility`) and the Gradle wrapper's ceiling; else the highest carried major under the ceiling that meets the level;
//     else a refusal.
//  3. The ceiling: the newest JDK a Gradle release can run on (a build on the wrapper of an older Gradle fails at start on a newer JDK, whatever the code says).
import type { ScanVersion } from "@preplabsai/rovara-code-api";
import { javaMajorOf } from "@agentx/environment";

export const DEFAULT_JAVA_MAJOR = 21;
/** The programs of a Java build; a refused Java stops exactly the commands that start with one of them. */
export const JAVA_PROGRAMS: ReadonlySet<string> = new Set(["java", "javac", "jar", "jshell", "mvn", "mvnw", "gradle", "gradle9", "gradlew"]);

/** The newest JDK each Gradle release runs on (`[first Gradle release, newest JDK]`, newest release first). From Gradle's own compatibility table. */
const GRADLE_CEILING: ReadonlyArray<readonly [readonly [number, number], number]> = [
  [[8, 5], 99], [[8, 0], 19], [[7, 6], 19], [[7, 5], 18], [[7, 3], 17], [[7, 0], 16], [[6, 7], 15], [[6, 0], 13], [[5, 0], 12], [[0, 0], 8],
];
function gradleCeiling(version: string): number {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return GRADLE_CEILING.find(([[m, n]]) => major > m || (major === m && minor >= n))?.[1] ?? 99;
}

export interface JavaChoice {
  /** The major to run with; undefined for a refusal. */
  major?: number;
  /** What the run records: `17`, `21 instead of 17`, or `needs 6`. Undefined when the files name no Java (a Gradle wrapper alone says nothing to record). */
  used?: string;
  /** One fixed sentence (the part after `couldn't run: `) when the command cannot run. */
  refusal?: string;
}

const listed = (majors: readonly number[]): string => (majors.length <= 1 ? majors.join("") : `${majors.slice(0, -1).join(", ")} and ${String(majors[majors.length - 1])}`);

/** The JDK for the Java entries of one folder. `offered` is the majors the machine carries, ascending; undefined when the folder names no Java. */
export function chooseJava(versions: readonly Pick<ScanVersion, "tool" | "spec">[], offered: readonly number[]): JavaChoice | undefined {
  const entries = versions.filter((entry) => entry.tool === "java");
  const wrapper = versions.find((entry) => entry.tool === "gradle");
  if (entries.length === 0 && wrapper === undefined) return undefined;
  const pins = entries.filter((entry) => !entry.spec.startsWith(">=")).map((entry) => javaMajorOf(entry.spec)).filter((major): major is number => major !== undefined);
  const levels = entries.filter((entry) => entry.spec.startsWith(">=")).map((entry) => javaMajorOf(entry.spec)).filter((major): major is number => major !== undefined);
  const pin = pins.length === 0 ? undefined : Math.max(...pins);
  const level = levels.length === 0 ? 0 : Math.max(...levels);
  const ceiling = wrapper === undefined ? 99 : gradleCeiling(wrapper.spec);
  const named = pin !== undefined || levels.length > 0;
  const have = `Rovara offers Java ${listed(offered)}`;
  const fits = (major: number): boolean => major >= level && major <= ceiling;
  // What cannot run: the Java it asks for (a pin or a level), or the range a Gradle wrapper's ceiling leaves.
  const refuse = (): JavaChoice => {
    const ask = pin ?? (level > 0 ? level : undefined);
    const capped = ceiling < 99 && !offered.some((major) => major <= ceiling);
    const range = capped ? `${String(Math.max(ask ?? 8, 8))} to ${String(ceiling)}` : undefined;
    const why = range !== undefined ? `Java ${range} (Gradle ${wrapper?.spec ?? ""})` : `Java ${String(ask ?? ceiling)}`;
    return { refusal: `needs ${why}; ${have}`, used: `needs ${range ?? String(ask ?? ceiling)}` };
  };

  if (pin !== undefined) {
    if (pin >= 8 && offered.includes(pin) && pin <= ceiling) return { major: pin, used: String(pin) };
    const above = pin < 8 ? undefined : offered.find((major) => major > pin && fits(major));
    return above === undefined ? refuse() : { major: above, used: `${String(above)} instead of ${String(pin)}` };
  }
  const fitting = offered.filter(fits);
  const major = fitting.includes(DEFAULT_JAVA_MAJOR) ? DEFAULT_JAVA_MAJOR : fitting[fitting.length - 1];
  if (major === undefined) return refuse();
  return named ? { major, used: String(major) } : { major };
}
