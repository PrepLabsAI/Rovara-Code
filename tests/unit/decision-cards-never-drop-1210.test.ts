// Stops lane (one-plan 1210, principle P2): the action never dies with its decoration. A bad OPTIONAL member of a decision card (a "not in this plan" line of only zero-width or blank text, a run limit above the card's bound,
// anything else optional that stops the card reading) is clipped or left out; the card, and its Approve, stay. Every omission is counted, named and logged. #2050 fixed one length; this is the rule.
import { describe, expect, it } from "vitest";
import { DecisionCardSchema } from "@agentx/contracts";
import { cardOfItem, logDecisionOmissions, projectDecisionCards, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const plan = (extra: Record<string, unknown> = {}): DecisionItem => ({
  kind: "approve_plan", subjectId: "plan1", taskId: TASK, revealMoney: true, project: "payments", title: "Retry failed payments", createdAt: "2026-12-10T10:00:00.000Z", contentVersion: "v1", openPath: `/app/sessions/ses_${"a".repeat(20)}`,
  path: "quick", files: ["src/retry.ts"], claims: 3, untestedClaims: 0, cost: { lowUsd: 1.2, highUsd: 3.1, minutes: { low: 12, high: 25 } }, ...extra,
});
const hasApprove = (card: { actions: Array<{ kind: string }> }) => card.actions.some((action) => action.kind === "approve");

describe("a bad optional member never takes the card down", () => {
  it("an entry of only zero-width or blank text is left out of 'not in this plan'; the others stay and the card keeps Approve", () => {
    const result = cardOfItem(plan({ notInPlan: ["Refund flow", "​​", "   ", "Admin screen"] }))!;
    expect(result.card.notInPlan).toEqual(["Refund flow", "Admin screen"]);
    expect(hasApprove(result.card)).toBe(true);
    expect(result.omitted).toEqual(["notInPlan.entry", "notInPlan.entry"]);
    expect(DecisionCardSchema.safeParse(result.card).success).toBe(true);
  });

  it("when every entry is empty the whole member is left out, not the card", () => {
    const result = cardOfItem(plan({ notInPlan: ["​", "⁠‍", ""] }))!;
    expect(result.card.notInPlan).toBeUndefined();
    expect(hasApprove(result.card)).toBe(true);
    expect(result.omitted).toHaveLength(3);
  });

  it("a run limit above 100000 is left out (named), the card and Approve stay", () => {
    const result = cardOfItem(plan({ runLimit: { currentUsd: 5, proposedUsd: 250_000 } }))!;
    expect(result.card.runLimit).toBeUndefined();
    expect(hasApprove(result.card)).toBe(true);
    expect(result.omitted).toEqual(["runLimit"]);
    // the gap is said on the card, never silent
    expect(result.card.evidence).toContainEqual({ kind: "cost", label: "Spend limit", value: "Not shown", state: "unknown" });
    expect(result.card.evidence.length).toBeLessThanOrEqual(6);
  });

  it("a limit that is in range says nothing of the kind", () => {
    const result = cardOfItem(plan({ runLimit: { currentUsd: 5, proposedUsd: 25 } }))!;
    expect(result.card.evidence.some((chip) => chip.label === "Spend limit")).toBe(false);
  });

  it("a current limit alone out of range is clipped off; the proposed figure stays", () => {
    const result = cardOfItem(plan({ runLimit: { currentUsd: 999_999, proposedUsd: 25 } }))!;
    expect(result.card.runLimit).toEqual({ proposedUsd: 25 });
    expect(result.omitted).toEqual(["runLimit.currentUsd"]);
  });

  it("a good run limit and good lines are untouched and nothing is omitted", () => {
    const result = cardOfItem(plan({ runLimit: { currentUsd: 5, proposedUsd: 25 }, notInPlan: ["Admin screen"] }))!;
    expect(result.card.runLimit).toEqual({ currentUsd: 5, proposedUsd: 25 });
    expect(result.card.notInPlan).toEqual(["Admin screen"]);
    expect(result.omitted).toEqual([]);
  });

  it("an optional member the targeted rules did not foresee is left out by the fallback, not the card", () => {
    // A Keep going figure above the card's bound is nothing a clip rule was written for: the member goes, the card stays and keeps its Approve.
    const spend = { kind: "approve_spend", subjectId: "spr1", taskId: TASK, revealMoney: true, project: "payments", title: "Keep going", createdAt: "2026-12-10T10:00:00.000Z", contentVersion: "v1", openPath: `/app/sessions/ses_${"a".repeat(20)}`, amountUsd: 5, scopeLabel: "this task", keepGoing: { moreUsd: 5_000_000 } } as unknown as DecisionItem;
    const result = cardOfItem(spend)!;
    expect(result.card).toBeDefined();
    expect(hasApprove(result.card)).toBe(true);
    expect(result.card.keepGoing).toBeUndefined();
    expect(result.omitted).toEqual(["next.costUsd", "keepGoing"]);
  });

  it("a card's expiry that is not a date is left out by the fallback, not the card", () => {
    const result = cardOfItem(plan({ expiresAt: "soon" }))!;
    expect(hasApprove(result.card)).toBe(true);
    expect(result.card.expiresAt).toBeUndefined();
    expect(result.omitted).toEqual(["expiresAt"]);
  });

  it("a cost or minutes figure beyond the card's bound is left out of the next line; the line and Approve stay", () => {
    // (a figure that large makes the card high risk, which opens the full page instead of approving in place: the card and its open action stay)
    const result = cardOfItem(plan({ cost: { lowUsd: 2_000_000, highUsd: 3_000_000, minutes: { low: 200_000, high: 300_000 } } }))!;
    expect(result.card.actions.length).toBeGreaterThan(0);
    expect(result.card.next.costUsd).toBeUndefined();
    expect(result.card.next.minutes).toBeUndefined();
    expect(result.omitted).toEqual(expect.arrayContaining(["next.costUsd", "next.minutes"]));
  });

  it("a plan feature that does not read is left out and counted", () => {
    const result = cardOfItem(plan({ planFeature: "not a feature" }))!;
    expect(result.card.planFeature).toBeUndefined();
    expect(hasApprove(result.card)).toBe(true);
    expect(result.omitted).toEqual(["planFeature"]);
  });

  it("a projection counts the omissions per card and logs each; a card that really cannot be built is still dropped and counted", () => {
    const projection = projectDecisionCards([plan({ notInPlan: ["​"], runLimit: { proposedUsd: 500_000 } }), plan({ subjectId: "plan2", openPath: "https://evil.example/x" })]);
    expect(projection.cards).toHaveLength(1);
    expect(projection.dropped).toBe(1);
    expect(projection.omitted).toEqual([{ cardId: "approve_plan:plan1", member: "runLimit" }, { cardId: "approve_plan:plan1", member: "notInPlan.entry" }]);
    const lines: Array<Record<string, unknown>> = [];
    logDecisionOmissions(projection, (line) => lines.push(line));
    const events = lines as Array<{ event: string; count?: number; member?: string }>;
    expect(events.map((entry) => entry.event)).toEqual(["decision_cards.items_dropped", "decision_cards.member_omitted", "decision_cards.member_omitted", "decision_cards.members_omitted_total"]);
    expect(events[0]?.count).toBe(1);
    expect(events[3]?.count).toBe(2);
    // The log names members, never their text.
    expect(JSON.stringify(lines)).not.toContain("Retry failed payments");
    // Without a logger nothing is written and nothing throws.
    expect(() => logDecisionOmissions(projection)).not.toThrow();
  });

  it("logging never throws", () => {
    expect(() => logDecisionOmissions({ dropped: 1, omitted: [] }, () => { throw new Error("sink down"); })).not.toThrow();
  });
});
