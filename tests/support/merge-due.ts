// Batch C lane C2: a tracking row is due when its entry of its company's due index says so (`core/merge/merge-due.ts`), not by its own `nextAttemptAt`. A test that writes a row by hand, or makes one due by hand, moves the
// row's entry the way the publish step, a webhook or a wake does.
import { change, type DocumentStore } from "@agentx/contracts";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { mergeDueMoveItems, type MergeDueBand } from "../../packages/broker/src/core/merge/merge-due.js";

/** Makes the task's tracking row due at `atMs` (default 0: due now) in `band` (default timed), with `nextAttemptAt` set to the same time. The row must exist. */
export async function makeDue(store: Pick<DocumentStore, "get" | "transact">, companyId: string, taskId: string, atMs = 0, band: MergeDueBand = "T"): Promise<void> {
  const row = await store.get(recoveryRowKey(taskId));
  if (row === undefined) throw new Error("makeDue: no tracking row");
  const move = mergeDueMoveItems({ companyId, taskId, fromSk: typeof row["dueSk"] === "string" ? row["dueSk"] : undefined, to: { band, atMs }, ops: [change.set("nextAttemptAt", atMs)] });
  const written = await store.transact(move.items);
  if (!written.applied) throw new Error("makeDue: the row moved");
}
