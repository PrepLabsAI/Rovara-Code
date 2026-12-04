// How we work's Check step: whether Rovara has any test or check it can run for a project, and which CI steps it could not read. Pure over the saved setups' check count and the free scan of each repository (SCAN),
// so it is the same for every stack: a check is whatever the saved setup or a detector produced, and nothing here knows a language.
import { HOW_WE_WORK_LINE_MAX, HOW_WE_WORK_UNREAD_MAX, type HowWeWorkStage } from "@agentx/contracts";
import { isUnreadCiNote } from "@agentx/environment";
import type { ScanRepo } from "@preplabsai/rovara-code-api";

/**
 * The check stage's coverage. `runnable` is true when a saved setup has a check or any scan found one; it is false only when no setup has a check AND every repository was read in full and a detector found none. A
 * repository the scan could not read (or read only in part) with nothing found leaves the question open: `runnable` is left out, never a guess. The unread CI steps are listed whenever a scan noted them, one line each, with the repository.
 */
export function checkCoverageOf(savedChecks: number, scans: readonly ScanRepo[] | undefined): HowWeWorkStage["checkCoverage"] {
  const unread = [...new Set((scans ?? []).flatMap((scan) => scan.notes.filter(isUnreadCiNote).map((note) => `${scan.repo}: ${note}`.slice(0, HOW_WE_WORK_LINE_MAX))))].slice(0, HOW_WE_WORK_UNREAD_MAX);
  if (savedChecks > 0 || (scans ?? []).some((scan) => scan.checks.length > 0)) return { runnable: true, unread };
  if (scans === undefined || scans.length === 0 || scans.some((scan) => scan.state !== "read")) return unread.length === 0 ? undefined : { unread };
  return { runnable: false, unread };
}
