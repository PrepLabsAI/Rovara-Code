// Batch A+B L1 (DEEP-CHECK-1215 cluster B), Batch C lane C2: the merge sweep under load. The deployed pass (`createBrokerCoreServices`: per-PR jobs, each on its own store cap, four at once here: see `mergeJobsAtOnce` below) runs once a simulated minute over 10, 50 and 100
// open pull requests whose task records are beta's size (45 KB), on the real verify, reconcile, feedback and Check. Store operations take simulated time (`STORE_OP_MS`), so a pass's 20-second window is spent as on beta.
//
// What the design promises, and these measure:
//   - no job is cut off before its commit (no "merge job cost" line says `cut_before_commit`): each job has its own cap, and one read of each task record per row (`row-task-read.ts`);
//   - the bytes a row reads of its task record, against the same pass with no per-row read (each phase reads the record again);
//   - no row goes unread for longer than X, where X follows from the safety net: a quiet row whose webhooks wake it is polled every `TRACKING_SAFETY_NET_MS` (10 min), the overdue slot reads the longest-overdue rows
//     first, and a pass reads about six rows. So X = the safety net + the time the backlog of rows due with it needs to drain: 100 rows / 6 a pass = 17 passes, so X(100) = 30 minutes and X(50) = 20 minutes. Measured below.
import { beforeEach, describe, expect, it } from "vitest";
import { change, type DocumentKey } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { TRACKING_QUIET_MAX_MS, TRACKING_SAFETY_NET_MS, forgetFeedbackCollections, forgetRateThrottle, quietCapOf, wakeMergeTracking } from "../../packages/broker/src/services/merge-tracking.js";

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); });

const BETA_RECORD_PAD = 45_000;
/** Simulated time one store operation takes (DynamoDB plus the GitHub round trips around it): a row then takes a few seconds of its pass, as on beta. */
const STORE_OP_MS = 40;
const MINUTE = 60_000;
/** X: the longest a row may go unread, from the design above. */
const UNREAD_MAX_MS: Record<number, number> = { 50: 20 * MINUTE, 100: 30 * MINUTE };

async function world(tasks: number) {
  const w = await host();
  w.h.deps.codeHosts = w.registry;
  const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
  const ids = [TASK_ID];
  for (let n = 0; n < tasks - 1; n += 1) {
    const id = `${String(n + 10).padStart(4, "0")}0000-0000-4000-8000-000000000000`;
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
  // The rows of an install whose webhooks reach Rovara (each has been woken once).
  for (const id of ids) await w.h.store.update({ key: recoveryRowKey(id), ops: [change.set("lastHintAt", 1), change.set("lastHintKind", "pull_request")] });
  // Store operations take simulated time from here on.
  for (const method of ["get", "getMany", "query", "put", "update", "delete", "transact"] as const) {
    const original = (w.h.store[method] as (...args: unknown[]) => Promise<unknown>).bind(w.h.store);
    (w.h.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { w.clock.ms += STORE_OP_MS; return await original(...args); };
  }
  const lines: Array<Record<string, unknown>> = [];
  // Batch MR review: this clock moves for every store call of every job, so jobs that run together share its time; more slots here would only slow each job (the deployed function's store calls overlap). The pass keeps the four
  // slots these numbers were measured at; the deployed slot count is proven on overlapping time in merge-own-shortfall-burst-1217.
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, mergeJobsAtOnce: 4, now: () => new Date(w.clock.ms), log: (entry) => { lines.push(entry); } });
  return { ...w, ids, lines, services };
}

/** Runs one pass a simulated minute for `minutes`, and answers when each row was read. */
async function run(w: Awaited<ReturnType<typeof world>>, minutes: number) {
  const start = w.clock.ms;
  const readAt = new Map<string, number[]>();
  for (const id of w.ids) readAt.set(id, []);
  for (let minute = 0; minute < minutes; minute += 1) {
    w.clock.ms = Math.max(w.clock.ms, start + minute * MINUTE);
    await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
    for (const id of w.ids) {
      const last = (await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"];
      const reads = readAt.get(id)!;
      if (typeof last === "number" && last > 0 && reads[reads.length - 1] !== last) reads.push(last);
    }
  }
  const end = w.clock.ms;
  // The longest a row went unread: from the start to its first read, between reads, and from its last read to the end.
  const unread = [...readAt.values()].map((reads) => Math.max(...[start, ...reads, end].slice(1).map((at, index) => at - [start, ...reads][index]!)));
  return { readAt, longestUnreadMs: Math.max(...unread), start, end };
}

describe("the merge sweep under load", () => {
  it("bytes per row: one read of the task record per row, against a read in every phase (beta-sized 45 KB records)", async () => {
    const w = await world(10);
    let metaBytes = 0;
    let metaReads = 0;
    const get = w.h.store.get.bind(w.h.store);
    w.h.store.get = async (key: DocumentKey) => { const found = await get(key); if (key.sk === "META" && key.pk.startsWith("DEVTASK#")) { metaReads += 1; metaBytes += Buffer.byteLength(JSON.stringify(found ?? null)); } return found; };
    await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
    const rows = w.lines.filter((line) => line["event"] === "sweep.row_reads");
    const read = rows.reduce((sum, line) => sum + (line["storeReads"] as number), 0);
    const kept = rows.reduce((sum, line) => sum + (line["keptReads"] as number), 0);
    const perRowAfter = metaBytes / rows.length;
    // Without the row's read, every one of those reads would have gone to the store.
    const perRowBefore = perRowAfter * (read + kept) / read;
    console.log(JSON.stringify({ rows: rows.length, metaReads, storeReadsPerRow: read / rows.length, keptReadsPerRow: kept / rows.length, bytesPerRowAfter: Math.round(perRowAfter), bytesPerRowWithoutRowRead: Math.round(perRowBefore) }));
    // At least one job a slot (this simulated clock moves for every store call of every job at once, so the jobs running together share its time).
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(read / rows.length).toBeLessThanOrEqual(4);
    expect(perRowAfter).toBeLessThan(200_000);
    expect(w.lines.filter((line) => line["event"] === "merge job cost" && line["outcome"] === "cut_before_commit")).toEqual([]);
  }, 120_000);

  it("a pass over 10 due rows never cuts a job off before its commit", async () => {
    const w = await world(10);
    const result = await run(w, 5);
    expect(w.lines.filter((line) => line["event"] === "merge job cost" && line["outcome"] === "cut_before_commit")).toEqual([]);
    for (const reads of result.readAt.values()) expect(reads.length).toBeGreaterThan(0);
  }, 300_000);

  for (const open of [50, 100]) {
    it(`${String(open)} open pull requests: no job is cut off, and no row goes unread for longer than ${String(UNREAD_MAX_MS[open]! / MINUTE)} minutes`, async () => {
      const w = await world(open);
      const minutes = Math.ceil((UNREAD_MAX_MS[open]! + TRACKING_SAFETY_NET_MS) / MINUTE);
      const result = await run(w, minutes);
      const passes = w.lines.filter((line) => line["event"] === "sweep.pass");
      console.log(JSON.stringify({ open, minutes, longestUnreadMin: Math.round(result.longestUnreadMs / 600) / 100, attemptedPerPass: passes.map((line) => line["attempted"]), cutBeforeCommit: w.lines.filter((line) => line["event"] === "merge job cost" && line["outcome"] === "cut_before_commit").map((line) => [line["reason"], line["ms"], line["githubRequests"]]) }));
      expect(w.lines.filter((line) => line["event"] === "merge job cost" && line["outcome"] === "cut_before_commit")).toEqual([]);
      // No starvation: every row was read, and none waited past X.
      for (const reads of result.readAt.values()) expect(reads.length).toBeGreaterThan(0);
      expect(result.longestUnreadMs).toBeLessThanOrEqual(UNREAD_MAX_MS[open]!);
    }, 1_800_000);
  }
});

// B4: GitHub's events drive the sweep; polling is the safety net. A webhook delivery wakes the row (`wakeMergeTracking`: the same monotonic update `hintTrackingRow` makes from a delivery, after the delivery id is
// reserved so a redelivery is no second wake: `aws/github-core-webhooks.ts`).
describe("event-driven sweep", () => {
  it("only a row a webhook has woken gets the slower safety net: a person's press, a Merge or a tier run (no `lastHintKind`) keeps the five-minute poll", () => {
    expect(quietCapOf({ hookWoken: true }, TRACKING_QUIET_MAX_MS)).toBe(TRACKING_SAFETY_NET_MS);
    expect(quietCapOf({ hookWoken: false }, TRACKING_QUIET_MAX_MS)).toBe(TRACKING_QUIET_MAX_MS);
    expect(TRACKING_SAFETY_NET_MS).toBeGreaterThan(TRACKING_QUIET_MAX_MS);
  });
  it("an install with no webhooks: a row woken only by in-process wakes is still polled every five minutes", async () => {
    const w = await world(3);
    const id = w.ids[1]!;
    await w.h.store.update({ key: recoveryRowKey(id), ops: [change.remove("lastHintKind")] });
    await wakeMergeTracking(w.h.store, id, w.clock.ms);
    for (let n = 0; n < 12; n += 1) { w.clock.ms += MINUTE; await w.services["merge-tracking"].pass({ budgetMs: 20_000 }); }
    const row = (await w.h.store.get(recoveryRowKey(id)))!;
    expect(row["lastHintKind"]).toBeUndefined();
    expect(Number(row["nextAttemptAt"]) - Number(row["lastAttemptAt"])).toBeLessThanOrEqual(TRACKING_QUIET_MAX_MS);
  }, 300_000);

  const lastAttempt = async (w: Awaited<ReturnType<typeof world>>, id: string): Promise<number> => Number((await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"] ?? 0);
  /** Passes once a simulated minute until the rows are quiet (a row read three times with nothing new waits longer than a minute). */
  async function settle(w: Awaited<ReturnType<typeof world>>) {
    for (let n = 0; n < 6; n += 1) { w.clock.ms += MINUTE; await w.services["merge-tracking"].pass({ budgetMs: 20_000 }); }
  }

  it("a woken row is read in the next pass, ahead of the quiet rows", async () => {
    const w = await world(8);
    await settle(w);
    const id = w.ids[5]!;
    const before = await lastAttempt(w, id);
    w.clock.ms += 5_000;
    await wakeMergeTracking(w.h.store, id, w.clock.ms);
    w.clock.ms += MINUTE;
    await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(await lastAttempt(w, id)).toBeGreaterThan(before);
  }, 300_000);

  it("a missed event: with no wake at all, a quiet row is still read within the safety net (plus one pass)", async () => {
    const w = await world(4);
    await settle(w);
    const id = w.ids[2]!;
    const before = await lastAttempt(w, id);
    const deadline = before + TRACKING_SAFETY_NET_MS + MINUTE;
    let readAgain = 0;
    while (w.clock.ms < deadline && readAgain === 0) {
      w.clock.ms += MINUTE;
      await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
      const now = await lastAttempt(w, id);
      if (now > before) readAgain = now;
    }
    expect(readAgain).toBeGreaterThan(before);
    expect(readAgain - before).toBeLessThanOrEqual(TRACKING_SAFETY_NET_MS + MINUTE);
  }, 300_000);

  it("duplicate and out-of-order wakes: the hint only grows, the due time never moves later, and the row is read once for them", async () => {
    const w = await world(3);
    await settle(w);
    const id = w.ids[1]!;
    const at = w.clock.ms;
    await wakeMergeTracking(w.h.store, id, at + 2_000);
    // A late delivery of an older event, and the same event twice.
    await wakeMergeTracking(w.h.store, id, at + 1_000);
    await wakeMergeTracking(w.h.store, id, at + 2_000);
    const row = (await w.h.store.get(recoveryRowKey(id)))!;
    expect(row["lastHintAt"]).toBe(at + 2_000);
    expect(row["nextAttemptAt"] as number).toBeLessThanOrEqual(at + 2_000);
    w.clock.ms = at + MINUTE;
    const lines = w.lines.length;
    await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
    const reads = w.lines.slice(lines).filter((line) => line["event"] === "sweep.row_reads").length;
    expect(await lastAttempt(w, id)).toBeGreaterThan(at);
    // One pass, one read of the row (never one per wake).
    expect(reads).toBeLessThanOrEqual(3);
    const after = await lastAttempt(w, id);
    w.clock.ms += MINUTE;
    await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
    // Nothing new since: the row is quiet again, not read on every pass for the old wakes.
    expect(await lastAttempt(w, id)).toBe(after);
  }, 300_000);
});
