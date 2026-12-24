// DEEP-CHECK-PROOF-DROP-1224 F2. The planner tagged "The clamp function is added in the new file lib/clamp.mjs" detail; the independent reviewer read it as placement. Both say it is not behaviour, but the pair read as a dispute (Batch TP
// added the placement kind), so the row decided its parent and pulled it down. Now the pair is no dispute; the row's words must still say it is a detail, the change's file list must not contradict it, and the row itself is Proven only by a
// measured, reviewed test as before: never by the file list, and not proven it still asks for the merge tick (review of #2334). Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, REQUIREMENT_KINDS, mergeProofStandingOf, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { buildProofTable, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";
import { confirmedKindOf, detailReadAsPlacement, disputedKind, kindReviewKeyFor } from "../../../packages/broker/src/core/proof/row-kind.js";

const DIGEST = "d".repeat(64);
const SOURCE = "lib/clamp.mjs";
const TEST_FILE = "test/clamp.test.js";
const OK = `${TEST_FILE}::clamps`;
const BEHAVIOUR = "A value below min returns min, and a value above max returns max.";
const IN_FILE = `The clamp function is added in the new file ${SOURCE}.`;
const say = (pass: boolean) => ({ pass, reason: pass ? "ok" : "it does not test this" });
const review = (pass: boolean, kind?: RequirementKind): TestReviewOutcome => ({ ran: true, verdict: { checks: say(pass), failsForRightReason: say(true), real: say(true), ...(kind === undefined ? {} : { kind }) } });
type State = "added" | "edited" | "removed";

/** A behaviour row (its test failed on the old code, its review passed) with one part; the part's own test review fails, as on the beta. */
function table(part: { text?: string; tag?: RequirementKind; kinds?: readonly RequirementKind[]; files?: Record<string, State> | null; linked?: boolean; parentReview?: boolean; partReview?: boolean; passedOnOld?: boolean; parentTests?: readonly string[] | null; repositories?: Record<string, string> }) {
  const claims: PlanClaim[] = [{ id: "1", text: BEHAVIOUR, kind: "behaviour", children: [{ id: "1.1", text: part.text ?? IN_FILE, kind: part.tag ?? "detail" }, ...(part.parentTests === undefined ? [] : [{ id: "1.2", text: "A value above max returns max.", kind: "behaviour" as const }])] }];
  const states = part.files === null ? undefined : Object.entries(part.files ?? { [SOURCE]: "added", [TEST_FILE]: "added" }).map(([path, state]) => ({ repository: part.repositories?.[path] ?? "clamp", path, state }));
  const [first, ...others] = part.kinds ?? ["placement"];
  const input = {
    plan: { schemaVersion: 1, title: "Clamp", why: [{ text: "Add clamp.", author: "w" }], notChanging: [], risks: [], decisions: [], claims,
      checks: { proposed: [{ id: "proposed-1", label: "node --test", kind: "test", command: { executable: "node", args: ["--test", TEST_FILE], cwd: ".", timeoutSeconds: 60 } }], proves: { "proposed-1": [...(part.parentTests === null ? [] : ["1"]), ...(part.linked === true ? ["1.1"] : []), ...(part.parentTests === undefined ? [] : ["1.2"])] }, expectOnBase: { "proposed-1": "fail" } },
      provesTests: { ...(part.parentTests === null ? {} : { "1": part.parentTests ?? [OK] }), ...(part.parentTests === undefined ? {} : { "1.2": [OK] }), ...(part.linked === true ? { "1.1": [OK] } : {}) } } as unknown as PlanDocument,
    checkResults: [{ checkId: "proposed-1", status: "PASS", testsRan: 1 }], scenarioRows: [], candidateDigest: DIGEST, recordedCheckIds: ["proposed-1"],
    testProof: { schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1,
      items: [{ checkId: "readiness:0", label: "node --test", granularity: "test", test: OK, ...(part.passedOnOld === true ? { verdict: "does_not_prove", reason: "passed_on_old" } : { verdict: "proves_change", reason: "new_code_missing_on_old" }) }] },
    changedTestFiles: [{ repository: "o/clamp", path: TEST_FILE }], changeFileList: states?.map(({ repository, path }) => ({ repository, path })), changeFileStates: states,
    testRules: {
      reviews: { [testReviewKeyForRequirement("proposed-1", "1.2")]: review(true), [testReviewKeyForRequirement("proposed-1", "1")]: review(part.parentReview ?? true), [testReviewKeyForRequirement("proposed-1", "1.1")]: review(part.partReview ?? false, others[0]), ...(first === undefined ? {} : { [kindReviewKeyFor("1.1")]: review(true, first) }) },
      testSources: [{ path: TEST_FILE, source: "+test(\"clamps\", () => { assert.equal(clamp(0, 1, 2), 1); });" }], changedSources: [SOURCE],
    },
  } as unknown as ProofTableInput;
  const built = buildProofTable(input);
  const rows = built.rows;
  return { merge: mergeProofStandingOf(buildProofSummary({ table: built, checkResults: input.checkResults })), parent: rows.find((row) => row.claimId === "1")!, part: rows.find((row) => row.claimId === "1.1")! };
}

describe("a detail the reviewer read as a placement", () => {
  // Reproduces cause A3: on fb4ffb9c4 the part was disputed, so it decided its parent, which read Not proven.
  // Kills (review of #2334, A): the file list crediting the part. An added file does not show that the named function is in it.
  it("leaves its parent's own decision, and an added file does not prove the part, which says why", () => {
    for (const text of [IN_FILE, `The memoized clamp function is added in ${SOURCE}.`, `The tests are added in the new file ${TEST_FILE}.`]) {
      const { parent, part } = table({ text });
      expect(parent.result, text).toBe("proven");
      expect(part.result, text).not.toBe("proven");
      expect(part.ruleVerdict, text).toMatchObject({ kind: "test", result: "checked_not_proven" });
      expect(part.ruleVerdict?.words, text).toMatch(/not proven/iu);
      expect(part.notes, text).toContain("implementation detail: does not decide the parent");
    }
  });
  // Kills: the credit that was there on fb4ffb9c4 (tag placement, read as placement) removed with the new one.
  it("a confirmed placement row is still Proven by the file list", () => {
    expect(table({ tag: "placement" }).part.ruleVerdict).toMatchObject({ kind: "change", result: "proven", reason: "placement_added" });
  });
  // Kills (B): a parent Proven while the file list says the part is wrong; one contradicted path hidden by another that holds.
  it("a part the file list contradicts decides its parent", () => {
    const cases: Array<{ files: Record<string, State>; text?: string }> = [
      { files: { [SOURCE]: "edited" } }, { files: { [SOURCE]: "removed" } }, { files: { "lib/other.mjs": "added" } }, { files: {} },
      { files: { [SOURCE]: "added", [TEST_FILE]: "edited" }, text: `The code is added in ${SOURCE} and ${TEST_FILE}.` }, { files: { "lib/other.mjs": "added" }, text: `The code is added in repo/clamp/${SOURCE} and ${TEST_FILE}.` },
    ];
    for (const one of cases) {
      const { parent, part } = table(one);
      expect(part.result, JSON.stringify(one)).not.toBe("proven");
      expect(parent.result, JSON.stringify(one)).not.toBe("proven");
    }
  });
  // Owner 12-24: the parent keeps its own decision only while nothing contradicts the part. Kills: a workspace path (`repo/<name>/<path>`) never looked up, or matched in another repository or against a real `repo/` folder.
  it("a workspace path is looked up in the repository it names, and any doubt holds the parent", () => {
    const text = `The clamp function is added in the new file repo/clamp/${SOURCE}.`;
    const inFolder = `repo/clamp/${SOURCE}`;
    const held: Array<{ files: Record<string, State>; repositories?: Record<string, string> }> = [
      { files: { [SOURCE]: "edited" } }, { files: { [SOURCE]: "removed" } }, { files: { [SOURCE]: "removed", "lib/moved.mjs": "edited" } }, { files: { "lib/other.mjs": "added" } }, { files: {} },
      { files: { [SOURCE]: "added" }, repositories: { [SOURCE]: "web" } }, { files: { [inFolder]: "edited", [SOURCE]: "added" } }, { files: { [inFolder]: "added", [SOURCE]: "edited" } },
      { files: { [SOURCE]: "added", "repo/clamp/package.json": "edited" } },
    ];
    for (const one of held) expect(table({ ...one, text }).parent.result, JSON.stringify(one)).not.toBe("proven");
    for (const one of [{ files: { [SOURCE]: "added" as const } }, { files: { [inFolder]: "added" as const } }, { files: { [SOURCE]: "added" as const, "lib/a.ts": "edited" as const }, repositories: { "lib/a.ts": "web" } }]) {
      const { merge, parent, part } = table({ ...one, text });
      expect(parent.result, JSON.stringify(one)).toBe("proven");
      expect(part.result, JSON.stringify(one)).not.toBe("proven");
      expect(merge, JSON.stringify(one)).toMatchObject({ notProvenCount: 1 });
      for (const weak of [{ parentReview: false }, { passedOnOld: true }, { parentTests: null }]) expect(table({ ...one, ...weak, text }).parent.result, JSON.stringify([one, weak])).not.toBe("proven");
    }
  });
  // Kills: words that say the file was there before, beside a list that shows it as new, read as no contradiction.
  it("an 'existing file' the change adds holds the parent", () => {
    for (const path of [TEST_FILE, `repo/clamp/${TEST_FILE}`]) expect(table({ text: `Tests are added to the existing file ${path}.` }).parent.result, path).not.toBe("proven");
  });
  // Delta review of #2334. Kills: a path the reader leaves out (a sixth one, one with ../) read as nothing to contradict.
  it("a path that was never looked up holds the parent where the list is known", () => {
    const five = ["a", "b", "c", "d", "e"].map((name) => `lib/${name}.mjs`);
    const files: Record<string, State> = { ...Object.fromEntries(five.map((path) => [path, "added" as const])), [SOURCE]: "edited" };
    for (const text of [`The code is added in ${five.join(", ")} and ${SOURCE}.`, `The clamp function is added in ../${SOURCE}.`]) {
      expect(table({ text, files }).parent.result, text).not.toBe("proven");
      expect(table({ text, files: null }).parent.result, text).toBe("proven");
    }
  });
  // Delta review of #2334. Kills: the part left out of a parent that has no measured, reviewed test of its own (the parent then read Proven from its other parts alone).
  it("a parent with no proof of its own is still held by the part", () => {
    expect(table({ parentTests: [OK] }).parent.result).toBe("proven");
    for (const parentTests of [null, ["test/gone.test.js::clamps"]]) expect(table({ parentTests }).parent.result, JSON.stringify(parentTests)).not.toBe("proven");
  });
  // Kills (B): a list that is not known, or a workspace path of a file that was added, read as a contradiction (the lost rows of the beta), or as proof of the part.
  it("an unknown list or a workspace path of an added file is no contradiction: the parent keeps its own measured, reviewed decision", () => {
    const cases = [{ files: null }, { text: `The clamp function is added in the new file repo/clamp/${SOURCE}.` }];
    for (const one of cases) {
      const { parent, part } = table(one);
      expect(parent.result, JSON.stringify(one)).toBe("proven");
      expect(part.result, JSON.stringify(one)).not.toBe("proven");
      expect(table({ ...one, parentReview: false }).parent.result, JSON.stringify(one)).not.toBe("proven");
      expect(table({ ...one, passedOnOld: true }).parent.result, JSON.stringify(one)).not.toBe("proven");
    }
  });
  // Kills (C): the part marked as a detail that does not decide the merge. A detail the reviewer confirmed is left out of it, as before.
  it("a part not proven still asks for the merge tick", () => {
    for (const one of [{}, { files: null }, { text: `The clamp function is added in the new file repo/clamp/${SOURCE}.` }]) {
      const { merge, parent, part } = table(one);
      expect(parent.result, JSON.stringify(one)).toBe("proven");
      expect(part.implementationDetail, JSON.stringify(one)).toBeUndefined();
      expect(merge, JSON.stringify(one)).toMatchObject({ notProvenCount: 1 });
      expect(merge.detailsNotProven, JSON.stringify(one)).toBeUndefined();
    }
    expect(table({ kinds: ["detail"] }).merge).toMatchObject({ detailsNotProven: 1 });
    expect(table({ kinds: ["detail"] }).merge.notProvenCount).toBeUndefined();
  });
  // Kills: the pair making its parent Proven: the parent needs its own measured and reviewed test.
  it("never carries its parent", () => {
    expect(table({ parentReview: false }).parent.result).not.toBe("proven");
    expect(table({ passedOnOld: true }).parent.result).not.toBe("proven");
  });
  // Kills: a check linked to the row itself being passed over for the file list.
  it("a failing review of a test linked to the row itself still keeps the row from Proven", () => {
    expect(table({ linked: true }).part.result).not.toBe("proven");
  });
  // Kills: the pair read as a CONFIRMED detail (the words no longer asked), or the file list crediting a sentence that says more than a place.
  it("a behaviour row mislabelled detail, read as placement, still decides its parent and is not Proven by a file", () => {
    for (const text of [
      `clamp in the new file ${SOURCE} returns min when the value is below min.`, `The clamp function in ${SOURCE} throws a RangeError when min is greater than max.`,
      `Only admins can call the clamp function added in ${SOURCE}.`, `The clamp function is added in ${SOURCE} and defaults to 10.`,
    ]) {
      const { parent, part } = table({ text });
      expect(part.result, text).not.toBe("proven");
      expect(parent.result, text).not.toBe("proven");
    }
  });
  it("words that add anything to the place are no placement, even where they read as a detail", () => {
    for (const text of [`The clamp function is added in the new file ${SOURCE} using the same helper as total.`, `The clamp function is added in the new file ${SOURCE}, exported from src/index.js.`]) expect(table({ text }).part.result, text).not.toBe("proven");
  });
  // Review of #2334. Kills: a subject that says none, how many, all, or already there read as a place: the file list shows none of these ("No clamp function is added in lib/clamp.mjs" read Proven because the file was added).
  it("a subject that says more than a place gets no credit from the file list", () => {
    for (const text of [
      `No clamp function is added in ${SOURCE}.`, `No tests are added in ${TEST_FILE}.`, `Neither function is in ${SOURCE}.`, `Five tests are added in ${TEST_FILE}.`, `12 tests are in ${TEST_FILE}.`, `Several test files are in ${TEST_FILE}.`,
      `All tests are in ${TEST_FILE}.`, `Every test is in ${TEST_FILE}.`, `Both functions are in ${SOURCE}.`, `Existing tests are in ${TEST_FILE}.`, `The passing tests are in ${TEST_FILE}.`,
    ]) expect(table({ text }).part.result, text).not.toBe("proven");
    for (const text of [`The tests are in ${TEST_FILE}.`, `The \`clamp\` function is added in \`${SOURCE}\`.`]) expect(table({ text }).part.result, text).not.toBe("proven");
  });
  // Kills: any pair but detail/placement taken for agreement, or one placement answer outvoting another review's kind.
  it("every other disputed pair stays disputed", () => {
    for (const tag of REQUIREMENT_KINDS) for (const kind of REQUIREMENT_KINDS) {
      const claim = { id: "1.1", kind: tag };
      const reviewed = new Map([["1.1", { kinds: [kind] }]]);
      const agreed = tag === "detail" && kind === "placement";
      expect(detailReadAsPlacement(claim, reviewed), `${tag}/${kind}`).toBe(agreed);
      expect(disputedKind(claim, reviewed), `${tag}/${kind}`).toBe(tag !== kind && !agreed);
      expect(confirmedKindOf(claim, reviewed), `${tag}/${kind}`).toBe(tag === kind ? tag : undefined);
    }
    for (const kind of ["behaviour", "keep", "file-text", "run-inclusion"] as const) {
      expect(disputedKind({ id: "1.1", kind: "detail" }, new Map([["1.1", { kinds: ["placement", kind] }]])), kind).toBe(true);
      for (const kinds of [[kind], ["placement", kind]] as const) {
        const { parent, part } = table({ kinds });
        expect(part.result, kinds.join("+")).not.toBe("proven");
        expect(parent.result, kinds.join("+")).not.toBe("proven");
      }
    }
  });
});
