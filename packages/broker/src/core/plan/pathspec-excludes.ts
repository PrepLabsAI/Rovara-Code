// G1204-156: a plan check that proves "only the expected files changed" does it by leaving the expected files OUT of a diff:
//   git diff --quiet "$ROVARA_BASE_SHA" HEAD -- . ':(exclude)README.md' ':(exclude)docs/TESTING.md'
// That is correct: the check fails when anything ELSE changed. A plan reviewer read the excludes as "this check skips the files", raised a blocking "Must fix", and that point locked Approve (beta walk, 4 December).
//
// The plan check's answer is untrusted advice, so Rovara does not just trust either side. This reads the plan's own proposed checks: a check that is a `git diff` with pathspec excludes, whose label says what it is for ("only
// expected files changed", "nothing else changed"), run at a repository's root, and whose excluded paths are ALL exactly files (or folders) the plan itself names as changed, is a sound "only expected files changed" check (a folder
// the plan does not name itself is not: it would hide every other file in it). A BLOCKING point that is
// about such a check and complains about the exclusion is turned into a note (it stays visible, it no longer sends the plan back or blocks approval). An exclude of a path the plan does not change (a check that
// hides real changes), any other point about the same check, and any point about another check stay exactly as the critic wrote them.
import { CHECK_BASE_SHA_PLACEHOLDER, type PlanDocument, type WorkflowCheck } from "@agentx/contracts";
import { planChangedFiles } from "../decisions/plan-facts.js";

/**
 * The paths a git pathspec list excludes: `:(exclude)x`, `:(top,exclude)x`, `:!x` and `:^x`. A long form with any other magic word (`icase`, `glob`, `attr:`...) widens what it excludes, so it is returned as written with
 * its magic (it then covers no plan file and is never trusted). A glob is returned as written (likewise never trusted).
 */
export function pathspecExcludesOf(args: readonly string[]): string[] {
  const found: string[] = [];
  for (const arg of args) {
    const long = /^:\(([^)]*)\)(.*)$/u.exec(arg);
    if (long !== null) {
      const words = long[1]!.split(",").map((word) => word.trim());
      if (words.includes("exclude")) found.push(words.every((word) => word === "exclude" || word === "top") ? long[2]! : arg);
      continue;
    }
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

/**
 * Whether an excluded pathspec is EXACTLY a file (or folder) the plan says it changes. A folder exclude is trusted only when the plan names that folder itself: excluding `docs` when the plan changes only `docs/TESTING.md`
 * would also hide a change to any other file in `docs`, which is a real hole the critic may rightly block on (Opus review of #1884). The exclude is relative to the check's folder, the repository root `repo/<name>`, so the plan's
 * path counts as written or without that same `repo/<name>/` prefix.
 */
function isPlanPath(excluded: string, planFiles: readonly string[], repository: string): boolean {
  const exclude = tidy(excluded);
  if (exclude === "" || exclude === "." || /[*?[\]{}:]/u.test(exclude) || exclude.startsWith("/") || exclude.split("/").includes("..")) return false;
  return planFiles.some((file) => {
    const path = tidy(file);
    return path === exclude || path === `${repository}/${exclude}`;
  });
}

/** What a sound "only expected files changed" check excludes (all of it is the plan's own change), or undefined when the check is not one. */
export function soundExcludesOf(check: WorkflowCheck, plan: PlanDocument): string[] | undefined {
  const { executable, args } = check.command;
  if (executable !== "git" || !isOnlyExpectedFilesLabel(check.label)) return undefined;
  // `.` is the check's folder: only a repository's root makes it the whole repository (a subfolder would leave the rest of the repository unread).
  const repository = /^repo\/[^/]+$/u.exec(tidy(check.command.cwd))?.[0];
  if (repository === undefined) return undefined;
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
  return planFiles.length > 0 && excludes.every((path) => isPlanPath(path, planFiles, repository)) ? excludes : undefined;
}

export interface CriticPoint { id: string; severity: "blocking" | "note"; text: string; claimId?: string | undefined }

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Whether the text names this check: its label or its id as a whole word (`c1` is not named by `c12`, nor `only-expected` by `only-expected-2`). */
function namesCheck(text: string, check: WorkflowCheck): boolean {
  return [check.label, check.id].some((name) => new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped(name.toLowerCase())}(?![\\p{L}\\p{N}_-])`, "u").test(text));
}

/** Words that say a sentence is about what the check leaves out of its diff. */
const ABOUT_EXCLUSION = /(exclu|pathspec|leav\w* out|left out)/u;

/**
 * Whether EVERY sentence of the point (after its "Check <label>:" opening) is about the exclusion. A point that also raises anything else (the claim it is listed under, the base, a program that is not there) keeps its
 * severity: the whole point stands, never half of it down-ranked.
 */
function onlyAboutExclusion(text: string, check: WorkflowCheck | undefined): boolean {
  const opening = check === undefined ? undefined : `check ${check.label.toLowerCase()}:`;
  const body = opening !== undefined && text.startsWith(opening) ? text.slice(opening.length) : text;
  const sentences = body.split(/(?<=[.;!?])\s+|\n+/u).map((sentence) => sentence.trim()).filter((sentence) => sentence !== "");
  return sentences.length > 0 && sentences.every((sentence) => ABOUT_EXCLUSION.test(sentence));
}

/**
 * The critic's points, with a blocking point that only objects to a sound pathspec exclusion turned into a note. A point is about such a check when it names the check (its label or id, as whole words) or, naming no check,
 * one of its excluded paths; and every sentence of it speaks of the exclusion. The critic is told to begin a check's point with "Check <label>:".
 */
export function withoutPathspecFalseAlarms<Point extends CriticPoint>(points: readonly Point[], plan: PlanDocument | undefined): Point[] {
  const checks = plan?.checks?.proposed ?? [];
  const sound = plan === undefined ? [] : checks.flatMap((check) => { const excludes = soundExcludesOf(check, plan); return excludes === undefined ? [] : [{ check, excludes }]; });
  if (sound.length === 0) return [...points];
  return points.map((point) => {
    if (point.severity !== "blocking") return point;
    const text = point.text.toLowerCase();
    const named = checks.filter((check) => namesCheck(text, check));
    // Named outright (and no OTHER check named beside it), or a point that names no check at all about one of the excluded paths.
    const about = named.length > 0
      ? (named.length === 1 ? sound.find(({ check }) => check === named[0]) : undefined)
      : sound.find(({ excludes }) => excludes.some((path) => text.includes(tidy(path).toLowerCase())));
    return about !== undefined && onlyAboutExclusion(text, about.check) ? { ...point, severity: "note" as const } : point;
  });
}
