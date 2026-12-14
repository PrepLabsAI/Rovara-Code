// TODAY-SPEED 1214 (Cloud #614, Code's side): the Today list's row standing costs about ten reads a row on a loaded beta, so a page of 50 took 8.5 to 12 s with the money left out. What this pins, one piece each:
//   - a task that finished (merged or closed) and has not changed for a week is a row read from its record alone (`settledAfterMs`); a live row, and a finished row changed more recently, still read their facts;
//   - a list row is never asked for the take-over offer (no gate of the view draws it, and it reads the People list's subject registry and the creator's record for every row);
//   - every row that waits to be merged still reads its proof counts (the chips show them to every reader), but once per task at its revision for a request, whoever asks;
//   - a task's standing for one reader is kept in the request's read memo under a name that changes with the task's revision and change time and with how it was asked.
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, type DocumentStore } from "@agentx/contracts";
import { actionsFor, type ActionCaller, type PeopleHost } from "../../packages/broker/src/core/task-actions/index.js";
import { standingMemoName, rowProofMemoName, rowWaitsForMerge } from "../../packages/broker/src/core-host/task-action-routes.js";
import { memoizedRead, withRequestReadMemo } from "../../packages/broker/src/core/request-read-memo.js";
import { taskStandingFor } from "../../packages/broker/src/core/task-view/index.js";
import { TASK_ID, blockedReview, code, report, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const DAY = 86_400_000;
/** The harness clock (task-flow-harness.ts) stands at this instant. */
const HARNESS_NOW = Date.parse("2026-11-09T10:00:00.000Z");
const ago = (days: number): string => new Date(HARNESS_NOW - days * DAY).toISOString();
const person = (world: Seeded): ActionCaller => ({ principal: { ...world.h.owner.principal, personId: "local-owner", roles: [] }, companyRole: "member" });
const merged = () => WorkflowSnapshotSchema.parse({
  ...blockedReview({}, [report("CRITIC", "PASS", []), report("SECURITY", "PASS", [])]), stage: "MERGED", state: "COMPLETE", outcome: "MERGED", blockReason: undefined,
  pullRequests: [{ repositoryId: "demo", number: 7, url: "https://example.com/pull/7", required: true, state: "MERGED", candidateDigest: code.digest, headSha: "b".repeat(40) }],
});
const closed = () => WorkflowSnapshotSchema.parse({ ...blockedReview(), stage: "CLOSED", state: "COMPLETE", outcome: "CLOSED", blockReason: undefined });
const running = () => WorkflowSnapshotSchema.parse({ ...blockedReview(), stage: "IMPLEMENT", state: "RUNNING", blockReason: undefined });

/** The store reads of one row standing, counted at the store. */
async function rowReads(world: Seeded, settledAfterMs: number | undefined): Promise<{ reads: number; pill: string | undefined; status: string | undefined }> {
  const task = await taskOf(world.h);
  let reads = 0;
  const real: DocumentStore = world.h.deps.store;
  const counted = new Proxy(real, { get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver) as unknown;
    return property === "get" || property === "query" || property === "getMany" ? (...args: unknown[]) => { reads += 1; return (value as (...a: unknown[]) => unknown).apply(target, args); } : value;
  } });
  const served = await taskStandingFor({ deps: { ...world.h.deps, store: counted }, options: {} }, person(world), task, {}, { offers: "decision-only", rowProof: true, ...(settledAfterMs === undefined ? {} : { settledAfterMs }) });
  return { reads, pill: served?.standing.pill.key, status: served?.view.status };
}

describe("a task finished for more than a week is a row read from its record alone", () => {
  it("a merged task unchanged for 8 days reads nothing for its facts and still says Merged; the same row without the option reads them", async () => {
    const world = await seed({ workflow: merged(), task: { updatedAt: ago(8) } });
    const deep = await rowReads(world, undefined);
    const settled = await rowReads(world, 7 * DAY);
    expect(settled).toMatchObject({ pill: "merged", status: "done" });
    expect(deep).toMatchObject({ pill: "merged", status: "done" });
    expect(deep.reads).toBeGreaterThan(0);
    expect(settled.reads, JSON.stringify({ deep, settled })).toBeLessThan(deep.reads);
  });

  it("a closed task is read the same way", async () => {
    const world = await seed({ workflow: closed(), task: { updatedAt: ago(30), closedAt: ago(30) } });
    const settled = await rowReads(world, 7 * DAY);
    expect(settled).toMatchObject({ pill: "closed", status: "done" });
    expect(settled.reads).toBeLessThanOrEqual((await rowReads(world, undefined)).reads);
  });

  it("a task merged yesterday still reads its facts, and a task that is not finished is never read from its record alone", async () => {
    const recent = await seed({ workflow: merged(), task: { updatedAt: ago(1) } });
    expect((await rowReads(recent, 7 * DAY)).reads).toBe((await rowReads(recent, undefined)).reads);
    const live = await seed({ workflow: running(), task: { updatedAt: ago(30) } });
    const answer = await rowReads(live, 7 * DAY);
    expect(answer.pill).toBe("working");
    expect(answer.reads).toBe((await rowReads(live, undefined)).reads);
  });
});

describe("a list row is never asked for the take-over offer", () => {
  const peopleHost = (asked: string[]): PeopleHost => ({
    view: async () => undefined,
    canTakeOwnership: async () => { asked.push("canTakeOwnership"); return { peopleRevision: 3 }; },
    takeOwnership: async () => undefined,
  });

  it("the task read is offered it (the host is asked); a row is not (the host is not asked), and every other offer is the same", async () => {
    const world = await seed({ workflow: running() });
    const task = await taskOf(world.h);
    const asked: string[] = [];
    const env = { deps: world.h.deps, options: {}, people: peopleHost(asked) };
    const full = await actionsFor(env, person(world), task);
    expect(asked).toEqual(["canTakeOwnership"]);
    expect(full.map((offer) => offer.id)).toContain("people.take-ownership");
    asked.length = 0;
    const row = await actionsFor(env, person(world), task, undefined, { row: true });
    expect(asked).toEqual([]);
    expect(row.map((offer) => offer.id).sort()).toEqual(full.map((offer) => offer.id).filter((id) => id !== "people.take-ownership").sort());
  });
});

describe("the merge proof is read for every row that waits to be merged, once per task for a request", () => {
  const task = { taskId: TASK_ID, workflow: { revision: 4 } as never, updatedAt: "2026-12-01T10:00:00.000Z" };
  it("any row that waits to be merged asks for it, whatever its reader's moves; any other row does not", () => {
    expect(rowWaitsForMerge({ wait: { code: "READY_TO_MERGE", role: "task owner" } as never })).toBe(true);
    expect(rowWaitsForMerge({ wait: { code: "PLAN_APPROVAL", role: "task owner" } as never })).toBe(false);
    expect(rowWaitsForMerge({ wait: undefined })).toBe(false);
  });

  it("the name follows the task's revision and change time, not the reader, so two readers of one row share one read", async () => {
    const name = rowProofMemoName(task);
    expect(rowProofMemoName({ ...task })).toBe(name);
    expect(rowProofMemoName({ ...task, workflow: { revision: 5 } as never })).not.toBe(name);
    expect(rowProofMemoName({ ...task, updatedAt: "2026-12-02T10:00:00.000Z" })).not.toBe(name);
    expect(rowProofMemoName({ ...task, taskId: "00000000-0000-4000-8000-000000000001" })).not.toBe(name);
    let reads = 0;
    const read = async () => { reads += 1; return { proof: { level: "proven" }, noCi: false }; };
    await withRequestReadMemo(async () => { await memoizedRead(name, read); await memoizedRead(name, read); await memoizedRead(rowProofMemoName({ ...task, workflow: { revision: 5 } as never }), read); });
    expect(reads).toBe(2);
  });
});

describe("a task's standing is worked out once for a request", () => {
  const task = { taskId: TASK_ID, workflow: { revision: 4 } as never, updatedAt: "2026-12-01T10:00:00.000Z", closedAt: undefined };
  const base = { companyId: "org_a", personId: "p1", role: "member", task, options: { offers: "decision-only", rowProof: true } as const };

  it("the name is the same for the same question and changes with the reader, the revision, the change time and how it was asked", () => {
    const name = standingMemoName(base);
    expect(standingMemoName({ ...base })).toBe(name);
    for (const changed of [
      standingMemoName({ ...base, personId: "p2" }), standingMemoName({ ...base, role: "admin" }), standingMemoName({ ...base, companyId: "org_b" }),
      standingMemoName({ ...base, task: { ...task, workflow: { revision: 5 } as never } }), standingMemoName({ ...base, task: { ...task, updatedAt: "2026-12-02T10:00:00.000Z" } }),
      standingMemoName({ ...base, task: { ...task, closedAt: "2026-12-02T10:00:00.000Z" } }), standingMemoName({ ...base, options: { offers: "all" } }), standingMemoName({ ...base, options: { offers: "decision-only" } }),
      standingMemoName({ ...base, options: { ...base.options, settledAfterMs: 1 } }), standingMemoName({ ...base, options: { ...base.options, forms: true } }),
    ]) expect(changed).not.toBe(name);
  });

  it("inside a request the second ask is answered from the first, each given its own copy; the next request asks again", async () => {
    let worked = 0;
    const work = async () => { worked += 1; return { pill: { key: "working" } }; };
    const name = standingMemoName(base);
    const first = await withRequestReadMemo(async () => {
      const a = await memoizedRead(name, work);
      const b = await memoizedRead(name, work);
      a.pill.key = "changed";
      expect(b.pill.key).toBe("working");
      return a;
    });
    expect(worked).toBe(1);
    expect(first.pill.key).toBe("changed");
    await withRequestReadMemo(() => memoizedRead(name, work));
    expect(worked).toBe(2);
  });
});
