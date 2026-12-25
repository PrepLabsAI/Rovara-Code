// OP-CUT 1225, round 5 (F1): the picture check can only LOWER a row, so a no that is visible must lower it, whether the answer reads, has a stray key, or was cut; and what shows no no is asked again as before (a second ask can only
// lower, never raise). The table is the whole of the rule: the visible verdict, whole or cut, a NEW or an OLD picture, a stray key. p1 is the OLD desktop picture, p2 the NEW phone picture. No paid call.
import { describe, expect, it } from "vitest";
import { visionCardWords, visionSignalOf, type VisionRowOutcome } from "@agentx/contracts";
import { reviewRowPictures, type VisionPictureInput } from "../../packages/broker/src/core/build-step/vision-review.js";
import { TierReviewAnswerCut, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 720 >> 8, 720 & 0xff, 1280 >> 8, 1280 & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
const pictures: VisionPictureInput[] = [{ side: "old", viewport: "desktop", bytes: JPEG }, { side: "new", viewport: "phone", bytes: JPEG }];
const J = JSON.stringify;
const right = (id: string) => ({ id, verdict: "looks_right", reason: "matches_requirement", region: null });
const wrong = (id: string, reason = "wrong_colour") => ({ id, verdict: "looks_wrong", reason, region: null });
async function read(text: string, cut: boolean): Promise<VisionRowOutcome | undefined> {
  const call: TierReviewCall = async () => { if (cut) throw new TierReviewAnswerCut(text); return text; };
  return reviewRowPictures({ call, model: { model: undefined, sameModelAsChecked: false }, requirement: "The badge is green", pictures, meter: async () => true });
}
/** The row is lowered: a NEW picture looks wrong, kept as a read (so never asked again). */
const lowered = (reason = "other_defect"): VisionRowOutcome => ({ ran: true, reads: [{ side: "new", viewport: "phone", verdict: "looks_wrong", reason: reason as never }] });
const ASK: VisionRowOutcome = { ran: false, failure: "answer_cut" };
const MALFORMED: VisionRowOutcome = { ran: false, failure: "malformed" };

/** [label, text, cut?, what is kept]. `null`: the whole answer's own read (checked apart). */
const ROWS: Array<[string, string, boolean, VisionRowOutcome]> = [
  // ---- whole answers that do not read (a stray key) ----
  ["whole, a stray top-level key, a no for the NEW picture", J({ pictures: [right("p1"), wrong("p2", "wrong_text")], note: "x" }), false, lowered("wrong_text")],
  ["whole, a stray key in the entry, a no for the NEW picture", J({ pictures: [right("p1"), { ...wrong("p2"), note: "x" }] }), false, lowered("wrong_colour")],
  ["whole, a stray key, a no for the OLD picture only", J({ pictures: [wrong("p1"), right("p2")], note: "x" }), false, MALFORMED],
  ["whole, a stray key, a no for a picture that was not shown (which one cannot be known)", J({ pictures: [right("p1"), wrong("p9")], note: "x" }), false, lowered("wrong_colour")],
  ["whole, a stray key, a no under no id (which one cannot be known)", J({ pictures: [right("p1"), { verdict: "looks_wrong", reason: "overlap" }], note: "x" }), false, lowered("overlap")],
  ["whole, a stray key, a no with a reason of the wrong kind: the generic reason", J({ pictures: [right("p1"), { id: "p2", verdict: "looks_wrong", reason: "matches_requirement" }], note: "x" }), false, lowered("other_defect")],
  ["whole, a stray key, nothing wrong", J({ pictures: [right("p1"), right("p2")], note: "x" }), false, MALFORMED],
  ["prose that says a picture looks wrong, no verdict written", "The second picture looks_wrong because the badge is red", false, MALFORMED],
  ["the words verdict and looks_wrong only inside a string", J({ pictures: [right("p1"), right("p2")], note: "\"verdict\":\"looks_wrong\"" }), false, MALFORMED],
  // ---- cut answers ----
  ["cut after a complete no for the NEW picture", `{"pictures":[${J(wrong("p2", "overflow"))},{"id":"p1"`, true, lowered("overflow")],
  ["cut after a complete no for the OLD picture", `{"pictures":[${J(wrong("p1"))},{"id":"p2"`, true, ASK],
  ["cut inside the entry whose verdict is already a no for the NEW picture", `{"pictures":[${J(right("p1"))},{"id":"p2","verdict":"looks_wrong","rea`, true, lowered("other_defect")],
  ["cut inside the entry, the no written before its id (the picture cannot be known)", `{"pictures":[{"verdict":"looks_wrong","re`, true, lowered("other_defect")],
  ["cut inside the entry, the no and then its reason visible", `{"pictures":[{"id":"p2","verdict":"looks_wrong","reason":"hidden","reg`, true, lowered("hidden")],
  ["cut inside the NO's own word", `{"pictures":[{"id":"p2","verdict":"looks_wr`, true, ASK],
  ["cut after a complete yes, next not begun", `{"pictures":[${J(right("p1"))},`, true, ASK],
  ["cut inside a yes for the NEW picture", `{"pictures":[{"id":"p2","verdict":"looks_right","reason":"matches_req`, true, ASK],
  ["cut with prose", "The second picture looks wrong because the badge", true, ASK],
  ["cut with nothing", "", true, ASK],
  ["cut after a stray key and a no for the NEW picture", `{"note":"x","pictures":[${J(wrong("p2"))},`, true, lowered("wrong_colour")],
];

describe("the picture check: a visible no lowers the row; no visible no is asked again", () => {
  it.each(ROWS)("%s", async (_label, text, cut, want) => {
    const got = await read(text, cut);
    expect(got).toEqual(want);
    // What the table reads of it: a lowering is a "disagrees" signal, nothing else is.
    expect(visionSignalOf(got) === "disagrees").toBe(want.ran);
  });

  it("a whole answer that reads is read as before, also when it is flagged cut", async () => {
    const text = J({ pictures: [right("p1"), wrong("p2")] });
    const whole = await read(text, false);
    expect(whole).toEqual({ ran: true, reads: [{ side: "old", viewport: "desktop", verdict: "looks_right", reason: "matches_requirement" }, { side: "new", viewport: "phone", verdict: "looks_wrong", reason: "wrong_colour" }] });
    expect(await read(text, true)).toEqual(whole);
  });

  it("the words a person sees for a lowered row say the picture check disagrees, with the reason when it is known and the generic one when not", async () => {
    const known = await read(`{"pictures":[{"id":"p2","verdict":"looks_wrong","reason":"hidden","reg`, true);
    expect(visionCardWords(known, "change", true)).toBe("Review needed: the picture check disagrees (something the requirement asks for is hidden, on a phone screen, the new code). A picture check is never proof.");
    const unknown = await read(`{"pictures":[{"verdict":"looks_wrong","re`, true);
    expect(visionCardWords(unknown, "change", true)).toBe("Review needed: the picture check disagrees (something else looks wrong, on a phone screen, the new code). A picture check is never proof.");
  });
});
