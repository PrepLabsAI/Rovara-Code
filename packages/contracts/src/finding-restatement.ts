// A finding that only restates a finding of the round before is the same finding (G1206): a review block lists and counts it once. Nothing here decides what blocks.
/** The most blocking findings a blocked task read lists by name (the rest are counted). */
export const BLOCKED_FINDINGS_MAX = 5;

export const NOT_FIXED_LEAD = "Not fixed from the last review round: ";

/**
 * What two findings must share to be one: the text with the "Not fixed from the last review round" lead (and the reviewer's evidence in brackets after it) taken off, in lower case and words only, and the file. A finding that
 * only restates one of the round before has the same key as it. Exact on the words: a finding that says something else is never merged.
 */
export function findingRestatementKey(finding: { text: string; file?: string | undefined }): string {
  const unled = finding.text.startsWith(NOT_FIXED_LEAD) ? finding.text.slice(NOT_FIXED_LEAD.length).replace(/\s*\([^()]*\)\s*$/u, "") : finding.text;
  return `${unled.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()}|${finding.file ?? ""}`;
}

/** The findings without a later one that only restates an earlier one (the first of each stays, in order), so a finding is listed and counted once. It never changes which finding blocks: the caller passes the findings that block. */
export function withoutRestatedFindings<T extends { text: string; file?: string | undefined }>(findings: readonly T[]): T[] {
  const seen = new Set<string>();
  return findings.filter((finding) => { const key = findingRestatementKey(finding); if (seen.has(key)) return false; seen.add(key); return true; });
}

/** Takes out of `findings` every finding that only restates `earlier` (the one the "Not fixed" entry stands for). */
export function dropRestatements(findings: Array<{ text: string; file?: string | undefined }>, earlier: { text: string; file?: string | undefined }): void {
  const key = findingRestatementKey(earlier);
  for (let at = findings.length - 1; at >= 0; at -= 1) if (findingRestatementKey(findings[at]!) === key) findings.splice(at, 1);
}
