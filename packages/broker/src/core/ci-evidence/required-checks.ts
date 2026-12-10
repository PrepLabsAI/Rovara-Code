// M6a (plan 6.1, 6.6, B.2 step 8): on a hosted install nothing was marked for the CI loop to follow (eval-check-setting.ts gives `markedChecks: []`), so the loop that reads a check's run, classes a red one
// (the customer's environment, ask a person, or fix) and keeps its own clock never ran. The base branch's REQUIRED checks are already read with every pull request status (github-check-facts.ts
// `requiredOfBase`, from branch protection and rulesets); this makes them the checks to follow when the customer marked none, so "CI is the gate" by default.
// Pure. Only where the host supplies the settings port (a hosted install): a host with no port keeps every pass exactly as it was. A customer's own marks always win: if any are marked, nothing is added.
import { CI_EVIDENCE_LIMITS, DEFAULT_CI_EVIDENCE_SETTINGS, type CiEvidenceSettings, type MarkedCheck } from "@agentx/contracts";

/** What a required check is called to the customer when they named none: its own name. */
const calledAs = (name: string): string => (name.length <= 80 ? name : `${name.slice(0, 79)}…`);

/**
 * The marked checks a base branch's required checks stand for: one per distinct name (the host's rule may name an app, but a mark matches by name, as a required check does), the first
 * `markedChecksMax`; the rest stay plain required checks, which merge tracking counts as before. Never long or paid (nothing says a required check costs the customer money).
 */
export function markedFromRequired(required: ReadonlyArray<{ name: string }>): MarkedCheck[] {
  const names = [...new Set(required.map((entry) => entry.name).filter((name) => name.length > 0 && name.length <= CI_EVIDENCE_LIMITS.checkNameMax))];
  return names.slice(0, CI_EVIDENCE_LIMITS.markedChecksMax).map((name) => ({ name, calledAs: calledAs(name), longOrPaid: false }));
}

/**
 * The settings a pass works with: the customer's own when they marked any (or when this host supplies no settings port), else the settings with the required checks marked. A host with a port and a
 * branch that requires nothing is unchanged: no settings at all stays no settings.
 */
export function settingsWithRequiredMarked(read: CiEvidenceSettings | undefined, hostSuppliesSettings: boolean, required: ReadonlyArray<{ name: string }>): CiEvidenceSettings | undefined {
  if (!hostSuppliesSettings || (read?.markedChecks.length ?? 0) > 0) return read;
  const marked = markedFromRequired(required);
  if (marked.length === 0) return read;
  return { ...(read ?? DEFAULT_CI_EVIDENCE_SETTINGS), markedChecks: marked };
}
