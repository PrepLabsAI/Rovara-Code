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
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeCodeHost } from "../../packages/broker/src/plugins/fake/code-host.js";
import { FakeHostModel } from "../../packages/broker/src/plugins/fake/model.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";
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

const REPOSITORY = { name: "demo", url: "https://examplehost/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" };

const HOST_URL = "https://examplehost.test/acme/app";
const REPO_WITH_SETUP_FILES: Record<string, string> = { "README.md": "readme", "package.json": "{}", "pnpm-lock.yaml": "lock" };
const REPO_WITHOUT: Record<string, string> = { "README.md": "readme", "docs/guide.md": "guide" };

/** A harness for the deployed engine's rule: a project at a fake code host that holds `files` at its head, with the saved-setup rule on. */
async function blindWorld(files: Record<string, string>, options: { hostDown?: boolean } = {}) {
  const h = createHarness({ extra: () => ({ requireSavedSetup: true }) });
  await h.registerProject({ ...definition, name: "payments", repositories: [{ ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" } }] });
  const host = new FakeCodeHost(new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: files }));
  if (options.hostDown === true) host.setupFileVersions = async () => { throw new Error("host is down"); };
  const registry = createAdapterRegistry();
  registry.register("code-host", "fake", host);
  h.deps.codeHosts = registry;
  const request = () => ({ requestId: newRequestId(), project: "payments", instructions: "Add a line to the README", workflow: true as const, workflowPath: "QUICK" as const });
  return { h, request };
}

describe("B6: a task uses the latest saved setup, and a project with none (and something to install) is refused with 'Set up the project first'", () => {
  it("refuses the start when no repository has a saved setup and a repository holds setup files, and starts once one is saved", async () => {
    const { h, request } = await blindWorld(REPO_WITH_SETUP_FILES);
    await expect(h.flow.start(h.owner, request())).rejects.toThrow(/Set up the project first/u);
    await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META", companyId: h.deps.companyId, project: "payments", incarnationRevision: 1, status: "active" } });
    await saveEnvironment({ store: h.store, now: () => Date.now() }, {
      orgId: h.deps.companyId, project: "payments", repository: { ...REPOSITORY, url: HOST_URL }, by: "ada",
      body: { expectedRevision: 0, install: [{ text: "true" }], checks: [{ id: "smoke", label: "Smoke test", text: "true", kind: "smoke" }] },
    });
    await expect(h.flow.start(h.owner, request())).resolves.toBeDefined();
  });

  it("a repository with nothing to install (no setup file at its head) starts as it always did: it is never blocked", async () => {
    const { h, request } = await blindWorld(REPO_WITHOUT);
    await expect(h.flow.start(h.owner, request())).resolves.toBeDefined();
  });

  it("a code host that cannot be asked never blocks the start", async () => {
    const { h, request } = await blindWorld(REPO_WITH_SETUP_FILES, { hostDown: true });
    await expect(h.flow.start(h.owner, request())).resolves.toBeDefined();
  });

  it("the rule is asked before the queue: a person at their limit is refused at once, not left to wait in line and then be refused", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 }, extra: () => ({ requireSavedSetup: true }) });
    const repository = { ...definition.repositories[0]!, url: HOST_URL, host: { kind: "fake" as const } };
    await h.registerProject({ ...definition, name: "payments", repositories: [repository] });
    await h.registerProject({ ...definition, name: "other", repositories: [repository] });
    const host = new FakeCodeHost(new FakeHostModel({ url: HOST_URL, id: "1", fullName: "acme/app", initialFiles: REPO_WITH_SETUP_FILES }));
    const registry = createAdapterRegistry();
    registry.register("code-host", "fake", host);
    h.deps.codeHosts = registry;
    await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META", companyId: h.deps.companyId, project: "payments", incarnationRevision: 1, status: "active" } });
    await saveEnvironment({ store: h.store, now: () => Date.now() }, { orgId: h.deps.companyId, project: "payments", repository: { ...REPOSITORY, url: HOST_URL }, by: "ada", body: { expectedRevision: 0, install: [{ text: "true" }], checks: [{ id: "smoke", label: "Smoke test", text: "true", kind: "smoke" }] } });
    const ask = (project: string) => ({ requestId: newRequestId(), project, instructions: "Add a line to the README", workflow: true as const, workflowPath: "QUICK" as const });
    expect((await h.flow.start(h.owner, ask("payments"))).queued).toBeUndefined();
    // The one place is taken: a project with a saved setup waits in line (the control), while one without is still refused for the missing setup, and writes no waiting task.
    expect((await h.flow.start(h.owner, ask("payments"))).queued).toBeDefined();
    await expect(h.flow.start(h.owner, ask("other"))).rejects.toThrow(/Set up the project first/u);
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

describe("B8 (real beta misses): the retry names the file's own line the anchor came from, and the matching is not loosened", () => {
  const planWith = (path: string, anchor: string, startLine = 1, endLine = 2): PlanDocument => ({ schemaVersion: 1, title: "t", why: [], claims: [{ id: "1", text: "c", evidence: [{ kind: "code", path, startLine, endLine, anchor }] }], notChanging: [], risks: [], decisions: [] } as unknown as PlanDocument);
  const issuesOf = async (path: string, anchor: string, lines: string[], range: [number, number] = [1, 2]): Promise<string[]> =>
    (await checkCodeCitations(planWith(path, anchor, range[0], range[1]), "/w", [{ path: "repo/app" }], async () => ({ lineCount: lines.length, lines }))).issues;

  it("indentation dropped (the known-failing test file): the retry says the line and how many spaces come before it, and the issue is still raised", async () => {
    const issues = await issuesOf("repo/app/tests/test_calc.py", "# INTENTIONALLY BROKEN: this test always fails.", ["def test_known_broken():", "    # INTENTIONALLY BROKEN: this test always fails."]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('Line 2 of the file is "# INTENTIONALLY BROKEN: this test always fails." with 4 spaces before it');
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

  it("an exact line still matches, and the unindented anchor is still refused (nothing loosened)", async () => {
    expect(await issuesOf("repo/app/a.py", "    return 1", ["def f():", "    return 1"])).toEqual([]);
    expect(await issuesOf("repo/app/a.py", "return 1", ["def f():", "    return 1"])).toHaveLength(1);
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
