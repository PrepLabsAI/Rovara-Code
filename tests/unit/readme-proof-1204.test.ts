// Beta walk 1204e: "Append the line 'Beta check Quick 1204e.' to the end of README.md" changed one line of README.md, a check that reads README.md passed, and the pull request still said "0 of 1 requirements proven"
// with "✅ passed" on the row. Three causes, one test each:
//   1. The forecast (estimate) read the plan's path as the workspace shows it, `repo/sample-agent-py/README.md`, and the word rule for instruction files took the REPOSITORY'S OWN FOLDER NAME ("agent") for an agent
//      instruction folder: README.md was `instruction_file`, risky. The repository's name is not part of the file's name.
//   2. A forecast raised over a tier already read from the diff stamped `source: "estimate"` on it, so the proof rule (which reads only the diff's tier) saw no diff tier.
//   3. A requirement counted as not proven showed "✅ passed" in the table beside a headline that said "1 passed its checks". The row now says what the task page says.
// The guards of #1870 stay: no diff tier (or a forecast) is the strict rule, instruction files and code stay risky, a README that changes a command or holds code that runs is not plain text.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { NOT_PROVEN_WHY_WORDS, builtinFileCheckCommand, prVerdictOf, type PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { estimateTier, factKey, raiseTier, recordTier, tierFromDiff, type TierFile } from "../../packages/broker/src/core/decisions/change-tier.js";
import { isContentOnlyChange } from "../../packages/broker/src/core/proof/content-only.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { failedOnBase } from "../support/recorded-base-runs.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { withPlainEntries } from "../support/tier-entries.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-04T12:00:00.000Z";
const HEAD = "a".repeat(40);
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample-agent-py";
const LINE = "Beta check Quick 1204e.";

/* Rovara's own file check, as the planner writes it (the scripts before #1993 read their file and text as shell arguments, which never prove by reading). */
const reads = (id: string, label: string, text: string, path = "README.md") => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path, text }), timeoutSeconds: 30 } });
/** The check the beta task wrote: python reading the end of the file. Not a command the broker can show only reads. */
const pythonTail = { id: "py", label: "README ends with the new line", command: { cwd, executable: "python3", args: ["-c", `with open('README.md','rb') as f: f.seek(-100, 2); exit(0 if b'${LINE}' in f.read() else 1)`], timeoutSeconds: 30 } };

/** A plan's checks as the planner writes them for proof by reading: each is predicted to FAIL on the unchanged code (`expectOnBase: "fail"`), so reading it is a proof of the change (a reader that passes there too proves nothing: proof-holes-1208.test.ts). */
const expectingFail = <T extends NonNullable<PlanDocument["checks"]>>(checks: T): T => ({ ...checks, expectOnBase: checks.expectOnBase ?? Object.fromEntries(checks.proposed.map((check) => [check.id, "fail" as const])) });
function planOf(overrides: Partial<PlanDocument>): PlanDocument {
  return { schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...overrides, ...(overrides.checks === undefined ? {} : { checks: expectingFail(overrides.checks) }) };
}
const README_PLAN = planOf({ claims: [{ id: "1", text: `README.md ends with the line '${LINE}'` }], checks: { proposed: [reads("q1", "README contains the new line", LINE)], proves: { q1: ["1"] } } });
const PYTHON_PLAN = planOf({ claims: [{ id: "1", text: `README.md ends with the line '${LINE}'` }], checks: { proposed: [pythonTail], proves: { py: ["1"] } } });

function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>, flow: unknown): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((item) => ({ checkId: item.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow,
  });
}
const readme = { files: [{ repository: "sample", path: "README.md", added: 1, removed: 0 }], complete: true };
const task = { title: "Docs" } as never;
const bodyOf = (workflow: WorkflowSnapshot, plan: PlanDocument, changedFiles: unknown) => workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles, proof: { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } } as never);
const proofLine = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";
const requirementRows = (body: string) => body.split("\n").filter((line) => /^\| \d+(?:\.\d+)*: /u.test(line));

/** A file as the code host lists it (the repository's own path, no workspace folder). */
const hostFile = (path: string, added: string[], extra: Partial<TierFile> = {}): TierFile => ({
  path, status: "modified", additions: added.length, deletions: 0, patch: `@@ -1,6 +1,${6 + added.length} @@\n context line\n${added.map((line) => `+${line}`).join("\n")}`, ...extra,
});
const diffTier = (...files: TierFile[]) => tierFromDiff(withPlainEntries({ files, complete: true }), { headSha: HEAD, at: now });
/** The text of a file at the head, rebuilt from its patch (each line the patch shows, at its own line number): the head facts the broker reads from the host before it trusts "not plain" alone. */
const headTextOf = (patch: string): string => {
  const lines: string[] = [];
  let at = 1;
  for (const line of patch.split("\n")) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)/u.exec(line);
    if (header !== null) { at = Number(header[1]); continue; }
    if (line.startsWith("-")) continue;
    lines[at - 1] = line.slice(1);
    at += 1;
  }
  return Array.from(lines, (line) => line ?? "").join("\n");
};
const diffTierWithHead = (...files: TierFile[]) => tierFromDiff(withPlainEntries({ files, complete: true }), { headSha: HEAD, at: now, head: { text: new Map(files.map((file) => [factKey(file.repository, file.path), headTextOf(file.patch ?? "")])) } });
const flowOf = (tier: unknown) => ({ rulesVersion: 1, tier });

describe("the forecast reads a file from the repository's own root, not from the workspace folder", () => {
  const reasons = (paths: string[]) => estimateTier({ plannedPaths: paths }, { at: now });

  it("a README in a repository whose NAME holds 'agent' is a small documents change, not an instruction file", () => {
    const tier = reasons(["repo/sample-agent-py/README.md"]);
    expect(tier).toMatchObject({ level: "small", kinds: ["docs"], source: "estimate" });
    expect(tier.reasons.map((reason) => reason.code)).not.toContain("instruction_file");
    // The same for a repository named for other words the folder rule reads (a skill, an MCP server, a payment service).
    for (const name of ["agent-tools", "claude-notes", "mcp-gateway", "payment-service", "my-agents"]) {
      expect(reasons([`repo/${name}/README.md`]), name).toMatchObject({ level: "small", kinds: ["docs"] });
    }
  });

  it("agent instruction files stay risky, in or out of the workspace folder", () => {
    for (const path of ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".cursor/rules/a.mdc", "skills/deploy/SKILL.md", ".mcp.json", "docs/agents/overview.md", "docs/agent-guide.md"]) {
      for (const full of [path, `repo/sample-agent-py/${path}`, `repo/plain/${path}`]) {
        const tier = reasons([full]);
        expect(tier.level, full).toBe("risky");
        expect(tier.reasons.map((reason) => reason.code), full).toContain("instruction_file");
      }
    }
  });

  it("the workspace folder is stripped once, so no path can lose the folder or name that makes it an instruction file (monorepo subfolders, a folder named like the workspace, tool folders)", () => {
    const instruction = ["repo/sample-agent-py/packages/app/AGENTS.md", "repo/plain/packages/app/CLAUDE.md", "repo/plain/services/api/.cursorrules", "repo/plain/apps/web/.github/copilot-instructions.md", "repo/repo/AGENTS.md", "repo/repo/repo/CLAUDE.md", "x/AGENTS.md", "x/y/CLAUDE.md", "repo/AGENTS.md", "REPO/plain/AGENTS.md", "./repo/plain/AGENTS.md"];
    for (const path of instruction) expect(reasons([path]).reasons.map((reason) => reason.code), path).toContain("instruction_file");
    // A folder that starts with a dot is a tool's folder, never a repository's: it is kept, whatever it is named (the plan named no repository folder).
    for (const path of ["repo/.github/copilot-instructions.md", "repo/.cursor/rules/a.mdc", "repo/.github/workflows/ci.yml", "repo/.husky/pre-commit"]) {
      expect(reasons([path]).reasons.map((reason) => reason.code), path).toEqual(reasons([path.slice("repo/".length)]).reasons.map((reason) => reason.code));
    }
    // Several planned files: one instruction file among plain ones still makes the forecast risky.
    expect(reasons(["repo/sample-agent-py/README.md", "repo/sample-agent-py/docs/AGENTS.md"]).level).toBe("risky");
    // The repository's name is not part of the check for a confusable letter.
    expect(reasons(["repo/s\u0430mple/README.md"]).level).toBe("risky");
  });

  it("the displayed reason keeps the path as the plan wrote it", () => {
    expect(reasons(["repo/sample-agent-py/AGENTS.md"]).reasons).toContainEqual({ code: "instruction_file", path: "repo/sample-agent-py/AGENTS.md" });
  });

  it("the diff, which lists the repository's own paths, is unchanged: README.md is docs, AGENTS.md is an instruction file, a README under an agents folder is an instruction", () => {
    expect(diffTier(hostFile("README.md", [LINE]))).toMatchObject({ level: "small", kinds: ["docs"], source: "diff" });
    expect(diffTier(hostFile("AGENTS.md", ["Be nice."]))).toMatchObject({ level: "risky", kinds: ["code_config"] });
    expect(diffTier(hostFile("CLAUDE.md", ["Be nice."])).reasons.map((reason) => reason.code)).toContain("instruction_file");
    expect(diffTier(hostFile("agents/README.md", ["Notes."])).reasons.map((reason) => reason.code)).toContain("instruction_file");
  });
});

describe("a forecast never replaces the tier read from the diff", () => {
  it("the diff's tier keeps its source when a later forecast is recorded over it; the level still only goes up", () => {
    const diff = diffTier(hostFile("README.md", [LINE]));
    const small = estimateTier({ plannedPaths: ["repo/sample-agent-py/README.md"] }, { at: now });
    expect(raiseTier(diff, small)).toMatchObject({ source: "diff", level: "small", kinds: ["docs"], headSha: HEAD });
    const risky = estimateTier({ plannedPaths: ["repo/sample-agent-py/AGENTS.md"] }, { at: now });
    expect(raiseTier(diff, risky)).toMatchObject({ source: "diff", level: "risky", headSha: HEAD });
    // A forecast over a forecast, and a diff over a forecast, are as they were.
    expect(raiseTier(small, small).source).toBe("estimate");
    expect(raiseTier(small, diff).source).toBe("diff");
  });

  it("a README-only change whose forecast was recorded after the diff is still proven by the file check", () => {
    const diff = recordTier(undefined, diffTier(hostFile("README.md", [LINE]))).flow;
    const after = recordTier(diff, estimateTier({ plannedPaths: ["repo/sample-agent-py/README.md"] }, { at: now })).flow;
    const workflow = workflowWith([reads("q1", "README contains the new line", LINE)], after);
    expect(proofLine(bodyOf(workflow, README_PLAN, readme))).toContain("1 of 1 requirements proven. Proven: file contents read.");
  });
});

describe("a README text change can be proven (the beta task's shape)", () => {
  const flowAfterBuild = (...files: TierFile[]) => recordTier(recordTier(undefined, estimateTier({ plannedPaths: ["repo/sample-agent-py/README.md"] }, { at: now })).flow, diffTierWithHead(...files)).flow;

  it("a one-line append to README.md, read from the diff, is 1 of 1 proven, and the task page's count is the same", () => {
    const workflow = workflowWith([reads("q1", "README contains the new line", LINE)], flowAfterBuild(hostFile("README.md", [LINE])));
    const body = bodyOf(workflow, README_PLAN, readme);
    expect(proofLine(body)).toContain("1 of 1 requirements proven. Proven: file contents read.");
    expect(requirementRows(body)).toEqual([expect.stringContaining("✅ Proven: file contents read")]);
    expect(requirementSummaryOf(proofParts(workflow, { plan: README_PLAN, planOnly: true, checkBaseRuns: failedOnBase(README_PLAN) }, readme))).toMatchObject({ total: 1, proven: 1 });
  });

  it("the same change with only the forecast on the record stays strict (unknown or forecast tier)", () => {
    const forecast = recordTier(undefined, estimateTier({ plannedPaths: ["repo/sample-agent-py/README.md"] }, { at: now })).flow;
    const workflow = workflowWith([reads("q1", "README contains the new line", LINE)], forecast);
    expect(isContentOnlyChange(workflow, readme)).toBe(false);
    const body = bodyOf(workflow, README_PLAN, readme);
    // A file check that cannot prove it yet is "not tested" for a text requirement (the rule #1870 wrote), never "passed".
    expect(proofLine(body)).toBe("**Proven** 0 of 1 requirements proven. Not proven: no check covers 1 requirement.");
    expect(requirementRows(body).join("\n")).toContain("| ⚠ Not proven: not tested |");
  });

  it("AGENTS.md and CLAUDE.md edits keep their handling: risky, not documents only, nothing proven by reading", () => {
    for (const path of ["AGENTS.md", "CLAUDE.md"]) {
      const workflow = workflowWith([reads("q1", "File contains the new line", LINE, path)], flowAfterBuild(hostFile(path, [LINE])));
      expect(workflow.flow?.tier).toMatchObject({ level: "risky", source: "diff" });
      const files = { files: [{ repository: "sample", path, added: 1, removed: 0 }], complete: true };
      expect(isContentOnlyChange(workflow, files), path).toBe(false);
      expect(proofLine(bodyOf(workflow, README_PLAN, files)), path).toContain("0 of 1 requirements proven.");
    }
  });

  it("a README that adds code that runs, or a command a reader would run, follows #1870's rule", () => {
    const fence = (...lines: string[]) => ["Install:", "```python", ...lines, "```"];
    // Code that runs when a test or a docs build reads the document: risky, never documents only.
    const executes = workflowWith([reads("q1", "README contains the new line", LINE)], flowAfterBuild(hostFile("README.md", fence("import subprocess", "subprocess.run(['sh', 'x'])"))));
    expect(executes.flow?.tier).toMatchObject({ level: "risky", source: "diff" });
    expect(isContentOnlyChange(executes, readme)).toBe(false);
    expect(proofLine(bodyOf(executes, README_PLAN, readme))).toContain("0 of 1 requirements proven.");
    // A command in a fence is a document that names a command: Rovara never runs the document, so with the host's list saying every file is a document it is documents only (owner decision); the tier alone is not enough.
    const command = flowAfterBuild(hostFile("README.md", fence("pip install thing")));
    expect(command.tier!.kinds).toContain("install_link");
    expect(isContentOnlyChange({ flow: command }, readme)).toBe(true);
    expect(isContentOnlyChange({ flow: command })).toBe(false);
    expect(isContentOnlyChange({ flow: command }, { files: [...readme.files, { repository: "sample", path: "setup.py", added: 1, removed: 0 }], complete: true })).toBe(false);
    // With no head facts the block around the command was never read: never documents only, even with the list.
    const unread = recordTier(undefined, diffTier(hostFile("README.md", fence("pip install thing")))).flow;
    expect(isContentOnlyChange({ flow: unread }, readme)).toBe(false);
  });
});

describe("the pull request's requirement row never says 'passed' for a requirement counted as not proven", () => {
  const strict = workflowWith([pythonTail], flowOf({ level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now }));

  it("a check that is not a file reader (the beta task's python check) is 'Not proven', in the task page's words, and the headline agrees", () => {
    const body = bodyOf(strict, PYTHON_PLAN, readme);
    expect(proofLine(body)).toBe("**Proven** 0 of 1 requirements proven. 1 not proven (checked, but nothing shows it would fail without the change).");
    expect(requirementRows(body)).toEqual([`| 1: README.md ends with the line '${LINE}' | README ends with the new line (passed) | Not proven: this check runs code, so it can't show the text is there |`]);
    expect(requirementRows(body).join("\n")).not.toContain("✅ passed");
    expect(body).toContain("Requirements and proof: 0 of 1 proven, 1 not proven (checked)");
    expect(requirementSummaryOf(proofParts(strict, { plan: PYTHON_PLAN, planOnly: true, checkBaseRuns: failedOnBase(PYTHON_PLAN) }, readme))).toMatchObject({ total: 1, proven: 0 });
  });

  it("every shrink level of the table keeps the words (the folded rows are not turned back into 'passed')", () => {
    const parts = proofParts(strict, { plan: PYTHON_PLAN, planOnly: true, checkBaseRuns: failedOnBase(PYTHON_PLAN) }, readme)!;
    for (let level = 0; level <= 4; level += 1) expect(parts.render(level).requirements.join("\n"), `level ${level}`).not.toContain("✅ passed");
  });

  it("the verdict counts a mock-backed pass and a plain pass with the same words, and its heading says the proof count beside 'checks passed'", () => {
    const verdict = (requirements: Array<{ id: string; text: string; result: "proven" | "passed"; notProvenReason?: "made_by_rovara" }>) => prVerdictOf({
      asOf: now, checks: [{ label: "Check", status: "passed" }], requirements, changed: { source: "host", files: 1, added: 1, removed: 0, complete: true, codeChanged: false },
      risk: { level: "low", reasons: ["A small change."], judged: true }, reviews: { code: "passed", security: "passed", accepted: [], partialDiff: false, sameModel: false },
    });
    expect(verdict([{ id: "1", text: "a", result: "passed" }]).lines.proven).toBe("0 of 1 requirements proven. 1 not proven (checked, but nothing shows it would fail without the change).");
    expect(verdict([{ id: "1", text: "a", result: "proven", notProvenReason: "made_by_rovara" }]).lines.proven).toBe("0 of 1 requirements proven. 1 not proven (checked, but nothing shows it would fail without the change).");
    const mixed = verdict([{ id: "1", text: "a", result: "passed" }, { id: "2", text: "b", result: "proven", notProvenReason: "made_by_rovara" }, { id: "3", text: "c", result: "proven" }]);
    expect(mixed.lines.proven).toBe("1 of 3 requirements proven. Proven: test. 2 not proven (checked, but nothing shows it would fail without the change).");
    expect(mixed.drawers.requirements).toBe("Requirements and proof: 1 of 3 proven, 2 not proven (checked)");
    // G1204-173: the heading says the checks passed AND how many requirements are proven, the same count the Proven line gives.
    for (const [v, proof] of [[verdict([{ id: "1", text: "a", result: "passed" }]), "0 of 1 requirements proven"], [mixed, "1 of 3 requirements proven"]] as const) {
      expect(v.resultKind).toBe("checks_passed");
      expect(v.heading).toContain(proof.startsWith("0 of") ? `Not proven · ${proof}` : `checks passed · ${proof}`);
      expect(v.lines.proven.startsWith(proof)).toBe(true);
    }
    // Every requirement proven: the heading is as it was.
    expect(verdict([{ id: "1", text: "a", result: "proven" }]).heading).toMatch(/^Rovara's checks passed · /u);
  });
});

// Owner decision 2026-12-08: a text requirement ("README.md ends with the line ...") is planned with Rovara's own file check, which proves it; and a "checked, not proven" row says WHY, in plain words, never only
// "this kind of check can't prove it". Beta Full task: an inline python3 -c compare of the last line gave "0 of 1 requirements proven".
describe("a text requirement planned with the built-in file check is proven, and a row that is not proven says why", () => {
  const endsWith = (id: string, label: string, text = LINE, path = "README.md") => ({ id, label, command: { ...builtinFileCheckCommand({ kind: "file-ends-with", cwd, path, text }), timeoutSeconds: 30 } });
  // The beta case: the planner's `file-ends-with` check, predicted to fail on the unchanged README (`expectOnBase: "fail"`), appended line proven by reading.
  const ENDS_PLAN = planOf({ claims: [{ id: "1", text: `README.md ends with the line '${LINE}'` }], checks: { proposed: [endsWith("e1", "README ends with the new line")], proves: { e1: ["1"] }, expectOnBase: { e1: "fail" } } });
  const docsFlow = recordTier(recordTier(undefined, estimateTier({ plannedPaths: ["repo/sample-agent-py/README.md"] }, { at: now })).flow, diffTierWithHead(hostFile("README.md", [LINE]))).flow;
  const strictFlow = flowOf({ level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now });
  const planWith = (check: { id: string; label: string; command: unknown }): PlanDocument => planOf({ claims: [{ id: "1", text: `README.md ends with the line '${LINE}'` }], checks: { proposed: [check as never], proves: { [check.id]: ["1"] } } });
  const rowOf = (check: { id: string; label: string; command: unknown }) => requirementRows(bodyOf(workflowWith([check], strictFlow), planWith(check), readme));
  const command = (executable: string, args: string[]) => ({ cwd, executable, args, timeoutSeconds: 30 });

  it("the README line's check is the built-in `file-ends-with` check, and its row is proven by reading the file (1 of 1)", () => {
    const check = endsWith("e1", "README ends with the new line");
    const workflow = workflowWith([check], docsFlow);
    const body = bodyOf(workflow, ENDS_PLAN, readme);
    expect(proofLine(body)).toContain("1 of 1 requirements proven. Proven: file contents read.");
    expect(requirementRows(body)).toEqual([expect.stringContaining("✅ Proven: file contents read")]);
    expect(requirementSummaryOf(proofParts(workflow, { plan: ENDS_PLAN, planOnly: true, checkBaseRuns: failedOnBase(ENDS_PLAN) }, readme))).toMatchObject({ total: 1, proven: 1 });
  });

  it("the same line checked by the beta task's python script is not proven, and the row says the script runs code and cannot show the text is there", () => {
    const rows = rowOf(pythonTail);
    expect(rows).toEqual([expect.stringContaining(`Not proven: ${NOT_PROVEN_WHY_WORDS.runs_code_text}`)]);
    expect(NOT_PROVEN_WHY_WORDS.runs_code_text).toBe("this check runs code, so it can't show the text is there");
    const workflow = workflowWith([pythonTail], strictFlow);
    // The task page says the same words.
    expect(requirementSummaryOf(proofParts(workflow, { plan: planWith(pythonTail), planOnly: true, checkBaseRuns: failedOnBase(planWith(pythonTail)) }, readme))!.results[0]).toMatchObject({ result: "passed", reason: NOT_PROVEN_WHY_WORDS.runs_code_text });
  });

  it("a check that reads a file other than the changed one says it does not read the changed file", () => {
    const rows = rowOf(endsWith("o1", "OTHER ends with the new line", LINE, "OTHER.md"));
    expect(rows).toEqual([expect.stringContaining("Not proven: this check doesn't read the changed file")]);
    expect(NOT_PROVEN_WHY_WORDS.other_file).toBe("this check doesn't read the changed file");
  });

  it("a check that cannot fail says it always passes, before any other reason", () => {
    for (const check of [{ id: "a1", label: "README is fine", command: command("sh", ["-c", `grep -qF -e '${LINE}' README.md || true`]) }, { id: "a2", label: "Done", command: command("true", []) }]) {
      expect(rowOf(check), check.id).toEqual([expect.stringContaining("Not proven: this check always passes")]);
    }
    expect(NOT_PROVEN_WHY_WORDS.always_passes).toBe("this check always passes");
  });

  it("a requirement about behaviour, or a check whose command Rovara does not know, says it passed but nothing shows it fails without the change; no row says only the old words", () => {
    const behaviour = planOf({ claims: [{ id: "1", text: "A user who signs in sees the dashboard." }], checks: { proposed: [{ id: "t1", label: "Unit tests", command: command("npm", ["test"]) }], proves: { t1: ["1"] } } });
    const body = bodyOf(workflowWith([{ id: "t1", label: "Unit tests", command: command("npm", ["test"]) }], strictFlow), behaviour, readme);
    expect(requirementRows(body)).toEqual([expect.stringContaining(`Not proven: ${NOT_PROVEN_WHY_WORDS.no_failing_run}`)]);
    for (const text of [body, ...rowOf(pythonTail), ...rowOf(endsWith("o1", "OTHER", LINE, "OTHER.md"))]) expect(text).not.toContain("this kind of check can't prove it");
  });

  it("every reason keeps its words as the table is folded, and the old bare words are never said", () => {
    for (const check of [pythonTail, endsWith("o1", "OTHER", LINE, "OTHER.md"), { id: "a2", label: "Done", command: command("true", []) }]) {
      const parts = proofParts(workflowWith([check], strictFlow), { plan: planWith(check), planOnly: true, checkBaseRuns: failedOnBase(planWith(check)) }, readme)!;
      // The smallest levels leave the rows out altogether (and say so); the others keep the reason.
      for (let level = 0; level <= 4; level += 1) {
        const rows = parts.render(level).requirements.join("\n");
        expect(rows, `${check.id} level ${level}`).not.toContain("this kind of check can't prove it");
        if (level <= 2) expect(rows, `${check.id} level ${level}`).toContain("Not proven: this check");
      }
    }
  });
});

// Beta Full task, PR #15: "Add CONTRIBUTING.md (setup and test commands) and a one-line link to it in README.md". Four requirements with one criterion under each; every requirement has a passing check that reads the new file.
// The body said "0 of 8 requirements proven. 4 only partly tested. 4 not tested", under "Rovara's checks passed".
describe("a Full task whose requirements have criteria under them (PR 15's shape)", () => {
  // The commands are in plain sentences: a command in a code fence, a code span or a sentence that reads as a command line ("run uv run pytest") takes a document off the documents route (the rule #1870 keeps), see the fenced test.
  const CONTRIBUTING = ["# Contributing", "", "## Setup", "", "To set the project up, run uv sync once from the repository root.", "", "## Running tests", "", "Tests are run with pytest through uv, from the repository root.", "", "Please keep changes small and send them as pull requests."];
  const FENCED = ["# Contributing", "", "## Setup", "", "```", "uv sync", "```", "", "## Running tests", "", "```", "uv run pytest", "```"];
  const LINK = "For contribution guidelines, see CONTRIBUTING.md";
  const exists = { id: "c1", label: "CONTRIBUTING.md exists", command: { cwd, executable: "test", args: ["-f", "CONTRIBUTING.md"], timeoutSeconds: 30 } };
  const checks = [exists, reads("c2", "CONTRIBUTING.md has setup section with uv sync", "uv sync", "CONTRIBUTING.md"), reads("c3", "CONTRIBUTING.md has test section with pytest", "pytest", "CONTRIBUTING.md"), reads("c4", "README.md ends with CONTRIBUTING.md link", LINK)];
  const suite = { id: "suite", label: "Test suite still passes", command: { cwd, executable: "uv", args: ["run", "pytest"], timeoutSeconds: 60 } };
  const PLAN = planOf({
    claims: [
      { id: "1", text: "CONTRIBUTING.md exists in the repository root", children: [{ id: "1.1", text: "CONTRIBUTING.md is created at repo/sample-agent-py/CONTRIBUTING.md" }] },
      { id: "2", text: "CONTRIBUTING.md explains local setup commands", children: [{ id: "2.1", text: "CONTRIBUTING.md includes the 'uv sync' command exactly as shown in README.md" }] },
      { id: "3", text: "CONTRIBUTING.md explains test running commands", children: [{ id: "3.1", text: "CONTRIBUTING.md includes the 'uv run pytest' command exactly as shown in README.md" }] },
      { id: "4", text: "README.md has a link to CONTRIBUTING.md at the end", children: [{ id: "4.1", text: "Link is a single line at end of README.md" }] },
    ],
    checks: { proposed: [...checks, suite], proves: { c1: ["1"], c2: ["2"], c3: ["3"], c4: ["4"], suite: ["3.1"] } },
  });
  const files = { files: [{ repository: "sample", path: "CONTRIBUTING.md", added: 19, removed: 0 }, { repository: "sample", path: "README.md", added: 2, removed: 0 }], complete: true };
  const tierFiles = [hostFile("CONTRIBUTING.md", CONTRIBUTING, { status: "added", patch: `@@ -0,0 +1,${CONTRIBUTING.length} @@\n${CONTRIBUTING.map((line) => `+${line}`).join("\n")}` }), hostFile("README.md", ["", LINK])];
  const flow = recordTier(recordTier(undefined, estimateTier({ plannedPaths: ["repo/sample-agent-py/CONTRIBUTING.md", "repo/sample-agent-py/README.md"] }, { at: now })).flow, diffTier(...tierFiles)).flow;

  it("the diff tier of the two documents is documents only", () => {
    expect(flow.tier).toMatchObject({ source: "diff", level: "small" });
    expect(flow.tier!.kinds.every((kind) => kind === "docs" || kind === "install_link")).toBe(true);
  });

  it("counts the plan's four requirements (not eight rows); a check planned for a requirement covers the criterion under it; all four are proven by reading", () => {
    const workflow = workflowWith([...checks, suite], flow);
    const parts = proofParts(workflow, { plan: PLAN, planOnly: true, checkBaseRuns: failedOnBase(PLAN) }, files)!;
    expect(Object.fromEntries(parts.table.rows.map((row) => [row.claimId, row.result]))).toEqual({ "1": "proven", "1.1": "proven", "2": "proven", "2.1": "proven", "3": "passed", "3.1": "passed", "4": "proven", "4.1": "proven" });
    expect([...parts.criteria!]).toEqual(["1.1", "2.1", "3.1", "4.1"]);
    const body = bodyOf(workflow, PLAN, files);
    // 3.1 is covered by a check that runs the suite (not a reader): it stays "checked, not proven", and so does the requirement it sits under, never proven.
    expect(proofLine(body)).toBe("**Proven** 3 of 4 requirements proven. Proven: file contents read. 1 not proven (checked, but nothing shows it would fail without the change).");
    // Each row says why: the criterion is about the text of a document, which a run of the suite cannot show; its requirement only says nothing more is known (the suite passed, nothing shows it fails without the change).
    const unproven = requirementRows(body).filter((row) => row.includes("Not proven:"));
    expect(unproven).toHaveLength(2);
    expect(unproven.filter((row) => row.includes("this check runs code, so it can't show the text is there"))).toHaveLength(1);
    expect(unproven.filter((row) => row.includes("it passed, but nothing shows it would fail without the change"))).toHaveLength(1);
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 4, proven: 3 });
    expect(body).not.toContain("0 of 8");
  });

  it("with the criteria's checks all readers, 4 of 4 requirements are proven and the heading says the checks passed", () => {
    const plan = { ...PLAN, checks: expectingFail({ proposed: [...checks], proves: { c1: ["1"], c2: ["2"], c3: ["3"], c4: ["4"] } }) };
    const body = bodyOf(workflowWith(checks, flow), plan, files);
    expect(proofLine(body)).toBe("**Proven** 4 of 4 requirements proven. Proven: file contents read.");
    // 2.9: every requirement is proven by reading the changed files, and the heading says that.
    expect(body.split("\n").find((line) => line.startsWith("## "))).toMatch(/^## 4 of 4 requirements proven\. Proven: file contents read\. · /u);
    expect(requirementRows(body)).toHaveLength(8);
  });

  it("a document that puts the commands in a code fence is still a document: reading proves what it says (owner decision), because Rovara never runs the document", () => {
    const fenced = recordTier(undefined, diffTierWithHead(hostFile("CONTRIBUTING.md", FENCED, { status: "added", patch: `@@ -0,0 +1,${FENCED.length} @@\n${FENCED.map((line) => `+${line}`).join("\n")}` }), hostFile("README.md", ["", LINK]))).flow;
    expect(fenced.tier!.reasons.map((reason) => reason.code)).toEqual(["docs_not_plain"]);
    const plan = { ...PLAN, checks: expectingFail({ proposed: [...checks], proves: { c1: ["1"], c2: ["2"], c3: ["3"], c4: ["4"] } }) };
    expect(proofLine(bodyOf(workflowWith(checks, fenced), plan, files))).toBe("**Proven** 4 of 4 requirements proven. Proven: file contents read.");
    // The host's list must say every file is a document, and it must be known: without it the tier alone never proves.
    expect(proofLine(bodyOf(workflowWith(checks, fenced), plan, undefined))).toContain("0 of 4 requirements proven.");
    const withScript = { files: [...files.files, { repository: "sample", path: "scripts/setup.sh", added: 1, removed: 0 }], complete: true };
    expect(proofLine(bodyOf(workflowWith(checks, fenced), plan, withScript))).toContain("0 of 4 requirements proven.");
    expect(proofLine(bodyOf(workflowWith(checks, fenced), plan, { ...files, complete: false }))).toContain("0 of 4 requirements proven.");
  });

  it("keeps the strict rule for behaviour: a criterion about behaviour never borrows its parent's pass, and a forecast tier proves nothing", () => {
    // With only the forecast on the record the same table proves nothing by reading.
    const forecast = recordTier(undefined, estimateTier({ plannedPaths: ["repo/sample-agent-py/CONTRIBUTING.md"] }, { at: now })).flow;
    const forecastBody = bodyOf(workflowWith([...checks, suite], forecast), PLAN, files);
    expect(proofLine(forecastBody)).toContain("0 of 4 requirements proven.");
    // A change that touches code is not documents only: the parent keeps "partly tested" while its criterion has no check of its own.
    const code = { files: [...files.files, { repository: "sample", path: "src/app.py", added: 2, removed: 1 }], complete: true };
    const codeBody = bodyOf(workflowWith([...checks, suite], flow), PLAN, code);
    expect(proofLine(codeBody)).toContain("0 of 4 requirements proven.");
    expect(proofLine(codeBody)).not.toContain("not proven. 4");
    const codeParts = proofParts(workflowWith([...checks, suite], flow), { plan: PLAN, planOnly: true, checkBaseRuns: failedOnBase(PLAN) }, code)!;
    expect(codeParts.table.rows.find((row) => row.claimId === "1.1")).toMatchObject({ result: "not_tested", evidence: [] });
  });
});
