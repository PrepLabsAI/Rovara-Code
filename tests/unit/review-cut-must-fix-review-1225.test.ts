// OP-MUSTFIX 1225, the reviewer's own tests of the reader of a broken review answer (`visibleFindings`): an escaped quote inside a finding's text, a stray object inside a finding, and a secret at every place an answer can be cut.
import { describe, expect, it } from "vitest";
import { runGrownReviews, type CheckingModel } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { visibleFindings } from "../../packages/broker/src/core/build-step/tier-review-visible.js";

const FULL: CheckingModel = { model: { provider: "stand-in", modelId: "scripted" }, sameModelAsChecked: false };
const CLEAN = JSON.stringify({ findings: [] });

/** The words the task page would be given for this answer of the code review. */
async function shown(answer: string): Promise<string> {
  const result = await runGrownReviews({ call: async ({ purpose }) => (purpose === "code_review" ? answer : CLEAN), model: FULL, level: "standard", files: ["a.ts"], patchText: "diff" });
  return (result.items ?? []).map((item) => item.text).join("\n");
}
/** The longest piece of `secret` that `text` holds. */
function longestPiece(text: string, secret: string): number {
  let longest = 0;
  for (let from = 0; from < secret.length; from += 1) while (text.includes(secret.slice(from, from + longest + 1)) && from + longest < secret.length) longest += 1;
  return longest;
}

describe("visibleFindings, the reviewer's cases", () => {
  // Kills: a string read as ended at an escaped quote.
  it("an escaped quote does not end a finding's text, whole or cut", () => {
    expect(visibleFindings('{"findings": [{"text": "the \\"admin\\" check is skipped", "mustFix": true},]}')).toEqual([{ mustFix: true, text: 'the "admin" check is skipped' }]);
    expect(visibleFindings('{"findings": [{"mustFix": true, "text": "the \\"admin\\" check is ski')).toEqual([{ mustFix: true, text: 'the "admin" check is\u2026' }]);
  });
  // Kills: an object that stands in a finding with no key of its own read as the finding's own fields.
  it("an object inside a finding with no key says nothing for the finding", () => {
    expect(visibleFindings('{"findings": [{"text": "x", {"mustFix": true}, "mustFix": false}').map((finding) => finding.mustFix)).toEqual([false]);
  });
  // Kills: the last, partial word of a cut text kept. Every place the answer can be cut, for a secret in each of the usual surroundings.
  it("a secret is never shown in part, wherever the answer is cut", async () => {
    const secret = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
    for (const text of [`const token = "${secret}"; is committed`, `postgres://admin:${secret}@db.example.com/x is logged`, `password: ${secret} is in the log`]) {
      const answer = `{"findings": [{"mustFix": true, "text": ${JSON.stringify(text)}`;
      for (let end = answer.length - JSON.stringify(text).length + 1; end <= answer.length; end += 1) {
        const words = await shown(answer.slice(0, end));
        expect(longestPiece(words, secret), `cut at ${String(end)}: a piece of the secret is shown`).toBeLessThan(6);
      }
    }
  });
});
