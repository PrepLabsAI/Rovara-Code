// Follow-up (2026-12-27, beta task with 160 operations): one merge job read the task's list of operations (about 1.8 MB: the proof's reader of AI behaviour checks pages every operation row of the workspace) three times, by
// verify, by the standing's facts and by the Check's verdict, so the job's 4 MiB store cap was spent before its commit ended (`partly_committed`, reason `store_cap`). The list (ids and times: they never change) is now read once for
// one job and one task, and used again only while the task's workflow revision is the one it was read under. Artifacts are never shared: each read goes to the store.
import { describe, expect, it } from "vitest";
import { change, companyScoped } from "@agentx/contracts";
import { PROMPT_CHECKS_ARTIFACT, promptCaseOutcomeOf, promptChecksDigestOf, type PromptChecksArtifact, type PromptCheck, type PromptRunner } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { inRowRead, rowShared, rowTaskReads } from "../../packages/broker/src/core/merge/row-task-read.js";
import { promptChecksOfTask } from "../../packages/broker/src/core/proof/prompt-checks-reader.js";
import { taskKey, workspacePartition } from "../../packages/broker/src/core/task-flow/keys.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
import { MERGE_JOB_MAX } from "../../packages/broker/src/aws/core-job-pass.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { rovaraCheckSource } from "../../packages/broker/src/services/rovara-check.js";
import { forgetFeedbackCollections, forgetRateThrottle } from "../../packages/broker/src/services/merge-tracking.js";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";

const OWNER = "owner_1";
const WORKSPACE = "ws-1";
const OTHER_TASK = "22222222-2222-4222-8222-222222222222";
const RUNNER: PromptRunner = { command: ["python3", "rovara/prompt_runner.py"] };
const CHECKS: PromptCheck[] = [{ id: "ai1", role: "proves", proves: ["1"], input: "My order is 12 days late", source: "drafted", rules: [{ kind: "rubric", text: "Offers a refund." }] }];
const DIGEST = promptChecksDigestOf(CHECKS, RUNNER);
const CANDIDATE = "a".repeat(64);
const side = (passes: number) => ({ runs: 3, passes, answers: Array.from({ length: 3 }, (_, index) => ({ text: "answer", passed: index < passes, rules: [index < passes] })) });
const artifactOf = (passes: number): PromptChecksArtifact => ({
  schemaVersion: 1, candidateDigest: CANDIDATE, checksDigest: DIGEST, pass: 1, outcome: "done", usage: { calls: 6 }, judge: { model: "Claude Haiku 5.5", family: "anthropic", sameFamily: false },
  cases: CHECKS.map((check) => ({ id: check.id, role: check.role, proves: [...check.proves], source: check.source, changedCalls: 2, old: side(0), new: side(passes), outcome: promptCaseOutcomeOf(check.role, 0, passes) })),
});

/** A store with a task, and the operations of its workspace: `count` rows of about `bytes` each (the size of a real operation row), the `promptRuns` newest of them runs of the AI behaviour checks. */
async function world(options: { count?: number; bytes?: number; promptRuns?: number } = {}) {
  const store = new MemoryDocumentStore({ ttlAttribute: "indexExpiresAt" });
  await store.put({ item: { ...taskKey(TASK_ID), entityType: "DEVELOPER_TASK", taskId: TASK_ID, companyId: ORG, orgId: ORG, ownerKey: OWNER, workspaceId: WORKSPACE, workflow: { revision: 5, candidate: { digest: CANDIDATE } } } });
  await store.put({ item: { ...taskKey(OTHER_TASK), entityType: "DEVELOPER_TASK", taskId: OTHER_TASK, companyId: ORG, orgId: ORG, ownerKey: OWNER, workspaceId: "ws-2", workflow: { revision: 2, candidate: { digest: "c".repeat(64) } } } });
  const objects = new Map<string, Uint8Array>();
  const operation = async (id: string, workspace: string, at: string, promptChecks: boolean) => store.put({ item: { pk: workspacePartition(ORG, workspace), sk: `OPERATION#${id}`, id, createdAt: at, status: "SUCCEEDED", dispatch: { payload: promptChecks ? { promptChecks: { mode: "run" } } : {} }, pad: "x".repeat(options.bytes ?? 11_000) } });
  for (let index = 0; index < (options.count ?? 160); index += 1) await operation(`op${String(index).padStart(4, "0")}`, WORKSPACE, `2026-11-${String(1 + (index % 28)).padStart(2, "0")}T10:00:00.000Z`, index < (options.promptRuns ?? 0));
  const artifacts = { get: async (key: string) => objects.get(key) };
  const saveArtifact = async (operationId: string, passes: number) => {
    const objectKey = `private/${OWNER}/${WORKSPACE}/${operationId}/${PROMPT_CHECKS_ARTIFACT}`;
    objects.set(objectKey, new TextEncoder().encode(JSON.stringify(artifactOf(passes))));
    await store.put({ item: { pk: workspacePartition(ORG, WORKSPACE), sk: `ARTIFACT#${operationId}#${PROMPT_CHECKS_ARTIFACT}`, objectKey } });
  };
  // What the store was asked: the pages of the workspace's operation list.
  const asked = { pages: 0, bytes: 0 };
  const query = store.query.bind(store);
  store.query = async (request) => {
    const page = await query(request);
    if (typeof request.sk === "object" && "prefix" in request.sk && request.sk.prefix === "OPERATION#") { asked.pages += 1; asked.bytes += JSON.stringify(page).length; }
    return page;
  };
  const task = { ownerKey: OWNER, workspaceId: WORKSPACE, companyId: ORG, taskId: TASK_ID };
  const read = (rowStore = rowTaskReads(store)) => promptChecksOfTask({ companyId: ORG, store: rowStore, artifacts }, task, CANDIDATE);
  return { store, asked, task, read, saveArtifact, operation, artifacts };
}

describe("the operation list a merge job reads for a task's proof", () => {
  it("is read once for the job: verify, the standing's facts and the Check's verdict use the one list (160 operations of 11 KB)", async () => {
    const w = await world({ count: 160, bytes: 11_000, promptRuns: 2 });
    const rowStore = rowTaskReads(w.store);
    const { cost } = await inRowRead(async () => { await w.read(rowStore); await w.read(rowStore); await w.read(rowStore); });
    // 160 rows: a page of a hundred and a page of sixty, once (three reads of it were made before).
    expect(w.asked.pages).toBe(2);
    expect(w.asked.bytes).toBeGreaterThan(1_700_000);
    expect(cost.sharedReads).toBe(2);
  });

  it("is a read of the store every time outside a job's row: nothing is kept in the module or between jobs", async () => {
    const w = await world({ count: 120 });
    await w.read();
    await w.read();
    expect(w.asked.pages).toBe(4);
    const rowStore = rowTaskReads(w.store);
    await inRowRead(async () => { await w.read(rowStore); });
    await inRowRead(async () => { await w.read(rowStore); });
    expect(w.asked.pages).toBe(8);
  });

  it("is used again only while the task's workflow is the one it was read under: a new revision (a review, a check result, a new run of the checks) reads it fresh, and the verdict sees the new run", async () => {
    const w = await world({ count: 130, promptRuns: 1 });
    await w.saveArtifact("op0000", 0);
    const rowStore = rowTaskReads(w.store);
    await inRowRead(async () => {
      const first = await w.read(rowStore);
      expect(first?.cases[0]?.new?.passes).toBe(0);
      expect(w.asked.pages).toBe(2);
      // A new run of the checks: its operation is made with a write of the task at a higher revision. The next read lists again and finds it (the newest run for this code wins).
      await w.operation("op9999", "ws-1", "2026-12-30T10:00:00.000Z", true);
      await w.saveArtifact("op9999", 3);
      await w.store.update({ key: taskKey(TASK_ID), ops: [change.set(["workflow", "revision"], 6)] });
      const second = await w.read(rowStore);
      expect(second?.cases[0]?.new?.passes).toBe(3);
      expect(w.asked.pages).toBe(4);
      // The same revision again: no more pages.
      await w.read(rowStore);
      expect(w.asked.pages).toBe(4);
    });
  });

  it("never shares artifacts: a result that lands for an operation already listed is read at once, with no new revision", async () => {
    const w = await world({ count: 20, promptRuns: 1 });
    const rowStore = rowTaskReads(w.store);
    await inRowRead(async () => {
      expect(await w.read(rowStore)).toBeUndefined();
      await w.saveArtifact("op0000", 3);
      expect((await w.read(rowStore))?.cases[0]?.new?.passes).toBe(3);
      expect(w.asked.pages).toBe(1);
    });
  });

  it("is dropped when the row itself writes an operation row, or when the candidate is another", async () => {
    const w = await world({ count: 20 });
    const rowStore = rowTaskReads(w.store);
    await inRowRead(async () => {
      await w.read(rowStore);
      await rowStore.put({ item: { pk: workspacePartition(ORG, WORKSPACE), sk: "OPERATION#opNew", id: "opNew", createdAt: "2026-12-30T10:00:00.000Z", dispatch: { payload: {} } } });
      await w.read(rowStore);
      expect(w.asked.pages).toBe(2);
      await w.store.update({ key: taskKey(TASK_ID), ops: [change.set(["workflow", "candidate", "digest"], "d".repeat(64))] });
      await w.read(rowStore);
      expect(w.asked.pages).toBe(3);
    });
  });

  it("two tasks in one job never share: each row reads its own workspace's list, and a row's list is not another's", async () => {
    const w = await world({ count: 30 });
    for (let index = 0; index < 5; index += 1) await w.operation(`other${String(index)}`, "ws-2", "2026-11-05T10:00:00.000Z", true);
    const rowStore = rowTaskReads(w.store);
    const otherTask = { ownerKey: OWNER, workspaceId: "ws-2", companyId: ORG, taskId: OTHER_TASK };
    const readOther = () => promptChecksOfTask({ companyId: ORG, store: rowStore, artifacts: w.artifacts }, otherTask, "c".repeat(64));
    // Two rows of one job, run at once: each has its own share.
    await Promise.all([inRowRead(async () => { await w.read(rowStore); await w.read(rowStore); }), inRowRead(async () => { await readOther(); await readOther(); })]);
    expect(w.asked.pages).toBe(2);
    // Inside one row, the other task's workspace is its own list (a different key), never the first task's.
    const before = w.asked.pages;
    await inRowRead(async () => { await w.read(rowStore); await readOther(); await readOther(); await w.read(rowStore); });
    expect(w.asked.pages - before).toBe(2);
  });

  it("a read that fails or is cut is not kept: the next read is made from the store, as before", async () => {
    const w = await world({ count: 20 });
    const rowStore = rowTaskReads(w.store);
    const query = w.store.query.bind(w.store);
    let cut = true;
    w.store.query = async (request) => { if (cut) { cut = false; throw new PassBudgetExhausted(); } return await query(request); };
    await inRowRead(async () => {
      // The reader answers "no artifact" for a list it could not read (and the proof says "could not check"); nothing of it is kept.
      expect(await w.read(rowStore)).toBeUndefined();
      expect(await w.read(rowStore)).toBeUndefined();
      expect(w.asked.pages).toBe(1);
    });
  });
});

describe("one hourly merge job of a task with 160 operations (the beta case)", () => {
  async function job(limits?: { operations: number; items: number; bytes: number }) {
    forgetFeedbackCollections(); forgetRateThrottle();
    const w = await host();
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set(["ownerKey"], OWNER)] });
    await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: undefined, to: { band: "T", atMs: 0 } }).items);
    await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
    for (let index = 0; index < 160; index += 1) await w.h.store.put({ item: { pk: workspacePartition(ORG, WORKSPACE), sk: `OPERATION#op${String(index).padStart(4, "0")}`, id: `op${String(index).padStart(4, "0")}`, createdAt: "2026-11-05T10:00:00.000Z", status: "SUCCEEDED", pad: "x".repeat(11_000) } });
    let pages = 0;
    const query = w.h.store.query.bind(w.h.store);
    w.h.store.query = async (request) => { if (typeof request.sk === "object" && "prefix" in request.sk && request.sk.prefix === "OPERATION#") pages += 1; return await query(request); };
    const lines: Array<Record<string, unknown>> = [];
    const flow = { ...w.h.flow, deps: { ...w.h.flow.deps, artifacts: { get: async () => undefined } as never } };
    const services = createBrokerCoreServices({
      companyId: ORG, flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost },
      notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), summaryCheck: rovaraCheckSource(), notifier: { notify: async () => ({}) },
      ...(limits === undefined ? {} : { mergeJobLimits: limits }), log: (entry) => { lines.push(entry); },
    });
    await services["merge-tracking"].pass({ budgetMs: 20_000 });
    const cost = lines.find((line) => line["event"] === "merge job cost") as { outcome: string; capHit: boolean; bytes: number; phases: Record<string, { bytes: number }> } | undefined;
    return { cost: cost!, pages };
  }

  it("commits in one job, under the 4 MiB cap, with the list read once", async () => {
    const { cost, pages } = await job();
    // The list is 160 rows of 11 KB: read three times (the verdict before the commit, the standing's facts, the Check in the commit) it is 5.4 MB, more than the cap; once, about 1.8 MB.
    expect(pages).toBe(2);
    expect(cost).toMatchObject({ outcome: "committed", capHit: false });
    expect(cost.bytes).toBeLessThan(2_300_000);
    expect(cost.bytes).toBeLessThan(MERGE_JOB_MAX.bytes);
    expect(cost.phases["commit"]!.bytes).toBeLessThan(50_000);
  }, 120_000);
});

describe("the row's share (rowShared)", () => {
  const record = (id: string) => ({ pk: `DEVTASK#${id}`, sk: "META" });
  const bump = (store: MemoryDocumentStore, id: string, revision: number) => store.update({ key: record(id), ops: [change.set(["workflow", "revision"], revision)] });
  async function shares() {
    const store = new MemoryDocumentStore({});
    for (const id of ["a", "b"]) await store.put({ item: { ...record(id), workflow: { revision: 1, candidate: { digest: "x" } } } });
    return { store, rows: rowTaskReads(store) };
  }

  it("a writer that lands during the read: the list read before it is not used under the new revision", async () => {
    const { store, rows } = await shares();
    let reads = 0;
    await inRowRead(async () => {
      const read = async () => {
        reads += 1;
        const answer = [reads];
        // The task's revision moves while the first read is running: the fence was taken before it, so the answer is kept under the old one.
        if (reads === 1) await bump(store, "a", 2);
        return answer;
      };
      expect(await rowShared(rows, "k", record("a"), read)).toEqual([1]);
      expect(await rowShared(rows, "k", record("a"), read)).toEqual([2]);
      expect(await rowShared(rows, "k", record("a"), read)).toEqual([2]);
    });
  });

  it("the fence is read from the store, past the row's kept record, and does not replace that record", async () => {
    const { store, rows } = await shares();
    let reads = 0;
    await inRowRead(async () => {
      await rows.get(record("a"));
      await rowShared(rows, "k", record("a"), async () => ++reads);
      await bump(store, "a", 2);
      // The row's own record of the task is as old as its first read; the fence saw the store.
      expect(((await rows.get(record("a")))!["workflow"] as { revision: number }).revision).toBe(1);
      expect(await rowShared(rows, "k", record("a"), async () => ++reads)).toBe(2);
    });
  });

  it("a read that throws keeps nothing, and an older answer is not used after it", async () => {
    const { store, rows } = await shares();
    await inRowRead(async () => {
      await rowShared(rows, "k", record("a"), async () => "old");
      await bump(store, "a", 2);
      await expect(rowShared(rows, "k", record("a"), async () => { throw new Error("cut"); })).rejects.toThrow("cut");
      expect(await rowShared(rows, "k", record("a"), async () => "new")).toBe("new");
    });
  });

  it("a slow read begun under an older revision that ends after a newer one does not answer for the newer", async () => {
    const { store, rows } = await shares();
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    await inRowRead(async () => {
      const slow = rowShared(rows, "k", record("a"), async () => { await gate; return "old"; });
      await new Promise((done) => setTimeout(done, 5));
      await bump(store, "a", 2);
      expect(await rowShared(rows, "k", record("a"), async () => "new")).toBe("new");
      release();
      await slow;
      expect(await rowShared(rows, "k", record("a"), async () => "again")).toBe("again");
    });
  });

  it("rows that run at once do not see each other's answers, what a caller changes of an answer never reaches the next, and a fence read that fails throws", async () => {
    const { store, rows } = await shares();
    const seen: Array<[string, string]> = [];
    await Promise.all(["a", "b"].map((id) => inRowRead(async () => {
      for (let turn = 0; turn < 3; turn += 1) {
        const answer = (await rowShared(rows, "k", record("a"), async () => [id]))!;
        seen.push([id, answer[0]!]);
        answer[0] = "changed by the caller";
        await new Promise((done) => setTimeout(done, 1));
      }
    })));
    expect(seen.every(([id, got]) => id === got)).toBe(true);
    await inRowRead(async () => {
      await rowShared(rows, "k", record("a"), async () => 1);
      store.get = async () => { throw new Error("cut"); };
      await expect(rowShared(rows, "k", record("a"), async () => 2)).rejects.toThrow("cut");
    });
  });

  it("what is stored is a copy: a change to the answer the first read returned does not change the next answer", async () => {
    const { rows } = await shares();
    await inRowRead(async () => {
      const first = (await rowShared(rows, "k", record("a"), async () => ({ ids: ["x"] })))!;
      first.ids.push("changed after it was returned");
      expect(await rowShared(rows, "k", record("a"), async () => ({ ids: ["never read"] }))).toEqual({ ids: ["x"] });
    });
  });

  it("an answer of undefined (a read that could not be made) is not kept", async () => {
    const { rows } = await shares();
    let reads = 0;
    await inRowRead(async () => {
      expect(await rowShared(rows, "k", record("a"), async () => { reads += 1; return undefined; })).toBeUndefined();
      expect(await rowShared(rows, "k", record("a"), async () => { reads += 1; return undefined; })).toBeUndefined();
      expect(reads).toBe(2);
    });
  });

  it("nothing is shared when there is no fence: a task that is not stored, or one with no workflow revision, reads every time", async () => {
    const { store, rows } = await shares();
    await store.put({ item: { ...record("bare"), workflow: {} } });
    let reads = 0;
    await inRowRead(async () => {
      for (const id of ["missing", "bare"]) {
        const before = reads;
        await rowShared(rows, `k-${id}`, record(id), async () => ++reads);
        await rowShared(rows, `k-${id}`, record(id), async () => ++reads);
        expect(reads - before).toBe(2);
      }
    });
  });
});
