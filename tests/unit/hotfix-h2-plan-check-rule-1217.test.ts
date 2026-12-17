// Hotfix H2, alarm 4 (E2E C repeat 2, a plan check that kept saying "1 problem to fix"). Two faults, one test block each:
// (a) WORDS: `plainPointOf` swapped ANY point holding a backtick for "One of Rovara's own checks may not work as written", which hid a real, fixable point about the request. Only a point about the syntax of one of Rovara's own checks is
//     rewritten now; any other point keeps its own words (redacted, one plain line).
// (b) ONE RULE FOR BOTH SIDES (owner): when the request names a test file, the plan check asks that the requested test file's own run fails on the base code, never a file check on a code file. The plan check (critic prompt) and the
//     plan self-check say the same thing, so "Ask for changes" clears it: the request's shape converges in one revision.
import { describe, expect, it } from "vitest";
import { REQUESTED_TEST_FILE_RULE, builtinFileCheckCommand, planQualityFinding, revisablePlanQualityFindings, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { plainPointOf } from "../../packages/broker/src/core/decisions/plain-point.js";
import { planCheckPointsOf } from "../../packages/broker/src/core/decisions/plan-points.js";
import { DOUBT_TYPE_RULE, PLAN_REVISION_REQUEST, planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { critiqueLines } from "../../packages/broker/src/rovara-code/critique-lines.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";

const MODEL = { provider: "anthropic", modelId: "m", company: "anthropic" as const };
/** A request-coverage point of the alarm's shape (generic words): it quotes file names in backticks and names no check. */
const COVERAGE_POINT = "The request says to add the test to `tests/run.sh`, but no plan claim covers this: the new cases go in `tests/greet.sh`, which `make test` never runs.";

describe("(a) a plan check point keeps its own words unless it is about the syntax of one of Rovara's own checks", () => {
  it("a request-coverage point that quotes file names in backticks keeps its words (the alarm's shape)", () => {
    expect(plainPointOf(COVERAGE_POINT)).toEqual({ text: COVERAGE_POINT });
  });

  it("a backtick, a pipe or a backslash alone is not syntax, even on a point tied to a check", () => {
    expect(plainPointOf("Check unit tests: it runs `tests/a.sh` | not `tests/b.sh`.").text).toBe("Check unit tests: it runs `tests/a.sh` | not `tests/b.sh`.");
    expect(plainPointOf("The path `a\\b` is wrong.", 300, { aboutCheck: true }).text).toBe("The path `a\\b` is wrong.");
  });

  it("a point about the syntax of a check is still rewritten: a 'Check <label>:' lead, a check id, or one of the check's own variables", () => {
    const technical = plainPointOf("Check README line: the awk regex has unbalanced backticks, so the shell will exit 2");
    expect(technical.text).toBe('Rovara\'s check "README line" may not work as written.');
    expect(technical.details).toContain("awk regex");
    expect(plainPointOf("The grep pattern needs escaping.", 300, { aboutCheck: true })).toMatchObject({ text: "One of Rovara's own checks may not work as written.", details: "The grep pattern needs escaping." });
    expect(plainPointOf("Single quotes around $ROVARA_BASE_SHA stop the variable from expanding.")).toMatchObject({ text: "One of Rovara's own checks may not work as written." });
  });

  it("a syntax word in a point that is about no check is shown as written (the request may itself be about grep)", () => {
    expect(plainPointOf("The request asks for a grep wrapper, but the plan adds none.")).toEqual({ text: "The request asks for a grep wrapper, but the plan adds none." });
  });

  it("a label that itself holds syntax is not named: the fixed sentence without a name", () => {
    expect(plainPointOf("Check `grep -q` line: the regex is unbalanced").text).toBe("One of Rovara's own checks may not work as written.");
  });

  it("the point is still redacted and made one plain line", () => {
    const text = plainPointOf("The request names `tests/run.sh`.\nContact ops@example.com for access.").text;
    expect(text).not.toContain("\n");
    expect(text).not.toContain("ops@example.com");
  });

  it("the plan card, the lines under the plan, and a check-tied point all agree", () => {
    const critique = { status: "done" as const, revisions: 0, critiques: [{ verdict: "revise" as const, model: MODEL, points: [
      { id: "p1", severity: "blocking" as const, text: COVERAGE_POINT },
      { id: "p2", severity: "note" as const, text: "The grep needs escaping.", checkId: "proposed-2" },
    ] }] };
    const points = planCheckPointsOf(critique, undefined);
    expect(points[0]).toEqual({ text: COVERAGE_POINT, severity: "blocking" });
    expect(points[1]).toMatchObject({ text: "One of Rovara's own checks may not work as written.", details: "The grep needs escaping." });
    const lines = critiqueLines(critique, "app").join("\n");
    expect(lines).toContain(`Problem: ${COVERAGE_POINT}`);
    expect(lines).toContain("Note: One of Rovara's own checks may not work as written.");
  });
});

// The request: "add tests for greet to tests/run.sh". `make test` runs `sh tests/run.sh`. The planner first put the new cases in a new tests/greet.sh.
const GREET_TESTS = { id: "proposed-1", label: "greet tests", command: { cwd: "repo/app", executable: "sh", args: ["tests/greet.sh"], timeoutSeconds: 60 } };
const SUITE = { id: "proposed-2", label: "existing tests", command: { cwd: "repo/app", executable: "make", args: ["test"], timeoutSeconds: 120 } };
/** What the old plan check asked for: a file check that tests/run.sh holds a line (the self-check refuses this: a code file's text). */
const RUN_SH_TEXT = { id: "proposed-3", label: "run.sh runs the greet cases", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "repo/app", path: "tests/run.sh", text: "sh tests/greet.sh" }), timeoutSeconds: 30 } };
/** What the owner's rule asks for: the new behaviour proved by the requested file's own run, failing on today's code. */
const RUN_SH_RUN = { ...GREET_TESTS, label: "tests/run.sh with the new greet cases", command: { ...GREET_TESTS.command, args: ["tests/run.sh"] } };

const CLAIMS: PlanClaim[] = [
  { id: "1", text: "bin/greet NAME prints Hello, NAME.", kind: "behaviour", kindReason: "a new command" },
  { id: "2", text: "The existing tests still pass.", kind: "keep", kindReason: "nothing else changes" },
];
/** The placement claim the old plan check asked for ("tests/run.sh runs the greet cases, with its own file check"). */
const PLACEMENT: PlanClaim = { id: "3", text: "The test runner runs the new greet cases.", kind: "file-text", kindReason: "where the cases live" };
const plan = (claims: PlanClaim[], proposed: unknown[], proves: Record<string, string[]>, expectOnBase: Record<string, "pass" | "fail">): PlanDocument => ({
  schemaVersion: 1, title: "Add greet", why: [{ text: "People need a greeting.", author: "Priya" }], notChanging: [], risks: ["None"], decisions: [], claims,
  checks: { proposed, proves, expectOnBase },
} as unknown as PlanDocument);
const revisableAbout = (doc: PlanDocument, claimId: string, checkId: string) => revisablePlanQualityFindings(planQualityFindings(doc, { kind: "plan" }))
  .filter((finding) => (finding.claimIds ?? []).includes(claimId) || (finding.checkIds ?? []).includes(checkId));

describe("(b) one rule on both sides: the requested test file's own run fails on the base", () => {
  it("the plan check asks for the requested file's own run failing on the base, and never for a file check on a code or test file", () => {
    const prompt = planCritiquePrompt({ plan: "the plan", request: "Add tests for greet to tests/run.sh." });
    expect(DOUBT_TYPE_RULE).toContain("names the test file the tests go in");
    expect(DOUBT_TYPE_RULE).toContain("runs that file by its path and fails on today's code");
    expect(DOUBT_TYPE_RULE).toContain("Never ask for a file check (contains or does not contain) on a code or test file");
    expect(prompt).toContain(DOUBT_TYPE_RULE);
    expect(prompt).not.toContain("with its own file check");
  });

  it("the planner hears the same rule from the plan check's revision request and from both self-check findings that sent the old claim back", () => {
    expect(PLAN_REVISION_REQUEST).toContain(REQUESTED_TEST_FILE_RULE);
    expect(planQualityFinding({ code: "check-command-lint", checkIds: ["proposed-3"], lint: "reads-code-text" }).plannerLine).toContain(REQUESTED_TEST_FILE_RULE);
    expect(planQualityFinding({ code: "claim-static-only", claimIds: ["3"] }).plannerLine).toContain(REQUESTED_TEST_FILE_RULE);
    // Both lines stay inside the stored finding's limit with many ids.
    const many = Array.from({ length: 32 }, (_, at) => `proposed-${String(at + 10)}`);
    expect(planQualityFinding({ code: "check-command-lint", checkIds: many, lint: "reads-code-text" }).plannerLine.length).toBeLessThanOrEqual(1_000);
    expect(planQualityFinding({ code: "claim-static-only", claimIds: many }).plannerLine.length).toBeLessThanOrEqual(1_000);
  });

  it("the old ask could not converge: the file check on tests/run.sh is sent back by the self-check", () => {
    const old = plan([...CLAIMS, PLACEMENT], [GREET_TESTS, SUITE, RUN_SH_TEXT], { "proposed-1": ["1"], "proposed-2": ["2"], "proposed-3": ["3"] }, { "proposed-1": "fail", "proposed-2": "pass", "proposed-3": "fail" });
    expect(revisableAbout(old, "3", "proposed-3").map((finding) => `${finding.code}:${finding.lint ?? ""}`)).toEqual(["check-command-lint:reads-code-text", "claim-static-only:"]);
  });

  it("the request's shape converges in ONE revision: the revised plan answers the plan check's point and the self-check has nothing left about it", () => {
    // Version 1: the new cases in a new file (tests/greet.sh); the plan check reports, without checkId, that they must go in tests/run.sh and be proved by its run.
    const first = plan(CLAIMS, [GREET_TESTS, SUITE], { "proposed-1": ["1"], "proposed-2": ["2"] }, { "proposed-1": "fail", "proposed-2": "pass" });
    expect(revisablePlanQualityFindings(planQualityFindings(first, { kind: "plan" }))).toEqual([]);
    // Revision 1, as both sides tell the planner: the cases go in tests/run.sh, and the new behaviour is proved by running tests/run.sh, expected to fail on today's code. No new claim names the file.
    const revised = plan(CLAIMS, [RUN_SH_RUN, SUITE], { "proposed-1": ["1"], "proposed-2": ["2"] }, { "proposed-1": "fail", "proposed-2": "pass" });
    expect(revisablePlanQualityFindings(planQualityFindings(revised, { kind: "plan" }))).toEqual([]);
    // The revised plan meets the request's placement by the check alone: its check runs the requested file by its path and is predicted to fail on today's code.
    expect(revised.checks?.proposed.find((check) => check.command.args.includes("tests/run.sh"))?.id).toBe("proposed-1");
    expect(revised.checks?.expectOnBase?.["proposed-1"]).toBe("fail");
  });
});
