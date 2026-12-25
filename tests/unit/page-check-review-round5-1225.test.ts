// OP-CUT 1225, round 5 (F3, F6): what the page-check review does with a reply that reads but is not the format. A reply that answers an id nobody asked, or that has words outside its JSON, makes every requirement it did not
// answer FINAL ("couldn't check"): what it left out cannot be told from what it hid. A requirement the reply simply leaves out of a clean reply is asked again. A cut answer whose text is whole is read as whole. No paid call.
import { describe, expect, it } from "vitest";
import { reviewPageChecks } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const J = JSON.stringify;
const inputs = ["1", "2"].map((claimId) => ({ claimId, requirement: "The badge shows", checks: [], measured: [] })) as never;
const answer = (id: string, agrees: boolean, reason = "ok") => ({ id, agrees, reason });
/** What the two requirements read after one call that returns `text` (or throws it as a cut answer). */
async function statuses(text: string, cut = false): Promise<string[]> {
  const call = async (): Promise<string> => { if (cut) throw new TierReviewAnswerCut(text); return text; };
  return (await reviewPageChecks({ call, model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, inputs, meter: async () => true })).map((verdict) => verdict.status);
}

describe("the call", () => {
  it("names the check that asks (F5): a page check's cut answer is logged as the page check's, not a test review's", async () => {
    const seen: unknown[] = [];
    const call = async (input: { cutIsFailure?: unknown }): Promise<string> => { seen.push(input.cutIsFailure); return J({ answers: [answer("1", true), answer("2", true)] }); };
    await reviewPageChecks({ call: call as never, model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, inputs, meter: async () => true });
    expect(seen).toEqual(["page_check"]);
  });
});

describe("an answer under an id that was not asked", () => {
  it.each(["requirement 1", "1 ", "#1", "ID1", "01"])("%j: requirement 1 is final and 2, answered, is read", async (id) => {
    expect(await statuses(J({ answers: [answer(id, false, "requirement 1 is wrong"), answer("2", true)] }))).toEqual(["gave_up", "reviewed"]);
  });
  it("every requirement the reply did not answer is final, not only the one the stray id looks like", async () => {
    expect(await statuses(J({ answers: [answer("3", false)] }))).toEqual(["gave_up", "gave_up"]);
  });
  it("a clean reply that leaves a requirement out is asked again for it", async () => {
    expect(await statuses(J({ answers: [answer("2", true)] }))).toEqual(["not_asked", "reviewed"]);
  });
  it("a no for 1 written only inside 2's reason is left as it is: 1 is asked again (the reply is the format; nothing says which it meant)", async () => {
    expect(await statuses(J({ answers: [answer("2", true, "requirement 1 is wrong")] }))).toEqual(["not_asked", "reviewed"]);
  });
});

describe("words outside the JSON", () => {
  const body = J({ answers: [answer("2", true)] });
  it("words before a fenced block make the unanswered requirement final", async () => {
    expect(await statuses(`Here is my review. Requirement 1 is wrong.\n\`\`\`json\n${body}\n\`\`\``)).toEqual(["gave_up", "reviewed"]);
  });
  it("words after a fenced block do too", async () => {
    expect(await statuses(`\`\`\`json\n${body}\n\`\`\`\nHope that helps.`)).toEqual(["gave_up", "reviewed"]);
  });
  it("the JSON alone, or one fenced block with nothing else, is the format", async () => {
    expect(await statuses(body)).toEqual(["not_asked", "reviewed"]);
    expect(await statuses(`\`\`\`json\n${body}\n\`\`\``)).toEqual(["not_asked", "reviewed"]);
    expect(await statuses(`\n  \`\`\`\n${body}\n\`\`\`\n`)).toEqual(["not_asked", "reviewed"]);
  });
  it("words before the JSON with every requirement answered still read (nothing is left out)", async () => {
    expect(await statuses(`Review:\n\`\`\`json\n${J({ answers: [answer("1", true), answer("2", true)] })}\n\`\`\``)).toEqual(["reviewed", "reviewed"]);
  });
});

describe("an answer flagged cut whose text is whole", () => {
  it("is read as whole (as the test review and the picture check read it)", async () => {
    expect(await statuses(J({ answers: [answer("1", false), answer("2", true)] }), true)).toEqual(["reviewed", "reviewed"]);
  });
  it("is read as whole with the same rules: a stray id makes the one left out final", async () => {
    expect(await statuses(J({ answers: [answer("x", false), answer("2", true)] }), true)).toEqual(["gave_up", "reviewed"]);
  });
  it("an entry that never closes swallows the next: nothing is asked again (F2 applies to the page check too)", async () => {
    expect(await statuses(`{"answers":[{"id":"1","agrees":true,"reason":"a",{"id":"2","agrees":false,"reason":"b"}`, true)).toEqual(["gave_up", "gave_up"]);
  });
  it("a cut text that is not whole is still read by the cut rule", async () => {
    expect(await statuses(`{"answers":[${J(answer("1", true))},`, true)).toEqual(["not_asked", "not_asked"]);
    expect(await statuses(`{"answers":[${J(answer("1", false))},`, true)).toEqual(["gave_up", "not_asked"]);
  });
});
