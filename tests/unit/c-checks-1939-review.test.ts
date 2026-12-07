// Review of #1939 (C-CHECKS, FABLE-FIX-DESIGN-1207 section 2). Pins the controls this change adds and the gaps the review found. A test marked `it.fails` reproduces a
// defect still present at review time: it flips to a plain failure once the defect is fixed (then drop `.fails`).
import { describe, expect, it } from "vitest";
import {
  VerificationResultsSchema, WORKFLOW_AGENTX_ACTOR_ID, WORKFLOW_CHECK_OUTPUT_TAIL_MAX, WorkflowDecisionRecordSchema, WorkflowSnapshotSchema, applyWorkflowFeedbackCheckChanges, claimsProvedByReadingCode, codeFilesReadBy, inlineScriptReadsFile,
  createWorkflowSnapshot, prVerdictOf, type WorkflowCheck,
} from "@agentx/contracts";
import { outputTailOf } from "../../packages/broker/src/core/build-step/check-results.js";

const NOW = "2026-12-07T12:00:00.000Z";
const awk: WorkflowCheck = { id: "proposed-1", label: "README names the packages folder", command: { cwd: "repo/demo", executable: "awk", args: ["END{exit !f}", "README.md"], timeoutSeconds: 30 } };
const other: WorkflowCheck = { id: "proposed-2", label: "README line stays", command: { cwd: "repo/demo", executable: "grep", args: ["-qF", "stays", "README.md"], timeoutSeconds: 30 } };
const withPolicy = (extra: Record<string, unknown>) => WorkflowSnapshotSchema.parse({
  ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: NOW }),
  checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [awk, other], ...extra },
});
const resultsWith = (outputTail: string) => ({
  candidateDigest: "d".repeat(64), producer: "w", environmentId: "e", recordedAt: NOW, results: [{ checkId: "proposed-1", status: "FAILED", outputTail }],
});

describe("outputTail: redacted and bounded", () => {
  it("redacts a token and an env-dump secret before it is kept", () => {
    const tail = outputTailOf(`AssertionError: expected 401\nGITHUB_TOKEN=ghp_${"a".repeat(36)}\nAWS_SECRET_ACCESS_KEY=${"b".repeat(40)}\n`) ?? "";
    expect(tail).not.toContain("ghp_");
    expect(tail).not.toContain("b".repeat(40));
    expect(tail).toContain("AssertionError");
  });
  it("an ASCII output is cut to the cap and accepted by the result schema", () => {
    const tail = outputTailOf("x".repeat(5_000))!;
    expect(tail.length).toBeLessThanOrEqual(WORKFLOW_CHECK_OUTPUT_TAIL_MAX);
    expect(VerificationResultsSchema.safeParse(resultsWith(tail)).success).toBe(true);
  });
  // The cut counts code points (Array.from) and so does the schema's max: an output of emoji (test reporters print them) still parses.
  it("an output of emoji is also accepted by the result schema", () => {
    const tail = outputTailOf("\u{1F680}".repeat(700))!;
    expect(VerificationResultsSchema.safeParse(resultsWith(tail)).success).toBe(true);
  });
});

describe("trust and disputes cannot be carried by an automatic decision", () => {
  it("an automatic REQUEST_CHANGES with trusted checks is refused", () => {
    const auto = { requestId: "00000000-0000-4000-8000-000000000001", workflowRevision: 3, decision: "REQUEST_CHANGES", actorId: WORKFLOW_AGENTX_ACTOR_ID, actorRole: "AGENTX", reason: "Fixing.", source: "AUTO_FIX", auto: { stage: "VERIFY" }, at: NOW };
    expect(WorkflowDecisionRecordSchema.safeParse(auto).success).toBe(true);
    expect(WorkflowDecisionRecordSchema.safeParse({ ...auto, trustedCheckIds: ["proposed-1"] }).success).toBe(false);
  });
  it("a policy can trust only a doubted check, and dispute only a proposed one", () => {
    expect(() => withPolicy({ trustedDoubtedIds: ["proposed-1"] })).toThrow();
    expect(() => withPolicy({ disputed: [{ checkId: "required-1", reason: "x" }] })).toThrow();
    expect(withPolicy({ doubted: [{ checkId: "proposed-1", label: "l", text: "t" }], trustedDoubtedIds: ["proposed-1"] }).checkPolicy?.trustedDoubtedIds).toEqual(["proposed-1"]);
  });
});

describe("a PR-feedback fix that retires a doubted or disputed check", () => {
  // Fixed: applyWorkflowFeedbackCheckChanges prunes `doubted` / `disputed` / `trustedDoubtedIds` together with the obsolete check from `proposed`.
  it("a doubted check made obsolete by an approved fix leaves a valid workflow", () => {
    const workflow = withPolicy({ doubted: [{ checkId: "proposed-1", label: "l", text: "t" }] });
    expect(() => applyWorkflowFeedbackCheckChanges(workflow, { obsolete: [awk], added: [{ label: "fixed", command: awk.command }], byFinding: [], problems: [] })).not.toThrow();
  });
  it("a disputed check made obsolete by an approved fix leaves a valid workflow", () => {
    const workflow = withPolicy({ disputed: [{ checkId: "proposed-1", reason: "wrong file" }] });
    expect(() => applyWorkflowFeedbackCheckChanges(workflow, { obsolete: [awk], added: [{ label: "fixed", command: awk.command }], byFinding: [], problems: [] })).not.toThrow();
  });
});

describe("reads-code-text: what it catches and what it misses", () => {
  const behaviour = [{ id: "1", text: "GET /debug/orders returns the orders" }];
  it("catches grep, a shell pipeline and a built-in file check on a code file", () => {
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: codeFilesReadBy({ executable: "grep", args: ["-q", "debug/orders", "server.js"] }), claims: behaviour })).toHaveLength(1);
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: codeFilesReadBy({ executable: "sh", args: ["-c", "cat server.js | grep -q debug"] }), claims: behaviour })).toHaveLength(1);
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: codeFilesReadBy({ executable: "x", args: [] }, "src/app.ts"), claims: behaviour })).toHaveLength(1);
  });
  it("keeps a comment or a constant check, and a Not changing line", () => {
    const files = codeFilesReadBy({ executable: "grep", args: ["-qF", "MAX_RETRIES = 5", "src/config.ts"] });
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: files, claims: [{ id: "1", text: "The constant MAX_RETRIES in src/config.ts is 5" }] })).toEqual([]);
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: files, claims: [{ id: "nc1", text: "" }] })).toEqual([]);
  });
  // Gaps found in review, now closed:
  it("catches a recursive grep of a folder (no file extension), but not of documentation", () => {
    expect(codeFilesReadBy({ executable: "grep", args: ["-rq", "requireAuth", "src/routes"] })).toEqual(["src/routes"]);
    expect(codeFilesReadBy({ executable: "grep", args: ["-rq", "install", "docs"] })).toEqual([]);
  });
  it("catches a one-line script that reads a file, and a template file, but not a script that runs the code", () => {
    const script = { executable: "node", args: ["-e", "process.exit(require('fs').readFileSync('server.js','utf8').includes('debug')?0:1)"] };
    expect(inlineScriptReadsFile(script)).toBe(true);
    expect(codeFilesReadBy(script)).toEqual(["server.js"]);
    expect(inlineScriptReadsFile({ executable: "python3", args: ["-c", "import sys; sys.exit(0 if 'debug' in open('app.py').read() else 1)"] })).toBe(true);
    expect(inlineScriptReadsFile({ executable: "node", args: ["-e", "require('./server.js'); process.exit(0)"] })).toBe(false);
    expect(inlineScriptReadsFile({ executable: "node", args: ["--test", "test/a.test.mjs"] })).toBe(false);
    expect(codeFilesReadBy({ executable: "grep", args: ["-q", "Order list", "src/Orders.vue"] })).toEqual(["src/Orders.vue"]);
    expect(codeFilesReadBy({ executable: "grep", args: ["-q", "Order list", "public/index.html"] })).toEqual(["public/index.html"]);
  });
  it("keeps a comment claim that also says what the comment is about", () => {
    const files = codeFilesReadBy({ executable: "grep", args: ["-qF", "// no auth: debug only", "server.js"] });
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: files, claims: [{ id: "1", text: "A comment in server.js says why the debug endpoint skips auth" }] })).toEqual([]);
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: files, claims: [{ id: "1", text: "Users can add a comment in server.js" }] })).toHaveLength(1);
  });
  it("keeps a config-value claim in a code file", () => {
    const files = codeFilesReadBy({ executable: "grep", args: ["-qF", "PAGE_SIZE = 50", "src/config.ts"] });
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: files, claims: [{ id: "1", text: "PAGE_SIZE in src/config.ts is 50" }] })).toEqual([]);
    expect(claimsProvedByReadingCode({ reads: true, codeFiles: files, claims: [{ id: "1", text: "PAGE_SIZE in src/config.ts is used when a list is returned" }] })).toHaveLength(1);
  });
});

describe("2.9 headline: truthful about what ran", () => {
  const base = { asOf: NOW, risk: { level: "low" as const, reasons: [], judged: true }, reviews: { code: "passed" as const, security: "passed" as const, accepted: [], partialDiff: false, sameModel: false } };
  const requirement = (id: string, result: "passed" | "proven") => ({ id, text: `README says ${id}`, result, readOnly: true as const });
  it("all read-only and all proven: proven by reading", () => {
    const verdict = prVerdictOf({ ...base, checks: [{ label: "README has the line", status: "passed" }], requirements: [requirement("1", "proven"), requirement("2", "proven")] });
    expect(verdict.result).toContain("2 of 2 requirements proven by reading the changed file");
  });
  // Fixed: when the project's own test suite ran and passed beside them, the headline never says "No tests ran."
  it("does not say 'No tests ran.' when the project's test suite ran and passed", () => {
    const verdict = prVerdictOf({ ...base, checks: [{ label: "README has the line", status: "passed" }, { label: "npm test", status: "passed", passedTests: 42 }], requirements: [requirement("1", "passed"), requirement("2", "passed")] });
    expect(verdict.result).not.toContain("No tests ran");
    // The caller's own word that a check ran the project's code (a test suite that counts no tests) says the same.
    const said = prVerdictOf({ ...base, checksRanCode: true, checks: [{ label: "npm test", status: "passed" }], requirements: [requirement("1", "passed")] });
    expect(said.result).not.toContain("No tests ran");
  });
  it("says 'files' for more than one changed file", () => {
    const verdict = prVerdictOf({ ...base, changed: { source: "host", files: 2, complete: true, codeChanged: false }, checks: [{ label: "README has the line", status: "passed" }], requirements: [requirement("1", "proven"), requirement("2", "proven")] });
    expect(verdict.result).toContain("2 of 2 requirements proven by reading the changed files.");
  });
});
