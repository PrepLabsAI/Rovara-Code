// Owner decision 2026-12-11: two safety checks can block a task with no way past them (the plan check's blocking problems lock Approve; the login-bypass gate holds a build for a person). Any person who may decide the task's plan
// (`planDeciderOf`: the asker, a project maintainer, a company admin) may now go past either by typing a reason, which is recorded with their name, in the audit and on the pull request. This file is the words and the limits of
// that one move, shared by the registry's two actions (`plan.approve-anyway`, `hold.release`), the approval gate, the pull request body and every surface that draws them. Pure data, browser-safe.

/** The fewest and the most characters of the reason a person types. Fewer is refused; more is refused (never cut, so the line on the record is exactly what the person typed). */
export const OVERRIDE_REASON_MIN = 10;
export const OVERRIDE_REASON_MAX = 400;
/** The longest name the lines print. */
export const OVERRIDE_NAME_MAX = 60;

/** The overrides: the two checks gone past with a typed reason, and the review findings the owner accepted (K4: a code review's finding, and a security finding, each with the reason it was accepted for). */
export const OVERRIDE_KINDS = ["plan_check", "login_bypass", "finding_accept", "security_finding_accept"] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

/** A reason as the record keeps it: one line, no control characters, trimmed. Undefined when it is shorter or longer than the limits. */
export function overrideReasonOf(text: string | undefined): string | undefined {
  const line = (text ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim();
  const length = [...line].length;
  return length < OVERRIDE_REASON_MIN || length > OVERRIDE_REASON_MAX ? undefined : line;
}

/** A person's name as an override line may print it: one line, cut, "a team member" when there is none. */
export function overrideNameOf(name: string | undefined): string {
  const line = (name ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim();
  return line === "" ? "a team member" : [...line].slice(0, OVERRIDE_NAME_MAX).join("");
}

/** The line on the decision record, the task's audit and the pull request when the plan check's blocking problems were gone past. */
export const approvedAnywayLine = (name: string | undefined, reason: string): string => `Approved anyway by ${overrideNameOf(name)}: ${reason}`;
/** The line on the audit and the pull request when the login-bypass hold was released. */
export const holdReleasedLine = (name: string | undefined, reason: string): string => `Hold released by ${overrideNameOf(name)}: ${reason}`;

/** The line on the task page when an owner accepted a review finding (the reason is the one they gave for it). */
export const findingAcceptedLine = (name: string | undefined, reason: string, security: boolean): string => `${security ? "Security finding" : "Finding"} accepted by ${overrideNameOf(name)}: ${reason}`;

/** Accepting a SECURITY review finding (K1, K5): where it is done, what the form asks, and the words of the refusals. Shared with every surface that says them. */
export const SECURITY_ACCEPT_WORDS = {
  /** What Slack and Linear say when a security finding is set to Accept there (the design's words; the link to the task follows where the surface can show one). */
  onlyOnPage: "A security finding is accepted on the Rovara task page.",
  /** The label before the link to the task, in the same refusal. */
  openTask: "Open task",
  tickHeading: "You are accepting a security finding",
  tickLabel: "I have read this security finding and I accept the risk for this change",
  /** The value the tick sends. */
  tickValue: "accept_risk",
  needsTick: "tick that you have read the security finding and accept the risk",
  recorded: "Your name and reason are recorded on the task and in the pull request.",
} as const;

/** The words a person reads on the form of each override (fixed words; the findings and problems are data, shown after them). */
export const OVERRIDE_WORDS = {
  reasonLabel: `Why go past this? (at least ${String(OVERRIDE_REASON_MIN)} characters; your name and this reason go on the record)`,
  planConfirmTitle: "Approve anyway",
  planConfirmButton: "Approve anyway",
  planConfirmLines: ["The plan check found problems that would stop the build.", "Approving anyway puts your name and your reason on the task, in the audit and on the pull request."],
  holdConfirmTitle: "Release the hold",
  holdConfirmButton: "Release the hold",
  holdConfirmLines: ["Rovara held this build because of a way to skip sign-in.", "Releasing the hold puts your name and your reason on the task, in the audit and on the pull request."],
  holdUncheckedLine: "Rovara could not read this change to check it for a way to skip sign-in.",
  /** The line a surface that cannot take a typed reason (Slack) shows where the move is on the task page. */
  onPage: "To go past this, open the task page: it needs a reason you type there.",
  holdOnPage: "To release the hold, open the task page: it needs a reason you type there.",
  planProblemsTick: (count: number): string => `I saw ${String(count)} problem${count === 1 ? "" : "s"} from the plan check`,
  holdFindingsTick: (count: number): string => `I saw ${String(count)} finding${count === 1 ? "" : "s"} that hold this build`,
  holdUncheckedTick: "I know Rovara could not check this change",
  /** The value the hold's tick sends for a hold with no findings (the change could not be read). */
  holdUncheckedValue: "unchecked",
} as const;

/** Refusal words. */
export const OVERRIDE_REFUSALS = {
  reasonShort: `give a reason of at least ${String(OVERRIDE_REASON_MIN)} characters`,
  reasonLong: `keep the reason to ${String(OVERRIDE_REASON_MAX)} characters or fewer`,
  countWrong: "say how many you saw: the number must match what the card showed",
  changed: "what you were shown has changed; open the task again and look at it",
} as const;

/** A decision's override, as the approval gate takes it (the plan check's blocking problems): the reason, how many problems the person saw, and the digest of the list they saw. */
export interface PlanCheckOverride { reason: string; problemCount: number; problemsDigest: string }
