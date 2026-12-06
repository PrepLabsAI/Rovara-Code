// G1205-249 (Opus review): the Merge press records a merge GitHub just made through `recordPressMerge`. It must never mark a pull request merged at a head other than the one Rovara recorded, must add
// nothing when a webhook or the sweep got there first, and two writers at once (a double press, the press racing the pass) commit the merge, its audit fact and the task's close exactly once.
import { describe, expect, it } from "vitest";
import { change } from "@agentx/contracts";
import { recordPressMerge, createMilestoneService, sessionTimeline, type MergeRecordContext } from "../../packages/broker/src/services/merge-tracking.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";

type Workflow = { stage: string; revision: number; pullRequests: Array<{ state: string; headSha: string }> };

async function arranged() {
  const w = await host();
  const logs: Array<Record<string, unknown>> = [];
  const ctx: MergeRecordContext = { flow: w.h.deps, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), timeline: sessionTimeline(), companyId: ORG, log: (entry) => { logs.push(entry); } };
  const pr = w.world.prs[0]!;
  const task = async () => (await w.h.store.get(taskKey(TASK_ID)))!;
  const workflow = async () => (await task())["workflow"] as Workflow;
  /** Every row of the store, whole. */
  const rows = async (): Promise<Array<Record<string, unknown>>> => {
    const found: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const page = await (w.h.store as MemoryDocumentStore).scanPage({ limit: 500, ...(cursor === undefined ? {} : { cursor }) });
      found.push(...page.items as Array<Record<string, unknown>>);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return found;
  };
  const mergedFacts = async () => (await rows()).filter((row) => JSON.stringify(row).includes("\"pull_request.merged\"")).length;
  const record = (headSha: string) => recordPressMerge(ctx, TASK_ID, { repositoryId: pr.repositoryId, number: pr.number, headSha, mergeCommit: "c".repeat(40) }, () => w.clock.ms);
  return { w, pr, logs, task, workflow, rows, mergedFacts, record };
}

describe("recordPressMerge: the head GitHub merged is the head Rovara recorded, and a merge is recorded once", () => {
  it("records the merge at the recorded head: the pull request and the task say merged, one audit fact, and the task closes itself", async () => {
    const a = await arranged();
    expect(await a.record(a.pr.head)).toBe("recorded");
    expect(await a.workflow()).toMatchObject({ stage: "MERGED", pullRequests: [{ state: "MERGED" }] });
    expect(await a.mergedFacts()).toBe(1);
    expect((await a.task())["closedAt"]).toBeDefined();
  });

  it("a head other than the one Rovara recorded is never marked merged: nothing is written, the tracking pass decides", async () => {
    const a = await arranged();
    const before = JSON.stringify(await a.rows());
    expect(await a.record("f".repeat(40))).toBe("left_to_tracking");
    expect(JSON.stringify(await a.rows())).toBe(before);
  });

  it("a pull request the webhook already recorded as merged writes nothing more", async () => {
    const a = await arranged();
    const workflow = await a.workflow();
    await a.w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set(["workflow", "pullRequests"], workflow.pullRequests.map((entry) => ({ ...entry, state: "MERGED" })))] });
    const before = JSON.stringify(await a.rows());
    expect(await a.record(a.pr.head)).toBe("already");
    expect(JSON.stringify(await a.rows())).toBe(before);
  });

  it("a second record after the first (a double press, a replay) writes nothing: the task is closed and merged once", async () => {
    const a = await arranged();
    expect(await a.record(a.pr.head)).toBe("recorded");
    const before = JSON.stringify(await a.rows());
    expect(await a.record(a.pr.head)).toBe("left_to_tracking");
    expect(JSON.stringify(await a.rows())).toBe(before);
    expect(await a.mergedFacts()).toBe(1);
  });

  it("two records at once (the press racing a webhook's pass, or two presses) commit the merge once; the loser re-reads and finds it done", async () => {
    const a = await arranged();
    const revision = (await a.workflow()).revision;
    const outcomes = await Promise.all([a.record(a.pr.head), a.record(a.pr.head)]);
    expect(outcomes.filter((outcome) => outcome === "recorded")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome !== "recorded")).toHaveLength(1);
    expect(await a.mergedFacts()).toBe(1);
    const after = await a.workflow();
    expect(after).toMatchObject({ stage: "MERGED", pullRequests: [{ state: "MERGED" }] });
    // One move of the workflow to MERGED (and the close's own, if it moves it): never two merges' worth.
    expect(after.revision - revision).toBeLessThanOrEqual(2);
    expect(a.logs.filter((entry) => entry["event"] === "merge_press.record_failed")).toEqual([]);
  });
});
