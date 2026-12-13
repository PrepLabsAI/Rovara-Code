// CLEAN-PROOF-2 item 2: the honest label. A check that ran with private packages copied from the task's workspace (not hash-checked), or in a round that was not on a clean copy, carries ONE note from the worker's check entry through the
// contracts, the broker's recorded result, the proof table and the proof record (the Proof tab) to the pull request's table and Tests rows, beside the verdict. The verdict is not changed by it (a Proven stays Proven).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CheckEntrySchema, LIBRARY_NOTE_PREFIX, NOT_CLEAN_NOTE_PREFIX, PROOF_NOTE_MAX, ProofNoteSchema, TestingRowSchema, builtinFileCheckCommand, joinProofNotes, libraryNoteOf, notCleanNoteOf, withProofNote,
  type CheckEntry, type PlanDocument,
} from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { proofCheckResults, proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { failedOnBase } from "../support/recorded-base-runs.js";

const NOTE = "libraries from the task's workspace, not verified: @acme/lib";

describe("the note's words", () => {
  it("a library note names the packages (plain names only, cut short, counted past the room) and nothing else", () => {
    expect(libraryNoteOf(["@acme/lib"])).toBe(NOTE);
    expect(libraryNoteOf(["@acme/b", "@acme/a", "@acme/a"])).toBe(`${LIBRARY_NOTE_PREFIX}@acme/a, @acme/b`);
    const many = libraryNoteOf(Array.from({ length: 30 }, (_value, index) => `@acme/library-number-${String(index).padStart(2, "0")}`));
    expect(many).toMatch(/ \+\d+ more$/u);
    expect(many.length).toBeLessThanOrEqual(PROOF_NOTE_MAX);
    // A name that is not a plain package name (a path, a token-shaped string, a sentence) is never echoed.
    expect(libraryNoteOf(["/Users/someone/.npmrc", "ghp_" + "a".repeat(36), "two words", "@acme/ok"])).toBe(`${LIBRARY_NOTE_PREFIX}@acme/ok`);
    expect(libraryNoteOf(["/Users/someone"])).toBe(`${LIBRARY_NOTE_PREFIX}some packages`);
  });

  it("a not-clean note is the reason in Rovara's words, redacted and on one line; notes join and the label gives way before the note does", () => {
    expect(notCleanNoteOf("the test services could not use a clean copy.\n")).toBe(`${NOT_CLEAN_NOTE_PREFIX}the test services could not use a clean copy`);
    expect(joinProofNotes(undefined, NOTE)).toBe(NOTE);
    expect(joinProofNotes(NOTE, undefined)).toBe(NOTE);
    expect(joinProofNotes(NOTE, NOTE)).toBe(NOTE);
    expect(joinProofNotes(NOTE, "b")).toBe(`${NOTE}; b`);
    const text = withProofNote("npm test --prefix packages/some/very/long/folder/name --silent --run", NOTE, 120);
    expect(text.length).toBeLessThanOrEqual(120);
    expect(text.endsWith(`(${NOTE})`)).toBe(true);
    expect(withProofNote("npm test", undefined, 120)).toBe("npm test");
    expect(ProofNoteSchema.safeParse("a\u0000b").success).toBe(false);
    expect(ProofNoteSchema.safeParse("x".repeat(PROOF_NOTE_MAX + 1)).success).toBe(false);
  });

  it("the contracts carry the field on the worker's entry and on the testing row, and a result without it is as it was", () => {
    const entry: CheckEntry = { id: "readiness:0", label: "npm test", source: "project", before: "passed", after: "passed", class: "passing", output: "", durationMs: 1, proofNote: NOTE };
    expect(CheckEntrySchema.parse(entry).proofNote).toBe(NOTE);
    const { proofNote: _removed, ...plain } = entry;
    void _removed;
    expect(CheckEntrySchema.parse(plain)).toEqual(plain);
    expect(TestingRowSchema.parse({ label: "npm test", command: "npm test", status: "passed", proofNote: NOTE }).proofNote).toBe(NOTE);
  });
});

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-12T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample";
const task = { title: "Change" } as never;

function planOf(overrides: Partial<PlanDocument>): PlanDocument {
  return { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...overrides };
}
const reads = { id: "q1", label: "README.md contains the new line", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd, path: "README.md", text: "Beta check." }), timeoutSeconds: 30 } };
const plan = planOf({ claims: [{ id: "1", text: "README.md contains the new line" }], notChanging: [], checks: { proposed: [reads], proves: { q1: ["1"] }, expectOnBase: { q1: "fail" } } });
const readme = { files: [{ repository: "sample", path: "README.md", added: 1, removed: 0 }], complete: true };
const proof = { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } as never;

function workflowWith(result: Record<string, unknown>): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [reads] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: [{ checkId: "q1", status: "PASS", ...result }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "small", kinds: ["docs"], source: "diff", reasons: [], at: now } },
  });
}

describe("the broker keeps the worker's note on the result that ran, and only on that", () => {
  const entry = (after: CheckEntry["after"], proofNote?: string): CheckEntry => ({ id: "readiness:0", label: "npm test", source: "project", before: "passed", after, class: "passing", output: "ok", durationMs: 1, ...(proofNote === undefined ? {} : { proofNote }) });
  const selected = [{ id: "c1", command: { executable: "npm", args: ["test"], cwd: "." } }];

  it("a passed or failed check records its note; a check that did not run (or whose result is unknown) records none", () => {
    expect(verificationResultsOf(selected, [entry("passed", NOTE)])[0]).toMatchObject({ checkId: "c1", status: "PASS", proofNote: NOTE });
    expect(verificationResultsOf(selected, [{ ...entry("failed", NOTE), class: "regression", output: "1 failed" }])[0]).toMatchObject({ status: "FAILED", proofNote: NOTE });
    expect(verificationResultsOf(selected, [entry("not_run", NOTE)])[0]).toEqual({ checkId: "c1", status: "UNKNOWN" });
    expect(verificationResultsOf(selected, [entry("passed")])[0]).toEqual({ checkId: "c1", status: "PASS" });
  });
});

describe("the note is on every surface beside the verdict, and a Proven stays Proven", () => {
  const withNote = workflowWith({ proofNote: NOTE });
  const withoutNote = workflowWith({});

  it("the proof table's evidence carries the note, and the proof record shows it in the evidence label (the Proof tab) and in the check's reason; the verdict is the same as without it", () => {
    const parts = proofParts(withNote, proof, readme)!;
    expect(parts.table.rows[0]!.evidence[0]).toMatchObject({ kind: "check" });
    expect(parts.table.rows[0]!.evidence[0]!.note!.replaceAll("\u200d", "")).toBe(NOTE);
    const record = buildProofSummary({ table: parts.table, claimTexts: parts.claimTexts, checkResults: proofCheckResults(withNote) });
    const plainParts = proofParts(withoutNote, proof, readme)!;
    const plainRecord = buildProofSummary({ table: plainParts.table, claimTexts: plainParts.claimTexts, checkResults: proofCheckResults(withoutNote) });
    expect(record.level).toBe("proven");
    expect(record.level).toBe(plainRecord.level);
    expect(record.requirements[0]!.status).toBe("proven");
    // Package names are made inert (an `@scope` never pings anyone): the note reads the same with the invisible joiner taken out.
    expect(record.requirements[0]!.evidence[0]!.label.replace(/@[\u200d\s]+/gu, "@")).toContain(NOTE);
    expect(record.requirements[0]!.evidence[0]!.label.length).toBeLessThanOrEqual(120);
    expect(plainRecord.requirements[0]!.evidence[0]!.label).not.toContain("not verified");
    expect(record.checks[0]!.reason!.replace(/@[\u200d\s]+/gu, "@")).toBe(NOTE);
    expect(record.checks[0]!.result).toBe("pass");
    expect(plainRecord.checks[0]!.reason).toBeUndefined();
  });

  it("the pull request's proof table says the note beside the check at every size of the table, and the Tests row says it too; a result without a note says nothing", () => {
    const body = workflowPullRequestBody(task, withNote, "# Plan\n", undefined, { changedFiles: readme, proof });
    expect(body.replaceAll("\u200d", "")).toContain(NOTE);
    // Never a live mention: the `@` of a scoped package name is followed by the invisible joiner in the text GitHub gets.
    expect(body).not.toContain("@acme/lib");
    expect(body).toContain("1 of 1 requirements proven.");
    expect(workflowPullRequestBody(task, withoutNote, "# Plan\n", undefined, { changedFiles: readme, proof })).not.toContain("not verified");
  });
});

describe("the note on the summaries that say the checks passed (chat and Linear, the task page, the status lines, the Slack reply)", () => {
  const strip = (text: string): string => text.replaceAll("‍", "");
  const at = (results: object[]): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.0.0" }),
    stage: "REVIEW", state: "WAITING", candidate: CODE,
    checkPolicy: { required: [{ id: "unit", label: "Unit tests", command: { cwd: "repo/sample", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results },
  });
  const noted = at([{ checkId: "unit", status: "PASS", proofNote: NOTE }]);
  const plain = at([{ checkId: "unit", status: "PASS" }]);

  it("every surface carries it beside the pass, inert; a result without it reads exactly as before", async () => {
    const { workflowMessage } = await import("../../packages/broker/src/developer/workflow-messages.js");
    const { workflowPullRequestStatusLines } = await import("../../packages/broker/src/core/proof/workflow-pull-request-body.js");
    const { verificationReport } = await import("../../packages/broker/src/core/proof/verification-report.js");
    const { proofReportOf } = await import("../../packages/broker/src/core-host/app/proof-report.js");
    const { checkRowsOf } = await import("../../packages/broker/src/core/proof/pull-request-layout.js");
    const { reasonOf } = await import("../../packages/broker/src/core/task-view/checks.js");
    const { checksReplyPrefix, AGENTX_PREAMBLE_VERSION, agentxPreambleSha256 } = await import("../../packages/contracts/src/index.js");

    expect(strip(workflowMessage({ taskId: "t", workflow: noted })!.text)).toBe(`The check passed (${NOTE}). Code and security reviews are running on the checked code.`);
    expect(workflowMessage({ taskId: "t", workflow: plain })!.text).toBe("The check passed. Code and security reviews are running on the checked code.");
    expect(workflowMessage({ taskId: "t", workflow: noted })!.text).not.toContain("@acme");
    expect(strip(workflowPullRequestStatusLines(noted, {}).find((line) => line.startsWith("Checks:"))!)).toBe(`Checks: Unit tests passed (${NOTE})`);
    expect(workflowPullRequestStatusLines(plain, {}).find((line) => line.startsWith("Checks:"))).toBe("Checks: Unit tests passed");
    expect(strip(verificationReport(noted, [], {}).passed[0]!.label)).toBe(`Unit tests (${NOTE})`);
    expect(verificationReport(plain, [], {}).passed[0]!.label).toBe("Unit tests");
    expect(strip(proofReportOf({} as never, noted, undefined).rows.find((row) => row.claim === "Unit tests")!.detail!).replace(/@\s+/gu, "@")).toBe(NOTE);
    expect(proofReportOf({} as never, plain, undefined).rows.find((row) => row.claim === "Unit tests")).not.toHaveProperty("detail");
    expect(checkRowsOf(noted)[0]).toMatchObject({ status: "passed", proofNote: NOTE });
    expect(checkRowsOf(plain)[0]).not.toHaveProperty("proofNote");
    expect(strip(reasonOf(noted, { kind: "current" }, "unit", "passed")!).replace(/@\s+/gu, "@")).toBe(NOTE);
    expect(reasonOf(plain, { kind: "current" }, "unit", "passed")).toBeUndefined();
    const entry = (proofNote?: string): CheckEntry => ({ id: "readiness:0", label: "npm test", source: "project", before: "passed", after: "passed", class: "passing", output: "", durationMs: 1, ...(proofNote === undefined ? {} : { proofNote }) });
    const report = (checks: CheckEntry[]) => ({ status: "verified" as const, source: "project" as const, preambleVersion: AGENTX_PREAMBLE_VERSION, preambleSha256: agentxPreambleSha256(), checks, extraTry: "not_needed" as const, agentClaim: "success" as const });
    expect(strip(checksReplyPrefix([report([entry(NOTE)])]))).toContain(`Proof note: ${NOTE}.`);
    expect(checksReplyPrefix([report([entry()])])).not.toContain("Proof note");
  });
});
