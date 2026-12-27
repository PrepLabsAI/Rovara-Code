// Batch C lane C2 (DEEP-CHECK-E2E-AB 2.4 and 2.5, owner decision 1a): the merge sweep runs per-PR jobs, woken by GitHub's events and by a per-company due index, each with its own allowance, committing last in
// one order (the head's standing, then its Check, then the notice). General guarantees over the real verify, reconcile, standing and Check, on the deployed composition (`createBrokerCoreServices`):
//   1. a fault at EVERY store call of a job (a refusal), and a cut by the job's own store cap at every step, leave nothing half shown: the notice implies the Check, the Check implies the standing (and shows it), and a job
//      cut off before its commit leaves the old state exactly; the next job repairs it;
//   2. two companies: another company's 250 open pull requests change nothing about what this company's pass reads, and its new pull request is judged in its first pass;
//   3. one company with 250 open pull requests: every row is judged within a bound (oldest due first: no row is read twice before every row is read once), and a webhook's wake is read in the next job cycle.
import { beforeEach, describe, expect, it } from "vitest";
import { DocumentStoreError, change, companyScoped, type DocumentStore, type OrgId } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { mergeStandingPk } from "../../packages/broker/src/core/merge/merge-standing.js";
import { mergeDueEnrolment, mergeDueEntryOf, mergeDueMoveItems, mergeDuePk, mergeDueSk, mergeDueUpTo } from "../../packages/broker/src/core/merge/merge-due.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { MERGE_COMMIT_RESERVE, MERGE_JOB_MAX, mergeJobBounds, type MergeJobLimits } from "../../packages/broker/src/aws/core-job-pass.js";
import { forgetFeedbackCollections, forgetRateThrottle, wakeMergeTracking } from "../../packages/broker/src/services/merge-tracking.js";
import { rovaraCheckSource } from "../../packages/broker/src/services/rovara-check.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
import { companyShareMinMs, companyStartMinMs, runPerCompany } from "../../packages/broker/src/core-host/jobs.js";
import { makeDue } from "../support/merge-due.js";

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); });

const MINUTE = 60_000;
type World = Awaited<ReturnType<typeof host>>;

/** Puts the world's rows in the company's due index (as the publish step does for a new row) and marks the company's one-time enrolment done, so a pass's store calls are the jobs' own. */
async function enrolAll(w: World, companyId: string, taskIds: readonly string[], atMs = 0): Promise<void> {
  for (const taskId of taskIds) {
    const move = mergeDueMoveItems({ companyId, taskId, fromSk: undefined, to: { band: "T", atMs } });
    expect((await w.h.store.transact(move.items)).applied).toBe(true);
  }
  await w.h.store.put({ item: { pk: companyScoped(companyId, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
}

function servicesOf(w: World, extra: { notified?: string[]; limits?: MergeJobLimits; lines?: Array<Record<string, unknown>>; companyId?: OrgId } = {}) {
  return createBrokerCoreServices({
    companyId: extra.companyId ?? ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost },
    notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), summaryCheck: rovaraCheckSource(),
    notifier: { notify: async (taskId: string) => { extra.notified?.push(taskId); return {}; } },
    ...(extra.limits === undefined ? {} : { mergeJobLimits: extra.limits }), log: (entry) => { extra.lines?.push(entry); },
  });
}

/** The heads' standing and Check records of ORG (never another kind kept in the same partition, such as lane C1's stored proof summaries under `proof#`). */
const headRecords = async (w: World) => (await w.h.store.query({ pk: mergeStandingPk(ORG) })).items.filter((item) => !String(item["sk"]).startsWith("proof#"));

/** What a person sees of the task's head: the stored standing (its digest), the Check the code host shows, and the notices told. */
async function visible(w: World, notified: readonly string[]) {
  const records = await headRecords(w);
  const record = records[0] as { standing?: { digest?: string }; runId?: string; shownStanding?: string } | undefined;
  return { standing: record?.standing?.digest, checks: w.world.prs[0]!.model.summaryChecks.length, shown: record?.runId === undefined ? undefined : record.shownStanding, notified: notified.length };
}

/** The store, with a fault (`DocumentStoreError` "unavailable") at the `at`-th call once armed. */
function faulty(store: DocumentStore) {
  let calls = 0;
  let armed = false;
  let at = 0;
  for (const method of ["get", "getMany", "query", "queryIndex", "put", "update", "delete", "transact"] as const) {
    const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
    (store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      if (armed) { calls += 1; if (calls === at) throw new DocumentStoreError("unavailable", "the store is unavailable"); }
      return await original(...args);
    };
  }
  return { arm(faultAt: number) { calls = 0; at = faultAt; armed = true; }, disarm() { armed = false; }, calls: () => calls };
}

describe("the due index keys", () => {
  it("sort by band, then due time, then task; a key reads back to what made it; a band's bound holds every task due by then", () => {
    const taskId = TASK_ID;
    for (const atMs of [0, 1, 1_794_218_400_000, 999_999_999_999_999]) {
      const sk = mergeDueSk("W", atMs, taskId);
      expect(mergeDueEntryOf(sk)).toEqual({ sk, band: "W", atMs, taskId });
      expect(sk <= mergeDueUpTo("W", atMs)).toBe(true);
      expect(sk > mergeDueUpTo("W", atMs - 1)).toBe(atMs > 0);
    }
    expect(mergeDueSk("T", 5, taskId) < mergeDueSk("T", 50, taskId)).toBe(true);
    expect(mergeDueSk("T", 5, "b") > mergeDueSk("T", 5, "a")).toBe(true);
    for (const bad of ["X#000000000000001#t", "W#1#t", "W#000000000000001#", 5, undefined]) expect(mergeDueEntryOf(bad)).toBeUndefined();
    expect(mergeDuePk(ORG)).toBe(`ORG#${ORG}#MERGE_DUE`);
  });

  it("a move is one transaction: the row names exactly one entry after it, and a move that lost the race to another writer changes nothing", async () => {
    const store = new MemoryDocumentStore({ indexes: [] });
    await store.put({ item: { ...recoveryRowKey(TASK_ID), kind: "tracking", taskId: TASK_ID } });
    const enrol = mergeDueEnrolment(ORG, TASK_ID, 10);
    await store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("dueSk", enrol.rowFields.dueSk), change.set("companyId", ORG)] });
    await store.transact(enrol.items);
    const first = mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: enrol.rowFields.dueSk, to: { band: "T", atMs: 99 } });
    expect((await store.transact(first.items)).applied).toBe(true);
    // A second writer that read the row before the first move: its condition fails, nothing of it lands.
    const stale = mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: enrol.rowFields.dueSk, to: { band: "W", atMs: 5 } });
    expect((await store.transact(stale.items)).applied).toBe(false);
    const entries = (await store.query({ pk: mergeDuePk(ORG) })).items.map((item) => item["sk"]);
    expect(entries).toEqual([first.sk]);
    expect((await store.get(recoveryRowKey(TASK_ID)))?.["dueSk"]).toBe(first.sk);
  });
});

describe("a job's store cap", () => {
  it("is the job's own: two jobs at once each count their own calls, and one that reaches its cap cuts only itself, never a commit it began", async () => {
    const store = new MemoryDocumentStore({ indexes: [] });
    const bounds = mergeJobBounds(store, { operations: 5 + MERGE_COMMIT_RESERVE.operations, items: 1_000, bytes: 1_000_000 });
    const job = (calls: number) => bounds.scope(async (control) => {
      control.phase("read");
      let cut = false;
      for (let n = 0; n < calls; n += 1) await bounds.store.get({ pk: "X", sk: String(n) }).catch(() => { cut = true; });
      return { cut, commit: control.openCommit(), cost: control.cost() };
    });
    const [small, large] = await Promise.all([job(3), job(40)]);
    expect(small).toMatchObject({ cut: false, commit: true, cost: { operations: 3, capHit: false } });
    expect(large).toMatchObject({ cut: true, commit: false, cost: { capHit: true } });
    // Once its commit is open, a job's calls are counted but never cut; its paid store is never cut.
    const committed = await bounds.scope(async (control) => {
      control.phase("read");
      expect(control.openCommit()).toBe(true);
      for (let n = 0; n < 60; n += 1) await bounds.store.get({ pk: "X", sk: String(n) });
      return control.cost();
    });
    expect(committed).toMatchObject({ capHit: false, operations: 60 });
    expect(committed.phases.commit.operations).toBe(60);
    // A store call that FAILED while the job computed: the job never opens its commit.
    const failing = mergeJobBounds({ ...store, indexes: [], get: async () => { throw new DocumentStoreError("unavailable", "down"); } } as unknown as DocumentStore);
    expect(await failing.scope(async (control) => { control.phase("verify"); await failing.store.get({ pk: "X", sk: "1" }).catch(() => undefined); return control.openCommit(); })).toBe(false);
    // Outside a job: the store itself.
    expect(await bounds.store.get({ pk: "X", sk: "1" })).toBeUndefined();
  });
});

describe("commit order under faults (DEEP-CHECK-E2E-AB 2.5, 1)", () => {
  /** A fresh world with the task due, its row enrolled. */
  async function faultWorld(limits?: MergeJobLimits) {
    const w = await host();
    await enrolAll(w, ORG, [TASK_ID]);
    const notified: string[] = [];
    const lines: Array<Record<string, unknown>> = [];
    const services = servicesOf(w, { notified, lines, ...(limits === undefined ? {} : { limits }) });
    return { w, services, notified, lines };
  }
  const outcomeOf = (lines: ReadonlyArray<Record<string, unknown>>): unknown => lines.find((line) => line["event"] === "merge job cost")?.["outcome"];

  it("a clean job commits all three: the standing, the Check showing it, the notice, with one cost line of every phase", async () => {
    const c = await faultWorld();
    await c.services["merge-tracking"].pass({ budgetMs: 20_000 });
    const seen = await visible(c.w, c.notified);
    expect(seen.standing).toBeDefined();
    expect(seen.checks).toBe(1);
    expect(seen.shown).toBe(seen.standing);
    expect(seen.notified).toBe(1);
    const cost = c.lines.filter((line) => line["event"] === "merge job cost");
    expect(cost).toHaveLength(1);
    expect(cost[0]).toMatchObject({ companyId: ORG, taskId: TASK_ID, outcome: "committed" });
    expect(Object.keys(cost[0]!["phases"] as object)).toEqual(["claim", "read", "verify", "feedback", "reconcile", "commit", "settle", "notify"]);
    expect((cost[0]!["phases"] as Record<string, { operations: number }>)["commit"]!.operations).toBeGreaterThan(0);
    expect(cost[0]!["githubRequests"]).toBeGreaterThan(0);
  });

  it("a store fault at every call of the job leaves a prefix of standing, Check, notice (never a Check without its standing, never a notice without both), the old state when cut before the commit, and the next job repairs it", async () => {
    // How many store calls the clean job makes.
    const clean = await faultWorld();
    const counter = faulty(clean.w.h.store);
    counter.arm(Number.MAX_SAFE_INTEGER);
    await clean.services["merge-tracking"].pass({ budgetMs: 20_000 });
    const total = counter.calls();
    const final = await visible(clean.w, clean.notified);
    expect(total).toBeGreaterThan(20);
    let cutBefore = 0;
    for (let at = 1; at <= total; at += 1) {
      const c = await faultWorld();
      const fault = faulty(c.w.h.store);
      fault.arm(at);
      await c.services["merge-tracking"].pass({ budgetMs: 20_000 });
      fault.disarm();
      const seen = await visible(c.w, c.notified);
      const where = `fault at store call ${String(at)} of ${String(total)} (${String(outcomeOf(c.lines))})`;
      expect(seen.checks > 0 ? seen.standing !== undefined : true, where).toBe(true);
      expect(seen.standing !== undefined ? seen.checks > 0 : true, where).toBe(true);
      if (seen.checks > 0 && seen.shown !== undefined) expect(seen.shown, where).toBe(seen.standing);
      expect(seen.notified > 0 ? seen.checks > 0 : true, where).toBe(true);
      if (outcomeOf(c.lines) === "cut_before_commit") { cutBefore += 1; expect(seen, where).toEqual({ standing: undefined, checks: 0, shown: undefined, notified: 0 }); }
      // The next job (the claim brought the row back after its wait) repairs whatever the fault left.
      c.w.clock.ms += 5 * MINUTE;
      await c.services["merge-tracking"].pass({ budgetMs: 20_000 });
      const after = await visible(c.w, c.notified);
      expect({ standing: after.standing, checks: after.checks, shown: after.shown }, where).toEqual({ standing: final.standing, checks: final.checks, shown: final.shown });
    }
    // The faults reached the computing as well as the commit.
    expect(cutBefore).toBeGreaterThan(5);
  }, 600_000);

  it("the job's own store cap, at every step: a job cut by it writes nothing a person sees, and one that began its commit finishes it", async () => {
    const clean = await faultWorld();
    await clean.services["merge-tracking"].pass({ budgetMs: 20_000 });
    const cost = clean.lines.find((line) => line["event"] === "merge job cost")!;
    const used = cost["operations"] as number;
    let cut = 0;
    for (let operations = 1; operations <= used + MERGE_COMMIT_RESERVE.operations + 1; operations += 1) {
      const c = await faultWorld({ operations, items: MERGE_JOB_MAX.items, bytes: MERGE_JOB_MAX.bytes });
      await c.services["merge-tracking"].pass({ budgetMs: 20_000 });
      const seen = await visible(c.w, c.notified);
      const outcome = outcomeOf(c.lines);
      const where = `cap of ${String(operations)} operations (${String(outcome)})`;
      if (outcome === "cut_before_commit") { cut += 1; expect(seen, where).toEqual({ standing: undefined, checks: 0, shown: undefined, notified: 0 }); }
      else { expect(outcome, where).toBe("committed"); expect(seen.standing, where).toBeDefined(); expect(seen.checks, where).toBe(1); expect(seen.notified, where).toBe(1); }
    }
    expect(cut).toBeGreaterThan(0);
  }, 600_000);

  it("a refused standing record holds the Check back in the same job (the order: standing, then Check), and no notice is told", async () => {
    const c = await faultWorld();
    const put = c.w.h.store.put.bind(c.w.h.store);
    c.w.h.store.put = async (request) => { if (request.item["pk"] === mergeStandingPk(ORG) && !String(request.item["sk"]).startsWith("proof#")) throw new DocumentStoreError("unavailable", "refused"); return await put(request); };
    await c.services["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(await visible(c.w, c.notified)).toEqual({ standing: undefined, checks: 0, shown: undefined, notified: 0 });
    expect(outcomeOf(c.lines)).toBe("commit_failed");
  });
});

/** A world of `open` open pull requests of ORG (the service host's task and copies of it), each with its row enrolled in ORG's due index, due at once. */
async function openWorld(open: number) {
  const w = await host();
  w.h.deps.codeHosts = w.registry;
  const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
  const ids = [TASK_ID];
  for (let n = 0; n < open - 1; n += 1) {
    const id = `${String(n + 10).padStart(8, "0")}-0000-4000-8000-000000000000`;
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
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0, quiet: 0, lastAttemptAt: 0, lastHintAt: 1, lastHintKind: "pull_request" } });
    ids.push(id);
  }
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("lastHintAt", 1), change.set("lastHintKind", "pull_request")] });
  await enrolAll(w, ORG, ids);
  return { w, ids };
}

/** Store operations take simulated time from here on (DynamoDB and the GitHub round trips around it), so a pass's window is spent as on beta. */
function slowStore(w: World, opMs: number): void {
  for (const method of ["get", "getMany", "query", "put", "update", "delete", "transact"] as const) {
    const original = (w.h.store[method] as (...args: unknown[]) => Promise<unknown>).bind(w.h.store);
    (w.h.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { w.clock.ms += opMs; return await original(...args); };
  }
}

const lastAttemptOf = async (w: World, id: string): Promise<number> => Number((await w.h.store.get(recoveryRowKey(id)))?.["lastAttemptAt"] ?? 0);

describe("scale (DEEP-CHECK-E2E-AB 2.5, 3)", () => {
  it("two companies: another company's 250 open pull requests change nothing this company's pass reads, and its new pull request is judged in its first pass", async () => {
    const OTHER = "org_aaaaaaaaaaaaaaaaaaaa";
    const cost = async (otherOpen: number) => {
      const w = await host();
      await enrolAll(w, ORG, [TASK_ID]);
      // The other company's open pull requests: their rows and their due entries, all due now.
      for (let n = 0; n < otherOpen; n += 1) {
        const id = `${String(n + 10).padStart(8, "0")}-1111-4111-8111-111111111111`;
        await w.h.store.put({ item: { ...recoveryRowKey(id), kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0 } });
        await w.h.store.put({ item: { ...coreTaskMarkKey(id), taskId: id, orgId: OTHER } });
      }
      await enrolAll(w, OTHER, Array.from({ length: otherOpen }, (_, n) => `${String(n + 10).padStart(8, "0")}-1111-4111-8111-111111111111`));
      const lines: Array<Record<string, unknown>> = [];
      const services = servicesOf(w, { lines });
      let operations = 0;
      let items = 0;
      const query = w.h.store.query.bind(w.h.store);
      w.h.store.query = async (request) => { const page = await query(request); operations += 1; items += page.items.length; return page; };
      await services["merge-tracking"].pass({ budgetMs: 20_000 });
      const job = lines.find((line) => line["event"] === "merge job cost");
      return { operations, items, job, judged: (await headRecords(w)).length };
    };
    const alone = await cost(0);
    const crowded = await cost(250);
    expect(alone.judged).toBe(1);
    expect(crowded.judged).toBe(1);
    expect(crowded.job).toMatchObject({ taskId: TASK_ID, outcome: "committed" });
    // The pass's reads (its due index, the job's own) are the same whatever the other company has open.
    expect(crowded.operations).toBe(alone.operations);
    expect(crowded.items).toBe(alone.items);
  }, 300_000);

  it("250 open pull requests in one company: every row is judged within the bound that follows from the jobs a pass runs (oldest due first, the two bands in turn), and a webhook's wake is read in the next pass", async () => {
    const { w, ids } = await openWorld(250);
    slowStore(w, 10);
    const lines: Array<Record<string, unknown>> = [];
    const services = servicesOf(w, { lines });
    const reads = new Map<string, number>(ids.map((id) => [id, 0]));
    const firstReadPass = new Map<string, number>();
    let passes = 0;
    let woken: string | undefined;
    let wokenReadIn: number | undefined;
    const start = w.clock.ms;
    while (firstReadPass.size < ids.length && passes < 200) {
      w.clock.ms = Math.max(w.clock.ms, start + passes * MINUTE);
      // Halfway through, a webhook wakes the row due last (it would be read last of all).
      if (woken === undefined && firstReadPass.size >= ids.length / 2) {
        woken = ids.filter((id) => !firstReadPass.has(id)).at(-1)!;
        await wakeMergeTracking(w.h.store, woken, w.clock.ms);
        wokenReadIn = passes;
      }
      const before = new Map(await Promise.all(ids.map(async (id) => [id, await lastAttemptOf(w, id)] as const)));
      await services["merge-tracking"].pass({ budgetMs: 20_000 });
      for (const id of ids) {
        if (await lastAttemptOf(w, id) === before.get(id)) continue;
        reads.set(id, reads.get(id)! + 1);
        if (!firstReadPass.has(id)) firstReadPass.set(id, passes);
      }
      if (woken !== undefined && wokenReadIn === passes) expect(firstReadPass.get(woken), "the woken row is read in the next pass").toBe(passes);
      passes += 1;
    }
    expect(firstReadPass.size).toBe(ids.length);
    const jobsPerPass = lines.filter((line) => line["event"] === "sweep.pass").map((line) => line["attempted"] as number);
    const least = Math.min(...jobsPerPass.slice(0, -1));
    // The bound: a pass runs at least `least` jobs, and takes the woken and the timed bands in turn, oldest due first in each, so the timed rows (every row here not yet read) have at least half of every pass: the last
    // row is judged by pass ceil(250 / floor(least / 2)).
    expect(least).toBeGreaterThan(1);
    const bound = Math.ceil(ids.length / Math.floor(least / 2));
    console.log(JSON.stringify({ passes, least, bound, lastFirstRead: Math.max(...firstReadPass.values()), readTwiceOrMore: [...reads.values()].filter((n) => n > 1).length }));
    expect(Math.max(...firstReadPass.values())).toBeLessThanOrEqual(bound);
    // Nothing was cut off by an allowance, and every job wrote one cost line.
    expect(lines.filter((line) => line["event"] === "merge job cost" && line["outcome"] === "cut_before_commit")).toEqual([]);
    expect(lines.filter((line) => line["event"] === "merge job cost").length).toBe(jobsPerPass.reduce((sum, n) => sum + n, 0));
  }, 1_200_000);
});

describe("a scheduled run shares its time between companies (core-host/jobs.ts runPerCompany)", () => {
  it("three companies, one with 250 due rows: in the first run each of the other two has its new pull request judged, whichever company goes first", async () => {
    const BUSY = ORG;
    const QUIET = ["org_bbbbbbbbbbbbbbbbbbbb", "org_cccccccccccccccccccc"] as OrgId[];
    for (const rotation of [0, 1, 2]) {
      const w = await host();
      const original = (await w.h.store.get(taskKey(TASK_ID)))!;
      const mark = (await w.h.store.get(coreTaskMarkKey(TASK_ID)))!;
      // The busy company: 250 due rows (copies of its task; their jobs run and settle, each costing store calls).
      for (let n = 0; n < 250; n += 1) {
        const id = `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
        await w.h.store.put({ item: { ...original, ...taskKey(id), taskId: id, workflow: { ...(original["workflow"] as Record<string, unknown>), taskId: id } } });
        await w.h.store.put({ item: { ...mark, ...coreTaskMarkKey(id), taskId: id } });
        await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0 } });
        await makeDue(w.h.store, BUSY, id);
      }
      await w.h.store.put({ item: { pk: companyScoped(BUSY, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
      // Each quiet company: one new pull request, enrolled as the publish step does.
      const quietTasks = new Map<string, string>();
      for (const [index, companyId] of QUIET.entries()) {
        const id = `${String(index + 1).repeat(8)}-9999-4999-8999-999999999999`;
        await w.h.store.put({ item: { ...original, ...taskKey(id), taskId: id, companyId, workflow: { ...(original["workflow"] as Record<string, unknown>), taskId: id } } });
        await w.h.store.put({ item: { ...mark, ...coreTaskMarkKey(id), taskId: id, orgId: companyId } });
        await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: w.clock.ms } });
        await makeDue(w.h.store, companyId, id, w.clock.ms, "W");
        await w.h.store.put({ item: { pk: companyScoped(companyId, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
        quietTasks.set(companyId, id);
      }
      // Store calls slow enough that the busy company's jobs would use every second they are given (beta's rows take 6 to 9 s each).
      slowStore(w, 150);
      const lines: Array<Record<string, unknown>> = [];
      const servicesFor = (companyId: OrgId) => createBrokerCoreServices({ companyId, flow: { ...w.h.flow, deps: { ...w.h.deps, companyId } }, registry: w.registry, ciMode: async () => "their_ci_fix" as const,
        repository: w.world.host.repository, people: w.people, now: () => new Date(w.clock.ms), log: (entry) => { lines.push({ ...entry, companyId }); } });
      const services = new Map<string, ReturnType<typeof servicesFor>>([BUSY, ...QUIET].map((companyId) => [companyId, servicesFor(companyId)]));
      // The deployed run: a 20 s budget for every company together, each company's pass told the time it may use.
      const reports = await runPerCompany([BUSY, ...QUIET], async (companyId, leftMs) => await services.get(companyId)!["merge-tracking"].pass({ budgetMs: leftMs }), { rotation, budgetMs: 20_000, nowMs: () => w.clock.ms });
      expect(reports.map((entry) => entry.outcome), `rotation ${String(rotation)}`).toEqual(["ran", "ran", "ran"]);
      for (const [companyId, taskId] of quietTasks) {
        expect(lines.find((line) => line["event"] === "merge job cost" && line["taskId"] === taskId), `${companyId}, rotation ${String(rotation)}`).toBeDefined();
        expect(Number((await w.h.store.get(recoveryRowKey(taskId)))?.["lastAttemptAt"] ?? 0), `${companyId}, rotation ${String(rotation)}`).toBeGreaterThan(0);
      }
      // The busy company ran jobs too, within its share.
      expect(lines.filter((line) => line["event"] === "merge job cost" && line["companyId"] === BUSY).length).toBeGreaterThan(0);
    }
  }, 600_000);
});

describe("each pull request of a job commits on its own (review of #2243)", () => {
  /** The head records of each repository's pull request: whether its standing is stored and how many Checks its code host shows. */
  async function perPullRequest(w: World) {
    const records = (await w.h.store.query({ pk: mergeStandingPk(ORG) })).items.filter((item) => item["entityType"] === "ROVARA_CHECK");
    return Object.fromEntries(w.world.prs.map((pr) => [pr.repositoryId, { standing: records.some((item) => item["repositoryId"] === pr.repositoryId && item["standing"] !== undefined), checks: pr.model.summaryChecks.length }]));
  }

  it("a task of three pull requests whose second pull request's read fails commits the first whole and nothing of the second (or of any after it), tells no notice of the second, and the next job finishes them", async () => {
    const clean = await host({ repositories: ["app", "docs", "lib"] });
    await enrolAll(clean, ORG, [TASK_ID]);
    await servicesOf(clean)["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(await perPullRequest(clean)).toEqual({ app: { standing: true, checks: 1 }, docs: { standing: true, checks: 1 }, lib: { standing: true, checks: 1 } });

    const w = await host({ repositories: ["app", "docs", "lib"] });
    await enrolAll(w, ORG, [TASK_ID]);
    const lines: Array<Record<string, unknown>> = [];
    const get = w.h.store.get.bind(w.h.store);
    let failed = false;
    // The pull requests are read in repository order (app, docs, lib): the second one's tracking item read fails once.
    w.h.store.get = async (key) => { if (!failed && key.sk.startsWith("MERGE_TRACKING#docs")) { failed = true; throw new DocumentStoreError("unavailable", "the store is unavailable"); } return await get(key); };
    await servicesOf(w, { lines })["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(failed).toBe(true);
    expect(await perPullRequest(w)).toEqual({ app: { standing: true, checks: 1 }, docs: { standing: false, checks: 0 }, lib: { standing: false, checks: 0 } });
    expect(lines.find((line) => line["event"] === "merge job cost")).toMatchObject({ outcome: "partly_committed" });
    // The row is read again in one poll, and that job commits the rest.
    w.clock.ms += 2 * MINUTE;
    await servicesOf(w)["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(await perPullRequest(w)).toEqual({ app: { standing: true, checks: 1 }, docs: { standing: true, checks: 1 }, lib: { standing: true, checks: 1 } });
  }, 120_000);
});

describe("a job cut by its store cap resumes at the pull request it stopped at (review of #2243)", () => {
  const standings = async (w: World): Promise<number> => (await w.h.store.query({ pk: mergeStandingPk(ORG) })).items.filter((item) => item["entityType"] === "ROVARA_CHECK" && item["standing"] !== undefined).length;

  it("a task whose job's store cap is reached after one pull request still reaches all of its pull requests over successive jobs, at every cap from one pull request's cost up", async () => {
    // One pull request's whole cost (the least cap a job commits one with), from a task of one.
    let least = 0;
    for (let operations = 1; operations <= 400 && least === 0; operations += 1) {
      const w = await host();
      await enrolAll(w, ORG, [TASK_ID]);
      const lines: Array<Record<string, unknown>> = [];
      await servicesOf(w, { lines, limits: { operations, items: MERGE_JOB_MAX.items, bytes: MERGE_JOB_MAX.bytes } })["merge-tracking"].pass({ budgetMs: 20_000 });
      if (lines.find((line) => line["event"] === "merge job cost")?.["outcome"] === "committed") least = operations;
    }
    expect(least).toBeGreaterThan(0);
    let partly = 0;
    for (const operations of [least, least + 8, least + 24, least + 48, least + 96]) {
      const w = await host({ repositories: ["app", "docs", "lib"] });
      await enrolAll(w, ORG, [TASK_ID]);
      const limits = { operations, items: MERGE_JOB_MAX.items, bytes: MERGE_JOB_MAX.bytes };
      let jobs = 0;
      while (await standings(w) < 3 && jobs < 6) {
        const lines: Array<Record<string, unknown>> = [];
        await servicesOf(w, { lines, limits })["merge-tracking"].pass({ budgetMs: 20_000 });
        if (lines.some((line) => line["event"] === "merge job cost" && line["outcome"] === "partly_committed")) partly += 1;
        jobs += 1;
        w.clock.ms += 10 * MINUTE;
      }
      // Each job commits the pull requests its cap lets it, from where the last one stopped: three pull requests take at most three jobs.
      expect(await standings(w), `cap of ${String(operations)} operations after ${String(jobs)} jobs`).toBe(3);
      expect(jobs, `cap of ${String(operations)} operations`).toBeLessThanOrEqual(3);
    }
    // The cut was real (a job that stopped part-way) for the tight caps.
    expect(partly).toBeGreaterThan(0);
  }, 600_000);

  it("the row's cursor stays on the cut pull request (written outside the cut job's cap) and returns to the first when the task is read to its end", async () => {
    const w = await host({ repositories: ["app", "docs", "lib"] });
    await enrolAll(w, ORG, [TASK_ID]);
    const get = w.h.store.get.bind(w.h.store);
    let failed = false;
    w.h.store.get = async (key) => { if (!failed && key.sk.startsWith("MERGE_TRACKING#docs")) { failed = true; throw new PassBudgetExhausted(); } return await get(key); };
    await servicesOf(w)["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(failed).toBe(true);
    expect((await w.h.store.get(recoveryRowKey(TASK_ID)))?.["trackingCursor"]).toBe(1);
    w.clock.ms += 2 * MINUTE;
    await servicesOf(w)["merge-tracking"].pass({ budgetMs: 20_000 });
    expect(await standings(w)).toBe(3);
    expect((await w.h.store.get(recoveryRowKey(TASK_ID)))?.["trackingCursor"] ?? 0).toBe(0);
  }, 120_000);
});

describe("each pull request's commit is clean (review of #2243): a fault at any store call of a three-pull-request job", () => {
  const digests = async (w: World) => {
    const records = (await w.h.store.query({ pk: mergeStandingPk(ORG) })).items.filter((item) => item["entityType"] === "ROVARA_CHECK");
    return Object.fromEntries(w.world.prs.map((pr) => {
      const record = records.find((item) => item["repositoryId"] === pr.repositoryId) as { standing?: { digest?: string } } | undefined;
      return [pr.repositoryId, { standing: record?.standing?.digest, checks: pr.model.summaryChecks.length }];
    }));
  };
  it("leaves each head either as it was or with exactly the standing (and its Check) a clean job computes: never a standing from a partial read", async () => {
    const clean = await host({ repositories: ["app", "docs", "lib"] });
    await enrolAll(clean, ORG, [TASK_ID]);
    // Every standing a clean job stores for a head. A task's pull requests are read one after another, so a head read before the others had changed is stored from their items as they stood (not ready), and stated again
    // from the items as they are once the rest of the pass has changed them: a job that faults between the two leaves the first, which is a complete read too. Never a standing outside these.
    const storedBy: Record<string, Set<string>> = {};
    const put = clean.h.store.put.bind(clean.h.store);
    clean.h.store.put = async (request) => {
      const item = request.item as { entityType?: string; repositoryId?: string; standing?: { digest?: string } };
      if (item.entityType === "ROVARA_CHECK" && typeof item.repositoryId === "string" && typeof item.standing?.digest === "string") (storedBy[item.repositoryId] ??= new Set()).add(item.standing.digest);
      return await put(request);
    };
    const counter = faulty(clean.h.store);
    counter.arm(Number.MAX_SAFE_INTEGER);
    await servicesOf(clean)["merge-tracking"].pass({ budgetMs: 20_000 });
    const total = counter.calls();
    const want = await digests(clean);
    for (const pr of Object.values(want)) expect(pr.standing).toBeDefined();
    for (let at = 1; at <= total; at += 1) {
      const w = await host({ repositories: ["app", "docs", "lib"] });
      await enrolAll(w, ORG, [TASK_ID]);
      const fault = faulty(w.h.store);
      fault.arm(at);
      await servicesOf(w)["merge-tracking"].pass({ budgetMs: 20_000 });
      const seen = await digests(w);
      for (const [repositoryId, head] of Object.entries(seen)) {
        const where = `fault at store call ${String(at)} of ${String(total)}: ${repositoryId}`;
        if (head.standing !== undefined) expect([...(storedBy[repositoryId] ?? [])], where).toContain(head.standing);
        expect(head.checks > 0 ? head.standing !== undefined : true, where).toBe(true);
      }
    }
  }, 900_000);
});

describe("a company is deferred only when the job's essential first step cannot fit (review of #2243)", () => {
  const companies = Array.from({ length: 5 }, (_, n) => `org_${String.fromCharCode(97 + n).repeat(20)}`);

  it("notify-deliver, five companies, the first of them using 9 s of the 20 s pass: every company's notices are delivered in the same run", async () => {
    const budgetMs = 20_000;
    const floor = companyShareMinMs({ name: "notify-deliver" });
    const start = companyStartMinMs({ name: "notify-deliver" });
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(floor);
    for (let rotation = 0; rotation < companies.length; rotation += 1) {
      let clock = 0;
      const delivered: string[] = [];
      let first = true;
      const reports = await runPerCompany(companies, async (companyId, leftMs) => {
        // The notices (one second) are delivered whenever the company is run; the first company's other work takes 9 s, the others' none (their reconciles skip below their own minimums).
        delivered.push(companyId);
        clock += first ? 9_000 : 1_000;
        first = false;
        return { leftMs };
      }, { rotation, budgetMs, nowMs: () => clock, minShareMs: floor, minStartMs: start });
      expect(reports.map((entry) => entry.outcome), `rotation ${String(rotation)}`).toEqual(companies.map(() => "ran"));
      expect(delivered, `rotation ${String(rotation)}`).toHaveLength(companies.length);
      // A company run with less than the share floor is told exactly what is left (never more than there is).
      for (const entry of reports) expect((entry.report as { leftMs: number }).leftMs).toBeLessThanOrEqual(budgetMs);
    }
  });

  it("a company is deferred only below the start minimum: with less left than a delivery needs it waits, with that much left it runs with what is left", async () => {
    const floor = companyShareMinMs({ name: "notify-deliver" });
    const start = companyStartMinMs({ name: "notify-deliver" });
    for (const left of [start - 1, start, floor - 1, floor]) {
      let clock = 0;
      const told: number[] = [];
      const reports = await runPerCompany(companies.slice(0, 2), async (_companyId, leftMs) => { told.push(leftMs); clock += 20_000 - left; return {}; }, { rotation: 0, budgetMs: 20_000, nowMs: () => clock, minShareMs: floor, minStartMs: start });
      expect(reports[0]!.outcome).toBe("ran");
      expect(reports[1]!.outcome, `left ${String(left)}`).toBe(left >= start ? "ran" : "deferred");
      if (left >= start) expect(told[1], `left ${String(left)}`).toBe(left);
    }
  });

  it("the start minimum never exceeds the share floor, for any job (the merge and tier passes keep their floors)", () => {
    for (const name of ["merge-tracking", "tier-checks", "notify-deliver", "session-sweep"]) expect(companyStartMinMs({ name })).toBeLessThanOrEqual(companyShareMinMs({ name }));
    expect(companyStartMinMs({ name: "merge-tracking" })).toBe(companyShareMinMs({ name: "merge-tracking" }));
  });
});

describe("a scheduled run never gives a company less than the job's least useful time (review of #2243)", () => {
  it("ten busy companies: every company is run with at least the job's floor within a bounded number of runs, none is ever cut short of it, and time a company leaves goes to the next", async () => {
    const companies = Array.from({ length: 10 }, (_, n) => `org_${String.fromCharCode(97 + n).repeat(20)}`);
    for (const job of ["merge-tracking", "tier-checks", "notify-deliver"] as const) {
      const floor = companyShareMinMs({ name: job });
      expect(floor).toBeGreaterThan(0);
      const budgetMs = 20_000;
      const perRun = Math.floor(budgetMs / floor);
      // Each company served in turn: the start moves one company a run, so a company waits at most (companies - per run) runs.
      const bound = companies.length - perRun + 1;
      const lastRun = new Map<string, number>();
      let clock = 0;
      for (let run = 0; run < 3 * companies.length; run += 1) {
        const given: number[] = [];
        // A busy company uses every millisecond it is given.
        const reports = await runPerCompany(companies, async (companyId, leftMs) => { given.push(leftMs); clock += leftMs; lastRun.set(companyId, run); return {}; }, { rotation: run, budgetMs, nowMs: () => clock, minShareMs: floor });
        for (const share of given) expect(share, `${job} run ${String(run)}`).toBeGreaterThanOrEqual(floor);
        expect(reports.filter((entry) => entry.outcome === "ran").length).toBe(perRun);
        if (run >= bound) for (const companyId of companies) expect(run - (lastRun.get(companyId) ?? -Infinity), `${job}: ${companyId} at run ${String(run)}`).toBeLessThan(bound);
      }
      // A company that uses nothing passes its share on: when the nine before it are idle, the last company of the run is given all that is left of the budget.
      const told = new Map<string, number>();
      const quick = await runPerCompany(companies, async (companyId, leftMs) => { told.set(companyId, leftMs); return {}; }, { rotation: 0, budgetMs, nowMs: () => clock, minShareMs: floor });
      expect(quick.every((entry) => entry.outcome === "ran")).toBe(true);
      expect(told.get(quick.at(-1)!.companyId)).toBe(budgetMs);
    }
  });
});
