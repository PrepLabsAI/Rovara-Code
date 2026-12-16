// A project created without its Get ready started yet (Batch C, lane C5). A create must answer in a few seconds whatever the number of projects: the 15-project create on beta (2026-12-16) ran past its 30 s function limit
// because each automatic start takes about ten seconds, so the person saw an error for a create that had worked and only the first eight projects were started. Now a create records ONE small row per project it made (this file),
// answers at once, and the starts are made by the one-minute job `get-ready-starts` (`runPendingStarts`), a few at a time, in the order the projects were made.
//
// One partition per company (`ORG#<company>#GET_READY_PENDING`), two kinds of row, at most one of them for a project:
//   WAIT#<project>        the start is still owed. Written with "only if absent" (a retry of the create changes nothing). Deleted when the start answered (started, queued in the person's line, or already running).
//                         Kept, without counting, while the person's line is full or they are rate limited; kept and counted when a failure a retry may fix happens (at most `PENDING_START_ATTEMPTS_MAX` tries).
//   NOTSTARTED#<project>  the start will not happen by itself. It is the DURABLE record that a project was not started and why (a typed reason with fixed words), kept for 30 days, read by the environment read so the page can say
//                         so, and told once in the inbox: to the person who made the project, or to the company's admins when that person left the company or their sign-in was revoked. A project is never dropped without one.
// The start is the core's own `POST .../environment/session`, as the person who created the project, with their standing read live; its request id is made from the row, so a second try of the same project is the first run's
// duplicate (200), never a second run. Every project therefore ends in exactly one of: a run (started or queued in the line), a WAIT row, a NOTSTARTED row; the one case with none of them (the store would not take any row) is
// answered to the creator in the create's own answer (core: the bulk answer says `not_started`).
import { INDEX_EXPIRY_ATTRIBUTE, change, orgScoped, when, type DocumentKey, type DocumentStore, type OrgId, type StoredDocument } from "@agentx/contracts";
import { createHash } from "node:crypto";

/** How long a WAIT row may be kept by the store (the pass gives up on it after `PENDING_START_WAIT_MAX_MS`, so the store's expiry is only the safety net behind it). */
export const PENDING_START_KEEP_SECONDS = 2 * 86_400;
/** How long a project's start may wait (for a free place in the person's line, or out of a rate limit) before it is recorded as not started. */
export const PENDING_START_WAIT_MAX_MS = 86_400_000;
/** How long the record that a project was not started is kept: long enough for the person to see it on the page and in their inbox, and to act. */
export const NOT_STARTED_KEEP_SECONDS = 30 * 86_400;
/** How many times a start that failed in a way a retry may fix (the store or GitHub unavailable, a busy project) is tried before the project is recorded as not started. */
export const PENDING_START_ATTEMPTS_MAX = 5;
/** The most WAIT rows one pass reads (a paged scan of the company's partition, then the oldest first); a company with more has the rest read by the next passes. */
export const PENDING_START_SCAN_MAX = 1_000;
/** How many starts one pass makes at once (the same number a bulk create used to make at once). */
export const PENDING_START_AT_ONCE = 4;
/**
 * The time a start needs to be worth beginning: one automatic start took 8 to 10 seconds on beta (it pins each repository's head and reads the project's services plan). A pass never begins a start with less than this left of its
 * budget, so a pass ends before its function does and no start is cut off half way.
 */
export const PENDING_START_NEEDS_MS = 10_000;

export const pendingStartPartition = (orgId: OrgId): string => orgScoped(orgId, "GET_READY_PENDING");
export const pendingStartKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: pendingStartPartition(orgId), sk: `WAIT#${project}` });
export const notStartedKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: pendingStartPartition(orgId), sk: `NOTSTARTED#${project}` });
const WAIT_PREFIX = "WAIT#";

/**
 * Why a project was not started, in fixed words (a typed table: the page and the inbox show these, never the refusal's own text). `no_access`: the person who made the project no longer manages it; `project_gone`: it is archived or
 * no longer there; `not_a_member` and `revoked`: the person who made it is no longer a member, or their sign-in was revoked; `refused`: any other refusal no retry changes; `gave_up`: the start failed every try; `expired`: the start waited
 * a day for a free place; `not_recorded`: no row could be written for the project at all.
 */
export const NOT_STARTED_WORDS = {
  no_access: "Rovara could not get this project ready: the person who connected it no longer manages it. An owner or admin can press Get ready.",
  project_gone: "Rovara could not get this project ready: it is archived or no longer there.",
  not_a_member: "Rovara did not get this project ready: the person who connected it is no longer in the company. An owner or admin can press Get ready.",
  revoked: "Rovara did not get this project ready: the sign-in of the person who connected it was revoked. An owner or admin can press Get ready.",
  refused: "Rovara could not start Get ready for this project. Press Get ready to try again.",
  gave_up: "Rovara tried several times and could not start Get ready for this project. Press Get ready to try again.",
  expired: "Get ready waited a day for a free place and did not start. Press Get ready to try again.",
  not_recorded: "Rovara could not record that this project needs Get ready, so it did not start. Press Get ready.",
} as const;
export type NotStartedReason = keyof typeof NOT_STARTED_WORDS;
export const isNotStartedReason = (value: unknown): value is NotStartedReason => typeof value === "string" && Object.hasOwn(NOT_STARTED_WORDS, value);

/** The reason a refusal's error code stands for. Every code has one; a code this table does not know is a plain refusal. */
export function notStartedReasonOf(code: string): NotStartedReason {
  if (code === "FORBIDDEN") return "no_access";
  if (code === "NOT_FOUND" || code === "PROJECT_NOT_FOUND" || code === "PROJECT_ARCHIVED") return "project_gone";
  return "refused";
}

/** What the environment read says of a project with no run: its Get ready is waiting to start, or was not started and why. */
export interface GetReadyView { state: "waiting" | "not_started"; reason?: NotStartedReason; words?: string; since: string }

/** One WAIT row. `personId` is the sign-in person who made the project; their standing is read again when the start is made. */
export interface PendingStart { orgId: OrgId; project: string; personId: string; requestId: string; createdAt: number; attempts: number }

/**
 * The request id of a project's automatic start: the same every time for one company, project and row (the row's own time of making is in it, so a project made again later under the same name is a new start), shaped as the
 * start route needs (a version 5 style UUID), so a repeat of the start is the first one's duplicate and never a second run (the start route answers a repeated request id with the run it made).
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
  /** The person's line is full, or they are rate limited: the row stays, uncounted, until a later pass can start it (or a day passes). */
  | { kind: "waiting" }
  /** A failure a retry may fix: the row stays and the try is counted. */
  | { kind: "retry"; reason: string }
  /** The start can never work for this project as asked: the project is recorded as not started with this typed reason (and the refusal's code, for the log). */
  | { kind: "gone"; reason: NotStartedReason; code?: string };

/**
 * Reads the start route's answer. Only the answer's status and its error code decide, never its words: 200 and 202 are a run; `WORKSPACE_LIMIT` (a full line) and 429 (rate limited) wait; `WORKSPACE_BUSY`, `RUNTIME_UNAVAILABLE`, 408
 * and any 5xx may pass; any other refusal does not.
 */
export function pendingAnswerOf(response: { statusCode: number; body: string }): PendingStartAnswer {
  if (response.statusCode === 200 || response.statusCode === 202) return { kind: "started" };
  let code = "error";
  try {
    const found = (JSON.parse(response.body) as { error?: { code?: unknown } } | null)?.error?.code;
    if (typeof found === "string" && /^[A-Z_]{1,64}$/u.test(found)) code = found;
  } catch { /* not JSON: a failure with no code */ }
  if (code === "WORKSPACE_LIMIT" || response.statusCode === 429) return { kind: "waiting" };
  if (code === "WORKSPACE_BUSY" || code === "RUNTIME_UNAVAILABLE" || response.statusCode === 408 || response.statusCode >= 500) return { kind: "retry", reason: code };
  return { kind: "gone", reason: notStartedReasonOf(code), code };
}

/** Runs `work` on every item, at most `limit` at once. Never throws: `work` settles its own failures. */
async function eachAtOnce<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await work(items[next++]!); }));
}

/**
 * Records one WAIT row for each project, as the person who made them. Idempotent: a project that already has a row keeps it (and its count of tries). A row's write that fails is tried once more. Returns, for each project that has a
 * row now, the request id its start is made with. A project missing from the answer has NO row (the store would not take it): the caller must start it at once, or tell the person it was not started; it is never an error here.
 */
export async function recordPendingStarts(store: Pick<DocumentStore, "put" | "get" | "delete">, input: { orgId: OrgId; personId: string; projects: readonly string[]; nowMs: number }): Promise<Map<string, string>> {
  const kept = new Map<string, string>();
  const once = async (project: string): Promise<string | undefined> => {
    const row: StoredDocument = {
      ...pendingStartKey(input.orgId, project), entityType: "GET_READY_PENDING", state: "waiting", orgId: input.orgId, project, personId: input.personId, requestId: pendingRequestId(input.orgId, project, input.nowMs),
      createdAt: input.nowMs, attempts: 0, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.nowMs / 1000) + PENDING_START_KEEP_SECONDS,
    };
    const written = await store.put({ item: row, condition: when.absent() });
    const requestId = written.applied ? row["requestId"] : (await store.get(pendingStartKey(input.orgId, project)))?.["requestId"];
    return typeof requestId === "string" ? requestId : undefined;
  };
  await eachAtOnce([...new Set(input.projects)], 8, async (project) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const requestId = await once(project);
        if (requestId !== undefined) {
          kept.set(project, requestId);
          // An older "not started" record of a project of this name is stale now: this project's start is owed again.
          await store.delete({ key: notStartedKey(input.orgId, project) }).catch(() => undefined);
          return;
        }
      } catch { /* tried once more, then left out of the answer: the caller handles a project with no row */ }
    }
  });
  return kept;
}

/** Takes away both rows of a project (its start answered, or a person pressed Get ready themselves). A row already gone is fine. */
export async function settlePendingStart(store: Pick<DocumentStore, "delete">, orgId: OrgId, project: string): Promise<void> {
  await store.delete({ key: pendingStartKey(orgId, project) }).catch(() => undefined);
  await store.delete({ key: notStartedKey(orgId, project) }).catch(() => undefined);
}

/**
 * Records that a project will not be started by itself, and why: the WAIT row (when there is one) becomes the NOTSTARTED row in one transaction, so the project is never between the two. Returns whether the record was written;
 * a false answer is for the caller to log (the project then has its normal Get ready button and nothing else).
 */
export async function recordNotStarted(store: Pick<DocumentStore, "transact">, input: { orgId: OrgId; project: string; personId: string; reason: NotStartedReason; nowMs: number; hadRow: boolean }): Promise<boolean> {
  const row: StoredDocument = {
    ...notStartedKey(input.orgId, input.project), entityType: "GET_READY_PENDING", state: "not_started", orgId: input.orgId, project: input.project, personId: input.personId, reason: input.reason, since: input.nowMs,
    [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.nowMs / 1000) + NOT_STARTED_KEEP_SECONDS,
  };
  try {
    // The WAIT row must still be there: a person's own press (or the create's own start) that settled it since this pass read it means the project has a run, and no "not started" record or notice is owed.
    const result = await store.transact([{ kind: "put", item: row }, ...(input.hadRow ? [{ kind: "delete" as const, key: pendingStartKey(input.orgId, input.project), condition: when.exists("requestId") }] : [])]);
    return result.applied;
  } catch {
    return false;
  }
}

const isoOf = (ms: unknown): string | undefined => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

/** What the page is told about a project's Get ready when it has no run: waiting to start, or not started and why. Undefined when neither row exists (or one does not read). */
export async function readGetReady(store: Pick<DocumentStore, "get">, orgId: OrgId, project: string): Promise<GetReadyView | undefined> {
  const [waiting, dropped] = await Promise.all([store.get(pendingStartKey(orgId, project)), store.get(notStartedKey(orgId, project))]);
  if (dropped !== undefined && dropped["orgId"] === orgId && dropped["state"] === "not_started" && isNotStartedReason(dropped["reason"])) {
    const since = isoOf(dropped["since"]);
    if (since !== undefined) return { state: "not_started", reason: dropped["reason"], words: NOT_STARTED_WORDS[dropped["reason"]], since };
  }
  if (waiting !== undefined && waiting["orgId"] === orgId && waiting["state"] === "waiting") {
    const since = isoOf(waiting["createdAt"]);
    if (since !== undefined) return { state: "waiting", since };
  }
  return undefined;
}

const numberOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/**
 * The company's WAIT rows, oldest first: a paged scan of the partition's WAIT rows (at most `PENDING_START_SCAN_MAX`, read in key order), sorted by when each was made. The keys are by project, so the order is made here: it is
 * exact up to the scan bound; past it, the rows read are the first by project name, and the rest are read as those are started. A row that does not read is left out.
 */
export async function listPendingStarts(store: Pick<DocumentStore, "query">, orgId: OrgId): Promise<PendingStart[]> {
  // Bounded: pages are read only until `PENDING_START_SCAN_MAX` rows are in hand, so a pass's read cost never grows with the partition.
  const items: StoredDocument[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: pendingStartPartition(orgId), sk: { op: "beginsWith", prefix: WAIT_PREFIX }, limit: PENDING_START_SCAN_MAX - items.length, ...(cursor === undefined ? {} : { cursor }) });
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined && items.length < PENDING_START_SCAN_MAX);
  const rows: PendingStart[] = [];
  for (const item of items.slice(0, PENDING_START_SCAN_MAX)) {
    if (item["entityType"] !== "GET_READY_PENDING" || item["state"] !== "waiting" || item["orgId"] !== orgId || typeof item["project"] !== "string" || typeof item["personId"] !== "string" || typeof item["requestId"] !== "string") continue;
    rows.push({ orgId, project: item["project"], personId: item["personId"], requestId: item["requestId"], createdAt: numberOf(item["createdAt"]), attempts: numberOf(item["attempts"]) });
  }
  return rows.sort((left, right) => left.createdAt - right.createdAt || (left.project < right.project ? -1 : 1));
}

export interface PendingStartsReport { found: number; started: number; waiting: number; retried: number; notStarted: number; notReached: number }

export interface PendingStartsDeps {
  store: Pick<DocumentStore, "query" | "update" | "delete" | "transact">;
  orgId: OrgId;
  now: () => number;
  /** The time this pass may use. A start is begun only while `PENDING_START_NEEDS_MS` of it is left. */
  budgetMs: number;
  /** Makes the start for one row as the person who made the project. Throws are read as a failure a retry may fix. */
  start(row: PendingStart): Promise<PendingStartAnswer>;
  /**
   * Tells, once for a pass, that `count` of the projects a person made were recorded as not started, for the `reasons` given (each once). The host decides who hears it: a person who left the company or whose sign-in was
   * revoked cannot be told, so their notice goes to the company's admins. Never throws into the pass.
   */
  tell?(personId: string, count: number, reasons: readonly NotStartedReason[]): Promise<void>;
  log: (entry: Record<string, unknown>) => void;
  /** Tests only: how many starts run at once (default `PENDING_START_AT_ONCE`) and the time one needs (default `PENDING_START_NEEDS_MS`). */
  atOnce?: number;
  needsMs?: number;
}

/**
 * One pass over the company's rows. Rows are taken oldest first, `PENDING_START_AT_ONCE` at a time, while the pass has the time a start needs; the rest are left for the next pass. A person whose line is full (or who is rate
 * limited) is not asked again in the same pass (their other projects would get the same answer, ten seconds each). A row that waited longer than a day, a refusal no retry changes and a start that failed every try each become a
 * NOTSTARTED record with their typed reason, and the person is told once. Never throws.
 */
export async function runPendingStarts(deps: PendingStartsDeps): Promise<PendingStartsReport> {
  const report: PendingStartsReport = { found: 0, started: 0, waiting: 0, retried: 0, notStarted: 0, notReached: 0 };
  let rows: PendingStart[];
  try { rows = await listPendingStarts(deps.store, deps.orgId); } catch { deps.log({ event: "project.get_ready_pending_unreadable" }); return report; }
  report.found = rows.length;
  const begun = deps.now();
  const needs = deps.needsMs ?? PENDING_START_NEEDS_MS;
  const full = new Set<string>();
  const told = new Map<string, { count: number; reasons: Set<NotStartedReason> }>();
  const drop = async (row: PendingStart, reason: NotStartedReason, code?: string): Promise<void> => {
    const written = await recordNotStarted(deps.store, { orgId: row.orgId, project: row.project, personId: row.personId, reason, nowMs: deps.now(), hadRow: true });
    report.notStarted += 1;
    deps.log({ event: written ? "project.get_ready_not_started" : "project.get_ready_not_started_unrecorded", project: row.project, reason, ...(code === undefined ? {} : { code }) });
    // A record that could not be written leaves the WAIT row, so the next pass drops it again: the project is never silently lost.
    if (written) {
      const entry = told.get(row.personId) ?? { count: 0, reasons: new Set<NotStartedReason>() };
      entry.count += 1;
      entry.reasons.add(reason);
      told.set(row.personId, entry);
    }
  };
  let next = 0;
  const settle = async (row: PendingStart, answer: PendingStartAnswer): Promise<void> => {
    if (answer.kind === "started") { report.started += 1; deps.log({ event: "project.get_ready_auto_started", project: row.project, by: "pending" }); await settlePendingStart(deps.store, row.orgId, row.project); return; }
    if (answer.kind === "waiting") { report.waiting += 1; full.add(row.personId); deps.log({ event: "project.get_ready_auto_waiting", project: row.project }); return; }
    if (answer.kind === "gone") { await drop(row, answer.reason, answer.code); return; }
    if (row.attempts + 1 >= PENDING_START_ATTEMPTS_MAX) { await drop(row, "gave_up", answer.reason); return; }
    report.retried += 1;
    deps.log({ event: "project.get_ready_auto_start_failed", project: row.project, reason: answer.reason, by: "pending" });
    await deps.store.update({ key: pendingStartKey(row.orgId, row.project), ops: [change.add("attempts", 1)], condition: when.exists("attempts") }).catch(() => undefined);
  };
  // A start that waited a day for a place is recorded as not started first (it costs no start's time).
  const stale = rows.filter((row) => deps.now() - row.createdAt > PENDING_START_WAIT_MAX_MS);
  await eachAtOnce(stale, PENDING_START_AT_ONCE, (row) => drop(row, "expired"));
  const live = rows.filter((row) => !stale.includes(row));
  const worker = async (): Promise<void> => {
    while (next < live.length) {
      // The time is checked BEFORE a row is taken, so a row is never taken and then left.
      const left = deps.budgetMs - (deps.now() - begun);
      if (left < needs) return;
      const row = live[next++]!;
      if (full.has(row.personId)) { report.notReached += 1; continue; }
      // A start that does not answer in the time the pass has left is a failure a retry may fix (its idempotent request id makes the next try the first one's duplicate if it did finish).
      let answer: PendingStartAnswer;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        answer = await Promise.race([deps.start(row), new Promise<PendingStartAnswer>((resolve) => { timer = setTimeout(() => { resolve({ kind: "retry", reason: "timeout" }); }, Math.max(1, left)); })]);
      } catch { answer = { kind: "retry", reason: "error" }; } finally { if (timer !== undefined) clearTimeout(timer); }
      await settle(row, answer);
    }
  };
  await Promise.all(Array.from({ length: Math.min(deps.atOnce ?? PENDING_START_AT_ONCE, Math.max(live.length, 1)) }, worker));
  report.notReached += Math.max(0, live.length - next);
  if (deps.tell !== undefined) for (const [personId, { count, reasons }] of told) { try { await deps.tell(personId, count, [...reasons]); } catch { deps.log({ event: "project.get_ready_not_started_untold" }); } }
  return report;
}
