import type { E2EAssertion } from "./e2e-node.js";

/**
 * The proof rule for browser and API scenarios (L1 of the full browser checker on hosted; gaps G1, G2, G8, G9). A pure function: it reads nothing, writes nothing and runs nothing.
 *
 * A scenario proves a requirement only when it really verifies it:
 *
 *  1. Candidate: every scenario linked to the claim PASSED on the candidate round. One that FAILED there fails the claim; one with no result is "could not check".
 *  2. Base: at least one linked scenario with a positive assertion (`visible` true, `text`, `csv`) FAILED on the baseline round, at an assertion, and not at start-up or sign-in.
 *  3. A negative-only scenario (`visible` false) never proves. It passes on the base build by nature, so it counts only beside a positive scenario that meets rule 2. The pair is the
 *     honest reading of "admins see it, members do not": the positive one fails on the base, the negative one holds on the candidate.
 *  4. Naming: the positive assertion that carries the proof names what the claim names. A `text` assertion's `equals`, or a word of three letters or more from a `testId` (split on
 *     `-` and `_`), appears in the claim's text; when the claim quotes a text, a `text` assertion with that text is required. No match: checked, not proven.
 *  5. A baseline that is `UNAVAILABLE`, `UNKNOWN` or absent, and a scenario that navigates with AI (the baseline never runs the model), is "could not check": never proven, never a stop.
 *
 * The scenarios are the plan's, frozen with the approved plan: nothing here reads a scenario from anywhere else, and nothing here can change one. The baseline stays proof input only; it
 * never gates and this module has no way to make it.
 */

/** The four results of one claim. */
export const SCENARIO_PROOF_RESULTS = ["proven", "checked_not_proven", "failed", "could_not_check"] as const;
export type ScenarioProofResult = (typeof SCENARIO_PROOF_RESULTS)[number];

/** Why a claim has the result it has: a fixed code, so a sentence is never built from a scenario's or a claim's own words. */
export const SCENARIO_PROOF_REASONS = [
  "failed_before_passes_now",
  "candidate_failed",
  "candidate_not_run",
  "passes_without_change",
  "negative_only",
  "no_positive_assertion",
  "does_not_name_requirement",
  "base_not_run",
  "base_failed_before_assertion",
  "base_failed_elsewhere",
  "ai_navigation_not_run_on_base",
] as const;
export type ScenarioProofReason = (typeof SCENARIO_PROOF_REASONS)[number];

/** The fixed sentences. Each is plain words with no scenario or claim text in it. */
export const SCENARIO_PROOF_WORDS: Readonly<Record<ScenarioProofReason, string>> = {
  failed_before_passes_now: "Browser check: failed before, passes now",
  candidate_failed: "Browser check: it fails on the change",
  candidate_not_run: "Browser check: the check did not run on the change",
  passes_without_change: "Checked, not proven: it passes without the change",
  negative_only: "Checked, not proven: the check only shows something is absent, and that is true without the change",
  no_positive_assertion: "Checked, not proven: the check does not assert anything the change adds",
  does_not_name_requirement: "Checked, not proven: the check does not name what the requirement names",
  base_not_run: "Could not check: the check did not run on the unchanged code",
  base_failed_before_assertion: "Could not check: the check did not get as far as its assertions on the unchanged code",
  base_failed_elsewhere: "Could not check: on the unchanged code the check failed at something other than what the change adds",
  ai_navigation_not_run_on_base: "Could not check: this check navigates with AI, which does not run on the unchanged code",
};

/** What a scenario row of either round says, cut to what the rule reads (`E2EDisplayScenario`). */
export interface ScenarioRoundRow {
  scenarioId: string;
  status: "PASSED" | "FAILED" | "UNKNOWN";
  /** Present when the row failed AT an assertion (`expected` is "visible" or "hidden" for a `visible` assertion). A failed row without it failed at start-up or sign-in. */
  failedAssertion?: { kind: E2EAssertion["kind"]; expected: string } | undefined;
}

/** A round of scenarios: the baseline round's `status` is the round's own (`UNAVAILABLE` holds no rows). */
export interface ScenarioRound {
  status: "PASSED" | "FAILED" | "UNKNOWN" | "UNAVAILABLE";
  rows: readonly ScenarioRoundRow[];
}

/** A scenario of the approved plan, cut to what the rule reads. A step of kind `agent` is AI navigation. */
export interface ScenarioOfPlan {
  scenarioId: string;
  assertions: readonly E2EAssertion[];
  steps?: readonly { kind: string }[] | undefined;
}

export interface ScenarioClaim {
  claimId: string;
  text: string;
}

export interface ScenarioProofInput {
  scenarios: readonly ScenarioOfPlan[];
  /** The plan's `scenarioProves`: scenario id to the claim ids it proves. */
  scenarioProves: Readonly<Record<string, readonly string[]>>;
  claims: readonly ScenarioClaim[];
  /** The baseline round, or undefined when none was recorded. */
  baseline: ScenarioRound | undefined;
  /** The candidate round, or undefined when none was recorded. */
  candidate: ScenarioRound | undefined;
}

export interface ScenarioProofVerdict {
  claimId: string;
  result: ScenarioProofResult;
  reason: ScenarioProofReason;
  /** The linked scenarios that carry the verdict: the ones that failed before and pass now for `proven`, every linked scenario otherwise. */
  scenarioIds: string[];
}

const MIN_WORD_LENGTH = 3;

/** A positive assertion says something IS there. `visible` true, `text` and `csv` are positive; `visible` false and every other kind are not. */
export function isPositiveAssertion(assertion: E2EAssertion): boolean {
  return assertion.kind === "text" || assertion.kind === "csv" || (assertion.kind === "visible" && assertion.equals);
}

/** A negative assertion says something is NOT there: `visible` false. */
export function isNegativeAssertion(assertion: E2EAssertion): boolean {
  return assertion.kind === "visible" && !assertion.equals;
}

const isAiNavigation = (scenario: ScenarioOfPlan) => (scenario.steps ?? []).some((step) => step.kind === "agent");

/** Lower-case words of a text, split on anything that is not a letter or a digit. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
}

const singular = (word: string) => (word.length > MIN_WORD_LENGTH && word.endsWith("s") ? word.slice(0, -1) : word);

/** The texts a claim quotes, between straight or curly double quotes. */
function quotedTextsOf(claimText: string): string[] {
  return [...claimText.matchAll(/"([^"]+)"|“([^”]+)”/gu)].map((match) => (match[1] ?? match[2] ?? "").trim()).filter((text) => text.length > 0);
}

const normalised = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * Whether a positive assertion of a scenario names what the claim names (G8). A `testId` names it when a word of three letters or more of the id (split on `-` and `_`) is a word of the
 * claim; a `text` names it when its `equals` is quoted by the claim, or appears in it. When the claim quotes texts, each quoted text needs a `text` assertion with exactly that text,
 * among the scenario's positive assertions.
 */
export function assertionsNameTheClaim(assertions: readonly E2EAssertion[], claimText: string): boolean {
  const positives = assertions.filter(isPositiveAssertion);
  const quoted = quotedTextsOf(claimText);
  const texts = positives.flatMap((assertion) => (assertion.kind === "text" ? [normalised(assertion.equals)] : []));
  if (quoted.some((text) => !texts.includes(normalised(text)))) return false;
  const claimWords = new Set(wordsOf(claimText).flatMap((word) => [word, singular(word)]));
  const lowerClaim = normalised(claimText).toLowerCase();
  return positives.some((assertion) => {
    if (assertion.kind === "text") {
      const text = normalised(assertion.equals).toLowerCase();
      return text.length > 0 && lowerClaim.includes(text);
    }
    if (assertion.kind === "visible") {
      return assertion.testId.split(/[-_]+/u).filter((word) => word.length >= MIN_WORD_LENGTH).some((word) => claimWords.has(word.toLowerCase()) || claimWords.has(singular(word.toLowerCase())));
    }
    return false;
  });
}

/** What the baseline round says of one scenario, for the rule. */
type BaseState = "failed_at_positive" | "failed_elsewhere" | "failed_before_assertion" | "passed" | "not_run";

function baseStateOf(scenario: ScenarioOfPlan, baseline: ScenarioRound | undefined): BaseState {
  if (baseline === undefined || baseline.status === "UNAVAILABLE" || baseline.status === "UNKNOWN") return "not_run";
  const row = baseline.rows.find((candidate) => candidate.scenarioId === scenario.scenarioId);
  if (row === undefined || row.status === "UNKNOWN") return "not_run";
  if (row.status === "PASSED") return "passed";
  const failed = row.failedAssertion;
  if (failed === undefined) return "failed_before_assertion";
  const positive = failed.kind === "text" || failed.kind === "csv" || (failed.kind === "visible" && failed.expected === "visible");
  return positive ? "failed_at_positive" : "failed_elsewhere";
}

/** The verdict of one claim, from the scenarios linked to it. Needs at least one linked scenario. */
function verdictOf(claim: ScenarioClaim, linked: readonly ScenarioOfPlan[], input: ScenarioProofInput): ScenarioProofVerdict {
  const all = linked.map((scenario) => scenario.scenarioId);
  const verdict = (result: ScenarioProofResult, reason: ScenarioProofReason, scenarioIds: string[] = all): ScenarioProofVerdict => ({ claimId: claim.claimId, result, reason, scenarioIds });

  // Rule 1: every linked scenario passed on the candidate. A failure is the claim's failure; a scenario with no result is never read as a pass.
  const candidateOf = (scenario: ScenarioOfPlan) => input.candidate?.rows.find((row) => row.scenarioId === scenario.scenarioId)?.status;
  if (linked.some((scenario) => candidateOf(scenario) === "FAILED")) return verdict("failed", "candidate_failed");
  if (linked.some((scenario) => candidateOf(scenario) !== "PASSED")) return verdict("could_not_check", "candidate_not_run");

  // Rule 3: a positive scenario is one with at least one positive assertion. With none, the claim has only a negative to stand on, and a negative passes on the base build by nature.
  const positive = linked.filter((scenario) => scenario.assertions.some(isPositiveAssertion));
  if (positive.length === 0) return verdict("checked_not_proven", linked.some((scenario) => scenario.assertions.some(isNegativeAssertion)) ? "negative_only" : "no_positive_assertion");

  // Rule 2 and 5: a positive scenario that failed on the base at a positive assertion is the witness. An AI-navigated scenario is never one (the baseline never runs it).
  const states = positive.map((scenario) => ({ scenario, state: isAiNavigation(scenario) ? ("not_run" as const) : baseStateOf(scenario, input.baseline), ai: isAiNavigation(scenario) }));
  const witnesses = states.filter((entry) => entry.state === "failed_at_positive").map((entry) => entry.scenario);
  if (witnesses.length === 0) {
    const unchecked = states.filter((entry) => entry.state !== "passed");
    if (unchecked.length === 0) return verdict("checked_not_proven", "passes_without_change");
    if (unchecked.some((entry) => entry.state === "failed_before_assertion")) return verdict("could_not_check", "base_failed_before_assertion");
    if (unchecked.some((entry) => entry.state === "failed_elsewhere")) return verdict("could_not_check", "base_failed_elsewhere");
    return verdict("could_not_check", unchecked.every((entry) => entry.ai) ? "ai_navigation_not_run_on_base" : "base_not_run");
  }

  // Rule 4 (G8): the witness must name what the claim names.
  const naming = witnesses.filter((scenario) => assertionsNameTheClaim(scenario.assertions, claim.text));
  if (naming.length === 0) return verdict("checked_not_proven", "does_not_name_requirement");
  return verdict("proven", "failed_before_passes_now", naming.map((scenario) => scenario.scenarioId));
}

/**
 * One verdict per claim that has at least one linked scenario, in the order of `claims`. A claim no scenario is linked to has no verdict here (a check of another kind carries it).
 * A linked scenario id that is not a scenario of the plan counts as a scenario with no candidate result.
 */
export function scenarioProofOf(input: ScenarioProofInput): ScenarioProofVerdict[] {
  const byId = new Map(input.scenarios.map((scenario) => [scenario.scenarioId, scenario]));
  const verdicts: ScenarioProofVerdict[] = [];
  for (const claim of input.claims) {
    const linkedIds = Object.entries(input.scenarioProves).filter(([, claimIds]) => claimIds.includes(claim.claimId)).map(([scenarioId]) => scenarioId);
    if (linkedIds.length === 0) continue;
    const linked = linkedIds.map((scenarioId) => byId.get(scenarioId) ?? { scenarioId, assertions: [] });
    verdicts.push(verdictOf(claim, linked, input));
  }
  return verdicts;
}
