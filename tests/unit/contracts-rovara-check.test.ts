// TE-B4: the one "Rovara" Check's conclusion (testing plan O48) and its words. Pure: the table, the precedence, the bounds, refusal of bad input, no echoed input.
import { describe, expect, it } from "vitest";
import { PROVEN_6_OF_6, standing } from "../support/rovara-check-proof.js";
import {
  MERGE_PROOF_STATES, ROVARA_CHECK_NAME, ROVARA_CHECK_STALE_MS, ROVARA_CHECK_TEXT_MAX, ROVARA_CHECK_TITLE_MAX, rovaraCheckOf, withoutOwnRovaraCheck, type ChangeRequestStatus, type RovaraCheckInput,
} from "../../packages/contracts/src/index.js";

const T0 = Date.parse("2026-11-15T10:00:00.000Z");
const base: RovaraCheckInput = { proof: { kind: "not_judged" }, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: T0, nowMs: T0 + 60_000 };
const of = (over: Partial<RovaraCheckInput>) => rovaraCheckOf({ ...base, ...over });
type Proof = RovaraCheckInput["proof"];
const PROCEED = PROVEN_6_OF_6 satisfies Proof;

// Owner 2026-12-14: green is "Ready to merge" and nothing else (the merge standing the card and the door read); grey is anything unproven, couldn't check or needing review, even where the repository's CI passes; red only a failed full suite.
describe("the conclusion table (O48, owner 2026-12-14)", () => {
  it("proven on a repository with no CI: success, titled with the counts and the no-CI note", () => {
    expect(of({ proof: PROCEED, ci: "none" })).toMatchObject({ status: "completed", conclusion: "success", title: "Proven 6 of 6 by Rovara's checks; no CI on this repository" });
  });
  it("proven with CI passing: success", () => {
    expect(of({ proof: PROCEED, ci: "passing" })).toMatchObject({ status: "completed", conclusion: "success", title: "Proven 6 of 6 by Rovara's checks" });
  });
  it("2 of 6 proven with CI passing: neutral, never green on the CI alone", () => {
    expect(of({ proof: standing("partly", { total: 6, proven: 2 }), ci: "passing" })).toMatchObject({ status: "completed", conclusion: "neutral", title: "Review needed: 2 of 6 proven" });
  });
  it("2 of 6 proven with no CI: neutral too", () => {
    expect(of({ proof: standing("partly", { total: 6, proven: 2 }), ci: "none" })).toMatchObject({ conclusion: "neutral", title: "Review needed: 2 of 6 proven" });
  });
  it("a failed full suite is failure, whatever the proof says", () => {
    for (const proof of [PROCEED, standing("partly", { total: 6, proven: 2 }), { kind: "not_judged" }] satisfies Proof[]) expect(of({ proof, fullSuite: "failed" })).toMatchObject({ conclusion: "failure", title: "The full suite failed." });
    expect(of({ fullSuite: "failed", ci: "none" }).conclusion).toBe("failure");
  });
  it("detail-only: the unproven rows are implementation details, so it is success, and the title says how many", () => {
    const detailOnly = standing("proven", { total: 5, proven: 5, detailsNotProven: 2 });
    expect(of({ proof: detailOnly })).toMatchObject({ conclusion: "success", title: "Proven 5 of 5 by Rovara's checks; 2 implementation details not proven (does not decide the merge)" });
    expect(of({ proof: standing("proven", { total: 5, proven: 5, detailsNotProven: 1 }), ci: "none" }).title).toBe("Proven 5 of 5 by Rovara's checks; 1 implementation detail not proven (does not decide the merge); no CI on this repository");
  });
  it("a test review still being asked: in progress (the card says Checking), and neutral 'could not finish' once past its time (W9)", () => {
    const checking = of({ proof: standing("checking", { total: 6, proven: 4 }) });
    expect(checking).toMatchObject({ status: "in_progress", title: "Rovara is still checking the tests" });
    expect(checking.conclusion).toBeUndefined();
    expect(of({ proof: standing("checking", { total: 6, proven: 4 }), nowMs: T0 + ROVARA_CHECK_STALE_MS + 1 })).toMatchObject({ status: "completed", conclusion: "neutral", title: "Rovara could not finish in time (it does not block the merge)" });
    expect(of({ proof: standing("checking", { total: 6, proven: 4 }), stopped: true })).toMatchObject({ status: "completed", conclusion: "neutral" });
  });
  it.each([
    ["none proven", standing("none", { total: 6, proven: 0 }), "Review needed: 0 of 6 proven"],
    ["no requirement at all", standing("none", { total: 0, proven: 0 }), "Review needed: the plan names no requirement, so nothing is proven"],
    ["couldn't check", standing("could_not_check", { total: 6, proven: 3, couldNotCheck: 3 }), "Review needed: Rovara couldn't check 3 of 6"],
    ["all proven but a check gave no result", standing("could_not_check", { total: 6, proven: 6, noResultChecks: 2 }), "Review needed: all 6 proven, but 2 checks gave no result"],
    ["a requirement failed", standing("failed", { total: 6, proven: 5, failed: 1 }), "Review needed: 1 of 6 requirements failed"],
    ["only a check failed", standing("failed", { total: 6, proven: 6, failedChecks: 1 }), "Review needed: 1 check failed"],
    ["the proof could not be read", { kind: "standing", state: "could_not_check" }, "Review needed: Rovara has not finished reading the proof"],
    ["no proof record", { kind: "standing", state: "could_not_check", noRecord: true }, "Review needed: Rovara has no proof record for this change"],
  ] as const satisfies ReadonlyArray<readonly [string, Proof, string]>)("%s: neutral, titled with the counts", (_label, proof, title) => {
    for (const ci of ["passing", "none"] as const) expect(of({ proof, ci })).toMatchObject({ status: "completed", conclusion: "neutral", title });
  });
  it("proven but the head's CI is not passing: a warning (neutral), never green", () => {
    expect(of({ proof: PROCEED, ci: "failing" })).toMatchObject({ conclusion: "neutral", title: "Proven 6 of 6 by Rovara's checks, but your CI is failing (it does not block the merge)" });
    expect(of({ proof: PROCEED, ci: "pending" }).conclusion).toBe("neutral");
    expect(of({ proof: PROCEED, ci: "required_missing" }).conclusion).toBe("neutral");
  });
  it("a project checked in Rovara's sandbox only by choice follows the proof, and says so", () => {
    expect(of({ proof: PROCEED, ciMode: "sandbox_only", ci: "none" })).toMatchObject({ conclusion: "success", title: "Proven 6 of 6 by Rovara's checks; no CI on this repository" });
    expect(of({ proof: PROCEED, ciMode: "sandbox_only", ci: "passing" })).toMatchObject({ conclusion: "success", title: "Proven 6 of 6 by Rovara's checks; checked in Rovara's sandbox only" });
    expect(of({ proof: standing("partly", { total: 6, proven: 2 }), ciMode: "sandbox_only", ci: "none" }).conclusion).toBe("neutral");
  });
  it.each([
    ["rovara_problem", { problem: "rovara_problem" }],
    ["not run", { problem: "not_run" }],
    ["CI not readable", { ci: "unreadable" }],
  ] as const)("%s: neutral, whatever the proof says", (_label, over) => {
    for (const proof of [PROCEED, { kind: "not_judged" }] satisfies Proof[]) {
      expect(of({ ...over, proof })).toMatchObject({ status: "completed", conclusion: "neutral" });
    }
  });
  it("a full suite that could not run is neutral and one still running is in progress, before the proof", () => {
    expect(of({ proof: PROCEED, fullSuite: "not_run" })).toMatchObject({ conclusion: "neutral", title: "Full suite not run (it does not block the merge)" });
    expect(of({ proof: PROCEED, fullSuite: "pending" })).toMatchObject({ status: "in_progress" });
  });
  it("a head not judged yet is in progress", () => {
    expect(of({ proof: { kind: "not_judged" } })).toMatchObject({ status: "in_progress", title: "Rovara is checking this change" });
  });
  it("the proof is said in the text, and a verdict never replaces the title", () => {
    const out = of({ proof: PROCEED, verdict: { resultKind: "verified", heading: "Verified · Low risk", body: ["**Changed** 1 file."] } });
    expect(out.title).toBe("Proven 6 of 6 by Rovara's checks");
    expect(out.text).toContain("Verified · Low risk");
    expect(out.text).toContain("**Change proof**\n- Proven 6 of 6 by Rovara's checks.");
  });
  it("the title and the counts are one voice for every state, and each state is covered", () => {
    for (const state of MERGE_PROOF_STATES) {
      const out = of({ proof: standing(state, { total: 6, proven: 3, couldNotCheck: 1, failed: 1 }) });
      // W9: a test review still pending is in progress (the card says Checking); every other state is a finished Check.
      expect(out.status).toBe(state === "checking" ? "in_progress" : "completed");
      expect(out.conclusion).toBe(state === "proven" ? "success" : state === "checking" ? undefined : "neutral");
    }
  });
});

describe("words and bounds", () => {
  it("the name is 'Rovara'", () => {
    expect(ROVARA_CHECK_NAME).toBe("Rovara");
  });
  it.each([
    ["unknown proof kind", { proof: { kind: "maybe" } }],
    ["the old held kind", { proof: { kind: "held", reasons: ["because"], provenCount: 0 } }],
    ["the old proceed kind", { proof: { kind: "proceed", provenCount: 2 } }],
    ["an unknown standing state", { proof: { kind: "standing", state: "green" } }],
    ["unknown ci", { ci: "green" }],
    ["unknown full suite", { fullSuite: "half" }],
    ["unknown problem", { problem: "oops" }],
    ["clock not a number", { nowMs: "soon" }],
    ["negative proven count", { proof: { ...PROCEED, counts: { ...PROCEED.counts, proven: -1 } } }],
    ["an old override field", { proof: PROCEED, override: { by: 42 } }],
  ])("bad input (%s) is a fixed neutral refusal, never a throw or a guess, and echoes nothing", (_label, over) => {
    const refused = rovaraCheckOf({ ...base, ...(over as object) });
    expect(refused).toMatchObject({ status: "completed", conclusion: "neutral" });
    expect(refused.title).toBe("Rovara could not finish");
    for (const word of ["maybe", "because", "green", "half", "oops", "soon"]) expect(JSON.stringify(refused)).not.toContain(word);
  });
});

describe("Rovara's own Check is never read as the customer's CI", () => {
  const status = (checks: ChangeRequestStatus["checks"], requiredChecks: ChangeRequestStatus["requiredChecks"]): ChangeRequestStatus => ({
    id: "1", state: "open", draft: true, headRevision: "a".repeat(40), targetBranch: "main", mergeableState: "clean", checks, requiredChecks, targetHasRequiredChecks: requiredChecks.length > 0, headDefinesChecks: true,
    requestedReviewers: 0, reviews: [],
  } as unknown as ChangeRequestStatus);
  const unit = { name: "unit", state: "completed", conclusion: "success", required: true, url: "", source: "15368" } as const;
  const ours = { name: "Rovara", state: "completed", conclusion: "failure", required: true, url: "", source: "999" } as const;
  it("keeps a check named 'Rovara' from another app (a customer's own job)", () => {
    const theirs = { ...ours, source: "123" };
    expect(withoutOwnRovaraCheck(status([theirs], []), "999").checks).toEqual([theirs]);
  });
  it("the only required check being ours leaves no required checks", () => {
    const out = withoutOwnRovaraCheck(status([{ ...unit, required: false }, ours], [{ name: "Rovara" }]), "999");
    expect(out.requiredChecks).toEqual([]);
    expect(out.targetHasRequiredChecks).toBe(false);
    expect(out.checks.every((check) => check.name !== "Rovara")).toBe(true);
  });
  it("no source known: the status is returned unchanged (same object)", () => {
    const input = status([unit, ours], [{ name: "Rovara" }]);
    expect(withoutOwnRovaraCheck(input, undefined)).toBe(input);
  });
});

// L4-C B4: with a verdict the Check says the description's words; the verdict is words only and never moves the conclusion.
describe("the verdict in the Check (L4-C B4)", () => {
  const verdict = { resultKind: "verified", heading: "Verified · Low risk · nothing extra to check", body: ["**Changed** 4 files, +86 -12.", "**Needs you** The normal code review. Nothing else."] };
  // Mutant C1: the verdict changes a conclusion. Killed by the loop: every input gives the same status and conclusion with and without a verdict.
  it("never changes the status or the conclusion, for any input of the table", () => {
    const inputs: Array<Partial<RovaraCheckInput>> = [
      {}, { proof: PROCEED }, { problem: "rovara_problem" }, { problem: "not_run" },
      { ci: "unreadable" }, { ci: "none" }, { fullSuite: "failed" }, { fullSuite: "pending", proof: PROCEED }, { fullSuite: "not_run", proof: PROCEED }, { ciMode: "sandbox_only", proof: PROCEED }, { stopped: true }, { nowMs: T0 + ROVARA_CHECK_STALE_MS + 1 },
    ];
    for (const over of inputs) {
      const without = of(over);
      const withIt = of({ ...over, verdict });
      expect(withIt.status, JSON.stringify(over)).toBe(without.status);
      expect(withIt.conclusion, JSON.stringify(over)).toBe(without.conclusion);
    }
  });
  it("is bounded, and a verdict that does not fit is left out: the Check is exactly what it was, never refused and never another conclusion", () => {
    const long = of({ proof: PROCEED, verdict: { ...verdict, body: Array.from({ length: 200 }, () => "x".repeat(2_000)) } });
    expect(long.text.length).toBeLessThanOrEqual(ROVARA_CHECK_TEXT_MAX);
    expect(Array.from(long.title).length).toBeLessThanOrEqual(ROVARA_CHECK_TITLE_MAX);
    const plain = of({ proof: PROCEED });
    for (const bad of [{ ...verdict, heading: "a<b" }, { ...verdict, heading: "x".repeat(ROVARA_CHECK_TITLE_MAX + 1) }, { ...verdict, body: ["<!-- hide -->"] }, { ...verdict, body: ["a\nb"] }, { ...verdict, extra: 1 }, { ...verdict, body: Array.from({ length: 601 }, () => "x") }, "not an object"]) {
      const dropped = of({ proof: PROCEED, verdict: bad as never });
      expect(dropped).toEqual(plain);
      expect(JSON.stringify(dropped)).not.toContain("hide");
    }
    // Even for a failed full suite: a malformed verdict never turns a failure into a neutral Check.
    expect(of({ fullSuite: "failed", verdict: { ...verdict, heading: "a<b" } }).conclusion).toBe("failure");
  });
});
