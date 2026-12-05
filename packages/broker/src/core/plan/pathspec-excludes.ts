// G1204-156: a plan check that proves "only the expected files changed" does it by leaving the expected files OUT of a diff:
//   git diff --quiet "$ROVARA_BASE_SHA" HEAD -- . ':(exclude)README.md' ':(exclude)docs'
// That is correct: the check fails when anything ELSE changed. A plan reviewer read the excludes as "this check skips the files", raised a blocking "Must fix", and that point locked Approve (beta walk, 4 December).
//
// The plan check's answer is untrusted advice, so Rovara does not just trust either side. This reads the plan's own proposed checks: a check that is a `git diff` with pathspec excludes, whose label says what it is for ("only
// expected files changed", "nothing else changed"), and whose excluded paths are ALL files or folders the plan itself says it changes, is a sound "only expected files changed" check. A BLOCKING point that is
// about such a check and complains about the exclusion is turned into a note (it stays visible, it no longer sends the plan back or blocks approval). An exclude of a path the plan does not change (a check that
// hides real changes), any other point about the same check, and any point about another check stay exactly as the critic wrote them.
import { CHECK_BASE_SHA_PLACEHOLDER, type PlanDocument, type WorkflowCheck } from "@agentx/contracts";
import { planChangedFiles } from "../decisions/plan-facts.js";

/** The paths a git pathspec list excludes: `:(exclude)x`, `:(top,exclude)x`, `:!x` and `:^x`. A glob or an attr-magic pathspec is returned as it is written (it will not cover a plan file, so it is never trusted). */
export function pathspecExcludesOf(args: readonly string[]): string[] {
  const found: string[] = [];
  for (const arg of args) {
    const long = /^:\(([^)]*)\)(.*)$/u.exec(arg);
    if (long !== null && long[1]!.split(",").map((word) => word.trim()).includes("exclude")) { found.push(long[2]!); continue; }
    const short = /^:[!^](.+)$/u.exec(arg);
    if (short !== null) found.push(short[1]!);
  }
  return found;
}

/** Whether a check says it proves that nothing outside the expected files changed (its label is the stated purpose). */
const ONLY_EXPECTED = /\b(only|nothing else|no other|nothing outside|no unexpected|no unplanned)\b/iu;
const ABOUT_CHANGES = /(chang|touch|modif|edit)/iu;
export const isOnlyExpectedFilesLabel = (label: string): boolean => ONLY_EXPECTED.test(label) && ABOUT_CHANGES.test(label);

/** The only options a sound check may carry: `--quiet` and `--exit-code` make `git diff` exit 1 when anything differs; the others only change what is printed (`--name-only` or `--stat` ALONE exit 0 whatever changed, so they prove nothing). Any other option is not read. */
const DIFF_FAILS = new Set(["--quiet", "--exit-code"]);
const DIFF_PRINTS = new Set(["--name-only", "--stat", "--name-status"]);

const tidy = (path: string): string => path.replace(/^\.\//u, "").replace(/\/+$/u, "");

/** Whether an excluded pathspec covers (is, or is a folder holding) a file the plan changes. The plan may name a file with a repository prefix the check's own paths lack, so a trailing match counts. */
function coversPlanFile(excluded: string, planFiles: readonly string[]): boolean {
  const exclude = tidy(excluded);
  if (exclude === "" || /[*?[\]{}]/u.test(exclude) || exclude.startsWith("/") || exclude.split("/").includes("..")) return false;
  // The exclude is relative to the check's folder, so it is the plan's file as written, or without its leading `repo/<name>/`: never a name that only ends the plan's path somewhere deeper (`src` is not `packages/a/src/x.ts`).
  return planFiles.some((file) => {
    const path = tidy(file);
    const inRepo = /^repo\/[^/]+\/(.+)$/u.exec(path)?.[1];
    return [path, ...(inRepo === undefined ? [] : [inRepo])].some((form) => form === exclude || form.startsWith(`${exclude}/`));
  });
}

/** What a sound "only expected files changed" check excludes (all of it is the plan's own change), or undefined when the check is not one. */
export function soundExcludesOf(check: WorkflowCheck, plan: PlanDocument): string[] | undefined {
  const { executable, args } = check.command;
  if (executable !== "git" || !isOnlyExpectedFilesLabel(check.label)) return undefined;
  if (args[0] !== "diff" || !args.includes("--")) return undefined;
  const before = args.slice(1, args.indexOf("--"));
  const after = args.slice(args.indexOf("--") + 1);
  // `git diff [--quiet|--exit-code] <base> HEAD -- . <excludes>`: it fails when anything else differs. A diff that cannot fail, one that is not against the task's base commit, and one that reads only part of the repository are not it.
  const options = before.filter((arg) => arg.startsWith("-"));
  const revisions = before.filter((arg) => !arg.startsWith("-"));
  if (!options.some((arg) => DIFF_FAILS.has(arg)) || options.some((arg) => !DIFF_FAILS.has(arg) && !DIFF_PRINTS.has(arg))) return undefined;
  if (revisions.length !== 2 || revisions[0] !== CHECK_BASE_SHA_PLACEHOLDER || revisions[1] !== "HEAD") return undefined;
  if (after[0] !== ".") return undefined;
  const excludes = pathspecExcludesOf(after.slice(1));
  if (excludes.length !== after.length - 1) return undefined;
  if (excludes.length === 0) return undefined;
  const planFiles = planChangedFiles(plan);
  return planFiles.length > 0 && excludes.every((path) => coversPlanFile(path, planFiles)) ? excludes : undefined;
}

export interface CriticPoint { id: string; severity: "blocking" | "note"; text: string; claimId?: string | undefined }

/**
 * The critic's points, with a blocking point that only objects to a sound pathspec exclusion turned into a note. A point is about such a check when it names the check (its label or id) or one of its excluded paths, and
 * it speaks of the exclusion; the critic is told to begin a check's point with "Check <label>:", which is what is matched first.
 */
export function withoutPathspecFalseAlarms<Point extends CriticPoint>(points: readonly Point[], plan: PlanDocument | undefined): Point[] {
  const checks = plan?.checks?.proposed ?? [];
  const sound = plan === undefined ? [] : checks.flatMap((check) => { const excludes = soundExcludesOf(check, plan); return excludes === undefined ? [] : [{ check, excludes }]; });
  if (sound.length === 0) return [...points];
  return points.map((point) => {
    if (point.severity !== "blocking" || !/exclu/iu.test(point.text)) return point;
    const text = point.text.toLowerCase();
    const names = (check: WorkflowCheck): boolean => text.includes(check.label.toLowerCase()) || text.includes(check.id.toLowerCase());
    // Named outright, or (a point that names no check at all) about one of the excluded paths: a point that names ANOTHER check is about that check.
    const aboutIt = sound.some(({ check }) => names(check)) || (!checks.some(names) && sound.some(({ excludes }) => excludes.some((path) => text.includes(tidy(path).toLowerCase()))));
    return aboutIt ? { ...point, severity: "note" as const } : point;
  });
}
