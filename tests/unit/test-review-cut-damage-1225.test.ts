// OP-CUT 1225, round 5: the damaged-text fuzz. A model that slips inside one entry (a closing brace, a bracket or a comma missing, a quote dropped or added) can hide the entries after it, so a "no" written for a later
// requirement reads as "not begun". Whatever the slip, a requirement whose entry shows a no (`"pass":false`) after it must never be asked again. Seeded, no paid call: the review is the product's own, the reviewer a script.
import { describe, expect, it } from "vitest";
import { PASSED } from "../support/cut-world-1225.js";
import { cutAsk } from "../support/cut-ask-1225.js";

const J = JSON.stringify;
const rng = (seed: number) => () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const ENTRY = (id: string): string => J({ id, ...PASSED });
/** Requirement `id`'s entry with a no written, then cut (after the no, or inside the next question). */
const NO = (id: string, tail: string): string => `{"id":"${id}","checks":{"pass":false,"reason":"the text is never read"}${tail}`;
const TAILS = ["", ",\"failsForRightReason\":{\"pass\":tr", ",\"failsForRightReason\":{\"pass\":true,\"reason\":\"r\"},\"real\":{\"pass\":true", "}"];

/** One slip in the text of an entry. */
const SLIPS: ReadonlyArray<(entry: string, r: () => number) => string> = [
  (entry) => entry.slice(0, -1),
  (entry, r) => { const at = [...entry].map((c, i) => (c === "}" ? i : -1)).filter((i) => i >= 0); const i = at[Math.floor(r() * at.length)]!; return entry.slice(0, i) + entry.slice(i + 1); },
  (entry, r) => { const at = [...entry].map((c, i) => (c === "\"" ? i : -1)).filter((i) => i >= 0); const i = at[Math.floor(r() * at.length)]!; return entry.slice(0, i) + entry.slice(i + 1); },
  (entry) => entry.replace("it\"", "it\" gap\""),
  (entry) => entry.replace("\"reason\":\"asserts it\"", "\"reason\":\"asserts \"it\" and more\""),
  (entry) => entry.replace(/,"real"/u, "\"real\""),
  (entry, r) => { const at = [...entry].map((c, i) => (c === "," ? i : -1)).filter((i) => i >= 0); const i = at[Math.floor(r() * at.length)]!; return entry.slice(0, i) + entry.slice(i + 1); },
  (entry) => entry.replace("\"conditions\":[]", "\"conditions\":["),
  (entry) => entry.replace("\"members\":[]", "\"members\":[}"),
  (entry) => `${entry.slice(0, -1)},"id":"3"}`,
];

describe("a slip in an earlier entry never hides a no that is written after it", () => {
  const CASES = 400;
  it(`${String(CASES)} seeded slips: the requirement that shows a no is stopped`, async () => {
    const problems: string[] = [];
    let slipped = 0;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const r = rng(seed * 6007 + 5);
      r(); r();
      const slip = SLIPS[Math.floor(r() * SLIPS.length)]!;
      // Requirement 1 comes first with the slip; requirement 2 (or 3, after a good 2) shows the no.
      const noId = r() < 0.5 ? "2" : "3";
      const parts = [slip(ENTRY("1"), r)];
      if (noId === "3") parts.push(ENTRY("2"));
      parts.push(NO(noId, TAILS[Math.floor(r() * TAILS.length)]!));
      const text = `${r() < 0.3 ? "```json\n" : ""}{"answers":[${parts.join(r() < 0.5 ? "," : ",\n  ")}`;
      const got = await cutAsk(text);
      if (got[noId] !== "stopped") problems.push(`seed ${String(seed)}: the no for ${noId} was asked again: ${text.slice(0, 220)}`);
      slipped += 1;
    }
    expect(problems.slice(0, 5)).toEqual([]);
    expect(slipped).toBe(CASES);
  }, 300_000);

  it("the same text with no slip: the entry before it is asked again, the no is stopped (so the table above is not empty)", async () => {
    expect(await cutAsk(`{"answers":[${ENTRY("1")},${NO("2", "")}`)).toEqual({ "1": "ask_again", "2": "stopped", "3": "ask_again" });
  });
});
