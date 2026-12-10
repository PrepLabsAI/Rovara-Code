// The plan check's open points reach the plan card in plain words: text, severity and the claim each is about, as an optional card member and as lines under "Why this needs a look".
import { describe, expect, it } from "vitest";
import { DecisionCardSchema, DecisionCardReaderSchema, type PlanDocument, type WorkflowCritique } from "@agentx/contracts";
import { projectDecisionCards, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import { planCheckPointLine, planCheckPointsOf } from "../../packages/broker/src/core/decisions/plan-points.js";

const MODEL = { provider: "anthropic", modelId: "m", company: "anthropic" } as const;
const point = (id: string, severity: "blocking" | "note", text: string, claimId?: string) => ({ id, severity, text, ...(claimId === undefined ? {} : { claimId }) });
const critique = (points: ReturnType<typeof point>[], extra: Partial<WorkflowCritique> = {}): WorkflowCritique =>
  ({ status: "done", critiques: [{ verdict: "revise", points, model: MODEL }], revisions: 0, ...extra });
const plan = { claims: [{ id: "1", text: "README ends with the new line", children: [{ id: "1.1", text: "Nothing else changes" }] }] } as unknown as PlanDocument;

describe("planCheckPointsOf", () => {
  it("lists blocking points first, with the claim's own words", () => {
    const points = planCheckPointsOf(critique([point("p1", "note", "Say why."), point("p2", "blocking", "No runnable command for this claim.", "1.1")]), plan);
    expect(points).toEqual([
      { text: "No runnable command for this claim.", severity: "blocking", claimId: "1.1", claim: "Nothing else changes" },
      { text: "Say why.", severity: "note" },
    ]);
  });
  it("leaves off a claim the plan does not have, and says nothing for no check or a check of an earlier version", () => {
    expect(planCheckPointsOf(critique([point("p1", "blocking", "Wrong.", "9")]), plan)).toEqual([{ text: "Wrong.", severity: "blocking" }]);
    expect(planCheckPointsOf(undefined, plan)).toEqual([]);
    // revised once after the check and not checked again: its points are about an earlier version
    expect(planCheckPointsOf(critique([point("p1", "blocking", "Wrong.")], { revisions: 1 }), plan)).toEqual([]);
  });
  it("keeps at most six and says each as one plain line", () => {
    const many = Array.from({ length: 10 }, (_, index) => point(`p${index}`, "blocking", `Problem ${index}`, "1"));
    expect(planCheckPointsOf(critique(many), plan)).toHaveLength(6);
    expect(planCheckPointLine({ text: "No runnable command.", severity: "blocking", claimId: "1", claim: "README ends with the new line" })).toBe("Problem: No runnable command. (claim 1: README ends with the new line)");
    expect(planCheckPointLine({ text: "Say why.", severity: "note" })).toBe("Note: Say why.");
  });
});

const item = (extra: Partial<Extract<DecisionItem, { kind: "approve_plan" }>> = {}): DecisionItem => ({
  subjectId: "plan1", taskId: "11111111-1111-4111-8111-111111111111", revealMoney: true, project: "payments", title: "Append a line", createdAt: "2026-12-03T10:00:00.000Z", openPath: "/app/tasks/plan1", contentVersion: "v1",
  kind: "approve_plan", path: "quick", files: ["README.md"], claims: 1, untestedClaims: 0, planProblems: 1, ...extra,
});

describe("the plan card", () => {
  const points = [{ text: "No runnable command for this claim.", severity: "blocking" as const, claimId: "1", claim: "README ends with the new line" }];
  it("carries the points as an optional member and as lines under Why this needs a look", () => {
    const projection = projectDecisionCards([item({ planPoints: points })]);
    const card = projection.cards[0]!;
    expect(DecisionCardSchema.safeParse(card).success).toBe(true);
    expect(card.planPoints).toEqual(points);
    const why = projection.details[card.id]!.find((group) => group.title === "Why this needs a look")!;
    expect(why.lines).toContain("Problem: No runnable command for this claim. (claim 1: README ends with the new line)");
  });
  it("has no member when the check left nothing, so an unchanged card is unchanged", () => {
    const card = projectDecisionCards([item({ planProblems: undefined })]).cards[0]!;
    expect(card).not.toHaveProperty("planPoints");
  });
  it("is read by an older reader that does not know the member, and is refused on any other kind", () => {
    const card = projectDecisionCards([item({ planPoints: points })]).cards[0]!;
    const { planPoints: _dropped, ...older } = card;
    void _dropped;
    expect(DecisionCardSchema.safeParse(older).success).toBe(true);
    expect(DecisionCardReaderSchema.safeParse(card).success).toBe(true);
    expect(DecisionCardSchema.safeParse({ ...card, kind: "approve_requirements", id: "approve_requirements:plan1" }).success).toBe(false);
  });
  it("changes the card's digest when the points change, so a person approves the points they saw", () => {
    const first = projectDecisionCards([item({ planPoints: points })]);
    const second = projectDecisionCards([item({ planPoints: [{ ...points[0]!, text: "A different problem." }] })]);
    expect(first.digests[first.cards[0]!.id]).not.toBe(second.digests[second.cards[0]!.id]);
  });
});

describe("the plan card's who-may-approve member", () => {
  it("is on the card JSON with viewerMay, for a viewer who may and one who may not, and absent for any approver", () => {
    const may = projectDecisionCards([item({ needsAdmin: { viewerMay: true } })]).cards[0]!;
    const mayNot = projectDecisionCards([item({ needsAdmin: { viewerMay: false } })]).cards[0]!;
    expect(may.needsAdmin).toEqual({ viewerMay: true });
    expect(mayNot.needsAdmin).toEqual({ viewerMay: false });
    expect(DecisionCardSchema.safeParse(may).success).toBe(true);
    expect(DecisionCardSchema.safeParse(mayNot).success).toBe(true);
    expect(projectDecisionCards([item()]).cards[0]).not.toHaveProperty("needsAdmin");
  });
  it("is read by an older reader that does not know it, and is refused on another kind", () => {
    const card = projectDecisionCards([item({ needsAdmin: { viewerMay: false } })]).cards[0]!;
    expect(DecisionCardReaderSchema.safeParse(card).success).toBe(true);
    expect(DecisionCardSchema.safeParse({ ...card, kind: "approve_requirements", id: "approve_requirements:plan1" }).success).toBe(false);
  });
});

describe("a plan card is never lost to its points", () => {
  const sentenceOfWords = (count: number): string => Array.from({ length: count }, (_, index) => `word${String(index)}`).join(" ");
  const doubtedEntry = (text: string) => ({ checkId: "proposed-1", label: "README names the packages folder", text });
  const doubtPoint = { id: "p1", severity: "blocking" as const, text: "The check may pass whatever the file says.", checkId: "proposed-1" };
  const approveOf = (projection: ReturnType<typeof projectDecisionCards>) => projection.cards.find((card) => card.kind === "approve_plan")!;

  it("a 500-character doubt is cut inside the one sentence, so the point fits the card and the plan keeps its Approve button", () => {
    const longDoubt = sentenceOfWords(100).slice(0, 500);
    expect(longDoubt).toHaveLength(500);
    const points = planCheckPointsOf(critique([doubtPoint]), plan, { doubted: [doubtedEntry(longDoubt)] });
    expect(points).toHaveLength(1);
    expect([...points[0]!.text].length).toBeLessThanOrEqual(300);
    // The frame reads in full, and the full words are kept behind details.
    expect(points[0]!.text).toContain("It still runs, but it does not count as proof unless you trust it.");
    expect(points[0]!.details).toBe(longDoubt);
    const projection = projectDecisionCards([item({ planPoints: points })]);
    expect(projection.dropped).toBe(0);
    const card = approveOf(projection);
    expect(DecisionCardSchema.safeParse(card).success).toBe(true);
    expect(card.actions.some((action) => action.kind === "approve")).toBe(true);
    expect([...card.planPoints![0]!.text].length).toBeLessThanOrEqual(300);
  });
  it("a trusted doubt with a long label and a 500-character doubt fits too", () => {
    const entry = { checkId: "proposed-1", label: "L".repeat(80), text: sentenceOfWords(100).slice(0, 500) };
    const points = planCheckPointsOf(critique([doubtPoint]), plan, { doubted: [entry], trustedDoubtedIds: ["proposed-1"] });
    expect([...points[0]!.text].length).toBeLessThanOrEqual(300);
    expect(points[0]!.text).toContain("You trusted this check, so it counts as proof.");
  });
  it("a short doubt is said in full with nothing behind details, as before", () => {
    const points = planCheckPointsOf(critique([doubtPoint]), plan, { doubted: [doubtedEntry("The END block overrides the exit status.")] });
    expect(points[0]!.text).toContain("The END block overrides the exit status.");
    expect(points[0]!).not.toHaveProperty("details");
  });
  it("one point over the card's limits is clipped, one that cannot be read is dropped, and the card and its Approve button stay", () => {
    const tooLong = { text: sentenceOfWords(200), severity: "blocking" as const };
    const fine = { text: "No runnable command for this claim.", severity: "note" as const };
    const unreadable = { text: "\u0000\u0001", severity: "blocking" as const };
    const projection = projectDecisionCards([item({ planPoints: [tooLong, unreadable, fine] })]);
    expect(projection.dropped).toBe(0);
    const card = approveOf(projection);
    expect(DecisionCardSchema.safeParse(card).success).toBe(true);
    expect(card.actions.some((action) => action.kind === "approve")).toBe(true);
    expect(card.planPoints).toHaveLength(2);
    expect([...card.planPoints![0]!.text].length).toBeLessThanOrEqual(300);
    expect(card.planPoints![1]).toEqual(fine);
  });
  it("a bad claim id is left off the point, not the card", () => {
    const projection = projectDecisionCards([item({ planPoints: [{ text: "Wrong.", severity: "blocking", claimId: "not a claim id", claim: "A claim" }] })]);
    const card = approveOf(projection);
    expect(card.planPoints).toEqual([{ text: "Wrong.", severity: "blocking" }]);
  });
});
