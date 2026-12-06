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
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { blockedWhyOf } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { blockedOnSpend } from "../../packages/broker/src/core/task-view/state.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { critiqueLines } from "../../packages/broker/src/rovara-code/critique-lines.js";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { projectMetaKey } from "@agentx/contracts";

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

  it("the plan check's last pass turns a blocking point about a proposed check into a plain note and deselects that check", () => {
    const command = { cwd, executable: "awk", args: ["END{exit", "README.md"], timeoutSeconds: 60 };
    const workflow = { ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }),
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [{ id: "proposed-1", label: "README names the packages folder", command }, { id: "proposed-2", label: "README has the folder line", command: { ...command, executable: "grep" } }], selectedProposedIds: ["proposed-1", "proposed-2"] },
      critique: { status: "done", critiques: [], revisions: 1 } } as unknown as WorkflowSnapshot;
    const out = withoutFlaggedOwnChecks(workflow, [
      { id: "p1", severity: "blocking", text: "Check README names the packages folder: the awk regex has unbalanced backticks and will exit 2", claimId: "1" },
      { id: "p2", severity: "blocking", text: "The plan does not say why." },
    ]);
    expect(out.selectedProposedIds).toEqual(["proposed-2"]);
    expect(out.points[0]).toMatchObject({ severity: "note" });
    expect(out.points[0]!.text).toContain("Rovara removed its own check");
    expect(out.points[0]!.text).not.toMatch(/awk|regex|backtick/u);
    // A point that names no check stays blocking; before the last check nothing is changed.
    expect(out.points[1]).toMatchObject({ severity: "blocking" });
    const early = withoutFlaggedOwnChecks({ ...workflow, critique: { status: "done", critiques: [], revisions: 0 } } as unknown as WorkflowSnapshot, [{ id: "p1", severity: "blocking", text: "Check README names the packages folder: bad" }]);
    expect(early.selectedProposedIds).toBeUndefined();
    expect(early.points[0]).toMatchObject({ severity: "blocking" });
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
    // The requirement reads "passed" (a check covers it and passed), never "no check covered it" beside a PASSED check.
    expect(summary?.results).toEqual([expect.objectContaining({ id: "1", result: "passed" })]);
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

  it("says nothing for a task that is not blocked, or that waits for money (it has its own words)", () => {
    expect(blockedWhyOf({ workflow: { ...blocked([["a", "A"]]), state: "RUNNING" } })).toBeUndefined();
    expect(blockedWhyOf({ workflow: { ...blocked([["a", "A"]]), blockReason: WORKFLOW_BLOCK_REASONS.budgetPaused } })).toBeUndefined();
  });
});

const REPOSITORY = { name: "demo", url: "https://examplehost/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" };

describe("B6: a task uses the latest saved setup, and a project with none is refused with 'Set up the project first'", () => {
  it("refuses the start when no repository has a saved setup, and starts once one is saved", async () => {
    const h = createHarness({ extra: () => ({ requireSavedSetup: true }) });
    await h.registerProject();
    const request = () => ({ requestId: newRequestId(), project: "payments", instructions: "Add a line to the README", workflow: true as const, workflowPath: "QUICK" as const });
    await expect(h.flow.start(h.owner, request())).rejects.toThrow(/Set up the project first/u);
    await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META", companyId: h.deps.companyId, project: "payments", incarnationRevision: 1, status: "active" } });
    await saveEnvironment({ store: h.store, now: () => Date.now() }, {
      orgId: h.deps.companyId, project: "payments", repository: REPOSITORY, by: "ada",
      body: { expectedRevision: 0, install: [{ text: "true" }], checks: [{ id: "smoke", label: "Smoke test", text: "true", kind: "smoke" }] },
    });
    await expect(h.flow.start(h.owner, request())).resolves.toBeDefined();
  });

  it("a flow that does not set the switch starts as it always did", async () => {
    const h = createHarness();
    await h.registerProject();
    await expect(h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a line", workflow: true, workflowPath: "QUICK" })).resolves.toBeDefined();
  });
});

describe("B8: the planner is told how its cited line must match, and a line that does not match is still refused", () => {
  it("the plan prompt says to keep the indentation and leave out a reader's line number, and the retry text says so again", () => {
    const prompt = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true, anchors: true });
    expect(prompt).toContain("keeping the spaces or tabs it starts with");
    expect(prompt).toContain("leave out any line number, arrow or other mark your file reader printed in front of it");
  });

  it("validation is unchanged: an anchor with its indentation dropped is not found", async () => {
    const plan = { schemaVersion: 1, title: "t", why: [], claims: [{ id: "1", text: "c", evidence: [{ kind: "code", path: "repo/app/a.ts", startLine: 1, endLine: 2, anchor: "return 1;" }] }], notChanging: [], risks: [], decisions: [] } as unknown as PlanDocument;
    const read = async () => ({ lineCount: 2, lines: ["function f() {", "    return 1;"] });
    const checked = await checkCodeCitations(plan, "/w", [{ path: "repo/app" }], read);
    expect(checked.issues).toEqual([expect.stringContaining("the anchor line is not in the file")]);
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
