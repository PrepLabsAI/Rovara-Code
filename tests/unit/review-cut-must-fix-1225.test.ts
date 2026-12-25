// OP-MUSTFIX 1225, part 1: an answer of the grown tier's code or security review that could not be read in full (cut off, or one finding in the wrong shape) but visibly holds a finding that must be fixed.
// It used to be "malformed, 0 must be fixed": the merge stayed blocked, but a person's Retry was offered, pressed, and the next draw could pass (tests/journeys/tier-growth.test.ts holds the real-path proof, Retry included).
// Now it is a review that FOUND something: the must-fix rules apply in their own words. It is never a pass; a model that is not rated full for the job still gives notes only (the answer then stays one that could not be read).
import { describe, expect, it } from "vitest";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { runCodeReview, runGrownReviews, type CheckingModel, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { keptReviewItems, roleReviewKeep } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { visibleFindings } from "../../packages/broker/src/core/build-step/tier-review-visible.js";

const FULL: CheckingModel = { model: { provider: "stand-in", modelId: "scripted" }, sameModelAsChecked: false };
const UNRATED: CheckingModel = { model: { provider: "stand-in", modelId: "nobody-has-rated-this" }, sameModelAsChecked: false };
const UNKNOWN: CheckingModel = { model: undefined, sameModelAsChecked: false };
const CLEAN = JSON.stringify({ findings: [] });
const CUT = "{\"findings\": [{\"text\": \"the loop skips the last item\", \"mustFix\": true}, {\"text\": \"a second note that is cut off midw";
const answering = (answers: Partial<Record<string, string>>): TierReviewCall => async ({ purpose }) => answers[purpose] ?? CLEAN;
const round = (model: CheckingModel, answers: Partial<Record<string, string>>, extra: Partial<Parameters<typeof runGrownReviews>[0]> = {}) =>
  runGrownReviews({ call: answering(answers), model, level: "standard", files: ["a.ts"], patchText: "diff", ...extra });

describe("what an answer plainly says (visibleFindings)", () => {
  it("reads each finding from the answer's own list: a cut answer keeps the findings before the cut", () => {
    expect(visibleFindings(CUT)).toEqual([{ mustFix: true, text: "the loop skips the last item" }, { mustFix: false, text: "a second note that is cut off\u2026" }]);
  });
  it("a finding's own mustFix only: text that QUOTES one, a nested object, or a value cut off midway says nothing", () => {
    const quoted = "{\"findings\": [{\"text\": \"the reply says {\\\"mustFix\\\": true} but nothing is wrong\", \"mustFix\": false}, {\"text\": \"x\", \"extra\": {\"mustFix\": true}, \"mustFix\": fal";
    expect(visibleFindings(quoted).map((finding) => finding.mustFix)).toEqual([false, false]);
    expect(visibleFindings("{\"findings\": [{\"text\": \"a cut literal\", \"mustFix\": tr").map((finding) => finding.mustFix)).toEqual([false]);
    expect(visibleFindings("{\"findings\": [{\"text\": \"a longer word\", \"mustFix\": trueish}]}").map((finding) => finding.mustFix)).toEqual([false]);
  });
  it("reads a must-fix after a finding in the wrong shape, either key order, the string \"true\", an unclosed fence and words before the list", () => {
    expect(visibleFindings("{\"findings\": [{\"text\": 5, \"mustFix\": false}, 7, \"odd\", [1, 2], {\"mustFix\": true, \"text\": \"a late one\"}]}").map((finding) => finding.mustFix)).toEqual([false, true]);
    expect(visibleFindings("{\"findings\": [{\"text\": \"x\", \"mustFix\": \"True\"}]}")[0]?.mustFix).toBe(true);
    expect(visibleFindings("```json\n{\"findings\": [{\"text\": \"fence never closes\", \"mustFix\": true}")[0]).toEqual({ mustFix: true, text: "fence never closes" });
    expect(visibleFindings("Here is what I found:\n{\"findings\": [{\"text\": \"words first\", \"mustFix\": true}]}")[0]?.mustFix).toBe(true);
  });
  it("finds nothing where there is no list to read, and a list of nothing is nothing", () => {
    expect(visibleFindings("not json")).toEqual([]);
    expect(visibleFindings("{\"issues\": [{\"text\": \"x\", \"mustFix\": true}]}")).toEqual([]);
    expect(visibleFindings("{\"findings\": []}")).toEqual([]);
    expect(visibleFindings("\"{\\\"findings\\\": [{\\\"text\\\": \\\"x\\\", \\\"mustFix\\\": true}]}\"")).toEqual([]);
  });
  it("a string cut off loses its last, possibly partial, word: a secret cut in half is not shown, and no whole word means no words", () => {
    expect(visibleFindings("{\"findings\": [{\"text\": \"a key is logged AKIAIOSFODNN7EXA")[0]).toEqual({ mustFix: false, text: "a key is logged\u2026" });
    expect(visibleFindings("{\"findings\": [{\"text\": \"AKIAIOSFODNN7EXA")[0]).toEqual({ mustFix: false, text: undefined });
    expect(visibleFindings("{\"findings\": [{\"mustFix\": true, \"text\": \"half escape \\u00")[0]).toEqual({ mustFix: true, text: "half escape\u2026" });
  });
});

describe("a review whose answer could not be read in full but visibly holds a must-fix", () => {
  it("is a review that found one (never a pass): counted, its readable words kept, the round did not pass", async () => {
    const result = await round(FULL, { code_review: CUT });
    expect(result).toMatchObject({ completed: true, findings: 2, mustFix: 1, roles: { code_review: { completed: true, mustFix: 1 }, security_review: { completed: true, mustFix: 0 } } });
    expect(result.items).toEqual([{ role: "code_review", text: "the loop skips the last item" }]);
    expect(result.failure, "not told as a review that did not run").toBeUndefined();
  });
  it("one must-fix among cut findings and one with no words at all is still one that must be fixed", async () => {
    const result = await round(FULL, { security_review: "{\"findings\": [{\"mustFix\": true, \"text\": \"" });
    expect(result).toMatchObject({ completed: true, findings: 1, mustFix: 1 });
    expect(result.items, "no words that can be read: the count stands alone").toEqual([]);
  });
  it("a model that is not rated full gives notes only: the answer stays one that could not be read (the stop it always was), with nothing to fix and no words", async () => {
    expect(await round(UNRATED, { code_review: CUT })).toMatchObject({ completed: false, failure: "malformed", mustFix: 0, roles: { code_review: { completed: false, mustFix: 0 } } });
    expect((await round(UNRATED, { code_review: CUT })).items).toEqual([]);
  });
  it("a model nobody named keeps what the answer showed, as it keeps what a read answer said", async () => {
    expect(await round(UNKNOWN, { code_review: CUT })).toMatchObject({ completed: true, mustFix: 1 });
  });
  it("an answer cut off with no must-fix in it is what it was: malformed, 0 must be fixed, asked again", async () => {
    const cut = "{\"findings\": [{\"text\": \"a style note\", \"mustFix\": false}, {\"text\": \"another that is cut";
    expect(await round(FULL, { code_review: cut })).toMatchObject({ completed: false, failure: "malformed", mustFix: 0 });
    expect(await round(FULL, { code_review: "not json at all" })).toMatchObject({ completed: false, failure: "malformed", mustFix: 0 });
  });
  it("is kept the moment it returns, like any answer that found something: a pass that dies before its record is written reads it and cannot draw a cleaner answer", async () => {
    const store = new MemoryDocumentStore();
    const deps = { store, companyId: "org_test" as never, now: () => new Date("2026-12-25T12:00:00.000Z") };
    const keep = roleReviewKeep(deps, { taskId: "t1", head: "c".repeat(40), level: "standard" });
    const first: string[] = [];
    await round(FULL, { code_review: CUT }, { keep, call: async ({ purpose }) => { first.push(purpose); return purpose === "code_review" ? CUT : CLEAN; } });
    expect(await keptReviewItems(deps, { taskId: "t1", head: "c".repeat(40), level: "standard" })).toEqual({ mustFix: 1, items: [{ role: "code_review", text: "the loop skips the last item" }] });
    const second: string[] = [];
    const again = await round(FULL, {}, { keep, call: async ({ purpose }) => { second.push(purpose); return CLEAN; } });
    expect(second, "nothing is asked again: the clean answer a second draw might give never arrives").toEqual([]);
    expect(again).toMatchObject({ completed: true, mustFix: 1 });
  });
  it("an answer that could not be read and shows nothing is not kept (it is asked again, as it always was)", async () => {
    const store = new MemoryDocumentStore();
    const deps = { store, companyId: "org_test" as never, now: () => new Date("2026-12-25T12:00:00.000Z") };
    const keep = roleReviewKeep(deps, { taskId: "t1", head: "d".repeat(40), level: "standard" });
    await round(FULL, { code_review: "{\"findings\": [{\"text\": \"cut" }, { keep });
    expect(await keep.get("code_review")).toBeUndefined();
  });
  it("the small change's one code review reads the same rule", async () => {
    expect(await runCodeReview({ call: answering({ code_review: CUT }), model: FULL, files: ["a.ts"], patchText: "diff" })).toMatchObject({ completed: true, mustFix: 1 });
    expect(await runCodeReview({ call: answering({ code_review: CUT }), model: UNRATED, files: ["a.ts"], patchText: "diff" })).toMatchObject({ completed: false, failure: "malformed", mustFix: 0 });
  });
});
