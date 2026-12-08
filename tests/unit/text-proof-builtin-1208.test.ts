// Owner decision 2026-12-08: a requirement about the TEXT of a file (it ends with a line, holds some text, lacks some text) is proved by Rovara's own built-in file check, never by a model-written script (a script cannot be shown to
// only read the file: PR #1988 tried, and failed review twice). Beta Full task: the planner wrote an inline `python3 -c` exact compare for "append one line to README.md", and the proof said "0 of 1 requirements proven" with "this kind of
// check can't prove it". Three changes, tested here: (1) a built-in `file-ends-with` kind (a file's last line is exactly the text), (2) the planner is told to use the file check and the plan check sends a script back,
// (3) the "not proven" row says why (the row's words are tested in readme-proof-1204.test.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_BUILTIN_CHECK_KINDS, WorkflowBuiltinCheckInputSchema, builtinFileCheckCommand, builtinFileCheckOf, fileTextRequirementFiles, parsePlanDocument, plainCheckCommand, plainCheckLabel,
  type PlanDocument, type PlanQualityFinding, type WorkflowCheck,
} from "@agentx/contracts";
import { checkAlwaysPasses, planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { TEXT_CHECK_GUIDANCE, planChecksInstructions, planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { whatOf } from "../../packages/broker/src/core/proof/testing-section.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const FOLDER = "repo";
const LINE = "Beta check Full 1208.";
const codingInput = { kind: "plan" as const, checks: { repositoryPaths: [FOLDER], required: [] as WorkflowCheck[] } };

describe("the built-in file-ends-with check: the file's LAST line is exactly the text", () => {
  const folder = mkdtempSync(join(tmpdir(), "text-proof-1208-"));
  const put = (name: string, content: string) => writeFileSync(join(folder, name), content);
  put("ends.md", `# Title\n\nSome text.\n${LINE}\n`);
  put("no-newline.md", `# Title\n${LINE}`);
  put("crlf.md", `# Title\r\n${LINE}\r\n`);
  put("blank-after.md", `# Title\n${LINE}\n\n`);
  put("not-last.md", `${LINE}\nanother line\n`);
  put("longer.md", `Before ${LINE}\n`);
  put("longer-after.md", `${LINE} and more\n`);
  put("empty.md", "");
  put("dash.md", "-1\n");
  mkdirSync(join(folder, "dir"));
  symlinkSync(join(folder, "ends.md"), join(folder, "link.md"));
  const run = (path: string, text: string): number => {
    const { executable, args } = builtinFileCheckCommand({ kind: "file-ends-with", cwd: ".", path, text });
    try {
      execFileSync(executable, args, { cwd: folder, stdio: "pipe" });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };

  it("passes when the last line is exactly the text, with or without a newline at the end, and with a Windows line ending", () => {
    expect(run("ends.md", LINE)).toBe(0);
    expect(run("no-newline.md", LINE)).toBe(0);
    expect(run("crlf.md", LINE)).toBe(0);
  });

  it("fails when the text is anywhere else, a part of the last line, or the last line is blank", () => {
    expect(run("not-last.md", LINE)).not.toBe(0);
    expect(run("longer.md", LINE)).not.toBe(0);
    expect(run("longer-after.md", LINE)).not.toBe(0);
    expect(run("blank-after.md", LINE)).not.toBe(0);
    expect(run("empty.md", LINE)).not.toBe(0);
    expect(run("ends.md", "Some text.")).not.toBe(0);
  });

  it("reads only ONE carriage return at the end as the line's ending: a carriage return inside the line, several at its end, or a NUL byte in it is never dropped to make the text match", () => {
    put("cr-inside.md", "# Title\nBeta check\r Full 1208.\n");
    expect(run("cr-inside.md", "Beta check Full 1208.")).not.toBe(0);
    put("cr-only.md", `old line\r${LINE}`);
    expect(run("cr-only.md", `old line${LINE}`)).not.toBe(0);
    put("crs.md", `# Title\n${LINE}\r\r\n`);
    expect(run("crs.md", LINE)).not.toBe(0);
    put("cr-no-newline.md", `# Title\r\n${LINE}\r`);
    expect(run("cr-no-newline.md", LINE)).toBe(0);
    put("nul.md", "# Title\nBeta check\u0000 Full 1208.\n");
    expect(run("nul.md", "Beta check Full 1208.")).not.toBe(0);
  });

  it("fails for a file it cannot prove anything about: a missing file, a folder, a symbolic link", () => {
    expect(run("missing.md", LINE)).not.toBe(0);
    expect(run("dir", LINE)).not.toBe(0);
    expect(run("link.md", LINE)).not.toBe(0);
  });

  it("treats the text as a plain literal: a dash, a shell or a regular-expression character is never read as anything else", () => {
    expect(run("dash.md", "-1")).toBe(0);
    put("regex.md", "a.c\n");
    expect(run("regex.md", "a.c")).toBe(0);
    expect(run("regex.md", "a*c")).not.toBe(0);
    expect(run("regex.md", "$(touch pwned)")).not.toBe(0);
    put("test-words.md", "!\n");
    expect(run("test-words.md", "!")).toBe(0);
    expect(run("test-words.md", "-n")).not.toBe(0);
  });

  it("is a kind the plan reader accepts, with only a file and one line of text, and Rovara recognises only the command it wrote", () => {
    expect(WORKFLOW_BUILTIN_CHECK_KINDS).toContain("file-ends-with");
    const input = { label: "README ends with the line", kind: "file-ends-with", cwd: FOLDER, path: "README.md", text: LINE } as const;
    expect(WorkflowBuiltinCheckInputSchema.safeParse(input).success).toBe(true);
    expect(WorkflowBuiltinCheckInputSchema.safeParse({ ...input, text: `${LINE}\nAnd another.` }).success).toBe(false);
    expect(WorkflowBuiltinCheckInputSchema.safeParse({ ...input, path: ".env" }).success).toBe(false);
    const command = builtinFileCheckCommand(input);
    expect(builtinFileCheckOf(command)).toEqual({ kind: "file-ends-with", path: "README.md", text: LINE });
    expect(builtinFileCheckOf({ executable: "sh", args: [...command.args.slice(0, 1), "tail -n 1 -- \"$2\" | grep -qF \"$1\"", ...command.args.slice(2)] })).toBeUndefined();
    expect(builtinFileCheckOf({ executable: "bash", args: command.args })).toBeUndefined();
  });

  it("is named in plain words wherever a check is shown", () => {
    const command = builtinFileCheckCommand({ kind: "file-ends-with", cwd: FOLDER, path: "README.md", text: LINE });
    expect(plainCheckLabel(command)).toBe(`README.md ends with "${LINE}"`);
    expect(plainCheckCommand(command)).toBe(`the file \`README.md\` ends with \`${LINE}\` in \`${FOLDER}\``);
    expect(whatOf(command)).toBe(`Checks that the last line of README.md is "${LINE}"`);
  });

  it("is read from a plan's checks member into an ordinary stored check, a reader that proves text", () => {
    const raw = { checks: [{ label: "README ends with the new line", kind: "file-ends-with", cwd: FOLDER, path: "README.md", text: LINE, proves: ["1"], expectOnBase: "fail" }] };
    const result = parsePlanDocument(planAnswer(planDocument(), { checks: raw as never }), codingInput);
    if (!result.ok) throw new Error(result.errors.join("; "));
    expect(result.plan.checks?.proposed.map((item) => builtinFileCheckOf(item.command))).toEqual([{ kind: "file-ends-with", path: "README.md", text: LINE }]);
    expect(result.plan.checks?.expectOnBase).toEqual({ "proposed-1": "fail" });
  });
});

describe("the planner is told to use the file check for text, and the plan check sends a script back", () => {
  const claim = `README.md ends with the line '${LINE}'`;
  const python = { id: "py", label: "README ends with the new line", command: { cwd: FOLDER, executable: "python3", args: ["-c", `import sys; sys.exit(0 if open('README.md').read().splitlines()[-1] == '${LINE}' else 1)`], timeoutSeconds: 30 } } satisfies WorkflowCheck;
  const fileCheck = { id: "fc", label: "README ends with the new line", command: { ...builtinFileCheckCommand({ kind: "file-ends-with", cwd: FOLDER, path: "README.md", text: LINE }), timeoutSeconds: 30 } } satisfies WorkflowCheck;
  const plan = (checks: WorkflowCheck[], text = claim): PlanDocument => planDocument({ claims: [{ id: "1", text }], notChanging: ["None"], checks: { proposed: checks, proves: Object.fromEntries(checks.map((item) => [item.id, ["1"]])) } });
  const findingsOf = (document: PlanDocument): PlanQualityFinding[] => planQualityFindings(document, { kind: "plan", needs: { docsOnly: true } }).filter((finding) => finding.code === "check-command-lint");

  it("tells the planner that a text requirement is a built-in file check and a script is not proof, in the Quick and Full prompts and the checks guidance", () => {
    for (const text of [planChecksInstructions([FOLDER]), planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true }), planDocumentInstructions({ kind: "plan", path: "FULL", planQuality: true })]) {
      expect(text).toContain(TEXT_CHECK_GUIDANCE);
      expect(text).toContain("file-ends-with");
      expect(text).toContain("it runs code, so it cannot show the text is there");
    }
    // The old advice (an awk or a python program that compares the last line) is gone.
    expect(planChecksInstructions([FOLDER])).not.toMatch(/open\('README\.md'\)/u);
    expect(planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true })).not.toContain("use the awk program from the checks guidance");
  });

  it("a requirement about a file's text checked by a script is sent back, with the file check named", () => {
    const found = findingsOf(plan([python]));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ code: "check-command-lint", lint: "text-by-script", checkIds: ["py"], revisable: true });
    expect(found[0]!.plannerLine).toContain("file-ends-with");
    expect(found[0]!.ownerSentence).toContain("cannot prove the text is there");
  });

  it("the built-in file check for the same requirement is accepted, and so is a script for a requirement about what code does", () => {
    expect(findingsOf(plan([fileCheck]))).toEqual([]);
    const behaviour = plan([python], "Adding 2 and 3 returns 5 when a user calls add.");
    expect(findingsOf(behaviour)).toEqual([]);
    // Several requirements: a script that also proves a requirement about behaviour is not about text alone.
    const mixed = planDocument({ claims: [{ id: "1", text: claim }, { id: "2", text: "A user can call add and it returns 5." }], notChanging: ["None"], checks: { proposed: [python], proves: { py: ["1", "2"] } } });
    expect(findingsOf(mixed)).toEqual([]);
  });

  it("knows which requirements are about the text of a file that is not code", () => {
    expect(fileTextRequirementFiles(claim)).toEqual(["README.md"]);
    expect(fileTextRequirementFiles("Append the line 'x' to the end of README.md")).toEqual(["README.md"]);
    expect(fileTextRequirementFiles("docs/guide.md does not contain 'TODO'")).toEqual(["docs/guide.md"]);
    expect(fileTextRequirementFiles("CONTRIBUTING.md includes the 'uv sync' command")).toEqual(["CONTRIBUTING.md"]);
    expect(fileTextRequirementFiles("README.md ends with the line 'x' when a user signs in")).toEqual([]);
    expect(fileTextRequirementFiles("app.py contains the function add")).toEqual([]);
    expect(fileTextRequirementFiles("The response contains the order id")).toEqual([]);
    // Text that code produces or reads is about what the code does: a check that runs it is never sent back.
    expect(fileTextRequirementFiles("The parser reads settings.toml and includes the new key in its output")).toEqual([]);
    expect(fileTextRequirementFiles("The build produces dist/report.json which includes the version")).toEqual([]);
    expect(fileTextRequirementFiles("Running the export writes out.csv that contains a total row")).toEqual([]);
  });
});

describe("a check that always passes is told apart from one that can fail", () => {
  it("knows the plain ways a check cannot fail, and nothing else", () => {
    for (const command of [
      { executable: "true", args: [] }, { executable: "echo", args: ["ok"] }, { executable: "sh", args: ["-c", "true"] }, { executable: "sh", args: ["-c", "grep -q x README.md || true"] },
      { executable: "sh", args: ["-c", "grep -q x README.md; exit 0"] }, { executable: "python3", args: ["-c", "pass"] }, { executable: "node", args: ["-e", "process.exit(0)"] },
    ]) expect(checkAlwaysPasses(command), JSON.stringify(command)).toBe(true);
    for (const command of [
      { executable: "grep", args: ["-qF", "x", "README.md"] }, { executable: "sh", args: ["-c", "grep -q x README.md"] }, { executable: "python3", args: ["-c", "import sys; sys.exit(1)"] }, { executable: "python3", args: ["-c", "import sys; sys.exit(0)"] },
      { executable: "npm", args: ["test"] }, builtinFileCheckCommand({ kind: "file-ends-with", cwd: ".", path: "README.md", text: LINE }),
      // A script that can still fail before its last word, an argument given to a script, and Rovara's own file check of a text that happens to be a word like "pass".
      { executable: "sh", args: ["-c", "if ! grep -q x README.md; then exit 1; fi; exit 0"] }, { executable: "sh", args: ["-c", "set -e; grep -q x README.md; exit 0"] }, { executable: "sh", args: ["-ec", "grep -q x README.md; true"] },
      { executable: "sh", args: ["-c", "grep -qx \"$1\" README.md", "sh", "true"] }, { executable: "python3", args: ["-m", "pytest", "-k", "pass"] },
      builtinFileCheckCommand({ kind: "file-contains", cwd: ".", path: "README.md", text: "pass" }),
    ]) expect(checkAlwaysPasses(command), JSON.stringify(command)).toBe(false);
  });
});
