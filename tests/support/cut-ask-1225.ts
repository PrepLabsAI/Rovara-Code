// OP-CUT 1225: asks the real review of a call with a CUT answer (`TierReviewAnswerCut` with this text) and says, per requirement, what was kept: asked again (`answer_cut`) or stopped (`answer_cut_again`, the final "couldn't check").
// The review is read by the product's own code; the reviewer is a script. No paid call.
import { ANSWER_CUT, ANSWER_CUT_AGAIN, reviewRovaraTest, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import { TierReviewAnswerCut, type CheckingModel } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { TEST_PATCH } from "./cut-world-1225.js";

export type Ask = "ask_again" | "stopped";
const MODEL: CheckingModel = { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false };
/** The line of the test the good conditions and members quote. */
export const GOOD_LINE = "await recordNote(clients, id, \"text\", queueUrl);";

export const requirementsOf = (ids: readonly string[]): TestReviewInput["requirements"] => ids.map((id) => ({ id, text: `The note case ${id} is stored` }));

/** What each requirement of a call is kept as, when the reviewer's answer came back cut at `text`. */
export async function cutAsk(text: string, ids: readonly string[] = ["1", "2", "3"]): Promise<Record<string, Ask>> {
  const call = async (): Promise<string> => { throw new TierReviewAnswerCut(text); };
  const answers = await reviewRovaraTest({ call, model: MODEL, meter: async () => true as const, requirements: requirementsOf(ids), testDiff: `--- test/notes.test.js\n${TEST_PATCH}`, results: { candidate: "passed", original: { verdict: "proves_change", reason: "new_code_missing_on_old" } } });
  return Object.fromEntries(ids.map((id): [string, Ask] => {
    const outcome = answers[id];
    if (outcome?.ran !== false || (outcome.failure !== ANSWER_CUT && outcome.failure !== ANSWER_CUT_AGAIN)) throw new Error(`requirement ${id} was kept as ${JSON.stringify(outcome)}`);
    return [id, outcome.failure === ANSWER_CUT ? "ask_again" : "stopped"];
  }));
}
