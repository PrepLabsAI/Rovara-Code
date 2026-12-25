// OP-CUT 1225: which requirements of a CUT review answer may be asked once more. By structure only (`test-review-cut-start.ts`): no word list, no reading of a reason. Each case runs the product's own review (`reviewRovaraTest`) with a
// reviewer whose answer is cut at a given character, and compares what each requirement is kept as (asked again, or the final "couldn't check") with an ORACLE written from the rule alone (`tests/support/cut-replies-1225.ts`): at
// every cut point of every reply, a requirement is asked again only if nothing that decides is visible for it other than a complete valid pass.
import { describe, expect, it } from "vitest";
import { cutAsk, GOOD_LINE } from "../support/cut-ask-1225.js";
import { build, expectedAsk, TRICKY_REASON, type EntrySpec, type Style } from "../support/cut-replies-1225.js";

const STYLES: Style[] = [false, true].flatMap((pretty) => [false, true].flatMap((idLast) => [false, true].map((fence) => ({ pretty, idLast, fence }))));
const styleName = (style: Style): string => `${style.pretty ? "pretty" : "compact"}, id ${style.idLast ? "last" : "first"}${style.fence ? ", fenced" : ""}`;
const good = (id: string, over: Partial<EntrySpec> = {}): EntrySpec => ({ id, conditions: [{ line: GOOD_LINE }], members: [{ line: GOOD_LINE, masked: false }], ...over });

/** The replies: 1 to 5 requirements, each a pass or one kind of no. */
const CASES: Array<[string, EntrySpec[]]> = [
  ["one requirement, all good", [good("1")]],
  ["one requirement, `checks` false", [good("1", { passes: [false, true, true] })]],
  ["two requirements, the second's `real` null", [good("1"), good("2", { passes: [true, true, null] })]],
  ["three, the middle's pass is the string true", [good("1"), good("2", { passes: [true, "true", true] }), good("3")]],
  ["three, the first fails and the last has a null condition line", [good("1", { passes: [true, false, true] }), good("2"), good("3", { conditions: [{ line: null }] })]],
  ["three, a member masked and another's line is not the test's", [good("1", { members: [{ line: GOOD_LINE, masked: true }] }), good("2", { members: [{ line: "never in the test", masked: false }] }), good("3")]],
  ["four, all good, with natural reasons that say no and not", [good("1", { reason: "it does not mock the store, and nothing is skipped" }), good("2"), good("3"), good("4")]],
  ["five, one bad in the fourth, escapes and braces in the reasons", [good("1", { reason: TRICKY_REASON }), good("2", { reason: TRICKY_REASON }), good("3"), good("4", { passes: [true, true, false], reason: TRICKY_REASON }), good("5")]],
  ["two requirements, a member masked written as a string", [good("1"), good("2", { members: [{ line: GOOD_LINE, masked: "no" }] })]],
  ["three, several conditions and members, the second of each bad", [good("1", { conditions: [{ line: GOOD_LINE }, { line: null }], members: [{ line: GOOD_LINE, masked: false }, { line: GOOD_LINE, masked: true }] }), good("2"), good("3")]],
  ["two requirements, the reason before the pass in every question, one a no", [good("1", { reasonFirst: true }), good("2", { reasonFirst: true, passes: [true, false, true] })]],
];

describe("a cut answer cut at every character, compared with the oracle", () => {
  for (const [label, specs] of CASES) {
    for (const style of STYLES) {
      it(`${label} (${styleName(style)})`, async () => {
        const built = build(specs, style);
        const ids = built.ids;
        const wrong: string[] = [];
        for (let k = 0; k <= built.text.length; k += 1) {
          const got = await cutAsk(built.text.slice(0, k), ids);
          for (const id of ids) {
            const want = expectedAsk(built, id, k);
            if (got[id] !== want) wrong.push(`cut at ${String(k)} (…${JSON.stringify(built.text.slice(Math.max(0, k - 24), k))}): requirement ${id} ${String(got[id])}, the oracle says ${want}`);
          }
        }
        expect(wrong.slice(0, 5)).toEqual([]);
      });
    }
  }
});
