// Which blocking review findings are a risk (G1206): a security review's finding, and any finding of HIGH severity (the reviewer can never mark a HIGH one as a note). Every other blocking finding is an objection
// of the code review that is not a risk. This only labels a finding for a person reading the block; it never decides what blocks (`findingBlocks` does) and never waives anything.
export function findingIsRisk(finding: { severity?: string | undefined }, role: "CRITIC" | "SECURITY"): boolean {
  return role === "SECURITY" || finding.severity === "HIGH";
}

/** Who can accept the blocking findings of a review block, in a sentence: only the task owner (or a co-owner) can, and a security finding only on the task page of the Rovara web app. */
export function reviewAcceptorsSentence(includesSecurity: boolean): string {
  return includesSecurity
    ? "Only the task owner can accept these findings, and a security finding only on the task page in the Rovara web app."
    : "Only the task owner can accept these findings.";
}
