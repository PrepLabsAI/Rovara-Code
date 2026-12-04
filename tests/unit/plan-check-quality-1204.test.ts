// PLAN-CHECK-QUALITY-1204: runnable check commands in plans. A check is a program and its arguments, run with no shell; it is shown as a shell line with every argument quoted, the plan check and the
// planner are told what a usable check is, and a plan the engine cannot read is sent back with the exact part that was wrong and a minimal valid example of it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PLAN_DOCUMENT_INFO_STRING, PLAN_REPAIR_CHECKS_EXAMPLE, PLAN_REPAIR_CLAIMS_EXAMPLE, PLAN_REPAIR_E2E_EXAMPLE, parsePlanDocument, plainCheckCommand, planRepairGuidance,
  createWorkflowSnapshot, planUnreadableCategory, shellCommandText, shellQuoteArgument, type WorkflowCheck,
} from "@agentx/contracts";
import { reviewCheckCommand } from "../../packages/broker/src/core/build-step/prompts.js";
import { planUnreadablePrompt } from "../../packages/broker/src/core/plan/process.js";
import { CHECK_RUNNABLE_GUIDANCE, planChecksInstructions, planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { PLAN_REVISION_REQUEST, planCriticBlock, planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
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

  it("the one revision tells the planner to rewrite a point that begins Check, and hands it the points", () => {
    expect(PLAN_REVISION_REQUEST).toContain("rewrite that check as a runnable command");
    const block = planCriticBlock([{ id: "p1", severity: "blocking", text: "Check README has the new line: the command is a sentence, not a command", claimId: "1" }]);
    expect(block).toContain("Check README has the new line");
  });

  it("both places that ask for checks carry the runnable-check guidance, which names the beta mistakes", () => {
    expect(planChecksInstructions(["repo"])).toContain(CHECK_RUNNABLE_GUIDANCE);
    const instructions = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true });
    expect(instructions).toContain(CHECK_RUNNABLE_GUIDANCE);
    for (const phrase of ["never a sentence", "ONE argument", "grep", "-qxF", "uv run pytest", "no commit sha", "no variable holds the base commit"]) expect(CHECK_RUNNABLE_GUIDANCE).toContain(phrase);
  });

  it("the guidance's own examples are valid: the python check is one argument and passes the plan lint, and it really runs", () => {
    const python = /\{"executable":"python3","args":\[.*?"\]\}/u.exec(CHECK_RUNNABLE_GUIDANCE)![0];
    const grep = /\{"executable":"grep","args":\[.*?"\]\}/u.exec(CHECK_RUNNABLE_GUIDANCE)![0];
    const checks = [python, grep].map((json, index) => {
      const command = JSON.parse(json) as { executable: string; args: string[] };
      return { id: `proposed-${index + 1}`, label: "README ends with the line", command: { cwd: "repo", ...command, timeoutSeconds: 60 } } satisfies WorkflowCheck;
    });
    const findings = planQualityFindings(planDocument({ checks: { proposed: checks, proves: { "proposed-1": ["1.1"], "proposed-2": ["1.1"] } } }), { kind: "plan" });
    expect(findings.filter((finding) => finding.code === "check-command-lint")).toEqual([]);
    const folder = mkdtempSync(join(tmpdir(), "plan-check-quality-"));
    writeFileSync(join(folder, "README.md"), "first\nThe new line.\n");
    const command = JSON.parse(python) as { executable: string; args: string[] };
    const run = (text: string): number => {
      try { execFileSync(command.executable, command.args.map((arg) => arg.replace("<the exact line>", text)), { cwd: folder, stdio: "ignore" }); return 0; } catch (error) { return (error as { status?: number }).status ?? 2; }
    };
    expect(run("The new line.")).toBe(0);
    expect(run("Another line.")).toBe(1);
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
    expect(withChecks.ok && withChecks.plan.checks?.proposed).toHaveLength(2);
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
      expect(result.selfCheck).toMatchObject({ artifactType: "plan", used: 1 });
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
