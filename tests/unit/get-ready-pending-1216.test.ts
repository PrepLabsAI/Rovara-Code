// Batch C (C5): a create records one row per project (its Get ready is owed) and answers at once; the one-minute pass starts them a few at a time. The rules of the rows and of the pass, over the real store and a start that
// takes time (the real start took about ten seconds on beta, which is what made a 15-project create run past its function's limit). No project ends with nothing: each is started, queued, kept as a row, or refused in a logged word.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { INDEX_EXPIRY_ATTRIBUTE } from "@agentx/contracts";
import { EnvironmentSessionStartRequestSchema } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import {
  PENDING_START_ATTEMPTS_MAX, PENDING_START_KEEP_SECONDS, listPendingStarts, pendingAnswerOf, pendingRequestId, pendingStartKey, recordPendingStarts, runPendingStarts,
  type PendingStart, type PendingStartAnswer,
} from "../../packages/broker/src/core/environment/pending-start.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER_ORG = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const ADA = "a".repeat(64);
const BEN = "b".repeat(64);
const names = (count: number) => Array.from({ length: count }, (_, index) => `proj-${String(index + 1).padStart(2, "0")}`);
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const rowsOf = async (store: MemoryDocumentStore, org: OrgId = ORG) => (await listPendingStarts(store, org)).map((row) => row.project);

describe("the request id of an automatic start", () => {
  it("is a uuid the start route accepts, the same for the same row and different for any other company, project or making", () => {
    const id = pendingRequestId(ORG, "web", 1_000);
    expect(EnvironmentSessionStartRequestSchema.safeParse({ requestId: id }).success).toBe(true);
    expect(pendingRequestId(ORG, "web", 1_000)).toBe(id);
    expect(new Set([id, pendingRequestId(OTHER_ORG, "web", 1_000), pendingRequestId(ORG, "api", 1_000), pendingRequestId(ORG, "web", 2_000)]).size).toBe(4);
    for (const project of names(200)) expect(EnvironmentSessionStartRequestSchema.safeParse({ requestId: pendingRequestId(ORG, project, 5) }).success).toBe(true);
  });
});

describe("recording the rows", () => {
  it("one row per project, as the person, expiring; a repeat of the create (a retry after a timeout) keeps the first rows and their tries", async () => {
    const store = new MemoryDocumentStore();
    const first = await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(15), nowMs: 1_000_000 });
    expect([...first.keys()]).toEqual(names(15));
    expect(await rowsOf(store)).toEqual(names(15));
    expect(await store.get(pendingStartKey(ORG, "proj-03"))).toMatchObject({ personId: ADA, orgId: ORG, attempts: 0, [INDEX_EXPIRY_ATTRIBUTE]: 1_000 + PENDING_START_KEEP_SECONDS });
    await store.update({ key: pendingStartKey(ORG, "proj-03"), ops: [{ op: "add", path: ["attempts"], amount: 2 }] });
    const again = await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: [...names(15), "proj-01"], nowMs: 9_000_000 });
    expect(again).toEqual(first);
    expect((await store.get(pendingStartKey(ORG, "proj-03")))?.["attempts"]).toBe(2);
    expect(await rowsOf(store)).toEqual(names(15));
  });

  it("a project whose row cannot be written is left out of the answer, never an error; a company never reads another's rows", async () => {
    const store = new MemoryDocumentStore();
    const put = store.put.bind(store);
    store.put = async (request: Parameters<typeof put>[0]) => { if (request.item["sk"] === "PROJECT#proj-02") throw new Error("the store is down"); return put(request); };
    const kept = await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(3), nowMs: 1 });
    expect([...kept.keys()]).toEqual(["proj-01", "proj-03"]);
    await recordPendingStarts(store, { orgId: OTHER_ORG, personId: BEN, projects: ["theirs"], nowMs: 1 });
    expect(await rowsOf(store)).toEqual(["proj-01", "proj-03"]);
    expect(await rowsOf(store, OTHER_ORG)).toEqual(["theirs"]);
  });
});

describe("what the start's answer means", () => {
  const answer = (statusCode: number, code?: string) => pendingAnswerOf({ statusCode, body: code === undefined ? "not json" : JSON.stringify({ error: { code, message: "words that are never read" } }) });
  it("200 and 202 are a run; a full line waits; a busy project, an unavailable core and any 5xx may pass; every other refusal is final", () => {
    expect(answer(202)).toEqual({ kind: "started" });
    expect(answer(200)).toEqual({ kind: "started" });
    expect(answer(409, "WORKSPACE_LIMIT")).toEqual({ kind: "waiting" });
    expect(answer(409, "WORKSPACE_BUSY")).toEqual({ kind: "retry", reason: "WORKSPACE_BUSY" });
    expect(answer(503, "RUNTIME_UNAVAILABLE")).toEqual({ kind: "retry", reason: "RUNTIME_UNAVAILABLE" });
    expect(answer(500)).toEqual({ kind: "retry", reason: "error" });
    expect(answer(403, "FORBIDDEN")).toEqual({ kind: "gone", reason: "FORBIDDEN" });
    expect(answer(404, "NOT_FOUND")).toEqual({ kind: "gone", reason: "NOT_FOUND" });
    expect(answer(400)).toEqual({ kind: "gone", reason: "error" });
  });
});

/** A start that takes `ms`, for the people named; counts what it was asked and how much time was left when each began. */
function fakeStart(options: { ms?: number; answer?: (row: PendingStart, times: number) => PendingStartAnswer | "throw" | "never" } = {}) {
  const asked: string[] = [];
  const beganAt: number[] = [];
  const timesOf = new Map<string, number>();
  const run = async (row: PendingStart): Promise<PendingStartAnswer> => {
    asked.push(row.project);
    beganAt.push(Date.now());
    const times = (timesOf.get(row.project) ?? 0) + 1;
    timesOf.set(row.project, times);
    await sleep(options.ms ?? 20);
    const decided = options.answer?.(row, times) ?? { kind: "started" as const };
    if (decided === "throw") throw new Error("the core is down");
    if (decided === "never") return await new Promise<PendingStartAnswer>(() => undefined);
    return decided;
  };
  return { asked, beganAt, timesOf, run };
}
const quiet = () => { const log: Array<Record<string, unknown>> = []; return { log, sink: (entry: Record<string, unknown>) => { log.push(entry); } }; };
const pass = (store: MemoryDocumentStore, start: ReturnType<typeof fakeStart>, sink: (entry: Record<string, unknown>) => void, over: Partial<Parameters<typeof runPendingStarts>[0]> = {}) =>
  runPendingStarts({ store, orgId: ORG, now: Date.now, budgetMs: 100, needsMs: 40, atOnce: 4, start: start.run, log: sink, ...over });

describe.each([15, 40])("%i projects made at once", (count) => {
  it("each pass starts a few within its time and leaves the rest; passes go on until every project has been started exactly once and no row is left", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(count), nowMs: 1 });
    const start = fakeStart();
    const { sink } = quiet();
    let passes = 0;
    for (; passes < count && (await rowsOf(store)).length > 0; passes += 1) {
      const before = (await rowsOf(store)).length;
      const from = Date.now(), seen = start.beganAt.length;
      const report = await pass(store, start, sink);
      // Always some progress, never every row of a big company in one pass, and no start begun with less than a start needs (40 ms) left of the pass's 100 ms (a few ms of timer slack).
      expect(report.started).toBeGreaterThan(0);
      if (count === 40) expect(report.started).toBeLessThan(40);
      expect(start.beganAt.slice(seen).filter((at) => at - from > 100 - 40 + 15)).toEqual([]);
      expect(report.found).toBe(before);
      expect(report.started + report.notReached).toBe(before);
    }
    expect(passes).toBeGreaterThan(1);
    expect(await rowsOf(store)).toEqual([]);
    expect([...start.timesOf.entries()].filter(([, times]) => times !== 1)).toEqual([]);
    expect([...start.timesOf.keys()].sort()).toEqual(names(count));
  });
});

describe("a pass is bounded by its own time", () => {
  it("never begins a start with less than a start needs left, and answers by its budget even when a start never answers (the project's row stays, the try is counted)", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(6), nowMs: 1 });
    const { sink, log } = quiet();
    const hung = fakeStart({ answer: () => "never" });
    const began = Date.now();
    const report = await pass(store, hung, sink, { budgetMs: 150, needsMs: 60, atOnce: 2 });
    expect(Date.now() - began).toBeLessThan(150 + 200);
    expect(report.started).toBe(0);
    expect(report.retried).toBeGreaterThan(0);
    expect(report.retried + report.notReached).toBe(6);
    expect(log.some((entry) => entry["reason"] === "timeout")).toBe(true);
    expect(await rowsOf(store)).toEqual(names(6));
    // A budget below what one start needs begins nothing at all.
    const none = fakeStart();
    expect(await pass(store, none, sink, { budgetMs: 30, needsMs: 60 })).toMatchObject({ started: 0, notReached: 6 });
    expect(none.asked).toEqual([]);
  });

  it("an unreadable list of rows is a quiet pass, not a failure", async () => {
    const store = new MemoryDocumentStore();
    store.query = async () => { throw new Error("the store is down"); };
    const { sink, log } = quiet();
    expect(await pass(store, fakeStart(), sink)).toMatchObject({ found: 0, started: 0 });
    expect(log).toEqual([{ event: "project.get_ready_pending_unreadable" }]);
  });
});

describe("how a row ends", () => {
  it("a person whose line is full waits, uncounted, and is not asked again in the same pass; another person's projects go on", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["a-1", "a-2", "a-3"], nowMs: 1 });
    await recordPendingStarts(store, { orgId: ORG, personId: BEN, projects: ["b-1", "b-2"], nowMs: 2 });
    const start = fakeStart({ answer: (row) => (row.personId === ADA ? { kind: "waiting" } : { kind: "started" }) });
    const { sink } = quiet();
    const report = await pass(store, start, sink, { atOnce: 1, budgetMs: 1_000, needsMs: 10 });
    expect(start.asked).toEqual(["a-1", "b-1", "b-2"]);
    expect(report).toMatchObject({ started: 2, waiting: 1, notReached: 2 });
    expect(await rowsOf(store)).toEqual(["a-1", "a-2", "a-3"]);
    expect((await listPendingStarts(store, ORG)).map((row) => row.attempts)).toEqual([0, 0, 0]);
  });

  it("a failure a retry may fix is counted and the row waits; at the most tries it is dropped and logged, and the project keeps its Get ready button", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["p-1"], nowMs: 1 });
    const { sink, log } = quiet();
    const start = fakeStart({ answer: (_row, times) => (times % 2 === 0 ? "throw" : { kind: "retry", reason: "RUNTIME_UNAVAILABLE" }) });
    for (let tried = 1; tried < PENDING_START_ATTEMPTS_MAX; tried += 1) {
      expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10 })).toMatchObject({ retried: 1, gaveUp: 0 });
      expect((await listPendingStarts(store, ORG))[0]?.attempts).toBe(tried);
    }
    expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10 })).toMatchObject({ retried: 0, gaveUp: 1 });
    expect(await rowsOf(store)).toEqual([]);
    expect(log.filter((entry) => entry["event"] === "project.get_ready_auto_start_gave_up")).toEqual([{ event: "project.get_ready_auto_start_gave_up", project: "p-1", reason: "RUNTIME_UNAVAILABLE" }]);
  });

  it("a refusal no retry changes drops the row at once with its code in the log; a start that worked deletes only its own row", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["ok-1", "no-1", "ok-2"], nowMs: 1 });
    const start = fakeStart({ answer: (row) => (row.project === "no-1" ? { kind: "gone", reason: "FORBIDDEN" } : { kind: "started" }) });
    const { sink, log } = quiet();
    expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10 })).toMatchObject({ started: 2, gone: 1 });
    expect(await rowsOf(store)).toEqual([]);
    expect(log).toContainEqual({ event: "project.get_ready_auto_start_failed", project: "no-1", reason: "FORBIDDEN", by: "pending" });
    expect(start.timesOf.get("no-1")).toBe(1);
  });
});
