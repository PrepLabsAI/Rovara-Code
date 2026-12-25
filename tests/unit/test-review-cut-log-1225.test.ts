// OP-CUT 1225: the one line a first cut answer writes: how many requirements were stopped and how many are asked again, fixed words and numbers, written after the keep, once per cut (the second ask's cut, a refused write, a whole
// answer: none).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { PASSED, passAll, taskId, world } from "../support/cut-world-1225.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

const ENTRY_1 = JSON.stringify({ id: "1", ...PASSED });
// One entry whole, the next cut in the middle, the third not begun: stopped 1 (the cut one), asked again 2.
const GOOD_START = `{"answers":[${ENTRY_1},{"id":"2","checks":{"pass":true,"reason":"asserts`;
const WITH_NO = `{"answers":[${JSON.stringify({ id: "1", ...PASSED, checks: { pass: false, reason: "does not assert" } })},`;
const cutLines = (logs: object[]) => logs.filter((entry) => (entry as { event?: unknown }).event === "test_review.cut") as Array<Record<string, unknown>>;
async function pass(w: ReturnType<typeof world>): Promise<void> { const done = w.review(); await vi.advanceTimersByTimeAsync(500); await done; w.advance(61_000); }

describe("the line a first cut writes", () => {
  // Kills: no line, a line with the text of the answer, a line per requirement, counts that are not the keep's.
  it("one line with the two counts and nothing else, and not a word of the cut text", async () => {
    const logs: object[] = [];
    const w = world((prompt, call) => { if (call === 0) throw new TierReviewAnswerCut(GOOD_START); return passAll(prompt); }, 3, 1, logs);
    await pass(w);
    const lines = cutLines(logs);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: "test_review.cut", taskId, stopped: 1, askAgain: 2 });
    expect(Object.keys(lines[0]!).filter((key) => !["component", "company", "companyId", "at", "level", "ts", "time"].includes(key)).sort()).toEqual(["askAgain", "event", "stopped", "taskId"]);
    expect(JSON.stringify(logs)).not.toContain("asserts");
  });

  // Kills: counting a stopped requirement as asked again (and the other way).
  it("a visible no in a complete entry stops the requirement it shows and the rest are asked again", async () => {
    const logs: object[] = [];
    const w = world((prompt, call) => { if (call === 0) throw new TierReviewAnswerCut(WITH_NO); return passAll(prompt); }, 3, 1, logs);
    await pass(w);
    expect(cutLines(logs)).toHaveLength(1);
    expect(cutLines(logs)[0]).toMatchObject({ stopped: 1, askAgain: 2 });
  });

  // Kills: a line for the second ask's cut, the same cut counted twice.
  it("the second ask's cut writes none: the line is for the first cut only", async () => {
    const logs: object[] = [];
    const w = world(() => { throw new TierReviewAnswerCut(GOOD_START); }, 3, 1, logs);
    await pass(w); await pass(w); await pass(w);
    expect(cutLines(logs)).toHaveLength(1);
    expect(cutLines(logs)[0]).toMatchObject({ stopped: 1, askAgain: 2 });
  });

  // Kills: a whole answer writing a line.
  it("a whole answer writes none", async () => {
    const logs: object[] = [];
    const w = world((prompt) => passAll(prompt), 3, 1, logs);
    await pass(w);
    expect(cutLines(logs)).toEqual([]);
  });

  // Kills: the line written before the keep (or when the keep is refused): a taken-over claim writes nothing and says nothing; the asker that holds the claim says it once.
  it("none when the write is refused (the claim was taken over)", async () => {
    const logs: object[] = [];
    const w = world((_prompt, call) => { if (call === 0) throw new TierReviewAnswerCut(GOOD_START); return passAll(_prompt); }, 3, 1, logs);
    const store = w.store as unknown as { transact: (items: ReadonlyArray<{ kind: string; key: never }>) => Promise<unknown> };
    const real = store.transact.bind(w.store); let refused = false;
    store.transact = async (items) => { if (!refused && items.some((item) => item.kind === "check")) { refused = true; return { applied: false, reason: "condition_failed", failed: [1] }; } return await real(items); };
    await pass(w);
    expect(refused).toBe(true);
    expect(cutLines(logs)).toEqual([]);
  });
});
