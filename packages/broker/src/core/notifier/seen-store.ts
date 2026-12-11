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
  seenCode: z.string().max(200).optional(), seenAction: z.string().max(200).optional(), seenPrs: z.string().max(2_000).optional(), seenStop: z.string().max(200).optional(), seenOverrides: z.string().max(4_000).optional(), seenAt: z.number().nonnegative(),
}).passthrough();

const placeOf = (binding: Binding): string => createHash("sha256").update(JSON.stringify([binding.kind, binding.ref]), "utf8").digest("base64url").slice(0, 24);

/** The item a place's `Seen` of a task is kept in. */
export const seenKey = (taskId: string, binding: Pick<Binding, "kind" | "ref">): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `NOTIFIED#${binding.kind}#${placeOf(binding as Binding)}` });

/**
 * The notifier's `SeenStore` over the document store port. A write never moves a place BACK: it is conditional on the stored version being older (or equal, for the same version told again at a later time), so two deliveries running at once, or a late
 * one, leave the newest `Seen`. A read of an item that does not parse is "never told", which sends the current state once more rather than nothing (a repeat is safe: every notice has a stable id).
 */
export function documentSeenStore(store: Pick<DocumentStore, "get" | "put">, now: () => number): SeenStore {
  return {
    async read(taskId, binding) {
      const item = await store.get(seenKey(taskId, binding));
      const parsed = item === undefined ? undefined : SeenItemSchema.safeParse(item);
      if (parsed === undefined || !parsed.success) return undefined;
      const row = parsed.data;
      return { version: row.seenVersion, status: row.seenStatus, stage: row.seenStage, headline: row.seenHeadline, code: row.seenCode, actionId: row.seenAction, prs: row.seenPrs, stop: row.seenStop, overrides: row.seenOverrides, at: row.seenAt };
    },
    async write(taskId, binding, seen: Seen) {
      await store.put({
        item: {
          ...seenKey(taskId, binding), entityType: "TASK_NOTIFIED", taskId, kind: binding.kind,
          seenVersion: seen.version, seenStatus: seen.status, seenStage: seen.stage, seenHeadline: seen.headline,
          ...(seen.code === undefined ? {} : { seenCode: seen.code }), ...(seen.actionId === undefined ? {} : { seenAction: seen.actionId }), ...(seen.prs === undefined ? {} : { seenPrs: seen.prs }), ...(seen.stop === undefined ? {} : { seenStop: seen.stop }), ...(seen.overrides === undefined || seen.overrides === "" ? {} : { seenOverrides: seen.overrides }), seenAt: seen.at,
          [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now() / 1000) + SEEN_KEPT_SECONDS,
        },
        condition: when.or(when.absent(), when.lte("seenVersion", seen.version)),
      });
    },
  };
}
