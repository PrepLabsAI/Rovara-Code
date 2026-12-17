// Owner 2026-12-14: the GitHub "Rovara" Check's colour is the SAME merge standing the card (`mergeProofStateOf`) and the door (`mergeProofStandingOf` -> `mergeProofRefusal`) read, so the three always agree.
// Green is exactly where the card reads "Ready to merge" and the door asks nothing (no tick, no reason, no pending review); grey is everything else; red only a failed full suite.
import { describe, expect, it } from "vitest";
import {
  CHECKING_TESTS_TITLE, EMPTY_PROOF, ROVARA_PROOF_UNREAD, mergeAskOf, mergeProofRefusal, mergeProofStandingOf, mergeProofStateOf, rovaraCheckOf, rovaraProofOf, type ProofCheck, type ProofRequirement, type ProofSummary, type RovaraCheckInput,
} from "../../packages/contracts/src/index.js";

const requirement = (id: string, state: "proven" | "not_proven" | "could_not_check" | "failed", extra: Partial<ProofRequirement> = {}): ProofRequirement => ({
  id, text: `Requirement ${id}`, status: state === "proven" ? "proven" : "not_proven", state,
  evidence: state === "proven" ? [{ kind: "check", label: "unit test", link: "" }] : [], ...(state === "proven" ? { provenBy: "test" as const } : {}), ...extra,
});
const proofOf = (requirements: ProofRequirement[], checks: ProofCheck[] = []): ProofSummary => ({ ...EMPTY_PROOF, level: requirements.every((entry) => entry.status === "proven") ? "proven" : "not_proven", requirements, checks });
const DETAIL = { implementationDetail: true as const };
const noResultCheck: ProofCheck = { name: "lint", result: "could_not_run", link: "", coversNoRequirement: true };

type Case = { label: string; proof: ProofSummary | undefined; noCi?: boolean };
const CASES: Case[] = [
  { label: "all proven", proof: proofOf([requirement("1", "proven"), requirement("2", "proven")]) },
  { label: "all proven, no CI", proof: proofOf([requirement("1", "proven")]), noCi: true },
  { label: "2 of 6 proven", proof: proofOf(["proven", "proven", "not_proven", "not_proven", "not_proven", "not_proven"].map((state, index) => requirement(String(index), state as "proven"))) },
  { label: "none proven", proof: proofOf([requirement("1", "not_proven"), requirement("2", "not_proven")]) },
  { label: "the plan names no requirement", proof: proofOf([]) },
  { label: "one could not be checked", proof: proofOf([requirement("1", "proven"), requirement("2", "could_not_check")]) },
  { label: "none proven and one could not be checked", proof: proofOf([requirement("1", "could_not_check")]) },
  { label: "one failed", proof: proofOf([requirement("1", "proven"), requirement("2", "failed")]) },
  { label: "a failed check", proof: proofOf([requirement("1", "proven")], [{ name: "unit tests", result: "fail", link: "" }]) },
  { label: "a test review is pending", proof: proofOf([requirement("1", "proven"), requirement("2", "not_proven", { reviewPending: true })]) },
  { label: "detail-only: the only unproven row is an implementation detail", proof: proofOf([requirement("1", "proven"), requirement("2", "not_proven", DETAIL)]) },
  { label: "an unproven detail beside an unproven behaviour", proof: proofOf([requirement("1", "proven"), requirement("2", "not_proven"), requirement("3", "not_proven", DETAIL)]) },
  { label: "all proven but a check gave no result, in a repo with no CI", proof: proofOf([requirement("1", "proven")], [noResultCheck]), noCi: true },
  { label: "all proven but a check gave no result, with CI", proof: proofOf([requirement("1", "proven")], [noResultCheck]) },
  { label: "the proof could not be read", proof: undefined },
];

const checkOf = (proof: RovaraCheckInput["proof"], over: Partial<RovaraCheckInput> = {}) => rovaraCheckOf({ proof, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2, ...over });

describe("the Check, the card and the door read one merge standing", () => {
  it.each(CASES)("$label: the Check's colour, the card's state and the door's tick agree", ({ proof, noCi }) => {
    const options = { noCi };
    const card = mergeProofStateOf(proof, options).state;
    expect(rovaraProofOf(proof, options).state).toBe(card);
    const check = checkOf(rovaraProofOf(proof, options));
    // Green exactly where the card is "proven" ("Ready to merge", the primary button).
    expect(check.conclusion === "success").toBe(card === "proven");
    expect(check.conclusion).not.toBe("failure");
    expect(mergeAskOf(proof, options).state).toBe(card);
    if (proof !== undefined) {
      // ... and exactly where the door asks nothing of the person.
      const door = mergeProofRefusal(mergeProofStandingOf(proof, options), {});
      expect(check.conclusion === "success").toBe(door === undefined);
    }
  });

  it("the counts in the title are the card's own counts (detail-only reads 5 of 5 with one detail left out)", () => {
    const proof = proofOf([...Array.from({ length: 5 }, (_, index) => requirement(String(index), "proven")), requirement("d", "not_proven", DETAIL)]);
    expect(checkOf(rovaraProofOf(proof))).toMatchObject({ conclusion: "success", title: "Proven 5 of 5 by Rovara's checks; 1 implementation detail not proven (does not decide the merge)" });
    const partly = proofOf(["proven", "proven", "not_proven", "not_proven", "not_proven", "not_proven"].map((state, index) => requirement(String(index), state as "proven")));
    expect(checkOf(rovaraProofOf(partly)).title).toBe("Review needed: 2 of 6 proven");
  });

  it("a proof that cannot be read, and a task with no proof record, are never green and say which", () => {
    expect(checkOf(rovaraProofOf(undefined))).toMatchObject({ conclusion: "neutral", title: "Review needed: Rovara has not finished reading the proof" });
    expect(checkOf(rovaraProofOf(undefined, { noRecord: true }))).toMatchObject({ conclusion: "neutral", title: "Review needed: Rovara has no proof record for this change" });
    expect(checkOf(ROVARA_PROOF_UNREAD).conclusion).toBe("neutral");
  });

  it("the repository's CI passing never makes an unproven head green, and no CI never keeps a proven one grey", () => {
    const partly = rovaraProofOf(proofOf([requirement("1", "proven"), requirement("2", "not_proven")]));
    expect(checkOf(partly, { ci: "passing" }).conclusion).toBe("neutral");
    expect(checkOf(partly, { ci: "none" }).conclusion).toBe("neutral");
    const proven = rovaraProofOf(proofOf([requirement("1", "proven")]));
    expect(checkOf(proven, { ci: "none" }).conclusion).toBe("success");
  });
});

describe("the code host's own rules", () => {
  const proven = proofOf([requirement("1", "proven")]);
  it("a proven head the host holds is grey, exactly as the card says 'GitHub is holding this'", () => {
    for (const hostHold of ["needs_review", "checks_pending", "blocked", "unknown"] as const) {
      const card = mergeAskOf(proven, { hostHold }).state;
      expect(card).toBe("host_blocked");
      const standing = rovaraProofOf(proven, { hostHold: true });
      expect(standing.state).toBe(card);
      expect(checkOf(standing)).toMatchObject({ conclusion: "neutral", title: "Review needed: the code host is holding this pull request" });
    }
    expect(checkOf(rovaraProofOf(proven, { hostHold: false })).conclusion).toBe("success");
  });
  it("a pending test review or a failed requirement keeps its own state, as the card does", () => {
    const pending = proofOf([requirement("1", "proven"), requirement("2", "not_proven", { reviewPending: true })]);
    const failed = proofOf([requirement("1", "failed")]);
    for (const proof of [pending, failed]) expect(rovaraProofOf(proof, { hostHold: true }).state).toBe(mergeAskOf(proof, { hostHold: "needs_review" }).state);
    // D2 (W9): a pending test review is not a result: the Check is in progress ("Checking"), never a conclusion; a failed requirement is neutral.
    expect(checkOf(rovaraProofOf(pending, { hostHold: true }))).toMatchObject({ status: "in_progress", title: CHECKING_TESTS_TITLE });
    expect(checkOf(rovaraProofOf(pending, { hostHold: true })).conclusion).toBeUndefined();
    expect(checkOf(rovaraProofOf(failed, { hostHold: true })).conclusion).toBe("neutral");
  });
});

describe("a pull request that is not ready right now", () => {
  it("a proven head the card does not read as ready (a conflict, a change requested) is grey, a ready one green", () => {
    const proven = proofOf([requirement("1", "proven")]);
    expect(checkOf(rovaraProofOf(proven, { notReady: true }))).toMatchObject({ conclusion: "neutral" });
    expect(checkOf(rovaraProofOf(proven, { notReady: false })).conclusion).toBe("success");
    expect(checkOf(rovaraProofOf(proven)).conclusion).toBe("success");
  });
  it("an unproven head stays titled by its proof, and the flag never makes it red", () => {
    const partly = proofOf([requirement("1", "proven"), requirement("2", "not_proven")]);
    expect(checkOf(rovaraProofOf(partly, { notReady: true }))).toMatchObject({ conclusion: "neutral", title: "Review needed: 1 of 2 proven" });
  });
});
