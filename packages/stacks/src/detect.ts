// How each reader of the table picks a row. TODAY there are three choosers that answer differently for the same repository (the disagreement list, disagreements.ts, names where): Get ready's detectors, the clean
// round's dependency store, and env-detect's package-manager guess (not modelled: it only names a seed command). The two modelled here read the rows' `precedence` and lockfile lists; tests/unit/stacks-detect.test.ts
// runs the real code over the same repositories and compares.
import { STACK_ROWS } from "./rows.js";
import { isYarnBerry } from "./online.js";
import { REFUSED_LOCKFILES } from "./clean-round.js";
import type { OnlineInput, StackId, StackRow } from "./types.js";

const NODE_ROWS = STACK_ROWS.filter((row) => row.language === "node");
const byPrecedence = (reader: "getReady" | "cleanRound") => (left: StackRow, right: StackRow): number => (left.detect.precedence[reader] ?? 99) - (right.detect.precedence[reader] ?? 99);

// ---- Get ready (environment/src/scan/*)

/** `scan/node.ts` `nodeManagerOf`: the first lockfile (npm, pnpm, yarn, bun) names the manager, else `packageManager`, else npm; Yarn is Berry by the rules in `isYarnBerry`. */
export function nodeRowForGetReady(input: OnlineInput): StackId {
  const locked = [...NODE_ROWS].filter((row) => row.id !== "yarn-berry").sort(byPrecedence("getReady")).find((row) => row.detect.getReadyLockfiles.some((name) => input.paths.includes(name)));
  const declared = typeof input.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@(\d{1,3})\./u.exec(input.packageManager)?.[1] : undefined;
  const manager = locked?.id ?? (declared === "yarn" ? "yarn1" : (declared as StackId | undefined)) ?? "npm";
  return manager === "yarn1" && isYarnBerry(input) ? "yarn-berry" : manager;
}

const PROJECT_TABLE = /^\[(?:project|tool\.poetry)\]/mu;
/** `scan/python.ts`: a Pipfile alone proposes nothing (pipenv); else uv.lock, poetry.lock, requirements.txt, then a project table in pyproject.toml; undefined when none of them is there. */
export function pythonRowForGetReady(input: OnlineInput): StackId | undefined {
  const has = (name: string): boolean => input.paths.includes(name);
  if (has("Pipfile") && !["uv.lock", "poetry.lock", "requirements.txt"].some(has) && !PROJECT_TABLE.test(input.pyproject ?? "")) return "pipenv";
  if (has("uv.lock")) return "uv";
  if (has("poetry.lock")) return "poetry";
  if (has("requirements.txt") || PROJECT_TABLE.test(input.pyproject ?? "")) return "pip";
  return undefined;
}

/** `scan/java.ts` `detectJavaBuild`: Maven (pom.xml) or Gradle (a build or settings file) at the top; both is a question and nothing is proposed. */
export function javaRowForGetReady(paths: readonly string[]): "maven" | "gradle" | "both" | undefined {
  const maven = paths.includes("pom.xml");
  const gradle = ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"].some((name) => paths.includes(name));
  return maven && gradle ? "both" : maven ? "maven" : gradle ? "gradle" : undefined;
}

/** `scan/other.ts` `detectDotnetBuild`: a solution or project file at the top of the folder. */
export function dotnetProjectOf(paths: readonly string[]): string | undefined {
  const patterns = STACK_ROWS.find((row) => row.id === "dotnet")!.detect.markers?.topLevelPatterns ?? [];
  return paths.find((path) => !path.includes("/") && patterns.some((pattern) => pattern.test(path)));
}

// ---- The clean round (worker/src/dependency-store.ts `planDependencies`)

export interface CleanRoundFacts {
  /** Files of the checkout's top folder that exist as regular files (a link is not one). */
  readonly paths: readonly string[];
  /** package.json `packageManager`, when a string. */
  readonly packageManager?: string;
  /** The text of yarn.lock when there is one. */
  readonly yarnLock?: string;
  /** The text of pyproject.toml when there is one (a `[project]` table is what a pyproject-only recipe installs). */
  readonly pyproject?: string;
}
export interface CleanRoundChoice {
  /** The rows that get a plan, in table order. */
  readonly plans: readonly StackId[];
  /** The file or reason that refuses the whole repository, when one does. */
  readonly refusedFor?: string;
}

/** The words the clean round gives for a stack it cannot install (`unsupportedStackRefusal`). */
export const cleanRoundRefusalWords = (file: string): string => `uses ${file}, which Rovara cannot install in a clean proof round yet, so its checks were not run on a clean copy`;

/** One Node package manager per repository: the first lockfile in clean-round order decides; with none, package.json alone is installed with npm. */
function chosenNodeOfCleanRound(facts: CleanRoundFacts): StackId | undefined {
  const recipes = NODE_ROWS.filter((row) => row.install.prefetch !== undefined).sort(byPrecedence("cleanRound"));
  const found = recipes.find((row) => row.detect.lockfiles.some((name) => facts.paths.includes(name)));
  return found?.id ?? (facts.paths.includes("package.json") ? "npm" : undefined);
}

/** `corepackManagerOf`: a `packageManager` that names a manager the chosen recipe is not (Bun, Yarn 2 or later, or pnpm/Yarn without their own lockfile), as words; undefined for npm, the recipe's own manager, and no field. */
function corepackRefusal(facts: CleanRoundFacts, chosen: StackId | undefined): string | undefined {
  const field = facts.packageManager;
  if (typeof field !== "string") return undefined;
  const match = /^(npm|yarn|pnpm|bun)@(\d+)/u.exec(field);
  if (match === null) return `a packageManager Rovara does not know (${field.slice(0, 40)})`;
  const [, name, major] = match;
  const recipe = name === "yarn" ? (Number(major) >= 2 ? undefined : "yarn1") : name === "npm" ? "npm" : name === "pnpm" ? "pnpm" : undefined;
  return recipe !== undefined && (recipe === chosen || recipe === "npm") ? undefined : `packageManager ${name}@${major}`;
}

/** The one Python row of the clean round: the first lockfile in clean-round order (uv.lock, poetry.lock, requirements.txt), else a pyproject.toml with a `[project]` table (uv without a lock); undefined when there is none. */
function chosenPythonOfCleanRound(facts: CleanRoundFacts): StackId | undefined {
  const rows = STACK_ROWS.filter((row) => row.language === "python" && row.install.prefetch !== undefined).sort(byPrecedence("cleanRound"));
  const locked = rows.find((row) => row.detect.lockfiles.some((name) => facts.paths.includes(name)));
  if (locked !== undefined) return locked.id;
  return facts.paths.includes("pyproject.toml") && /^\[project\]/mu.test(facts.pyproject ?? "") ? "pyproject" : undefined;
}

/** What `planDependencies` plans for a checkout's top folder (private-registry refusals are not modelled: they read the lockfile's hosts). */
export function cleanRoundChoice(facts: CleanRoundFacts): CleanRoundChoice {
  const chosen = chosenNodeOfCleanRound(facts);
  const refusedFile = REFUSED_LOCKFILES.find((name) => facts.paths.includes(name));
  const refused = refusedFile ?? corepackRefusal(facts, chosen)
    ?? (chosen === "yarn1" && (/^__metadata:/mu.test(facts.yarnLock ?? "") || facts.paths.includes(".yarnrc.yml")) ? "a Yarn 2 or later yarn.lock" : undefined);
  if (refused !== undefined) return { plans: [], refusedFor: refused };
  const python = chosenPythonOfCleanRound(facts);
  const plans: StackId[] = [];
  for (const row of STACK_ROWS) {
    if (row.install.prefetch === undefined) continue;
    if (row.language === "node" && row.id !== chosen) continue;
    // One Python recipe per repository (`chosenPythonOf` in dependency-store.ts).
    if (row.language === "python") { if (row.id === python) plans.push(row.id); continue; }
    if ([...row.detect.lockfiles, ...row.detect.manifests].some((name) => facts.paths.includes(name))) plans.push(row.id);
  }
  return { plans };
}
