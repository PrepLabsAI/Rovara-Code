import { AsyncLocalStorage } from "node:async_hooks";
import type { DocumentStore } from "@agentx/contracts";
import type { CoreService } from "../core-host/core-runtime.js";
import { PassBudgetExhausted } from "../core/sessions/sweep.js";
import { MERGE_JOB_PHASES, type MergeJobControl, type MergeJobCost, type MergeJobPhase, type MergeJobScope } from "../services/merge-tracking.js";

export const CORE_PASS_MAX_MS = 20_000;
export const CORE_PASS_MAX_OPERATIONS = 512;
export const CORE_PASS_MAX_ITEMS = 1000;
export const CORE_PASS_MAX_BYTES = 4 * 1024 * 1024;
/** What one session of a session sweep is let to cost before the pass would cut it off half done (`hasRoom`). The merge sweep has no shared pass allowance: each of its jobs has its own cap (`mergeJobBounds`). */
const ROOM_OPERATIONS = 48, ROOM_ITEMS = 120, ROOM_BYTES = 512 * 1024, ROOM_MS = 1_000;

/** Cooperative bound: join every awaited call; never race storage against a timeout and leave a late writer behind. */
export function boundedCorePass(store: DocumentStore, now: () => number, work: (store: DocumentStore, deadlineMs: number, hasRoom: (units?: number) => boolean) => Promise<Record<string, unknown>>): CoreService {
  return {
    async pass({ budgetMs }) {
      if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { complete: false, reason: "budget" };
      const ms = Math.min(budgetMs, CORE_PASS_MAX_MS);
      const deadline = now() + ms;
      let operations = 0, bytes = 0, items = 0, expired = false, exhausted = false;
      const check = () => { if (expired || now() >= deadline || bytes > CORE_PASS_MAX_BYTES || items > CORE_PASS_MAX_ITEMS) { exhausted = true; throw new PassBudgetExhausted(); } };
      const timer = setTimeout(() => { expired = true; }, ms);
      timer.unref();
      // Guard every store operation, including internal reads/writes of the existing services. No key rewriting or tenant inference here.
      const limited = new Proxy(store, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (typeof value !== "function") return value;
          return async (...args: unknown[]) => {
            check();
            if (operations >= CORE_PASS_MAX_OPERATIONS) { exhausted = true; throw new PassBudgetExhausted(); }
            operations += 1;
            const result: unknown = await Reflect.apply(value, target, args);
            items += Array.isArray(result) ? result.length : result !== null && typeof result === "object" && Array.isArray((result as { items?: unknown }).items) ? (result as { items: unknown[] }).items.length : result === undefined ? 0 : 1;
            bytes += Buffer.byteLength(JSON.stringify(result) ?? "");
            check();
            return result;
          };
        },
      });
      try {
        // `units`: how many sessions (or rows) the room is asked for at once: a sweep that reads several at the same time asks for all of them (one when not said).
        const hasRoom = (units = 1) => { const n = Math.max(1, Math.floor(units)); return !expired && deadline - now() >= ROOM_MS && operations + n * ROOM_OPERATIONS <= CORE_PASS_MAX_OPERATIONS && items + n * ROOM_ITEMS <= CORE_PASS_MAX_ITEMS && bytes + n * ROOM_BYTES <= CORE_PASS_MAX_BYTES; };
        const result = await work(limited, deadline, hasRoom);
        check();
        return result;
      } catch {
        if (exhausted) return { complete: false, reason: "budget" };
        throw new Error("the core job could not finish");
      } finally { clearTimeout(timer); }
    },
  };
}

// ---- Batch C lane C2: the merge job's own store safety cap

/**
 * One merge job's store safety cap: what a whole pass of the old sweep was allowed (512 operations, 1,000 items, 4 MiB), now for ONE pull request row, never shared. It is an alarm, not a schedule: a job that reaches it
 * is cut off before its commit (nothing it would show is written) and logs `merge_job.cut` with its costs, and no other job is touched by it.
 */
export interface MergeJobLimits { operations: number; items: number; bytes: number }
export const MERGE_JOB_MAX: Readonly<MergeJobLimits> = { operations: CORE_PASS_MAX_OPERATIONS, items: CORE_PASS_MAX_ITEMS, bytes: CORE_PASS_MAX_BYTES };
/** What a job keeps of its cap for its commit (the head's standing record, the Check's record, the fresh "still waits" read and the verdict read): a commit is begun only while this much is left, and is then never cut. */
export const MERGE_COMMIT_RESERVE = { operations: 32, items: 64, bytes: 256 * 1024 } as const;
/** The phases the cap cuts in: the job's reads and its computing. Its claim, its commit, its settle and its notice are counted, never cut (a cut there would leave half a commit or a row that names no entry). */
const CAPPED_PHASES: ReadonlySet<MergeJobPhase> = new Set<MergeJobPhase>(["read", "verify", "feedback", "reconcile"]);

interface JobState { phase: MergeJobPhase; operations: number; items: number; bytes: number; capHit: boolean; faulted: boolean; committing: boolean; phases: MergeJobCost["phases"]; limits: Readonly<MergeJobLimits> }

const itemsOf = (result: unknown): number => Array.isArray(result) ? result.length : result !== null && typeof result === "object" && Array.isArray((result as { items?: unknown }).items) ? (result as { items: unknown[] }).items.length : result === undefined ? 0 : 1;

/**
 * The merge jobs' bounds over one store: `store` (every call made inside a job counts against that job, and is cut by its cap in the capped phases), `paidStore` (counted, never cut: a paid answer, a row's bookkeeping and the
 * commit's records are always kept) and `scope`, which runs one job with a cap of its own. Outside a job both stores are the store itself. Jobs that run at the same time each have their own count (the job is found from the
 * async context, never from a shared counter).
 */
export function mergeJobBounds(store: DocumentStore, limits: Readonly<MergeJobLimits> = MERGE_JOB_MAX): { store: DocumentStore; paidStore: DocumentStore; scope: MergeJobScope } {
  const jobs = new AsyncLocalStorage<JobState>();
  const cut = (job: JobState): never => { job.capHit = true; throw new PassBudgetExhausted(); };
  const routed = (paid: boolean): DocumentStore => new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const job = jobs.getStore();
        if (job === undefined) return await Reflect.apply(value, target, args) as unknown;
        const capped = !paid && !job.committing && CAPPED_PHASES.has(job.phase);
        if (capped && (job.capHit || job.operations >= job.limits.operations)) cut(job);
        const phase = job.phases[job.phase];
        job.operations += 1;
        phase.operations += 1;
        let result: unknown;
        try {
          result = await Reflect.apply(value, target, args);
        } catch (error) {
          // A store call that failed while the job computed (a refusal, an outage): what the job computed may rest on a read it did not get, so it never commits (the merge core swallows some failed reads).
          if (capped) job.faulted = true;
          throw error;
        }
        const items = itemsOf(result);
        const bytes = Buffer.byteLength(JSON.stringify(result) ?? "");
        job.items += items; job.bytes += bytes; phase.items += items; phase.bytes += bytes;
        if (capped && (job.items > job.limits.items || job.bytes > job.limits.bytes)) cut(job);
        return result;
      };
    },
  });
  const scope: MergeJobScope = async (work) => {
    const job: JobState = { phase: "claim", operations: 0, items: 0, bytes: 0, capHit: false, faulted: false, committing: false, phases: Object.fromEntries(MERGE_JOB_PHASES.map((name) => [name, { operations: 0, items: 0, bytes: 0 }])) as MergeJobCost["phases"], limits };
    const control: MergeJobControl = {
      phase(name) { job.phase = name; },
      openCommit() {
        if (job.committing) return true;
        if (job.capHit || job.faulted || job.operations + MERGE_COMMIT_RESERVE.operations > limits.operations || job.items + MERGE_COMMIT_RESERVE.items > limits.items || job.bytes + MERGE_COMMIT_RESERVE.bytes > limits.bytes) return false;
        job.committing = true;
        job.phase = "commit";
        return true;
      },
      closeCommit() {
        if (!job.committing) return;
        job.committing = false;
        job.phase = "reconcile";
      },
      cost: () => ({ capHit: job.capHit, faulted: job.faulted, operations: job.operations, items: job.items, bytes: job.bytes, phases: structuredClone(job.phases) }),
    };
    return await jobs.run(job, () => work(control));
  };
  return { store: routed(false), paidStore: routed(true), scope };
}
