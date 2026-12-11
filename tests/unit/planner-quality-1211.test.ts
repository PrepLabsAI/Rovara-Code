// FABLE-GAP-TRIAGE-1211 lane 3 (planner quality), rows 116 and 125. A level 1 requirement names what a person can see or do, so one that names a file path is sent back once (a note on the card, never a block);
// and a planner that has its answer tool is not also asked to end its answer with a fenced block, in its prompt or in its retry. No prompt sentence is pinned here: a sentence cannot be proven by a unit test.
import { describe, expect, it } from "vitest";
import { createWorkflowSnapshot, PLAN_DOCUMENT_OPENING_FENCE, planPromptForAnswerTool, type PlanDocument } from "@agentx/contracts";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { autoRevisableFindings } from "../../packages/broker/src/developer/plan-self-check.js";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { processPlanAnswer } from "../../packages/broker/src/core/plan/process.js";
import type { OperationRecord, TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { planAnswerAgainText } from "../../packages/worker/src/plan-answer-spec.js";
import { answerToolInstruction } from "../../packages/worker/src/structured-answer.js";
import { PLAN_TEXT_FORM } from "../../packages/worker/src/plan-answer-spec.js";
import { createHarness } from "../support/task-flow-harness.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";

const plan = (claims: PlanDocument["claims"]): PlanDocument => planDocument({ claims, decisions: [], notChanging: ["None"] });
const namesPath = (document: PlanDocument, needs: { docsOnly?: boolean } = {}) => planQualityFindings(document, { kind: "plan", needs: { docsOnly: needs.docsOnly === true } }).filter((finding) => finding.code === "claim-names-path");

describe("row 116: claim-names-path", () => {
  it("a level 1 requirement that names a path yields the finding; an outcome sentence does not", () => {
    const found = namesPath(plan([{ id: "1", text: "Orders are listed newest first by src/app/orders.ts" }, { id: "2", text: "A person sees their orders newest first" }]));
    expect(found).toMatchObject([{ code: "claim-names-path", claimIds: ["1"], revisable: true }]);
    expect(found[0]!.ownerSentence).toContain("names a file in the code");
    expect(namesPath(plan([{ id: "1", text: "A person sees their orders newest first" }]))).toEqual([]);
  });

  it("a bare file name, a web address, a page route and a path in a level 3 claim are not flagged", () => {
    expect(namesPath(plan([{ id: "1", text: "The Export button is in orders.tsx" }])).map((finding) => finding.claimIds)).toEqual([["1"]]);
    expect(namesPath(plan([{ id: "1", text: "A person opens https://example.com/orders/list.html and sees the table" }]))).toEqual([]);
    expect(namesPath(plan([{ id: "1", text: "The /orders page shows an Export CSV button" }]))).toEqual([]);
    expect(namesPath(plan([{ id: "1", text: "A person sees orders newest first", children: [{ id: "1.1", text: "Sorted by the list", children: [{ id: "1.1.1", text: "It lives in src/app/orders.ts" }] }] }]))).toEqual([]);
  });

  it("a documentation task is left alone: the file is what the person reads", () => {
    const document = plan([{ id: "1", text: "docs/guide.md ends with the new line" }]);
    expect(namesPath(document)).toHaveLength(1);
    expect(namesPath(document, { docsOnly: true })).toEqual([]);
  });

  it("is a revisable finding, so the planner is sent back for it", () => {
    const findings = planQualityFindings(plan([{ id: "1", text: "src/app/orders.ts sorts the list" }]), { kind: "plan" });
    expect(autoRevisableFindings(findings, true).map((finding) => finding.code)).toContain("claim-names-path");
  });

  describe("the plan is revised once for it and then kept", () => {
    const operation = (taskId: string): OperationRecord => ({
      pk: "WORKSPACE#w", sk: "OPERATION#44444444-4444-4444-8444-444444444444", entityType: "OPERATION", id: "44444444-4444-4444-8444-444444444444", workspaceId: "w", companyId: "company-a", eventSequence: 0,
      kind: "task", workflowMode: "PLAN", status: "SUCCEEDED", fence: 1, requestId: "55555555-5555-4555-8555-555555555555", payloadHash: "a".repeat(64),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), dispatch: { kind: "task", projectRevision: 1, payload: { taskId } },
    } as unknown as OperationRecord);
    const checks = { checks: [{ label: "Orders test", cwd: "repo/demo", executable: "npm", args: ["test", "--", "orders.test.ts"], proves: ["1", "nc1"], expectOnBase: "fail" as const }], none_reason: null };

    async function settle(planSelfCheck?: unknown) {
      const h = createHarness();
      await h.registerProject();
      const workflow = createWorkflowSnapshot({
        taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: new Date().toISOString(), definitionVersion: "1.1.0",
        checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] },
      });
      const task = { pk: `DEVTASK#${workflow.taskId}`, sk: "META", taskId: workflow.taskId, companyId: "company-a", project: "payments", startingRevision: 1, workflow, workspaceId: "w", ...(planSelfCheck === undefined ? {} : { planSelfCheck }) } as unknown as TaskRecord;
      const answer = { content: planAnswer(plan([{ id: "1", text: "src/app/orders.ts lists orders newest first" }]), { checks }), artifact: { id: "plan", createdAt: new Date().toISOString() } };
      return processPlanAnswer(h.deps, { put: async () => undefined }, { task, workflow, operation: operation(task.taskId), answer });
    }

    it("goes back to the planner once, naming the finding, then is shown with the finding kept", async () => {
      const first = await settle();
      expect(first.kind).toBe("plan_again");
      if (first.kind !== "plan_again") return;
      expect(first.prompt).toContain("claim-names-path");
      expect(first.selfCheck).toMatchObject({ used: 1 });
      const second = await settle(first.selfCheck);
      expect(second.kind).toBe("planned");
    });
  });
});

describe("row 125 leftover: a planner with its answer tool is not asked for a fenced block", () => {
  const prompts = (["requirements", "design", "plan"] as const).map((kind) => [kind, planDocumentInstructions({ kind, path: "FULL", planQuality: true, requiredParts: true })] as const);

  it.each(prompts)("the %s prompt keeps its shape and loses the fenced-block instruction", (_kind, prompt) => {
    // Before: the prompt asks for the block.
    expect(prompt).toMatch(/fenced block/u);
    const withTool = planPromptForAnswerTool(prompt);
    expect(withTool).not.toMatch(/fenced block/iu);
    expect(withTool).not.toContain(PLAN_DOCUMENT_OPENING_FENCE);
    expect(withTool).toContain("claims");
    expect(withTool.length).toBeLessThan(prompt.length);
  });

  it("a prompt that does not open with the lead is returned as it was", () => {
    expect(planPromptForAnswerTool("Some other step's prompt.")).toBe("Some other step's prompt.");
  });

  it("the retry text asks for the tool call when the tool exists, and for the block when it does not", () => {
    expect(planAnswerAgainText(true)).not.toMatch(/block/iu);
    expect(planAnswerAgainText(true)).toContain("call the tool");
    expect(planAnswerAgainText(false)).toContain("block");
  });

  it("the block is named only in the line that says what to do when the tool cannot be used, and not as 'a fenced block'", () => {
    const line = answerToolInstruction("submit_plan", PLAN_TEXT_FORM);
    expect(line).toContain("calling the submit_plan tool");
    expect(line).toContain("keeps refusing");
    expect(line).not.toMatch(/fenced block/iu);
    // Another step's line is unchanged.
    expect(answerToolInstruction("submit_understanding")).toContain("in the form described above");
  });
});
