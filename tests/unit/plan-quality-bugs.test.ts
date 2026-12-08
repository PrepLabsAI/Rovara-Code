// PLAN-QUALITY-BUGS (prod task of 2026-12-01, a one-line README change): a plan whose own predictions the code contradicts, the planner looping on it, and checks the plan reader let through.
import { describe, expect, it } from "vitest";
import {
  PLAN_DOCUMENT_INFO_STRING, canonicalPlanJson, lastFencedBlock, parsePlanDocument, planQualityFinding,
  type PlanDocument,
} from "@agentx/contracts";
import { projectDecisionCards, cardOfItem, type DecisionItem, type ItemBase } from "../../packages/broker/src/core/decisions/project.js";
import { planDryRunFindings, type PlanDryRunOutcome } from "../../packages/broker/src/developer/plan-dry-run-results.js";
import { planChecksInstructions, planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { planCritiquePrompt } from "../../packages/broker/src/rovara-code/critic.js";
import { standingBlockingPoints } from "../../packages/broker/src/rovara-code/critique-lines.js";
import { readPlanSelfCheck } from "../../packages/broker/src/developer/plan-self-check.js";
import { autoRevisableFindings, planRevisionPrompt } from "../../packages/broker/src/developer/plan-self-check.js";

const REPO = "the-mentor-test";
const NEW_LINE = "Added by the owner's request.";
const KEPT_LINE = "# The Mentor";

/** The README plan of the prod task: one claim, a new-line check (it tests new behaviour) and a kept-line check (it already holds). */
function readmePlan(checksOverride?: unknown): Record<string, unknown> {
  return {
    schemaVersion: 1, title: "Add a line to README.md",
    why: [{ text: "The owner asked for one more line.", author: "planner" }],
    claims: [{ id: "1", text: "README.md ends with the new line.", children: [{ id: "1.1", text: "Every other line of README.md stays as it is." }] }],
    filesChanged: ["README.md"], notChanging: ["Nothing but README.md changes."], risks: ["None"], decisions: [],
    checks: checksOverride ?? { checks: [
      { label: "README holds the new line", kind: "file-contains", cwd: REPO, path: "README.md", text: NEW_LINE, proves: ["1"], expectOnBase: "fail" },
      { label: "README keeps its first line", kind: "file-contains", cwd: REPO, path: "README.md", text: KEPT_LINE, proves: ["1.1"], expectOnBase: "pass" },
    ], none_reason: null },
  };
}
const answerOf = (plan: Record<string, unknown>): string => `Here is the plan.\n\n\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;
const brokerRead = (answer: string) => parsePlanDocument(answer, { kind: "plan", checks: { repositoryPaths: [REPO], required: [] } });
const workerRead = (answer: string) => parsePlanDocument(answer, { kind: "plan", repositoryPaths: [REPO] });

describe("a revision shows the planner the plan it wrote", () => {
  it("round-trips built-in file checks and expectOnBase through the previous-document block", () => {
    const first = brokerRead(answerOf(readmePlan()));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const stored: PlanDocument = first.plan;
    const prompt = planDocumentInstructions({ kind: "plan", path: "QUICK", previous: { kind: "plan", version: 1, json: canonicalPlanJson(stored) } });
    const block = lastFencedBlock(prompt, PLAN_DOCUMENT_INFO_STRING);
    expect(typeof block).toBe("string");
    const shown = JSON.parse(block as string) as { checks: { checks: Array<Record<string, unknown>> } };
    // What the planner reads is what it wrote: kind, path, text and its expectation, never the built-in script.
    expect(shown.checks.checks.map((entry) => [entry["kind"], entry["path"], entry["text"], entry["expectOnBase"]])).toEqual([
      ["file-contains", "README.md", NEW_LINE, "fail"], ["file-contains", "README.md", KEPT_LINE, "pass"],
    ]);
    expect(JSON.stringify(shown)).not.toContain("grep -qF");
    // And handing it back unchanged reads as the same plan.
    // (The previous document leaves out `why`, which AgentX writes itself; the planner adds one back.)
    const again = brokerRead(answerOf({ ...(JSON.parse(block as string) as Record<string, unknown>), why: [{ text: "The owner asked for one more line.", author: "planner" }] }));
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.plan.checks?.proposed.map((check) => check.command)).toEqual(stored.checks?.proposed.map((check) => check.command));
    expect(again.plan.checks?.expectOnBase).toEqual(stored.checks?.expectOnBase);
  });

  it("keeps a command check's expectOnBase too", () => {
    const plan = readmePlan({ checks: [{ label: "Tests pass", cwd: REPO, executable: "npm", args: ["test"], proves: ["1"], expectOnBase: "pass" }], none_reason: null });
    const first = brokerRead(answerOf(plan));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const prompt = planDocumentInstructions({ kind: "plan", path: "QUICK", previous: { kind: "plan", version: 1, json: canonicalPlanJson(first.plan) } });
    const shown = JSON.parse(lastFencedBlock(prompt, PLAN_DOCUMENT_INFO_STRING) as string) as { checks: { checks: Array<Record<string, unknown>> } };
    expect(shown.checks.checks[0]).toMatchObject({ executable: "npm", expectOnBase: "pass" });
  });
});

describe("the planner is told what the unchanged code gave", () => {
  const outcome: PlanDryRunOutcome = { status: "TRIED", results: [{ checkId: "proposed-1", class: "failed" }, { checkId: "proposed-2", class: "passed" }] };
  it("names the observed result and the expectation for each contradicted check", () => {
    const findings = planDryRunFindings({ outcome, expectOnBase: { "proposed-1": "pass", "proposed-2": "fail" } });
    const lines = autoRevisableFindings(findings, true).map((finding) => finding.plannerLine);
    const prompt = planRevisionPrompt(autoRevisableFindings(findings, true));
    expect(lines).toHaveLength(1);
    expect(prompt).toMatch(/proposed-1[^\n]*failed on the unchanged code[^\n]*expectOnBase says "pass"/u);
    expect(prompt).toMatch(/proposed-2[^\n]*passed on the unchanged code[^\n]*expectOnBase says "fail"/u);
  });
  it("keeps one finding, one owner sentence and the same finding code, so a stored record reads as before", () => {
    const findings = planDryRunFindings({ outcome, expectOnBase: { "proposed-1": "pass", "proposed-2": "fail" } });
    expect(new Set(findings.map((finding) => finding.code))).toEqual(new Set(["check-base-mismatch"]));
    expect(findings).toHaveLength(1);
    expect(Object.keys(findings[0]!)).not.toContain("observed");
    expect(findings.flatMap((finding) => finding.checkIds ?? []).sort()).toEqual(["proposed-1", "proposed-2"]);
  });
  it("says nothing extra when the result matches the expectation", () => {
    expect(planDryRunFindings({ outcome, expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" } })).toEqual([]);
  });
});

describe("the planner's prompt and the plan reader agree on checks", () => {
  const prompt = `${planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true, requiredParts: true })}\n${planChecksInstructions([REPO])}`;
  it("describes expectOnBase as the result on today's code and shows the file-check form", () => {
    expect(prompt).toMatch(/expectOnBase[^\n]*(today|unchanged|before)/iu);
    expect(prompt).toContain("\"kind\": \"file-ends-with\"");
    expect(prompt).toContain("`file-contains`");
    expect(prompt).toContain("relative to `cwd`");
  });
  it("every check member the prompt names is one the reader accepts", () => {
    const shown = prompt.match(/```json\n(\{[\s\S]*?\n\})\n```/gu) ?? [];
    expect(shown.length).toBeGreaterThan(0);
    for (const fence of shown) {
      const block = fence.replace(/^```json\n/u, "").replace(/\n```$/u, "").replaceAll("<repository path>", REPO).replaceAll("<the exact new line>", NEW_LINE);
      const checks: unknown = JSON.parse(block);
      const read = brokerRead(answerOf(readmePlan(checks)));
      expect(read.ok && (read.plan.checks?.proposed.length ?? 0) > 0, `the prompt's example is read: ${block}`).toBe(true);
      expect(read.ok && read.plan.checks?.proposalNote).toBeFalsy();
    }
  });
});

describe("the worker's one format retry catches checks the broker would drop", () => {
  it("reads a good README plan first time (both forms)", () => {
    expect(workerRead(answerOf(readmePlan())).ok).toBe(true);
    expect(workerRead(answerOf(readmePlan({ checks: [{ label: "Tests", cwd: REPO, executable: "npm", args: ["test"], proves: ["1"], expectOnBase: "pass" }], none_reason: null }))).ok).toBe(true);
  });
  const bad: Array<[string, unknown, RegExp]> = [
    ["an expectOnBase that is not pass or fail", { checks: [{ label: "A", cwd: REPO, executable: "npm", args: ["test"], proves: ["1"], expectOnBase: "passes" }], none_reason: null }, /check A: expectOnBase/u],
    ["an unknown check member", { checks: [{ label: "A", cwd: REPO, executable: "npm", args: ["test"], proves: ["1"], expected: "pass" }], none_reason: null }, /check A: has an unknown property "expected"/u],
    ["a file check that also names a program", { checks: [{ label: "A", kind: "file-contains", cwd: REPO, path: "README.md", text: "x", executable: "grep", args: [], proves: ["1"] }], none_reason: null }, /check A:/u],
    ["a check that proves a claim the plan does not have", { checks: [{ label: "A", cwd: REPO, executable: "npm", args: ["test"], proves: ["9"] }], none_reason: null }, /check A: it proves claim 9, which the plan does not have/u],
    ["a folder outside the repository", { checks: [{ label: "A", cwd: "elsewhere", executable: "npm", args: ["test"], proves: ["1"] }], none_reason: null }, /check A: cwd/u],
    ["a file check with no path", { checks: [{ label: "A", kind: "file-contains", cwd: REPO, text: "x", proves: ["1"] }], none_reason: null }, /check A: path is missing/u],
  ];
  it.each(bad)("asks again for %s", (_name, checks, expected) => {
    const answer = answerOf(readmePlan(checks));
    const read = workerRead(answer);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.errors.join("\n")).toMatch(expected);
    // The broker would have read this plan with every check dropped.
    const dropped = brokerRead(answer);
    expect(dropped.ok && dropped.plan.checks?.proposed.length).toBe(0);
  });
  it("does not tighten a worker with no repository paths for the folder rule", () => {
    const answer = answerOf(readmePlan({ checks: [{ label: "A", cwd: "elsewhere", executable: "npm", args: ["test"], proves: ["1"] }], none_reason: null }));
    expect(parsePlanDocument(answer, { kind: "plan" }).ok).toBe(true);
  });
});

describe("the plan check is told a check that cannot test its claim is blocking", () => {
  it("says so in the critic's prompt", () => {
    const text = planCritiquePrompt({ plan: "p" });
    expect(text).toMatch(/proposed check[^.]*(cannot|can't|does not)[^.]*blocking/iu);
  });
});

describe("the approval card does not recommend a plan whose predictions the code contradicted", () => {
  const base = (id: string): ItemBase => ({ subjectId: id, taskId: "11111111-1111-4111-8111-111111111111", revealMoney: true, project: "payments", title: "Add a line", createdAt: "2026-12-01T10:00:00.000Z", contentVersion: "v1", openPath: `/app/sessions/ses_${"a".repeat(20)}` });
  const plan = (extra: { planProblems?: number } = {}): DecisionItem => ({ ...base("plan1"), kind: "approve_plan", path: "quick", files: ["README.md"], claims: 1, untestedClaims: 0, ...extra });
  const card = (item: DecisionItem) => cardOfItem(item)!.card;
  it("recommends approve for a plan with no problems", () => {
    const clean = card(plan());
    expect(clean.recommended.action).toBe("approve");
    expect(clean.recommended.why).toContain("Every claim in the plan has a planned check");
  });
  it("says look first, shows a chip and raises the tier when the plan check found its predictions wrong", () => {
    const flagged = card(plan({ planProblems: 2 }));
    expect(flagged.recommended.action).toBe("open");
    expect(flagged.recommended.why).not.toContain("Every claim in the plan has a planned check");
    expect(flagged.recommended.why).toMatch(/look/iu);
    expect(flagged.evidence.some((chip) => /plan check/iu.test(chip.label) && /2/u.test(chip.value))).toBe(true);
    expect(flagged.risk).toBe("medium");
  });
  it("still projects through the whole list", () => {
    expect(projectDecisionCards([plan({ planProblems: 1 })]).cards).toHaveLength(1);
  });
});

describe("the stored self-check record counts the findings that contradict the plan", () => {
  const sha = "a".repeat(64);
  const record = (findings: unknown[]) => JSON.stringify({ schemaVersion: 1, status: "checked", artifactId: "a1", artifactSha256: sha, checkedAt: "2026-12-01T10:00:00.000Z", findings, notes: [], autoRevisions: 1 });
  it("counts mismatch and broken-on-base checks, and nothing else", () => {
    const mismatch = planQualityFinding({ code: "check-base-mismatch", checkIds: ["proposed-1", "proposed-2"] });
    const broken = planQualityFinding({ code: "check-broken-on-base", checkIds: ["proposed-3"] });
    const lint = planQualityFinding({ code: "check-command-lint", checkIds: ["proposed-4"], lint: "grep-absence" });
    expect(readPlanSelfCheck(record([mismatch, broken, lint]), sha).contradicted).toBe(3);
    expect(readPlanSelfCheck(record([lint]), sha).contradicted ?? 0).toBe(0);
    expect(readPlanSelfCheck(undefined, sha).contradicted ?? 0).toBe(0);
  });
});

describe("a critic point the planner already answered does not stand", () => {
  const model = { provider: "p", modelId: "m", company: "other" as const };
  const blocking = { verdict: "revise" as const, points: [{ id: "p1", severity: "blocking" as const, text: "No test." }, { id: "p2", severity: "note" as const, text: "Naming." }], model };
  const clean = { verdict: "ok" as const, points: [], model };
  it("counts the blocking points of a check that judged the plan shown", () => {
    expect(standingBlockingPoints({ status: "done", critiques: [blocking], revisions: 0 })).toBe(1);
    // Revised once, and the second check judged the revised plan: its points are the ones that stand.
    expect(standingBlockingPoints({ status: "done", critiques: [blocking, blocking], revisions: 1 })).toBe(1);
    expect(standingBlockingPoints({ status: "done", critiques: [blocking, clean], revisions: 1 })).toBe(0);
    // The plan could not be revised for them (a limit): it is shown as it was, so they still stand.
    expect(standingBlockingPoints({ status: "done", critiques: [blocking], revisions: 0, notRevised: true, limit: "planning" })).toBe(1);
    expect(standingBlockingPoints(undefined)).toBe(0);
  });
  it("counts none when the plan was revised for them and the revised plan was not checked again", () => {
    expect(standingBlockingPoints({ status: "stopped_at_limit", limit: "other", critiques: [blocking], revisions: 1 })).toBe(0);
    expect(standingBlockingPoints({ status: "done", critiques: [blocking], revisions: 1 })).toBe(0);
  });
});
