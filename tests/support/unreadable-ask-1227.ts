// OP-RULES 1227 (H2): asks the real test review of a call whose COMPLETE reply is `text` (no cut flag) and says what is kept for each requirement: read (`ran`), asked once more (`ask`), or stopped (`stopped`, final "couldn't check"),
// and the line it logs. The review is read by the product's own code; the reviewer is a script. No paid call.
import { ANSWER_CUT, reviewRovaraTest, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import type { UnreadableNote } from "../../packages/broker/src/core/build-step/unreadable-ask.js";
import type { CheckingModel } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { TEST_PATCH } from "./cut-world-1225.js";

/** "ran", "ask" (asked once more), "stopped" (final), or the failure word of any other outcome. */
export type Kept = string;
const MODEL: CheckingModel = { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false };
export const reqsOf = (ids: readonly string[], plannedKind?: "keep" | "behaviour" | "detail"): TestReviewInput["requirements"] => ids.map((id) => ({ id, text: `The note case ${id} is stored`, ...(plannedKind === undefined ? {} : { plannedKind }) }));

export async function replyKept(text: string, ids: readonly string[] = ["1", "2", "3"], plannedKind?: "keep" | "behaviour" | "detail"): Promise<{ kept: Record<string, Kept>; notes: UnreadableNote[]; calls: number }> {
  const notes: UnreadableNote[] = [];
  let calls = 0;
  const answers = await reviewRovaraTest({
    call: async () => { calls += 1; return text; }, model: MODEL, meter: async () => true as const, requirements: reqsOf(ids, plannedKind), testDiff: `--- test/notes.test.js\n${TEST_PATCH}`,
    results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } }, onUnreadable: (note) => { notes.push(note); },
  });
  return { kept: Object.fromEntries(ids.map((id): [string, Kept] => { const outcome = answers[id]!; return [id, outcome.ran ? "ran" : outcome.failure === ANSWER_CUT ? "ask" : outcome.failure === "malformed" ? "stopped" : outcome.failure]; })), notes, calls };
}
