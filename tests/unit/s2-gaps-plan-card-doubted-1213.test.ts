// S2 gap 2 (1213): the plan check asked for a revision of Rovara's own check, and the plan card said "No blocking problems, 4 notes".
// Why: after the LAST check, a blocking point about one of Rovara's own proposed checks is kept as a NOTE and the check is recorded as doubted (`own-check-points.ts`, owner rule: a working check is never dropped, it runs and counts as proof only
// if a person trusts it). The card read the stored notes only. It now says each doubted check in the doubt's own sentence and counts it apart, so "No blocking problems" is never printed over a check the plan check wanted revised.
// Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { planCheckOf, planCheckVerdictOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { ownCheckOutcome, doubtedChecksOf } from "../../packages/broker/src/core/plan/own-check-points.js";
import { PlanCardViewSchema } from "@agentx/contracts";

const proposed = [
  { id: "proposed-1", label: "Health works with no startup", command: { cwd: "repo/app", executable: "pytest", args: ["-q"], timeoutSeconds: 30 } },
  { id: "proposed-2", label: "Health 405 on POST", command: { cwd: "repo/app", executable: "pytest", args: ["-q"], timeoutSeconds: 30 } },
];
const BLOCKING = [
  { id: "p1", severity: "blocking" as const, text: "TestClient(app) without a context manager skips the lifespan, so claims 1 and 1.1 are not proved: move them to the startup check.", claimId: "1.1", checkId: "proposed-1" },
  { id: "p2", severity: "blocking" as const, text: "The request also says unreachable: add a test with an unreachable DSN.", claimId: "1", checkId: "proposed-1" },
  { id: "p3", severity: "note" as const, text: "Consider naming the status code in claim 2." },
];
const base = () => ({ path: "QUICK", reviewPhase: "IMPLEMENTATION_PLAN", stage: "PLAN_REVIEW", state: "WAITING", revision: 3, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed } }) as never;

/** The workflow as the engine records it after the last check: the critic's blocking points about its own check are notes, the check is doubted. */
function afterLastCheck(points: typeof BLOCKING) {
  const workflow = base() as unknown as Record<string, unknown>;
  const settled = ownCheckOutcome({ ...workflow, critique: { revisions: 1 } } as never, { points, verdict: "revise" });
  const doubted = doubtedChecksOf({ ...workflow, critique: { revisions: 1 } } as never, points);
  return { ...workflow, checkPolicy: { ...(workflow["checkPolicy"] as object), doubted }, critique: { status: "done", revisions: 1, critiques: [{ verdict: "ok", points: settled.points, model: { provider: "p", modelId: "m", company: "other" } }, { verdict: settled.verdict, points: settled.points, model: { provider: "p", modelId: "m", company: "other" } }] } } as never;
}

describe("a check the plan check wanted revised is not 'No blocking problems'", () => {
  // Kills: the card counting the stored notes only and printing "No blocking problems, 3 notes" (the beta card).
  it("the one-line result names the doubted check and says it counts as proof only if trusted", () => {
    const check = planCheckOf(afterLastCheck(BLOCKING))!;
    expect(check.verdict).not.toMatch(/No blocking problems/u);
    expect(check.verdict).toBe("1 doubted check (it runs, but counts as proof only if you trust it), and 1 other note."); // The second point is about the same check: it is a doubt of it too, not an "other note".
    expect(check.verdict!.length).toBeLessThanOrEqual(120);
  });

  // Kills: the doubted point shown as a plain note (the reader cannot tell it from advice).
  it("the doubted point is said in the doubt's own sentence, and the other notes stay plain", () => {
    const { lines } = planCheckOf(afterLastCheck(BLOCKING))!;
    expect(lines[0]).toEqual({ blocking: false, text: expect.stringContaining("The plan check doubted the check \"Health works with no startup\"") as string });
    expect(lines[0]!.text).toContain("does not count as proof unless you trust it");
    expect(lines[0]!.text.length).toBeLessThanOrEqual(200);
    expect(lines.at(-1)).toEqual({ blocking: false, text: "Consider naming the status code in claim 2." });
    expect(lines.every((line) => !line.blocking)).toBe(true);
  });

  // Kills: the card's lines breaking the card's own schema (200 characters, one plain line).
  it("every line and the verdict fit the card's own schema", () => {
    const check = planCheckOf(afterLastCheck(BLOCKING))!;
    expect(PlanCardViewSchema.shape.planCheck.safeParse(check).success).toBe(true);
  });

  // Kills: the change reaching a check with no doubt: the old words stay for notes only.
  it("a check with only notes still says 'No blocking problems, 2 notes', and one with a blocking point is unchanged", () => {
    expect(planCheckVerdictOf([{ blocking: false }, { blocking: false }])).toBe("No blocking problems, 2 notes.");
    expect(planCheckVerdictOf([{ blocking: true }, { blocking: false }])).toBe("1 blocking problem found, and 1 note.");
    expect(planCheckVerdictOf([{ blocking: true }, { blocking: false }], 1)).toBe("1 blocking problem found, and 1 note.");
  });

  // Kills: a doubted check that a person already trusted still counted as doubted.
  it("a doubted check the person trusted is said as trusted and is not counted as doubted", () => {
    const workflow = afterLastCheck(BLOCKING) as unknown as { checkPolicy: Record<string, unknown> };
    const trusted = { ...workflow, checkPolicy: { ...workflow.checkPolicy, trustedDoubtedIds: ["proposed-1"] } } as never;
    const check = planCheckOf(trusted)!;
    expect(check.lines[0]!.text).toContain("You trusted this check, so it counts as proof.");
    expect(check.verdict).toBe("No blocking problems, 3 notes.");
  });

  // Kills: two doubts on two checks counted as one (the plural wording).
  it("two doubted checks are counted as two", () => {
    const points = [{ ...BLOCKING[0]! }, { id: "p4", severity: "blocking" as const, text: "The POST check proves nothing about 405.", claimId: "2", checkId: "proposed-2" }] as typeof BLOCKING;
    expect(planCheckOf(afterLastCheck(points))!.verdict).toBe("2 doubted checks (they run, but count as proof only if you trust them).");
  });
});
