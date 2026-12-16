// A project created without its Get ready started yet (Batch C, lane C5). A create must answer in a few seconds whatever the number of projects: the 15-project create on beta (2026-12-16) ran past its 30 s function limit
// because each automatic start takes about ten seconds, so the person saw an error for a create that had worked and only the first eight projects were started. Now a create records ONE small row per project it made (this file),
// answers at once, and the starts are made by the one-minute pass `runPendingStarts` (the machine-queue job), a few at a time within the pass's time.
//
// Rows, one per project, in one partition of the company (`ORG#<company>#GET_READY_PENDING`, sort key `PROJECT#<project>`):
//   - written with "only if absent", so a repeat of the create (a retry after a timeout) leaves the first row and its count of tries;
//   - deleted when the start answered (started, queued in the person's line, or already running), when the start can never work for this project (a refusal that no retry changes), or when it was tried too many times;
//   - kept, without counting, while the person's line is full (`WORKSPACE_LIMIT`): the start asked is the ordinary Get ready start, which queues at the open-workspace limit, and this row waits for room in the line;
//   - expired by the store after a day, so nothing waits for ever.
// The start is the core's own `POST .../environment/session`, as the person who created the project, with their standing read live; its request id is made from the company and the project, so a second try of the same project is the
// first run's duplicate (200), never a second run. Every project therefore ends in exactly one of: a run (started or queued in the line), a row waiting to be started, or a logged refusal, and never none.
import { INDEX_EXPIRY_ATTRIBUTE, change, orgScoped, when, type DocumentKey, type DocumentStore, type OrgId, type StoredDocument } from "@agentx/contracts";
import { createHash } from "node:crypto";

/** How long a project's row may wait before the store drops it. */
export const PENDING_START_KEEP_SECONDS = 86_400;
/** How many times a start that failed in a way a retry may fix (the store or GitHub unavailable, a busy project) is tried before the row is dropped and the project keeps its normal Get ready button. */
export const PENDING_START_ATTEMPTS_MAX = 5;
/** The most rows one pass reads. A company with more than this has the rest read by the next passes, in the order the rows were made. */
export const PENDING_START_LIST_MAX = 100;
/** How many starts one pass makes at once (the same number a bulk create used to make at once). */
export const PENDING_START_AT_ONCE = 4;
/**
 * The time a start needs to be worth beginning: one automatic start took 8 to 10 seconds on beta (it pins each repository's head and reads the project's services plan). A pass never begins a start with less than this left of its
 * budget, so a pass ends before its function does and no start is cut off half way.
 */
export const PENDING_START_NEEDS_MS = 10_000;

export const pendingStartPartition = (orgId: OrgId): string => orgScoped(orgId, "GET_READY_PENDING");
export const pendingStartKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: pendingStartPartition(orgId), sk: `PROJECT#${project}` });

/** One row. `personId` is the sign-in person who made the project; their standing is read again when the start is made. */
export interface PendingStart { orgId: OrgId; project: string; personId: string; requestId: string; createdAt: number; attempts: number }

/**
 * The request id of a project's automatic start: the same every time for one company, project and row (the row's own time of making is in it, so a project made again later under the same name is a new start), shaped as the start route needs (a version 5 style UUID), so a repeat of the start is the first one's duplicate and never a second
 * run (the start route answers a repeated request id with the run it made).
 */
export function pendingRequestId(orgId: OrgId, project: string, createdAt: number): string {
  const hex = createHash("sha256").update(`get-ready-auto\u0000${orgId}\u0000${project}\u0000${String(createdAt)}`, "utf8").digest("hex");
  const variant = "89ab"[Number.parseInt(hex[16]!, 16) % 4]!;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** What the start answered, as this pass needs to know it. */
export type PendingStartAnswer =
  /** A run exists for the project: started, or waiting in the person's line (the line starts it), or a repeat of the earlier request. The row is done. */
  | { kind: "started" }
  /** The person's line is full: the row stays, uncounted, and is tried again by a later pass when a place has been freed. */
  | { kind: "waiting" }
  /** A failure a retry may fix: the row stays and the try is counted. */
  | { kind: "retry"; reason: string }
  /** The start can never work for this project as asked (no access any more, project gone or archived, a refusal): the row is dropped and the reason logged. */
  | { kind: "gone"; reason: string };

/**
 * Reads the start route's answer. Only the answer's status and its error code decide, never its words: 200 and 202 are a run; `WORKSPACE_LIMIT` is a full line; `WORKSPACE_BUSY`, `RUNTIME_UNAVAILABLE` and any 5xx may pass; any
 * other refusal does not.
 */
export function pendingAnswerOf(response: { statusCode: number; body: string }): PendingStartAnswer {
  if (response.statusCode === 200 || response.statusCode === 202) return { kind: "started" };
  let code = "error";
  try {
    const found = (JSON.parse(response.body) as { error?: { code?: unknown } } | null)?.error?.code;
    if (typeof found === "string" && /^[A-Z_]{1,64}$/u.test(found)) code = found;
  } catch { /* not JSON: a failure with no code */ }
  if (code === "WORKSPACE_LIMIT") return { kind: "waiting" };
  if (code === "WORKSPACE_BUSY" || code === "RUNTIME_UNAVAILABLE" || response.statusCode >= 500) return { kind: "retry", reason: code };
  return { kind: "gone", reason: code };
}

/** Runs `work` on every item, at most `limit` at once. Never throws: `work` settles its own failures. */
async function eachAtOnce<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await work(items[next++]!); }));
}

/**
 * Records one row for each project, as the person who made them. Idempotent: a project that already has a row keeps it (and its count of tries). Returns, for each project that has a row now, the request id its start is made with;
 * a project whose row could not be written is left out (the caller then starts it at once, or leaves the project's Get ready button, as before) and is never an error.
 */
export async function recordPendingStarts(store: Pick<DocumentStore, "put" | "get">, input: { orgId: OrgId; personId: string; projects: readonly string[]; nowMs: number }): Promise<Map<string, string>> {
  const kept = new Map<string, string>();
  await eachAtOnce([...new Set(input.projects)], 8, async (project) => {
    try {
      const row: StoredDocument = {
        ...pendingStartKey(input.orgId, project), entityType: "GET_READY_PENDING", orgId: input.orgId, project, personId: input.personId, requestId: pendingRequestId(input.orgId, project, input.nowMs),
        createdAt: input.nowMs, attempts: 0, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.nowMs / 1000) + PENDING_START_KEEP_SECONDS,
      };
      const written = await store.put({ item: row, condition: when.absent() });
      const requestId = written.applied ? row["requestId"] : (await store.get(pendingStartKey(input.orgId, project)))?.["requestId"];
      if (typeof requestId === "string") kept.set(project, requestId);
    } catch { /* this project has no row: the caller handles it */ }
  });
  return kept;
}

/** The row of a project, once its start answered (the same delete whichever path made the start). A row already gone is fine. */
export async function settlePendingStart(store: Pick<DocumentStore, "delete">, orgId: OrgId, project: string): Promise<void> {
  await store.delete({ key: pendingStartKey(orgId, project) }).catch(() => undefined);
}

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The company's rows, oldest first (a project made earlier is started earlier), at most `PENDING_START_LIST_MAX`. A row that does not read is left out. */
export async function listPendingStarts(store: Pick<DocumentStore, "query">, orgId: OrgId): Promise<PendingStart[]> {
  const page = await store.query({ pk: pendingStartPartition(orgId), limit: PENDING_START_LIST_MAX });
  const rows: PendingStart[] = [];
  for (const item of page.items) {
    if (item["entityType"] !== "GET_READY_PENDING" || item["orgId"] !== orgId || typeof item["project"] !== "string" || typeof item["personId"] !== "string" || typeof item["requestId"] !== "string") continue;
    rows.push({ orgId, project: item["project"], personId: item["personId"], requestId: item["requestId"], createdAt: numberOf(item["createdAt"]), attempts: numberOf(item["attempts"]) });
  }
  return rows.sort((left, right) => left.createdAt - right.createdAt || (left.project < right.project ? -1 : 1));
}

export interface PendingStartsReport { found: number; started: number; waiting: number; retried: number; gone: number; gaveUp: number; notReached: number }

export interface PendingStartsDeps {
  store: Pick<DocumentStore, "query" | "update" | "delete">;
  orgId: OrgId;
  now: () => number;
  /** The time this pass may use. A start is begun only while `PENDING_START_NEEDS_MS` of it is left. */
  budgetMs: number;
  /** Makes the start for one row as the person who made the project. Throws are read as a failure a retry may fix. */
  start(row: PendingStart): Promise<PendingStartAnswer>;
  log: (entry: Record<string, unknown>) => void;
  /** Tests only: how many starts run at once (default `PENDING_START_AT_ONCE`) and the time one needs (default `PENDING_START_NEEDS_MS`). */
  atOnce?: number;
  needsMs?: number;
}

/**
 * One pass over the company's rows. Rows are taken oldest first, `PENDING_START_AT_ONCE` at a time, while the pass has the time a start needs; the rest are left for the next pass. A person whose line is full is not asked
 * again in the same pass (their other projects would get the same answer, ten seconds each). Never throws.
 */
export async function runPendingStarts(deps: PendingStartsDeps): Promise<PendingStartsReport> {
  const report: PendingStartsReport = { found: 0, started: 0, waiting: 0, retried: 0, gone: 0, gaveUp: 0, notReached: 0 };
  let rows: PendingStart[];
  try { rows = await listPendingStarts(deps.store, deps.orgId); } catch { deps.log({ event: "project.get_ready_pending_unreadable" }); return report; }
  report.found = rows.length;
  const begun = deps.now();
  const needs = deps.needsMs ?? PENDING_START_NEEDS_MS;
  const full = new Set<string>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < rows.length) {
      const left = deps.budgetMs - (deps.now() - begun);
      if (left < needs) return;
      const row = rows[next++]!;
      if (full.has(row.personId)) { report.notReached += 1; continue; }
      let answer: PendingStartAnswer;
      // A start that does not answer in the time the pass has left is a failure a retry may fix (its idempotent request id makes the next try the first one's duplicate if it did finish).
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        answer = await Promise.race([deps.start(row), new Promise<PendingStartAnswer>((resolve) => { timer = setTimeout(() => { resolve({ kind: "retry", reason: "timeout" }); }, Math.max(1, left)); })]);
      } catch { answer = { kind: "retry", reason: "error" }; } finally { if (timer !== undefined) clearTimeout(timer); }
      await settle(row, answer);
    }
  };
  const settle = async (row: PendingStart, answer: PendingStartAnswer): Promise<void> => {
    if (answer.kind === "started") { report.started += 1; deps.log({ event: "project.get_ready_auto_started", project: row.project, by: "pending" }); await settlePendingStart(deps.store, row.orgId, row.project); return; }
    if (answer.kind === "waiting") { report.waiting += 1; full.add(row.personId); deps.log({ event: "project.get_ready_auto_waiting", project: row.project }); return; }
    if (answer.kind === "gone") { report.gone += 1; deps.log({ event: "project.get_ready_auto_start_failed", project: row.project, reason: answer.reason, by: "pending" }); await settlePendingStart(deps.store, row.orgId, row.project); return; }
    if (row.attempts + 1 >= PENDING_START_ATTEMPTS_MAX) { report.gaveUp += 1; deps.log({ event: "project.get_ready_auto_start_gave_up", project: row.project, reason: answer.reason }); await settlePendingStart(deps.store, row.orgId, row.project); return; }
    report.retried += 1;
    deps.log({ event: "project.get_ready_auto_start_failed", project: row.project, reason: answer.reason, by: "pending" });
    await deps.store.update({ key: pendingStartKey(row.orgId, row.project), ops: [change.add("attempts", 1)], condition: when.exists("attempts") }).catch(() => undefined);
  };
  await Promise.all(Array.from({ length: Math.min(deps.atOnce ?? PENDING_START_AT_ONCE, Math.max(rows.length, 1)) }, worker));
  report.notReached += Math.max(0, rows.length - next);
  return report;
}
