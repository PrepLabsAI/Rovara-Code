import type { DocumentStore } from "@agentx/contracts";
import type { CoreService } from "../core-host/core-runtime.js";
import { PassBudgetExhausted } from "../core/sessions/sweep.js";

export const CORE_PASS_MAX_MS = 20_000;
export const CORE_PASS_MAX_OPERATIONS = 512;
export const CORE_PASS_MAX_ITEMS = 1000;
export const CORE_PASS_MAX_BYTES = 4 * 1024 * 1024;
/** What one session of a sweep is let to cost before the pass would cut it off half done (`hasRoom`). */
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
