// FABLE-FIX-DESIGN-1207 2.4, 2.5, 2.6 (owner D9). A failed check is sent back to the coder WITH its command and the last lines of its output. When the coder says a check Rovara wrote is itself wrong, that
// check is not sent back again: the person is asked once, with the coder's words. After two fix rounds, when only Rovara-written checks fail and the project's checks pass, the person is asked once too
// ("Continue without this check"). The project's own checks can never be disputed or dropped.
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_AGENTX_ACTOR_ID, WorkflowDecisionRecordSchema, WorkflowSnapshotSchema, autoFixDecision, createCandidateManifest, createWorkflowSnapshot, sendBackProblems, statedDisputesOf, wholeTaskSpendUsd,
  type AutoFixBudget, type WorkflowSnapshot,
} from "@agentx/contracts";
import { attentionOf } from "../../packages/broker/src/core-host/app/attention.js";
import { AutoFixAskSchema, autoFixCardLines } from "../../packages/broker/src/developer/autofix-messages.js";
import { reasonsField } from "../../packages/worker/src/run-task.js";
import { statedReasonsOf } from "@agentx/contracts";
import { ORG, mergeWorld } from "../support/merge-world.js";
import { outputTailOf, withDisputedChecks } from "../../packages/broker/src/core/build-step/check-results.js";
import { sendBackProblemsPromptSection } from "../../packages/broker/src/core/build-step/prompts.js";

const OWNER = "a".repeat(64);
const AT = "2026-12-07T12:00:00.000Z";
const candidate = createCandidateManifest([{ repositoryId: "app", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
const budget = (): AutoFixBudget => ({ enabled: true, dayBudgetHasRoom: true, baselineRequests: 0, spend: { spentUsd: wholeTaskSpendUsd(2), roundEstimateUsd: 2, capUsd: 15 } });
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const approval = WorkflowDecisionRecordSchema.parse({ requestId: uuid(1), workflowRevision: 2, decision: "APPROVE", actorId: OWNER, actorRole: "TASK_OWNER", reason: "approved", artifactDigest: "b".repeat(64), at: AT });
const sentBack = (n: number) => WorkflowDecisionRecordSchema.parse({ requestId: uuid(10 + n), workflowRevision: 3 + n, decision: "REQUEST_CHANGES", actorId: WORKFLOW_AGENTX_ACTOR_ID, actorRole: "AGENTX", reason: "Fixing.", source: "AUTO_FIX", auto: { stage: "VERIFY" }, at: AT });
const proposed = (id: string) => ({ id, label: `Check ${id}`, command: { cwd: "repo/app", executable: "node", args: ["--test", `${id}.mjs`], timeoutSeconds: 60 } });
const project = { id: "unit", label: "Unit tests", command: { cwd: "repo/app", executable: "npm", args: ["test"], timeoutSeconds: 60 } };

function blocked(results: Array<Record<string, unknown>>, options: { rounds?: number; disputed?: string[] } = {}): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: OWNER, now: AT }), revision: 9, stage: "VERIFY", state: "BLOCKED", candidate,
    decisions: [approval, ...Array.from({ length: options.rounds ?? 0 }, (_, index) => sentBack(index))],
    checkPolicy: {
      required: [project], optional: [], selectedOptionalIds: [], proposed: [proposed("proposed-1"), proposed("proposed-2")],
      ...(options.disputed === undefined ? {} : { disputed: options.disputed.map((checkId) => ({ checkId, reason: "The check reads the wrong file." })) }),
    },
    verification: { candidateDigest: candidate.digest, producer: "worker", environmentId: "env", recordedAt: AT, results },
  });
}
const FAIL = { status: "FAILED" as const };

describe("2.4: the coder is told what failed", () => {
  it("each failed check's problem carries its command and the last lines of its output", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL, outputTail: "AssertionError: expected 200 got 404\n    at test/orders.test.mjs:12" }, { checkId: "unit", status: "PASS" }]);
    const [problem] = sendBackProblems(workflow);
    expect(problem).toMatchObject({ source: "check", text: "Check proposed-1 failed" });
    expect(problem!.command).toContain("node --test proposed-1.mjs");
    expect(problem!.outputTail).toContain("expected 200 got 404");
    const section = sendBackProblemsPromptSection([problem!], "n".repeat(16));
    expect(section).toContain("Command: node --test proposed-1.mjs");
    expect(section).toContain("Last lines of its output:");
    expect(section).toContain("expected 200 got 404");
  });
  it("the output is redacted, cleaned of control characters and bounded to its last lines", () => {
    const tail = outputTailOf(`${"x".repeat(2000)}\u001b[31mred\u001b[0m\nlast line`)!;
    expect(tail.length).toBeLessThanOrEqual(800);
    expect(tail.endsWith("last line")).toBe(true);
    expect(tail).not.toContain("\u001b");
    expect(outputTailOf("   \n")).toBeUndefined();
  });
});

describe("2.5: a check the coder disputes is not sent back again; the person is asked once", () => {
  it("reads the coder's own lines, fixed ids only, one per check", () => {
    const text = "Done.\nDisputed check: proposed-1 :: it greps a file that does not exist\nDisputed check: proposed-1 :: again\nDisputed check: not an id! :: x\nRovara result: done";
    expect(statedDisputesOf(text)).toEqual([{ checkId: "proposed-1", reason: "it greps a file that does not exist" }]);
  });
  it("is recorded only for a check the plan itself proposed, with the coder's words redacted and bounded", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL }]);
    const kept = withDisputedChecks(workflow, [{ checkId: "proposed-1", reason: "It reads the wrong file." }, { checkId: "unit", reason: "Project checks cannot be disputed." }, { checkId: "nope", reason: "Not a check." }], "IMPLEMENT");
    expect(kept.checkPolicy?.disputed).toEqual([{ checkId: "proposed-1", reason: "It reads the wrong file." }]);
    expect(withDisputedChecks(kept, [], "IMPLEMENT").checkPolicy?.disputed).toBeUndefined();
    // A CHECKS rerun keeps what the last coding run said.
    expect(withDisputedChecks(kept, [], "CHECKS")).toBe(kept);
  });
  it("asks once, with no send-back, when the only failing check is the disputed one", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL }, { checkId: "unit", status: "PASS" }], { disputed: ["proposed-1"] });
    expect(autoFixDecision(workflow, {}, budget())).toMatchObject({ action: "ASK", reason: "check-disputed" });
    expect(sendBackProblems(workflow)).toEqual([]);
  });
  it("a disputed check next to a failing project check is still sent back (the project's checks are never the coder's to dispute)", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL }, { checkId: "unit", ...FAIL }], { disputed: ["proposed-1"] });
    expect(autoFixDecision(workflow, { checkOriginal: { unit: "passed" }, mustFailBefore: ["proposed-1"] }, budget())).toMatchObject({ action: "SEND_BACK" });
  });
});

describe("2.6: after two fix rounds, only Rovara-written checks fail and the project's checks pass", () => {
  it("asks once with its own reason (not 'a limit')", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL }, { checkId: "proposed-2", ...FAIL }, { checkId: "unit", status: "PASS" }], { rounds: 2 });
    expect(autoFixDecision(workflow, { mustFailBefore: ["proposed-1", "proposed-2"] }, budget())).toMatchObject({ action: "ASK", reason: "check-written-by-rovara" });
  });
  it("still sends back while a round is left", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL }, { checkId: "unit", status: "PASS" }], { rounds: 1 });
    expect(autoFixDecision(workflow, { mustFailBefore: ["proposed-1"] }, budget())).toMatchObject({ action: "SEND_BACK" });
  });
  it("keeps the plain limit when a project check fails too: that is the code's, and dropping it is never offered", () => {
    const workflow = blocked([{ checkId: "proposed-1", ...FAIL }, { checkId: "unit", ...FAIL }], { rounds: 2 });
    expect(autoFixDecision(workflow, { mustFailBefore: ["proposed-1"] }, budget())).toMatchObject({ action: "ASK", reason: "send-back-limit" });
  });
});

describe("2.5 end to end: the coder's dispute reaches the person's ask card", () => {
  const FINAL = "Done.\nTest change reason: tests/a.test.mjs :: the request removes it\nDisputed check: proposed-1 :: it reads a file that does not exist\nRovara result: done";

  it("the worker puts the coder's dispute in its result, beside the test change reasons, and nothing when it gave none", () => {
    expect(reasonsField(statedReasonsOf(FINAL), statedDisputesOf(FINAL))).toEqual({
      testChangeReasons: [{ test: "tests/a.test.mjs", reason: "the request removes it" }],
      disputedChecks: [{ checkId: "proposed-1", reason: "it reads a file that does not exist" }],
    });
    expect(reasonsField([], statedDisputesOf("Done."))).toEqual({});
  });

  it("the broker records it on the policy, asks once, and both cards show the coder's words", async () => {
    const reported = reasonsField([], statedDisputesOf(FINAL)).disputedChecks;
    const recorded = withDisputedChecks(blocked([{ checkId: "proposed-1", ...FAIL }, { checkId: "unit", status: "PASS" }]), reported, "IMPLEMENT");
    const decision = autoFixDecision(recorded, {}, budget());
    expect(decision).toMatchObject({ action: "ASK", reason: "check-disputed" });
    const ask = AutoFixAskSchema.parse({ workflowRevision: recorded.revision, reason: "check-disputed", codes: [], at: AT });
    // The Slack and chat card.
    const card = autoFixCardLines(recorded, ask).join("\n");
    expect(card).toContain('The coder said about the check "Check proposed-1": "it reads a file that does not exist"');
    // The task page's ask.
    const world = await mergeWorld({ pullRequests: [] });
    const task = { ...(await world.task()), workflow: recorded, autofixAsk: ask };
    const attention = await attentionOf({ store: world.store, companyId: ORG }, task as never);
    expect(attention.view.ask?.lines.join("\n")).toContain('"it reads a file that does not exist"');
    // Any other ask adds nothing.
    expect(autoFixCardLines(recorded, { ...ask, reason: "send-back-limit" }).join("\n")).not.toContain("The coder said");
  });
});
