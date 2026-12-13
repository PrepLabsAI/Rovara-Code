// Owner decision 2026-12-05: a company whose only person is its owner can merge in Rovara. Rovara's own rule (project code settings with self-approval off) needs an approval of the pull request from someone other than
// whoever asked for the task. In a company of one that someone does not exist, so a solo owner could never press Merge (beta walk, 5 December: "Waiting for a teammate to approve the pull request on GitHub").
//
// What this waives, and nothing else: the second-approver part of Rovara's OWN approval rule (`mergeReadiness`'s `soloOwnerWaiver`). It applies only when ALL of these hold:
//   - self-approval is off (with it on there is no second approver to waive: an approval from a writer is still what counts);
//   - the person pressing is a live owner of THIS company, and no other live member row exists, of any role (an owner, an admin, a member, a service or bot identity, a role the core does not know: fail closed), read live at press time (`SoloOwnerReader`);
//   - every other gate passes: the readiness with the waiver on is `ready` (proof, checks, CI, conflicts, code owners, an approver's request for changes, the draft, the second-review wait, the grown change's reviews);
//   - the code host does not hold the pull request itself: GitHub's real branch protection and required reviews are never bypassed. A pull request GitHub reports as `blocked`, or whose state it has not said, keeps the lock.
// An approval someone asked for changes on (`changes_requested`) is never waived, and a reviewer's approval that does count is still honoured. The presser's linked GitHub account is still required.
// Decided (Opus review, 2026-12-05):
//   - a pending invite is not a member: nobody can approve through it. Accepting one writes a member row, which the people check right before the first claim reads, so an invite accepted mid-press stops it.
//   - the waiver applies whether self-approval is off by default or because the company turned it off: the setting cannot tell the two apart, and in a company of one the only person who could have turned it
//     off, or could turn it on (owner or admin confirmation), is the owner pressing Merge, so the waiver gives nobody a power they lack. A company with anyone else in it is never waived.
//   - the people are read once for the press's readiness and once more right before the first claim, never between pull requests (a multi-PR press is never stopped half way by this check).
import type { OrgId, ChangeRequestStatus } from "@agentx/contracts";
import type { Readiness } from "./merge.js";

/** The audit action written, atomically with the claim, for a pull request merged without the second approval. */
export const MERGE_APPROVAL_WAIVED_AUDIT = "task.merge_approval_waived";
/** The `basis` the audit row and the readiness answer name. */
export const SOLO_OWNER_BASIS = "sole_owner";

export const SOLO_OWNER_WORDS = {
  /** The Activity line, after the pull request merged (the lead sentence is fixed: tests and the website read it). */
  activity: (repository: string, number: number): string => `Merged ${repository} pull request ${String(number)} by the company owner without a second approval (only person in the company).`,
  /** The readiness answer's note when the second approval is waived (Code's own sentence; the website shows it as sent). */
  note: "You are the only person in this company, so Rovara doesn't need a second approval to merge this.",
  githubRequires: "GitHub needs an approving review before this can merge, so Rovara can't waive the second approval. Rovara never works around GitHub's rules: get it approved on GitHub.",
  /** The company's people changed (or could not be read) between the check and the merge itself. */
  changed: "The people in this company changed just now, so Rovara can't waive the second approval. Press Merge again in a minute, or get the pull request approved.",
  unreadable: "Rovara couldn't read GitHub's branch rules for this pull request just now, so it can't waive the second approval. Try again in a minute.",
} as const;

/** Whether the person pressing Merge is a company owner with nobody else who could approve. Throws (and the caller keeps the lock) when the company's people cannot be read. */
export interface SoloOwnerReader {
  isSoleOwner(orgId: OrgId, personId: string): Promise<boolean>;
}

export interface CompanyPerson { personId: string; role: string; revokedAt?: string | undefined }

/**
 * The decision over the company's people. `people` is EVERY member row of the company (a list that was cut short is "incomplete", never a partial answer). The presser must be a live owner; any other live member row,
 * of ANY role (a role the core does not know, a service or bot identity: fail closed), means the company is not a company of one. An ended membership (`revokedAt`) does not count. A pending invite is not a member (nobody can approve
 * through it; whoever accepts it is read at the next press), and the Rovara operator is no member row.
 */
export function onlyOwnerAmong(people: { complete: boolean; members: readonly CompanyPerson[] }, presserId: string): boolean {
  if (!people.complete) return false;
  const live = people.members.filter((member) => member.revokedAt === undefined);
  const presser = live.find((member) => member.personId === presserId);
  if (presser?.role !== "owner") return false;
  return !live.some((member) => member.personId !== presserId);
}

/** The states the host names that hold nothing of its own (Rovara's other gates judge conflicts, a branch behind, failing checks and a draft). Anything else, a state added later included, is not known to be clear. */
const CLEAR_HOST_STATES: ReadonlySet<string> = new Set(["clean", "unstable", "behind", "conflicted", "draft"]);

/** What the code host says about a pull request, for the waiver: `clear` (it would merge as far as its own rules go), `blocked` (a branch rule or required review holds it), `unknown` (it has not said, or said something this code does not know: fail closed). */
export type HostHold = "clear" | "blocked" | "unknown";
export function hostHoldOf(status: Pick<ChangeRequestStatus, "mergeableState" | "state">): HostHold {
  // A pull request that is not open holds nothing here (the readiness refuses it on its own).
  if (status.state !== "open") return "clear";
  if (status.mergeableState === "blocked") return "blocked";
  return CLEAR_HOST_STATES.has(status.mergeableState) ? "clear" : "unknown";
}

/** The members a press's answer and a read's answer carry when the second approval was waived: none when it was not (spread it). */
export const waiverFact = (waived: boolean | undefined, stillReady = true): { approvalWaived?: typeof SOLO_OWNER_BASIS } => (waived === true && stillReady ? { approvalWaived: SOLO_OWNER_BASIS } : {});

export interface WaiverCheck {
  reader: SoloOwnerReader | undefined;
  orgId: OrgId;
  presserPersonId: string | undefined;
  allowSelfApproval: boolean;
  /** The readiness under Rovara's ordinary rule. */
  strict: Readiness;
  /** The readiness with the second approval waived (every other gate as it is). */
  lenient: () => Readiness;
  /** What the code host says about each open pull request, read only when the waiver would otherwise apply. */
  hostHolds: () => Promise<readonly HostHold[]>;
}

/**
 * The readiness after the solo-owner waiver, and whether the waiver is what made it ready. Fail closed everywhere: a people list or a host read that fails, or a host that holds the pull request, leaves the lock (with the
 * host's own reason said plainly when it is the host).
 */
export async function withSoloOwnerWaiver(check: WaiverCheck): Promise<{ readiness: Readiness; waived: boolean }> {
  const kept = { readiness: check.strict, waived: false };
  if (check.strict.ready || check.reader === undefined || check.presserPersonId === undefined || check.allowSelfApproval) return kept;
  // Another gate that comes first (or an approval that is not "nobody else approved") blocks: the waiver changes nothing, and nobody is asked.
  const lenient = check.lenient();
  if (!lenient.ready && lenient.message === check.strict.message) return kept;
  const sole = await check.reader.isSoleOwner(check.orgId, check.presserPersonId).catch(() => false);
  if (!sole) return kept;
  // A company of one can never get the second approval, so "waiting for a teammate" is never its next step: what still holds the merge (a GitHub account to link, a code owner, a branch behind) is said instead.
  if (!lenient.ready) return { readiness: lenient, waived: false };
  const holds = await check.hostHolds().catch(() => undefined);
  if (holds === undefined || holds.includes("unknown")) return { readiness: { ready: false, message: SOLO_OWNER_WORDS.unreadable }, waived: false };
  if (holds.includes("blocked")) return { readiness: { ready: false, message: SOLO_OWNER_WORDS.githubRequires }, waived: false };
  return { readiness: lenient, waived: true };
}
