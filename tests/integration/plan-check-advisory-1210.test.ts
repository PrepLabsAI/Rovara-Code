// ONE-PLAN 1210 (PLAN.md 8, milestone M4): the plan check is advisory ONLY. Whatever goes wrong with it (the rules it applies could not be verified, the programs earlier work left could not be stopped, its result could not be
// read) the plan goes to its owner as "not checked" and the owner can approve it and the build goes on. Before this a check that could not read the rules, or could not stop leftover programs, BLOCKED the task with a Retry plan check.
// On the real core and the real worker (the journey harness); the code host and the state table are the only fakes.
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { INTENT_BLOCK_INFO_STRING, PLAN_CRITIQUE_INFO_STRING, WORKFLOW_LEFTOVER_PROCESSES_MESSAGE, WORKFLOW_RULE_FILES_UNVERIFIED_MESSAGE } from "../../packages/contracts/src/index.js";
import { createJourneyWorld, type JourneyWorld } from "../journeys/harness/hosted-core.js";
import { HEALTH_PLAN, fenced, startTask } from "../journeys/harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

const workflow = (w: JourneyWorld, taskId: string) => w.taskRow(taskId)!.workflow as unknown as { stage: string; state: string; blockReason?: string; critique?: { status: string; critiques: unknown[] } };

async function planned(w: JourneyWorld): Promise<string> {
  const taskId = await startTask(w);
  await w.prepare(taskId);
  const understood = await w.runStep("UNDERSTAND", [fauxAssistantMessage(fenced(INTENT_BLOCK_INFO_STRING, { kind: "ready", path: "QUICK", restatement: "Add a health endpoint.", assumptions: [] }))]);
  expect(understood.operation.status, String(understood.operation.error)).toBe("SUCCEEDED");
  const plan = await w.runStep("PLAN", [fauxAssistantMessage(HEALTH_PLAN)]);
  expect(plan.operation.status, String(plan.operation.error)).toBe("SUCCEEDED");
  return taskId;
}

describe("the plan check cannot block", () => {
  for (const [name, error] of [["could not verify the rule files", WORKFLOW_RULE_FILES_UNVERIFIED_MESSAGE], ["could not stop the programs left running", WORKFLOW_LEFTOVER_PROCESSES_MESSAGE]] as const) {
    it(`a plan check that ${name} goes to the owner as not checked, and the owner can approve the plan`, async () => {
      world = await createJourneyWorld();
      const w = world;
      const taskId = await planned(w);
      w.tamperWithResults((body) => ({ ...body, status: "FAILED", error, result: undefined }));
      const critiqued = await w.runStep("PLAN_CRITIQUE", [fauxAssistantMessage(fenced(PLAN_CRITIQUE_INFO_STRING, { verdict: "ok", points: [] }))]);
      w.tamperWithResults(undefined);
      expect(critiqued.operation.status).toBe("FAILED");
      const read = workflow(w, taskId);
      expect({ stage: read.stage, state: read.state, blockReason: read.blockReason }, "not blocked: the plan waits for its owner").toEqual({ stage: "PLAN_REVIEW", state: "WAITING", blockReason: undefined });
      expect(read.critique?.status, "closed as not checked, with nothing critiqued").toBe("done");
      expect(read.critique?.critiques).toEqual([]);
      await w.approvePlan(taskId);
      expect(workflow(w, taskId).stage, "the build goes on").not.toBe("PLAN_REVIEW");
      w.proof.assertAllCore();
    }, 240_000);
  }
});
