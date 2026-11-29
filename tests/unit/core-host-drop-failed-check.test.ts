// A person can drop a Rovara-written check at the ask card (owner decision 2026-11-29): the owner's Retry of a blocked verification already takes the proposed checks to keep, so dropping is "keep the others and run
// again". Only the plan's proposed checks can be dropped (never the project's own, which always run), only by the task's owner, and the choice is recorded with the retry.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runParityTaskAction } from "../../packages/broker/src/core-host/parity-task-actions.js";
import { accessWithoutOwners, blockedReview, operationsOf, seed, taskOf, TASK_ID } from "../support/task-actions-world.js";

const command = (args: string[]) => ({ cwd: "repo/demo", executable: "npm", args, timeoutSeconds: 30 });
const verifyBlocked = () => blockedReview({
  stage: "VERIFY", blockReason: "The candidate checks failed or have unknown results",
  checkPolicy: { required: [{ id: "unit", label: "Unit", command: command(["test"]) }], optional: [], selectedOptionalIds: [], proposed: [
    { id: "proposed-1", label: "New line present", command: command(["run", "new-line"]) }, { id: "proposed-2", label: "Old line stays", command: command(["run", "old-line"]) }] },
  verification: { candidateDigest: blockedReview().candidate!.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: "2026-11-10T10:00:00.000Z",
    results: [{ checkId: "unit", status: "PASS" }, { checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "FAILED" }] },
}, []);
const retry = (extra: Record<string, unknown>) => ({ requestId: randomUUID(), instructions: "Run the checks again without the one I dropped", expectedRevision: 6, ...extra });
const readinessOf = async (h: Awaited<ReturnType<typeof seed>>["h"]) => (await operationsOf(h)).filter((operation) => operation.workflowMode === "CHECKS")
  .flatMap((operation) => ((operation.dispatch.payload as { readiness?: Array<{ args: string[] }> }).readiness ?? []).map((item) => item.args.join(" ")));

describe("dropping a Rovara-written check at the ask card", () => {
  it("keeps the project's checks and the plan's other checks, runs again without the dropped one, and records what was kept", async () => {
    const { h, caller } = await seed({ workflow: verifyBlocked() });
    await runParityTaskAction(h.deps, {}, caller, TASK_ID, "workflow/retry", retry({ selectedProposedCheckIds: ["proposed-1"] }));
    expect(await readinessOf(h)).toEqual(["test", "run new-line"]);
    const workflow = (await taskOf(h)).workflow!;
    expect(workflow.checkPolicy).toMatchObject({ selectedProposedIds: ["proposed-1"] });
    expect(workflow.verificationRetries).toMatchObject([{ selectedProposedCheckIds: ["proposed-1"] }]);
  });

  it("never drops a project check, and refuses a check the plan did not propose, before anything is written", async () => {
    const { h, caller } = await seed({ workflow: verifyBlocked() });
    const before = (await taskOf(h)).workflow;
    for (const bad of [["unit"], ["proposed-9"]]) {
      await expect(runParityTaskAction(h.deps, {}, caller, TASK_ID, "workflow/retry", retry({ selectedProposedCheckIds: bad }))).rejects.toThrow(/proposed by the approved plan/u);
    }
    expect((await taskOf(h)).workflow).toEqual(before);
    expect(await operationsOf(h)).toEqual([]);
  });

  it("is the task owner's move: a person who may only watch the task cannot drop a check", async () => {
    const { h, caller } = await seed({ workflow: verifyBlocked(), access: accessWithoutOwners() });
    await expect(runParityTaskAction(h.deps, {}, caller, TASK_ID, "workflow/retry", retry({ selectedProposedCheckIds: ["proposed-1"] }))).rejects.toThrow();
    expect(await operationsOf(h)).toEqual([]);
  });
});
