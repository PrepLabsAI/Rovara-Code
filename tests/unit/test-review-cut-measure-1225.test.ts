// OP-CUT 1225: the measurement against mainline. Mainline asks again for EVERY cut answer (OP-FIVE); the cut-start rule asks again only for a requirement whose COMPLETE entry the normal reader reads as one that counts, or that has no entry begun yet (the entry cut in the middle is stopped). The same 400 scripted cases (1 to 5
// requirements, natural reasons, the answer cut at a random character, compact or pretty, id first or last, fenced or not; half of them cut anywhere, half in the last 40% of the answer) were run on mainline and are pinned in `whole-cut-measure-mainline-1225.json` (per case: which requirements ended Proven,
// and how many calls were made). Here the same cases run on this branch, and the sums are pinned EXACTLY: better, worse, the same, what ended Proven after a visible no (mainline: some; here: none) and the calls.
//   Two kinds of second answer: "honest" (the reviewer says what it said before: a no stays a no) and "reroll" (the second answer passes everything: what a no that is bought again until it passes looks like).
// Record on a mainline checkout: `CUT_MEASURE_RECORD=<path> npx vitest run tests/unit/test-review-cut-measure-1225.test.ts` (the pins are then not checked).
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { promptRequirements } from "../support/test-review-replies.js";
import { build, type EntrySpec } from "../support/cut-replies-1225.js";
import { PASSED, reply, world } from "../support/cut-world-1225.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

const FIXTURE = new URL("../fixtures/whole-cut-measure-mainline-1225.json", import.meta.url);
const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const REASONS = [
  "the test asserts the stored text, and the old code does not have the function; nothing is mocked",
  "it calls the new function and checks what it returned",
  "the assertion does not depend on a mock, so a no-op version would fail it",
  "no skipped test; the call is real",
];
const NAMES = ["checks", "failsForRightReason", "real"] as const;
interface Case { count: number; specs: EntrySpec[]; style: { pretty: boolean; idLast: boolean; fence: boolean }; cut: number; again: "honest" | "reroll"; where: "anywhere" | "late" }
const CASES = 400;
function cases(): Case[] {
  return Array.from({ length: CASES }, (_unused, index) => {
    const r = rng((index + 1) * 7919 + 3); r(); r();
    const count = 1 + Math.floor(r() * 5);
    const specs: EntrySpec[] = Array.from({ length: count }, (_u, i) => {
      const roll = r();
      const reason = REASONS[Math.floor(r() * REASONS.length)]!;
      if (roll < 0.6) return { id: String(i + 1), reason };
      const q = Math.floor(r() * 3);
      return { id: String(i + 1), reason, passes: [0, 1, 2].map((k) => k !== q) as unknown as [boolean, boolean, boolean] };
    });
    const style = { pretty: r() < 0.5, idLast: r() < 0.3, fence: r() < 0.3 };
    // "anywhere": the cut can fall at any character. "late": in the last 40% of the answer (a long answer that reaches its limit near the end, the usual cut).
    const late = index % 4 >= 2;
    return { count, specs, style, cut: late ? 0.6 + 0.4 * r() : r(), again: index % 2 === 0 ? "honest" : "reroll", where: late ? "late" : "anywhere" };
  });
}
/** What an honest reviewer says to a requirement: its spec, whole. */
const honest = (spec: EntrySpec) => ({ id: spec.id, ...Object.fromEntries(NAMES.map((name, q) => [name, { pass: (spec.passes ?? [true, true, true])[q] === true, reason: spec.reason ?? "ok" }])), members: [], conditions: [] });

interface Row { proven: string[]; calls: number; visibleNo: string[] }
async function run(c: Case): Promise<Row> {
  const built = build(c.specs, c.style);
  const cutAt = Math.floor(c.cut * (built.text.length + 1));
  const visible = built.text.slice(0, cutAt);
  const w = world((prompt, call) => {
    if (call === 0) throw new TierReviewAnswerCut(visible);
    const asked = promptRequirements(prompt).map((requirement) => requirement.id);
    return c.again === "reroll" ? reply(asked.map((id) => ({ id, ...PASSED }))) : reply(asked.map((id) => honest(c.specs.find((spec) => spec.id === id)!)));
  }, c.count, 1);
  for (let round = 0; round < 4; round += 1) { const done = w.review(); await vi.advanceTimersByTimeAsync(500); await done; w.advance(61_000); }
  const results = await w.results();
  // A visible no: a question's `pass` that is false, written out whole inside the cut text.
  const visibleNo = built.ids.filter((id) => built.entries[id]!.decides.some((d) => !d.good && d.end <= cutAt));
  return { proven: built.ids.filter((id) => results[id] === "proven"), calls: w.prompts.length, visibleNo };
}

describe("the cut-start rule against mainline, 400 scripted cases", () => {
  it("the sums against mainline are pinned exactly", async () => {
    const cs = cases();
    const mine: Row[] = [];
    for (const c of cs) mine.push(await run(c));
    const record = process.env["CUT_MEASURE_RECORD"];
    if (record !== undefined) { writeFileSync(record, `${JSON.stringify(mine)}\n`); return; }
    const main = JSON.parse(readFileSync(FIXTURE, "utf8")) as Row[];
    // Per kind of case ("<where the cut falls>/<second answer>"): the cases, Proven on mainline and now, what was lost (to a visible no, or with no no visible), cases worse / better, the calls.
    const blank = () => ({ cases: 0, provenMain: 0, provenNow: 0, lostVisibleNo: 0, lostOther: 0, worse: 0, better: 0, callsMain: 0, callsNow: 0, provenAfterVisibleNoMain: 0, provenAfterVisibleNoNow: 0 });
    const sums: Record<string, ReturnType<typeof blank>> = {};
    mine.forEach((now, index) => {
      const was = main[index]!, c = cs[index]!;
      const sum = (sums[`${c.where}/${c.again}`] ??= blank());
      sum.cases += 1; sum.provenMain += was.proven.length; sum.provenNow += now.proven.length; sum.callsMain += was.calls; sum.callsNow += now.calls;
      for (const id of now.visibleNo) { if (was.proven.includes(id)) sum.provenAfterVisibleNoMain += 1; if (now.proven.includes(id)) sum.provenAfterVisibleNoNow += 1; }
      const lost = was.proven.filter((id) => !now.proven.includes(id)), won = now.proven.filter((id) => !was.proven.includes(id));
      for (const id of lost) sum[now.visibleNo.includes(id) ? "lostVisibleNo" : "lostOther"] += 1;
      if (lost.length > 0) sum.worse += 1; else if (won.length > 0) sum.better += 1;
    });
    // Mainline asks again for every cut and ends with 976 Proven over the 400 cases; the rule ends with 501. All 172 that mainline proved after a visible no are gone (the "reroll" cases: a no, then a second answer that passes).
    // The other 303 lost are the requirement whose entry the cut fell inside (stopped: the price of the simple rule), and, when its id was not yet visible, those without a complete entry. Nothing is better; calls 800 -> 677.
    expect(sums).toEqual({
      "anywhere/honest": {
        "cases": 100,
        "provenMain": 192,
        "provenNow": 122,
        "lostVisibleNo": 0,
        "lostOther": 70,
        "worse": 58,
        "better": 0,
        "callsMain": 200,
        "callsNow": 170,
        "provenAfterVisibleNoMain": 0,
        "provenAfterVisibleNoNow": 0
      },
      "anywhere/reroll": {
        "cases": 100,
        "provenMain": 315,
        "provenNow": 144,
        "lostVisibleNo": 67,
        "lostOther": 104,
        "worse": 97,
        "better": 0,
        "callsMain": 200,
        "callsNow": 175,
        "provenAfterVisibleNoMain": 67,
        "provenAfterVisibleNoNow": 0
      },
      "late/honest": {
        "cases": 100,
        "provenMain": 174,
        "provenNow": 116,
        "lostVisibleNo": 0,
        "lostOther": 58,
        "worse": 56,
        "better": 0,
        "callsMain": 200,
        "callsNow": 164,
        "provenAfterVisibleNoMain": 0,
        "provenAfterVisibleNoNow": 0
      },
      "late/reroll": {
        "cases": 100,
        "provenMain": 295,
        "provenNow": 119,
        "lostVisibleNo": 105,
        "lostOther": 71,
        "worse": 98,
        "better": 0,
        "callsMain": 200,
        "callsNow": 168,
        "provenAfterVisibleNoMain": 105,
        "provenAfterVisibleNoNow": 0
      }
    });
  }, 900_000);
});
