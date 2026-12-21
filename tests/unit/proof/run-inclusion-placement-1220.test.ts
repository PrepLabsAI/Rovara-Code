// DEEP-CHECK-1220 Issue 2 (owner 12-20). "The clamp tests run as part of the project's test command" had no rule that could ever prove it (it fell to the behaviour rule, which needs a test that fails on the old code), and the plan check
// only noted it. "The tests are added in the new file test/clamp.test.js" split Proven and Not proven by reviewer judgment. Now: a run-inclusion requirement is read from the run record (the project's unchanged test command ran on the new
// code and passed tests from the new test file, which the old code's run could not hold), a placement requirement from the change's own file list ("Proven: the change adds <path>"), and the plan check sends back a plan that maps either
// to a check. Each case names the mutant it kills; none can read Proven on the code before this lane (the kinds, the rules and the findings did not exist).
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, PROVEN_BY_WORDS, RUN_RECORD_WORDS, isRunInclusionRequirement, isRunRecordRequirement, placementPathsOf, placementProofOf, provenByWordFor, requirementKindOf, runRecordProofOf, type PlanClaim, type PlanDocument, type RunInclusionRun, type RunRecordState } from "@agentx/contracts";
import { buildProofTable, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";
import { changedFilesFromHostFiles } from "../../../packages/broker/src/core/proof/changed-files.js";
import { kindReviewKeyFor } from "../../../packages/broker/src/core/proof/row-kind.js";
import { kindReviewRequirementsOf } from "../../../packages/broker/src/core/build-step/kind-review-run.js";
import { kindOutcomesOfReply } from "../../../packages/broker/src/core/build-step/kind-review.js";
import { planQualityFindings, kindsLinksAccept } from "../../../packages/broker/src/developer/plan-quality.js";
import { NEW_REQUIREMENT_KINDS_GUIDANCE, REQUIREMENT_KIND_GUIDANCE, asksForNewRequirementKinds, withoutNewRequirementKindsText, withoutRequirementKindsText } from "../../../packages/broker/src/developer/plan-instructions.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";

const DIGEST = "d".repeat(64);
const INCLUSION = "The clamp tests run as part of the project's test command.";
const PLACEMENT = "The tests are added in the new file test/clamp.test.js.";
const NEW_FILE = "test/clamp.test.js";
const ok = { pass: true, reason: "ok" };
const kindReview = (kind: "placement" | "detail" | "behaviour"): TestReviewOutcome => ({ ran: true, verdict: { checks: ok, failsForRightReason: ok, real: ok, kind } });

/** The beta 12-20 clamp task's shape: the project's own `npm run test` (Get ready's required check) and the planner's `node --test test/clamp.test.js`. */
const planOf = (claims: PlanClaim[], proves: Record<string, string[]> = { "required-1": ["3"], "proposed-1": ["1"] }): PlanDocument => ({
  schemaVersion: 1, title: "Clamp", why: [{ text: "Add clamp with tests.", author: "w" }], notChanging: [], risks: [], decisions: [],
  claims,
  checks: {
    proposed: [{ id: "proposed-1", label: "node --test test/clamp.test.js", kind: "test", command: { executable: "node", args: ["--test", NEW_FILE], cwd: ".", timeoutSeconds: 120 } }],
    alsoRun: [{ id: "required-1", label: "npm run test", kind: "test", command: { executable: "npm", args: ["run", "test"], cwd: ".", timeoutSeconds: 300 } }],
    proves,
    expectOnBase: { "proposed-1": "fail" },
  },
} as unknown as PlanDocument);
const betaClaims = (inclusionKind: PlanClaim["kind"] = "run-inclusion", placementKind: PlanClaim["kind"] = "placement"): PlanClaim[] => [
  { id: "1", text: "clamp returns min when the value is below min", kind: "behaviour" },
  { id: "3", text: INCLUSION, kind: inclusionKind, children: [{ id: "3.1", text: PLACEMENT, kind: placementKind }] },
];
const OLD_TESTS = ["a", "b", "c", "d", "e"].map((name) => ({ name: `test/old.test.js::${name}`, status: "passed" }));
const NEW_TESTS = ["below", "above", "inside", "min", "max"].map((name) => ({ name: `${NEW_FILE}::clamp ${name}`, status: "passed" }));
const controlRun = (head: number, control: number) => ({ checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: OLD_TESTS.map((test) => test.name), keptPassedCount: 5, controlPassedCount: control, headPassedCount: head, controlFailed: [], controlFailedCount: 0, regressedCount: 0 });
const testProof = (control?: ReturnType<typeof controlRun>) => ({
  schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: DIGEST, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1,
  items: [{ checkId: "readiness:0", label: "npm run test", granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }, { checkId: "readiness:1", label: "node --test", granularity: "check", verdict: "proves_change", reason: "failed_on_old" }],
  ...(control === undefined ? {} : { controlRuns: [control] }),
});
const STATES = [{ repository: "o/clamp", path: "lib/clamp.mjs", state: "added" as const }, { repository: "o/clamp", path: NEW_FILE, state: "added" as const }];
const input = (more: Partial<ProofTableInput> = {}): ProofTableInput => ({
  plan: planOf(betaClaims()),
  checkResults: [{ checkId: "required-1", status: "PASS", testsRan: 10 }, { checkId: "proposed-1", status: "PASS", testsRan: 5 }],
  scenarioRows: [], candidateDigest: DIGEST, recordedCheckIds: ["required-1", "proposed-1"], testProof: testProof(controlRun(10, 5)) as never,
  changedTestFiles: [{ repository: "o/clamp", path: NEW_FILE }] as never,
  changeFileList: STATES.map(({ repository, path }) => ({ repository, path })), changeFileStates: STATES,
  suiteTestNames: new Map([["required-1", [...OLD_TESTS, ...NEW_TESTS]]]),
  testRules: { reviews: { [kindReviewKeyFor("3.1")]: kindReview("placement") }, testSources: [], changedSources: ["lib/clamp.mjs"] },
  ...more,
});
const row = (table: ProofTableInput, id: string) => buildProofTable(table).rows.find((entry) => entry.claimId === id)!;

describe("run inclusion: the words", () => {
  // Kills: the recognizer dropped from the run-record rule (the requirement falls back to the behaviour rule, as in beta 12-20).
  it("reads the real wordings, and is a run-record requirement", () => {
    for (const text of [INCLUSION, "The new tests are part of the project's test run", "The tests are picked up by the test suite", "npm test runs the new tests", "The tests in test/clamp.test.js are run by npm test"]) {
      expect(isRunInclusionRequirement(text), text).toBe(true);
      expect(isRunRecordRequirement(text), text).toBe(true);
    }
  });
  // Kills: a loose recognizer that takes behaviour, a placement or a suite-pass line for run inclusion.
  it("never reads behaviour, a placement, CI or a suite-pass line", () => {
    for (const text of ["The clamp tests are part of the test suite and cover negative numbers", PLACEMENT, "Tests run in CI", "Tests pass with pnpm test", "The API returns 404"]) expect(isRunInclusionRequirement(text), text).toBe(false);
    // Review TP-2309: any back-quoted words are not the project's test command (R7 reads only that one); a back-quoted plain test command still is.
    for (const text of ["The clamp tests run in `npm run test:integration`", "The tests are run by `make lint`"]) expect(isRunInclusionRequirement(text), text).toBe(false);
    expect(isRunInclusionRequirement("The tests are run by `npm test`")).toBe(true);
  });
  it("the planner's tag reads in any spelling", () => {
    expect(requirementKindOf("run_inclusion")).toBe("run-inclusion");
    expect(requirementKindOf("Placement")).toBe("placement");
  });
});

describe("run inclusion: the rule (R7)", () => {
  const run = (over: Partial<RunInclusionRun> = {}): RunInclusionRun => ({ report: "read", newFilePassed: 5, moreThanBefore: true, ...over });
  const verdict = (runs: RunInclusionRun[], states: RunRecordState[] = runs.map(() => "passed"), added = 1) => runRecordProofOf([{ claimId: "3", suiteRun: false, runs: states, inclusion: { addedTestFiles: added, runs } }])[0]!;
  // Kills: R7 reading Proven with no new file, no file names, no new-file test, or no more passing tests than before.
  it("is Proven only with every fact", () => {
    expect(verdict([run()])).toMatchObject({ result: "proven", reason: "run_includes_new_tests" });
    expect(verdict([run()], ["passed"], 0)).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_new_file" });
    expect(verdict([run({ report: "no_file_names", newFilePassed: 0 })])).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_file_names" });
    expect(verdict([run({ report: "no_report", newFilePassed: 0 })])).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_report" });
    expect(verdict([run({ newFilePassed: 0 })])).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_in_run" });
    expect(verdict([run({ moreThanBefore: false })])).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_more" });
  });
  // Kills: R7 skipping the run states (a changed test command, a failed or weakened run, no run at all).
  it("a run that is not a clean pass of the unchanged command never reads Proven", () => {
    expect(verdict([run()], ["setup_changed"])).toMatchObject({ result: "could_not_check", reason: "run_setup_changed" });
    expect(verdict([run()], ["failed"])).toMatchObject({ result: "checked_not_proven", reason: "run_failed" });
    expect(verdict([run()], ["weakened"])).toMatchObject({ result: "checked_not_proven", reason: "run_suite_weakened" });
    expect(verdict([], [])).toMatchObject({ result: "could_not_check", reason: "run_inclusion_not_recorded" });
  });
});

describe("run inclusion in the proof table: the beta shape (5 tests become 10)", () => {
  // Kills: no run-inclusion facts reaching the rule (the requirement stays Not proven, as on the code before this lane).
  it("is Proven: shown by the run", () => {
    const entry = row(input(), "3");
    expect(entry.result).toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ kind: "run", result: "proven", reason: "run_includes_new_tests", words: RUN_RECORD_WORDS.run_includes_new_tests });
    const record = buildProofSummary({ table: buildProofTable(input()), checkResults: input().checkResults });
    expect(record.requirements.find((requirement) => requirement.id === "3")?.provenBy).toBe("run-record");
  });
  // Kills: the beta plan's own mapping (claim 3 under the planner's node --test check) still deciding it: a test of the code is no evidence of a run-record requirement.
  it("is Proven by the run even under the planner's test check, as the beta plan mapped it", () => {
    expect(row(input({ plan: planOf(betaClaims("behaviour"), { "proposed-1": ["1", "3"] }) }), "3").ruleVerdict).toMatchObject({ kind: "run", result: "proven" });
  });
  // Kills: R4 (a change to how the suite runs) left out of R7: a changed test command never shows the project's own run.
  it("a test command that changed: no Proven", () => {
    const changed = [...STATES, { repository: "o/clamp", path: "package.json", state: "edited" as const }];
    const entry = row(input({ changeFileStates: changed, changeFileList: changed.map(({ repository, path }) => ({ repository, path })) }), "3");
    expect(entry.result).not.toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ reason: "run_setup_changed" });
  });
  // Kills: a report with no file names (node:test's JUnit: every class is `test`) read as the new tests running.
  it("no file names in the reports: Couldn't check", () => {
    const unnamed = [...OLD_TESTS, ...NEW_TESTS].map((test) => ({ ...test, name: `test::${test.name.split("::")[1]!}` }));
    const entry = row(input({ suiteTestNames: new Map([["required-1", unnamed]]) }), "3");
    expect(entry.result).not.toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_file_names" });
    // No report at all is its own words (DEEP-CHECK-FU-1220 Issue 2b), not the report-format ones.
    expect(row(input({ suiteTestNames: undefined }), "3").ruleVerdict).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_report" });
  });
  // Kills: the old tests alone (none from the new file) read as inclusion; a file that was there before read as new.
  it("no test from the new file, or a test file that is not new: no Proven", () => {
    expect(row(input({ suiteTestNames: new Map([["required-1", OLD_TESTS]]) }), "3").ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_in_run" });
    const edited = STATES.map((file) => (file.path === NEW_FILE ? { ...file, state: "edited" as const } : file));
    expect(row(input({ changeFileStates: edited }), "3").ruleVerdict).toMatchObject({ result: "could_not_check", reason: "run_inclusion_no_new_file" });
    expect(row(input({ changeFileStates: undefined }), "3").result).not.toBe("proven");
  });
  // Kills (review TP-2309): a report file that only ENDS like the added one (an existing nested test file of the same name) read as the added file running.
  it("an existing nested test file of the same name is not the added file", () => {
    const nested = [...OLD_TESTS, ...["x", "y"].map((name) => ({ name: `packages/a/${NEW_FILE}::${name}`, status: "passed" }))];
    expect(row(input({ suiteTestNames: new Map([["required-1", nested]]), testProof: testProof() as never }), "3").ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_in_run" });
  });
  // Kills: the control run's count ignored (the old code's run passed as many tests as the new one).
  it("a control run that passed as many tests on the old code: Not proven", () => {
    expect(row(input({ testProof: testProof(controlRun(10, 10)) as never }), "3").ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_inclusion_not_more" });
    // With no control run the added file alone shows the old run had none of its tests.
    expect(row(input({ testProof: testProof() as never }), "3").result).toBe("proven");
  });
});

describe("placement: the change's own file list", () => {
  it("reads the paths the words name, and only those", () => {
    expect(placementPathsOf(PLACEMENT)).toEqual([NEW_FILE]);
    expect(placementPathsOf("Put it in `src/lib/clamp.ts` and docs/clamp.md, e.g. 1.2 times")).toEqual(["src/lib/clamp.ts", "docs/clamp.md"]);
    expect(placementPathsOf("The tests go in their own file")).toEqual([]);
  });
  // Kills: a placement Proven with the path absent from the diff, or a path that only ends like a touched one.
  it("is Proven only for an exact path the change adds or edits", () => {
    const files = new Map([[NEW_FILE, "added" as const], ["lib/old.js", "edited" as const], ["lib/gone.js", "removed" as const], ["pkg/test/other.test.js", "added" as const]]);
    const one = (text: string) => placementProofOf({ claims: [{ claimId: "p", text }], changedFiles: files })[0]!;
    expect(one(PLACEMENT)).toMatchObject({ result: "proven", reason: "placement_added" });
    expect(one("The helper is in lib/old.js")).toMatchObject({ result: "proven", reason: "placement_edited" });
    expect(one("The tests are in test/other.test.js")).toMatchObject({ result: "checked_not_proven", reason: "placement_not_in_change" });
    expect(one("The helper is in lib/gone.js")).toMatchObject({ result: "checked_not_proven", reason: "placement_not_in_change" });
    expect(one("The helper is in the new file lib/old.js")).toMatchObject({ result: "checked_not_proven", reason: "placement_not_new" });
    expect(one("The tests are in their own file")).toMatchObject({ result: "could_not_check", reason: "placement_no_path" });
    expect(placementProofOf({ claims: [{ claimId: "p", text: PLACEMENT }], changedFiles: undefined })[0]).toMatchObject({ result: "could_not_check", reason: "placement_files_unknown" });
  });
  // Kills: the table's placement reading missing (3.1 reads Not proven by the test review, as in beta), or the owner's wording changed.
  it("a placement claim for a touched path: Proven: the change adds <path>", () => {
    const entry = row(input(), "3.1");
    expect(entry.result).toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ kind: "change", result: "proven", words: `Proven: the change adds ${NEW_FILE}` });
    const requirement = buildProofSummary({ table: buildProofTable(input()), checkResults: input().checkResults }).requirements.find((entry2) => entry2.id === "3.1")!;
    expect(requirement).toMatchObject({ status: "proven", provenBy: "change-files", placedPaths: [NEW_FILE] });
    expect(provenByWordFor("change-files", [requirement])).toBe(`Proven: the change adds ${NEW_FILE}`);
    expect(PROVEN_BY_WORDS["change-files"]).toBe("Proven: the change adds the file it names");
  });
  // Kills: the placement reading applied to a path the diff does not touch.
  it("a placement claim for a path the diff doesn't touch: Not proven", () => {
    const entry = row(input({ changeFileStates: STATES.filter((file) => file.path !== NEW_FILE) }), "3.1");
    expect(entry.result).not.toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ kind: "change", result: "checked_not_proven", words: `Not proven: the change does not add or edit ${NEW_FILE}` });
  });
  // Kills: the planner's tag alone (no kind review, or a review that read another kind) deciding the row: a behaviour row tagged placement is never Proven by a file in the change.
  it("only a tag the kind review confirmed is read as placement", () => {
    for (const reviews of [{}, { [kindReviewKeyFor("3.1")]: kindReview("behaviour") }, { [kindReviewKeyFor("3.1")]: kindReview("detail") }]) {
      const entry = row(input({ testRules: { reviews, testSources: [], changedSources: ["lib/clamp.mjs"] } }), "3.1");
      expect(entry.ruleVerdict?.kind).not.toBe("change");
      expect(entry.result).not.toBe("proven");
    }
    // No tag, words alone: never a placement row.
    const untagged: PlanClaim[] = [{ id: "3", text: INCLUSION, kind: "run-inclusion", children: [{ id: "3.1", text: PLACEMENT }] }];
    expect(row(input({ plan: planOf(untagged) }), "3.1").ruleVerdict?.kind).not.toBe("change");
  });
  // Kills (review TP-2309): a behaviour parent whose own test is not among the new ones read from its placement part ("Proven: the change adds <path>" on a behaviour requirement).
  it("a placement part never proves its behaviour parent", () => {
    const plan = planOf([{ id: "1", text: "clamp returns min when the value is below min", kind: "behaviour", children: [{ id: "1.1", text: PLACEMENT, kind: "placement" }] }], { "required-1": [], "proposed-1": ["1"] });
    (plan as { provesTests?: Record<string, string[]> }).provesTests = { "1": [`${NEW_FILE}::no such test`] };
    const proof = testProof(controlRun(10, 5)) as { items: unknown[] };
    proof.items = [proof.items[0], { checkId: "readiness:1", label: "node --test", granularity: "test", test: `${NEW_FILE}::clamp below`, verdict: "proves_change", reason: "failed_on_old" }];
    const table = input({ plan, testProof: proof as never, testRules: { reviews: { [kindReviewKeyFor("1.1")]: kindReview("placement") }, testSources: [], changedSources: ["lib/clamp.mjs"] } });
    expect(row(table, "1.1").result).toBe("proven");
    expect(row(table, "1").result).not.toBe("proven");
    expect(row(table, "1").ruleVerdict?.kind).not.toBe("change");
  });
  // Kills: the kind review not asked for a placement row (it would never be confirmed) or not reading the answer.
  it("the kind review is asked for placement rows and reads a placement answer", () => {
    expect(kindReviewRequirementsOf(betaClaims()).map((entry) => entry.id)).toEqual(["3.1"]);
    const asked = kindReviewRequirementsOf(betaClaims());
    expect(kindOutcomesOfReply({ answers: [{ id: "3.1", kind: "placement" }] }, asked)["3.1"]).toMatchObject({ ran: true, verdict: { kind: "placement" } });
  });
  // Kills: the diff's own "new file" line not reaching the file states (every file would read edited).
  it("the host's file list says which files are new", () => {
    const read = changedFilesFromHostFiles("o/clamp", [
      { path: NEW_FILE, status: "added", additions: 3, deletions: 0, patch: "@@ -0,0 +1,3 @@\n+a\n+b\n+c" },
      { path: "lib/old.js", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b" },
      { path: "lib/gone.js", status: "removed", additions: 0, deletions: 2 },
    ] as never, true);
    expect(read.files.map((file) => [file.path, file.fileAdded === true, file.fileDeleted === true])).toEqual([[NEW_FILE, true, false], ["lib/old.js", false, false], ["lib/gone.js", false, true]]);
  });
});

describe("the plan check: a behaviour-rule mapping is a must-fix", () => {
  const findings = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan" });
  const of = (plan: PlanDocument, code: string) => findings(plan).find((finding) => finding.code === code);
  // Kills: the run-inclusion lint missing (the beta plan went to the owner with only the critic's note).
  it("fires for the beta plan's mapping (claim 3 under the planner's test check), and is revisable", () => {
    const finding = of(planOf(betaClaims("behaviour"), { "proposed-1": ["1", "3"] }), "run-inclusion-claim-mismapped");
    expect(finding).toMatchObject({ revisable: true, claimIds: ["3"] });
    expect(finding?.plannerLine).toContain('kind` "run-inclusion"');
  });
  it("fires for a run-inclusion tag on words the rule does not read, and for a run-inclusion line tagged behaviour", () => {
    expect(of(planOf([{ id: "3", text: "The clamp tests are wired up", kind: "run-inclusion" }], { "required-1": ["3"] }), "run-inclusion-claim-mismapped")?.claimIds).toEqual(["3"]);
    expect(of(planOf([{ id: "3", text: INCLUSION, kind: "behaviour" }], { "required-1": ["3"] }), "run-inclusion-claim-mismapped")?.claimIds).toEqual(["3"]);
  });
  // Kills: the lint firing on the right mapping (it would bounce every correct plan).
  it("does not fire on the right mapping: tagged run-inclusion, linked to the project's own test command", () => {
    expect(of(planOf(betaClaims()), "run-inclusion-claim-mismapped")).toBeUndefined();
    expect(of(planOf(betaClaims()), "placement-claim-mismapped")).toBeUndefined();
    expect(of(planOf(betaClaims()), "claim-not-covered")?.claimIds ?? []).not.toContain("3.1");
  });
  // Kills: the placement lint missing for a placement linked to a check, or naming no path.
  it("fires for a placement linked to a check, or naming no path", () => {
    expect(of(planOf(betaClaims(), { "required-1": ["3"], "proposed-1": ["1", "3.1"] }), "placement-claim-mismapped")).toMatchObject({ revisable: true, claimIds: ["3.1"] });
    const noPath: PlanClaim[] = [{ id: "3", text: INCLUSION, kind: "run-inclusion", children: [{ id: "3.1", text: "The tests are in their own file", kind: "placement" }] }];
    expect(of(planOf(noPath, { "required-1": ["3"] }), "placement-claim-mismapped")?.claimIds).toEqual(["3.1"]);
  });
  it("the kind-mismatch finding never offers the new kinds as a fix", () => {
    const plan = planOf(betaClaims());
    expect(kindsLinksAccept(plan, plan.claims[0]!, true)).not.toContain("placement");
    expect(kindsLinksAccept(plan, plan.claims[0]!, true)).not.toContain("run-inclusion");
  });
});

describe("planner guidance for the two kinds", () => {
  it("is asked for only of a worker that knows them", () => {
    const prompt = `Plan quality guidance:\n- ${REQUIREMENT_KIND_GUIDANCE}\n- ${NEW_REQUIREMENT_KINDS_GUIDANCE}\n- next`;
    expect(asksForNewRequirementKinds(prompt)).toBe(true);
    expect(withoutNewRequirementKindsText(prompt)).toBe(`Plan quality guidance:\n- ${REQUIREMENT_KIND_GUIDANCE}\n- next`);
    expect(withoutRequirementKindsText(prompt)).toBe("Plan quality guidance:\n- next");
    expect(NEW_REQUIREMENT_KINDS_GUIDANCE).toContain("\"run-inclusion\"");
    expect(NEW_REQUIREMENT_KINDS_GUIDANCE).toContain("\"placement\"");
  });
});
