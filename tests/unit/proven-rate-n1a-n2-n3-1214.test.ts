// Proven-rate fixes N1a, N2 and N3 (PROVEN-RATE-ANALYSIS-1214, owner decision 1a). Each case names the mutant it kills.
//   N1a: the planner writes behaviour only: `implementation-claim-test-linked` sends the plan back, and ONE revise round satisfies it together with the coverage and path checks (no back-and-forth).
//   N2: a README / section / note requirement is proved by a file read even when its words include "users", "fail" or "run"; a named `.md` is a text file (D1, S3, S4, W4 row 4).
//   N3: `uvx --with-editable . pytest` is a test run; a Gradle task or Maven goal the plan links (`gradle check-names`) counts as a test check.
import { describe, expect, it } from "vitest";
import { builtinFileCheckCommand, createWorkflowSnapshot, fileTextRequirementFiles, isTestRunnerCommand, requirementIsAboutFileText, textRequirementFiles, type PlanDocument } from "@agentx/contracts";
import { namesCodeStructure, planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { autoRevisableFindings } from "../../packages/broker/src/developer/plan-self-check.js";
import { IMPLEMENTATION_CLAIM_GUIDANCE } from "../../packages/broker/src/developer/plan-instructions.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { corpusAnswer, planCorpus, readCorpusAnswer } from "../support/plan-corpus.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

type Check = NonNullable<PlanDocument["checks"]>["proposed"][number];
const check = (id: string, executable: string, args: string[]): Check => ({ id, label: `check ${id}`, command: { cwd: "repo/app", executable, args, timeoutSeconds: 60 } });
const codesOf = (plan: PlanDocument, needs: { docsOnly: boolean } = { docsOnly: false }) => planQualityFindings(plan, { kind: "plan", needs });
const planWith = (claims: PlanDocument["claims"], proves: Record<string, string[]>, checks: Check[], extra: Partial<PlanDocument> = {}): PlanDocument => ({
  schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims,
  checks: { proposed: checks, proves, expectOnBase: Object.fromEntries(checks.map((entry) => [entry.id, "fail" as const])) }, ...extra,
});
/** The codes the three plan checks that could send a plan back and forth give. */
const LOOP_CODES = ["implementation-claim-test-linked", "claim-not-covered", "claim-static-only", "claim-names-path"];
const loopCodes = (plan: PlanDocument) => codesOf(plan).map((finding) => finding.code).filter((code) => LOOP_CODES.includes(code));

describe("N1a: the planner writes behaviour only, and one revise round satisfies every plan check", () => {
  const unit = check("unit", "pytest", ["tests/test_app.py"]);
  // The retest's shapes (W3, X5, W5, X9): a behaviour requirement with an implementation leaf under it, both linked to the one test.
  const first = planWith([
    { id: "1", text: "A duration such as 1h parses to 3600 seconds.", children: [
      { id: "1.1", text: "A duration of 90m parses to 5400 seconds." },
      { id: "1.2", text: "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1." },
    ] },
    { id: "2", text: "A bad duration is refused with a clear message." },
  ], { unit: ["1", "1.1", "1.2", "2"] }, [unit]);

  // Kills: the finding not revisable (the plan reaches the owner with the "how" rows), or not in the set an automatic revision is spent on.
  it("the first plan is sent back for the implementation row, and only for it", () => {
    const found = codesOf(first);
    expect(autoRevisableFindings(found, true).map((finding) => finding.code)).toEqual(["implementation-claim-test-linked"]);
    expect(found.find((finding) => finding.code === "implementation-claim-test-linked")).toMatchObject({ claimIds: ["1.2"], revisable: true });
  });

  // Kills: the planner line that leaves the planner two ways out that each trip another plan check (a file check reads static-only, no check reads not covered): the back-and-forth the analysis feared.
  it("the planner line says the one fix: rewrite the row as behaviour or keep it as a detail sub-claim off the test, and never delete it or take it out of the claims", () => {
    const finding = codesOf(first).find((item) => item.code === "implementation-claim-test-linked")!;
    const line = finding.plannerLine;
    expect(line).toMatch(/^implementation-claim-test-linked: 1\.2 states how the code is written/u);
    expect(line).toMatch(/Requirements state behaviour only\. Do not delete it and do not take it out of the claims\./u);
    expect(line).toMatch(/tag it "detail", make it a sub-claim of the requirement it serves, and remove it from every proves list/u);
    expect(line).not.toMatch(/Delete the requirement|take it out of claims|filesChanged/u);
    expect(line.length).toBeLessThanOrEqual(1000);
    expect(line).toMatch(/Do not move it to a file check.*static-only.*do not leave a requirement with no check.*not covered/isu);
    expect(finding.ownerSentence).toMatch(/to state behaviour only/u);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).toMatch(/^Requirements state behaviour only/u);
    expect(IMPLEMENTATION_CLAIM_GUIDANCE).toMatch(/where a method or test sits, which test file or class a test goes in, how a test is set up/u);
  });

  // Kills: advice that, followed once, leaves a coverage or path finding behind. The revision is the planner doing exactly what the line says.
  it("following the line once (the row kept as a detail sub-claim, off the test) leaves no finding from any of the four checks", () => {
    const revised = planWith([
      { id: "1", text: "A duration such as 1h parses to 3600 seconds.", children: [{ id: "1.1", text: "A duration of 90m parses to 5400 seconds." }, { id: "1.2", text: "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1.", kind: "detail" }] },
      { id: "2", text: "A bad duration is refused with a clear message." },
    ], { unit: ["1", "1.1", "2"] }, [unit], { filesChanged: ["app/durations.py"] });
    expect(loopCodes(revised)).toEqual([]);
    expect(autoRevisableFindings(codesOf(revised), true)).toEqual([]);
  });

  // Kills: documenting the loop away. The two other ways out are exactly what the line forbids: each trips a different check (so a plan told "or move it to a file check" would go back and forth).
  it("the two ways out the line forbids each trip another check", () => {
    const toFile = planWith([
      { id: "1", text: "A duration such as 1h parses to 3600 seconds.", children: [{ id: "1.1", text: "A duration of 90m parses to 5400 seconds." }] },
      { id: "2", text: "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1." },
    ], { unit: ["1", "1.1"], doc: ["2"] }, [unit, check("doc", "grep", ["-q", "UNITS", "app/durations.py"])]);
    expect(loopCodes(toFile)).toContain("claim-static-only");
    const unlinked = planWith([
      { id: "1", text: "A duration such as 1h parses to 3600 seconds.", children: [{ id: "1.1", text: "A duration of 90m parses to 5400 seconds." }] },
      { id: "2", text: "UNITS in app/durations.py maps h to 3600, m to 60 and s to 1." },
    ], { unit: ["1", "1.1"] }, [unit]);
    expect(loopCodes(unlinked)).toContain("claim-not-covered");
  });

  // Kills: claim-names-path telling the planner to put the path in a level 3 claim, which a linked test then sends back (the second back-and-forth).
  it("a level 1 path moved where claim-names-path says does not trip the implementation check", () => {
    const named = planWith([{ id: "1", text: "src/app/orders.ts lists orders newest first" }], { unit: ["1"] }, [unit]);
    const finding = codesOf(named).find((item) => item.code === "claim-names-path")!;
    expect(finding.plannerLine).toMatch(/belongs in `filesChanged`/u);
    expect(finding.plannerLine).not.toMatch(/level 3 claim/u);
    const revised = planWith([{ id: "1", text: "Orders are listed newest first." }], { unit: ["1"] }, [unit], { filesChanged: ["src/app/orders.ts"] });
    expect(loopCodes(revised)).toEqual([]);
  });

  // Kills: the two "send it back" lines pulling a plan opposite ways. `structure-claim-test-linked` (a heading level or position on the page) says move the claim to a built-in file check; ours says delete the how. A claim only one of
  // them names must be satisfied by that one fix, and the other check must stay quiet about it (no claim-static-only for the markup claim after it moves).
  it("a markup-structure claim moved to a file check, beside a deleted implementation row, leaves no finding to revise", () => {
    const fileCheck: Check = { id: "markup", label: "heading markup", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "app", path: "public/index.html", text: "<h2>Recent orders</h2>" }), timeoutSeconds: 10 } };
    const claims = [
      { id: "1", text: "The orders page shows a Recent orders heading." },
      { id: "2", text: "A level-2 heading is placed between the page title and the table." },
      { id: "3", text: "The function uses strings.Fields and a seen set." },
    ];
    const first2 = planWith(claims, { unit: ["1", "2", "3"] }, [unit]);
    expect(autoRevisableFindings(codesOf(first2), true).map((finding) => finding.code).sort()).toEqual(["implementation-claim-test-linked", "structure-claim-test-linked"]);
    const revised2 = planWith(claims.slice(0, 2), { unit: ["1"], markup: ["2"] }, [unit, fileCheck]);
    expect(autoRevisableFindings(codesOf(revised2), true)).toEqual([]);
    // Only the markup claim is let through: a behaviour claim proved by reading the same template is still sent back (the file check does not show what it does).
    const behaviour = planWith([{ id: "1", text: "The orders page shows a Recent orders heading when a customer signs in." }], { markup: ["1"] }, [unit, fileCheck]);
    expect(codesOf(behaviour).map((finding) => finding.code)).toEqual(expect.arrayContaining(["claim-static-only", "check-command-lint"]));
  });

  // Kills: a widened detector that flags real behaviour (every behaviour test would be sent back): the behaviour-word exclusion stays.
  it("behaviour that names a function, a route or a status stays unflagged", () => {
    for (const text of ["parse_duration('1h') returns 3600 seconds.", "A caller can request GET /health and get 200 with JSON {\"status\": \"ok\"}.", "The CLI uses exit code 2 when the config file is missing.", "recordNote is available from the package entry alongside the existing functions."]) {
      expect(namesCodeStructure(text), text).toBe(false);
    }
  });

  // The whole path: the plan goes back to the planner once, with the line, and is shown after the one revision.
  describe("through the plan step", () => {
    const operation = (taskId: string): OperationRecord => ({
      pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
      kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
    } as unknown as OperationRecord);
    const checks = { checks: [{ label: "Durations test", cwd: "repo/demo", executable: "pytest", args: ["tests/test_durations.py"], proves: ["1", "2", "nc1"], expectOnBase: "fail" as const }], none_reason: null };
    // A coding plan names its files by evidence on a claim.
    const evidence = [{ kind: "code" as const, path: "app/durations.py", startLine: 1, endLine: 5, note: "Today only seconds parse." }];
    const plan = (claims: PlanDocument["claims"]) => planDocument({ claims: claims.map((claim, index) => (index === 0 ? { ...claim, evidence } : claim)), decisions: [], notChanging: ["None"], filesChanged: ["app/durations.py"] });

    async function settle(claims: PlanDocument["claims"], planSelfCheck?: unknown) {
      const h = createHarness();
      await h.registerProject();
      const workflow = createWorkflowSnapshot({
        taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
        checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
      });
      const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", ...(planSelfCheck === undefined ? {} : { planSelfCheck }) } as unknown as TaskRecord;
      const answer = { content: planAnswer(plan(claims), { checks }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
      return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation: operation(task.taskId), answer });
    }

    // Kills: an implementation row that reaches the owner on the first pass (the finding warns instead of sending the plan back), and a second revision (a loop).
    it("goes back once with the finding, and a second look shows the plan", async () => {
      const claims = [{ id: "1", text: "A duration such as 1h parses to 3600 seconds." }, { id: "2", text: "The function uses strings.Fields, ToLower and a seen set." }];
      const sentBack = await settle(claims);
      expect(sentBack.kind).toBe("plan_again");
      if (sentBack.kind !== "plan_again") return;
      expect(sentBack.prompt).toContain("implementation-claim-test-linked: 2 states how the code is written");
      expect(sentBack.prompt).toContain("Do not delete it and do not take it out of the claims");
      expect(sentBack.prompt).not.toContain("Delete the requirement");
      expect(sentBack.selfCheck).toMatchObject({ used: 1 });
      const second = await settle(claims, sentBack.selfCheck);
      expect(second.kind).toBe("planned");
    });

    // Kills: a revision that satisfies the finding but is sent back again (a rewritten plan with only behaviour reads as planned at once).
    it("a plan of behaviour only is not sent back", async () => {
      const result = await settle([{ id: "1", text: "A duration such as 1h parses to 3600 seconds." }, { id: "2", text: "A bad duration is refused." }]);
      expect(result.kind).toBe("planned");
    });
  });
});

// The real answers (tests/fixtures/plan-corpus): the corpus index already records which plans the finding sends back (p01, p02 and one more; the finding's detector is unchanged, so no expectation moves). Following the planner line on each
// (delete the flagged requirements from claims and every proves list) must leave NO implementation finding and NO coverage or path finding that the plan did not already have: one revise round is enough on real plans too.
describe("N1a on the plan corpus: one revise round satisfies the plan checks on every real plan the finding sends back", () => {
  const without = (claims: PlanDocument["claims"], gone: ReadonlySet<string>): PlanDocument["claims"] => claims.filter((claim) => !gone.has(claim.id)).map((claim) => ({ ...claim, ...(claim.children === undefined ? {} : { children: without(claim.children, gone) }) }));
  const flaggedEntries = planCorpus().entries.filter((entry) => entry.expect.findingCodes?.includes("implementation-claim-test-linked") === true);

  it("the corpus records the plans that carry the finding", () => {
    expect(flaggedEntries.map((entry) => entry.id)).toEqual(["p01-gpt5-code", "p02-gpt5-code", expect.any(String)]);
  });

  it.each(flaggedEntries.map((entry) => [entry.id, entry] as const))("%s: deleting the flagged requirements leaves nothing to send back again", (_id, entry) => {
    const { plan, findings } = readCorpusAnswer(corpusAnswer(entry));
    const flagged = new Set(findings.filter((finding) => finding.code === "implementation-claim-test-linked").flatMap((finding) => finding.claimIds ?? []));
    expect(flagged.size).toBeGreaterThan(0);
    const proves = Object.fromEntries(Object.entries(plan!.checks!.proves).map(([checkId, ids]) => [checkId, ids.filter((id) => !flagged.has(id))]));
    const revised: PlanDocument = { ...plan!, claims: without(plan!.claims, flagged), checks: { ...plan!.checks!, proves } };
    const before = new Set(findings.map((finding) => finding.code));
    const after = codesOf(revised).filter((finding) => finding.revisable);
    expect(after.map((finding) => finding.code).filter((code) => code === "implementation-claim-test-linked")).toEqual([]);
    for (const finding of after) expect(before.has(finding.code), `a new ${finding.code} after following the line`).toBe(true);
  });
});

describe("N2: a README, section or note requirement is about the file's text (words read as plain words)", () => {
  // The cells' own words (D1, S4, S3 and W4's row 4).
  const D1 = "The README has a Troubleshooting section with three question-and-answer bullets for new users.";
  const S4 = ["The README has a Testing section explaining the two tests that are known to fail.", "The section says the two tests fail on purpose as fixtures and must not be fixed."];
  const S3 = ["The README ends with a one-line note saying the tests were run.", "The note states only that the tests were run, not that they passed, and goes at the end of README.md."];
  const W4 = "README.md names GET /orders/:id/summary in its layout section, as a documentation-only change.";

  // Kills: "users", "fail" and "run" in a README requirement read as behaviour (D1, S4, S3 held at "reading a file does not show what this requirement asks for").
  it.each([D1, ...S4, ...S3, W4])("is about text: %s", (text) => {
    expect(requirementIsAboutFileText(text)).toBe(true);
  });

  // Kills: a cut that hides behaviour. The words BEFORE the cut and every behaviour sentence stay behaviour.
  it.each([
    "Users can sign in and the README lists the pages.",
    "A user who clicks Export gets a CSV.",
    "The endpoint returns 404 when the order is missing.",
    "The export fails with a clear error when the file is missing.",
    "The login page shows a banner for new users.",
    "A request to /orders runs the nightly job.",
    "The note is shown to a user after the tests fail.", // "after ... fail": behaviour, the audience rule never hides a verb
    "The webhook handles pull requests and the section is created when a user signs up.",
  ])("stays behaviour: %s", (text) => {
    expect(requirementIsAboutFileText(text)).toBe(false);
  });

  // Kills: the audience rule reading "when users ..." as an audience.
  it("an audience phrase is plain words only beside words about a document, and a behaviour word between stays behaviour", () => {
    expect(requirementIsAboutFileText("The README has a section for new users.")).toBe(true);
    expect(requirementIsAboutFileText("The README has a section for when users sign in.")).toBe(false);
    expect(requirementIsAboutFileText("The page offers a button for users.")).toBe(false);
  });

  // Kills: a named document turning into a text file by its name alone. The owner's rules stay (readme-base-evidence 1209, #1870): a README requirement in a change with code, or with only a forecast, is not proven by reading, so
  // `textRequirementFiles` still needs a comment, docstring, constant or documentation-line word. (W4 row 4's shape is held for the owner: see the PR.)
  it("a named .md is not a text file by its name alone, and a behaviour requirement naming one is not text", () => {
    expect(textRequirementFiles(W4)).toEqual([]);
    expect(textRequirementFiles("Users can read README.md after they sign in.")).toEqual([]);
    expect(textRequirementFiles("The page for users loads fast.")).toEqual([]);
    expect(textRequirementFiles("app/main.py defines the route.")).toEqual([]);
  });

  // Kills: the comment rule changed (a comment that says something still cuts at "says"; a code file named without a comment word is not text).
  it("the comment and constant rules are as before", () => {
    expect(textRequirementFiles("A comment in app/calc.py says the function returns an error when empty.")).toEqual(["app/calc.py"]);
    expect(textRequirementFiles("PAGE_SIZE in app/config.py is 50.")).toEqual(["app/config.py"]);
    expect(fileTextRequirementFiles("README.md ends with the line 'Thanks'.")).toEqual(["README.md"]);
  });
});

describe("N3: uvx value flags, and a task the plan links", () => {
  const run = (line: string, options?: { planLinked?: boolean }) => isTestRunnerCommand(line.split(/\s+/u), options);

  // Kills: `--with-editable` taken as a bare flag so "." became the program (R2: no test-proof.json at all).
  it("uvx with a value flag before pytest is a test run", () => {
    for (const line of ["uvx --with-editable . pytest tests/test_rr.py", "uvx --with requests --with-editable . pytest -q", "uvx --from pytest pytest", "uvx --python 3.12 --with-requirements requirements.txt pytest", "uvx -p 3.11 pytest", "uv tool run --with-editable . pytest", "uv run --with-editable . pytest", "uvx pytest"]) {
      expect(run(line), line).toBe(true);
    }
  });

  // Kills: a widened reading that calls a lint, a build or a script a test run.
  it("uvx of another tool, and a value taken for the program, are not test runs", () => {
    for (const line of ["uvx ruff check .", "uvx --with-editable . black .", "uvx --with-editable . python script.py", "uvx --with-editable ."]) expect(run(line), line).toBe(false);
  });

  // Kills: `gradle check-names` never read as a test check, with or without the plan linking it (L2: no test-proof.json).
  it("a Gradle task or Maven goal counts only when the plan links it, and never a build step", () => {
    expect(run("gradle check-names --offline")).toBe(false);
    expect(run("gradle check-names --offline", { planLinked: true })).toBe(true);
    expect(run("./gradlew :app:check-names --console=plain", { planLinked: true })).toBe(true);
    expect(run("gradle check", { planLinked: true })).toBe(true);
    expect(run("mvn -q exec:java -Dexec.mainClass=NamesTest", { planLinked: true })).toBe(true);
    expect(run("mvn verify", { planLinked: true })).toBe(true);
    for (const line of ["gradle build", "gradle clean assemble", "./gradlew compileJava", "gradle detekt", "mvn package", "mvn -q clean install", "mvn compile", "gradle tasks", "mvn checkstyle:check"]) expect(run(line, { planLinked: true }), line).toBe(false);
    // The skip flags and the exclusion still win; plain `test` is unchanged.
    expect(run("mvn verify -DskipTests", { planLinked: true })).toBe(false);
    expect(run("gradle build -x test", { planLinked: true })).toBe(false);
    expect(run("gradle test")).toBe(true);
    expect(run("mvn test")).toBe(true);
  });

  // Kills: the plan check ignoring a linked Gradle task: a structure row linked to `gradle check-names` is sent back like one linked to `gradle test`, and a unit-test-less claim says so.
  it("the plan checks read a linked custom task as a test check", () => {
    const gradle = check("names", "gradle", ["check-names", "--offline"]);
    const build = check("assemble", "gradle", ["assemble"]);
    const claims = [{ id: "1", text: "initials('Ada Lovelace') returns 'AL'." }, { id: "2", text: "The method uses strings.Fields and a seen set." }];
    const linked = planWith(claims, { names: ["1", "2"] }, [gradle]);
    expect(codesOf(linked).filter((finding) => finding.code === "implementation-claim-test-linked")).toMatchObject([{ claimIds: ["2"] }]);
    expect(codesOf(linked).filter((finding) => finding.code === "proves-tests-missing")).toMatchObject([{ claimIds: ["1", "2"] }]);
    // A build step the plan links is not a test check: nothing is sent back for it.
    expect(codesOf(planWith(claims, { assemble: ["1", "2"] }, [build])).filter((finding) => finding.code === "implementation-claim-test-linked")).toEqual([]);
  });
});
