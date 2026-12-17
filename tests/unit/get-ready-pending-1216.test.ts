// Batch C (C5): a create records one row per project (its Get ready is owed) and answers at once; the one-minute pass starts them a few at a time. The rules of the rows and of the pass, over the real store and a start that
// takes time (the real start took about ten seconds on beta, which is what made a 15-project create run past its function's limit). No project ends with nothing: each is started, queued, kept as a row, or refused in a logged word.
import { describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { INDEX_EXPIRY_ATTRIBUTE } from "@agentx/contracts";
import { EnvironmentSessionStartRequestSchema } from "@preplabsai/rovara-code-api";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import {
  NOT_STARTED_KEEP_SECONDS, NOT_STARTED_WORDS, PENDING_START_ATTEMPTS_MAX, PENDING_START_KEEP_SECONDS, PENDING_START_SCAN_MAX, PENDING_START_WAIT_MAX_MS, isNotStartedReason, listPendingStarts, notStartedKey, notStartedReasonOf, pendingAnswerOf, pendingRequestId,
  pendingStartKey, readGetReady, recordNotStarted, recordPendingStarts, runPendingStarts, settlePendingStart,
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
    store.put = async (request: Parameters<typeof put>[0]) => { if (request.item["sk"] === "WAIT#proj-02") throw new Error("the store is down"); return put(request); };
    const kept = await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(3), nowMs: Date.now() });
    expect([...kept.keys()]).toEqual(["proj-01", "proj-03"]);
    await recordPendingStarts(store, { orgId: OTHER_ORG, personId: BEN, projects: ["theirs"], nowMs: Date.now() });
    expect(await rowsOf(store)).toEqual(["proj-01", "proj-03"]);
    expect(await rowsOf(store, OTHER_ORG)).toEqual(["theirs"]);
  });
});

describe("what the start's answer means", () => {
  const answer = (statusCode: number, code?: string) => pendingAnswerOf({ statusCode, body: code === undefined ? "not json" : JSON.stringify({ error: { code, message: "words that are never read" } }) });
  it("200 and 202 are a run; a full line and a rate limit wait; a busy project, an unavailable core and any 5xx may pass; every other refusal is final", () => {
    expect(answer(202)).toEqual({ kind: "started" });
    expect(answer(200)).toEqual({ kind: "started" });
    expect(answer(409, "WORKSPACE_LIMIT")).toEqual({ kind: "waiting" });
    expect(answer(409, "WORKSPACE_BUSY")).toEqual({ kind: "retry", reason: "WORKSPACE_BUSY" });
    expect(answer(503, "RUNTIME_UNAVAILABLE")).toEqual({ kind: "retry", reason: "RUNTIME_UNAVAILABLE" });
    expect(answer(500)).toEqual({ kind: "retry", reason: "error" });
    expect(answer(429)).toEqual({ kind: "waiting" });
    expect(answer(429, "RATE_LIMITED")).toEqual({ kind: "waiting" });
    expect(answer(408)).toEqual({ kind: "retry", reason: "error" });
    expect(answer(502)).toEqual({ kind: "retry", reason: "error" });
    expect(answer(403, "FORBIDDEN")).toEqual({ kind: "gone", reason: "no_access", code: "FORBIDDEN" });
    expect(answer(404, "NOT_FOUND")).toEqual({ kind: "gone", reason: "project_gone", code: "NOT_FOUND" });
    expect(answer(400)).toEqual({ kind: "gone", reason: "refused", code: "error" });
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
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(count), nowMs: Date.now() });
    // Each start takes 25 ms, so a pass (100 ms, a start needs 40 ms left, 4 at once) begins its starts at 0, 25 and 50 ms at the soonest: at most 4 x 3 = 12, under 15 whatever the timer slack (slack only makes a
    // wave later). With 20 ms starts a fourth wave at exactly 60 ms had 40 ms left, so 16 could fit and a fast runner started all 15 in one pass (CI 2026-12-17): a boundary of the test's numbers, not of the pass.
    const start = fakeStart({ ms: 25 });
    const { sink } = quiet();
    let passes = 0;
    for (; passes < count && (await rowsOf(store)).length > 0; passes += 1) {
      const before = (await rowsOf(store)).length;
      const from = Date.now(), seen = start.beganAt.length;
      const report = await pass(store, start, sink);
      // Always some progress, never every row of a big company in one pass, and no start begun with less than a start needs (40 ms) left of the pass's 100 ms (a few ms of timer slack).
      expect(report.started).toBeGreaterThan(0);
      expect(report.started).toBeLessThanOrEqual(4 * (Math.floor((100 - 40) / 25) + 1));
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
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: names(6), nowMs: Date.now() });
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
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["a-1", "a-2", "a-3"], nowMs: Date.now() });
    await recordPendingStarts(store, { orgId: ORG, personId: BEN, projects: ["b-1", "b-2"], nowMs: Date.now() + 1 });
    const start = fakeStart({ answer: (row) => (row.personId === ADA ? { kind: "waiting" } : { kind: "started" }) });
    const { sink } = quiet();
    const report = await pass(store, start, sink, { atOnce: 1, budgetMs: 1_000, needsMs: 10 });
    expect(start.asked).toEqual(["a-1", "b-1", "b-2"]);
    expect(report).toMatchObject({ started: 2, waiting: 1, notReached: 2 });
    expect(await rowsOf(store)).toEqual(["a-1", "a-2", "a-3"]);
    expect((await listPendingStarts(store, ORG)).map((row) => row.attempts)).toEqual([0, 0, 0]);
  });

  it("a failure a retry may fix is counted and the row waits; at the most tries the project is recorded as not started (gave_up), logged, and told to its person once", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["p-1"], nowMs: Date.now() });
    const { sink, log } = quiet();
    const told: Array<[string, number]> = [];
    const start = fakeStart({ answer: (_row, times) => (times % 2 === 0 ? "throw" : { kind: "retry", reason: "RUNTIME_UNAVAILABLE" }) });
    const tell = async (personId: string, count: number) => { told.push([personId, count]); };
    for (let tried = 1; tried < PENDING_START_ATTEMPTS_MAX; tried += 1) {
      expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10, tell })).toMatchObject({ retried: 1, notStarted: 0 });
      expect((await listPendingStarts(store, ORG))[0]?.attempts).toBe(tried);
      expect(await readGetReady(store, ORG, "p-1")).toMatchObject({ state: "waiting" });
    }
    expect(told).toEqual([]);
    expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10, tell })).toMatchObject({ retried: 0, notStarted: 1 });
    expect(await rowsOf(store)).toEqual([]);
    expect(await readGetReady(store, ORG, "p-1")).toMatchObject({ state: "not_started", reason: "gave_up", words: NOT_STARTED_WORDS.gave_up });
    expect(told).toEqual([[ADA, 1]]);
    expect(log.filter((entry) => entry["event"] === "project.get_ready_not_started")).toEqual([{ event: "project.get_ready_not_started", project: "p-1", reason: "gave_up", code: "RUNTIME_UNAVAILABLE" }]);
  });

  it("a refusal no retry changes is recorded as not started at once with its typed reason; a start that worked deletes only its own rows; each person is told once for all their projects", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["ok-1", "no-1", "no-2", "ok-2"], nowMs: Date.now() });
    const start = fakeStart({ answer: (row) => (row.project === "no-1" ? { kind: "gone", reason: "no_access", code: "FORBIDDEN" } : row.project === "no-2" ? { kind: "gone", reason: "project_gone" } : { kind: "started" }) });
    const { sink, log } = quiet();
    const told: Array<[string, number]> = [];
    expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10, tell: async (personId, count) => { told.push([personId, count]); } })).toMatchObject({ started: 2, notStarted: 2 });
    expect(await rowsOf(store)).toEqual([]);
    expect(await readGetReady(store, ORG, "no-1")).toMatchObject({ state: "not_started", reason: "no_access" });
    expect(await readGetReady(store, ORG, "no-2")).toMatchObject({ state: "not_started", reason: "project_gone" });
    expect(await readGetReady(store, ORG, "ok-1")).toBeUndefined();
    expect(told).toEqual([[ADA, 2]]);
    expect(log).toContainEqual({ event: "project.get_ready_not_started", project: "no-1", reason: "no_access", code: "FORBIDDEN" });
    expect(start.timesOf.get("no-1")).toBe(1);
  });

  it("a person whose notice cannot be told does not fail the pass; the project's record stands", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["no-1"], nowMs: Date.now() });
    const { sink, log } = quiet();
    const start = fakeStart({ answer: () => ({ kind: "gone", reason: "refused" }) });
    expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10, tell: async () => { throw new Error("the notifier is down"); } })).toMatchObject({ notStarted: 1 });
    expect(await readGetReady(store, ORG, "no-1")).toMatchObject({ state: "not_started", reason: "refused" });
    expect(log).toContainEqual({ event: "project.get_ready_not_started_untold" });
  });

  it("a record that could not be written leaves the project's row, so the next pass records it again (never silently lost)", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["no-1"], nowMs: Date.now() });
    const transact = store.transact.bind(store);
    let down = true;
    store.transact = async (items) => { if (down) throw new Error("the store is down"); return transact(items); };
    const start = fakeStart({ answer: () => ({ kind: "gone", reason: "refused" }) });
    const { sink } = quiet();
    await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10 });
    expect(await rowsOf(store)).toEqual(["no-1"]);
    down = false;
    await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10 });
    expect(await rowsOf(store)).toEqual([]);
    expect(await readGetReady(store, ORG, "no-1")).toMatchObject({ state: "not_started" });
  });

  it("a start that waited more than a day (a full line, a rate limit) is recorded as not started (expired) without asking for a start", async () => {
    const store = new MemoryDocumentStore();
    const day = PENDING_START_WAIT_MAX_MS;
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["old-1"], nowMs: Date.now() - day - 1_000 });
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["new-1"], nowMs: Date.now() });
    const start = fakeStart();
    const { sink } = quiet();
    expect(await pass(store, start, sink, { budgetMs: 1_000, needsMs: 10 })).toMatchObject({ started: 1, notStarted: 1 });
    expect(start.asked).toEqual(["new-1"]);
    expect(await readGetReady(store, ORG, "old-1")).toMatchObject({ state: "not_started", reason: "expired" });
  });
});

describe("the person-visible state", () => {
  it("every reason is a typed one with fixed words, and every refusal code reads as one of them", () => {
    for (const reason of Object.keys(NOT_STARTED_WORDS)) expect(isNotStartedReason(reason)).toBe(true);
    for (const words of Object.values(NOT_STARTED_WORDS)) expect(words.length).toBeGreaterThan(20);
    for (const code of ["FORBIDDEN", "NOT_FOUND", "PROJECT_NOT_FOUND", "PROJECT_ARCHIVED", "CONFIG_INVALID", "anything else", ""]) expect(isNotStartedReason(notStartedReasonOf(code)), code).toBe(true);
    expect(isNotStartedReason("made up")).toBe(false);
  });

  it("a project reads waiting while its row stands, not_started (with reason, words, time) after, and nothing once a person's own start settled it; another company reads nothing", async () => {
    const store = new MemoryDocumentStore();
    const at = Date.parse("2026-12-16T12:00:00.000Z");
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["web"], nowMs: at });
    expect(await readGetReady(store, ORG, "web")).toEqual({ state: "waiting", since: "2026-12-16T12:00:00.000Z" });
    expect(await readGetReady(store, OTHER_ORG, "web")).toBeUndefined();
    expect(await recordNotStarted(store, { orgId: ORG, project: "web", personId: ADA, reason: "revoked", nowMs: at + 5_000, hadRow: true })).toBe(true);
    expect(await readGetReady(store, ORG, "web")).toEqual({ state: "not_started", reason: "revoked", words: NOT_STARTED_WORDS.revoked, since: "2026-12-16T12:00:05.000Z" });
    expect(await rowsOf(store)).toEqual([]);
    expect((await store.get(notStartedKey(ORG, "web")))?.["indexExpiresAt"]).toBe(Math.floor((at + 5_000) / 1000) + NOT_STARTED_KEEP_SECONDS);
    expect(NOT_STARTED_KEEP_SECONDS).toBeGreaterThan(86_400);
    await settlePendingStart(store, ORG, "web");
    expect(await readGetReady(store, ORG, "web")).toBeUndefined();
  });

  it("a new row for a project clears its old not-started record (the start is owed again)", async () => {
    const store = new MemoryDocumentStore();
    await recordNotStarted(store, { orgId: ORG, project: "web", personId: ADA, reason: "refused", nowMs: 1_000, hadRow: false });
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["web"], nowMs: 2_000 });
    expect(await readGetReady(store, ORG, "web")).toMatchObject({ state: "waiting" });
  });
});

describe("the order of the starts", () => {
  it("is oldest first across more rows than one page holds, whatever the projects are called", async () => {
    const store = new MemoryDocumentStore();
    const count = 250;
    // The oldest project has the name that sorts LAST; a key-ordered read of the first page would start the wrong ones.
    const made = Array.from({ length: count }, (_, index) => ({ project: `p-${String(count - index).padStart(3, "0")}`, at: 1_000_000 + index }));
    for (const entry of made) await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: [entry.project], nowMs: entry.at });
    expect((await listPendingStarts(store, ORG)).map((row) => row.project)).toEqual(made.map((entry) => entry.project));
    const start = fakeStart({ ms: 1 });
    const { sink } = quiet();
    await runPendingStarts({ store, orgId: ORG, now: () => 1_000_000 + count, budgetMs: 1_000, needsMs: 1, atOnce: 1, start: start.run, log: sink });
    expect(start.asked.slice(0, 5)).toEqual(made.slice(0, 5).map((entry) => entry.project));
  });
});

describe("the cost of a pass's read (re-review)", () => {
  it("reads at most PENDING_START_SCAN_MAX rows however many the company has, in a bounded number of pages", async () => {
    const store = new MemoryDocumentStore();
    const count = PENDING_START_SCAN_MAX + 200;
    const projects = Array.from({ length: count }, (_, index) => `p-${String(index).padStart(4, "0")}`);
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects, nowMs: 1_000_000 });
    const query = store.query.bind(store);
    const pages: number[] = [];
    store.query = async (request) => { const page = await query(request); pages.push(page.items.length); return page; };
    const rows = await listPendingStarts(store, ORG);
    expect(rows).toHaveLength(PENDING_START_SCAN_MAX);
    expect(pages.reduce((sum, items) => sum + items, 0)).toBe(PENDING_START_SCAN_MAX);
  });
});

describe("a row settled while the pass was deciding (re-review)", () => {
  it("a person's own press that settled the row first leaves no not-started record and tells nobody", async () => {
    const store = new MemoryDocumentStore();
    await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["web"], nowMs: 1_000_000 });
    const told: string[] = [];
    const { sink } = quiet();
    // The start answers a refusal no retry changes, but by then the person's own press started the run and settled the row.
    await runPendingStarts({ store, orgId: ORG, now: () => 1_000_100, budgetMs: 30_000, needsMs: 1, log: sink, tell: async (personId) => { told.push(personId); },
      start: async () => { await settlePendingStart(store, ORG, "web"); return { kind: "gone", reason: "refused", code: "WORKSPACE_BUSY" } satisfies PendingStartAnswer; } });
    expect(await store.get(notStartedKey(ORG, "web"))).toBeUndefined();
    expect(await readGetReady(store, ORG, "web")).toBeUndefined();
    expect(told).toEqual([]);
  });
});

describe("a row that cannot be written", () => {
  it("a failed write is tried once more; a store that takes none leaves the project out of the answer (the create says so), and nothing throws", async () => {
    const store = new MemoryDocumentStore();
    const put = store.put.bind(store);
    let failures = 1;
    store.put = async (request) => { if (failures > 0) { failures -= 1; throw new Error("blip"); } return put(request); };
    const kept = await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["one"], nowMs: 5 });
    expect([...kept.keys()]).toEqual(["one"]);
    store.put = async () => { throw new Error("the store is down"); };
    expect((await recordPendingStarts(store, { orgId: ORG, personId: ADA, projects: ["two"], nowMs: 5 })).size).toBe(0);
  });
});
