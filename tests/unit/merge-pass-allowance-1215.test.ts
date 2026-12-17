// Beta 2026-12-15 (E2E 15c): the merge pass's store allowance (`CORE_PASS_MAX_BYTES`, 4 MiB) ran out in nearly every pass (`sweep.allowance_spent`: 45 rows cut off mid-read in 40 passes, 19:15 to 19:55), and five
// pull requests sat at "checking" for 20 to 37 minutes. Measured on the pass's store: one row's read read its task record (`DEVTASK#<id>` / `META`, 30 to 50 KB on beta; R1's was 39.8 KB) about fourteen times,
// about 550 KB a row, so the six rows of a three-lane pass needed more than the whole allowance. These run the deployed pass (`createBrokerCoreServices`, its bounded store, three lanes) on the real verify, reconcile and
// feedback over records of beta's size.
import { beforeEach, expect, it } from "vitest";
import { change, when, type DocumentKey } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, readTaskFresh } from "../../packages/broker/src/core/task-flow/reads.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { inRowRead, rowTaskReads } from "../../packages/broker/src/core/merge/row-task-read.js";
import { MERGE_JOBS_AT_ONCE, forgetFeedbackCollections, forgetRateThrottle } from "../../packages/broker/src/services/merge-tracking.js";

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); });

/** A task record of beta's size: the fixture's record and 45 KB of the plan, critique and check history a real task carries. */
const BETA_RECORD_PAD = 45_000;

async function world(tasks: number) {
  const w = await host();
  w.h.deps.codeHosts = w.registry;
  const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
  const ids = [TASK_ID];
  for (let n = 0; n < tasks - 1; n += 1) {
    const id = `${String(n + 10).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
    // A pull request of its own on the same repository, linked to this task, as a real task has.
    const model = w.world.prs[0]!.model;
    const branch = `agentx/${id}`;
    const head = model.commit(branch, { [`src/t${String(n)}.ts`]: `export const t = ${String(n)};\n` });
    const { cr } = model.reconcile({ sourceBranch: branch, targetBranch: "main", title: `Task ${String(n)}` });
    model.setChecks(head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: String(100 + n) }]);
    const workflow = JSON.parse(JSON.stringify(meta["workflow"])) as { taskId: string; pullRequests: Array<Record<string, unknown>> };
    const pullRequests = workflow.pullRequests.map((pr) => ({ ...pr, number: Number(cr.id), headSha: head, url: model.crUrl(cr.id) }));
    await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id, sessionId: `ses_${String(n).padStart(20, "0")}`, workflow: { ...workflow, taskId: id, pullRequests } } });
    await w.h.store.transact([linkedChangeRequestStep({ hostKind: "github", repositoryAddress: "https://github.com/acme/app", changeRequestId: cr.id, repositoryId: "app", number: Number(cr.id), url: model.crUrl(cr.id), taskId: id, workspaceId: "ws-1", candidateDigest: "c".repeat(64), createdAt: new Date(w.clock.ms).toISOString() })!]);
    await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0, quiet: 0, lastAttemptAt: 0, lastHintAt: 0 } });
    ids.push(id);
  }
  for (const id of ids) await w.h.store.update({ key: taskKey(id), ops: [change.set("history", "h".repeat(BETA_RECORD_PAD))] });
  const lines: Array<Record<string, unknown>> = [];
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), log: (entry) => { lines.push(entry); } });
  return { ...w, ids, lines, services };
}

it("a pass over nine due rows with task records of beta's size runs every job it plans to the end, none cut off by its job's cap (C2: each job has its own), and the next pass the rest", async () => {
  const w = await world(9);
  const report = await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
  const jobs = w.lines.filter((line) => line["event"] === "merge job cost");
  expect(jobs.filter((line) => line["outcome"] === "cut_before_commit")).toEqual([]);
  expect(jobs.every((line) => line["capHit"] === false)).toBe(true);
  const pass = w.lines.find((line) => line["event"] === "sweep.pass")!;
  // Measured before C2: the nine rows' reads of their records alone were 3.98 MB of the 4.03 MB the shared pass allowance had. Each job now has a cap of its own, and the largest job used a small part of it.
  // MERGE_JOBS_AT_ONCE job slots, two jobs of at least ROW_MIN_MS each in the 17 s window: sixteen planned (Batch MR review: eight slots, was four and eight planned, the ninth the next pass's first), so all nine run.
  expect(pass).toMatchObject({ slots: MERGE_JOBS_AT_ONCE, candidates: 9, attempted: 9, deferred: 0 });
  expect(report).toMatchObject({ attempted: 9 });
  w.clock.ms += 60_000;
  await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
  for (const id of w.ids) expect((await w.h.store.get(recoveryRowKey(id)))!["lastAttemptAt"]).toBeGreaterThan(0);
  expect(Math.max(...jobs.map((line) => line["bytes"] as number))).toBeLessThan(1024 * 1024);
  // Every row read was settled as a finished read (no claim left on it).
  for (const id of w.ids) {
    const row = (await w.h.store.get(recoveryRowKey(id)))!;
    if ((row["lastAttemptAt"] ?? 0) !== 0) expect(row["lastFailure"]).toBeUndefined();
  }
});

it("the pass reads each task record from the store once per row, not about fourteen times (Batch A L1: the row is the read's lifetime)", async () => {
  const w = await world(1);
  let reads = 0;
  const get = w.h.store.get.bind(w.h.store);
  w.h.store.get = async (key: DocumentKey) => { if (key.pk === `DEVTASK#${TASK_ID}` && key.sk === "META") reads += 1; return await get(key); };
  await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
  expect(w.lines.find((line) => line["event"] === "sweep.pass")).toMatchObject({ attempted: 1 });
  // The pick's read, the read after a write of the row's own (the verify phase, the tracking commit), and the fresh read before "ready" is said or stored. About fourteen before #2223; at most six with its memo.
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThanOrEqual(4);
  const cost = w.lines.find((line) => line["event"] === "sweep.row_reads")!;
  expect(cost["storeReads"]).toBe(reads);
  expect(cost["keptReads"] as number).toBeGreaterThan(reads);
});

it("a row's read is never answered from another row, is dropped by the row's own write (applied or not), and a fresh read asks the store and answers the reads after it", async () => {
  const w = await host();
  const store = rowTaskReads(w.h.store);
  const key = taskKey(TASK_ID);
  // Outside a row nothing is kept.
  await store.get(key);
  await w.h.store.update({ key, ops: [change.set("title", "outside")] });
  expect((await store.get(key))!["title"]).toBe("outside");
  await inRowRead(async () => {
    const first = (await store.get(key))!;
    first["title"] = "changed by a caller";
    expect((await store.get(key))!["title"]).toBe("outside");
    // Another writer's change is not seen by the row's plain reads (its writes are compare-and-set) ...
    await w.h.store.update({ key, ops: [change.set("title", "elsewhere")] });
    expect((await readTask({ store }, TASK_ID))?.title).toBe("outside");
    // ... but a fresh read asks the store, and its answer is what the next reads get.
    expect((await readTaskFresh({ store }, TASK_ID))?.title).toBe("elsewhere");
    expect((await store.get(key))!["title"]).toBe("elsewhere");
    // The row's own write drops it, and so does one that failed its condition.
    await store.update({ key, ops: [change.set("title", "written")] });
    expect((await store.get(key))!["title"]).toBe("written");
    await w.h.store.update({ key, ops: [change.set("title", "raced")] });
    await store.update({ key, ops: [change.set("title", "x")], condition: when.eq("title", "nope") }).catch(() => undefined);
    expect((await store.get(key))!["title"]).toBe("raced");
  });
  // A second row reads the store again.
  await w.h.store.update({ key, ops: [change.set("title", "next row")] });
  const { value, cost } = await inRowRead(async () => (await store.get(key))!["title"]);
  expect(value).toBe("next row");
  expect(cost).toMatchObject({ storeReads: 1, keptReads: 0 });
  // Other keys are never kept.
  await inRowRead(async () => {
    const other = recoveryRowKey(TASK_ID);
    await store.get(other);
    await w.h.store.update({ key: other, ops: [change.set("attempts", 7)] });
    expect((await store.get(other))!["attempts"]).toBe(7);
  });
});

it("a task another writer closes in the middle of its row is read from the store for the decision: the pull request is not called ready on the row's earlier read", async () => {
  const w = await world(1);
  // The worker callback or a person's stop closes the task while the row is being read: here when the reconcile reads the row's tracking cursor, after it read the task once and before it decides on the pull request
  // (`trackTask`), after the row's one read of the record and after its last write to it.
  const update = w.h.store.update.bind(w.h.store);
  const get = w.h.store.get.bind(w.h.store);
  let verified = false;
  let closed = false;
  w.h.store.update = async (request) => { if (request.key.sk.startsWith("VERIFIED_FILES#")) verified = true; return await update(request); };
  w.h.store.get = async (key: DocumentKey) => {
    if (verified && !closed && key.pk === "WORKFLOW_MERGE_RECOVERY") { closed = true; await update({ key: taskKey(TASK_ID), ops: [change.set("closedAt", new Date(w.clock.ms).toISOString())] }); }
    return await get(key);
  };
  await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
  expect(closed).toBe(true);
  // "Ready" is said only on a fresh read of a task that still waits: the row's earlier read of the record is never what a closed task is called ready on.
  const said = await w.h.store.query({ pk: `DEVTASK#${TASK_ID}`, sk: { op: "beginsWith", prefix: "CODE_MILESTONE#pr_ready" } });
  expect(said.items).toEqual([]);
});
