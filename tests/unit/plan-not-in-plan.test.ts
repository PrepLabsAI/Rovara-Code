// UX-PLANNING-BATCH-1202 item 1: a plan never drops part of the request silently. Whatever the plan does not do is listed in `notInPlan` ("<what was asked>: <why not>") and shown on
// the plan card as "Not in this plan"; a plan that covers every ask has no such member and no such line.
import { describe, expect, it } from "vitest";
import { NOT_IN_PLAN_REFUSAL, PLAN_NOT_IN_PLAN_MAX, PLAN_ONE_SCREEN_MAX_CHARS, PlanOneScreenSchema, parsePlanDocument, planDocumentMarkdown } from "@agentx/contracts";
import { renderPlanDocument } from "../../packages/broker/src/aws/plan-page/render-plan.js";
import { planDocumentInstructions, withoutPlanQualityText } from "../../packages/broker/src/developer/plan-instructions.js";
import { planOneScreen, planOneScreenText } from "../../packages/broker/src/developer/plan-one-screen.js";
import { localResultOf } from "../../packages/broker/src/core/decisions/local-actions.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const CARD = { kind: "plan", risk: "Medium" } as const;
const LEFT_OUT = ["Paste the six network checks into the pull request: the pull request text is written by Rovara, not by this plan."];

describe("Not in this plan", () => {
  it("is read from the planner's answer and kept", () => {
    const read = parsePlanDocument(planAnswer(planDocument({ notInPlan: LEFT_OUT })), { kind: "plan" });
    expect(read.ok && read.plan.notInPlan).toEqual(LEFT_OUT);
  });

  it("refuses an empty list, an empty line and more lines than the card can show", () => {
    expect(parsePlanDocument(planAnswer(planDocument({ notInPlan: [] })), { kind: "plan" }).ok).toBe(false);
    expect(parsePlanDocument(planAnswer(planDocument({ notInPlan: [" "] })), { kind: "plan" }).ok).toBe(false);
    const six = Array.from({ length: PLAN_NOT_IN_PLAN_MAX + 1 }, (_, index) => `Ask ${String(index)}: not done`);
    expect(parsePlanDocument(planAnswer(planDocument({ notInPlan: six })), { kind: "plan" }).ok).toBe(false);
  });

  it("is a line on the plan card, and absent when the plan covers every ask", () => {
    const view = planOneScreen(planDocument({ notInPlan: LEFT_OUT }), CARD);
    expect(view.notInPlan).toEqual(LEFT_OUT);
    expect(planOneScreenText(view)).toContain(`Not in this plan:\n${LEFT_OUT[0]}`);
    expect(PlanOneScreenSchema.safeParse(view).success).toBe(true);
    const covered = planOneScreen(planDocument(), CARD);
    expect(Object.hasOwn(covered, "notInPlan")).toBe(false);
    expect(planOneScreenText(covered)).not.toContain("Not in this plan");
  });

  it("keeps every line on the card even when a big plan has to shrink to fit", () => {
    const long = Array.from({ length: PLAN_NOT_IN_PLAN_MAX }, (_, index) => `Ask number ${String(index)} of the request: ${"this plan cannot do it because it needs a person to decide first ".repeat(3)}`.slice(0, 200));
    const claims = Array.from({ length: 12 }, (_, index) => ({ id: String(index + 1), text: `Claim ${String(index + 1)}: ${"the importer reads every row of the partner file ".repeat(4)}` }));
    const view = planOneScreen(planDocument({ claims, notInPlan: long }), CARD);
    expect(view.notInPlan).toHaveLength(PLAN_NOT_IN_PLAN_MAX);
    expect(view.characters).toBeLessThanOrEqual(PLAN_ONE_SCREEN_MAX_CHARS);
  });

  it("is in the plan's Markdown and on the plan page", async () => {
    const plan = planDocument({ notInPlan: LEFT_OUT });
    expect(planDocumentMarkdown(plan, { kind: "plan", version: 1, sha256: "a".repeat(64) })).toContain(`## Not in this plan\n- ${LEFT_OUT[0]}`);
    expect(planDocumentMarkdown(planDocument(), { kind: "plan", version: 1, sha256: "a".repeat(64) })).not.toContain("Not in this plan");
    const html = await renderPlanDocument({ anchor: "coding-plan", kind: "plan", version: 1, approved: false, current: true, plan, openWhatChanged: false });
    expect(html).toContain("<h3>Not in this plan</h3>");
    expect(await renderPlanDocument({ anchor: "coding-plan", kind: "plan", version: 1, approved: false, current: true, plan: planDocument(), openWhatChanged: false })).not.toContain("Not in this plan");
  });

  it("is asked of the planner with the plan quality guidance, and not of a worker that cannot read it", () => {
    const asked = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true });
    expect(asked).toContain("Cover every ask");
    expect(asked).toContain("`notInPlan`");
    expect(planDocumentInstructions({ kind: "design", path: "FULL", planQuality: true })).not.toContain("notInPlan");
    expect(withoutPlanQualityText(asked)).not.toContain("notInPlan");
  });

  it("says where to approve, in one sentence with no em dash, and the local pages and comment commands say the same instead of 'not ready'", () => {
    expect(NOT_IN_PLAN_REFUSAL).toBe("This plan leaves out part of the request. Open the task in the Rovara web app, tick \"I accept that these parts are left out\", then approve.");
    expect(NOT_IN_PLAN_REFUSAL).not.toContain("\u2014");
    expect(localResultOf({ status: "refused", reason: "invalid_outcome", detail: NOT_IN_PLAN_REFUSAL })).toEqual({ ok: false, reason: "refused", message: NOT_IN_PLAN_REFUSAL });
    expect(localResultOf({ status: "refused", reason: "invalid_outcome", detail: "something else" })).toMatchObject({ message: "That is not ready to be decided." });
  });
});
