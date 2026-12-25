// OP-CUT 1225, review of 0eaee9861. The page check reads only the FIRST fenced block of a reply, so a no written anywhere else must not read as "left out" and be asked again
// (`isBareJson`: one block and nothing outside it). The rest pin what the review found right and no other test held. No paid call: every reviewer is a script.
import { describe, expect, it } from "vitest";
import { reviewPageChecks } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { cutAsk } from "../support/cut-ask-1225.js";
import { PASSED } from "../support/cut-world-1225.js";

const J = JSON.stringify;
const entry = (id: string, agrees: boolean) => ({ id, agrees, reason: "r" });
const block = (...answers: object[]): string => `\`\`\`json\n${J({ answers })}\n\`\`\``;
const inputs = ["1", "2"].map((claimId) => ({ claimId, requirement: "The badge shows", checks: [], measured: [] })) as never;
const statuses = async (text: string) => (await reviewPageChecks({ call: async () => text, model: { model: { provider: "p", modelId: "m" }, sameModelAsChecked: false }, inputs, meter: async () => true })).map((verdict) => verdict.status);

describe("the page check: a reply in more than one fenced block", () => {
  it.each([
    ["the no for 1 in a second block", `${block(entry("2", true))}\n${block(entry("1", false))}`],
    ["words between the blocks, the no in the second", `${block(entry("2", true))}\n\nRequirement 1 is wrong.\n\n${block(entry("1", false))}`],
    ["the no for 1 in plain JSON before the block", `${J({ answers: [entry("1", false)] })}\n${block(entry("2", true))}`],
  ])("%s: 1 is not asked again", async (_label, text) => {
    expect((await statuses(text))[0]).not.toBe("not_asked");
  });
  it("one block that leaves 1 out is asked again for it", async () => {
    expect(await statuses(block(entry("2", true)))).toEqual(["not_asked", "reviewed"]);
  });
});

describe("the cut test review: an entry that never closes, then an entry under an id nobody asked", () => {
  it("stops every requirement (the second id is counted, whatever it says)", async () => {
    const text = `{"answers":[${J({ id: "1", ...PASSED }).slice(0, -1)},{"id":"requirement 2","checks":{"pass":false`;
    expect(await cutAsk(text)).toEqual({ "1": "stopped", "2": "stopped", "3": "stopped" });
  });
});
