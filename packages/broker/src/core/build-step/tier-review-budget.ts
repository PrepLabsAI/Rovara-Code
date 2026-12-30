// The count of the background reviewer calls one task may make (beta 2026-11-30: one task paid for 813 of them in three days, $14.96 on a $1 estimate).
//
// WHAT WENT WRONG   The tier pass (`tier-checks.ts`) is asked again for an open pull request on every merge-tracking tick. It pays for the reviews first and writes their result into the task's record afterwards. When that write
//                   did not land (the record kept changing under it, or it was refused), nothing remembered that the reviews had been paid for, so the next tick paid for them again, without end: every call was inside the
//                   task's spending room (the only limit then was the install's $50 net), and nothing counted the calls themselves.
// WHAT THIS DOES    Each call is counted in a row of its own, BEFORE it is made and whether or not the pass can write its result: one counter for the head being reviewed, one for the whole task, both bumped in ONE atomic
//                   write that refuses once either is at its cap. The count only goes up (a cap is a count of calls asked for, so a repeat cannot lower it), the row is written by nothing else, and a row that cannot be
//                   read or written refuses the call (fail closed). The cap is of CALLS, so it holds however the loop came about; the task's spending room is still asked first, by the meter.
import { GROWTH_FINDINGS_ITEMS_MAX, GROWTH_FINDING_TEXT_MAX, change, companyScoped, when, type OrgId, type TransactItem } from "@agentx/contracts";
import { stageAudit } from "../task-flow/admission.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { GrownReviewResult, GrownReviewRole, RoleAskMark, RoleAsks, RoleKeep } from "./tier-review-calls.js";

/**
 * The most calls one head of a pull request is reviewed with. A head needs the floor's questions (1) or the grown tier's two reviews (2); a reviewer that is down is asked again at most `REVIEW_RUNS_MAX` (3) times, each
 * run asking two reviews with one retry before anything was sent: 2 + 3 x 4 = 14. A call that is refused before it is sent costs nothing, so the cap is above what an honest head can use. OP 1229: a call with the reply format that was not
 * answered is asked again plain in the same run, and the review stays plain on that head after it: one more call for each of the two reviews, 16.
 */
export const REVIEWER_CALLS_PER_HEAD_MAX = 16;
/** The most background reviewer calls one task makes in all (about fifteen heads' worth of honest reviews). A task that reaches it is not reviewed again by itself; a person decides. */
export const REVIEWER_CALLS_PER_TASK_MAX = 50;

/** `ok`: the call may be made and is counted. `head` / `task`: that cap is reached. `unreadable`: the count could not be read or written, so nothing is asked of the reviewer. */
export type ReviewerCallReservation = "ok" | "head" | "task" | "unreadable";

/**
 * The partition of one task's reviewer-call counters and kept results: `ORG#<company>#TIER_REVIEW_CALLS#<task>` (companyScoped), so the company purge, which removes every `ORG#<company>#...` partition, removes every row of it
 * (counters and RESULT rows alike) with no purge change; each row also names its company and task. The rows hold ids, counts, which review said what and (BETA 12-14, C-3) the words of the findings that must be fixed, redacted and cut (`mustFixItemsOf`), so the task page can list them; never a person, so a person erase has nothing here.
 */
export const reviewerCallsPk = (companyId: OrgId, taskId: string): string => companyScoped(String(companyId), `TIER_REVIEW_CALLS#${taskId}`);
const TASK_SK = "TASK";
const headSk = (head: string): string => `HEAD#${head}`;

/** What every row of the counter is (named here, as a record, for the company inventory). */
const ROW = { entityType: "TIER_REVIEW_CALLS" } as const;

const room = (max: number) => when.or(when.notExists("count"), when.lt("count", max));
const bump = (companyId: OrgId, taskId: string, at: string) => [change.add("count", 1), change.setIfAbsent("entityType", ROW.entityType), change.setIfAbsent("companyId", String(companyId)), change.setIfAbsent("taskId", taskId), change.set("lastAt", at)];

/**
 * Counts one reviewer call for `head` of the task, atomically: the head's counter and the task's counter go up together, or neither does (and the answer says which cap was reached). Never throws.
 * `limits` are for tests only; the caps are the constants above.
 */
export async function reserveReviewerCall(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now">, input: { taskId: string; head: string }, limits: { perHead?: number; perTask?: number } = {}): Promise<ReviewerCallReservation> {
  const perHead = limits.perHead ?? REVIEWER_CALLS_PER_HEAD_MAX;
  const perTask = limits.perTask ?? REVIEWER_CALLS_PER_TASK_MAX;
  const pk = reviewerCallsPk(deps.companyId, input.taskId);
  const at = (deps.now?.() ?? new Date()).toISOString();
  try {
    const written = await deps.store.transact([
      { kind: "update", key: { pk, sk: headSk(input.head) }, ops: [...bump(deps.companyId, input.taskId, at), change.setIfAbsent("head", input.head)], condition: room(perHead) },
      { kind: "update", key: { pk, sk: TASK_SK }, ops: bump(deps.companyId, input.taskId, at), condition: room(perTask) },
    ]);
    if (written.applied) return "ok";
    // The task's own cap is the wider fact: when both are reached the person is told about the task.
    return written.failed.includes(1) ? "task" : "head";
  } catch {
    return "unreadable";
  }
}

// ---- the reviews already paid for are kept, so a result that could not be written is not paid for again
//
// The count above only STOPS a loop; it does not stop paying twice. The reviews of a head that RAN (every review answered, in the right shape) are therefore also kept, in a row of their own, right after they are paid for and
// before the task's record is written: when that write does not land, the next pass reads the kept answer and writes it, instead of asking the reviewer again. The row is for one head and level, written once (never
// overwritten: the first answer paid for is the answer), and only a completed review is kept (a review that did not run gave no answer, and is asked again as it always was).
const resultSk = (head: string, level: string): string => `RESULT#${head}#${level}`;
/** The level word the small change's one code review of a version no review step saw is kept under (its own row beside the grown levels'). */
export const UNREVIEWED_SMALL_LEVEL = "small_unreviewed";

/** The answer the reviews of this head and level already gave, or undefined (none kept, or the row cannot be read: the reviews are then asked, still under the count). Never throws. */
export async function keptReviewResult(deps: Pick<TaskFlowDeps, "store" | "companyId">, input: { taskId: string; head: string; level: string }): Promise<GrownReviewResult | undefined> {
  try {
    const row = await deps.store.get({ pk: reviewerCallsPk(deps.companyId, input.taskId), sk: resultSk(input.head, input.level) }) as Record<string, unknown> | undefined;
    if (row === undefined || row["companyId"] !== String(deps.companyId) || row["taskId"] !== input.taskId || row["head"] !== input.head || row["level"] !== input.level) return undefined;
    const { findings, mustFix, roles } = row;
    if (typeof findings !== "number" || typeof mustFix !== "number" || !Number.isSafeInteger(findings) || !Number.isSafeInteger(mustFix) || findings < 0 || mustFix < 0 || mustFix > findings) return undefined;
    const items = keptItemsOf(row["items"]);
    return { completed: true, findings, mustFix, ...(roles === null || typeof roles !== "object" ? {} : { roles }), ...(items === undefined ? {} : { items }) };
  } catch {
    return undefined;
  }
}

/** The words kept of the must-fix findings, as a row holds them: only well-formed entries (a role of the two reviews and a bounded line), at most the bound. Undefined: the row kept none (a row written before the words were, or none to keep). */
function keptItemsOf(value: unknown): Array<{ role: GrownReviewRole; text: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.flatMap((entry): Array<{ role: GrownReviewRole; text: string }> => {
    const item = entry as { role?: unknown; text?: unknown } | null;
    return item !== null && typeof item === "object" && (item.role === "code_review" || item.role === "security_review") && typeof item.text === "string" && item.text !== "" && item.text.length <= 4 * GROWTH_FINDING_TEXT_MAX
      ? [{ role: item.role, text: item.text }] : [];
  }).slice(0, 2 * GROWTH_FINDINGS_ITEMS_MAX);
  return items.length === 0 ? undefined : items;
}

/**
 * The words of the must-fix findings the reviews of this head and level kept, for the task page: read from the two roles' own rows (each is kept the moment its review returns), so a round whose combined row was never written still shows what
 * was found. Never throws; an empty list when nothing was kept.
 */
export async function keptReviewItems(deps: Pick<TaskFlowDeps, "store" | "companyId">, input: { taskId: string; head: string; level: string }): Promise<{ mustFix: number; items: Array<{ role: GrownReviewRole; text: string }> }> {
  const roles = await Promise.all((["code_review", "security_review"] as const).map((role) => keptReviewResult(deps, { ...input, level: `${input.level}#${role}` })));
  return { mustFix: roles.reduce((sum, result) => sum + (result?.mustFix ?? 0), 0), items: roles.flatMap((result) => result?.items ?? []) };
}

/** Keeps the answer of reviews that ran, for this head and level, once. Never throws: a row that cannot be written leaves the count as the only stop. */
export async function keepReviewResult(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now">, input: { taskId: string; head: string; level: string; result: GrownReviewResult }): Promise<void> {
  if (!input.result.completed) return;
  try {
    await deps.store.transact([{
      kind: "put",
      item: { pk: reviewerCallsPk(deps.companyId, input.taskId), sk: resultSk(input.head, input.level), entityType: ROW.entityType, companyId: String(deps.companyId), taskId: input.taskId, head: input.head, level: input.level,
        findings: input.result.findings, mustFix: input.result.mustFix, ...(input.result.roles === undefined ? {} : { roles: JSON.parse(JSON.stringify(input.result.roles)) as never }),
        ...(input.result.items === undefined || input.result.items.length === 0 ? {} : { items: JSON.parse(JSON.stringify(input.result.items)) as never }), at: (deps.now?.() ?? new Date()).toISOString() },
      condition: when.absent(),
    }]);
  } catch { /* already kept (the first answer stands) or not writable */ }
}

/**
 * Each review's own answer, kept the moment it returns (its row is this head's and level's with the role added: `standard#code_review`). A call may run for `REVIEW_TIMEOUT_MS` and the function that asked for it for less: when the
 * function ends between the two reviews, the first one's answer is already kept, and the next pass asks only the one that is missing.
 */
export const roleReviewKeep = (deps: Pick<TaskFlowDeps, "store" | "companyId" | "now">, input: { taskId: string; head: string; level: string }): RoleKeep => {
  const levelOf = (role: GrownReviewRole): string => `${input.level}#${role}`;
  return { get: (role) => keptReviewResult(deps, { ...input, level: levelOf(role) }), put: (role, result) => keepReviewResult(deps, { ...input, level: levelOf(role), result }) };
};

/**
 * OP 1229: the mark of each review's ask (`RoleAskMark`), in a row of its own beside its kept answer (`ASK#<head>#<level>#<role>`). Never throws: a mark that cannot be read or written means the review is asked plain, as it always was.
 * `clear` takes away whatever mark is there. `recorded`: the writes that take away the marks of the unreadable answers this pass read or got, made in the SAME commit that puts their round on the task's record: a mark left behind would
 * be read as the next run's answer, and count a run that never asked. The mark of a format call that never ended is no part of it (that review stays plain on this head).
 */
export function roleAskMarks(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now">, input: { taskId: string; head: string; level: string }): Pick<RoleAsks, "get" | "put" | "clear"> & { recorded: () => TransactItem[] } {
  const pk = reviewerCallsPk(deps.companyId, input.taskId);
  const keyOf = (role: GrownReviewRole) => ({ pk, sk: `ASK#${input.head}#${input.level}#${role}` });
  const unread = new Set<GrownReviewRole>();
  return {
    get: async (role) => {
      try {
        const row = await deps.store.get(keyOf(role));
        // A row that is there and does not say more is an ask that never ended: the next one is plain.
        if (row === undefined) return undefined;
        if (row["state"] !== "unreadable") return { state: "format_open" };
        unread.add(role);
        return { state: "unreadable", askAgain: row["askAgain"] === true };
      } catch { return { state: "format_open" }; }
    },
    put: async (role, mark: RoleAskMark) => {
      if (mark.state === "unreadable") unread.add(role);
      const item = { ...keyOf(role), entityType: ROW.entityType, companyId: String(deps.companyId), taskId: input.taskId, head: input.head, level: input.level, ...mark, at: (deps.now?.() ?? new Date()).toISOString() };
      // A format is opened only where no mark stands: two passes at once never both wait on it.
      try { return (await deps.store.put({ item, ...(mark.state === "format_open" ? { condition: when.absent() } : {}) })).applied; } catch { return false; }
    },
    clear: async (role) => { await deps.store.delete({ key: keyOf(role) }).catch(() => undefined); },
    recorded: () => [...unread].map((role) => ({ kind: "delete", key: keyOf(role) })),
  };
}

/**
 * The reviews of this head and level: the kept answer when they already ran, else `run` (and its answer is kept at once, when it ran, before the caller writes it anywhere). The one place the tier pass pays for the grown
 * tier's reviews, so a pass that cannot write what it paid for finds it kept on the next one.
 */
export async function grownReviewsOnce(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now">, input: { taskId: string; head: string; level: string }, run: () => Promise<GrownReviewResult>): Promise<GrownReviewResult> {
  const kept = await keptReviewResult(deps, input);
  if (kept !== undefined) return kept;
  const result = await run();
  await keepReviewResult(deps, { ...input, result });
  return result;
}

// ---- a person lets the task ask again: the task's count is reset once per press, and the reset is audited
//
// The task's own cap (`REVIEWER_CALLS_PER_TASK_MAX`) is never lifted by Rovara itself. When it is reached the reviews end in a question to a person (`GROWTH_WORDS.taskCallLimit`: Retry the reviews, send the change back, or close
// the task); a person's Retry or send back is the answer, and it starts the task's count again from zero, ONCE for that press: the write is conditioned on the count it read being at the cap and on the number of resets it read,
// so two presses (or a press and a pass) never reset twice for one, and every reset is a `task.reviewer_calls_reset` audit record in the same transaction. The per-head counts are not reset (a head that used its own calls is
// reviewed again only as a new version).

/** Whether the task's own count is at its cap (an unreadable row reads as not: nothing is reset on a guess). */
export async function reviewerCallsAtTaskCap(deps: Pick<TaskFlowDeps, "store" | "companyId">, taskId: string): Promise<boolean> {
  try {
    const row = await deps.store.get({ pk: reviewerCallsPk(deps.companyId, taskId), sk: TASK_SK });
    const count = row?.["count"];
    return typeof count === "number" && count >= REVIEWER_CALLS_PER_TASK_MAX;
  } catch {
    return false;
  }
}

/**
 * A person's move on the task (Retry, send back, any round they start) resets the task's reviewer-call count once, when it is at its cap, with the audit record in the same write. `by` is the person. Never throws: a reset that
 * cannot be written leaves the cap where it is (the reviews then stop again at once, and say so).
 */
export async function resetReviewerCallsByPerson(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now" | "audit">, taskId: string, by: string | undefined): Promise<boolean> {
  try {
    const key = { pk: reviewerCallsPk(deps.companyId, taskId), sk: TASK_SK };
    const row = await deps.store.get(key);
    const count = row?.["count"];
    if (typeof count !== "number" || count < REVIEWER_CALLS_PER_TASK_MAX) return false;
    const resets = typeof row?.["resets"] === "number" ? row["resets"] : 0;
    const at = (deps.now?.() ?? new Date()).toISOString();
    const written = await deps.store.transact([
      {
        kind: "update", key, ops: [change.set("count", 0), change.set("resets", resets + 1), change.set("lastResetAt", at)],
        condition: when.and(when.gte("count", REVIEWER_CALLS_PER_TASK_MAX), resets === 0 ? when.notExists("resets") : when.eq("resets", resets)),
      },
      ...stageAudit(deps as TaskFlowDeps, { eventId: `task.reviewer_calls_reset:${taskId}:${String(resets + 1)}`, actor: { type: "person", id: by ?? "owner" }, action: "task.reviewer_calls_reset", subject: { type: "task", id: taskId }, details: { calls: count, reset: resets + 1 } }),
    ]);
    return written.applied;
  } catch {
    return false;
  }
}

/** The reviews' Retry (`scope-question.ts` `retryScopeChecks`), whose caller may hand no audit sink or company: with no sink nothing is reset (an unaudited reset never happens); the company is the task's when none is given. */
export async function resetReviewerCallsOnRetry(deps: Pick<TaskFlowDeps, "store" | "now"> & Partial<Pick<TaskFlowDeps, "companyId" | "audit">>, taskCompanyId: string, taskId: string, by: string | undefined): Promise<boolean> {
  if (deps.audit === undefined) return false;
  return resetReviewerCallsByPerson({ store: deps.store, audit: deps.audit, companyId: deps.companyId ?? taskCompanyId, ...(deps.now === undefined ? {} : { now: deps.now }) }, taskId, by);
}
