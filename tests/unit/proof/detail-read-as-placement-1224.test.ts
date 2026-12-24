// DEEP-CHECK-PROOF-DROP-1224 F2. The planner tagged "The clamp function is added in the new file lib/clamp.mjs" detail; the independent reviewer read it as placement. Both say it is not behaviour, but the pair read as a dispute (Batch TP
// added the placement kind), so the row decided its parent and pulled it down. Now the pair is no dispute; the row's words must still say it is a detail, and the row itself is Proven only by the change's file list or by a
// measured, reviewed test as before. Each case names the mutant it kills.
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, REQUIREMENT_KINDS, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type RequirementKind } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { buildProofTable, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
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
function table(part: { text?: string; tag?: RequirementKind; kinds?: readonly RequirementKind[]; files?: Record<string, State> | null; linked?: boolean; parentReview?: boolean; partReview?: boolean; passedOnOld?: boolean }) {
  const claims: PlanClaim[] = [{ id: "1", text: BEHAVIOUR, kind: "behaviour", children: [{ id: "1.1", text: part.text ?? IN_FILE, kind: part.tag ?? "detail" }] }];
  const states = part.files === null ? undefined : Object.entries(part.files ?? { [SOURCE]: "added", [TEST_FILE]: "added" }).map(([path, state]) => ({ repository: "o/clamp", path, state }));
  const [first, ...others] = part.kinds ?? ["placement"];
  const input = {
    plan: { schemaVersion: 1, title: "Clamp", why: [{ text: "Add clamp.", author: "w" }], notChanging: [], risks: [], decisions: [], claims,
      checks: { proposed: [{ id: "proposed-1", label: "node --test", kind: "test", command: { executable: "node", args: ["--test", TEST_FILE], cwd: ".", timeoutSeconds: 60 } }], proves: { "proposed-1": part.linked === true ? ["1", "1.1"] : ["1"] }, expectOnBase: { "proposed-1": "fail" } },
      provesTests: { "1": [OK], ...(part.linked === true ? { "1.1": [OK] } : {}) } } as unknown as PlanDocument,
    checkResults: [{ checkId: "proposed-1", status: "PASS", testsRan: 1 }], scenarioRows: [], candidateDigest: DIGEST, recordedCheckIds: ["proposed-1"],
    testProof: { schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1,
      items: [{ checkId: "readiness:0", label: "node --test", granularity: "test", test: OK, ...(part.passedOnOld === true ? { verdict: "does_not_prove", reason: "passed_on_old" } : { verdict: "proves_change", reason: "new_code_missing_on_old" }) }] },
    changedTestFiles: [{ repository: "o/clamp", path: TEST_FILE }], changeFileList: states?.map(({ repository, path }) => ({ repository, path })), changeFileStates: states,
    testRules: {
      reviews: { [testReviewKeyForRequirement("proposed-1", "1")]: review(part.parentReview ?? true), [testReviewKeyForRequirement("proposed-1", "1.1")]: review(part.partReview ?? false, others[0]), ...(first === undefined ? {} : { [kindReviewKeyFor("1.1")]: review(true, first) }) },
      testSources: [{ path: TEST_FILE, source: "+test(\"clamps\", () => { assert.equal(clamp(0, 1, 2), 1); });" }], changedSources: [SOURCE],
    },
  } as unknown as ProofTableInput;
  const rows = buildProofTable(input).rows;
  return { parent: rows.find((row) => row.claimId === "1")!, part: rows.find((row) => row.claimId === "1.1")! };
}

describe("a detail the reviewer read as a placement", () => {
  // Reproduces cause A3: on fb4ffb9c4 the part was disputed, so it decided its parent, which read Not proven.
  it("leaves its parent's own decision, and is Proven by the change's file list", () => {
    const { parent, part } = table({});
    expect(parent.result).toBe("proven");
    expect(part.ruleVerdict).toMatchObject({ kind: "change", result: "proven", reason: "placement_added" });
    expect(part.result).toBe("proven");
  });
  // Kills: the pair read as credit with no fact behind it.
  it("gets no credit where the file list does not show the file added, and still does not decide its parent", () => {
    for (const files of [{ [SOURCE]: "edited" }, { [SOURCE]: "removed" }, { "lib/other.mjs": "added" }, null] as const) {
      const { parent, part } = table({ files });
      expect(part.result, JSON.stringify(files)).not.toBe("proven");
      expect(parent.result, JSON.stringify(files)).toBe("proven");
    }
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
    for (const text of [`The tests are in ${TEST_FILE}.`, `The \`clamp\` function is added in \`${SOURCE}\`.`]) expect(table({ text }).part.result, text).toBe("proven");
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
