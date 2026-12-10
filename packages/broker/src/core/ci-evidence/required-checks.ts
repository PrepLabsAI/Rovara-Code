// M6a (plan 6.1, 6.6, B.2 step 8): on a hosted install nothing was marked for the CI loop to follow (eval-check-setting.ts gives `markedChecks: []`), so the loop that reads a check's run, classes a red one
// (the customer's environment, ask a person, or fix) and keeps its own clock never ran. The base branch's REQUIRED checks are already read with every pull request status (github-check-facts.ts
// `requiredOfBase`, from branch protection and rulesets); this makes them the checks to follow when the customer marked none, so "CI is the gate" by default.
// Pure. Only where the host supplies the settings port (a hosted install): a host with no port keeps every pass exactly as it was. A customer's own marks always win: if any are marked, nothing is added.
import { CI_EVIDENCE_LIMITS, DEFAULT_CI_EVIDENCE_SETTINGS, type CiEvidenceSettings, type MarkedCheck } from "@agentx/contracts";

/** What a required check is called to the customer when they named none: its own name. */
const calledAs = (name: string): string => (name.length <= 80 ? name : `${name.slice(0, 79)}…`);

/** A required check as the host reports it: the name, and the app that must report it when the rule names one. */
type RequiredEntry = { name: string; source?: string | undefined };
/** A check as reported on the head (the part read here). */
type ReportedCheck = { name: string; source?: string | undefined; state: string; conclusion?: string | undefined };

/**
 * The marked checks a base branch's required checks stand for: one per distinct name and app, the first `markedChecksMax`; the rest stay plain required checks, which merge tracking counts as before. The app a
 * rule names (`source`) is carried onto the mark, so a check of the same name from another app cannot stand in for it (a mark with a source matches only that app's check). Never long or paid (nothing says a required check costs the customer money).
 */
export function markedFromRequired(required: ReadonlyArray<RequiredEntry>): MarkedCheck[] {
  const seen = new Set<string>();
  const marks: MarkedCheck[] = [];
  for (const entry of required) {
    if (entry.name.length === 0 || entry.name.length > CI_EVIDENCE_LIMITS.checkNameMax) continue;
    const source = entry.source !== undefined && entry.source.length > 0 && entry.source.length <= CI_EVIDENCE_LIMITS.sourceMax ? entry.source : undefined;
    const key = `${entry.name}\u0000${source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    marks.push({ name: entry.name, ...(source === undefined ? {} : { source }), calledAs: calledAs(entry.name), longOrPaid: false });
  }
  return marks.slice(0, CI_EVIDENCE_LIMITS.markedChecksMax);
}

/** What GitHub counts as passed for a required check without it having run: skipped and neutral. */
const PASSED_WITHOUT_RUNNING: ReadonlySet<string> = new Set(["skipped", "neutral"]);

/** Whether every report of this required check on the head is a completed one that GitHub counts as passed without it having run (skipped or neutral), so a mark that stands for it is not held for it. */
const skippedOnHead = (entry: RequiredEntry, checks: ReadonlyArray<ReportedCheck>): boolean => {
  const reports = checks.filter((check) => check.name === entry.name && (entry.source === undefined || check.source === entry.source));
  return reports.length > 0 && reports.every((check) => check.state === "completed" && check.conclusion !== undefined && PASSED_WITHOUT_RUNNING.has(check.conclusion));
};

/**
 * The settings a pass works with: the customer's own when they marked any (or when this host supplies no settings port), else the settings with the required checks marked. A host with a port and a
 * branch that requires nothing is unchanged: no settings at all stays no settings. A required check whose job was skipped or neutral on this head is not marked (GitHub counts it as passed; a customer's own mark keeps
 * its own reading, a skip is "not run"). `reported` is the head's checks.
 */
export function settingsWithRequiredMarked(read: CiEvidenceSettings | undefined, hostSuppliesSettings: boolean, required: ReadonlyArray<RequiredEntry>, reported: ReadonlyArray<ReportedCheck> = []): CiEvidenceSettings | undefined {
  if (!hostSuppliesSettings || (read?.markedChecks.length ?? 0) > 0) return read;
  const marked = markedFromRequired(required.filter((entry) => !skippedOnHead(entry, reported)));
  if (marked.length === 0) return read;
  return { ...(read ?? DEFAULT_CI_EVIDENCE_SETTINGS), markedChecks: marked };
}
