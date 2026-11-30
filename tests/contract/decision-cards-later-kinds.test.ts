// ASK slice 1, the skew rule: a client built before a card kind existed must still read the list. One card it cannot place used to fail the WHOLE `GET /v1/app/decisions` read (the card id pattern named the kinds), so Home
// showed an error whenever Code added a kind. Now the reader places the card as `kind: "unknown"`, and Code lists a later kind only for a client that names it (`?also=`, see tests/unit/decision-routes.test.ts).
import { describe, expect, it } from "vitest";
import { DECISION_KINDS, DECISION_KINDS_LATER, DecisionCardReaderSchema, DecisionCardSchema, DecisionCardsViewReaderSchema } from "@agentx/contracts";

const card = (kind: string, id = `${kind}:abc123`) => ({
  id, kind, project: "payments", title: "t", question: "q", recommended: { action: "open", why: "w" }, next: { text: "n" }, evidence: [], risk: "low", riskReasons: [],
  friction: { expandEvidenceFirst: false, secondPerson: false }, actions: [{ kind: "open", label: "Open", href: "/app/projects/payments", method: "GET" }], rejectReasons: [], status: "pending", createdAt: "2026-11-30T00:00:00.000Z",
});

describe("card kinds added later", () => {
  it("a list with a card of a kind the reader does not know still reads, and the unknown card reads as `unknown`", () => {
    const view = DecisionCardsViewReaderSchema.parse({ cards: [card("approve_plan"), card("kind_from_the_future")], total: 2, tabs: {}, details: {}, digests: {} });
    expect(view.cards.map((entry) => entry.kind)).toEqual(["approve_plan", "unknown"]);
    expect(DecisionCardReaderSchema.safeParse(card("kind_from_the_future")).success).toBe(true);
  });
  it("the server's own schema still refuses a card whose id does not start with its kind, or whose kind it does not know", () => {
    expect(DecisionCardSchema.safeParse(card("approve_plan", "merge:abc")).success).toBe(false);
    expect(DecisionCardSchema.safeParse(card("kind_from_the_future")).success).toBe(false);
    expect(DecisionCardSchema.safeParse(card("setup_ask")).success).toBe(true);
  });
  it("every later kind is a real kind, and a bad id is still refused", () => {
    for (const kind of DECISION_KINDS_LATER) expect(DECISION_KINDS).toContain(kind);
    expect(DecisionCardReaderSchema.safeParse(card("approve_plan", "Approve Plan:abc")).success).toBe(false);
    expect(DecisionCardReaderSchema.safeParse(card("approve_plan", "approve_plan:has space")).success).toBe(false);
  });
});
