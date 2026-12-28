// OP-CUT 1225: the replies in which a person reads a "no" for requirement 2 (`tests/support/reviewer-shapes-1225.ts`: the reviewers' 44 and 18 more, and 53 of mine), three ways:
//  1. as cut text: requirement 2 is stopped at the whole text (every cut point of replies built with their positions is held against an oracle in `test-review-cut-start-1225`);
//  2. through the whole review pass, as a cut answer whose later asks would all pass: 2 is never asked again and never ends Proven;
//  3. as a whole reply (not cut): exactly what mainline does, calls and kept answers, pinned from a run on mainline (`tests/fixtures/whole-replies-mainline-1225.json`; set CUT_RECORD=<path> and run this file in a checkout
//     of mainline to write it again). A reply that does not read is final after ONE call (kept as `answer_cut_again` since OP-RULES 1227; the fixture was `malformed` on mainline): nothing here asks it again.
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { promptRequirements } from "../support/test-review-replies.js";
import { cutAsk } from "../support/cut-ask-1225.js";
import { PASSED, pass, passAll, reply, world } from "../support/cut-world-1225.js";
import { MORE_NO_REPLIES, OUTSIDE, REPLIES } from "../support/reviewer-shapes-1225.js";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

const SHAPES: ReadonlyArray<readonly [string, string]> = [...REPLIES, ...OUTSIDE, ...MORE_NO_REPLIES];

describe("as cut text", () => {
  it("there are 115 shapes: the reviewers' 44, 18 outside them, and 53 more", () => { expect([REPLIES.length, OUTSIDE.length, MORE_NO_REPLIES.length]).toEqual([44, 18, 53]); });
  // Kills: a shape in which the no is not seen (a broken format read as a good start, a no in an entry read as a pass).
  it.each(SHAPES)("%s: stopped when the whole text is the cut answer", async (_label, text) => {
    expect((await cutAsk(text))["2"]).toBe("stopped");
  });
});

/** Four passes of the whole review with this first answer; every later ask passes everything. Whether 2 was asked again, and what it ends as. */
async function viaPass(first: () => string): Promise<{ askedAgain: boolean; calls: number; result: string | undefined; kept: Record<string, string> }> {
  let askedAgain = false;
  const w = world((prompt, call) => {
    if (call === 0) return first();
    if (promptRequirements(prompt).some((requirement) => requirement.id === "2")) askedAgain = true;
    return passAll(prompt);
  });
  for (let i = 0; i < 4; i += 1) await pass(w);
  return { askedAgain, calls: w.prompts.length, result: (await w.results())["2"], kept: await w.failures() };
}

describe("through the whole pass, as a cut answer", () => {
  // Kills: a cut answer that shows a no being asked again until a later answer passes it.
  it.each(SHAPES)("%s", async (_label, text) => {
    const end = await viaPass(() => { throw new TierReviewAnswerCut(text); });
    expect(end.askedAgain, "requirement 2 was asked again").toBe(false);
    expect(end.result).not.toBe("proven");
  });
});

describe("as a whole reply: what mainline does", () => {
  const observed = async (): Promise<Record<string, { calls: number; kept: Record<string, string>; result: string | undefined }>> => {
    const out: Record<string, { calls: number; kept: Record<string, string>; result: string | undefined }> = {};
    for (const [at, [label, text]] of SHAPES.entries()) { const end = await viaPass(() => text); out[`${String(at)}: ${label}`] = { calls: end.calls, kept: end.kept, result: end.result }; }
    return out;
  };
  it("every shape ends as it does on mainline, with the same number of calls", async () => {
    const now = await observed();
    const recordTo = process.env["CUT_RECORD"];
    if (recordTo !== undefined) { writeFileSync(recordTo, JSON.stringify(now, null, 1)); return; }
    const mainline = JSON.parse(readFileSync(new URL("../fixtures/whole-replies-mainline-1225.json", import.meta.url), "utf8")) as typeof now;
    expect(Object.keys(mainline)).toHaveLength(SHAPES.length);
    expect(now).toEqual(mainline);
  });
  // The fixture is read for what it says, not only matched: a reply that does not read is one call and final.
  it("a reply that does not read is one call, final, never asked again", async () => {
    const end = await viaPass(() => "Here is my review: it looks fine, 1 and 3 pass.");
    expect(end).toMatchObject({ calls: 1, kept: { "1": "answer_cut_again", "2": "answer_cut_again", "3": "answer_cut_again" } });
    expect(end.result).not.toBe("proven");
    void PASSED; void reply;
  });
});
