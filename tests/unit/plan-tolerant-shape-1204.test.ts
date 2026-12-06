// G1204-104: a plan whose `e2e` or `checks` part is written in a harmless, unambiguous shape (a single object for a list, snake_case names, an empty list left out, an empty member) is read, not sent back for a retry.
// A shape whose meaning is not clear, and every rule for a check's command, is read exactly as before. A plan that could not be read names the exact field and the shape it must have.
import { describe, expect, it } from "vitest";
import {
  PLAN_DOCUMENT_INFO_STRING, PLAN_REPAIR_CHECKS_EXAMPLE, PLAN_REPAIR_CLAIMS_EXAMPLE, PLAN_REPAIR_E2E_EXAMPLE, parsePlanDocument, planAnswerProposesChecks, planRepairFieldLines, planRepairGuidance, withCiChecks, type WorkflowCheck,
} from "@agentx/contracts";
import { tolerantPlanObject } from "../../packages/contracts/src/plan-tolerant-shape.js";

const answerOf = (document: unknown): string => `Plan.\n\n\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n${JSON.stringify(document)}\n\`\`\`\n`;
const BODY = { schemaVersion: 1, title: "Append a line", ...PLAN_REPAIR_CLAIMS_EXAMPLE };
const reading = { kind: "plan" as const, checks: { repositoryPaths: ["repo"], required: [] as WorkflowCheck[] } };
const worker = { kind: "plan" as const };
const FILE_CHECK = { label: "README has the new line", kind: "file-contains", cwd: "repo", path: "README.md", text: "line", proves: ["1"] };
const COMMAND_CHECK = { label: "Line is in README", cwd: "repo", executable: "grep", args: ["-qxF", "line", "README.md"], proves: ["1"] };
const SCENARIO = { scenarioId: "s1", requirementId: "1", requestedTargetIds: ["web"], required: true, accountProfileId: "rovara-anonymous", minimumEvidence: "runtime", requiredRealComponentIds: [], steps: [{ kind: "navigate", path: "/" }], assertions: [{ kind: "visible", testId: "home", equals: true }] };
const E2E = PLAN_REPAIR_E2E_EXAMPLE;
/** The object without the named members. */
const without = (entry: Record<string, unknown>, ...names: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(entry).filter(([name]) => !names.includes(name)));
const { scenarios: [EXAMPLE_SCENARIO] } = PLAN_REPAIR_E2E_EXAMPLE;

/** Reads the document as the broker reads it (checks read) and as the worker does (checks not read): a plan that reads must read both ways. */
function both(document: unknown) {
  const broker = parsePlanDocument(answerOf(document), reading);
  const reader = parsePlanDocument(answerOf(document), worker);
  expect(reader.ok && broker.ok || !reader.ok && !broker.ok || (!reader.ok && broker.ok), "the worker never reads a plan the broker cannot").toBe(true);
  return broker;
}
/** The worker's reading, which names a malformed check (the broker drops the checks with a note instead). */
const refusedBy = (document: unknown): { ok: boolean; errors: string[] } => { const read = parsePlanDocument(answerOf(document), worker); return { ok: read.ok, errors: read.ok ? [] : read.errors }; };
const errorsOf = (document: unknown): string[] => refusedBy(document).errors;

describe("the checks part: harmless shapes are read", () => {
  it("a single check object instead of the member's list", () => {
    const read = both({ ...BODY, checks: COMMAND_CHECK });
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.proposal?.proposed).toHaveLength(1);
  });

  it("a bare list of checks instead of the member's object", () => {
    const read = both({ ...BODY, checks: [FILE_CHECK, COMMAND_CHECK] });
    expect(read.ok && read.proposal?.proposed).toHaveLength(2);
  });

  it("one check object inside `checks` instead of a list, and a missing list beside a stated reason is an empty one", () => {
    expect(both({ ...BODY, checks: { checks: FILE_CHECK, none_reason: null } })).toMatchObject({ ok: true });
    const none = both({ ...BODY, checks: { none_reason: "Nothing here can be tested by a command" } });
    expect(none).toMatchObject({ ok: true });
    expect(none.ok && none.proposal?.proposed).toHaveLength(0);
  });

  it("snake_case and camelCase names, a claim id as text or as a whole number, and one claim as text", () => {
    const read = both({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, proves: 1, expect_on_base: "FAIL", timeout_seconds: "30" }, { ...FILE_CHECK, kind: "file_contains", proves: "1" }], noneReason: null } });
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.proposal?.proposed).toHaveLength(2);
    expect(read.ok && read.plan.checks?.expectOnBase).toEqual({ "proposed-1": "fail" });
  });

  it("no arguments written means none, no claims named means none, and null optional fields are dropped", () => {
    const read = both({ ...BODY, checks: { checks: [{ label: "Tests pass", cwd: "repo", executable: "pytest", expectOnBase: null, timeoutSeconds: null }] } });
    expect(read).toMatchObject({ ok: true });
  });

  it("an empty checks member (null, {} or []) is a plan with no checks proposed", () => {
    for (const checks of [null, {}, []]) expect(both({ ...BODY, checks })).toMatchObject({ ok: true });
  });

  it("the answer's own count of proposed checks, and the CI checks added to it, read the same shapes", () => {
    expect(planAnswerProposesChecks(answerOf({ ...BODY, checks: COMMAND_CHECK }))).toBe(true);
    expect(planAnswerProposesChecks(answerOf({ ...BODY, checks: [COMMAND_CHECK] }))).toBe(true);
    expect(planAnswerProposesChecks(answerOf({ ...BODY, checks: { checks: [] } }))).toBe(false);
    const merged = withCiChecks(answerOf({ ...BODY, checks: COMMAND_CHECK }), [{ label: "CI tests", cwd: "repo", executable: "npm", args: ["test"] }]);
    const read = parsePlanDocument(merged, reading);
    expect(read.ok && read.proposal?.proposed).toHaveLength(2);
  });
});

describe("the checks part: what is not clear, and every rule for a command, is read as before", () => {
  it("arguments written as one string are not split", () => {
    expect(errorsOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: "-qxF line README.md" }] } }).join("\n")).toMatch(/check Line is in README: args has the wrong type/u);
  });

  it("a claim number with a fraction could be two ids and is not guessed", () => {
    expect(errorsOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, proves: [1.1] }] } }).join("\n")).toMatch(/check Line is in README: proves/u);
  });

  it("an unknown property, a check with no label and a claim the plan does not have are still named", () => {
    expect(errorsOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, command: "grep -q" }] } }).join("\n")).toMatch(/unknown property "command"/u);
    expect(errorsOf({ ...BODY, checks: { checks: [{ cwd: "repo", executable: "grep", args: [] }] } }).join("\n")).toMatch(/label is missing/u);
    expect(errorsOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, proves: ["9"] }] } }).join("\n")).toMatch(/proves claim 9, which the plan does not have/u);
  });

  it("the command rules are unchanged: a program with spaces, a shell operator, a control character and a path outside the repository are all refused", () => {
    for (const executable of ["grep -q", "grep;ls", "../grep", "/bin/grep"]) expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, executable }] } }), executable).toMatchObject({ ok: false });
    expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: ["a\nb"] }] } })).toMatchObject({ ok: false });
    expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, cwd: "../elsewhere" }] } })).toMatchObject({ ok: false });
    // Numbers written as arguments become the same text they would have been written as; an object is not an argument.
    expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: ["-n", 3, { sh: "x" }] }] } })).toMatchObject({ ok: false });
    expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: ["-n", 3] }] } })).toMatchObject({ ok: true });
  });
});

describe("the checks part: a spelling of a field never lets in a field the rules do not allow, or replaces one that was written", () => {
  const forbidden: Array<[string, Record<string, unknown>]> = [["run_as", { run_as: "root" }], ["runAs", { runAs: "root" }], ["env", { env: { A: "b" } }], ["ENV", { ENV: { A: "b" } }], ["shell", { shell: true }], ["Shell", { Shell: "sh" }], ["working_dir", { working_dir: "/" }]];
  it.each(forbidden)("%s is still an unknown property", (name, extra) => {
    expect(errorsOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, ...extra }] } }).join("\n")).toContain(`unknown property "${name}"`);
  });

  it("a field written twice (snake_case and camelCase, in either order) is refused, never merged: the safe one is not overridden", () => {
    const pairs: Array<[string, string]> = [["cwd", "Cwd"], ["timeoutSeconds", "timeout_seconds"], ["expectOnBase", "expect_on_base"], ["executable", "EXECUTABLE"]];
    for (const [camel, other] of pairs) {
      const value = camel === "cwd" ? "../elsewhere" : camel === "executable" ? "sh" : camel === "expectOnBase" ? "fail" : 5;
      const first = { ...COMMAND_CHECK, [other]: value, [camel]: COMMAND_CHECK[camel as "cwd"] ?? (camel === "timeoutSeconds" ? 10 : "pass") };
      const entries = Object.entries(first);
      const reversed = Object.fromEntries([...entries].reverse());
      for (const check of [first, reversed]) expect(errorsOf({ ...BODY, checks: { checks: [check] } }).join("\n"), `${camel} / ${other}`).toContain(`unknown property "${other}"`);
    }
  });

  it("a member written `__proto__` does not set the check's prototype or supply its `kind`: a check that needs it is refused", () => {
    const answer = answerOf({ ...BODY, checks: { checks: ["CHECK"] } }).replace('"CHECK"', `{"label":"L","cwd":"repo","path":"README.md","text":"x","proves":["1"],"__proto__":{"kind":"file-contains"}}`);
    expect(parsePlanDocument(answer, worker).ok).toBe(false);
    const read = tolerantPlanObject(JSON.parse(`{"checks":{"checks":[{"label":"L","__proto__":{"kind":"file-contains"}}]}}`) as Record<string, unknown>);
    expect(Object.keys((read["checks"] as { checks: Array<Record<string, unknown>> }).checks[0]!).sort()).toEqual(["__proto__", "label", "proves"]);
  });

  it("a number with a fraction or an exponent written as an argument is not turned into text (1.10 would read as 1.1)", () => {
    for (const arg of [1.1, 1e21, Number("12345678901234567890"), 0.5]) expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: ["--v", arg] }] } }), String(arg)).toMatchObject({ ok: false });
    expect(refusedBy({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: ["--n", -3, 0] }] } })).toMatchObject({ ok: true });
  });

  it("a whole number written another way (1.0, 1e3, 10E1, -0) is not turned into text: its value is whole, but the text typed was not the number's own text", () => {
    const written = (arg: string): string => answerOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: ["--n", "ARG"] }] } }).replace('"ARG"', arg);
    for (const arg of ["1.0", "1e3", "10E1", "-0", "3.000"]) expect(parsePlanDocument(written(arg), worker).ok, arg).toBe(false);
    for (const arg of ["3", "-3", "0", "1000"]) expect(parsePlanDocument(written(arg), worker).ok, arg).toBe(true);
    // The CI checks are added beside the planner's own, read the same way: a check whose argument was 1e3 is kept as written, never rewritten to "1000".
    const ci = withCiChecks(written("1e3"), [{ label: "Unit tests", cwd: "repo", executable: "npm", args: ["test"] }]);
    expect(ci).not.toContain('"1000"');
  });
});

describe("the browser and API checks part: harmless shapes are read", () => {
  it("a null, an empty object or an empty list is no e2e at all", () => {
    for (const e2e of [null, {}, []]) {
      const read = both({ ...BODY, e2e });
      expect(read).toMatchObject({ ok: true });
      expect(read.ok && read.plan.e2e).toBeUndefined();
    }
  });

  it("a single scenario, a single step and a single assertion where lists are expected", () => {
    const read = both({ ...BODY, e2e: { ...E2E, scenarios: { ...EXAMPLE_SCENARIO, steps: { kind: "navigate", path: "/" }, assertions: { kind: "visible", testId: "home", equals: true } } } });
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.plan.e2e?.schemaVersion === 1 && read.plan.e2e.scenarios[0]?.steps).toEqual([{ kind: "navigate", path: "/" }]);
  });

  it("empty lists left out (account refs, export deltas, real components), and a scenario target left out beside one e2e target", () => {
    const scenario = without(SCENARIO, "requestedTargetIds", "requiredRealComponentIds");
    const read = both({ ...BODY, e2e: { schemaVersion: 1, requestedTargetIds: "web", scenarios: [scenario] } });
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.plan.e2e?.schemaVersion === 1 && read.plan.e2e.requestedTargetIds).toEqual(["web"]);
  });

  it("snake_case names, a version written as text, and `required` left out (read as required) or written as text", () => {
    const rest = without(SCENARIO, "required");
    const read = both({ ...BODY, e2e: { schema_version: "1", requested_target_ids: ["web"], scenarios: [{ scenario_id: "s1", requirement_id: "1", requested_target_ids: ["web"], account_profile_id: "rovara-anonymous", minimum_evidence: "runtime", steps: rest.steps, assertions: rest.assertions }, { ...SCENARIO, scenarioId: "s2", required: "false" }] } });
    expect(read).toMatchObject({ ok: true });
    expect(read.ok && read.plan.e2e?.schemaVersion === 1 && read.plan.e2e.scenarios.map((entry) => entry.required)).toEqual([true, false]);
  });
});

describe("the browser and API checks part: what is not clear is read as before, and said exactly", () => {
  it("a scenario with no assertions, no account profile or no evidence level is not made up", () => {
    const noAssertions = without(SCENARIO, "assertions");
    expect(errorsOf({ ...BODY, e2e: { ...E2E, scenarios: [noAssertions] } }).join("\n")).toMatch(/e2e scenarios 1 assertions is missing/u);
    const noProfile = without(SCENARIO, "accountProfileId");
    expect(errorsOf({ ...BODY, e2e: { ...E2E, scenarios: [noProfile] } }).join("\n")).toMatch(/e2e scenarios 1 accountProfileId is missing/u);
  });

  it("two target ids with a scenario that names none is not guessed, and a missing version is not guessed", () => {
    const scenario = without(SCENARIO, "requestedTargetIds");
    expect(errorsOf({ ...BODY, e2e: { ...E2E, requestedTargetIds: ["web", "api"], scenarios: [scenario] } }).join("\n")).toMatch(/e2e scenarios 1 requestedTargetIds is missing/u);
    const noVersion = without(E2E, "schemaVersion");
    expect(parsePlanDocument(answerOf({ ...BODY, e2e: noVersion }), worker)).toMatchObject({ ok: false });
  });

  it("an application intent (version 2) is left as written", () => {
    const app = { schemaVersion: 2, scenarios: SCENARIO };
    expect(tolerantPlanObject({ e2e: app })["e2e"]).toEqual({ ...app, scenarios: SCENARIO });
  });

  it("the input document is never changed", () => {
    const document = { ...BODY, checks: COMMAND_CHECK, e2e: { ...E2E, scenarios: EXAMPLE_SCENARIO } };
    const before = JSON.stringify(document);
    tolerantPlanObject(document);
    expect(JSON.stringify(document)).toBe(before);
  });
});

describe("a plan that cannot be read names the exact field and the shape it must have", () => {
  it("a scenario whose steps are a string: the field and its shape, beside the example", () => {
    const errors = errorsOf({ ...BODY, e2e: { ...E2E, scenarios: [{ ...EXAMPLE_SCENARIO, steps: "open the page" }] } });
    const guidance = planRepairGuidance(errors);
    expect(guidance).toContain("The exact fields to fix, and the shape each must have:");
    expect(guidance).toContain("Field `e2e.scenarios[].steps`: expected a list of step objects");
    expect(guidance).toContain(JSON.stringify(PLAN_REPAIR_E2E_EXAMPLE, null, 2));
  });

  it("a check whose arguments are a string: the field and its shape, beside the example", () => {
    const guidance = planRepairGuidance(errorsOf({ ...BODY, checks: { checks: [{ ...COMMAND_CHECK, args: "-qxF" }] } }));
    expect(guidance).toContain("Field `checks.checks[].args`: expected a list of text arguments (a whole script is ONE argument)");
    expect(guidance).toContain(JSON.stringify(PLAN_REPAIR_CHECKS_EXAMPLE, null, 2));
  });

  it("names at most six fields, each once, and nothing for a field it does not know", () => {
    const many = ["scenarioId", "requirementId", "required", "accountProfileId", "minimumEvidence", "steps", "assertions"].map((field) => `the plan: e2e scenarios 1 ${field} is missing`);
    expect(planRepairFieldLines([...many, ...many])).toHaveLength(6);
    expect(planRepairFieldLines(["the plan: e2e scenarios 1 surprise is missing", "claim 1: text is empty", "the plan: checks needs a `checks` list"])).toEqual([]);
  });
});

describe("G1206: the ids a model spells a little differently are the ids it meant (plan retries; nothing is invented, nothing is cut)", () => {
  const decision = PLAN_REPAIR_CLAIMS_EXAMPLE.decisions[0];
  const withDecision = (change: Record<string, unknown>, ...dropped: string[]) => ({ ...BODY, decisions: [{ ...without(decision, ...dropped), ...change }] });
  const read = (document: unknown) => { const result = parsePlanDocument(answerOf(document), worker); return result.ok ? result.plan : undefined; };

  it("a decision id in capitals, or a number, is the lowercase id the format spells", () => {
    expect(read(withDecision({ id: "D1" }))?.decisions[0]?.id).toBe("d1");
    expect(read(withDecision({ id: 2 }))?.decisions[0]?.id).toBe("d2");
  });

  it("a claim id written as a whole number, and the claim a decision is about as one, are the same ids", () => {
    const document = { ...BODY, claims: [{ id: 1, text: "README.md ends with the new line", children: [{ id: "1.1", text: "Nothing else in README.md changes" }] }], decisions: [{ ...decision, claimId: 1 }] };
    const plan = read(document);
    expect(plan?.claims[0]?.id).toBe("1");
    expect(plan?.decisions[0]?.claimId).toBe("1");
  });

  it("option ids with capitals, spaces or underscores are the hyphenated lowercase id, in the options and in `recommended` alike", () => {
    const options = [{ id: "No Blank_Line", label: "No blank line", consequence: "The new line follows the last line directly" }, { id: "Blank Line", label: "A blank line first", consequence: "The new line is set apart" }];
    const plan = read(withDecision({ options, recommended: "No Blank_Line" }));
    expect(plan?.decisions[0]?.options.map((option) => option.id)).toEqual(["no-blank-line", "blank-line"]);
    expect(plan?.decisions[0]?.recommended).toBe("no-blank-line");
  });

  it("a recommendation that names its option by its exact label is that option; one that names none is still refused, in words", () => {
    const options = [{ id: "keep", label: "Keep it", consequence: "Nothing changes" }, { id: "drop", label: "Drop it", consequence: "It goes away" }];
    expect(read(withDecision({ options, recommended: "Drop it" }))?.decisions[0]?.recommended).toBe("drop");
    expect(read(withDecision({ options, recommended: "Neither" }))).toBeUndefined();
    expect(errorsOf(withDecision({ options, recommended: "Neither" })).join("\n")).toContain("recommended");
  });

  it("two options that spell one id are left as written (which one is meant is not clear), and are refused", () => {
    const options = [{ id: "Keep It", label: "A", consequence: "a" }, { id: "keep_it", label: "B", consequence: "b" }];
    expect(read(withDecision({ options, recommended: "keep_it" }))).toBeUndefined();
  });

  it("a text longer than its limit is never cut to fit, and an id that cannot become one is left as it is", () => {
    expect(read(withDecision({ question: "x".repeat(5_000) }))).toBeUndefined();
    expect(read(withDecision({ id: "decision one!!" }))).toBeUndefined();
  });

  it("the strict reader's own ids pass through unchanged", () => {
    expect(tolerantPlanObject(JSON.parse(JSON.stringify({ ...BODY, decisions: PLAN_REPAIR_CLAIMS_EXAMPLE.decisions })) as Record<string, unknown>)).toEqual({ ...BODY, decisions: PLAN_REPAIR_CLAIMS_EXAMPLE.decisions });
  });
});
