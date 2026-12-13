// Beta matrix trial 3, proof and planning defects (T3-FIXES-B): a runner or binary missing before and after reads "couldn't run" in plain words; a plan check that runs an unverified runner is sent back; a build the project cannot
// evaluate on both sides is the environment's for a proposed check too (only with the plan's own dry run); a refactor's characterization test predicted "fail" is read as the keep case only when measured passing; Get ready proposes
// Python's own runner for unittest tests instead of a pytest that was never installed.
import { describe, expect, it } from "vitest";
import type { CheckEntry, PlanDocument } from "@agentx/contracts";
import { isKeepBehaviourRequirement } from "@agentx/contracts";
import { scanRepository, boundedReader } from "@agentx/environment";
import { NEEDS_DATABASE_WORDS, couldNotRunReason, missingProgramIn, runnerBrokenReason, RUNNER_BROKEN_REASON } from "../../packages/broker/src/core/build-step/couldnt-run.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { keepReadingOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { KEEP_BEHAVIOUR_GUIDANCE, NO_VERIFIED_RUNNER_GUIDANCE, planChecksInstructions } from "../../packages/broker/src/developer/plan-instructions.js";

const entry = (patch: Partial<CheckEntry>): CheckEntry => ({ id: "readiness:0", label: "Tests", source: "project", before: "failed", after: "failed", class: "already_failing", output: "", durationMs: 1, exitCode: 1, ...patch });
const selected = [{ id: "proposed-1", command: { executable: "./.venv/bin/pytest", args: ["tests"], cwd: "repo/x" } }];
const asProposed = (patch: Partial<CheckEntry>, excusable = false, brokenOnBase = false) =>
  verificationResultsOf(selected, [entry(patch)], new Set(["proposed-1"]), excusable ? new Set(["proposed-1"]) : new Set(), new Set(), brokenOnBase ? new Set(["proposed-1"]) : new Set())[0]!;

describe("a runner or binary missing before and after reads couldn't run", () => {
  // Kills: R2 (trial 3): `./.venv/bin/pytest` was never installed, exit 127 "No such file or directory" both times, and the result read only "its command couldn't run" with no program named.
  it("a runner of the project's environment folder that is not there names the runner", () => {
    expect(missingProgramIn("bash: line 1: ./.venv/bin/pytest: No such file or directory")).toBe(".venv/bin/pytest");
    expect(missingProgramIn("/work/repo/x/.venv/bin/pytest: No such file or directory")).toBe(".venv/bin/pytest");
    expect(missingProgramIn("sh: 1: ./node_modules/.bin/vitest: No such file or directory")).toBe("node_modules/.bin/vitest");
    const result = asProposed({ exitCode: 127, output: "bash: line 1: ./.venv/bin/pytest: No such file or directory" });
    expect(result).toMatchObject({ status: "FAILED", broken: true, reason: ".venv/bin/pytest isn't installed" });
    expect(result.alreadyFailing).toBeUndefined();
  });

  // Kills: reading a tracked script the change may have deleted, or a test's own missing file, as a runner that is not installed.
  it("only an environment folder counts: a script in the repository or a file a tool could not open never does", () => {
    expect(missingProgramIn("bash: ./scripts/run-tests.sh: No such file or directory")).toBeUndefined();
    expect(missingProgramIn("FileNotFoundError: [Errno 2] No such file or directory: 'data/in.csv'")).toBeUndefined();
    expect(missingProgramIn("cat: config/app.yaml: No such file or directory")).toBeUndefined();
    // A folder whose name only ends in "env" (a tracked `tools/myenv/bin/run`) is not an environment folder.
    expect(missingProgramIn("bash: ./tools/myenv/bin/run: No such file or directory")).toBeUndefined();
    expect(asProposed({ exitCode: 1, output: "bash: ./scripts/run-tests.sh: No such file or directory" }).broken).toBeUndefined();
  });

  it("uv that cannot start the tool says which; python without the runner module is the runner missing", () => {
    expect(missingProgramIn("error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)")).toBe("pytest");
    expect(asProposed({ exitCode: 2, output: "error: Failed to spawn: `pytest`\n  Caused by: No such file or directory (os error 2)" })).toMatchObject({ broken: true, reason: "pytest isn't installed" });
    expect(asProposed({ exitCode: 1, output: "/usr/bin/python3: No module named pytest" })).toMatchObject({ broken: true, reason: RUNNER_BROKEN_REASON });
  });
});

describe("a check that needs the project's database and was given none", () => {
  // Kills: W8 (trial 3): "DATABASE_URL is not set" read "needs secret DATABASE_URL", telling the owner a database address is a secret to hand over when no test service was started.
  it("says it needs a test database, and still offers the name", () => {
    const output = "RuntimeError: DATABASE_URL is not set";
    expect(couldNotRunReason({ exitCode: 2, output, couldNotRun: false })).toBe(`${NEEDS_DATABASE_WORDS} (DATABASE_URL)`);
    expect(asProposed({ exitCode: 2, output })).toMatchObject({ status: "FAILED", broken: true, reason: `${NEEDS_DATABASE_WORDS} (DATABASE_URL)`, missingSecrets: ["DATABASE_URL"] });
  });

  it("a real secret still reads as one", () => {
    expect(couldNotRunReason({ exitCode: 1, output: "STRIPE_TEST_KEY is not set", couldNotRun: false })).toBe("needs secret STRIPE_TEST_KEY");
  });
});

describe("a build the project cannot evaluate, the same on both sides", () => {
  const gradle = "FAILURE: Build failed with an exception.\n* What went wrong:\nA problem occurred evaluating root project 'app'.\n> Could not set unknown property 'sourceCompatibility' for root project 'app'.";
  // Kills: L2 (trial 3): Gradle 9 rejected the build the same before and after, and a plan-proposed check read it as the change's failure.
  it("is still the change's failure for a proposed check on its own (the entry has no output of the unchanged run)", () => {
    expect(asProposed({ output: gradle }).broken).toBeUndefined();
    expect(runnerBrokenReason(gradle, true)).toBeUndefined();
  });

  it("is the environment's once the plan's own dry run could not run the check on the unchanged code either", () => {
    expect(asProposed({ output: gradle }, false, true)).toMatchObject({ status: "FAILED", broken: true, reason: RUNNER_BROKEN_REASON });
    expect(runnerBrokenReason(gradle, true, true)).toBe(RUNNER_BROKEN_REASON);
    expect(runnerBrokenReason("Could not determine java version from '21'.", true, true)).toBe(RUNNER_BROKEN_REASON);
  });

  // Kills: excusing a missing script the change was meant to add, a test that ran, or a check whose before run did not fail.
  it("never when a test ran, for a missing script, or when the unchanged code did not fail", () => {
    expect(asProposed({ output: `${gradle}\n3 tests completed, 1 failed` }, false, true).broken).toBeUndefined();
    expect(asProposed({ output: 'npm error Missing script: "test:new"' }, false, true).broken).toBeUndefined();
    expect(runnerBrokenReason('npm error Missing script: "test:new"', true, true)).toBeUndefined();
    expect(asProposed({ output: gradle, before: "passed", class: "regression" }, false, true).broken).toBeUndefined();
  });
});

describe("a requirement that says behaviour stays the same", () => {
  it("is told by its words", () => {
    for (const text of ["Behaviour of the parser is unchanged", "The same output as before for every input", "Existing callers keep working", "The public API is preserved", "Order of results stays the same"]) expect(isKeepBehaviourRequirement(text), text).toBe(true);
    for (const text of ["Admins see an Export CSV button", "DELETE /items/{id} answers 204", "The parser accepts hex literals"]) expect(isKeepBehaviourRequirement(text), text).toBe(false);
    // Kills: a requirement that keeps some behaviour AND asks for something new reading as one to keep (a weak test of the new part, passing on the old code, would then be Proven).
    for (const text of ["The API response stays the same but adds a total field", "Login still returns 401 for a wrong password and now locks the account after 5 tries", "Existing callers keep working; also supports hex literals", "The export preserves column order and introduces a header row"]) expect(isKeepBehaviourRequirement(text), text).toBe(false);
  });

  const plan = (text: string, expectOnBase: "pass" | "fail"): PlanDocument => ({
    schemaVersion: 1, title: "Refactor", why: [], notChanging: ["The CLI flags do not change"], risks: [], decisions: [],
    claims: [{ id: "1", text, children: [{ id: "1.1", text: "Each helper returns what it returned" }] }],
    checks: { proposed: [{ id: "c1", label: "Characterization test", command: { cwd: "repo/x", executable: "python3", args: ["-m", "unittest", "tests.test_char"], timeoutSeconds: 60 } }], proves: { c1: ["1", "1.1", "nc1"] }, expectOnBase: { c1: expectOnBase } },
  } as unknown as PlanDocument);
  const proves = { c1: ["1", "1.1", "nc1"] };

  // Kills: W5 (trial 3): the characterization test was predicted "fail" and measured passing; nothing proved. And the converse: an ordinary "fail" prediction that passed on the old code becoming Proven.
  it("reads a measured pass as the keep case only when the plan predicted fail, the words say keep, and the check was measured passing there", () => {
    const measured = new Set(["c1"]);
    expect(keepReadingOf(plan("Behaviour is unchanged", "fail"), proves, "1", measured)).toEqual({ keeps: true, predictionWrong: true });
    expect(keepReadingOf(plan("Behaviour is unchanged", "fail"), proves, "1.1", measured)).toEqual({ keeps: true, predictionWrong: true });
    expect(keepReadingOf(plan("Behaviour is unchanged", "fail"), proves, "nc1", measured)).toEqual({ keeps: true, predictionWrong: true });
    expect(keepReadingOf(plan("Behaviour is unchanged", "pass"), proves, "1", measured)).toEqual({ keeps: true, predictionWrong: false });
    // not measured passing, or measured failing there (it is in no set), or no measurement at all
    expect(keepReadingOf(plan("Behaviour is unchanged", "fail"), proves, "1", new Set())).toEqual({ keeps: false, predictionWrong: false });
    expect(keepReadingOf(plan("Behaviour is unchanged", "fail"), proves, "1")).toEqual({ keeps: false, predictionWrong: false });
    // a requirement that asks for something new: an ordinary "fail" prediction that passed on the old code is never the keep case
    expect(keepReadingOf(plan("The parser accepts hex literals", "fail"), { c1: ["1"] }, "1", measured)).toEqual({ keeps: false, predictionWrong: false });
    // Kills: a sub-requirement that asks for something new inheriting the keep reading from its parent.
    const mixedChild = { ...plan("Behaviour is unchanged", "fail"), claims: [{ id: "1", text: "Behaviour is unchanged", children: [{ id: "1.1", text: "Adds a size limit to the cache" }] }] } as unknown as PlanDocument;
    expect(keepReadingOf(mixedChild, proves, "1.1", measured)).toEqual({ keeps: false, predictionWrong: false });
  });
});

describe("the plan check", () => {
  const verified = [{ command: "python -m unittest discover", path: "repo/x" }];
  const planOf = (executable: string, args: string[], claimText = "The cache evicts the least recently used item", expectOnBase: "pass" | "fail" = "fail"): PlanDocument => ({
    schemaVersion: 1, title: "t", why: [], notChanging: [], risks: [], decisions: [],
    claims: [{ id: "1", text: claimText }],
    checks: { proposed: [{ id: "c1", label: "Cache test", command: { cwd: "repo/x", executable, args, timeoutSeconds: 60 } }], proves: { c1: ["1"] }, expectOnBase: { c1: expectOnBase } },
  } as unknown as PlanDocument);
  const lintsOf = (plan: PlanDocument, verifiedTests?: typeof verified) => planQualityFindings(plan, { kind: "plan", needs: { docsOnly: false, ...(verifiedTests === undefined ? {} : { verifiedTests }) } }).filter((finding) => finding.code === "check-command-lint").map((finding) => finding.lint);

  // Kills: R2/R4 (trial 3): the planner proposed `./.venv/bin/pytest` and `python3 -m pytest` for a project whose verified command runs unittest.
  it("flags a runner none of the verified commands uses, as a revisable finding", () => {
    expect(lintsOf(planOf("./.venv/bin/pytest", ["tests"]), verified)).toEqual(["unverified-runner"]);
    expect(lintsOf(planOf("python3", ["-m", "pytest", "tests"]), verified)).toEqual(["unverified-runner"]);
    expect(lintsOf(planOf("./.venv/bin/python", ["-m", "tox"]), verified)).toEqual(["unverified-runner"]);
    const finding = planQualityFindings(planOf("./.venv/bin/pytest", ["tests"]), { kind: "plan", needs: { docsOnly: false, verifiedTests: verified } }).find((entry) => entry.lint === "unverified-runner")!;
    expect(finding.revisable).toBe(true);
    expect(finding.plannerLine).toContain("verified test command");
  });

  it("leaves alone unittest, a verified runner, a project with no verified command, and a runner that is not a test runner", () => {
    expect(lintsOf(planOf("python3", ["-m", "unittest", "tests.test_cache"]), verified)).toEqual([]);
    expect(lintsOf(planOf("./.venv/bin/pytest", ["tests"]), [{ command: "./.venv/bin/pytest -q", path: "repo/x" }])).toEqual([]);
    expect(lintsOf(planOf("python3", ["-m", "pytest"]), [{ command: "uv run pytest", path: "repo/x" }])).toEqual([]);
    expect(lintsOf(planOf("./.venv/bin/pytest", ["tests"]), [])).toEqual([]);
    expect(lintsOf(planOf("./.venv/bin/pytest", ["tests"]))).toEqual([]);
    expect(lintsOf(planOf("./.venv/bin/mytool", ["run"]), verified)).toEqual([]);
  });

  // Kills: W5 (trial 3): the planner marked a characterization test "fail" for a requirement that says behaviour is unchanged.
  it("sends back a keep requirement whose checks are all predicted to fail, and nothing else", () => {
    const keep = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan", needs: { docsOnly: false } }).filter((finding) => finding.code === "keep-claim-expects-fail");
    const flagged = keep(planOf("python3", ["-m", "unittest", "t"], "Behaviour of the cache is unchanged", "fail"));
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ claimIds: ["1"], revisable: true });
    expect(flagged[0]!.plannerLine).toContain("expectOnBase");
    expect(keep(planOf("python3", ["-m", "unittest", "t"], "Behaviour of the cache is unchanged", "pass"))).toEqual([]);
    expect(keep(planOf("python3", ["-m", "unittest", "t"], "The cache evicts the oldest item", "fail"))).toEqual([]);
    expect(keep(planOf("grep", ["-q", "x", "README.md"], "Behaviour of the cache is unchanged", "fail"))).toEqual([]);
  });

  it("tells the planner both rules", () => {
    expect(planChecksInstructions(["repo/x"])).toContain(KEEP_BEHAVIOUR_GUIDANCE);
    expect(planChecksInstructions(["repo/x"], [], [])).toContain(NO_VERIFIED_RUNNER_GUIDANCE);
    expect(planChecksInstructions(["repo/x"], [], verified)).not.toContain(NO_VERIFIED_RUNNER_GUIDANCE);
    expect(planChecksInstructions(["repo/x"], [], verified)).toContain("python -m unittest discover");
  });
});

describe("Get ready's Python test command", () => {
  const scan = (files: Record<string, string>) => scanRepository(boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader, { repo: "svc", commit: "c".repeat(40) });
  const UNITTEST = "import unittest\n\nclass CacheTest(unittest.TestCase):\n    def test_x(self):\n        pass\n";

  // Kills: R2 (trial 3): `tests/test_*.py` files made Get ready propose `.venv/bin/pytest`, which setup never installed (the project uses unittest), so the test command could not be verified.
  it("proposes Python's own runner for unittest tests when pytest is not declared", async () => {
    const result = await scan({ "pyproject.toml": "[project]\nname='x'\n", "tests/test_cache.py": UNITTEST });
    expect(result.checks.map((check) => check.text)).toEqual([".venv/bin/python -m unittest discover -s tests"]);
    expect(result.checks[0]!.selectArgs).toBeUndefined();
    expect((await scan({ "setup.py": "x", "test_cache.py": UNITTEST })).checks.map((check) => check.text)).toEqual(["python3 -m unittest discover"]);
    // Kills: tests in a plain (non-package) folder, which discovery from the root never finds ("Ran 0 tests").
    expect((await scan({ "setup.py": "x", "tests/test_cache.py": UNITTEST })).checks.map((check) => check.text)).toEqual(["python3 -m unittest discover -s tests"]);
    expect((await scan({ "setup.py": "x", "tests/__init__.py": "", "tests/test_cache.py": UNITTEST })).checks.map((check) => check.text)).toEqual(["python3 -m unittest discover"]);
  });

  it("keeps pytest where it is declared, and says so honestly where it is not", async () => {
    expect((await scan({ "requirements.txt": "pytest\n", "tests/test_cache.py": UNITTEST })).checks.map((check) => check.text)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
    expect((await scan({ "pyproject.toml": "[project]\nname='x'\n[tool.pytest.ini_options]\n", "tests/test_cache.py": UNITTEST })).checks.map((check) => check.text)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
    const undeclared = await scan({ "requirements.txt": "flask\n", "tests/test_cache.py": "def test_x():\n    assert True\n" });
    expect(undeclared.checks.map((check) => check.text)).toEqual([".venv/bin/pytest -q --junitxml=reports/junit.xml"]);
    expect(undeclared.notes.some((note) => note.includes("pytest is not listed"))).toBe(true);
  });
});
