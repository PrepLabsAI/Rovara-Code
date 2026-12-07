// G1206 beta smoke (a truncateText helper in a pnpm workspace, planned by a model that wrote too many checks). Three fixes, each reproduced:
//  1. A revision never loses a good check list: the revision and quality prompts state the cap of 8 and that one run can prove many claims; a revision whose checks are unreadable keeps the last readable list; a list over the cap keeps its first 8.
//  2. A task with no selected check and no replayable builder command runs the test command the repository scan detected (scoped to the plan's package), recorded as a check of the task.
//  3. A review block lists the blocking findings and the three moves that work; a restated finding counts once.
import { describe, expect, it } from "vitest";
import {
  DETECTED_CHECKS_FEATURE, PROPOSED_CHECKS_LIMIT_ADVICE, WORKFLOW_PROPOSED_CHECKS_MAX, WORKFLOW_PROPOSED_CHECKS_UNREADABLE, createCandidateManifest, createWorkflowSnapshot, extractProposedChecks, parseCommandLine, parseWorkflowReviewerResponse,
  findingIsRisk, findingRestatementKey, withoutRestatedFindings, type WorkflowSnapshot,
} from "@agentx/contracts";
import { TaskBlockedWireSchema } from "@preplabsai/rovara-code-api";
import { planChecks } from "../../packages/worker/src/verification/checks.js";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import { planRevisionPrompt, planRevisionChecks } from "../../packages/broker/src/developer/plan-self-check.js";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { blockedWhyOf } from "../../packages/broker/src/core/task-view/blocked-why.js";
import { scopedTestLines, wantsDetectedChecks, withRecordedDetectedChecks, detectedChecksOf } from "../../packages/broker/src/core/build-step/detected-checks.js";
import { excusableProposedIds, verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const NOW = "2026-12-06T12:00:00.000Z";
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const cwd = "repo/demo";
const CODE = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const proposed = (count: number, proves: string[] = ["1"]) => Array.from({ length: count }, (_unused, index) => ({ label: `README has line ${String(index + 1)}`, cwd, executable: "grep", args: ["-qF", `line ${String(index + 1)}`, "README.md"], proves, expectOnBase: "fail" as const }));
const claims = [{ id: "1", text: "README.md has line one" }, { id: "2", text: "README.md has line two" }];

const operation = (): OperationRecord => ({
  pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
  kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
  createdAt: NOW, updatedAt: NOW, dispatch: { kind: "task", projectRevision: 1, payload: { taskId: TASK } },
} as unknown as OperationRecord);

async function run(answerChecks: unknown, planSelfCheck?: unknown) {
  const h = createHarness();
  await h.registerProject();
  const workflow = createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0", checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } });
  const task = { pk: `DEVTASK#${TASK}`, sk: "META", taskId: TASK, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", ...(planSelfCheck === undefined ? {} : { planSelfCheck }) } as unknown as TaskRecord;
  const answer = { content: planAnswer(planDocument({ claims, decisions: [], notChanging: ["None"] }), { checks: answerChecks as never }), artifact: { id: "plan", createdAt: NOW } };
  const stored = new Map<string, string>();
  const text = (body: unknown): string => (typeof body === "string" ? body : Buffer.from(body as Uint8Array).toString("utf8"));
  const result = await processPlanAnswer(h.deps, { put: async (key: string, body: unknown) => { stored.set(key, text(body)); } }, { task, workflow, operation: operation(), answer });
  const record = JSON.parse([...stored.entries()].find(([key]) => key.endsWith(".quality.json"))?.[1] ?? "{}") as { notes: Array<{ code: string; ownerSentence: string }>; findings: Array<{ code: string }> };
  return { result, record };
}

describe("fix 1: a revision never loses a good check list", () => {
  it("the revision prompt and the quality list state the cap of 8 and that one run proves many claims", () => {
    expect(PROPOSED_CHECKS_LIMIT_ADVICE).toContain(`at most ${String(WORKFLOW_PROPOSED_CHECKS_MAX)} checks`);
    expect(PROPOSED_CHECKS_LIMIT_ADVICE).toContain("`proves`");
    expect(WORKFLOW_PROPOSED_CHECKS_MAX).toBe(8);
    expect(planRevisionPrompt([])).toContain(PROPOSED_CHECKS_LIMIT_ADVICE);
    expect(planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true })).toContain(PROPOSED_CHECKS_LIMIT_ADVICE);
  });

  it("replay: the first plan's 3 valid checks are accepted and sent back for an uncovered claim; the 10-check revision keeps its first 8 and says so, and claims of the cut checks stay uncovered", async () => {
    const first = await run({ checks: proposed(3), none_reason: null });
    // The first plan: its 3 checks read, claim 2 is proved by none, so the plan goes back once, carrying the readable checks.
    expect(first.result.kind).toBe("plan_again");
    if (first.result.kind !== "plan_again") return;
    expect(first.result.prompt).toContain(PROPOSED_CHECKS_LIMIT_ADVICE);
    expect(first.result.selfCheck.lastReadable?.proposed.map((check) => check.id)).toEqual(["proposed-1", "proposed-2", "proposed-3"]);
    // The revision: 10 checks, the last two prove claim 2. Over the cap of 8.
    const revised = await run({ checks: [...proposed(8), ...proposed(2, ["2"]).map((check, index) => ({ ...check, label: `Extra ${String(index)}`, args: ["-qF", `extra ${String(index)}`, "README.md"] }))], none_reason: null }, first.result.selfCheck);
    expect(revised.result.kind).toBe("planned");
    if (revised.result.kind !== "planned") return;
    expect(revised.result.proposal?.proposed).toHaveLength(8);
    expect(revised.result.proposal?.proposalNote).toBeUndefined();
    const cut = revised.record.notes.find((note) => note.code === "checks-cut");
    expect(cut?.ownerSentence).toBe("The plan listed 10 checks and Rovara runs at most 8, so it kept the first 8. A claim only the others proved is not covered.");
    // Claim 2 was proved only by the cut checks: it is a finding, not a silent gap.
    expect(revised.record.findings.map((finding) => finding.code)).toContain("claim-not-covered");
  });

  it("replay: a revision whose checks cannot be read keeps the 3 checks of the plan it replaced, with a plain note", async () => {
    const first = await run({ checks: proposed(3), none_reason: null });
    if (first.result.kind !== "plan_again") throw new Error("the first plan should be sent back");
    // The revision's checks name a folder outside every repository: unreadable as a whole.
    const unreadable = await run({ checks: [{ ...proposed(1)[0]!, cwd: "/elsewhere" }], none_reason: null }, first.result.selfCheck);
    expect(unreadable.result.kind).toBe("planned");
    if (unreadable.result.kind !== "planned") return;
    expect(unreadable.result.proposal?.proposed.map((check) => check.label)).toEqual(["README has line 1", "README has line 2", "README has line 3"]);
    expect(unreadable.result.proposal?.proposalNote).toBeUndefined();
    const kept = unreadable.record.notes.find((note) => note.code === "checks-kept");
    expect(kept?.ownerSentence).toBe("Rovara could not read the checks in the revised plan, so it kept the 3 checks from the version before.");
    // What the kept checks prove is limited to claims the revised plan still has.
    expect(planRevisionChecks(first.result.selfCheck, "plan", 1)?.proves["proposed-1"]).toEqual(["1"]);
  });

  it("the earlier list comes back only for an unreadable revision of the SAME version: another version's list, a first answer, or a readable revision never takes it", async () => {
    const first = await run({ checks: proposed(3), none_reason: null });
    if (first.result.kind !== "plan_again") throw new Error("the first plan should be sent back");
    const bad = { checks: [{ ...proposed(1)[0]!, cwd: "/elsewhere" }], none_reason: null };
    // Nothing came back: the plan holds no kept check (it is sent back for its unreadable checks, carrying no list, or planned with none) and no "kept" note is written.
    const nothingKept = (got: Awaited<ReturnType<typeof run>>) => {
      if (got.result.kind === "plan_again") expect(planRevisionChecks(got.result.selfCheck, "plan", 1)).toBeUndefined();
      else if (got.result.kind === "planned") expect(got.result.proposal).toMatchObject({ proposed: [], proposalNote: WORKFLOW_PROPOSED_CHECKS_UNREADABLE });
      else throw new Error(`unexpected ${got.result.kind}`);
      expect((got.record.notes ?? []).some((note) => note.code === "checks-kept")).toBe(false);
    };
    // The list was kept for version 1; the plan being written is version 2 (a later plan of the same task): nothing comes back.
    nothingKept(await run(bad, { ...(first.result.selfCheck as object), version: 2 }));
    // Not a revision (no revision used yet), although the record holds a list for this version: nothing comes back.
    nothingKept(await run(bad, { ...(first.result.selfCheck as object), used: 0 }));
    // A revision whose own checks read (here one check) keeps its own, never the earlier three.
    const readable = await run({ checks: proposed(1, ["1", "2"]), none_reason: null }, first.result.selfCheck);
    if (readable.result.kind !== "planned") throw new Error("expected a plan");
    expect(readable.result.proposal?.proposed).toHaveLength(1);
    expect(readable.record.notes.some((note) => note.code === "checks-kept")).toBe(false);
  });

  it("without an earlier list (the first answer, or a record from before) unreadable checks stay unreadable, as before", async () => {
    const lone = await run({ checks: [{ ...proposed(1)[0]!, cwd: "/elsewhere" }], none_reason: null }, { artifactType: "plan", version: 1, used: 1 });
    expect(lone.result.kind).toBe("planned");
    if (lone.result.kind !== "planned") return;
    expect(lone.result.proposal).toMatchObject({ proposed: [], proposalNote: WORKFLOW_PROPOSED_CHECKS_UNREADABLE });
  });

  it("extractProposedChecks: over the cap keeps the first valid checks; a list with a bad entry, or a list without proves, is still all or nothing", () => {
    const input = { repositoryPaths: [cwd], required: [], allowProves: true as const, claimIds: new Set(["1", "2"]) };
    const cut = extractProposedChecks({ checks: proposed(10) }, input);
    expect(cut.proposed.map((check) => check.id)).toEqual(Array.from({ length: 8 }, (_unused, index) => `proposed-${String(index + 1)}`));
    expect(cut.checksCutFrom).toBe(10);
    expect(Object.keys(cut.proves)).toHaveLength(8);
    expect(extractProposedChecks({ checks: proposed(8) }, input).checksCutFrom).toBeUndefined();
    expect(extractProposedChecks({ checks: [...proposed(9), { ...proposed(1)[0]!, cwd: "/elsewhere" }] }, input).proposalNote).toBe(WORKFLOW_PROPOSED_CHECKS_UNREADABLE);
    expect(extractProposedChecks({ checks: proposed(10).map((check) => ({ label: check.label, cwd: check.cwd, executable: check.executable, args: check.args })) }, { repositoryPaths: [cwd], required: [] }).proposalNote).toBe(WORKFLOW_PROPOSED_CHECKS_UNREADABLE);
    // The checks of a list over a hard bound (64) are never read.
    expect(extractProposedChecks({ checks: proposed(65) }, input).proposalNote).toBe(WORKFLOW_PROPOSED_CHECKS_UNREADABLE);
  });
});

describe("fix 2: the detected test command runs when no check is selected and the builder ran none Rovara can replay", () => {
  const detected = [parseCommandLine("cd packages/core && pnpm test", cwd, 600)];
  const noRecorded = { firstRuns: () => [] };

  it("planChecks prefers readiness, then the builder's replayable commands, then the detected commands (as project checks), then none", () => {
    expect(planChecks(undefined, noRecorded, undefined, undefined).source).toBe("none");
    expect(planChecks([], noRecorded, undefined, []).source).toBe("none");
    const fallback = planChecks([], noRecorded, undefined, detected);
    expect(fallback).toMatchObject({ source: "project", readiness: detected, projectBefore: ["unknown"] });
    const selected = [{ cwd, executable: "npm", args: ["test"], timeoutSeconds: 60 }];
    expect(planChecks(selected, noRecorded, undefined, detected)).toMatchObject({ source: "project", readiness: selected });
    const builder = { firstRuns: () => [{ replay: "npm test", afterFirstEdit: false, exitCode: 0 }] } as never;
    expect(planChecks([], builder, undefined, detected).source).toBe("agent_commands");
  });

  it("scopes to the package the plan changes when the scan knows it, else the top-level test line, never a package the plan does not touch", () => {
    const scanned = [
      { text: "pnpm test", kind: "test" }, { text: "cd packages/core && pnpm test", kind: "test" }, { text: "cd packages/web && pnpm test", kind: "test" }, { text: "pnpm lint", kind: "lint" },
    ];
    expect(scopedTestLines(scanned, ["packages/core/src/truncate.ts", "packages/core/test/truncate.test.ts"], "repo/demo")).toEqual(["cd packages/core && pnpm test"]);
    expect(scopedTestLines(scanned, ["repo/demo/packages/web/a.ts"], "repo/demo")).toEqual(["cd packages/web && pnpm test"]);
    expect(scopedTestLines(scanned, ["README.md"], "repo/demo")).toEqual(["pnpm test"]);
    expect(scopedTestLines(scanned, [], "repo/demo")).toEqual(["pnpm test"]);
    // A package-only scan with no top-level line, and a change outside every package: nothing is run.
    expect(scopedTestLines([{ text: "cd packages/web && pnpm test", kind: "test" }], ["README.md"], "repo/demo")).toEqual([]);
  });

  const reviewOnly = (overrides: Partial<WorkflowSnapshot["checkPolicy"]> = {}): WorkflowSnapshot => ({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "IMPLEMENT", state: "RUNNING",
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [], proposalNote: WORKFLOW_PROPOSED_CHECKS_UNREADABLE, ...overrides },
  } as unknown as WorkflowSnapshot);

  it("only a task with no selected check, no proposal and no plan statement that none applies wants them", () => {
    expect(wantsDetectedChecks(reviewOnly())).toBe(true);
    expect(wantsDetectedChecks(reviewOnly({ noneReason: "Only the README changes" }))).toBe(false);
    expect(wantsDetectedChecks(reviewOnly({ required: [{ id: "required-1", label: "Tests", command: { cwd, executable: "npm", args: ["test"], timeoutSeconds: 60 } }] }))).toBe(false);
    expect(wantsDetectedChecks({ ...reviewOnly(), e2e: { required: true } } as unknown as WorkflowSnapshot)).toBe(false);
  });

  it("a report of project checks for such a task records the detected commands in its check policy; the report's entries then read as their results, and a failure already on the base reads 'already failing'", () => {
    const payload = { detectedChecks: detected };
    const entry = (after: "passed" | "failed", before: "passed" | "failed") => ({ id: "readiness:0", label: "x", source: "project" as const, before, after, class: after === "passed" ? "passing" : before === "failed" ? "already_failing" : "regression", output: "", durationMs: 1 });
    const recorded = withRecordedDetectedChecks(reviewOnly(), payload, { source: "project", checks: [entry("failed", "failed")] });
    const policy = recorded.checkPolicy!;
    expect(policy.proposed).toEqual([expect.objectContaining({ id: "detected-1", kind: "test", label: "Detected test: cd packages/core && pnpm test" })]);
    expect(detectedChecksOf(payload)?.[0]?.command).toEqual(detected[0]);
    // The check ran on the unchanged code too and failed there: reads "already failing" (a test-suite run the plan made no prediction for).
    const results = verificationResultsOf(policy.proposed, [entry("failed", "failed") as never], new Set(["detected-1"]), excusableProposedIds(policy.proposed, undefined));
    expect(results).toEqual([expect.objectContaining({ checkId: "detected-1", status: "FAILED", alreadyFailing: true })]);
    // Nothing is recorded when the worker ran no project check (the builder's own commands, or none), when the build was sent none, or when the report holds more than was sent.
    expect(withRecordedDetectedChecks(reviewOnly(), payload, { source: "agent_commands", checks: [{ id: "agent:0" }] }).checkPolicy?.proposed).toEqual([]);
    expect(withRecordedDetectedChecks(reviewOnly(), {}, { source: "project", checks: [{ id: "readiness:0" }] }).checkPolicy?.proposed).toEqual([]);
    expect(withRecordedDetectedChecks(reviewOnly(), payload, { source: "project", checks: [{ id: "readiness:0" }, { id: "readiness:1" }] }).checkPolicy?.proposed).toEqual([]);
  });

  it("the worker lists the feature, and the contracts know it", () => {
    expect(WORKER_IMPLEMENTED_FEATURES).toContain(DETECTED_CHECKS_FEATURE);
  });
});

describe("fix 3: a review block lists the blocking findings and the moves that work", () => {
  const review = (role: "CRITIC" | "SECURITY", findings: Array<Record<string, unknown>>) => ({
    operationId: "44444444-4444-4444-8444-444444444444", candidateDigest: CODE.digest, role, provider: "p", version: "1", status: "FINDINGS", findings, readOnly: true as const, recordedAt: NOW,
  });
  const blocked = (reviews: unknown[], extra: Record<string, unknown> = {}): WorkflowSnapshot => ({
    ...createWorkflowSnapshot({ taskId: TASK, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "BLOCKED", blockReason: "The code review did not pass.", candidate: CODE, reviews, ...extra,
  } as unknown as WorkflowSnapshot);
  const finding = (text: string, file?: string, line?: number) => ({ text, origin: "INTRODUCED", severity: "MEDIUM", blocking: true, ...(file === undefined ? {} : { file }), ...(line === undefined ? {} : { line }) });

  it("names the blocking findings (title and file, at most 5), counts the rest, and names the three moves", () => {
    const many = Array.from({ length: 7 }, (_unused, index) => finding(`Problem number ${String(index + 1)}`, `src/file${String(index + 1)}.ts`, index + 1));
    const why = blockedWhyOf({ workflow: blocked([review("CRITIC", many)]) });
    expect(why?.findings).toHaveLength(5);
    expect(why?.findings?.[0]).toEqual({ title: "Problem number 1", role: "code", file: "src/file1.ts", line: 1 });
    expect(why?.moreFindings).toBe(2);
    expect(why?.reason).toBe("The code review found 7 problems that block this change: Problem number 1 (src/file1.ts:1); Problem number 2 (src/file2.ts:2); Problem number 3 (src/file3.ts:3); Problem number 4 (src/file4.ts:4); Problem number 5 (src/file5.ts:5); and 2 more.");
    expect(why?.next).toBe("Accept these findings, send the change back with a note, or close the task.");
    expect(why?.actions).toEqual(["findings.accept", "task.send_back", "task.close"]);
    expect(why?.acceptBy).toBe("The task's owner or a co-owner on its People list can accept these findings.");
    expect(why?.next).not.toContain("change the plan");
    // The wire schema the website reads carries it.
    const wire = TaskBlockedWireSchema.parse(why);
    expect(wire.findings).toHaveLength(5);
    expect(wire.moreFindings).toBe(2);
  });

  it("a security block names the security review, and both reviews are named together; a note that does not block is not listed", () => {
    const security = blockedWhyOf({ workflow: blocked([review("SECURITY", [finding("Token written to the log", "src/log.ts")])]) });
    expect(security?.reason).toBe("The security review found 1 problem that blocks this change: Token written to the log (src/log.ts).");
    expect(security?.findings).toEqual([{ title: "Token written to the log", role: "security", risk: true, file: "src/log.ts" }]);
    expect(security?.acceptBy).toBe("The task's owner or a co-owner on its People list can accept these findings, and a security finding only on the task page in the Rovara web app.");
    const both = blockedWhyOf({ workflow: blocked([review("CRITIC", [finding("Null deref")]), review("SECURITY", [finding("Open redirect", "a.ts")])]) });
    expect(both?.reason).toMatch(/^The code and security reviews found 2 problems/u);
    const note = review("CRITIC", [finding("Null deref"), { text: "Naming nit", origin: "INTRODUCED", blocking: false, severity: "LOW" }]);
    expect(blockedWhyOf({ workflow: blocked([note]) })?.findings?.map((entry) => entry.title)).toEqual(["Null deref"]);
  });

  it("names the risks first (a security finding, or a HIGH one) and the notes after them", () => {
    const high = { ...finding("Money is sent twice", "src/pay.ts"), severity: "HIGH" };
    const why = blockedWhyOf({ workflow: blocked([review("CRITIC", [finding("Naming is unclear", "src/a.ts"), high])]) });
    expect(why?.findings?.map((entry) => [entry.title, entry.risk])).toEqual([["Money is sent twice", true], ["Naming is unclear", undefined]]);
    expect(findingIsRisk({ severity: "HIGH" }, "CRITIC")).toBe(true);
    expect(findingIsRisk({ severity: "MEDIUM" }, "CRITIC")).toBe(false);
    expect(findingIsRisk({ severity: "LOW" }, "SECURITY")).toBe(true);
  });

  it("a finding that only restates an earlier round's finding counts once; the findings that block do not change", () => {
    const restated = review("CRITIC", [finding("Null deref on empty cart", "src/cart.ts"), finding("Not fixed from the last review round: Null deref on empty cart (src/cart.ts:12 still does it)", "src/cart.ts")]);
    expect(blockedWhyOf({ workflow: blocked([restated]) })?.findings).toHaveLength(1);
    expect(findingRestatementKey({ text: "Not fixed from the last review round: Null deref on empty cart (still does it)", file: "a.ts" })).toBe(findingRestatementKey({ text: "null deref on empty cart!", file: "a.ts" }));
    expect(withoutRestatedFindings([{ text: "A", file: "a.ts" }, { text: "A", file: "b.ts" }, { text: "a" , file: "a.ts" }])).toHaveLength(2);
    // The reviewer's own restatement of an earlier blocking finding is replaced by the "Not fixed" entry, which blocks: the round still blocks, with one finding instead of two.
    const earlier = [{ text: "Null deref on empty cart", file: "src/cart.ts" }];
    const answer = JSON.stringify({ earlier: [{ n: 1, status: "not_fixed", evidence: "src/cart.ts:12" }], findings: [{ text: "Null deref on empty cart", origin: "INTRODUCED", severity: "HIGH", blocking: true, file: "src/cart.ts" }] });
    const parsed = parseWorkflowReviewerResponse(answer, { role: "CRITIC", earlier });
    expect(parsed.status).toBe("FINDINGS");
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]!.text).toContain("Not fixed from the last review round: Null deref on empty cart");
    // A different finding is never merged into it.
    const other = JSON.stringify({ earlier: [{ n: 1, status: "not_fixed", evidence: "src/cart.ts:12" }], findings: [{ text: "Cart total ignores tax", origin: "INTRODUCED", severity: "HIGH", blocking: true, file: "src/cart.ts" }] });
    expect(parseWorkflowReviewerResponse(other, { role: "CRITIC", earlier }).findings).toHaveLength(2);
  });

  it("other blocks keep their words: a review that failed to run, and a failed check", () => {
    const failedToRun = { ...review("CRITIC", []), status: "FAILED", failureReason: "TIMEOUT" };
    const why = blockedWhyOf({ workflow: blocked([failedToRun]) });
    expect(why?.findings).toBeUndefined();
    expect(why?.actions).toContain("step.retry");
  });
});
