// OP-MUSTFIX 1225, part 2: what a plan check's answer plainly says when its block cannot be read (`visiblePlanVerdict`). The worker asks once more when the block does not read; a `revise` that was visible must never be replaced by an `ok`
// from the second answer (the real worker run is tests/integration/rovara-code-plan-critic.test.ts; the broker's side is tests/unit/core-e2e-application-planning.test.ts).
import { describe, expect, it } from "vitest";
import { PLAN_CRITIQUE_INFO_STRING, readPlanCritique, visiblePlanVerdict } from "@agentx/contracts";
import { settlePlanCritique } from "../../packages/worker/src/plan-critic.js";

const block = (body: string, close = true) => `Words first.\n\n\`\`\`${PLAN_CRITIQUE_INFO_STRING}\n${body}${close ? "\n```\n" : ""}`;
const OK = block(JSON.stringify({ verdict: "ok", points: [] }));
const REVISE = block(JSON.stringify({ verdict: "revise", points: [{ id: "p1", severity: "blocking", text: "No limit." }] }));

describe("visiblePlanVerdict", () => {
  it("reads the verdict of a block that cannot be read: a trailing comma, a cut list, an unclosed fence, a missing closing brace", () => {
    expect(visiblePlanVerdict(block("{\"verdict\": \"revise\", \"points\": [{\"id\": \"p1\", \"severity\": \"blocking\", \"text\": \"x\"},]}"))).toBe("revise");
    expect(visiblePlanVerdict(block("{\"verdict\": \"revise\", \"points\": [{\"id\": \"p1\", \"severity\": \"blocking\", \"text\": \"No lim", false))).toBe("revise");
    expect(visiblePlanVerdict(block("{\"points\": [], \"verdict\": \"ok\"", false))).toBe("ok");
    expect(visiblePlanVerdict(block("{\n  \"verdict\" :\n \"revise\"\n", true))).toBe("revise");
    expect(readPlanCritique(block("{\"verdict\": \"revise\", \"points\": [},")).ok).toBe(false);
  });
  it("reads a block that does read the same way (so it is only ever consulted for one that does not)", () => {
    expect(visiblePlanVerdict(OK)).toBe("ok");
    expect(visiblePlanVerdict(REVISE)).toBe("revise");
  });
  it("only the block's own top-level verdict: a verdict quoted in a point's text, in words before the block, or inside a nested object says nothing", () => {
    expect(visiblePlanVerdict(block("{\"verdict\": \"ok\", \"points\": [{\"id\": \"p1\", \"severity\": \"note\", \"text\": \"the author wrote \\\"verdict\\\": \\\"revise\\\" here\"},"))).toBe("ok");
    expect(visiblePlanVerdict(`I would say "verdict": "revise" if it were bad.\n\n\`\`\`${PLAN_CRITIQUE_INFO_STRING}\n{"points": [`)).toBeUndefined();
    expect(visiblePlanVerdict(block("{\"points\": [{\"verdict\": \"revise\"}], \"note\": {\"verdict\": \"revise\"}"))).toBeUndefined();
    expect(visiblePlanVerdict("no block here, verdict revise")).toBeUndefined();
    expect(visiblePlanVerdict(block("{\"verdict\": \"rev", false))).toBeUndefined();
  });
  it("a revise beside an ok in the same object is a revise; the last block is the one read", () => {
    expect(visiblePlanVerdict(block("{\"verdict\": \"ok\", \"verdict\": \"revise\""))).toBe("revise");
    expect(visiblePlanVerdict(`${REVISE}\n${OK}`)).toBe("ok");
  });
});

describe("settlePlanCritique never replaces a visible revise with an ok", () => {
  const broken = block("{\"verdict\": \"revise\", \"points\": [{\"id\": \"p1\", \"severity\": \"blocking\", \"text\": \"x\"},]}");
  const settle = async (first: string | undefined, second: string | undefined) => {
    let retried = 0; let asked = 0;
    const out = await settlePlanCritique(first, async () => { asked += 1; return second; }, async () => { retried += 1; });
    return { out, retried, asked };
  };
  it("a first answer that visibly said revise and a second that reads ok: the first is uploaded (the broker cannot read it: not checked)", async () => {
    const result = await settle(broken, OK);
    expect(result).toEqual({ out: broken.trim(), retried: 1, asked: 1 });
    expect(readPlanCritique(result.out ?? "").ok, "never an ok").toBe(false);
  });
  it("a second answer that says revise (read or not) is the one uploaded; one that says nothing at all or is empty leaves the first", async () => {
    expect((await settle(broken, REVISE)).out).toBe(REVISE.trim());
    const alsoBroken = block("{\"verdict\": \"revise\", \"points\": [");
    expect((await settle(broken, alsoBroken)).out).toBe(alsoBroken.trim());
    expect((await settle(broken, "Still fine.")).out).toBe(broken.trim());
    expect((await settle(broken, undefined)).out).toBe(broken.trim());
    expect((await settle(broken, "   ")).out).toBe(broken.trim());
  });
  it("nothing changes for an answer that did not say revise: the second answer is uploaded whatever it is; a readable first answer is never asked again", async () => {
    expect((await settle("Looks good. Approved.", OK)).out).toBe(OK.trim());
    expect((await settle(block("{\"verdict\": \"ok\", \"points\": ["), REVISE)).out).toBe(REVISE.trim());
    expect((await settle(undefined, OK)).out).toBe(OK.trim());
    expect(await settle(OK, REVISE)).toEqual({ out: OK.trim(), retried: 0, asked: 0 });
    expect(await settle(REVISE, OK)).toEqual({ out: REVISE.trim(), retried: 0, asked: 0 });
  });
});
