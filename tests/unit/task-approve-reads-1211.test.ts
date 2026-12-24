// ONE-PLAN 1210 speed lane (row 153): what one Approve press of the task page's door costs, counted on the real hosted core (the journey world: the real door, the real decision gate, one fake table and one fake bucket).
// A press judges the person once, loads the plan document once and writes one timing line; its refusals are the door's own (the door tests and the plan-decider journeys keep those).
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Judge from "../../packages/broker/src/core/task-actions/judge.js";
import { createJourneyWorld, MAYA, type JourneyWorld } from "../journeys/harness/hosted-core.js";
import { planUntilCard, startTask } from "../journeys/harness/task.js";

// How often the registry judged a press: the door judges it once (`judgeNow`) and hands that judgment on; nothing after it (`judge`: the describe and the perform) judges it again.
const judging = vi.hoisted(() => ({ judgeNow: 0, judge: 0 }));
vi.mock("../../packages/broker/src/core/task-actions/judge.js", async (importOriginal) => {
  const real = await importOriginal<typeof Judge>();
  return {
    ...real,
    judgeNow: (...args: Parameters<typeof real.judgeNow>) => { judging.judgeNow += 1; return real.judgeNow(...args); },
    judge: (...args: Parameters<typeof real.judge>) => { judging.judge += 1; return real.judge(...args); },
  };
});

let world: JourneyWorld | undefined;
afterEach(async () => { await world?.close(); world = undefined; });

interface Counted { table: Record<string, number>; documents: string[]; keys: Record<string, number> }

/** A table key as a shape (ids and digests cut to #), so the reads can be grouped by what they read. */
const shapeOf = (key: Record<string, { S?: string }> | undefined): string => ["pk", "sk"].map((name) => (key?.[name]?.S ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{12,}|org_[0-9a-z]+/gu, "#")).join(" | ");

/** Counts what the table and the bucket are sent while `run` runs: the table's commands by name, the bucket's reads by object key. */
async function counting<T>(w: JourneyWorld, run: () => Promise<T>): Promise<{ result: T } & Counted> {
  const wire = w.harness.storeWire;
  const original = wire.send.bind(wire) as (command: { constructor: { name: string }; input?: unknown }, options?: unknown) => Promise<unknown>;
  const s3 = w.harness.s3 as unknown as { send: (command: { constructor: { name: string }; input?: { Key?: string } }, options?: unknown) => Promise<unknown> };
  const originalS3 = s3.send.bind(s3);
  const counted: Counted = { table: {}, documents: [], keys: {} };
  (wire as { send: unknown }).send = async (command: { constructor: { name: string }; input?: { Key?: Record<string, { S?: string }> } }, options?: unknown) => {
    counted.table[command.constructor.name] = (counted.table[command.constructor.name] ?? 0) + 1;
    if (command.constructor.name === "GetItemCommand") { const shape = shapeOf(command.input?.Key); counted.keys[shape] = (counted.keys[shape] ?? 0) + 1; }
    return await original(command, options);
  };
  s3.send = async (command, options) => { if (command.constructor.name === "GetObjectCommand") counted.documents.push(String(command.input?.Key)); return await originalS3(command, options); };
  try { return { result: await run(), ...counted }; } finally { (wire as { send: unknown }).send = original; s3.send = originalS3; }
}

/** The plan document's own object (not the quality file kept beside it). */
const planDocumentReads = (documents: readonly string[]): number => documents.filter((key) => key.includes("/plan-documents/") && !key.endsWith(".quality.json")).length;

describe("one Approve press of the door", () => {
  it("judges the press once, loads the plan document once, keeps the view in its answer and writes one timing line", async () => {
    world = await createJourneyWorld({ page: true });
    const taskId = await startTask(world);
    await planUntilCard(world, taskId);
    const row = world.taskRow(taskId)!.workflow as unknown as { revision: number; stage: string; state: string };
    expect([row.stage, row.state]).toEqual(["PLAN_REVIEW", "WAITING"]);
    const caller = { developerId: MAYA.developerId, sessionId: "core", name: MAYA.name };
    const requestId = randomUUID();
    const press = () => world!.harness.core.coreTasks!.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/actions/plan.approve`, headers: {}, body: JSON.stringify({ requestId, version: row.revision }) }, caller);
    judging.judgeNow = 0; judging.judge = 0;
    const done = await counting(world, press);
    expect(done.result?.statusCode, done.result?.body).toBe(200);
    // Judged once at the door and handed on: the describe and the move do not judge the same press again (they used to: two more judgments).
    expect(judging).toEqual({ judgeNow: 1, judge: 0 });
    // The plan document is read from storage once for the card's facts, the risk, the decision's own facts and the work breakdown (it was read five times), and the quality file beside it once.
    expect(planDocumentReads(done.documents)).toBe(1);
    expect(done.documents.filter((key) => key.endsWith(".quality.json"))).toHaveLength(1);
    // Reads of the table: it was 113 gets and 6 queries for this press; the answer keeps the view (controller decision 12-11), which costs about 28 gets more than the viewless answer's 55.
    // 92 since the plan card says the limit approving sets (12-23): the card reads the task's cap and the maximum the way the approval does (`limitOnApproval`), two gets more that nothing else in the press shares.
    expect(done.table["GetItemCommand"]).toBeLessThanOrEqual(92);
    // 7 queries since the override rows joined the view: every reader of the view reads the task's OVERRIDE# rows (the page's "Approved anyway by ..." lines), one query no other read of the press covers (CI run 48856263617: 7 was seen, 6 pinned).
    // 8 since the view names the model of each step (op-later-cost): its read of the workspace's operations (`picksOfTask`) comes after the press's own write, which empties the request's read memo, so it is one more query (batch 2 integration, the one extra seen was `model-picks.ts`).
    // 9 since FAKES-PROD (12-13): approving a plan also approves the project's pending fakes, one more query (the project's fixture rows filtered by status, `planFakesOf`) that no other read of the press covers.
    expect(done.table["QueryCommand"]).toBeLessThanOrEqual(9);
    // The decision was made, and the answer still carries the view (old and new Cloud both read it: controller decision 12-11).
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "IMPLEMENT" });
    expect(JSON.parse(done.result!.body)).toHaveProperty("view");
    // One timing line for the press: the action, how it ended and the milliseconds of each step. Fixed words and numbers only.
    const lines = world.coreLogs.filter((entry) => entry["event"] === "core_host.door_press");
    expect(lines).toHaveLength(1);
    const line = lines[0] as { component: string; action: string; outcome: string; totalMs: number; steps: Record<string, number> };
    expect([line.component, line.action, line.outcome]).toEqual(["core-host", "plan.approve", "started"]);
    expect(Object.keys(line.steps).sort()).toEqual(["confirm", "judge", "perform"]);
    expect([line.totalMs, ...Object.values(line.steps)].every((ms) => typeof ms === "number" && ms >= 0)).toBe(true);
    expect(JSON.stringify(line)).not.toContain(taskId);
    // The same press again is answered from the first and writes no second line.
    expect((await press())?.statusCode).toBe(200);
    expect(world.coreLogs.filter((entry) => entry["event"] === "core_host.door_press")).toHaveLength(1);
  });

  it("still refuses at press time: a version the person did not see is stale and nothing is decided, and it is timed too", async () => {
    world = await createJourneyWorld({ page: true });
    const taskId = await startTask(world);
    await planUntilCard(world, taskId);
    const row = world.taskRow(taskId)!.workflow as unknown as { revision: number };
    const caller = { developerId: MAYA.developerId, sessionId: "core", name: MAYA.name };
    const stale = await world.harness.core.coreTasks!.route({ method: "POST", path: `/v1/dev/tasks/${taskId}/actions/plan.approve`, headers: {}, body: JSON.stringify({ requestId: randomUUID(), version: row.revision + 1 }) }, caller);
    expect(stale?.statusCode).toBe(409);
    expect(world.taskRow(taskId)!.workflow).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING" });
    expect(world.coreLogs.filter((entry) => entry["event"] === "core_host.door_press")).toMatchObject([{ action: "plan.approve", outcome: "moved" }]);
  });
});
