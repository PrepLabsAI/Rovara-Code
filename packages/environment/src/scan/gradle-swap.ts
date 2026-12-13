// Gradle has two majors in the image: `gradle` is 8.14 and `gradle9` is 9 (environments/base/Dockerfile). A build written for one can fail on the other for a reason that is the Gradle version and not the code: Gradle 9 removed
// the old `sourceCompatibility`, `archivesBaseName`, `mainClassName` and `compile`/`testCompile` words, and some newer builds say they need 9. When a Get ready line that runs the image's own Gradle fails with one of those
// messages, it is run ONCE more with the other major; if that passes, the saved line is the one that passed. Pure, bounded, closed patterns. A project's wrapper (`./gradlew`) picks its own version and is never swapped.

/** What 9 took away: an older build fails on 9 with these. */
const REMOVED_IN_9 = /Could not set unknown property '(?:sourceCompatibility|targetCompatibility|archivesBaseName|mainClassName|applicationName)'|Could not get unknown property '(?:sourceCompatibility|targetCompatibility|archivesBaseName|mainClassName)'|Could not find method (?:compile|testCompile|runtime|testRuntime|compileOnly)\(\) for arguments|Could not find method (?:compile|testCompile)\(|Could not find method (?:sourceCompatibility|targetCompatibility)\(/u;
/** What a newer build says when Gradle 8 is too old for it. */
const NEEDS_9 = /(?:requires|requires at least|needs|minimum supported Gradle version is|at least) Gradle (?:version )?9(?:\.\d{1,3}){0,2}|Gradle 9(?:\.\d{1,3}){0,2} or (?:newer|later|above)|(?:Minimum|minimum) supported Gradle version is 9/u;
const LEADING_GRADLE = /^(\s*(?:cd\s{1,5}\S{1,200}\s{0,5}&&\s{0,5})?)(gradle9?)(?=\s|$)/u;

export type GradleMajor = "8" | "9";
export interface GradleSwap { line: string; used: GradleMajor }

/** The Gradle major a line runs on the image's own Gradle (`gradle` is 8, `gradle9` is 9), or undefined for any other command (a wrapper, another tool). */
export function gradleMajorOf(line: string): GradleMajor | undefined {
  const program = LEADING_GRADLE.exec(line)?.[2];
  return program === undefined ? undefined : program === "gradle9" ? "9" : "8";
}

/** The same line on the other Gradle major when its failed `output` is a Gradle-version break in the direction that major fixes; undefined otherwise. */
export function otherGradle(line: string, output: string): GradleSwap | undefined {
  const major = gradleMajorOf(line);
  if (major === undefined) return undefined;
  const broke = major === "9" ? REMOVED_IN_9.test(output) : NEEDS_9.test(output);
  if (!broke) return undefined;
  const used: GradleMajor = major === "9" ? "8" : "9";
  return { line: line.replace(LEADING_GRADLE, (_all, head: string) => `${head}${used === "9" ? "gradle9" : "gradle"}`), used };
}
