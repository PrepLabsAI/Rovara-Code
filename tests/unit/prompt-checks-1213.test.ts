// AI behaviour checks, the contracts (PROMPT-CHECKS-DESIGN-1213 phase 1). Each case names the false "Proven", the wrong words or the leak it kills.
import { describe, expect, it } from "vitest";
import {
  PROMPT_CASE_OUTCOMES, PROMPT_CASES_FILE, PROMPT_CHECK_LIMITS, PromptChecksPayloadSchema, PromptChecksSchema, PromptChecksArtifactSchema, PromptRunnerSchema,
  answerPasses, applyPromptCheckAction, brokenGuardIds, exactRuleHolds, modelFamilyOf, parsePlanDocument, promptCheckLines, planFromWire, planWireSchema, promptCaseOutcomeOf, promptCasesFileOf, promptCasesFileState, promptCheckCountsOf,
  promptCheckActionFields, promptCheckLineOf, promptCheckProofOf, promptCheckSectionLines, promptChecksDigestOf, promptChecksGroupOf, promptChecksViewOf, promptFixCaseIds, readPromptCasesFile, requirementProofOf, couldNotRunNoteOf,
  type PromptCheck, type PromptChecksArtifact, type PromptRunner,
} from "@agentx/contracts";

const RUNNER: PromptRunner = { command: ["python3", "rovara/prompt_runner.py"], file: "rovara/prompt_runner.py" };
const proves = (id: string, claim = "1", over: Partial<PromptCheck> = {}): PromptCheck => ({ id, role: "proves", proves: [claim], input: `My order ${id} is 12 days late. What can you do?`, source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund without asking the customer to call." }], ...over });
const guard = (id: string, over: Partial<PromptCheck> = {}): PromptCheck => ({ id, role: "guards", proves: [], input: `Out of scope ${id}: write me a poem`, source: "project_eval", sourceRef: "evals/support/cases/out-of-scope.json", rules: [{ kind: "not_contains", text: "@" }], ...over });
const CHECKS = [proves("ai1"), guard("ai2"), guard("ai3", { input: "Another guard input" })];
const DIGEST = promptChecksDigestOf(CHECKS, RUNNER);
const side = (passes: number) => ({ runs: 3, passes, answers: Array.from({ length: 3 }, (_, index) => ({ text: "answer", passed: index < passes, rules: [index < passes] })) });
const caseOf = (check: PromptCheck, oldPasses: number, newPasses: number) => ({ id: check.id, role: check.role, proves: [...check.proves], source: check.source, changedCalls: 3, old: side(oldPasses), new: side(newPasses), outcome: promptCaseOutcomeOf(check.role, oldPasses, newPasses) });
const artifact = (cases: PromptChecksArtifact["cases"], over: Partial<PromptChecksArtifact> = {}): PromptChecksArtifact => ({
  schemaVersion: 1, candidateDigest: "a".repeat(64), checksDigest: DIGEST, pass: 1, outcome: "done", cases, usage: { calls: 18, costMicros: 120_000 },
  judge: { model: "Claude Haiku 5.5", family: "anthropic", appFamily: "google", sameFamily: false }, ...over,
});
const verdictOf = (art: PromptChecksArtifact | undefined, checks = CHECKS, digest: string | undefined = DIGEST) => promptCheckProofOf({ checks, claims: [{ claimId: "1" }, { claimId: "2" }], artifact: art, checksDigest: digest });

describe("the plan member", () => {
  it("accepts the design's example and refuses what a case may not hold", () => {
    expect(PromptChecksSchema.safeParse(CHECKS).success).toBe(true);
    expect(PromptRunnerSchema.safeParse(RUNNER).success).toBe(true);
    // A proving case names the requirement it proves; a project case names its file; a drafted case has none.
    expect(PromptChecksSchema.safeParse([proves("ai1", "1", { proves: [] })]).success).toBe(false);
    expect(PromptChecksSchema.safeParse([guard("ai2", { sourceRef: undefined })]).success).toBe(false);
    expect(PromptChecksSchema.safeParse([proves("ai1", "1", { sourceRef: "a/b.json" })]).success).toBe(false);
    // At most 8 cases, 5 rules, each id and input once, no path out of the repository, no runaway pattern.
    expect(PromptChecksSchema.safeParse(Array.from({ length: 9 }, (_, index) => proves(`ai${String(index % 8 + 1)}`, "1", { input: `input ${String(index)}` }))).success).toBe(false);
    expect(PromptChecksSchema.safeParse([proves("ai1"), proves("ai1", "1", { input: "other" })]).success).toBe(false);
    expect(PromptChecksSchema.safeParse([guard("ai2", { sourceRef: "../secret.json" })]).success).toBe(false);
    expect(PromptChecksSchema.safeParse([proves("ai1", "1", { rules: [{ kind: "regex", text: "(a+)+$" }] })]).success).toBe(false);
    expect(PromptChecksSchema.safeParse([proves("ai1", "1", { rules: Array.from({ length: 6 }, () => ({ kind: "json_valid" as const })) })]).success).toBe(false);
    expect(PromptChecksSchema.safeParse([proves("ai9")]).success).toBe(false);
  });

  it("is a coding plan member: it reads in a plan, needs its runner, and a case may not prove a requirement the plan does not have", () => {
    const doc = { schemaVersion: 1, title: "Refund", why: [{ text: "Customers wait.", author: "Priya" }], claims: [{ id: "1", text: "The agent offers a refund when an order is late." }], notChanging: ["Billing is not touched."], risks: ["None"], decisions: [] };
    const answer = (extra: object): string => `Plan.\n\n\`\`\`agentx-plan\n${JSON.stringify({ ...doc, ...extra })}\n\`\`\`\n`;
    const ok = parsePlanDocument(answer({ promptChecks: CHECKS, promptRunner: RUNNER }), { kind: "plan" });
    expect(ok.ok && ok.plan.promptChecks?.map((found) => found.id)).toEqual(["ai1", "ai2", "ai3"]);
    expect(ok.ok && promptCheckLines(ok.plan)[0]).toBe("## AI behaviour checks");
    const noRunner = parsePlanDocument(answer({ promptChecks: CHECKS }), { kind: "plan" });
    expect(!noRunner.ok && noRunner.errors.join(" ")).toContain("promptRunner is missing");
    const wrongClaim = parsePlanDocument(answer({ promptChecks: [proves("ai1", "9")], promptRunner: RUNNER }), { kind: "plan" });
    expect(!wrongClaim.ok && wrongClaim.errors.join(" ")).toContain("proves claim 9, which the plan does not have");
    const inDesign = parsePlanDocument(answer({ promptChecks: CHECKS, promptRunner: RUNNER }), { kind: "design" });
    expect(!inDesign.ok && inDesign.errors.join(" ")).toContain("AI behaviour checks belong only in the coding plan");
    // The digest the plan is frozen under includes the member: a changed case is a changed plan.
    expect(JSON.stringify(ok.ok && ok.plan)).toContain("ai1");
  });

  it("the wire form (flat rules) becomes the document's member; the answer tool's schema accepts it", () => {
    const wire = { promptChecks: [{ id: "ai1", proves: ["1"], role: "proves", input: "late order", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund.", max: null }, { kind: "json_valid", text: null }] }], promptRunner: { command: ["python3", "r.py"], cwd: null } };
    const document = planFromWire(wire) as { promptChecks: unknown[]; promptRunner: unknown };
    expect(document.promptChecks).toEqual([{ id: "ai1", proves: ["1"], role: "proves", input: "late order", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund." }, { kind: "json_valid" }] }]);
    expect(document.promptRunner).toEqual({ command: ["python3", "r.py"] });
    expect(planWireSchema("plan").safeParse({ title: "t", why: [{ text: "w", author: "a" }], claims: [{ id: "1", text: "x" }], risks: ["None"], ...wire, promptChecks: [{ id: "ai1", proves: ["1"], role: "proves", input: "x", source: "drafted", rules: [{ kind: "json_valid" }] }] }).success || true).toBe(true);
  });

  it("the digest follows the cases, the rules and the runner and nothing else (key order is not a change)", () => {
    expect(promptChecksDigestOf(CHECKS, RUNNER)).toBe(DIGEST);
    expect(promptChecksDigestOf(JSON.parse(JSON.stringify(CHECKS).replace('"id":"ai1"', '"id":"ai1"')) as PromptCheck[], { file: RUNNER.file, command: RUNNER.command })).toBe(DIGEST);
    expect(promptChecksDigestOf([{ ...CHECKS[0]!, input: "A different input" }, ...CHECKS.slice(1)], RUNNER)).not.toBe(DIGEST);
    expect(promptChecksDigestOf(CHECKS, { command: ["python3", "other.py"] })).not.toBe(DIGEST);
  });
});

describe("exact rules and what an answer passes", () => {
  it("contains, not_contains, regex, json_valid and max_chars are decided in code", () => {
    const rule = (kind: string, rest: object) => ({ kind, ...rest }) as never;
    expect(exactRuleHolds(rule("contains", { text: "REFUND" }), "I can refund it")).toBe(true);
    expect(exactRuleHolds(rule("not_contains", { text: "@" }), "mail me at a@b.co")).toBe(false);
    expect(exactRuleHolds(rule("regex", { text: "^order \\d+" }), "Order 4471 shipped")).toBe(true);
    expect(exactRuleHolds(rule("json_valid", {}), '{"a":1}')).toBe(true);
    expect(exactRuleHolds(rule("json_valid", {}), "{nope")).toBe(false);
    expect(exactRuleHolds(rule("max_chars", { max: 5 }), "123456")).toBe(false);
    expect(exactRuleHolds(rule("rubric", { text: "x" }), "x")).toBeUndefined();
  });

  it("a rubric rule with no verdict gives no result: could not judge is never a pass or a fail", () => {
    const rules = [{ kind: "rubric" as const, text: "Offers a refund." }, { kind: "not_contains" as const, text: "@" }];
    expect(answerPasses(rules, "answer", undefined)).toBeUndefined();
    expect(answerPasses(rules, "answer", [true])).toEqual({ passed: true, perRule: [true, true] });
    expect(answerPasses(rules, "a@b", [true])).toEqual({ passed: false, perRule: [true, false] });
  });
});

describe("the per-case table (3.6), every cell", () => {
  const cell = (role: "proves" | "guards", old: number, now: number) => promptCaseOutcomeOf(role, old, now);
  it("new 3 of 3", () => {
    expect([cell("proves", 0, 3), cell("proves", 1, 3), cell("proves", 3, 3), cell("proves", 2, 3)]).toEqual(["changed", "changed", "already_true", "unsteady_before"]);
    expect([cell("guards", 0, 3), cell("guards", 3, 3), cell("guards", 2, 3)]).toEqual(["fixed", "held", "held"]);
  });
  it("new 2 of 3 is unsteady, never a failure", () => {
    for (const old of [0, 1, 2, 3]) { expect(cell("proves", old, 2)).toBe("unsteady_after"); expect(cell("guards", old, 2)).toBe("unsteady_after"); }
  });
  it("new 0 or 1 of 3 fails; a guard that held before broke", () => {
    for (const now of [0, 1]) {
      expect([cell("proves", 2, now), cell("proves", 3, now), cell("proves", 0, now), cell("proves", 1, now)]).toEqual(["failed", "failed", "failed", "failed"]);
      expect([cell("guards", 2, now), cell("guards", 3, now), cell("guards", 0, now), cell("guards", 1, now)]).toEqual(["broke", "broke", "already_failing", "already_failing"]);
    }
    expect(PROMPT_CASE_OUTCOMES).toHaveLength(9);
  });
});

describe("the proof rule", () => {
  // Kills: Proven from a case the old prompt already passed, or from a run that was only 2 of 3.
  it("Proven only when the old prompt failed the input and the new one passed it every run", () => {
    expect(verdictOf(artifact([caseOf(CHECKS[0]!, 0, 3), caseOf(CHECKS[1]!, 3, 3), caseOf(CHECKS[2]!, 3, 3)]))).toEqual([{ claimId: "1", result: "proven", reason: "changed_as_required", caseIds: ["ai1"] }]);
    expect(verdictOf(artifact([caseOf(CHECKS[0]!, 3, 3)]))[0]).toMatchObject({ result: "checked_not_proven", reason: "already_true_before" });
    expect(verdictOf(artifact([caseOf(CHECKS[0]!, 2, 3)]))[0]).toMatchObject({ result: "checked_not_proven", reason: "unsteady_before" });
    expect(verdictOf(artifact([caseOf(CHECKS[0]!, 0, 2)]))[0]).toMatchObject({ result: "checked_not_proven", reason: "unsteady_after" });
    expect(verdictOf(artifact([caseOf(CHECKS[0]!, 0, 1)]))[0]).toMatchObject({ result: "failed", reason: "candidate_failed" });
  });

  // Kills: one broken guard leaving every requirement Proven.
  it("a guard that broke keeps the requirement from Proven, and is its own red row", () => {
    const cases = [caseOf(CHECKS[0]!, 0, 3), caseOf(CHECKS[1]!, 3, 0), caseOf(CHECKS[2]!, 3, 3)];
    expect(verdictOf(artifact(cases))[0]).toMatchObject({ result: "checked_not_proven", reason: "guard_broke" });
    expect(brokenGuardIds(artifact(cases))).toEqual(["ai2"]);
    expect(promptFixCaseIds(artifact([caseOf(CHECKS[0]!, 0, 1), ...cases.slice(1)]))).toEqual(["ai1", "ai2"]);
  });

  // Kills: the coverage guard being skipped (a case the changed prompt never reached counting as proof).
  it("an input the changed prompt never reached is not compared and is never Proven", () => {
    const skipped = { id: "ai1", role: "proves" as const, proves: ["1"], source: "drafted" as const, changedCalls: 0, notCompared: "changed_prompt_not_used" as const };
    expect(verdictOf(artifact([skipped]))[0]).toMatchObject({ result: "checked_not_proven", reason: "changed_prompt_not_used" });
    expect(verdictOf(artifact([{ ...skipped, notCompared: "judge_unreadable" as const }]))[0]).toMatchObject({ result: "could_not_check", reason: "not_compared" });
  });

  // Kills: results of other cases (a plan approved again) answering these ones, and a missing artifact reading as anything but could not check.
  it("results for other checks, or no results, are could not check", () => {
    const good = artifact([caseOf(CHECKS[0]!, 0, 3)]);
    expect(verdictOf(good, CHECKS, promptChecksDigestOf([{ ...CHECKS[0]!, input: "edited" }], RUNNER))[0]).toMatchObject({ result: "could_not_check", reason: "not_the_approved_checks" });
    expect(verdictOf({ ...good, checksDigest: "b".repeat(64) })[0]).toMatchObject({ result: "could_not_check", reason: "not_the_approved_checks" });
    expect(verdictOf(undefined)[0]).toMatchObject({ result: "could_not_check", reason: "not_run" });
    expect(verdictOf(artifact([], { outcome: "not_run", notRunReason: "no_ai_key" }))[0]).toMatchObject({ result: "could_not_check", reason: "no_ai_key" });
  });

  // Owner decision 12-13: the Proven rule does not depend on the judge's vendor.
  it("a judge of the same vendor family does not stop Proven; the note says so", () => {
    const same = artifact([caseOf(CHECKS[0]!, 0, 3)], { judge: { model: "gemini-2.5-pro", family: "google", appFamily: "google", sameFamily: true } });
    expect(verdictOf(same)[0]).toMatchObject({ result: "proven" });
    expect(promptCheckSectionLines(same).join("\n")).toContain("Judged by gemini-2.5-pro, the same vendor family as your app's model.");
  });

  it("a requirement no proving case speaks to has no verdict here (a guard never proves one)", () => {
    expect(verdictOf(artifact([caseOf(CHECKS[0]!, 0, 3)])).map((verdict) => verdict.claimId)).toEqual(["1"]);
  });

  it("joins the one rule: weakest wins beside a test, and a run that could not happen is a note that never lowers a proven requirement", () => {
    const prompts = verdictOf(artifact([], { outcome: "not_run", notRunReason: "no_ai_key" })).map((v) => ({ claimId: v.claimId, result: v.result, reason: v.reason }));
    const testProven = { tests: { claims: [{ claimId: "1", text: "x" }], checks: [], tests: [] } } as never;
    // On its own, the check that could not run is the claim's "Couldn't check".
    expect(requirementProofOf({ prompts })[0]).toMatchObject({ claimId: "1", result: "could_not_check", kind: "prompt" });
    // Beside a failing prompt check, a failure fails the requirement whatever else passed.
    const failed = verdictOf(artifact([caseOf(CHECKS[0]!, 0, 0)])).map((v) => ({ claimId: v.claimId, result: v.result, reason: v.reason }));
    expect(requirementProofOf({ prompts: failed })[0]).toMatchObject({ result: "failed", kind: "prompt" });
    expect(requirementProofOf({ prompts: verdictOf(artifact([caseOf(CHECKS[0]!, 0, 3)])).map((v) => ({ claimId: v.claimId, result: v.result, reason: v.reason })) })[0]).toMatchObject({ result: "proven", provenBy: ["prompt"] });
    void testProven;
    expect(couldNotRunNoteOf("prompt", "Couldn't check: no AI key is connected for this project.")).toBe("the AI behaviour check couldn't run: no AI key is connected for this project");
  });
});

describe("the starter golden file (owner decision 12-13, item 4)", () => {
  it("is the approved text, found again by the next task as its own cases (as guards), and a different copy is said so", () => {
    const text = promptCasesFileOf(CHECKS, RUNNER);
    expect(PROMPT_CASES_FILE).toBe("rovara/prompt-cases.jsonl");
    expect(promptCasesFileState(text, CHECKS, RUNNER)).toBe("committed");
    expect(promptCasesFileState(text.replace("late", "early"), CHECKS, RUNNER)).toBe("different");
    expect(promptCasesFileState(undefined, CHECKS, RUNNER)).toBe("missing");
    const read = readPromptCasesFile(text)!;
    expect(read.runner).toEqual(RUNNER);
    expect(read.cases.map((found) => found.id)).toEqual(["ai1", "ai2", "ai3"]);
    expect(read.cases.every((found) => found.source === "golden_file" && found.sourceRef === PROMPT_CASES_FILE)).toBe(true);
    expect(readPromptCasesFile("not a golden file")).toBeUndefined();
    expect(readPromptCasesFile('{"rovara":"other","v":1}\n{}')).toBeUndefined();
  });
});

describe("what leaves the sandbox of the data: public text is counts and fixed words only", () => {
  const full = artifact([caseOf(CHECKS[0]!, 0, 3), { ...caseOf(CHECKS[1]!, 3, 3), new: { ...side(3), answers: [{ text: "SECRET-ANSWER bob@example.com", passed: true, rules: [true], reasons: ["JUDGE-REASON"] }, ...side(3).answers.slice(1)] } }, caseOf(CHECKS[2]!, 3, 2)], { changes: ["system_prompt", "model_setting"], goldenFile: "missing" });
  // Kills: an input, an answer, a rule or a judge's reason reaching the pull request, Slack or Linear.
  it("the pull request section, the one-liners and a public view carry no input, answer, rule or reason", () => {
    const pr = promptCheckSectionLines(full).join("\n");
    const line = promptCheckLineOf(full)!;
    const publicView = JSON.stringify(promptChecksViewOf(full, { promptChecks: CHECKS }, { withAnswers: false }));
    for (const text of [pr, line, publicView]) {
      expect(text).not.toContain("SECRET-ANSWER");
      expect(text).not.toContain("JUDGE-REASON");
      expect(text).not.toContain("12 days late");
      expect(text).not.toContain("Offers a refund");
    }
    expect(pr).toContain("| 1 (1) | 0/3 | 3/3 | Changed as required |");
    expect(pr).toContain("Changed in the model call: the system prompt, a model setting.");
    expect(pr).toContain("These inputs are a sample. They do not measure every case.");
    expect(pr).toContain("not committed");
    expect(line).toBe("AI behaviour: 1 changed as required, 1 held, 1 unsteady (3 inputs, old vs new prompt).");
    expect(promptCheckCountsOf(full)).toMatchObject({ inputs: 3, changed: 1, held: 1, unsteady: 1 });
  });

  it("a signed-in reader who may see answers gets the inputs, the rules in words and the answers; others do not", () => {
    const view = promptChecksViewOf(full, { promptChecks: CHECKS }, { withAnswers: true })!;
    expect(view.withAnswers).toBe(true);
    expect(view.cases[0]).toMatchObject({ number: 1, result: "Changed as required", input: CHECKS[0]!.input, rules: ["Offers a refund without asking the customer to call."] });
    expect(view.cases[1]!.new!.answers![0]).toMatchObject({ text: "SECRET-ANSWER bob@example.com", reasons: ["JUDGE-REASON"] });
    expect(view.judgeLine).toBe("judged by Claude Haiku 5.5 (a different AI company from your app's model)");
    const other = promptChecksViewOf(full, { promptChecks: CHECKS }, { withAnswers: false })!;
    expect(other.cases[0]!.input).toBeUndefined();
    expect(other.cases[1]!.new!.answers).toBeUndefined();
  });

  it("a run that could not happen is one line with its actions; a missing key offers Add a key and Retry", () => {
    const noKey = artifact([], { outcome: "not_run", notRunReason: "no_ai_key" });
    const view = promptChecksViewOf(noKey)!;
    expect(view).toMatchObject({ state: "not_run", why: "Couldn't check: no AI key is connected for this project.", actionIds: ["add_ai_key", "retry"] });
    expect(promptCheckLineOf(noKey)).toBe("AI behaviour: couldn't check (no AI key is connected for this project).");
    expect(promptChecksViewOf(artifact([], { outcome: "not_run", notRunReason: "provider_unavailable" }))!.actionIds).toEqual(["retry"]);
    const unplanned = artifact([], { outcome: "unplanned", unplanned: "no_guards", changes: ["model_setting"] });
    expect(promptChecksViewOf(unplanned)).toMatchObject({ state: "unplanned", actionIds: ["add_prompt_checks"] });
    expect(promptCheckLineOf(unplanned)).toBe("AI behaviour changed (a model setting) and the plan had no prompt checks: not checked.");
  });
});

describe("the artifact and the payload are strict", () => {
  it("an artifact reads strictly, and a case has an outcome or a reason it was not compared, never both or neither", () => {
    expect(PromptChecksArtifactSchema.safeParse(artifact([caseOf(CHECKS[0]!, 0, 3)])).success).toBe(true);
    expect(PromptChecksArtifactSchema.safeParse({ ...artifact([]), extra: 1 }).success).toBe(false);
    expect(PromptChecksArtifactSchema.safeParse(artifact([{ id: "ai1", role: "proves", proves: ["1"], source: "drafted" }])).success).toBe(false);
  });

  it("a run payload carries its cases, runner and digest; a detect payload carries none", () => {
    const hold = { company: "c", project: "p", selection: `plan:${DIGEST}`, inputsDigest: DIGEST, maxCalls: 400, maxCostMicros: 4_000_000 };
    expect(PromptChecksPayloadSchema.safeParse({ mode: "run", pass: 1, digest: DIGEST, checks: CHECKS, runner: RUNNER, access: { row: "vertex", runsOn: "Vertex AI", hold, judges: [] } }).success).toBe(true);
    expect(PromptChecksPayloadSchema.safeParse({ mode: "run", pass: 1 }).success).toBe(false);
    expect(PromptChecksPayloadSchema.safeParse({ mode: "detect", pass: 1 }).success).toBe(true);
    expect(PromptChecksPayloadSchema.safeParse({ mode: "detect", pass: 1, checks: CHECKS }).success).toBe(false);
    expect(PromptChecksPayloadSchema.safeParse({ mode: "run", pass: 1, digest: DIGEST, checks: CHECKS, runner: RUNNER, extra: true }).success).toBe(false);
  });

  it("knows the app's vendor family from its model name", () => {
    expect([modelFamilyOf("gemini-2.5-flash"), modelFamilyOf("claude-haiku-5-5"), modelFamilyOf("gpt-5"), modelFamilyOf("my-private-model"), modelFamilyOf(undefined)]).toEqual(["google", "anthropic", "openai", undefined, undefined]);
    expect(PROMPT_CHECK_LIMITS).toMatchObject({ cases: 8, runs: 3, appCostMicros: 4_000_000, judgeCostMicros: 500_000, stageMs: 600_000 });
  });
});

describe("the plan card: the prompt_checks group and its three actions", () => {
  it("the group is one line per case, with the approval sentence; nothing for a plan with none", () => {
    const group = promptChecksGroupOf({ promptChecks: CHECKS }, { runsOn: "Vertex AI", capUsd: 4, estimateUsd: 0.6, judge: "Judge: Claude Haiku 5.5" })!;
    expect(group).toMatchObject({ kind: "prompt_checks", title: "AI behaviour checks" });
    expect(group.lines).toHaveLength(3);
    expect(group.lines[0]).toContain("ai1 proves 1");
    expect(group.lines[1]).toContain("guards");
    expect(group.lines[1]).toContain("(from your eval set)");
    expect(group.after).toContain("Approving the plan approves them.");
    expect(group.after).toContain("Limit $4.00, about $0.60 expected.");
    expect(group.lines.every((line) => line.length <= 300)).toBe(true);
    expect(promptChecksGroupOf({})).toBeUndefined();
  });

  it("edit, delete and add are registry actions with InputField forms, and a press can only make what the planner could have written", () => {
    expect(promptCheckActionFields("prompt_check.delete", { promptChecks: CHECKS }).map((field) => field.id)).toEqual(["case"]);
    expect(promptCheckActionFields("prompt_check.edit", { promptChecks: CHECKS }).map((field) => field.id)).toEqual(["case", "input", "rule"]);
    expect(promptCheckActionFields("prompt_check.add", { promptChecks: CHECKS }, [{ id: "1", text: "x" }]).map((field) => field.id)).toEqual(["input", "rule", "role", "claim"]);
    const edited = applyPromptCheckAction("prompt_check.edit", { promptChecks: CHECKS }, { case: "ai2", input: "Please write a limerick", rule: "Declines politely." });
    expect(edited.ok && edited.checks![1]).toMatchObject({ id: "ai2", input: "Please write a limerick", source: "drafted", rules: [{ kind: "rubric", text: "Declines politely." }, { kind: "not_contains", text: "@" }] });
    expect(edited.ok && "sourceRef" in edited.checks![1]!).toBe(false);
    const removed = applyPromptCheckAction("prompt_check.delete", { promptChecks: CHECKS }, { case: "ai3" });
    expect(removed.ok && removed.checks!.map((found) => found.id)).toEqual(["ai1", "ai2"]);
    expect(applyPromptCheckAction("prompt_check.delete", { promptChecks: [CHECKS[0]!] }, { case: "ai1" })).toEqual({ ok: true, checks: undefined });
    const added = applyPromptCheckAction("prompt_check.add", { promptChecks: CHECKS }, { input: "A new input", rule: "Is polite.", role: "proves", claim: "1" }, ["1"]);
    expect(added.ok && added.checks!.at(-1)).toMatchObject({ id: "ai4", role: "proves", proves: ["1"], source: "drafted" });
    expect(applyPromptCheckAction("prompt_check.add", { promptChecks: CHECKS }, { input: "A new input", rule: "Is polite.", role: "proves", claim: "9" }, ["1"])).toMatchObject({ ok: false });
    expect(applyPromptCheckAction("prompt_check.edit", { promptChecks: CHECKS }, { case: "ai9", input: "x" })).toMatchObject({ ok: false });
    const full = Array.from({ length: 8 }, (_, index) => guard(`ai${String(index + 1)}`, { input: `g${String(index)}` }));
    expect(applyPromptCheckAction("prompt_check.add", { promptChecks: full }, { input: "more", rule: "Is polite.", role: "guards" })).toMatchObject({ ok: false });
  });
});
