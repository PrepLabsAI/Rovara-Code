// Design review stage: the one rule about approving a design that belongs to the design review itself, PURE. WHO may approve, in what capacity, with what sign-in and how many approvers is NOT decided here: in Code
// that is the approval gate and the `approvers` port (`core/decisions/approval-gate.ts`), for every surface, with the risk tier this module's neighbours work out (`risk.ts`, `core/decisions/risk-tier.ts`). Cloud's directory-based
// rules (the sole-owner exception, the high-risk approver group) are the hosted approvers adapter's, not the core's.
//
// What stays here: an open blocker allows approval only with a one-line reason, which goes on the pull request's Proof line.
import type { DecisionRisk } from "@agentx/contracts";
import { openBlockerWords } from "./proof-line.js";

/** A blocker's one-line reason: one plain line of 1 to 200 characters, or undefined. Used as the Proof line's words, so it is cut and cleaned here, not later. */
export const BLOCKER_REASON_MAX = 200;
export function blockerReasonLine(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw.normalize("NFC").trim();
  if (text.length === 0 || text.length > BLOCKER_REASON_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return undefined;
  return text;
}

/** The most characters of a high risk design's own reason: what the web's form takes and what a high risk plan's reason may have. */
export const APPROVAL_REASON_MAX = 500;
/**
 * A high risk design's own line on why (no blocker open): what the person typed as one plain line (the form is a text area, so line breaks become spaces and hidden characters go), 1 to 500 characters, or undefined. It is kept on the approval's
 * record only, so it is not held to the Proof line's 200: everything the form takes is taken here.
 */
export function approvalReasonLine(raw: string): string | undefined {
  const text = raw.normalize("NFC").replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/\p{Cf}/gu, "").trim();
  return text === "" || [...text].length > APPROVAL_REASON_MAX ? undefined : text;
}

export const DESIGN_REASON_REQUIRED_MESSAGE = "Say in one line why you approve with an open blocker.";
export const DESIGN_REASON_NOT_ALLOWED_MESSAGE = "A reason is taken only when a blocker is open.";
/** A high risk design with no blocker open takes its line on why as the approval's own reason (never as a blocker's). */
export const DESIGN_REASON_HIGH_MESSAGE = "Say in one line why you approve this high risk design.";

/** The reason the web's one-button approval carries when the person typed none (a decision record requires one). It is no typed reason: it is ignored here, so a design with no open blocker is approved by one press. */
export const WEB_APPROVAL_REASON = "Approved on the task page.";

/** What a person typed as the reason, or undefined: the web's fixed words are no typed reason. The one reading every door and the gate use. */
export function typedApprovalReason(raw: string | undefined): string | undefined {
  return raw === WEB_APPROVAL_REASON ? undefined : raw;
}

/**
 * THE rule on a typed reason when a design is approved, read by the gate (every door ends there) and, for the form it asks, by the web's door:
 *   - a blocker is open: a one-line reason is required, and it goes on the pull request's Proof line (`proofReason`); at high risk the same line is also the approval's own reason;
 *   - no blocker, the design is HIGH risk (worked out by the broker from the design review's facts, never taken from a client): a typed reason is accepted and kept as the approval's own reason (`approvalReason`). It is never a blocker's
 *     reason and adds no blocker line to the Proof section. A reason is REQUIRED of a person only by a door whose host decides high risk (the web page asks for it; the gate, like the plan's, does not refuse an approval that comes without one,
 *     so a card of the Decisions page that cannot type one is never a dead end);
 *   - no blocker, low or medium risk: a typed reason is refused, so it cannot be smuggled onto a clean approval. The fixed web words are no typed reason, so a clean approval by one press goes through.
 */
export function designApprovalReason(input: { openBlockers: number; risk?: DecisionRisk | undefined; blockerReason?: string | undefined }): { ok: true; proofReason?: string; approvalReason?: string } | { ok: false; code: "reason_required" | "reason_not_allowed" } {
  const typed = typedApprovalReason(input.blockerReason);
  if (input.openBlockers <= 0) {
    if (typed === undefined) return { ok: true };
    if (input.risk !== "high") return { ok: false, code: "reason_not_allowed" };
    const line = approvalReasonLine(typed);
    return line === undefined ? { ok: false, code: "reason_required" } : { ok: true, approvalReason: line };
  }
  const line = blockerReasonLine(typed);
  return line === undefined ? { ok: false, code: "reason_required" } : { ok: true, proofReason: line, ...(input.risk === "high" ? { approvalReason: line } : {}) };
}

/**
 * The words on the PR's Proof line when a design was approved with open blockers. Empty (undefined) when there were none. The approver's reason is a person's words on a line the repository's readers see, so it is made inert
 * (`inertLine`: no @ mention, link, issue reference or markup survives) by the same function the Proof section uses (money N11).
 */
export function designApprovalProofLine(openBlockers: number, reason: string | undefined): string | undefined {
  if (openBlockers <= 0 || reason === undefined) return undefined;
  return openBlockerWords(openBlockers, reason);
}
