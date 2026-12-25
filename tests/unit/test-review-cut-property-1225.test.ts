// OP-CUT 1225: the whole path, at random. A review answer is cut at a random character of a reply built with the position of every deciding value; every later ask of the reviewer passes everything. With one or two checks, from the
// publication and from the pass (the pass has an end): a requirement the oracle says is stopped is never asked again and never ends Proven (the live case: a cut answer showing a no, bought again until it passes); a requirement the oracle
// says may be asked again IS asked again, and ends Proven (the cost of the rule is not paid by the ones it should not touch).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { promptRequirements } from "../support/test-review-replies.js";
import { GOOD_LINE } from "../support/cut-ask-1225.js";
import { build, expectedAsk, TRICKY_REASON, type EntrySpec } from "../support/cut-replies-1225.js";
import { passAll, world } from "../support/cut-world-1225.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const PROFILES: ReadonlyArray<(id: string) => EntrySpec> = [
  (id) => ({ id, conditions: [{ line: GOOD_LINE }], members: [{ line: GOOD_LINE, masked: false }] }),
  (id) => ({ id }),
  (id) => ({ id, reason: "it does not mock the store, and nothing is skipped" }),
  (id) => ({ id, passes: [false, true, true] }),
  (id) => ({ id, passes: [true, null, true] }),
  (id) => ({ id, passes: [true, true, "yes"] }),
  (id) => ({ id, conditions: [{ line: null }] }),
  (id) => ({ id, members: [{ line: GOOD_LINE, masked: true }] }),
  (id) => ({ id, reason: TRICKY_REASON, reasonFirst: true }),
];

const CASES = 200;
describe("the whole path, at random", () => {
  it(`${String(CASES)} cases: a no that is visible is never bought again, never Proven; a good start is asked again and ends Proven`, async () => {
    const problems: string[] = [];
    let askedAgain = 0, stopped = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const r = rng(seed * 7919 + 11); r(); r();
      const pick = <T,>(items: readonly T[]): T => items[Math.floor(r() * items.length) % items.length]!;
      const count = pick([1, 2, 3, 4, 5]);
      const checks = pick([1, 2] as const);
      const specs = Array.from({ length: count }, (_unused, index) => pick(PROFILES)(String(index + 1)));
      const built = build(specs, { pretty: r() < 0.5, idLast: r() < 0.3, fence: r() < 0.3 });
      const cutAt = pick([0, Math.floor(r() * (built.text.length + 1)), Math.floor(r() * (built.text.length + 1)), built.text.length]);
      const visible = built.text.slice(0, cutAt);
      const later = new Set<string>();
      const w = world((prompt, call) => {
        if (call < checks) throw new TierReviewAnswerCut(visible);
        for (const requirement of promptRequirements(prompt)) later.add(requirement.id);
        return passAll(prompt);
      }, count, checks);
      for (let pass = 0; pass < 5; pass += 1) {
        const done = w.review(pass % 2 === 0 ? {} : { endsAt: w.now() + 50_000 });
        await vi.advanceTimersByTimeAsync(500); await done; w.advance(61_000);
      }
      const results = await w.results();
      for (const id of built.ids) {
        const want = expectedAsk(built, id, cutAt);
        const label = `seed ${String(seed)}, ${String(count)} requirements, ${String(checks)} checks, cut at ${String(cutAt)} of ${String(built.text.length)}, requirement ${id}`;
        if (want === "stopped") { stopped += 1; if (later.has(id)) problems.push(`${label}: asked again though a no is visible`); if (results[id] === "proven") problems.push(`${label}: Proven`); }
        else { askedAgain += 1; if (!later.has(id)) problems.push(`${label}: a good start was not asked again`); if (results[id] !== "proven") problems.push(`${label}: not Proven after the second ask (${String(results[id])})`); }
      }
    }
    expect(problems.slice(0, 5)).toEqual([]);
    // Both kinds happen, many times, so the checks above are not empty.
    expect(stopped).toBeGreaterThan(100);
    expect(askedAgain).toBeGreaterThan(100);
  }, 600_000);
});
