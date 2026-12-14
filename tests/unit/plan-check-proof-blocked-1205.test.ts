// G1205 beta fixes, one test per item, each reproducing the beta case: Rovara drops its own flagged checks (B2), the proof matches the checks that ran (B3), a Blocked task carries its reason (gaps 1 and 6), a task never starts
// on a project with no saved setup (B6), the citation retry guidance (B8), plan problems in plain words (gap 4), the header and the body agree (gap 15), and an answered task is never "Done" (the false Done).
import { describe, expect, it } from "vitest";
import {
  ANSWERED_MESSAGE_HEADER, PLAN_DOCUMENT_INFO_STRING, WORKFLOW_BLOCK_REASONS, createCandidateManifest, createWorkflowSnapshot, parsePlanDocument, redactText,
  type PlanDocument, type WorkflowCheck, type WorkflowSnapshot,
} from "@agentx/contracts";
import { checkCodeCitations } from "../../packages/worker/src/plan-citations.js";
import { coreTimeline } from "../../packages/broker/src/aws/core-task-rule-routes.js";
import { requirementProofOf, requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { planCheckPointsOf } from "../../packages/broker/src/core/decisions/plan-points.js";
import { plainPointOf } from "../../packages/broker/src/core/decisions/plain-point.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import { withoutFlaggedOwnChecks } from "../../packages/broker/src/core/plan/own-check-points.js";
import { ANSWERED_STEP, computeTaskState } from "../../packages/broker/src/core/sessions/summary.js";
import type { SessionTaskFacts } from "../../packages/broker/src/core/sessions/facts.js";
import { blockedWhyOf } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { blockedOnSpend } from "../../packages/broker/src/core/task-view/state.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { critiqueLines } from "../../packages/broker/src/rovara-code/critique-lines.js";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const NOW = "2026-12-05T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const cwd = "repo/demo";
const CODE = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);

describe("B2: Rovara drops its own flagged check before asking for approval, and says so in plain words", () => {
  const operation = (taskId: string): OperationRecord => ({
    pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
    kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
    createdAt: NOW, updatedAt: NOW, dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
  } as unknown as OperationRecord);
  // The beta check: an awk script split into several arguments.
  const awkCheck = { label: "README names the packages folder", executable: "awk", args: ["END{exit", "$0~/.packages.\\/.", "folder/?0:1}", "README.md"] };
  const grepCheck = { label: "README has the folder line", executable: "grep", args: ["-qF", "packages folder", "README.md"] };
  const raw = (checks: Array<{ label: string; executable: string; args: string[] }>) => ({ checks: checks.map((check) => ({ ...check, cwd, proves: ["1", "nc1"], expectOnBase: "fail" as const })), none_reason: null });

  it("after the one revision is spent, the flagged check is left out of the plan, a plain note says so, and the other check stays", async () => {
    const h = createHarness();
    await h.registerProject();
    const workflow = createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0", checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } });
    // The revision is already spent on this version of the plan (the task's own record).
    const task = { pk: `DEVTASK#${TASK}`, sk: "META", taskId: TASK, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", planSelfCheck: { artifactType: "plan", version: 1, used: 1 } } as unknown as TaskRecord;
    const answer = { content: planAnswer(planDocument({ claims: [{ id: "1", text: "README.md names the packages folder" }], decisions: [], notChanging: ["None"] }), { checks: raw([awkCheck, grepCheck]) }), artifact: { id: "plan", createdAt: NOW } };
    const stored = new Map<string, string>();
    const text = (body: unknown): string => (typeof body === "string" ? body : Buffer.from(body as Uint8Array).toString("utf8"));
    const result = await processPlanAnswer(h.deps, { put: async (key: string, body: unknown) => { stored.set(key, text(body)); } }, { task, workflow, operation: operation(TASK), answer });
    expect(result.kind).toBe("planned");
    if (result.kind !== "planned") return;
    expect(result.proposal?.proposed.map((check) => check.label)).toEqual(["README has the folder line"]);
    const record = [...stored.entries()].find(([key]) => key.endsWith(".quality.json"))?.[1] ?? "";
    expect(record).toContain("check-dropped");
    expect(record).toContain("Rovara removed its own check");
    // Plain words: no awk, no regular expression in the owner's note.
    const note = (JSON.parse(record) as { notes: Array<{ code: string; ownerSentence: string }> }).notes.find((entry) => entry.code === "check-dropped")!;
    expect(note.ownerSentence).not.toMatch(/awk|regex|END\{/u);
    // No stored finding still blames the dropped check, so no plan problem is counted against it.
    const findings = (JSON.parse(record) as { findings: Array<{ checkIds?: string[] }> }).findings;
    expect(findings.flatMap((finding) => finding.checkIds ?? [])).not.toContain("proposed-1");
  });

  it("the plan check's last pass turns a blocking point about a proposed check into a note and keeps a working check; only a check whose dry run was broken is left out, in plain words (G1206)", () => {
    const command = { cwd, executable: "awk", args: ["END{exit", "README.md"], timeoutSeconds: 60 };
    const workflow = { ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }),
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [{ id: "proposed-1", label: "README names the packages folder", command }, { id: "proposed-2", label: "README has the folder line", command: { ...command, executable: "grep" } }], selectedProposedIds: ["proposed-1", "proposed-2"] },
      critique: { status: "done", critiques: [], revisions: 1 } } as unknown as WorkflowSnapshot;
    const points = [
      { id: "p1", severity: "blocking" as const, text: "Check README names the packages folder: there is no build check", claimId: "1" },
      { id: "p2", severity: "blocking" as const, text: "The plan does not say why." },
    ];
    // A remark alone never removes a check: the point is a note in the critic's own words, and both checks stay selected.
    const kept = withoutFlaggedOwnChecks(workflow, points);
    expect(kept.selectedProposedIds).toBeUndefined();
    expect(kept.points[0]).toMatchObject({ severity: "note", text: points[0]!.text });
    expect(kept.points[0]!.text).not.toContain("could not be made to work");
    // A check whose own dry run was broken is left out, and the words say that true reason.
    const out = withoutFlaggedOwnChecks(workflow, points, new Set(["proposed-1"]));
    expect(out.selectedProposedIds).toEqual(["proposed-2"]);
    expect(out.points[0]).toMatchObject({ severity: "note" });
    expect(out.points[0]!.text).toContain("Rovara removed its own check");
    expect(out.points[0]!.text).toContain("it could not run on the unchanged code");
    expect(out.points[0]!.text).not.toMatch(/awk|regex|backtick/u);
    // A point that names no check stays blocking; before the last check nothing is changed.
    expect(out.points[1]).toMatchObject({ severity: "blocking" });
    const early = withoutFlaggedOwnChecks({ ...workflow, critique: { status: "done", critiques: [], revisions: 0 } } as unknown as WorkflowSnapshot, [{ id: "p1", severity: "blocking", text: "Check README names the packages folder: bad" }], new Set(["proposed-1"]));
    expect(early.selectedProposedIds).toBeUndefined();
    expect(early.points[0]).toMatchObject({ severity: "blocking" });
  });
});

describe("B2 (coverage): dropping a flagged check never leaves a requirement silently unproven", () => {
  it("a claim only the dropped check proved is said to be checked less, and the proof table shows it as not tested with its reason", async () => {
    const h = createHarness();
    await h.registerProject();
    const workflow = createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0", checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } });
    const task = { pk: `DEVTASK#${TASK}`, sk: "META", taskId: TASK, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", planSelfCheck: { artifactType: "plan", version: 1, used: 1 } } as unknown as TaskRecord;
    const awk = { label: "README names the packages folder", executable: "awk", args: ["END{exit", "$0~/.packages.\\/./", "folder/?0:1}", "README.md"], cwd, proves: ["1", "nc1"], expectOnBase: "fail" as const };
    const operation = { pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0, kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64), createdAt: NOW, updatedAt: NOW, dispatch: { kind: "task", projectRevision: 1, payload: { taskId: TASK } } } as unknown as OperationRecord;
    const answer = { content: planAnswer(planDocument({ claims: [{ id: "1", text: "README.md names the packages folder" }], decisions: [], notChanging: ["None"] }), { checks: { checks: [awk], none_reason: null } }), artifact: { id: "plan", createdAt: NOW } };
    const stored = new Map<string, string>();
    const text = (body: unknown): string => (typeof body === "string" ? body : Buffer.from(body as Uint8Array).toString("utf8"));
    const result = await processPlanAnswer(h.deps, { put: async (key: string, body: unknown) => { stored.set(key, text(body)); } }, { task, workflow, operation, answer });
    expect(result.kind).toBe("planned");
    if (result.kind !== "planned") return;
    expect(result.proposal?.proposed).toEqual([]);
    const record = JSON.parse([...stored.entries()].find(([key]) => key.endsWith(".quality.json"))?.[1] ?? "{}") as { notes: Array<{ code: string; ownerSentence: string }>; findings: Array<{ code: string }> };
    // The owner is told, in plain words, that the plan is checked less than planned, and the claim is a finding, not a silent gap.
    expect(record.notes.find((note) => note.code === "check-dropped")?.ownerSentence).toContain("Part of the plan is now checked less than planned.");
    expect(record.findings.map((finding) => finding.code)).toContain("claim-not-covered");
    // The proof table, over the plan as stored, reads the claim as not tested and gives the reason.
    const planJson = [...stored.entries()].find(([key]) => key.endsWith(".json") && !key.endsWith(".quality.json"))?.[1] ?? "";
    const plan = JSON.parse(planJson) as PlanDocument;
    const verified = ({
      ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING", candidate: CODE,
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
      verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "readiness:0", status: "PASS" }] },
    }) as unknown as WorkflowSnapshot;
    const parts = proofParts(verified, { plan, planOnly: true }, { files: [{ repository: "demo", path: "README.md", added: 1, removed: 0 }], complete: true });
    expect(parts?.table.rows.find((row) => row.claimId === "1")?.result).toBe("not_tested");
    expect(parts?.table.notTested).toEqual([expect.objectContaining({ kind: "claim", id: "1", reason: "no check or scenario names it" })]);
    expect(requirementSummaryOf(parts)?.results).toEqual([expect.objectContaining({ id: "1", result: "not_tested" })]);
  });
});

describe("B3: the proof counts the checks that ran", () => {
  const required: WorkflowCheck = { id: "required-1", label: "Project test suite", command: { cwd, executable: "npm", args: ["test"], timeoutSeconds: 60 } };
  const answerOf = (document: unknown): string => `Plan.\n\n\`\`\`${PLAN_DOCUMENT_INFO_STRING}\n${JSON.stringify(document)}\n\`\`\`\n`;

  it("a planned check that is the project's own required check is credited under the required check, so a passing run proves the claim it was planned for", () => {
    const body = { schemaVersion: 1, title: "Docs", why: [{ text: "Document it.", author: "Priya" }], claims: [{ id: "1", text: "The tests still pass" }], notChanging: ["None"], risks: ["None"], decisions: [],
      checks: { checks: [{ label: "Tests pass", cwd, executable: "npm", args: ["test"], proves: ["1"], expectOnBase: "pass" }], none_reason: null } };
    const read = parsePlanDocument(answerOf(body), { kind: "plan", checks: { repositoryPaths: [cwd], required: [required], listRequired: true } });
    expect(read.ok, read.ok ? "" : read.errors.join("; ")).toBe(true);
    if (!read.ok) return;
    expect(read.plan.checks?.proposed).toEqual([]);
    expect(read.plan.checks?.proves).toEqual({ "required-1": ["1"] });
    // The proof table reads a PASS of the required check as covering the claim: not "0 of 1 requirements proven" beside a passing check.
    const workflow = ({
      ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING", candidate: CODE,
      checkPolicy: { required: [required], optional: [], selectedOptionalIds: [], proposed: [] },
      verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "required-1", status: "PASS" }] },
    }) as unknown as WorkflowSnapshot;
    const summary = requirementSummaryOf(proofParts(workflow, { plan: read.plan, planOnly: true }, { files: [{ repository: "demo", path: "README.md", added: 1, removed: 0 }], complete: true }));
    expect(summary?.total).toBe(1);
    // Fable 1213B P0-1: "the tests still pass" is the run record's. A required check with no verified whole-suite run from Get ready and no count of tests that passed never shows it: not proven (it was "proven" by the pass alone).
    expect(summary?.results).toEqual([expect.objectContaining({ id: "1" })]);
    expect(summary?.results[0]?.result).not.toBe("proven");
  });

  it("no requirements count is sent before any check result is recorded for the code", async () => {
    const workflow = { ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING", candidate: CODE } as unknown as WorkflowSnapshot;
    const touched: string[] = [];
    const deps = new Proxy({}, { get: (_target, name) => { touched.push(String(name)); return undefined; } });
    expect(await requirementProofOf(deps as never, { taskId: TASK, workspaceId: "w" } as never, workflow)).toBeUndefined();
    expect(touched).toEqual([]);
  });
});

describe("gaps 1 and 6: a Blocked task carries the failed check, its output and the next action; a missing secret is its own reason", () => {
  const blocked = (labels: Array<[string, string]>): WorkflowSnapshot => ({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "BLOCKED", blockReason: "verification failed", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: labels.map(([id, label]) => ({ id, label, command: { cwd, executable: "true", args: [], timeoutSeconds: 60 } })), selectedProposedIds: labels.map(([id]) => id) },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: labels.map(([checkId]) => ({ checkId, status: "FAILED" })) },
  } as unknown as WorkflowSnapshot);

  it("names the failed check and the last output lines, with a secret removed, and says what to do next", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const why = blockedWhyOf({ workflow: blocked([["proposed-1", "README has the packages folder line"]]), tail: `line one\nrequest failed with token ${token}\nexpected 1 got 0` });
    expect(why?.reason).toBe('The check "README has the packages folder line" failed.');
    expect(why?.failedCheck?.name).toBe("README has the packages folder line");
    expect(why?.failedCheck?.output).toContain("expected 1 got 0");
    expect(why?.failedCheck?.output).not.toContain(token);
    expect(why?.next).toMatch(/Retry/u);
    expect(why?.actions).toContain("step.retry");
    void redactText;
  });

  it("a missing project secret is its own reason, named, never the secret's value", () => {
    const why = blockedWhyOf({ workflow: blocked([["proposed-1", "Login flow works"]]), tail: "Error: Project secret E2E_DUMMY_API_TOKEN is missing" });
    expect(why?.reason).toBe("Missing project secret E2E_DUMMY_API_TOKEN");
    expect(why?.missingSecrets).toEqual(["E2E_DUMMY_API_TOKEN"]);
    expect(why?.actions).toContain("secret.add");
    expect(why?.failedCheck?.name).toBe("Login flow works");
  });

  it("no secret value reaches `blocked`, whatever shape it has, in the output, the setup output or the stored reason", () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    // Built from parts so no secret-shaped literal sits in the source.
    const awsKey = ["AKIA", "ABCDEFGH", "IJKLMNOP"].join("");
    const apiKey = ["sk-ant-", "api03-", "x1y2z3".repeat(8)].join("");
    const bearer = ["abcdef", "1234567890", "xyz"].join("");
    const shapes = [`E2E_DUMMY_API_TOKEN=${["abc123", "def456"].join("")}`, `API_KEY: ${["hunter2", "hunter2"].join("")}`, `Authorization: Bearer ${bearer}`, `password=${["sup3r", "secret"].join("")}`, `postgres://user:${["pa55", "w0rd"].join("")}@db.example/app`, awsKey, apiKey, token];
    const values = ["abc123def456", "hunter2hunter2", bearer, "sup3rsecret", "pa55w0rd", awsKey, "x1y2z3x1y2z3", token];
    const workflow = { ...blocked([["proposed-1", "Login flow works"]]), blockReason: `check failed with ${token}` };
    for (const tail of [shapes.join("\n"), `Error: Project secret E2E_DUMMY_API_TOKEN is missing\n${shapes.join("\n")}`]) {
      const why = JSON.stringify(blockedWhyOf({ workflow, tail, setupTail: `Project secret E2E_DUMMY_API_TOKEN is missing\n${shapes.join("\n")}` }));
      for (const value of values) expect(why).not.toContain(value);
    }
    // With no failed check the stored reason is the fallback, and it is redacted too.
    const noResult = JSON.stringify(blockedWhyOf({ workflow: { ...workflow, verification: undefined } }));
    expect(noResult).not.toContain(token);
  });

  it("says nothing for a task that is not blocked, or that waits for money (it has its own words)", () => {
    expect(blockedWhyOf({ workflow: { ...blocked([["a", "A"]]), state: "RUNNING" } })).toBeUndefined();
    expect(blockedWhyOf({ workflow: { ...blocked([["a", "A"]]), blockReason: WORKFLOW_BLOCK_REASONS.budgetPaused } })).toBeUndefined();
  });
});

describe("B8: the planner is told how its cited line must match, and a line that does not match is still refused", () => {
  it("the plan prompt says to keep the indentation and leave out a reader's line number, and the retry text says so again", () => {
    const prompt = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true, anchors: true });
    expect(prompt).toContain("keeping the spaces or tabs it starts with");
    expect(prompt).toContain("leave out any line number, arrow or other mark your file reader printed in front of it");
  });

  it("G1206: an anchor with its indentation dropped is the same line (white space is not what the check protects against); words that are not the whole line are still not found", async () => {
    const plan = { schemaVersion: 1, title: "t", why: [], claims: [{ id: "1", text: "c", evidence: [{ kind: "code", path: "repo/app/a.ts", startLine: 1, endLine: 2, anchor: "return 1;" }] }], notChanging: [], risks: [], decisions: [] } as unknown as PlanDocument;
    const read = async () => ({ lineCount: 2, lines: ["function f() {", "    return 1;"] });
    const checked = await checkCodeCitations(plan, "/w", [{ path: "repo/app" }], read);
    expect(checked.issues).toEqual([]);
    const part = { ...plan, claims: [{ id: "1", text: "c", evidence: [{ kind: "code", path: "repo/app/a.ts", startLine: 1, endLine: 2, anchor: "return" }] }] } as unknown as PlanDocument;
    expect((await checkCodeCitations(part, "/w", [{ path: "repo/app" }], read)).issues).toEqual([expect.stringContaining("the anchor line is not in the file")]);
  });
});

describe("B8 (real beta misses): the retry names the file's own line the anchor came from; the matching is loosened only for white space and quote style", () => {
  const planWith = (path: string, anchor: string, startLine = 1, endLine = 2): PlanDocument => ({ schemaVersion: 1, title: "t", why: [], claims: [{ id: "1", text: "c", evidence: [{ kind: "code", path, startLine, endLine, anchor }] }], notChanging: [], risks: [], decisions: [] } as unknown as PlanDocument);
  const issuesOf = async (path: string, anchor: string, lines: string[], range: [number, number] = [1, 2]): Promise<string[]> =>
    (await checkCodeCitations(planWith(path, anchor, range[0], range[1]), "/w", [{ path: "repo/app" }], async () => ({ lineCount: lines.length, lines }))).issues;

  it("indentation dropped (the known-failing test file): G1206, it is the same line now, so there is no issue to retry; the same words with a character changed still raise it", async () => {
    const lines = ["def test_known_broken():", "    # INTENTIONALLY BROKEN: this test always fails."];
    expect(await issuesOf("repo/app/tests/test_calc.py", "# INTENTIONALLY BROKEN: this test always fails.", lines)).toEqual([]);
    const issues = await issuesOf("repo/app/tests/test_calc.py", "# INTENTIONALLY BROKEN: this test always fails", lines);
    expect(issues).toHaveLength(1);
  });

  it("one sentence out of a longer line (the ci-gated README): the retry gives the whole line to copy", async () => {
    const whole = "A small Node project with a test. `.github/workflows/ci.yml` runs the tests on pull requests and on pushes to main. Branch protection on main requires the `test` status check and 1 approving review.";
    const issues = await issuesOf("repo/app/README.md", "Branch protection on main requires the `test` status check and 1 approving review.", ["# e2e-ci-gated", "", "Rovara test fixture.", "", whole], [5, 5]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain(`Line 5 of the file is "${whole}" with no spaces or tabs before it`);
  });

  it("an ending dropped or added (a package.json line with its comma): the retry gives the line as the file holds it", async () => {
    const issues = await issuesOf("repo/app/package.json", '"scripts": { "test": "vitest run" },', ["{", '  "scripts": { "test": "vitest run" }', "}"], [2, 2]);
    expect(issues[0]).toContain(`Line 2 of the file is "${'"scripts": { "test": "vitest run" }'}"`);
    expect(issues[0]).toContain("with 2 spaces before it");
  });

  it("a line longer than an anchor can be is not offered to copy; a secret in the line is not repeated; a line with no likeness adds nothing", async () => {
    const long = `${"word ".repeat(80)}tail`;
    expect((await issuesOf("repo/app/a.md", "word word", [long], [1, 1]))[0]).toContain("longer than 300 characters");
    const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    const leaked = (await issuesOf("repo/app/a.env", "TOKEN", [`TOKEN=${secret}`], [1, 1]))[0]!;
    expect(leaked).not.toContain(secret);
    const none = (await issuesOf("repo/app/a.md", "nothing like it anywhere", ["alpha", "beta"]))[0]!;
    expect(none).toBe("evidence 1#1 repo/app/a.md: the anchor line is not in the file; copy one exact line from the lines you cite.");
  });

  it("an exact line still matches; G1206: the unindented anchor is the same line, and an anchor that is only part of the line is still refused", async () => {
    expect(await issuesOf("repo/app/a.py", "    return 1", ["def f():", "    return 1"])).toEqual([]);
    expect(await issuesOf("repo/app/a.py", "return 1", ["def f():", "    return 1"])).toEqual([]);
    expect(await issuesOf("repo/app/a.py", "return", ["def f():", "    return 1"])).toHaveLength(1);
  });
});

describe("gap 4: a plan problem is in plain words, and the technical sentence is behind Details", () => {
  const technical = "Check README names the packages folder: the awk regex has unbalanced backticks, so the shell will exit 2";

  it("a point about a command's syntax is one plain sentence naming the check, with the original under details", () => {
    const point = plainPointOf(technical);
    expect(point.text).toBe('Rovara\'s check "README names the packages folder" may not work as written.');
    expect(point.details).toContain("awk regex");
    // A plain point is unchanged and has no details.
    expect(plainPointOf("The plan does not say why.")).toEqual({ text: "The plan does not say why." });
  });

  it("the plan card's points carry details and the card reader accepts it; the lines under the plan say the plain words", () => {
    const critique = { status: "done" as const, critiques: [{ verdict: "revise" as const, points: [{ id: "p1", severity: "blocking" as const, text: technical, claimId: "1" }], model: { provider: "anthropic", modelId: "m", company: "anthropic" as const } }], revisions: 0 };
    const plan = { claims: [{ id: "1", text: "README names the packages folder" }] } as unknown as PlanDocument;
    const points = planCheckPointsOf(critique, plan);
    expect(points[0]!.text).not.toMatch(/awk|regex|backtick/u);
    expect(points[0]!.details).toContain("awk regex");
    expect(critiqueLines(critique, "payments").join("\n")).not.toMatch(/awk|regex|backtick/u);
  });
});

describe("gap 15: the header status and the body agree", () => {
  const facts = (workflow: SessionTaskFacts["workflow"]): SessionTaskFacts => ({ companyId: "company-a", taskId: TASK, project: "payments", ownerDeveloperId: "a".repeat(64), runStatus: "RUNNING", workflow, step: "Checking", updatedAt: NOW });

  it("a step blocked on spending is Stopped in the body, so the header reads paused, never 'needs a person'", () => {
    const spent = { stage: "IMPLEMENT", state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.budgetPaused };
    expect(blockedOnSpend({ state: "BLOCKED", blockReason: WORKFLOW_BLOCK_REASONS.budgetPaused })).toBe(true);
    expect(computeTaskState(facts(spent), 0, undefined, Date.parse(NOW)).summary).toMatchObject({ status: "paused", workflowBlocked: true });
    // An ordinary block still needs a person, in both places.
    expect(computeTaskState(facts({ stage: "IMPLEMENT", state: "BLOCKED", blockReason: "something broke" }), 0, undefined, Date.parse(NOW)).summary).toMatchObject({ status: "needs_person" });
  });
});

describe("the false Done: a task Rovara answered without changing code is Answered, never Done or Finished", () => {
  const answered = { stage: "CLOSED", state: "COMPLETE", outcome: "ANSWERED" } as const;

  it("the session summary is its own state: succeeded for older readers, answered for new ones, and its step is not 'Finished'", () => {
    const state = computeTaskState({ companyId: "company-a", taskId: TASK, project: "payments", ownerDeveloperId: "a".repeat(64), runStatus: "SUCCEEDED", workflow: answered, updatedAt: NOW }, 0, undefined, Date.parse(NOW));
    expect(state.summary.answered).toBe(true);
    expect(state.summary.step).toBe(ANSWERED_STEP);
    expect(state.summary.step).not.toMatch(/finish|done/iu);
    // A merged task is not "answered".
    const merged = computeTaskState({ companyId: "company-a", taskId: TASK, project: "payments", ownerDeveloperId: "a".repeat(64), runStatus: "SUCCEEDED", workflow: { stage: "MERGED", state: "COMPLETE" }, updatedAt: NOW }, 0, undefined, Date.parse(NOW));
    expect(merged.summary.answered).toBeUndefined();
  });

  it("Activity carries the answer text", async () => {
    const workflow = { ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "CLOSED", state: "COMPLETE", outcome: "ANSWERED", updatedAt: NOW,
      intent: { rounds: 1, pathFrom: "understand", answers: [], assessment: { kind: "answer", restatement: "Is the README already updated?", answer: "The README already ends with that line, so nothing needs to change.", sources: [] } } } as unknown as WorkflowSnapshot;
    const store = { query: async () => ({ items: [] }) } as never;
    const events = await coreTimeline(store, "company-a", { taskId: TASK, workflow } as never, 50);
    const text = events.map((event) => event.text).join("\n");
    expect(text).toContain(ANSWERED_MESSAGE_HEADER);
    expect(text).toContain("The README already ends with that line");
  });
});
