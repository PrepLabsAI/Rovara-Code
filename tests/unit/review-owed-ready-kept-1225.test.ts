// OP-REPOS 1225: a Ready that could have been shown is never taken back, whatever the checks recorded late, the pass being down for any stretch, or the checks being rerun again and again do. Every schedule below is run over the same
// two page-proved shapes (the kind review owed on a detail no test carries; the same with a check that also names it), read every 20 minutes for 8 hours: once the card reads Ready it reads Ready from then on, and no kind review is
// asked for checks recorded after the earlier clock ended.
import { describe, expect, it } from "vitest";
import { withReviewsOwed } from "../../packages/broker/src/core/proof/review-owed.js";
import { TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { kindsOf, P, world, type Reply, type Shape, type World } from "../support/review-owed-world-1225.js";
import { keepTask } from "../support/review-owed-stored-1225.js";

const MINUTE = 60_000;
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }));
type Verification = { candidateDigest: string; recordedAt: string };
const SHAPE: Shape = { checks: 1, tree: "flat", tag: "detail", page: true, detailTested: false };

async function shapeWorld(named: boolean): Promise<World> {
  const w = await world(asBehaviour, { shape: SHAPE });
  if (!named) w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  await keepTask(w);
  return w;
}

const FIRST_RECORD = [10 * MINUTE, TEST_REVIEW_GIVE_UP_MS - MINUTE, TEST_REVIEW_GIVE_UP_MS + MINUTE, TEST_REVIEW_HOLD_MS - MINUTE, TEST_REVIEW_HOLD_MS + MINUTE, TEST_REVIEW_HOLD_MS + 60 * MINUTE, 5 * 60 * MINUTE];
const SECOND_RECORD = [undefined, 90 * MINUTE, 180 * MINUTE] as const;
const PASS = ["every 10 minutes", "never", "down until the late checks, then every 10 minutes"] as const;

describe("a Ready that could have been shown is never taken back", () => {
  for (const named of [false, true]) {
    it(`${named ? "a check also names the requirement" : "no check names it"}: every schedule of late checks, a pass that is down, and reruns`, async () => {
      const withdrawn: string[] = [];
      let readyEver = 0;
      for (const first of FIRST_RECORD) for (const second of SECOND_RECORD) for (const pass of PASS) {
        const w = await shapeWorld(named);
        const workflow = w.task.workflow as unknown as { verification: Verification };
        const full = { ...workflow.verification };
        workflow.verification = { ...full, candidateDigest: "d".repeat(64) };
        const record = (): void => { workflow.verification = { ...full, recordedAt: new Date(w.now()).toISOString() }; };
        const t0 = w.now();
        const recordAt = new Set([first, ...(second === undefined ? [] : [first + second])]);
        const times = [...new Set([...Array.from({ length: 25 }, (_unused, index) => index * 20 * MINUTE), ...recordAt])].sort((left, right) => left - right);
        let shown = false;
        let recorded = false;
        for (const at of times) {
          w.advance(at - (w.now() - t0));
          if (recordAt.has(at)) { record(); recorded = true; }
          const ready = (await w.surfaces()).ready === true;
          if (shown && !ready) withdrawn.push(`record ${String(first / MINUTE)} min, rerun ${String(second === undefined ? "none" : second / MINUTE)}, pass ${pass}, at ${String(at / MINUTE)} min`);
          shown ||= ready;
          if (pass === "every 10 minutes" || (pass !== "never" && recorded)) { await w.pass(); await w.pass(); }
        }
        expect(w.calls.kind <= 1, "the kind review is asked at most once for the code").toBe(true);
        if (shown) readyEver += 1;
      }
      expect(withdrawn).toEqual([]);
      expect(readyEver, "the schedules do reach a Ready (the property is not empty)").toBeGreaterThan(0);
    }, 300_000);
  }
});


describe("the hold for reviews owed after the earlier clock ended", () => {
  const plan = { claims: [{ id: "1", text: "a", children: [{ id: "1.1", text: "b" }, { id: "1.2", text: "c" }] }] } as never;
  const table = { rows: [{ claimId: "1", result: "proven" }, { claimId: "1.1", result: "proven" }, { claimId: "1.2", result: "passed" }] } as never;
  const held = (keepsProven: boolean) => (withReviewsOwed(table, plan, ["1.1", "1.2"], keepsProven) as unknown as { rows: Array<{ claimId: string; ruleVerdict?: { reason: string } }> }).rows.filter((row) => row.ruleVerdict?.reason === "review_not_asked").map((row) => row.claimId);
  // Kills: a requirement that reads Proven (and the ones above it) held for a review owed to the late checks.
  it("a row that reads Proven is not held for them (nor is a row above it for it alone); a row that does not is held as always", () => {
    expect(held(false)).toEqual(["1", "1.1", "1.2"]);
    // 1.1 reads Proven and is not held; 1.2 does not and is, and so is the Proven row above it (its Proven rests on 1.2).
    expect(held(true)).toEqual(["1", "1.2"]);
  });
  it("nothing left to hold: the very same table", () => {
    expect(withReviewsOwed(table, plan, ["1.1"], true)).toBe(table);
  });
});
