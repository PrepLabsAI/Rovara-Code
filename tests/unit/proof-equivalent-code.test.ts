// FABLE-FIX-DESIGN-1207 2.1 / RC2: the beta task (M2) wrote the right code and was stopped because a check read its text and the text was laid out differently from the plan. This is the test that did not exist:
// a change whose tests pass, written differently from the plan's wording, reaches review; and a plan that would rely on its wording is refused before coding.
import { describe, expect, it } from "vitest";
import { createCandidateManifest, createWorkflowSnapshot, recordWorkflowVerification, type WorkflowCheck, type WorkflowSnapshot } from "@agentx/contracts";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { planDocument } from "../support/plan-documents.js";

const FOLDER = "workspace/orders";
const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const verifying = (): WorkflowSnapshot => ({ ...createWorkflowSnapshot({ taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: "2026-12-07T12:00:00.000Z" }), stage: "VERIFY", state: "BLOCKED" });
const ran = (results: Array<Record<string, unknown>>) => recordWorkflowVerification(verifying(), {
  candidate, checks: { candidateDigest: candidate.digest, producer: "w", environmentId: "e", recordedAt: "2026-12-07T12:01:00.000Z", results: results as never }, now: "2026-12-07T12:01:00.000Z",
});

describe("a change whose tests pass reaches review, however the code is written", () => {
  it("the plan's test check passing is enough: the task goes to review", () => {
    expect(ran([{ checkId: "proposed-1", status: "PASS" }])).toMatchObject({ stage: "REVIEW", state: "WAITING" });
  });
  it("a check that failed on the code's layout would still stop it (which is why no plan may rely on one)", () => {
    expect(ran([{ checkId: "proposed-1", status: "FAILED" }])).toMatchObject({ stage: "VERIFY", state: "BLOCKED" });
  });
});

describe("a plan that would rely on the code's wording is refused before coding", () => {
  const check = (id: string, label: string, executable: string, args: string[]): WorkflowCheck => ({ id, label, command: { cwd: FOLDER, executable, args, timeoutSeconds: 60 } });
  const plan = (checks: WorkflowCheck[]) => planDocument({
    claims: [{ id: "1", text: "GET /debug/orders returns every order.", evidence: [{ kind: "code", path: "server.js", startLine: 1, endLine: 9, note: "Routes." }] }, { id: "2", text: "A test covers it." }],
    decisions: [], checks: { proposed: checks, proves: Object.fromEntries(checks.map((item) => [item.id, ["1", "2"]])) },
  });
  const lints = (checks: WorkflowCheck[]) => planQualityFindings(plan(checks), { kind: "plan" }).filter((finding) => finding.code === "check-command-lint").map((finding) => (finding as { lint?: string }).lint);

  it("a grep of server.js for the route is a code-text check on a behaviour claim", () => {
    expect(lints([check("proposed-1", "Route is in the server", "grep", ["-q", "/debug/orders", "server.js"])])).toContain("reads-code-text");
  });
  it("a shell script that greps the file is the same thing", () => {
    expect(lints([check("proposed-1", "Route is in the server", "sh", ["-c", "grep -q /debug/orders server.js"])])).toContain("reads-code-text");
  });
  it("running the test is accepted", () => {
    expect(lints([check("proposed-1", "The new test passes", "node", ["--test", "test/orders.test.mjs"])])).not.toContain("reads-code-text");
  });
});
