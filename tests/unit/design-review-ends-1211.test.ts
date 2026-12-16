// The plan check's other ends (owner 2026-12-11, finish design review): `core/plan/check.ts` closes a check only through `closeUnstartedCheck` and `closeEndedCheck` (check-ends.ts), so a design review that reached one of
// those ends is handed to the person as "not run" and never hangs. Each end, for a plan check (through the real step on the task flow's fakes) and for a design review (the two moves on a review under way).
import { describe, expect, it } from "vitest";
import { WORKFLOW_RULE_FILES_UNVERIFIED_MESSAGE, queryAll, workflowIsDesignReviewing, type WorkflowSnapshot } from "@agentx/contracts";
import { closeEndedCheck, closeUnstartedCheck } from "../../packages/broker/src/core/design-review/check-ends.js";
import { designReviewPartition } from "../../packages/broker/src/core/design-review/packet-store.js";
import { BASE, finish, mintKeys, nextJob, plannedStructured, taskOf, toRound, world, type World } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const NOW = "2026-12-11T12:00:00.000Z";
const workflowOf = async (w: World): Promise<WorkflowSnapshot> => (await taskOf(w)).workflow;

/** A plan check about to run on a coding plan: a Quick task whose project has no design review, planned, waiting for the plan check's own job. */
async function toPlanCheck(w: World): Promise<void> {
  const prepare = await nextJob(w);
  await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
  const understand = await nextJob(w);
  await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [] } });
  const planning = await nextJob(w);
  await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "x" }] }), 1));
}

// "Cannot start" for a plan check (a plan that cannot be read back when the check's row runs) is the one end the fakes cannot reach: the row runs inside the planning step's own commit. It is held by the source test below
// (the call is `closeUnstartedCheck`) and by the helper test at the end (what `closeUnstartedCheck` returns for a plan check).
describe("the plan check's ends, for a plan check", () => {
  it("is lost or failed: the plan goes to the person as not checked", async () => {
    const w = await world({ mode: "never" });
    await toPlanCheck(w);
    const check = await nextJob(w);
    expect(check.operation).toMatchObject({ workflowMode: "PLAN_CRITIQUE" });
    await finish(w, check.operation, undefined, "FAILED", "the machine was lost");
    expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", critique: { status: "done", critiques: [] } });
  });

  it("is stopped at a limit: the plan goes to the person, and the check says it stopped at its limit", async () => {
    const w = await world({ mode: "never" });
    await toPlanCheck(w);
    const check = await nextJob(w);
    await finish(w, check.operation, undefined, "FAILED", "the run reached its limit", { limit: "other" });
    expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", critique: { status: "stopped_at_limit", limit: "other" } });
  });

  it("B3: is refused by a pause that is no limit (the emergency stop, a failed money read): not checked, never told as stopped at its limit", async () => {
    for (const limit of ["install_paused", "spend_unknown", "spend_read_failed"]) {
      const w = await world({ mode: "never" });
      await toPlanCheck(w);
      const check = await nextJob(w);
      await finish(w, check.operation, undefined, "FAILED", "Rovara has paused new AI work for maintenance. Try again later.", { limit } as never);
      expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", critique: { status: "done", critiques: [] } });
    }
  });

  it("could not read the rules it applies: not checked, never blocked", async () => {
    const w = await world({ mode: "never" });
    await toPlanCheck(w);
    const check = await nextJob(w);
    await finish(w, check.operation, undefined, "FAILED", WORKFLOW_RULE_FILES_UNVERIFIED_MESSAGE);
    expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", critique: { status: "done", critiques: [] } });
  });

  it("gave no readable answer: not checked", async () => {
    const w = await world({ mode: "never" });
    await toPlanCheck(w);
    const check = await nextJob(w);
    await finish(w, check.operation, { kind: "ended" });
    expect(await workflowOf(w)).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", critique: { status: "done", critiques: [] } });
  });

  it("is never closed by a direct call: the plan check closes only through the design review's two moves", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../../packages/broker/src/core/plan/check.ts"), "utf8");
    expect(source).not.toMatch(/\bclosePlanCritique\b/u);
    expect(source.match(/\bcloseUnstartedCheck\(/gu)?.length).toBe(1);
    expect(source.match(/\bcloseEndedCheck\(/gu)?.length).toBeGreaterThanOrEqual(5);
  });
});

describe("the plan check's ends, for a design review", () => {
  it("cannot start: the design goes to the person with the review marked not run, and nothing is released that was never stored", async () => {
    const w = await world();
    await toRound(w);
    const workflow = await workflowOf(w);
    expect(workflowIsDesignReviewing(workflow)).toBe(true);
    const closed = closeUnstartedCheck(workflow, NOW, "no_model_source");
    expect(closed).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", designReview: { status: "not_run", notRunReason: "no_model_source" } });
    expect(closeUnstartedCheck(workflow, NOW)).toMatchObject({ designReview: { status: "not_run", notRunReason: "worker_failed" } });
  });

  it("is lost or failed: the review did not run, what its keys cost is counted, and the stored packets are removed", async () => {
    const w = await world();
    await toRound(w);
    const round1 = await nextJob(w);
    await mintKeys(w, round1.operation);
    const workflow = await workflowOf(w);
    expect(await queryAll(w.h.store, { pk: designReviewPartition(w.company, round1.operation.id), sk: { op: "beginsWith", prefix: "PACKET#" } })).not.toEqual([]);
    const closed = await closeEndedCheck(w.h.store, workflow, round1.operation, NOW);
    expect(closed).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", designReview: { status: "not_run", notRunReason: "worker_failed" } });
    expect(closed.designReview!.spentUsd).toBeGreaterThan(0);
    expect(await queryAll(w.h.store, { pk: designReviewPartition(w.company, round1.operation.id), sk: { op: "beginsWith", prefix: "PACKET#" } })).toEqual([]);
  });

  it("is stopped at its limit: the review ends as stopped at its cost cap, with the keys' cost", async () => {
    const w = await world();
    await toRound(w);
    const round1 = await nextJob(w);
    await mintKeys(w, round1.operation);
    const closed = await closeEndedCheck(w.h.store, await workflowOf(w), round1.operation, NOW, { stopped: true, limit: "other" });
    expect(closed).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", designReview: { status: "stopped_at_cap" } });
    expect(closed.designReview!.spentUsd).toBeGreaterThan(0);
  });

  it("a plan check's two moves are unchanged for a coding plan: done, or stopped at its limit", async () => {
    const w = await world({ mode: "never" });
    await toPlanCheck(w);
    const check = await nextJob(w);
    const running = await workflowOf(w);
    expect(workflowIsDesignReviewing(running)).toBe(false);
    expect(await closeEndedCheck(w.h.store, running, check.operation, NOW)).toMatchObject({ stage: "PLAN_REVIEW", critique: { status: "done" } });
    expect(await closeEndedCheck(w.h.store, running, check.operation, NOW, { stopped: true, limit: "planning" })).toMatchObject({ critique: { status: "stopped_at_limit", limit: "planning" } });
    expect(closeUnstartedCheck(running, NOW)).toMatchObject({ critique: { status: "done" } });
  });
});
