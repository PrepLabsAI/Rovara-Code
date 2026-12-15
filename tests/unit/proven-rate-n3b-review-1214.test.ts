// Review of the proven-rate fixes N1a, N2 and N3 (PR #2209), and the N3b caller line. Each case names the mutant it kills.
//   N2: a page's heading, section or line is not a document: the cut at "says" holds there only when no condition or person follows, and "for new users" is an audience only beside a named document.
//   Markup exemption: a markup claim that also says what the code does is not let through the plan checks on a file check alone.
//   N3: a task that compiles the tests without running them is never a linked test check; the worker compares a linked Gradle task (N3b).
import { rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, isTestRunnerCommand, requirementIsAboutFileText, type PlanDocument, type ProjectCommand } from "../../packages/contracts/src/index.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { runTestProof } from "../../packages/worker/src/verification/test-proof.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

type Check = NonNullable<PlanDocument["checks"]>["proposed"][number];
const check = (id: string, executable: string, args: string[]): Check => ({ id, label: `check ${id}`, command: { cwd: "app", executable, args, timeoutSeconds: 60 } });
const planWith = (claims: PlanDocument["claims"], proves: Record<string, string[]>, checks: Check[]): PlanDocument => ({
  schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims,
  checks: { proposed: checks, proves, expectOnBase: Object.fromEntries(checks.map((entry) => [entry.id, "fail" as const])) },
});
const codesOf = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan", needs: { docsOnly: false } }).map((finding) => finding.code);

describe("N2 review: a page's parts are not a document", () => {
  // Kills: the document-part cut applied with no document named, so a behaviour sentence about a page reads as file text ("Proven: file contents read" for a "when").
  it.each([
    "The page heading says Upload failed when the upload fails.",
    "The status section states the job failed when the upload fails.",
    "The summary line states how many files failed after each run.",
    "A note explains that users see an error when the upload fails.",
  ])("stays behaviour: %s", (text) => {
    expect(requirementIsAboutFileText(text)).toBe(false);
  });

  // Kills: the audience rule read beside any section or heading word (a page's), not only beside a named document.
  it("an audience phrase is plain words only beside a named document", () => {
    expect(requirementIsAboutFileText("The section for signed-in users lists their orders.")).toBe(false);
    expect(requirementIsAboutFileText("The login page has a help section for new users.")).toBe(false);
    expect(requirementIsAboutFileText("The README has a section for new users.")).toBe(true);
  });

  // Kills: the narrowing over-reaching. A named document still cuts whatever follows, and with no document named a plain sentence still cuts (S4's child row).
  it("the cells the fix was for still read as text", () => {
    expect(requirementIsAboutFileText("The README says the job runs when a pull request is opened.")).toBe(true);
    expect(requirementIsAboutFileText("The section says the two tests fail on purpose as fixtures and must not be fixed.")).toBe(true);
    expect(requirementIsAboutFileText("The note states only that the tests were run, not that they passed, and goes at the end of README.md.")).toBe(true);
  });
});

describe("markup exemption review: a behaviour claim with a position in it is still sent back", () => {
  const unit = check("unit", "pytest", ["tests"]);
  const fileCheck: Check = { id: "markup", label: "markup", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "app", path: "public/index.html", text: "upload-error" }), timeoutSeconds: 10 } };

  // Kills: the exemption reading only "a position in the markup", so a "when" the file check cannot show reaches the owner with no finding.
  it.each([
    "The error message appears directly below the upload button when the upload fails.",
    "Users see the error message directly below the upload button.",
  ])("%s", (text) => {
    expect(codesOf(planWith([{ id: "1", text }], { markup: ["1"] }, [unit, fileCheck]))).toContain("claim-static-only");
  });

  it("a markup claim alone is still let through", () => {
    expect(codesOf(planWith([{ id: "1", text: "A level-2 heading is placed between the page title and the table." }], { markup: ["1"] }, [unit, fileCheck]))).not.toContain("claim-static-only");
  });

  // Kills: `structure-claim-test-linked` not reading a linked Gradle task as a test check (the other plan checks do), so a heading-level claim on `gradle check-names` is never sent to a file check.
  it("a markup claim on a linked Gradle task is sent to a file check like one on a test runner", () => {
    const gradle = check("names", "gradle", ["check-names", "--offline"]);
    expect(codesOf(planWith([{ id: "1", text: "A level-2 heading is placed between the page title and the table." }], { names: ["1"] }, [gradle]))).toContain("structure-claim-test-linked");
  });
});

describe("N3 review: a linked task that only compiles the tests is not a test check", () => {
  const run = (line: string) => isTestRunnerCommand(line.split(/\s+/u), { planLinked: true });

  // Kills: `mvn test-compile`, `gradle testClasses` or `gradle check -x test` read as a test check: on the original code they fail with the new test's missing name, which reads "fails without the change" for a test that never ran.
  it.each(["mvn test-compile", "mvn -q testCompile", "gradle testClasses", "./gradlew :app:integrationTestClasses", "mvn initialize", "gradle check -x test", "gradle check --exclude-task test", "gradle check --exclude-task=:app:test"])("%s", (line) => {
    expect(run(line)).toBe(false);
  });

  it("a linked task that runs something is still one", () => {
    expect(run("gradle check-names --offline")).toBe(true);
    expect(run("gradle check")).toBe(true);
    expect(run("gradle check -x lint")).toBe(true);
    expect(run("mvn compile exec:java -Dexec.mainClass=NamesTest")).toBe(true);
  });
});

describe("N3b: the worker compares a Gradle task in a change that edits a test file", () => {
  const compare = async (command: ProjectCommand) => {
    const made = await repositoryWithCandidate({ "src/main/java/Names.java": "class Names {}\n", "src/test/java/NamesTest.java": "// start\n" }, { "src/main/java/Names.java": "class Names { static String initials(String s) { return \"AL\"; } }\n", "src/test/java/NamesTest.java": "class NamesTest {}\n" });
    const runners = {
      async runProjectCommand() { return { exitCode: 1, timedOut: false, stdout: "Exception in thread \"main\" java.lang.AssertionError: expected AL but was null", stderr: "" }; },
      async runAgentCommand(): Promise<never> { throw new Error("none"); },
    };
    try {
      return await runTestProof({
        plan: { source: "project", readiness: [command], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "check")], runners,
        repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
        candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
      });
    } finally {
      await rm(made.directory, { recursive: true, force: true });
    }
  };

  // Kills: the caller left without `planLinked` (L2: `gradle check-names` stayed `not_a_test_check`, so no comparison and no Proven).
  it("gradle check-names is run on the original code", async () => {
    const proof = await compare({ cwd: ".", executable: "gradle", args: ["check-names", "--offline"], timeoutSeconds: 60 });
    expect(proof.items).toEqual([expect.not.objectContaining({ reason: "not_a_test_check" })]);
    expect(proof.items[0]?.verdict).not.toBe("not_applicable");
  });

  // Kills: a build step compared (its failure on the original code would read as the test's).
  it.each([["gradle", ["assemble"]], ["mvn", ["test-compile"]], ["gradle", ["check", "-x", "test"]]] as const)("%s %s stays not a test check", async (executable, args) => {
    const proof = await compare({ cwd: ".", executable, args: [...args], timeoutSeconds: 60 });
    expect(proof.items).toEqual([expect.objectContaining({ verdict: "not_applicable", reason: "not_a_test_check" })]);
  });
});
