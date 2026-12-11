// L1 of the full browser checker on hosted (gaps G1, G2, G8, G9): the proof rule for browser scenarios (packages/contracts/src/scenario-proof.ts). Trust-critical: it decides when a passing
// scenario may say "Proven". One table case per rule; the rule it pins and the mutant it kills are named above each. The wiring into the proof table waits for #2062.
import { describe, expect, it } from "vitest";
import type { E2EAssertion } from "../../packages/contracts/src/e2e-node.js";
import {
  SCENARIO_PROOF_REASONS, SCENARIO_PROOF_WORDS, assertionsNameTheClaim, isNegativeAssertion, isPositiveAssertion, scenarioProofOf,
  type ScenarioClaim, type ScenarioOfPlan, type ScenarioProofInput, type ScenarioRound, type ScenarioRoundRow,
} from "../../packages/contracts/src/scenario-proof.js";

const visibleExport = { kind: "visible", testId: "export-csv", equals: true } as const satisfies E2EAssertion;
const hiddenExport = { kind: "visible", testId: "export-csv", equals: false } as const satisfies E2EAssertion;
const exportText = { kind: "text", testId: "export-csv", equals: "Export CSV" } as const satisfies E2EAssertion;

const CLAIM: ScenarioClaim = { claimId: "c1", text: "Admins see an Export CSV button on the orders page" };
const owner = (assertions: readonly E2EAssertion[] = [visibleExport, exportText], steps?: ScenarioOfPlan["steps"]): ScenarioOfPlan => ({ scenarioId: "owner", assertions, ...(steps === undefined ? {} : { steps }) });
const viewer: ScenarioOfPlan = { scenarioId: "viewer", assertions: [hiddenExport] };

const row = (scenarioId: string, status: ScenarioRoundRow["status"], failedAssertion?: ScenarioRoundRow["failedAssertion"]): ScenarioRoundRow => ({ scenarioId, status, ...(failedAssertion === undefined ? {} : { failedAssertion }) });
const round = (status: ScenarioRound["status"], ...rows: ScenarioRoundRow[]): ScenarioRound => ({ status, rows });
const failedVisible = { kind: "visible", expected: "visible" } as const;

/** The owner's example: both scenarios prove one claim; the owner one failed on the base, both pass on the candidate. */
function input(over: Partial<ScenarioProofInput> = {}): ScenarioProofInput {
  return {
    scenarios: [owner(), viewer],
    scenarioProves: { owner: ["c1"], viewer: ["c1"] },
    claims: [CLAIM],
    baseline: round("FAILED", row("owner", "FAILED", failedVisible), row("viewer", "PASSED")),
    candidate: round("PASSED", row("owner", "PASSED"), row("viewer", "PASSED")),
    ...over,
  };
}
const only = (over: Partial<ScenarioProofInput> = {}) => scenarioProofOf(input(over))[0]!;

describe("the proof rule for scenarios: proven", () => {
  // Kills: any mutant that stops returning "proven" for the fail-to-pass pair, or that lists the negative scenario as the proof.
  it("the positive scenario failed on the base and the pair passes on the candidate: proven, and the witness is the positive scenario", () => {
    expect(scenarioProofOf(input())).toEqual([{ claimId: "c1", result: "proven", reason: "failed_before_passes_now", scenarioIds: ["owner"] }]);
  });

  // Kills: requiring the negative scenario to fail on the base too (the plan's correction: it cannot, the button is absent there for everyone).
  it("the negative scenario passing on the base does not stop the claim being proven", () => {
    expect(only().result).toBe("proven");
  });

  it("a text assertion that failed on the base is as good a witness as a visible one", () => {
    const text = { kind: "text", expected: "Export CSV" } as const;
    expect(only({ baseline: round("FAILED", row("owner", "FAILED", text), row("viewer", "PASSED")) }).result).toBe("proven");
  });
});

describe("rule 1: the candidate", () => {
  // Kills: dropping the candidate check, or reading only the first linked scenario (the leak control: the viewer sees the button).
  it("a linked scenario that failed on the candidate fails the claim, even when the positive one passed (control A, leak)", () => {
    expect(only({ candidate: round("FAILED", row("owner", "PASSED"), row("viewer", "FAILED", { kind: "visible", expected: "hidden" })) })).toMatchObject({ result: "failed", reason: "candidate_failed" });
  });

  // Kills: treating a missing candidate row as a pass.
  it("a linked scenario with no candidate row, an UNKNOWN one, or no candidate round is could-not-check, never proven", () => {
    expect(only({ candidate: round("PASSED", row("owner", "PASSED")) })).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(only({ candidate: round("UNKNOWN", row("owner", "PASSED"), row("viewer", "UNKNOWN")) })).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
    expect(only({ candidate: undefined })).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
  });

  // Kills: reading a linked id the plan does not have as a pass.
  it("a linked scenario id the plan does not hold is a scenario with no result", () => {
    expect(only({ scenarioProves: { owner: ["c1"], ghost: ["c1"] } })).toMatchObject({ result: "could_not_check", reason: "candidate_not_run" });
  });

  // Kills: ordering the base checks before the candidate failure.
  it("a failure on the candidate wins over a base that could not run", () => {
    expect(only({ baseline: undefined, candidate: round("FAILED", row("owner", "FAILED", failedVisible), row("viewer", "PASSED")) }).result).toBe("failed");
  });
});

describe("rule 2: failed before", () => {
  // Kills: dropping the base comparison (G2): a scenario that passes on both is not a proof (control B, empty check).
  it("a positive scenario that passed on the base too is checked, not proven: it passes without the change", () => {
    expect(only({ baseline: round("PASSED", row("owner", "PASSED"), row("viewer", "PASSED")) })).toMatchObject({ result: "checked_not_proven", reason: "passes_without_change" });
  });

  // Kills: counting a failure at sign-in or start-up as "failed before".
  it("a base failure with no failed assertion (start-up, sign-in) is could-not-check", () => {
    expect(only({ baseline: round("FAILED", row("owner", "FAILED"), row("viewer", "PASSED")) })).toMatchObject({ result: "could_not_check", reason: "base_failed_before_assertion" });
  });

  // Kills: accepting a failed negative assertion (the element WAS visible on the base) as the witness of a positive claim.
  it("a base failure at a negative assertion is not a positive witness", () => {
    const negativeFailure = round("FAILED", row("owner", "FAILED", { kind: "visible", expected: "hidden" }), row("viewer", "PASSED"));
    expect(only({ baseline: negativeFailure })).toMatchObject({ result: "could_not_check", reason: "base_failed_elsewhere" });
  });

  // Kills: any one of the three unavailable readings of the baseline becoming a pass or a fail.
  it("a baseline that is UNAVAILABLE, UNKNOWN or absent, or a scenario row that is missing or UNKNOWN there, is could-not-check", () => {
    for (const baseline of [round("UNAVAILABLE"), round("UNKNOWN", row("owner", "FAILED", failedVisible)), undefined, round("FAILED", row("viewer", "PASSED")), round("FAILED", row("owner", "UNKNOWN"), row("viewer", "PASSED"))]) {
      expect(only({ baseline })).toMatchObject({ result: "could_not_check", reason: "base_not_run" });
    }
  });

  // Kills: letting an AI-navigated scenario be the witness, or reading its missing base row as "passes without the change".
  it("an AI-navigated scenario never ran on the base: could-not-check, even if a base row for it says FAILED", () => {
    const ai = owner([visibleExport, exportText], [{ kind: "navigate" }, { kind: "agent" }]);
    expect(only({ scenarios: [ai, viewer] })).toMatchObject({ result: "could_not_check", reason: "ai_navigation_not_run_on_base" });
  });

  // Kills: an AI scenario poisoning a claim another positive scenario really proves.
  it("an AI scenario beside a positive scenario that failed on the base does not stop the proof", () => {
    const ai: ScenarioOfPlan = { scenarioId: "ai", assertions: [exportText], steps: [{ kind: "agent" }] };
    const result = only({ scenarios: [owner(), viewer, ai], scenarioProves: { owner: ["c1"], viewer: ["c1"], ai: ["c1"] }, candidate: round("PASSED", row("owner", "PASSED"), row("viewer", "PASSED"), row("ai", "PASSED")) });
    expect(result).toMatchObject({ result: "proven", scenarioIds: ["owner"] });
  });
});

describe("rule 3: a negative alone never proves (G9)", () => {
  // Kills: letting a passing "not visible" prove, whatever the base says.
  it("a claim linked only to a negative scenario is checked, not proven, even with a baseline that failed it", () => {
    const result = only({
      scenarios: [viewer], scenarioProves: { viewer: ["c1"] },
      baseline: round("FAILED", row("viewer", "FAILED", { kind: "visible", expected: "hidden" })), candidate: round("PASSED", row("viewer", "PASSED")),
    });
    expect(result).toMatchObject({ result: "checked_not_proven", reason: "negative_only" });
  });

  // Kills: the negative-only reason being used for a scenario with no negative assertion at all.
  it("a scenario with neither a positive nor a negative assertion says so with its own reason", () => {
    const status: ScenarioOfPlan = { scenarioId: "api", assertions: [{ kind: "http-status", path: "/orders", method: "GET", equals: 200 }] };
    const result = only({ scenarios: [status], scenarioProves: { api: ["c1"] }, baseline: round("PASSED", row("api", "PASSED")), candidate: round("PASSED", row("api", "PASSED")) });
    expect(result).toMatchObject({ result: "checked_not_proven", reason: "no_positive_assertion" });
  });

  // Kills: a negative scenario that "counts only beside a positive one" counting alone when its positive sibling is not proven.
  it("the negative beside a positive that passed on the base proves nothing", () => {
    expect(only({ baseline: round("PASSED", row("owner", "PASSED"), row("viewer", "PASSED")) }).result).toBe("checked_not_proven");
  });
});

describe("rule 4: the check names the requirement (G8)", () => {
  // Kills: dropping the naming rule.
  it("a witness whose assertions name nothing of the claim is checked, not proven", () => {
    expect(only({ claims: [{ claimId: "c1", text: "The orders page shows the Orders heading" }] })).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
  });

  // Kills: requiring the quoted text but matching it loosely, and dropping the quoted-text requirement.
  it("a claim that quotes a text needs a text assertion with exactly that text", () => {
    const quoted = { claimId: "c1", text: 'Admins see a button labelled "Download all orders" on the export page' };
    expect(only({ claims: [quoted] })).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
    const exact = owner([visibleExport, { kind: "text", testId: "export-csv", equals: "Download all orders" }]);
    expect(only({ claims: [quoted], scenarios: [exact, viewer] }).result).toBe("proven");
  });

  // Kills: the quote check applying only to curly quotes, or being case-folded.
  it("curly quotes count and the quoted text is matched exactly, apart from spacing", () => {
    expect(assertionsNameTheClaim([exportText], "Admins see “Export CSV”")).toBe(true);
    expect(assertionsNameTheClaim([exportText], "Admins see “export csv”")).toBe(false);
    expect(assertionsNameTheClaim([exportText], 'Admins see "Export   CSV"')).toBe(true);
  });

  // Kills: matching a word of one or two letters, and a prefix match inside another word.
  it("only a word of three letters or more of the testId counts, and it must be a whole word of the claim", () => {
    const short: E2EAssertion = { kind: "visible", testId: "to-go", equals: true };
    expect(assertionsNameTheClaim([short], "Admins see a to go button")).toBe(false);
    const inside: E2EAssertion = { kind: "visible", testId: "add", equals: true };
    expect(assertionsNameTheClaim([inside], "Admins see the address")).toBe(false);
  });

  // Kills: splitting the testId on `-` only, and being case-sensitive.
  it("the testId is split on dashes and underscores and compared without case, and a plural counts", () => {
    expect(assertionsNameTheClaim([{ kind: "visible", testId: "Order_Export", equals: true }], "admins can export their orders")).toBe(true);
    expect(assertionsNameTheClaim([{ kind: "visible", testId: "orders-total", equals: true }], "Each order shows the total")).toBe(true);
  });

  // Kills: a negative assertion naming the claim in place of a positive one.
  it("only a positive assertion can name the claim", () => {
    expect(assertionsNameTheClaim([hiddenExport], "Admins see an Export CSV button")).toBe(false);
  });

  // Kills: naming checked on any linked scenario rather than the one that failed on the base.
  it("the naming is read on the scenario that failed on the base, not on a sibling", () => {
    const unrelated = owner([{ kind: "visible", testId: "widget-panel", equals: true }]);
    const sibling: ScenarioOfPlan = { scenarioId: "sibling", assertions: [exportText] };
    const result = only({
      scenarios: [unrelated, sibling, viewer], scenarioProves: { owner: ["c1"], sibling: ["c1"], viewer: ["c1"] },
      candidate: round("PASSED", row("owner", "PASSED"), row("sibling", "PASSED"), row("viewer", "PASSED")),
      baseline: round("FAILED", row("owner", "FAILED", failedVisible), row("sibling", "PASSED"), row("viewer", "PASSED")),
    });
    expect(result).toMatchObject({ result: "checked_not_proven", reason: "does_not_name_requirement" });
  });
});

describe("the claims", () => {
  // Kills: reading a scenario's link by its position instead of by claim id, and giving a claim no scenario touches a verdict.
  it("each claim is judged on its own scenarios, in the order of the claims, and a claim with none has no verdict", () => {
    const second: ScenarioClaim = { claimId: "c2", text: "The orders page shows the Orders heading" };
    const heading: ScenarioOfPlan = { scenarioId: "heading", assertions: [{ kind: "visible", testId: "orders-heading", equals: true }] };
    const result = scenarioProofOf(input({
      scenarios: [owner(), viewer, heading], scenarioProves: { owner: ["c1"], viewer: ["c1"], heading: ["c2"] }, claims: [CLAIM, second, { claimId: "c3", text: "Nothing links here" }],
      baseline: round("FAILED", row("owner", "FAILED", failedVisible), row("viewer", "PASSED"), row("heading", "PASSED")),
      candidate: round("PASSED", row("owner", "PASSED"), row("viewer", "PASSED"), row("heading", "PASSED")),
    }));
    expect(result.map((verdict) => [verdict.claimId, verdict.result])).toEqual([["c1", "proven"], ["c2", "checked_not_proven"]]);
  });

  // Kills: a verdict that changes when the input is read twice (the rule keeps no state) and one that mutates its input.
  it("the rule is pure: the same input gives the same verdicts and the input is left as it was", () => {
    const given = input();
    const before = JSON.stringify(given);
    expect(scenarioProofOf(given)).toEqual(scenarioProofOf(given));
    expect(JSON.stringify(given)).toBe(before);
  });
});

describe("the words", () => {
  it("every reason has one fixed sentence with no placeholder", () => {
    expect(Object.keys(SCENARIO_PROOF_WORDS).sort()).toEqual([...SCENARIO_PROOF_REASONS].sort());
    for (const sentence of Object.values(SCENARIO_PROOF_WORDS)) expect(sentence).not.toMatch(/[{}<>$]|\bundefined\b/u);
    expect(SCENARIO_PROOF_WORDS.failed_before_passes_now).toBe("Browser check: failed before, passes now");
    expect(SCENARIO_PROOF_WORDS.does_not_name_requirement).toContain("does not name what the requirement names");
  });

  it("assertion polarity: visible true, text and csv are positive; visible false is negative; the rest are neither", () => {
    const csv: E2EAssertion = { kind: "csv", downloadName: "o.csv", columns: ["id"], rows: [] };
    expect([visibleExport, exportText, csv].every(isPositiveAssertion)).toBe(true);
    expect(isNegativeAssertion(hiddenExport)).toBe(true);
    expect([hiddenExport, { kind: "http-status", path: "/x", method: "GET", equals: 200 } as const].some(isPositiveAssertion)).toBe(false);
    expect(isNegativeAssertion(visibleExport)).toBe(false);
  });
});
