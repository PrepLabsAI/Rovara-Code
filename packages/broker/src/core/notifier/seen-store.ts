// ONE-PLAN 1210 (PLAN.md 5.6): where the notifier keeps what each place was last told of a task, so a redeploy, a retry or a second change event never says the same thing twice. One small item per task and place in the existing State
// table's task partition (`DEVTASK#<task>`, sort key `NOTIFIED#<kind>#<place>`), the same layout as the ticket updates' claims; no new table. The item holds only the `Seen` fields (a version, a status word, a stage, a headline's text, the stop or wait
// code, an action id and a time): never the words that were sent.
import { createHash } from "node:crypto";
import { INDEX_EXPIRY_ATTRIBUTE, TASK_VIEW_STAGES, TASK_VIEW_STATUSES, when, type DocumentKey, type DocumentStore } from "@agentx/contracts";
import { z } from "zod";
import type { Seen } from "./decide.js";
import type { Binding, SeenStore } from "./notifier.js";

/** How long an item is kept after it was written (a task older than this is long over). */
export const SEEN_KEPT_SECONDS = 400 * 86_400;

const SeenItemSchema = z.object({
  seenVersion: z.number().int().nonnegative(), seenStatus: z.enum(TASK_VIEW_STATUSES), seenStage: z.enum(TASK_VIEW_STAGES), seenHeadline: z.string().max(2_000),
  seenCode: z.string().max(200).optional(), seenAsk: z.enum(["ready", "review"]).optional(), seenAction: z.string().max(200).optional(), seenPrs: z.string().max(2_000).optional(), seenStop: z.string().max(200).optional(), seenOverrides: z.string().max(4_000).optional(), seenAt: z.number().nonnegative(),
}).passthrough();

const placeOf = (binding: Binding): string => createHash("sha256").update(JSON.stringify([binding.kind, binding.ref]), "utf8").digest("base64url").slice(0, 24);

/** The item a place's `Seen` of a task is kept in. */
export const seenKey = (taskId: string, binding: Pick<Binding, "kind" | "ref">): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `NOTIFIED#${binding.kind}#${placeOf(binding as Binding)}` });

/**
 * The notifier's `SeenStore` over the document store port. A write never moves a place BACK: it is conditional on the stored version being older (or equal, for the same version told again at a later time), so two deliveries running at once, or a late
 * one, leave the newest `Seen`. A read of an item that does not parse is "never told", which sends the current state once more rather than nothing (a repeat is safe: every notice has a stable id).
 */
const RetryItemSchema = z.object({ retryVersion: z.number().int().nonnegative(), attempts: z.number().int().positive(), nextAt: z.number().nonnegative() }).passthrough();
/** The item a place's retry state is kept in (beside its `Seen`): a failed delivery's version, attempts and earliest next try. It expires soon, so a state nobody clears is gone. */
export const retryKey = (taskId: string, binding: Pick<Binding, "kind" | "ref">): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `NOTIFYRETRY#${binding.kind}#${placeOf(binding as Binding)}` });
const RETRY_KEPT_SECONDS = 7 * 86_400;

/** The item that says one loud notice (one task, place and notice key: its state and revision) was taken by a run. */
export const noticeClaimKey = (taskId: string, binding: Pick<Binding, "kind" | "ref">, noticeKey: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `NOTIFYMSG#${binding.kind}#${placeOf(binding as Binding)}#${createHash("sha256").update(noticeKey, "utf8").digest("base64url").slice(0, 24)}` });
/** A claim whose run never finished its send (a crash between the claim and the post) can be taken again after this long. */
export const NOTICE_CLAIM_STALE_MS = 10 * 60_000;

export function documentSeenStore(store: Pick<DocumentStore, "get" | "put" | "delete">, now: () => number): SeenStore {
  return {
    // One loud notice is sent once however many runs overlap (a change event and the sweep read the same old `Seen` and would each post it): the first to claim it sends, the rest skip. Taken again only when the claim is stale.
    async claim(taskId, binding, noticeKey) {
      const at = now();
      const written = await store.put({ item: { ...noticeClaimKey(taskId, binding, noticeKey), entityType: "TASK_NOTICE_CLAIM", taskId, claimedAt: at, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(at / 1000) + RETRY_KEPT_SECONDS }, condition: when.or(when.absent(), when.lt("claimedAt", at - NOTICE_CLAIM_STALE_MS)) });
      return written.applied;
    },
    async release(taskId, binding, noticeKey) { await store.delete({ key: noticeClaimKey(taskId, binding, noticeKey) }); },
    async read(taskId, binding) {
      const item = await store.get(seenKey(taskId, binding));
      const parsed = item === undefined ? undefined : SeenItemSchema.safeParse(item);
      if (parsed === undefined || !parsed.success) return undefined;
      const row = parsed.data;
      return { version: row.seenVersion, status: row.seenStatus, stage: row.seenStage, headline: row.seenHeadline, code: row.seenCode, ask: row.seenAsk, actionId: row.seenAction, prs: row.seenPrs, stop: row.seenStop, overrides: row.seenOverrides, at: row.seenAt };
    },
    async readRetry(taskId, binding) {
      const item = await store.get(retryKey(taskId, binding));
      const parsed = item === undefined ? undefined : RetryItemSchema.safeParse(item);
      return parsed === undefined || !parsed.success ? undefined : { version: parsed.data.retryVersion, attempts: parsed.data.attempts, nextAt: parsed.data.nextAt };
    },
    async writeRetry(taskId, binding, retry) {
      if (retry === undefined) { await store.delete({ key: retryKey(taskId, binding) }); return; }
      await store.put({ item: { ...retryKey(taskId, binding), entityType: "TASK_NOTIFY_RETRY", taskId, retryVersion: retry.version, attempts: retry.attempts, nextAt: retry.nextAt, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now() / 1000) + RETRY_KEPT_SECONDS } });
    },
    async write(taskId, binding, seen: Seen) {
      await store.put({
        item: {
          ...seenKey(taskId, binding), entityType: "TASK_NOTIFIED", taskId, kind: binding.kind,
          seenVersion: seen.version, seenStatus: seen.status, seenStage: seen.stage, seenHeadline: seen.headline,
          ...(seen.code === undefined ? {} : { seenCode: seen.code }), ...(seen.ask === undefined ? {} : { seenAsk: seen.ask }), ...(seen.actionId === undefined ? {} : { seenAction: seen.actionId }), ...(seen.prs === undefined ? {} : { seenPrs: seen.prs }), ...(seen.stop === undefined ? {} : { seenStop: seen.stop }), ...(seen.overrides === undefined || seen.overrides === "" ? {} : { seenOverrides: seen.overrides }), seenAt: seen.at,
          [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now() / 1000) + SEEN_KEPT_SECONDS,
        },
        condition: when.or(when.absent(), when.lte("seenVersion", seen.version)),
      });
    },
  };
}
