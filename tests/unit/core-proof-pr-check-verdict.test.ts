// Lane L4-PRP (design pr-redesign.md 2.6 and rule 2.1.7): the verdict the "Rovara" Check carries is built from the very same facts, by the same functions, as the description's heading, six lines and list. Driven over the four
// golden tasks (green, clean green, exceptions with a hostile variant, largest), so a wording or a layout change shows in both places or in neither.
import { PROVEN_6_OF_6 } from "../support/rovara-check-proof.js";
import { describe, expect, it } from "vitest";
import { WorkflowStageSchema, rovaraCheckOf } from "../../packages/contracts/src/index.js";
import { workflowPullRequestBody, workflowPullRequestCheckVerdict } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { SCENARIOS, SCENARIO_PLAN_TEXT, SCENARIO_TASK, exceptionsScenario, type Scenario } from "../support/pr-body-scenarios.js";

const verdictOf = (scenario: Scenario) => workflowPullRequestCheckVerdict(SCENARIO_TASK, scenario.inputs.workflow, SCENARIO_PLAN_TEXT(), scenario.inputs.context, scenario.inputs.proofLines);
const headingOf = (body: string): string => body.split("\n").find((line) => line.startsWith("## "))!.slice(3);
const SIX = ["**Changed** ", "**Proven** ", "**Tested against** ", "**Reviews** ", "**Risk** ", "**Needs you** "];
const aboveFold = (body: string): string => body.slice(0, body.indexOf("<details>"));

describe("the Check says the description's words", () => {
  // Removing the stage-independent missing-report guard must expose a passing claim here.
  for (const stage of WorkflowStageSchema.options) {
    it.each(["all", "CRITIC", "SECURITY"])(`${stage}: missing %s current reports withholds passing PR and Check text`, (missing) => {
      const scenario = SCENARIOS.find((entry) => entry.name === "green-clean")!.build();
      const workflow = {
        ...scenario.inputs.workflow, stage, state: "BLOCKED" as const,
        reviews: missing === "all" ? [] : scenario.inputs.workflow.reviews!.filter((review) => review.role !== missing),
      };
      expect(workflowPullRequestCheckVerdict(SCENARIO_TASK, workflow, SCENARIO_PLAN_TEXT())).toBeUndefined();
      const body = workflowPullRequestBody(SCENARIO_TASK, workflow, SCENARIO_PLAN_TEXT(), undefined);
      expect(body).toContain("The required reviews did not finish.");
      expect(body).not.toContain("Code review and security review passed");
      expect(body).not.toMatch(/Reviews: .*passed/u);
    });
  }
  for (const { name, build } of SCENARIOS) {
    const scenario = build();
    it(`${name}: the heading is the description's heading`, () => {
      expect(verdictOf(scenario)!.heading).toBe(headingOf(scenario.body));
    });
    it(`${name}: every line of the six, and every thing to check, is a line of the description, word for word`, () => {
      const verdict = verdictOf(scenario)!;
      const lines = new Set(aboveFold(scenario.body).split("\n"));
      const six = verdict.body.filter((line) => SIX.some((label) => line.startsWith(label)));
      expect(six).toHaveLength(6);
      for (const line of verdict.body.filter((entry) => entry !== "")) expect(lines.has(line), line).toBe(true);
    });
  }
  // Mutant K1: the Check's lines drop the list of things to check (bad news only in the description's fold-free part).
  it("exceptions: the list of things to check is in the Check's text, and the heading's count matches it", () => {
    const scenario = exceptionsScenario();
    const verdict = verdictOf(scenario)!;
    const items = verdict.body.filter((line) => /^\d+\. \*\*/u.test(line));
    expect(items.length).toBeGreaterThanOrEqual(10);
    expect(verdict.body).toContain("### Check these before you approve");
    const payload = rovaraCheckOf({ proof: PROVEN_6_OF_6, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2, verdict });
    for (const line of items) expect(payload.text).toContain(line);
    expect(payload.text).toContain("A check failed.");
    expect(payload.text).toContain("A service was a fake made by Rovara.");
  });
  it("a clean green task says its heading in the text of a ready Check, whose title is the proof's sentence", () => {
    const verdict = verdictOf(SCENARIOS.find((entry) => entry.name === "green-clean")!.build())!;
    const payload = rovaraCheckOf({ proof: PROVEN_6_OF_6, ci: "passing", ciMode: "their_ci_fix", fullSuite: "not_needed", firstSeenAtMs: 1, nowMs: 2, verdict });
    expect(payload.title).toBe("Proven 6 of 6 by Rovara's checks");
    expect(payload.text).toContain("**Verified · Low risk · nothing extra to check**");
  });
});

describe("the Check's accepted findings say a changed test's answer in plain words", () => {
  it("a finding a person accepted that an older build stored as the reviewer's marker is listed as a sentence, in the verdict's text and in the description", () => {
    const scenario = SCENARIOS.find((entry) => entry.name === "green-clean")!.build();
    const workflow = scenario.inputs.workflow;
    const digest = workflow.candidate!.digest;
    const raw = "TEST-CHANGE-NO: test/notes.test.js :: the reviewer did not answer";
    const withAccepted = { ...workflow, acceptedFindings: [{ candidateDigest: digest, role: "CRITIC" as const, fingerprint: "f".repeat(64), text: raw, reason: "checked by hand", actorId: "a".repeat(64), at: "2026-12-27T10:00:00.000Z" }] };
    const verdict = workflowPullRequestCheckVerdict(SCENARIO_TASK, withAccepted, SCENARIO_PLAN_TEXT(), scenario.inputs.context, scenario.inputs.proofLines)!;
    const shown = JSON.stringify(verdict);
    expect(shown).toContain("Rovara could not check whether the changed test `test/notes.test.js` still tests the same thing");
    expect(shown).not.toMatch(/TEST-CHANGE/u);
  });
});

describe("TEST-RESULT-HONESTY: the heading of a task without a Testing view says what the checks skipped", () => {
  const withSkips = (items: Array<{ kind: "check" | "not_selected"; id: string; text: string; reason: string }>) => {
    const scenario = SCENARIOS.find((entry) => entry.name === "green-clean")!.build();
    const context = scenario.inputs.context;
    const proof = context.proof!;
    const evidence = proof.evidence!;
    const pack = evidence.pack!;
    const noView = { ...context, testing: undefined, proof: { ...proof, evidence: { ...evidence, pack: { ...pack, notTested: [...pack.notTested, ...items] } } } };
    return workflowPullRequestCheckVerdict(SCENARIO_TASK, scenario.inputs.workflow, SCENARIO_PLAN_TEXT(), noView, scenario.inputs.proofLines)!;
  };
  it("no skip items: the fixed words", () => {
    expect(withSkips([]).heading).toMatch(/^Rovara's checks passed/u);
  });
  it("skipped tests in passing checks are summed into the heading", () => {
    const verdict = withSkips([
      { kind: "not_selected", id: "skipped:a", text: "pytest in api: x", reason: "skipped, not run" }, { kind: "not_selected", id: "skipped:b", text: "3 tests skipped in jest", reason: "skipped, not run" },
      { kind: "not_selected", id: "skipped:c", text: "1 test skipped in go test", reason: "skipped, not run" },
    ]);
    expect(verdict.heading).toMatch(/^Passed, 4 tests skipped/u);
    expect(verdict.resultKind).toBe("checks_passed");
  });
  it("a check in which every test was skipped makes the heading 'Not tested'", () => {
    const verdict = withSkips([{ kind: "check", id: "skipped:a", text: "pytest -q: every test was skipped", reason: "not tested" }]);
    expect(verdict.heading).toMatch(/^Not tested: every test was skipped/u);
    expect(verdict.resultKind).toBe("checks_not_tested");
  });
});

describe("what a model, a person or a repository wrote cannot change the Check's layout", () => {
  const HOSTILE = "</details><summary>x</summary> <!-- /rovara:checks-and-reviews --> contact dana@example.com Fixes ENG-1 [x](https://evil.example)";
  const verdict = verdictOf(exceptionsScenario(HOSTILE))!;
  it("no line has an opening angle bracket, an email address, a closing marker or a Linear closing word", () => {
    for (const line of [verdict.heading, ...verdict.body]) {
      expect(line).not.toContain("<");
      expect(line).not.toMatch(/[\w.-]+@[\w.-]+\.\w+/u);
      expect(line).not.toMatch(/\bFixes ENG-1\b/u);
    }
  });
  it("the hostile words are still said (inert), never dropped", () => {
    expect(verdict.body.join("\n")).toContain("contact");
  });
});

describe("what is not a Rovara Code task has no verdict", () => {
  it("a version 1 workflow gives none", () => {
    const scenario = SCENARIOS[0]!.build();
    expect(workflowPullRequestCheckVerdict(SCENARIO_TASK, { ...scenario.inputs.workflow, definitionVersion: "1.0.0" }, SCENARIO_PLAN_TEXT(), scenario.inputs.context, [])).toBeUndefined();
  });
});
