// journey-gate: 1, 5, 9
// G1205-249 (beta, 2026-12-06): the owner pressed Merge and GitHub merged within a second, yet the task page kept saying "Rovara's tracking hasn't recorded it yet" and the pull request card stayed Open until a webhook or the sweep came by.
// The press now records the merge in the same request, through the commit the tracking pass makes; the pass and a late webhook find it done and add nothing.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { wakeMergeTracking } from "../../packages/broker/src/services/merge-tracking.js";
import { EVENTS_AUDIT_QUEUE, uncheckedCount, type MergeProofStanding } from "../../packages/contracts/src/index.js";
import type { AuditEventV2 } from "@preplabsai/rovara-code-api";
import { createJourneyWorld, MAYA, type JourneyWorld } from "./harness/hosted-core.js";
import { buildUntilPullRequest, hostReady, planUntilCard, startTask } from "./harness/task.js";

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

type Workflow = { stage: string; state: string; outcome?: string; revision: number; pullRequests?: Array<{ state: string }> };

/** The audit events of one action the core staged (the relay has not taken them away in this harness). */
const eventsSaying = (journey: JourneyWorld, action: string) => journey.harness.db.find((row) => row["entityType"] === "OUTBOX" && row["queue"] === EVENTS_AUDIT_QUEUE).map((row) => row["body"] as AuditEventV2).filter((event) => event.action === action);

/** The merge tick for what the merge view showed (Couldn't check and Not proven need one tick, owner 2026-12-13): the count, or nothing when it asked none. */
// The tick as the website sends it: the count and what it is for (the readiness answer's `tickBasis`, OP-TICK 1225).
const tickOf = (view: { proof?: MergeProofStanding; tickBasis?: string }): { acceptUnchecked?: number; acceptedBasis?: string } => (view.proof === undefined || uncheckedCount(view.proof) === 0 ? {} : { acceptUnchecked: uncheckedCount(view.proof), ...(view.tickBasis === undefined ? {} : { acceptedBasis: view.tickBasis }) });

describe("G1205-249: the merge press records the merge at once", () => {
  it("a merge then an immediate read says merged, and a webhook's wake and the sweep after it add nothing", async () => {
    world = await createJourneyWorld();
    const taskId = await startTask(world);
    await planUntilCard(world, taskId);
    await world.approvePlan(taskId);
    const pullRequest = await buildUntilPullRequest(world, taskId);
    await world.linkGithubAsConnected(MAYA, "maya-gh");
    await hostReady(world, pullRequest);
    const view = await world.maya("GET", `/v1/app/tasks/${taskId}/merge`);
    expect(view.body, JSON.stringify(view)).toMatchObject({ mayMerge: true, ready: true });
    const pressed = await world.maya("POST", `/v1/app/tasks/${taskId}/merge`, { requestId: randomUUID(), expectedHeads: view.body.heads, risk: view.body.risk, ...tickOf(view.body) });
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);

    // NO job has run: the press itself recorded it.
    const recorded = world.taskRow(taskId)!.workflow as Workflow;
    expect({ stage: recorded.stage, state: recorded.state, outcome: recorded.outcome, pullRequests: recorded.pullRequests?.map((entry) => entry.state) }).toEqual({ stage: "MERGED", state: "COMPLETE", outcome: "MERGED", pullRequests: ["MERGED"] });
    const read = await world.maya("GET", `/v1/dev/tasks/${taskId}`);
    const task = (read.body as { task: { workflow: Workflow } }).task;
    expect(task.workflow, "the next task read").toMatchObject({ stage: "MERGED", state: "COMPLETE" });
    expect(eventsSaying(world, "pull_request.merged"), "one merge event").toHaveLength(1);
    // (The press's own audit fact is checked on the route in tests/unit/hosted-merge-routes.test.ts.)
    expect(world.coreLogs.filter((entry) => entry["event"] === "audit.detail_dropped"), "no audit detail dropped").toEqual([]);

    // The later webhook (a wake of the tracking row) and the sweep: harmless. Nothing moves, nothing is written twice, nothing goes back to open.
    await wakeMergeTracking(world.harness.runtime.flow.deps.store, taskId, Date.now());
    await world.runJobs(120);
    await world.runJobs(120);
    const after = world.taskRow(taskId)!.workflow as Workflow;
    expect({ stage: after.stage, revision: after.revision, pullRequests: after.pullRequests?.map((entry) => entry.state) }).toEqual({ stage: "MERGED", revision: recorded.revision, pullRequests: ["MERGED"] });
    expect(eventsSaying(world, "pull_request.merged"), "no second merge event").toHaveLength(1);
    world.proof.assertAllCore();
  }, 180_000);
});
