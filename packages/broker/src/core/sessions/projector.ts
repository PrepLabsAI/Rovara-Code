// The projector (lane L6b, inventory B6): keeps summaries current by listening to the task's changes. In the hosted product it reads the table's stream; here it is a consumer of the document store's change
// feed (the port's replacement for the stream readers). It works out which sessions a batch touches and refreshes each once; a refresh recomputes from the source records, so a stale, repeated or out-of-order
// batch only means looking again. The session sweep (sweep.ts) catches whatever a batch missed.
import { companyOfChange, openAgentSessionKey, type DocumentChange, type OrgId, type SessionId } from "@agentx/contracts";
import { taskSessionId } from "./create.js";
import { refreshSessionSummary, type SummaryDependencies } from "./summary.js";

export const SESSION_PROJECTOR_CONSUMER = "session-projector";
const PER_BATCH_MAX = 100;
/** The sort key a task's tracking items start with (`mergeTrackingKey`). */
const TRACKING_ITEM_SK_PREFIX = "MERGE_TRACKING#";
const CONCURRENCY = 8;

/** `forced`: the change is of a record the task's stamp does not see (its tracking item), so the session is refreshed in full whatever the stamp says. */
export interface SessionTarget { orgId: OrgId; sessionId: SessionId; forced?: true }

/** The task id of a task's own record (`DEVTASK#<id>` / `META` that says it is one), the only row whose session is derived when the record does not name it. */
function taskIdOfOwnRecord(change: DocumentChange, document: Record<string, unknown> | undefined): string | undefined {
  const taskId = document?.["taskId"];
  const own = change.key.sk === "META" && document?.["entityType"] === "DEVELOPER_TASK" && taskId === change.key.pk.slice("DEVTASK#".length);
  return own && typeof taskId === "string" ? taskId : undefined;
}

/** The session one image of a change is about: the one it names, else (a task's own record) the one its id gives. */
function sessionIdOf(change: DocumentChange, document: Record<string, unknown> | undefined): string | undefined {
  const named = document?.["sessionId"];
  if (typeof named === "string") return named;
  const derived = taskIdOfOwnRecord(change, document);
  return derived === undefined ? undefined : taskSessionId(derived);
}

/**
 * Which sessions a batch of changes is about: a task document (`DEVTASK#<id>` partitions) that names its session and company, before or after the change. A task's own record that names no session is about the one session
 * its id gives (`taskSessionId`, the same derivation the start uses). Anything else is not about a session.
 * The company is the record's own, and the refresh re-checks it against the session, so a change cannot make a session refresh for another company. `companyId` narrows a batch to one company's changes (a caller that already
 * holds only its own company's changes passes it again as a second check).
 */
export function sessionTargetsOf(changes: readonly DocumentChange[], companyId?: string): SessionTarget[] {
  const targets = new Map<string, SessionTarget>();
  for (const change of changes) {
    const owner = change.key.pk.startsWith("DEVTASK#") ? companyOfChange(change) : undefined;
    if (owner === undefined || (companyId !== undefined && owner !== companyId)) continue;
    for (const sessionId of [change.after, change.before].map((document) => sessionIdOf(change, document))) {
      if (sessionId !== undefined) targets.set(`${owner}\u0000${sessionId}`, { ...targets.get(`${owner}\u0000${sessionId}`), orgId: owner, sessionId });
    }
    // A task's tracking item (where its pull request stands: "Opening a pull request" to "Ready to merge") is not in the stamp of the task's own record, so a change of it was only seen by the sweep's age limit, up to an hour on a
    // busy install (beta 2026-12-14). Its session is refreshed at once, and whatever the stamp says.
    if (change.key.sk.startsWith(TRACKING_ITEM_SK_PREFIX)) {
      const sessionId = taskSessionId(change.key.pk.slice("DEVTASK#".length));
      targets.set(`${owner}\u0000${sessionId}`, { orgId: owner, sessionId, forced: true });
    }
  }
  return [...targets.values()].slice(0, PER_BATCH_MAX);
}

export interface ProjectOptions {
  /** Only this company's changes are looked at. */
  companyId?: string;
  /** Asked before each session: false stops the batch there (the sessions not reached are `deferred`, and the sweep catches them). A bounded pass gives its allowance here. */
  hasRoom?: () => boolean;
  /** Sessions refreshed at once. Default 8. A caller with a shared allowance (`hasRoom`) asks for 1 so the allowance is judged between sessions. */
  concurrency?: number;
  /** Keep the stamp of the task's record on the session's open-list row, as the sweep does, so the sweep's next passes skip a session this refresh just read. */
  recordStamp?: boolean;
  /**
   * Skip a session whose task's record still has the stamp its open-list row keeps (the sweep's own test): a repeated write, or a write of a field the stamp does not follow, costs one row read and one stamp read, not a
   * full refresh. A row with no stamp, a source with no stamps and a probe that fails are a full refresh; what the stamp cannot see is the sweep's three-minute "due" refresh.
   */
  skipUnchanged?: boolean;
}

/** True when the session's open-list row keeps a stamp and the task's record still has it. A failed read is never a reason to skip. */
async function stampUnchanged(deps: SummaryDependencies, target: SessionTarget): Promise<boolean> {
  const stamps = deps.facts.stamps?.bind(deps.facts);
  if (stamps === undefined) return false;
  try {
    const row = await deps.store.get(openAgentSessionKey(target.orgId, target.sessionId));
    const taskId = row?.["taskId"], stamp = row?.["stamp"];
    if (row?.["orgId"] !== target.orgId || typeof taskId !== "string" || typeof stamp !== "string" || typeof row["fullAt"] !== "string") return false;
    const [current] = await stamps(target.orgId, [taskId]);
    return current !== undefined && current === stamp;
  } catch {
    return false;
  }
}

/** One session's refresh: what became of it. A refresh that fails is logged, never thrown. */
async function refreshTarget(deps: SummaryDependencies, target: SessionTarget, options: ProjectOptions): Promise<"refreshed" | "failed" | "deferred" | "skipped"> {
  if (options.hasRoom?.() === false) return "deferred";
  if (options.skipUnchanged === true && target.forced !== true && await stampUnchanged(deps, target)) return "skipped";
  try {
    await refreshSessionSummary(deps, target.orgId, target.sessionId, options.recordStamp === true ? { recordStamp: true, markActive: true } : {});
    return "refreshed";
  } catch (error) {
    const log = deps.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify({ component: "broker", ...entry })));
    log({ event: "agent_session.projector_refresh_failed", sessionId: target.sessionId, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

/**
 * Runs the refreshes of a batch, a few at a time. A refresh that fails is logged and the rest go on; the batch handler throws only when every refresh failed, so the feed retries it. A repeated or stale batch is only a
 * reason to look again: `refreshSessionSummary` recomputes from the source records and writes only when the summary's digest differs, so a refresh with nothing new writes nothing.
 */
export async function projectChanges(deps: SummaryDependencies, changes: readonly DocumentChange[], options: ProjectOptions = {}): Promise<{ refreshed: number; failed: number; deferred?: number; skipped?: number }> {
  const targets = sessionTargetsOf(changes, options.companyId);
  const counts = { refreshed: 0, failed: 0, deferred: 0, skipped: 0 };
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < targets.length; index = next++) counts[await refreshTarget(deps, targets[index]!, options)] += 1;
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? CONCURRENCY, targets.length) }, worker));
  if (targets.length > 0 && counts.failed === targets.length) throw new Error("no session could be refreshed");
  return { refreshed: counts.refreshed, failed: counts.failed, ...(counts.deferred === 0 ? {} : { deferred: counts.deferred }), ...(counts.skipped === 0 ? {} : { skipped: counts.skipped }) };
}

/** Subscribes the projector to the store's change feed. A store without one answers `undefined`: the sweep alone keeps summaries current. */
export async function startSessionProjector(deps: SummaryDependencies): Promise<{ stop(): Promise<void> } | undefined> {
  const feed = (deps.store).changes;
  if (feed === undefined) return undefined;
  return feed.subscribe(SESSION_PROJECTOR_CONSUMER, async (changes) => { await projectChanges(deps, changes); });
}
