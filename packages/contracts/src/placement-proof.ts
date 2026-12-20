import type { ScenarioProofResult } from "./scenario-proof.js";

/**
 * The proof rule for a PLACEMENT requirement (DEEP-CHECK-1220 Issue 2, part 2d; owner 12-20): where the request asks code or tests to go ("the tests are added in the new file test/clamp.test.js"). A pure function.
 *
 * No test proves where a file is, and reviewer judgment on it split Proven and Not proven at random (beta 12-20: 1.2.1 Proven, 3.1 Not proven, for the same kind of claim). The change's own file list does show it:
 *  P1. The row is a placement row only by the planner's tag (`kind: "placement"`) CONFIRMED by the independent kind review (`row-kind.ts` `confirmedKindOf`): never guessed from the words when the proof is read. Any other row is none
 *      of this rule's business.
 *  P2. The paths are the ones the requirement's own words name (`placementPathsOf`: a token with a folder or a file extension). It names none: Couldn't check.
 *  P3. The change's complete file list is not known: Couldn't check.
 *  P4. Every named path is EXACTLY a path the change adds or edits (a file it deletes is neither): Proven, "Proven: the change adds <path>" (owner wording; a file that was there before reads "edits"). One that is not, or (words that say the file is NEW) one that was there before: Not proven.
 * Proven here says only that: the file is in the change. What the file does is any other requirement's business, and a placement row is still a detail of its parent where its words say so.
 */
export const PLACEMENT_REASONS = ["placement_added", "placement_edited", "placement_not_in_change", "placement_not_new", "placement_no_path", "placement_files_unknown"] as const;
export type PlacementReason = (typeof PLACEMENT_REASONS)[number];

/** The most paths one requirement is read for: a placement names one file, or a few. */
export const PLACEMENT_PATHS_MAX = 5;
const PATH_MAX = 200;
const NEW_FILE_WORDS = /\bnew\s+(?:[\w-]+\s+){0,2}files?\b/iu;

/** How the change touches one path, from its complete file list. */
export type PlacementFileState = "added" | "edited" | "removed";

export interface PlacementClaim { claimId: string; text: string }

export interface PlacementInput {
  /** Only rows the planner tagged placement and the kind review confirmed (P1). */
  claims: readonly PlacementClaim[];
  /** The change's complete file list, path to how the change touches it; undefined when the list is not known or not complete (P3). */
  changedFiles: ReadonlyMap<string, PlacementFileState> | undefined;
}

export interface PlacementVerdict {
  claimId: string;
  result: ScenarioProofResult;
  reason: PlacementReason;
  /** The paths the requirement names (P2), as read: data for the sentence, never a decision. */
  paths: string[];
}

// A path token: a run of path characters with a folder separator or a file extension (a letter first: "1.2" and "e.g." are no path). Back-quoted or bare; a sentence's full stop after it is not part of it.
const PATH_TOKEN = /(?<![\w./-])(?:\.\/)?((?:[\w@.-]+\/)+[\w@.-]*[\w@-]|[\w@-][\w@.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?![\w/-]|\.[A-Za-z0-9])/gu;

/** The file paths a requirement's words name, in order, each once (P2). A leading `./` is dropped. Pure text: what it reads is only ever compared EXACTLY with the change's own file list. */
export function placementPathsOf(text: string): string[] {
  const paths = [...text.matchAll(PATH_TOKEN)].map((match) => (match[1] ?? "").replace(/\.$/u, "")).filter((path) => path.length > 0 && path.length <= PATH_MAX && !path.startsWith("/") && !path.split("/").includes(".."));
  return [...new Set(paths)].slice(0, PLACEMENT_PATHS_MAX);
}

/** One verdict per claim, in the order given. */
export function placementProofOf(input: PlacementInput): PlacementVerdict[] {
  return input.claims.map((claim) => {
    const paths = placementPathsOf(claim.text);
    const verdict = (result: ScenarioProofResult, reason: PlacementReason): PlacementVerdict => ({ claimId: claim.claimId, result, reason, paths });
    if (paths.length === 0) return verdict("could_not_check", "placement_no_path");
    if (input.changedFiles === undefined) return verdict("could_not_check", "placement_files_unknown");
    const states = paths.map((path) => input.changedFiles!.get(path));
    if (states.some((state) => state === undefined || state === "removed")) return verdict("checked_not_proven", "placement_not_in_change");
    // Words that say the file is NEW only ever lower: a file that was there before is not a new file, so it is not shown.
    if (NEW_FILE_WORDS.test(claim.text) && states.some((state) => state !== "added")) return verdict("checked_not_proven", "placement_not_new");
    return verdict("proven", states.every((state) => state === "added") ? "placement_added" : "placement_edited");
  });
}

/** The paths as said in a sentence: plain, cut, joined ("a", "a and b", "a, b and c"). */
function pathList(paths: readonly string[]): string {
  const cut = paths.map((path) => path.replace(/[^\w@./-]/gu, "").slice(0, PATH_MAX));
  return cut.length <= 1 ? (cut[0] ?? "") : `${cut.slice(0, -1).join(", ")} and ${cut.at(-1)!}`;
}

/** The sentence of a verdict. The paths are the requirement's own (path characters only); every other word is fixed. */
export function placementProofWords(reason: PlacementReason, paths: readonly string[]): string {
  switch (reason) {
    case "placement_added": return `Proven: the change adds ${pathList(paths)}`;
    case "placement_edited": return `Proven: the change edits ${pathList(paths)}`;
    case "placement_not_in_change": return `Not proven: the change does not add or edit ${pathList(paths)}`;
    case "placement_not_new": return `Not proven: ${pathList(paths)} was there before the change, so it is not a new file`;
    case "placement_no_path": return "Couldn't check: the requirement names no file path to look for in the change";
    case "placement_files_unknown": return "Couldn't check: the change's list of files is not known, so Rovara cannot tell which files it adds";
  }
}
