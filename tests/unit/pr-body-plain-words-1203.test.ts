// The pull request description's plain words (UX gaps G1203-1, -4 and -5): a file check says what it does, a command and a quote are cut at a word, and the requester's name never reaches the public page.
import { builtinFileCheckCommand } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { atWordBoundary, publicSummaryLine } from "../../packages/broker/src/core/proof/inert-text.js";
import { rovaraPullRequestBody } from "../../packages/broker/src/core/proof/pull-request-body.js";
import { commandFieldsOf, commandOf, testingTableLines } from "../../packages/broker/src/core/proof/testing-section.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { SCENARIOS } from "../support/pr-body-scenarios.js";

const fileCheck = (kind: "file-contains" | "file-not-contains", text: string, path = "README.md") => builtinFileCheckCommand({ kind, cwd: ".", path, text });

describe("atWordBoundary", () => {
  it("leaves a text that fits, and cuts a longer one at the last whole word", () => {
    expect(atWordBoundary("a short line", 40)).toBe("a short line");
    expect(atWordBoundary("A tiny tool-calling agent loop with a scripted model so it runs offline", 53)).toBe("A tiny tool-calling agent loop with a scripted model…");
    expect(atWordBoundary("one two three four", 9)).toBe("one two…");
    expect(Array.from(atWordBoundary("word ".repeat(50), 30)).length).toBeLessThanOrEqual(30);
  });
  it("cuts a single long word where it stands, and never ends on punctuation it just cut off", () => {
    expect(atWordBoundary("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
    expect(atWordBoundary("alpha, beta, gamma delta", 14)).toBe("alpha, beta…");
  });
});

describe("publicSummaryLine", () => {
  it("drops the requester's name, whole or cut off", () => {
    expect(publicSummaryLine("Append the line to README.md. Then run uv run pytest and uv run ruff check . (from Abhishek...")).toBe("Append the line to README.md. Then run uv run pytest and uv run ruff check .");
    expect(publicSummaryLine("Append the line to README.md (from Priya N.)")).toBe("Append the line to README.md");
    expect(publicSummaryLine("Reads values (from the cache) and writes them back")).toBe("Reads values (from the cache) and writes them back");
  });
  it("ends a long line that an earlier cut left in the middle of a word at the last whole word", () => {
    const long = `${"Add the new line to the readme and change nothing else in the repository, then run the tests and the linter so that ".repeat(1)}it run...`;
    const cut = publicSummaryLine(long);
    expect(cut.endsWith("so that it…")).toBe(true);
    expect(cut).not.toContain("it run");
    expect(publicSummaryLine("and so on...")).toBe("and so on...");
  });
});

describe("a check's row says what it does", () => {
  it("names a built-in file check in plain words and keeps the exact command out of the table", () => {
    const fields = commandFieldsOf(fileCheck("file-contains", "Beta check 1203."));
    expect(fields.what).toBe('Looks for the text "Beta check 1203." in README.md');
    expect(fields.command).toContain("grep -qF");
    expect(commandFieldsOf(fileCheck("file-not-contains", "TODO")).what).toBe('Checks that the text "TODO" is not in README.md');
    expect(commandFieldsOf({ executable: "uv", args: ["run", "pytest"] })).toEqual({ command: "uv run pytest" });
    const rows = [{ label: "README contains the new line text", ...fields, status: "passed" as const }, { label: "Run unit tests with uv", command: "uv run pytest", status: "passed" as const }];
    const lines = testingTableLines(rows, 0);
    const table = lines.slice(0, 4).join("\n");
    expect(table).toContain("| Check | What it does | Result |");
    expect(table).toContain('| README contains the new line text | Looks for the text "Beta check 1203." in README.md | ✅ passed |');
    expect(table).toContain("| Run unit tests with uv | `uv run pytest` | ✅ passed |");
    expect(table).not.toContain("grep");
    // The exact command is in a collapsed drawer after the table, for the plain-worded row only.
    const rest = lines.slice(4).join("\n");
    expect(rest).toContain("<summary>Exact commands</summary>");
    expect(rest).toContain("README contains the new line text");
    expect(rest).toContain("grep -qF");
    expect(rest).not.toContain("uv run pytest");
    // The drawer is a luxury: it goes at the third shrink level.
    expect(testingTableLines(rows, 3).join("\n")).not.toContain("Exact commands");
  });
  it("cuts a long quoted text at a word, in the sentence and in the stored command", () => {
    const text = "A tiny tool-calling agent loop with a scripted model so it runs the same way every time and never needs a network";
    const fields = commandFieldsOf(fileCheck("file-contains", text, "agent.py"));
    expect(fields.what).toMatch(/^Looks for the text "A tiny tool-calling agent loop with a scripted model so it…" in agent\.py$/u);
    expect(fields.command.endsWith("…")).toBe(true);
    expect(commandOf({ executable: "run", args: ["alpha ".repeat(40)] }).endsWith("alpha…")).toBe(true);
    const rows = [{ label: "agent.py unchanged representative line", ...fields, status: "passed" as const }];
    expect(testingTableLines(rows, 0).join("\n")).not.toMatch(/so it run…/u);
  });
});

describe("the quoted request on top of the description", () => {
  const base = SCENARIOS[0]!.build().inputs;
  const body = (summary: string[]) => rovaraPullRequestBody({ summary, fallbackTitle: "Task", workflow: base.workflow, context: base.context, reviewLines: () => [], pageUrl: undefined });
  it("is cut at a word, carries no requester name, and the record drawer has none either", () => {
    const request = `In the sample repository only: append the line "Beta check 1203." to README.md. Change nothing else. Then run the tests and the linter and report what you saw in the output so that nothing is missed (from Abhishek...`;
    const text = body([request]);
    expect(text).not.toContain("Abhishek");
    expect(text).not.toContain("(from");
    const quote = text.split("\n")[0]!;
    expect(quote.startsWith("> In the sample repository only")).toBe(true);
    expect(quote.endsWith("missed")).toBe(true);
    const long = body([`${"word ".repeat(80)}tail`]).split("\n")[0]!;
    expect(long.endsWith("…")).toBe(true);
    expect(long).not.toMatch(/wor…$/u);
  });
});

describe("a clean run whose plan is not linked to requirement rows (G1203-2 and -3)", () => {
  const inputs = SCENARIOS[1]!.build().inputs;
  const rest = { ...inputs.context, proof: undefined, testing: undefined, evidenceWriter: undefined };
  const withPlan = { ...inputs.workflow, artifacts: [...inputs.workflow.artifacts, { type: "plan" }] } as unknown as typeof inputs.workflow;
  const body = workflowPullRequestBody({ title: "Task" }, withPlan, "Append a line.\n\n1. README ends with the line.\n", undefined, rest, []);
  it("says what is known about the plan's requirements, never that there are none", () => {
    expect(body).toContain("**Proven** The plan's requirements are not matched to individual checks.");
    expect(body).not.toContain("No approved requirements to prove");
  });
  it("does not read like an error: no outside services, no special setup", () => {
    expect(body).not.toContain("Rovara has no record of which services");
    expect(body).not.toContain("No test setup details were recorded");
  });
});
