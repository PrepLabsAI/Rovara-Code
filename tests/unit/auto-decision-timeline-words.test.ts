// G1204-102: "Changes requested (Rovara retried a step)" said nothing about what was asked for. Rovara's own decision now carries the first sentence of the reason it recorded (fixed words); a person's own decision is unchanged.
import { describe, expect, it } from "vitest";
import { autoFixRetryReason, autoFixSendBackReason } from "../../packages/broker/src/developer/autofix-messages.js";
import { coreTimeline } from "../../packages/broker/src/aws/core-task-rule-routes.js";

const store = { query: async () => { throw new Error("no log in this test"); } };
const decision = (over: Record<string, unknown>) => ({ requestId: "r" + String(Math.random()), workflowRevision: 1, decision: "REQUEST_CHANGES", actorId: "a", actorRole: "AGENTX", reason: "", source: "AUTO_RETRY", at: "2026-12-04T15:04:00.000Z", ...over });
const lines = async (decisions: unknown[]) => (await coreTimeline(store as never, "org", { taskId: "t", workflow: { decisions } } as never, 50)).map((event) => event.text);

describe("the timeline line of a decision Rovara made by itself", () => {
  it("says why: the first sentence of the recorded reason, after the line's own words", async () => {
    expect(await lines([decision({ reason: autoFixRetryReason("REVIEW", ["review-findings"]) })])).toEqual(["Changes requested (Rovara retried a step): The reviews found problems in this code."]);
    expect(await lines([decision({ source: "AUTO_FIX", reason: autoFixSendBackReason(["build-failed", "check-failed"]) })])).toEqual(["Changes requested (Rovara sent it back to fix): The app didn't install or build with this change."]);
  });

  it("keeps the old line when the decision recorded no reason, and a person's decision as it was", async () => {
    expect(await lines([decision({ reason: "" })])).toEqual(["Changes requested (Rovara retried a step)"]);
    expect(await lines([decision({ actorRole: "TASK_OWNER", source: "SEND_BACK", reason: "Please add a test." })])).toEqual(["Changes requested (sent back to coding): Please add a test."]);
  });
});
