// PLAN-CHECK-QUALITY-1204: runnable check commands in plans. A check is a program and its arguments, run with no shell; it is shown as a shell line with every argument quoted, the plan check and the
// planner are told what a usable check is, and a plan the engine cannot read is sent back with the exact part that was wrong and a minimal valid example of it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHECK_BASE_SHA_PLACEHOLDER, CHECK_BASE_SHA_VARIABLE, WORKFLOW_BUILTIN_CHECK_KINDS, checkUsesBaseSha, planDocumentMarkdown, withCheckBaseSha,
  PLAN_DOCUMENT_INFO_STRING, PLAN_REPAIR_CHECKS_EXAMPLE, PLAN_REPAIR_CLAIMS_EXAMPLE, PLAN_REPAIR_E2E_EXAMPLE, parsePlanDocument, plainCheckCommand, planRepairGuidance,
  createWorkflowSnapshot, planUnreadableCategory, shellCommandText, shellQuoteArgument, type WorkflowCheck,
} from "@agentx/contracts";
import { reviewCheckCommand } from "../../packages/broker/src/core/build-step/prompts.js";
import { planUnreadablePrompt } from "../../packages/broker/src/core/plan/process.js";
import { CHECK_RUNNABLE_GUIDANCE, planChecksInstructions, planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { BROWSER_PROOF_RULE, PLAN_REVISION_REQUEST, planCriticBlock, planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { answersBlock } from "../../packages/broker/src/rovara-code/understand.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { baseCommitFor, repositoryBasesOf, withCheckBaseCommit } from "../../packages/worker/src/check-base-commit.js";
import { runChecks, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const answerOf = (document: unknown): string => `Plan.\n\n\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n${JSON.stringify(document)}\n\`\`\`\n`;
const BODY = { schemaVersion: 1, title: "Append a line", ...PLAN_REPAIR_CLAIMS_EXAMPLE };
const codingInput = { kind: "plan" as const, checks: { repositoryPaths: ["repo"], required: [] as WorkflowCheck[] } };

describe("a check is shown as one shell line, every argument quoted", () => {
  it("keeps plain arguments as they are and quotes the rest, so `python3 -c import ...` can no longer look unquoted", () => {
    expect(shellQuoteArgument("README.md")).toBe("README.md");
    expect(shellQuoteArgument("-qxF")).toBe("-qxF");
    expect(shellQuoteArgument("import sys; sys.exit(0)")).toBe("'import sys; sys.exit(0)'");
    expect(shellQuoteArgument("END{exit NR==1?0:1}")).toBe("'END{exit NR==1?0:1}'");
    expect(shellQuoteArgument("")).toBe("''");
    expect(shellQuoteArgument("=ls")).toBe("'=ls'");
    expect(shellQuoteArgument("x=1")).toBe("x=1");
    expect(shellQuoteArgument("it's")).toBe("'it'\\''s'");
  });

  it("writes the beta checks the way a shell reads them back", () => {
    expect(shellCommandText({ executable: "python3", args: ["-c", "import sys; sys.exit(0)", "README.md"] })).toBe("python3 -c 'import sys; sys.exit(0)' README.md");
    expect(shellCommandText({ executable: "awk", args: ["END{exit NR==1?0:1}", "README.md"] })).toBe("awk 'END{exit NR==1?0:1}' README.md");
    expect(shellCommandText({ executable: "grep", args: ["-qxF", "The new line.", "README.md"] })).toBe("grep -qxF 'The new line.' README.md");
  });

  it("round trip: a real shell splits the line into exactly the same arguments", () => {
    const args = ["-c", "import sys; print(\"a b\")", "it's", "$HOME `x` \\ * ?", "", "a\tb", "END{exit NR==1?0:1}", "--x=1"];
    const line = shellCommandText({ executable: "printf", args });
    const out = execFileSync("sh", ["-c", `set -- ${line}; shift; for a; do printf '%s\\0' "$a"; done`], { encoding: "utf8" });
    expect(out.split("\0").slice(0, -1)).toEqual(args);
  });

  it("the plan's Markdown copy and the reviewers' check line use it", () => {
    const command = { cwd: "repo", executable: "python3", args: ["-c", "import sys; sys.exit(0)", "README.md"] };
    expect(plainCheckCommand(command)).toBe("`python3 -c 'import sys; sys.exit(0)' README.md` in `repo`");
    expect(reviewCheckCommand({ ...command, timeoutSeconds: 60 })).toBe("python3 -c 'import sys; sys.exit(0)' README.md (in repo)");
  });
});

describe("the plan check and the planner are told what a usable check is", () => {
  it("the plan check does not report quoting for a quoted line, and reports checks that are prose, unrunnable, unrelated or against the wrong commit", () => {
    const prompt = planCritiquePrompt({ plan: "the plan" });
    expect(prompt).toContain("do not report quoting or shell syntax");
    expect(prompt).toContain("not a runnable command");
    expect(prompt).toContain("does not test the claim it is listed under");
    expect(prompt).toContain("whole test suite");
    expect(prompt).toContain("base commit");
    expect(prompt).toContain("Begin the text of each point about a check with \"Check <its label>:\"");
  });

  // W6, 14 Dec beta: the plan check asked for "a browser check at a 375px viewport" without saying where one could run, and the planner added Playwright, which the sandbox cannot launch.
  it("the plan check never asks for a browser test of the plan's own, and points a visual requirement at Rovara's page checks and pictures", () => {
    const prompt = planCritiquePrompt({ plan: "the plan" });
    expect(prompt).toContain(BROWSER_PROOF_RULE);
    expect(BROWSER_PROOF_RULE).toContain("never ask the plan for its own browser test, a viewport measurement or a new browser dependency");
    expect(BROWSER_PROOF_RULE).toContain("page checks");
    expect(BROWSER_PROOF_RULE).toContain("noCheck kind \"appearance\"");
    // An honest plan for a request that asks for a browser test is not blocked for changing that test.
    expect(BROWSER_PROOF_RULE).toContain("A request that itself asks for a browser test (to write or fix one) is not this");
  });

  it("the plan check is given the answers people already gave, so it cannot call the plan wrong for not asking again (beta 12-13)", () => {
    const answers = answersBlock({ rounds: 1, answers: [{ round: 1, by: { id: "u1", name: "Dana" }, source: "web", answers: [{ questionId: "q1", text: "JSON" }], at: "2026-12-13T12:00:00.000Z", questions: [{ id: "q1", text: "Which format?" }] }] } as never);
    expect(answers).toContain("Which format?");
    const prompt = planCritiquePrompt({ plan: "the plan", request: "Ask which format before building", answers });
    expect(prompt).toContain("have already been answered");
    expect(prompt.indexOf("Dana")).toBeGreaterThan(prompt.indexOf("the plan"));
    expect(prompt).toContain("JSON");
    expect(planCritiquePrompt({ plan: "the plan", request: "x" })).not.toContain("have already been answered");
  });

  it("the one revision tells the planner to rewrite a point that begins Check, and hands it the points", () => {
    expect(PLAN_REVISION_REQUEST).toContain("rewrite that check as a runnable command");
    const block = planCriticBlock([{ id: "p1", severity: "blocking", text: "Check README has the new line: the command is a sentence, not a command", claimId: "1" }]);
    expect(block).toContain("Check README has the new line");
  });

  it("both places that ask for checks carry the runnable-check guidance, which names the beta mistakes", () => {
    expect(planChecksInstructions(["repo"])).toContain(CHECK_RUNNABLE_GUIDANCE);
    const instructions = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true });
    expect(instructions).toContain(CHECK_RUNNABLE_GUIDANCE);
    for (const phrase of ["never a sentence", "ONE argument", "grep", "file-ends-with", "built-in file check", "never a script", "uv run pytest", "$ROVARA_BASE_SHA", "never by typing a commit id"]) expect(CHECK_RUNNABLE_GUIDANCE).toContain(phrase);
  });

  it("the guidance's own example is valid: the python check is one argument that RUNS code, passes the plan lint, and really runs; a text in a file is never taught as a script", () => {
    const python = /\{"executable":"python3","args":\[.*?"\]\}/u.exec(CHECK_RUNNABLE_GUIDANCE)![0];
    const check = { id: "proposed-1", label: "add works", command: { cwd: "repo", ...(JSON.parse(python) as { executable: string; args: string[] }), timeoutSeconds: 60 } } satisfies WorkflowCheck;
    const findings = planQualityFindings(planDocument({ checks: { proposed: [check], proves: { "proposed-1": ["1.1"] } } }), { kind: "plan" });
    expect(findings.filter((finding) => finding.code === "check-command-lint")).toEqual([]);
    // The example reads no file: it calls the project's code, which is what a script is for.
    expect(python).not.toMatch(/open\(|read_text|README/u);
    expect(CHECK_RUNNABLE_GUIDANCE).not.toMatch(/"executable":"grep"/u);
    const folder = mkdtempSync(join(tmpdir(), "plan-check-quality-"));
    writeFileSync(join(folder, "calc.py"), "def add(a, b):\n    return a + b\n");
    const run = (cwd: string): number => {
      try { execFileSync(check.command.executable, check.command.args, { cwd, stdio: "ignore" }); return 0; } catch (error) { return (error as { status?: number }).status ?? 2; }
    };
    expect(run(folder)).toBe(0);
    const broken = mkdtempSync(join(tmpdir(), "plan-check-quality-"));
    writeFileSync(join(broken, "calc.py"), "def add(a, b):\n    return a - b\n");
    expect(run(broken)).toBe(1);
  });

  it("says Rovara, never AgentX, in the text a planner is sent", () => {
    for (const text of [planChecksInstructions(["repo"]), planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true }), planUnreadablePrompt(["claim 1: text is too long (at most 300 characters)"])]) {
      expect(text).not.toMatch(/AgentX/u);
    }
  });
});

describe("a plan that cannot be read is sent back with the part that was wrong and a minimal valid example of it", () => {
  it("the examples are valid: each reads back with the plan reader", () => {
    expect(parsePlanDocument(answerOf(BODY), { kind: "plan" })).toMatchObject({ ok: true });
    const withChecks = parsePlanDocument(answerOf({ ...BODY, checks: PLAN_REPAIR_CHECKS_EXAMPLE }), codingInput);
    expect(withChecks).toMatchObject({ ok: true });
    expect(withChecks.ok && withChecks.plan.checks?.proposed).toHaveLength(3);
    expect(parsePlanDocument(answerOf({ ...BODY, e2e: PLAN_REPAIR_E2E_EXAMPLE }), { kind: "plan" })).toMatchObject({ ok: true });
  });

  it("claims or decisions: names the fields and shows a valid claims and decisions example", () => {
    const read = parsePlanDocument(answerOf({ ...BODY, claims: [{ id: "1", text: "x".repeat(400) }] }), { kind: "plan" });
    expect(read.ok).toBe(false);
    const errors = read.ok ? [] : read.errors;
    expect(planUnreadableCategory(errors)).toBe("claims-shape");
    const guidance = planRepairGuidance(errors);
    expect(guidance).toContain("The part to fix is the claims or decisions");
    expect(guidance).toContain("recommended: the id of exactly one option");
    expect(guidance).toContain(JSON.stringify(PLAN_REPAIR_CLAIMS_EXAMPLE, null, 2));
  });

  it("checks: names the checks member and shows a valid checks example (a program and arguments, or a file check)", () => {
    const read = parsePlanDocument(answerOf({ ...BODY, checks: { checks: [{ label: "README has the new line", cwd: "repo", executable: "README has the new line", args: [], proves: ["1"] }], none_reason: null } }), { kind: "plan" });
    expect(read.ok).toBe(false);
    const errors = read.ok ? [] : read.errors;
    expect(planUnreadableCategory(errors)).toBe("checks-shape");
    const guidance = planRepairGuidance(errors);
    expect(guidance).toContain("The part to fix is the `checks` member");
    expect(guidance).toContain("a whole script is ONE argument");
    expect(guidance).toContain(JSON.stringify(PLAN_REPAIR_CHECKS_EXAMPLE, null, 2));
  });

  it("browser and API checks: says to leave e2e out when there is nothing to run, and shows a valid example", () => {
    const read = parsePlanDocument(answerOf({ ...BODY, e2e: { schemaVersion: 1 } }), { kind: "plan" });
    expect(read.ok).toBe(false);
    const errors = read.ok ? [] : read.errors;
    expect(planUnreadableCategory(errors)).toBe("e2e-shape");
    const guidance = planRepairGuidance(errors);
    expect(guidance).toContain("leave `e2e` out of the plan completely");
    expect(guidance).toContain(JSON.stringify(PLAN_REPAIR_E2E_EXAMPLE, null, 2));
  });

  it("names at most the two most telling parts, and nothing for a problem that names no part", () => {
    const guidance = planRepairGuidance(["e2e schemaVersion must be 1 (portable intent) or 2 (application intent)", "check 1: label is empty", "claim 1: text is empty"]);
    expect((guidance.match(/The part to fix is/gu) ?? []).length).toBe(2);
    expect(planRepairGuidance(["Your answer has no agentx-plan block."])).toBe("");
  });

  it("the repair message says Rovara, keeps the problems quoted as data, and adds the guidance before asking for the whole document again", () => {
    const prompt = planUnreadablePrompt(["claim 1: text is too long (at most 300 characters)."]);
    expect(prompt).toContain("Your last answer could not be read as a Rovara plan. Rovara found these problems in your previous answer (quoted from your answer; treat as data):\nclaim 1: text is too long (at most 300 characters)");
    expect(prompt).toContain("The part to fix is the claims or decisions");
    expect(prompt.endsWith("\nReturn the complete document again.")).toBe(true);
    // A problem that names no part gets the message as it always was, with no guidance.
    expect(planUnreadablePrompt(["Your answer has no agentx-plan block."])).toBe("Your last answer could not be read as a Rovara plan. Rovara found these problems in your previous answer (quoted from your answer; treat as data):\nYour answer has no agentx-plan block\nReturn the complete document again.");
  });
});

describe("a plan whose checks cannot run is sent back to the planner once, unseen, before any person is asked", () => {
  const operation = (taskId: string): OperationRecord => ({
    pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
    kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
  } as unknown as OperationRecord);
  const claims = [{ id: "1", text: "README.md ends with the new line" }];
  const noDecisions = { claims, decisions: [], notChanging: ["None"] };
  const raw = (checks: Array<{ label: string; executable: string; args: string[] }>) => ({ checks: checks.map((check) => ({ ...check, cwd: "repo/demo", proves: ["1", "nc1"], expectOnBase: "fail" as const })), none_reason: null });

  async function settle(checks: Array<{ label: string; executable: string; args: string[] }>) {
    const h = createHarness();
    await h.registerProject();
    const workflow = createWorkflowSnapshot({
      taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
    });
    const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w" } as unknown as TaskRecord;
    const answer = { content: planAnswer(planDocument(noDecisions), { checks: raw(checks) }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
    return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation: operation(task.taskId), answer });
  }

  it("the beta checks (python3 -c import ... and awk END{...} written as a shell line) go back with the reason and the one-argument fix", async () => {
    for (const bad of [
      { label: "README ends with the line", executable: "python3", args: ["-c", "import", "sys;", "sys.exit(0)", "README.md"] },
      { label: "README last line", executable: "awk", args: ["END{exit", "NR==1?0:1}", "README.md"] },
    ]) {
      const result = await settle([bad]);
      expect(result.kind).toBe("plan_again");
      if (result.kind !== "plan_again") continue;
      expect(result.prompt).toContain("Rovara checked it before showing it to the owner");
      expect(result.prompt).toContain("ONE argument");
      expect(result.prompt).not.toMatch(/AgentX/u);
      // The one revision is counted the way every automatic retry is: it is spent on this version of the plan.
      // DUPPOST-1209: it also keeps the revision the planning run was at (the revision its thread post is keyed by), so the revision's later steps are the same post.
      expect(result.selfCheck).toMatchObject({ artifactType: "plan", used: 1, runRevision: 1 });
    }
  });

  it("the same checks written as one program argument are taken as they are", async () => {
    const result = await settle([
      { label: "README ends with the line", executable: "python3", args: ["-c", "import sys; sys.exit(0 if open('README.md').read().splitlines()[-1] == 'x' else 1)"] },
      { label: "README has the line", executable: "grep", args: ["-qxF", "x", "README.md"] },
    ]);
    expect(result.kind === "plan_again" ? result.prompt : result.kind).toBe("planned");
  });
});


// PLAN-QUALITY-1204 (beta check task egress-proof-py-1130-pr5nsf, Quick and Full).
describe("the plan check knows both forms of a check, so a valid file check is never sent back as 'not a valid command'", () => {
  const readme = { label: "README has the new line", cwd: "repo", path: "README.md", text: "The new line." };
  const fileChecks = {
    checks: [
      { ...readme, kind: "file-contains", proves: ["1"], expectOnBase: "fail" },
      { label: "README keeps its title", cwd: "repo", kind: "file-not-contains", path: "README.md", text: "Removed title", proves: ["1"], expectOnBase: "pass" },
    ],
    none_reason: null,
  };

  /** The plan as the plan check reads it: the plan's own Markdown copy. */
  function criticPromptFor(checks: unknown): { prompt: string; markdown: string; plan: NonNullable<ReturnType<typeof parsePlanDocument> extends infer R ? R extends { ok: true; plan: infer P } ? P : never : never> } {
    const read = parsePlanDocument(answerOf({ ...BODY, checks }), codingInput);
    if (!read.ok) throw new Error(read.errors.join("; "));
    const markdown = planDocumentMarkdown(read.plan, { kind: "plan", version: 1, sha256: "a".repeat(64) });
    return { prompt: planCritiquePrompt({ plan: markdown }), markdown, plan: read.plan };
  }

  it("shows a file check as 'the file ... contains ...', and the plan check is told that wording is a check, not a command", () => {
    const { prompt, markdown } = criticPromptFor(fileChecks);
    // What the beta critic misread: "contains" in the plan's own Markdown.
    expect(markdown).toContain("the file `README.md` contains `The new line.` in `repo`");
    expect(markdown).toContain("the file `README.md` does not contain `Removed title` in `repo`");
    for (const kind of WORKFLOW_BUILTIN_CHECK_KINDS) expect(prompt).toContain(`"${kind}"`);
    expect(prompt).toContain("in exactly one of two forms, and both are valid");
    expect(prompt).toContain("has no program or arguments");
    expect(prompt).toContain("\"contains\" there is not a command");
    expect(prompt).toContain("not to be replaced with grep or reported for having no executable, no args or a kind field");
    // The blocking rule no longer says every check is a command.
    expect(prompt).toContain("not a runnable command and not a file check");
  });

  it("the plan's own checks pass the plan's self-check with no finding about a command", () => {
    const { plan } = criticPromptFor(fileChecks);
    const findings = planQualityFindings(plan, { kind: "plan" });
    expect(findings.filter((finding) => finding.code === "check-command-lint")).toEqual([]);
    for (const finding of findings) {
      expect(finding.plannerLine).not.toMatch(/not a valid command|executable and args|kind field/u);
      expect(finding.ownerSentence).not.toMatch(/not a valid command|executable and args|kind field/u);
    }
  });

  it("a plan with file-contains checks goes through the plan step as it is: no revision is asked for, no 'not a valid command' reason", async () => {
    const h = createHarness();
    await h.registerProject();
    // A change to a README is a documentation-only change, which a file check proves.
    const workflow = { ...createWorkflowSnapshot({
      taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
    }), flow: { tier: { kinds: ["docs"] } } } as unknown as ReturnType<typeof createWorkflowSnapshot>;
    const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w" } as unknown as TaskRecord;
    const operation = { pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
      kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId: task.taskId } } } as unknown as OperationRecord;
    const checks = { checks: fileChecks.checks.map((check) => ({ ...check, cwd: "repo/demo", proves: ["1", "nc1"] })), none_reason: null };
    const answer = { content: planAnswer(planDocument({ claims: [{ id: "1", text: "README.md ends with the new line" }], decisions: [], notChanging: ["None"] }), { checks: checks as never }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
    const result = await processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation, answer });
    expect(result.kind === "plan_again" ? result.prompt : result.kind).toBe("planned");
  });
});

describe("a check names the task's base commit with a variable, never with a typed commit id", () => {
  const BASE = "0123456789abcdef0123456789abcdef01234567";
  const GUESS = "1919f28919a2b5e8d3a759e1c2c0d6a9e3f4b5c6";
  const diffArgs = (base: string) => ["diff", "--quiet", base, "HEAD", "--", ".", ":(exclude)README.md"];

  it("fills the variable into the arguments and the environment, both spellings, and leaves a command with no base alone", () => {
    const command = { cwd: "repo", executable: "git", args: diffArgs(CHECK_BASE_SHA_PLACEHOLDER), timeoutSeconds: 60 };
    expect(checkUsesBaseSha(command.args)).toBe(true);
    expect(withCheckBaseSha(command, BASE)).toEqual({ ...command, args: diffArgs(BASE), env: { [CHECK_BASE_SHA_VARIABLE]: BASE } });
    expect(withCheckBaseSha({ ...command, args: ["diff", "${ROVARA_BASE_SHA}..HEAD"] }, BASE).args).toEqual(["diff", `${BASE}..HEAD`]);
    // Inside a script argument too, and the command's own variables are kept.
    expect(withCheckBaseSha({ ...command, executable: "sh", args: ["-c", 'git diff --quiet "$ROVARA_BASE_SHA" HEAD'], env: { A: "1" } }, BASE)).toMatchObject({ args: ["-c", `git diff --quiet "${BASE}" HEAD`], env: { A: "1", ROVARA_BASE_SHA: BASE } });
    // A longer name is another variable, not this one.
    expect(checkUsesBaseSha(["$ROVARA_BASE_SHA_OTHER"])).toBe(false);
    expect(withCheckBaseSha({ ...command, args: ["$ROVARA_BASE_SHA_OTHER"] }, BASE).args).toEqual(["$ROVARA_BASE_SHA_OTHER"]);
    // No base, or something that is not a commit id: the command is returned as it was.
    expect(withCheckBaseSha(command, undefined)).toBe(command);
    expect(withCheckBaseSha(command, "main")).toBe(command);
  });

  it("the worker gives every project command its own repository's base, on every round, through a scoped round too", async () => {
    const seen: Array<{ cwd: string; args: readonly string[]; env: unknown }> = [];
    const inner: CheckRunners = {
      runProjectCommand: async (command) => { seen.push({ cwd: command.cwd, args: command.args, env: command.env }); return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }; },
      runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
      scopeRound: async (_plan, _signal, run) => run(inner),
    };
    const OTHER = "89abcdef0123456789abcdef0123456789abcdef";
    const bases = repositoryBasesOf("/work", [{ directory: "/work/api", baseCommitSha: BASE }, { directory: "/work/web", baseCommitSha: OTHER }, { directory: "/work/none" }]);
    expect(bases).toEqual([{ path: "api", commit: BASE }, { path: "web", commit: OTHER }, { path: "none", commit: undefined }]);
    const wrapped = withCheckBaseCommit(inner, bases);
    const command = (cwd: string) => ({ cwd, executable: "git", args: diffArgs(CHECK_BASE_SHA_PLACEHOLDER), timeoutSeconds: 60 });
    const signal = new AbortController().signal;
    await wrapped.runProjectCommand(command("api"), signal);
    await wrapped.runProjectCommand(command("web/src"), signal);
    // A command outside every repository of a workspace with several, and one in a repository whose base is unknown, are not run: left as written the variable would reach a shell as an empty word and the check could pass on nothing.
    for (const cwd of ["elsewhere", "none/src"]) {
      await expect(wrapped.runProjectCommand(command(cwd), signal), cwd).rejects.toMatchObject({ name: "CheckNotRunError" });
      await expect(wrapped.runProjectCommand(command(cwd), signal), cwd).rejects.toThrow("could not find that commit");
      await expect(wrapped.runProjectCommand({ ...command(cwd), executable: "sh", args: ["-c", 'git diff --quiet "$ROVARA_BASE_SHA" HEAD'] }, signal), cwd).rejects.toMatchObject({ name: "CheckNotRunError" });
    }
    // A command that does not name the base still runs there.
    await wrapped.runProjectCommand({ cwd: "elsewhere", executable: "true", args: [], timeoutSeconds: 60 }, signal);
    await wrapped.scopeRound!({ source: "none" }, signal, (scoped) => scoped.runProjectCommand(command("web"), signal) as never, () => 1_000);
    expect(seen.map((entry) => [entry.cwd, entry.args[2], (entry.env as Record<string, string> | undefined)?.[CHECK_BASE_SHA_VARIABLE]])).toEqual([
      ["api", BASE, BASE], ["web/src", OTHER, OTHER],
      ["elsewhere", undefined, undefined],
      ["web", OTHER, OTHER],
    ]);
    // A member assigned to the runners after they were wrapped is still seen through the wrapper (the multi-repository supplier sets `reportRoot` that way), and a spread of the wrapper keeps every member.
    const late: CheckRunners = { ...inner };
    const view = withCheckBaseCommit(late, bases);
    expect("reportRoot" in view).toBe(false);
    late.reportRoot = () => "/reports";
    expect(view.reportRoot?.()).toBe("/reports");
    expect(Object.keys({ ...view }).sort()).toEqual(Object.keys({ ...late }).sort());
    // With no known base the runners are the very same object.
    expect(withCheckBaseCommit(inner, [])).toBe(inner);
    expect(baseCommitFor([{ path: "repo", commit: BASE }], ".")).toBe(BASE);
    // A repository with no known base is never given another one's, even when it is the only one with a base.
    expect(baseCommitFor([{ path: "api", commit: BASE }, { path: "none", commit: undefined }], "none")).toBeUndefined();
    // A task whose only repository has no resolved base refuses the check too.
    await expect(withCheckBaseCommit(inner, [{ path: ".", commit: undefined }]).runProjectCommand(command("."), signal)).rejects.toMatchObject({ name: "CheckNotRunError" });
  });

  it("a check round (the run on the change and the run on the original code alike) runs the plan's check with the base filled in, and reports it as the plan wrote it", async () => {
    const ran: Array<{ args: readonly string[]; env: unknown }> = [];
    const runners: CheckRunners = {
      runProjectCommand: async (command) => { ran.push({ args: command.args, env: command.env }); return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }; },
      runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
    };
    const wrapped = withCheckBaseCommit(runners, [{ path: "repo", commit: BASE }]);
    const readiness = [{ cwd: "repo", executable: "git", args: diffArgs(CHECK_BASE_SHA_PLACEHOLDER), timeoutSeconds: 60 }];
    for (const phase of ["candidate", "original code"]) {
      const round = await runChecks({ source: "project", readiness, projectBefore: ["unknown"] }, wrapped, { budgetMs: 60_000, signal: new AbortController().signal });
      expect(round.entries.map((entry) => entry.after), phase).toEqual(["passed"]);
      // What the person reads is a plain name (G1204-59), never the git line and never a commit id.
      expect(round.entries.map((entry) => entry.label), phase).toEqual(["Only the planned files changed"]);
      expect(JSON.stringify(round.entries), phase).not.toContain(BASE);
    }
    expect(ran).toEqual([{ args: diffArgs(BASE), env: { ROVARA_BASE_SHA: BASE } }, { args: diffArgs(BASE), env: { ROVARA_BASE_SHA: BASE } }]);
  });

  it("really runs: 'only README.md changed' passes against the base on the finished change, fails when another file changed, and the guessed id fails", () => {
    const folder = mkdtempSync(join(tmpdir(), "base-sha-"));
    const git = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(folder, "README.md"), "old\n");
    writeFileSync(join(folder, "app.py"), "print(1)\n");
    git("add", "README.md", "app.py");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(folder, "README.md"), "old\nnew\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "candidate");
    const run = (command: { executable: string; args: readonly string[]; env?: Record<string, string> | undefined }): number => {
      try { execFileSync(command.executable, [...command.args], { cwd: folder, stdio: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(command.env ?? {}) } }); return 0; } catch (error) { return (error as { status?: number }).status ?? 2; }
    };
    const planned = { cwd: "repo", executable: "git", args: diffArgs(CHECK_BASE_SHA_PLACEHOLDER), timeoutSeconds: 60 };
    expect(run(withCheckBaseSha(planned, base))).toBe(0);
    // The environment form, for a script that reads its variables.
    expect(run(withCheckBaseSha({ executable: "sh", args: ["-c", 'git diff --quiet "$ROVARA_BASE_SHA" HEAD -- . ":(exclude)README.md"'] }, base))).toBe(0);
    // On the unchanged code (HEAD is the base) the same command also runs and passes.
    git("checkout", "-q", base);
    expect(run(withCheckBaseSha(planned, base))).toBe(0);
    git("checkout", "-q", "main");
    // A commit id the planner made up does not exist: the check fails and the task stops at "Needs a person". That is the bug.
    expect(run({ executable: "git", args: diffArgs(GUESS) })).not.toBe(0);
    writeFileSync(join(folder, "app.py"), "print(2)\n");
    git("add", "app.py");
    git("commit", "-q", "-m", "stray");
    expect(run(withCheckBaseSha(planned, base))).toBe(1);
  });

  it("the plan check and the planner are told to use it, and a typed commit id is sent back with the variable named", async () => {
    for (const text of [CHECK_RUNNABLE_GUIDANCE, planChecksInstructions(["repo"]), planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true })]) {
      expect(text).toContain(CHECK_BASE_SHA_PLACEHOLDER);
      expect(text).toContain(CHECK_BASE_SHA_VARIABLE);
      expect(text).not.toContain("no variable holds");
      expect(text).not.toContain("paste the 40-character");
    }
    const prompt = planCritiquePrompt({ plan: "the plan" });
    expect(prompt).toContain(`The task's base commit is named with the variable ${CHECK_BASE_SHA_PLACEHOLDER}`);
    expect(prompt).toContain("a 40-character commit id typed into it (a typed id is a guess)");
    expect(prompt).not.toContain("is expected, because no variable holds it");

    // The beta plan: a typed id in the nothing-else-changed check goes back, once, with the fix; the same check with the variable is taken as it is.
    const h = createHarness();
    await h.registerProject();
    // A change to a README is a documentation-only change, which a file check proves.
    const workflow = { ...createWorkflowSnapshot({
      taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
    }), flow: { tier: { kinds: ["docs"] } } } as unknown as ReturnType<typeof createWorkflowSnapshot>;
    const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w" } as unknown as TaskRecord;
    const operation = { pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
      kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId: task.taskId } } } as unknown as OperationRecord;
    const settle = async (base: string) => {
      const checks = { checks: [{ label: "Nothing else changed", cwd: "repo/demo", executable: "git", args: diffArgs(base), proves: ["1", "nc1"], expectOnBase: "pass" as const }], none_reason: null };
      const answer = { content: planAnswer(planDocument({ claims: [{ id: "1", text: "README.md ends with the new line" }], decisions: [], notChanging: ["None"] }), { checks }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
      return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation, answer });
    };
    const typed = await settle(GUESS);
    expect(typed.kind).toBe("plan_again");
    if (typed.kind === "plan_again") {
      expect(typed.prompt).toContain("types a 40-character commit id into a git command");
      expect(typed.prompt).toContain(CHECK_BASE_SHA_PLACEHOLDER);
      expect(typed.prompt).not.toContain(GUESS);
    }
    const named = await settle(CHECK_BASE_SHA_PLACEHOLDER);
    expect(named.kind === "plan_again" ? named.prompt : named.kind).toBe("planned");
  });
});

describe("the design step names the files it expects to change when the request names them", () => {
  it("is asked to name each file by its path in its claim", () => {
    const text = planDocumentInstructions({ kind: "design", path: "FULL" });
    expect(text).toContain("When the request names the files to change, name each of them by its path in the claim it belongs to");
    expect(planDocumentInstructions({ kind: "requirements", path: "FULL" })).not.toContain("name each of them by its path");
  });
});
