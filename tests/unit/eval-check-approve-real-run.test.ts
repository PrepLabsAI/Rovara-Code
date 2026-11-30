// SETUP-AGENT-REMOVAL Q1, the approve act on a REAL recorded Get ready run (pre-review R6): the task, its pointer and its `preparedBase` are written by the real task flow (a Get ready start, the fake worker
// machines, the prepare result recorded by the stage machine), not seeded by hand. The preview and the approval read the commit the stage machine recorded, and the report is kept against that very task.
import { describe, expect, it } from "vitest";
import { WorkflowReviewBaseSchema, queryAll, type WorkerInvocation } from "@agentx/contracts";
import { preparedBaseResult } from "../../packages/worker/src/prepare.js";
import { PREPARE_PINS_FEATURE, WORKER_INVOCATION_FEATURES } from "@agentx/contracts";
import { startTask } from "../../packages/broker/src/core/task-flow/start.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { SESSION_LIMITS } from "../../packages/broker/src/core/environment/session.js";
import { setupAgentKey } from "../../packages/broker/src/core/environment/keys.js";
import { approveEvalThroughCheck, previewEvalThroughCheck } from "../../packages/broker/src/core/eval-plan/eval-check-approval.js";
import { readEvalDiscovery } from "../../packages/broker/src/core/eval-plan/eval-discovery.js";
import { COMPANY, createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { CAP, filesOf, reportOf } from "../support/eval-card-world.js";

const COMMIT = "a".repeat(40);
const CURRENT: string[] = [...WORKER_INVOCATION_FEATURES, "task.agentRun", PREPARE_PINS_FEATURE];

async function drain(h: Harness, rounds = 12): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    const report = await h.flow.dispatchOnce({ maxMessages: 10 });
    if (report.received === 0) return;
    h.clock.advance(70);
  }
}

/** A Get ready run through the real flow up to a recorded preparation at COMMIT. */
async function getReady(h: Harness) {
  await h.registerProject();
  const run = { setupAgent: { limits: { ...SESSION_LIMITS }, seenTaskId: undefined, environment: { reason: "first" as const, repos: [{ repo: "demo", commit: COMMIT, startedFrom: "scan" as const }] } } };
  const { task } = await startTask(h.deps, h.owner, { requestId: newRequestId(), project: "payments", instructions: "Get the project ready", title: "Get payments ready" }, run);
  await drain(h);
  const workspace = (await h.store.get(workspaceKey(COMPANY, task.workspaceId))) as unknown as WorkspaceRecord;
  const machineId = workspace.machine!.machineId;
  const prepare = h.machines.delivered(machineId).at(-1) as unknown as WorkerInvocation;
  // What the real worker reports on a finished preparation (`preparedBaseResult`), read the way the broker reads a prepare result (`readOutcome`: the schema, never the worker's word).
  const preparedBase = WorkflowReviewBaseSchema.parse(preparedBaseResult({ repositories: [{ name: "demo", resolvedCommit: COMMIT }] } as never).preparedBase);
  h.machines.finish(machineId, prepare.operationId);
  await h.flow.recordResult({ workspaceId: task.workspaceId, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared", base: preparedBase } as never });
  await drain(h);
  return task;
}

describe("the eval approval on a real Get ready run", () => {
  it("reads the commit the stage machine recorded, keeps the report against the run the real pointer names, and approves", async () => {
    const h = createHarness({ machines: { features: CURRENT } });
    const task = await getReady(h);
    // What the real flow wrote: the pointer names the task, and the stage machine recorded the commit the worker prepared.
    expect((await h.store.get(setupAgentKey(COMPANY, "payments")))?.["taskId"]).toBe(task.taskId);
    expect((await readTask(h.deps, task.taskId))?.preparedBase).toEqual([{ repositoryId: "demo", baseCommitSha: COMMIT }]);

    const files = filesOf(2);
    const approvals: string[] = [];
    const deps = {
      store: h.store, companyId: COMPANY, now: () => h.clock.now, monthlyCap: async () => CAP,
      latest: async () => ({ revision: 3, definition: { repositories: [{ name: "demo", url: "https://examplehost/example/demo.git" }] } }),
      readFile: async (_repository: unknown, path: string, commit: string) => (commit === COMMIT ? files[path] : undefined),
      approve: async (offer: { requestId: string }) => { approvals.push(offer.requestId); },
    };
    const report = reportOf(2, { repository: "demo" });
    const paths = ["evals/demo/q1.txt", "evals/demo/q2.txt"];
    const principal = h.owner.principal;
    const view = await previewEvalThroughCheck(deps, "payments", { requestId: newRequestId(), approve: false, report, selection: "evals/demo", paths }, principal);
    expect(view).toMatchObject({ taskId: task.taskId, commit: { repository: "demo", commit: COMMIT }, questions: 2, dollars: { perCheckHighMicros: 1_800_000, monthlyCapMicros: CAP } });
    expect(await readEvalDiscovery({ store: h.store, companyId: COMPANY }, "payments")).toBeUndefined();

    const answer = await approveEvalThroughCheck(deps, "payments", {
      requestId: newRequestId(), approve: true, report, selection: "evals/demo", paths, reportDigest: view.reportDigest, seen: { perCheckHighMicros: view.dollars.perCheckHighMicros, monthlyCapMicros: view.dollars.monthlyCapMicros },
    }, principal);
    expect(answer.evalSpend?.state).toBe("waiting");
    expect(approvals).toHaveLength(1);
    expect(await readEvalDiscovery({ store: h.store, companyId: COMPANY }, "payments")).toMatchObject({ taskId: task.taskId, state: "confirmed", confirmedSelection: "evals/demo" });
    expect((await queryAll(h.store, { pk: (await h.store.get(setupAgentKey(COMPANY, "payments")))!["pk"], sk: { op: "beginsWith", prefix: "EVAL_DISCOVERY#" } })).map((row) => row["sk"])).toEqual([`EVAL_DISCOVERY#${task.taskId}`]);
  });
});
