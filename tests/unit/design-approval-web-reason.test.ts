// LIVE-BUG (beta 2026-12-12): approving a reviewed design with no open blocker on the task page was refused ("isn't available"). The web's one button carries the fixed words "Approved on the task page." (a decision
// record needs a reason), and a reason with no open blocker is refused so it cannot be smuggled onto a clean approval. The fixed words are no typed reason.
import { describe, expect, it } from "vitest";
import { designApprovalReason, designApprovalProofLine, WEB_APPROVAL_REASON, DESIGN_REASON_NOT_ALLOWED_MESSAGE } from "../../packages/broker/src/core/design-review/approval.js";
import { refusalOfError } from "../../packages/broker/src/core/task-actions/judge.js";
import { agentXError } from "@agentx/contracts";

describe("a design approved with the web's one-button words", () => {
  it("is approved when no blocker is open", () => {
    expect(designApprovalReason({ openBlockers: 0, blockerReason: WEB_APPROVAL_REASON })).toEqual({ ok: true });
  });

  it("still refuses a reason a person typed when no blocker is open", () => {
    expect(designApprovalReason({ openBlockers: 0, blockerReason: "Looks fine to me" })).toEqual({ ok: false, code: "reason_not_allowed" });
  });

  it("still demands a typed reason when a blocker is open: the fixed words do not stand for one", () => {
    expect(designApprovalReason({ openBlockers: 2, blockerReason: WEB_APPROVAL_REASON })).toEqual({ ok: false, code: "reason_required" });
    expect(designApprovalReason({ openBlockers: 2 })).toEqual({ ok: false, code: "reason_required" });
    const typed = designApprovalReason({ openBlockers: 2, blockerReason: "Tracked in the follow-up." });
    expect(typed).toEqual({ ok: true, proofReason: "Tracked in the follow-up." });
    expect(designApprovalProofLine(2, "Tracked in the follow-up.")).toContain("2 open blockers");
  });
});

describe("a refused decision says its own words", () => {
  it("the gate's sentence reaches the person, not the fixed 'not offered' line", () => {
    const refused = refusalOfError(agentXError("CONFIG_INVALID", DESIGN_REASON_NOT_ALLOWED_MESSAGE, { said: DESIGN_REASON_NOT_ALLOWED_MESSAGE }));
    expect(refused).toMatchObject({ reason: "not_offered", said: "A reason is taken only when a blocker is open." });
  });
});
