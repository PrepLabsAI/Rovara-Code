// Continue (SESSION-2): which repositories of the project's last run are KEPT, and how a kept row gets into the new run.
//
// A row of the earlier run is kept only when ALL hold: it was `ok` and `verified`; the repository's head is still the row's commit; the saved Environment is still the revision the row was made against (both absent counts
// as the same); and the machine image the proof ran on is the one in use now (a row proved on another image does not read "Ready" on this one). Everything else runs again, and a repository that passes costs $0 when it
// runs again, so the rule is conservative on purpose: a verified row at an unchanged commit, revision and image is never run again.
//
// A kept row is COPIED under the new task (`REPO#<newTask>#<repo>`, `carriedFrom` the run it was first made in) in the same transaction as the new run's start, so the new run's read is complete and a reload shows the
// whole picture. The copies are bounded (a start transaction has item and size limits): a row that does not fit is simply not kept, so it runs again. The worker never sees a kept repository, and a `repo_result` for one is
// refused (it is not one of the run's pinned repositories).
import { z } from "zod";
import { change, when, type DocumentStore, type TransactItem } from "@agentx/contracts";
import { taskKey } from "../task-flow/keys.js";
import { environmentRepoRowKey, expiryOf, type RunScope } from "../setup-agent/keys.js";
import { rowItemsOf } from "./session-lines.js";

/** Rows kept in one start, and their total size: well inside a store transaction's limits next to the start's own items. */
export const CARRY_MAX_ROWS = 24;
export const CARRY_MAX_BYTES = 1_000_000;

export interface Carried { repo: string; commit: string; from: string; row: Record<string, unknown> }
/** An earlier row of the run being continued, as stored. */
export interface EarlierRow { repo: string; row: Record<string, unknown> }

export interface CarryInput {
  /** Each repository the run covers: its head now, and the saved revision now (0: nothing saved). */
  repositories: ReadonlyArray<{ repo: string; head: string; revision: number }>;
  /** The earlier run's rows, and the run they were made in. */
  earlier: { taskId: string; rows: ReadonlyMap<string, Record<string, unknown>> };
  /** Repositories the person named: they always run. */
  forced: ReadonlySet<string>;
  /** The image workers run on now. Undefined: not known, so nothing is kept (fail closed). */
  image: string | undefined;
  /** `proved` (the default; Continue): a row is kept only when it was proved at the same commit, revision and image. `any` (Try again for the named repositories only): every repository not named is kept as its row stands, whatever its state; only one with no row is left out. */
  keep?: "proved" | "any";
}

const keeps = (row: Record<string, unknown> | undefined, now: CarryInput["repositories"][number], image: string | undefined): row is Record<string, unknown> =>
  row !== undefined && row["outcome"] === "ok" && row["verified"] === true && row["commit"] === now.head
  && ((typeof row["baseRevision"] === "number" ? row["baseRevision"] : 0) === now.revision) && image !== undefined && row["image"] === image;

/** Which repositories are kept from the earlier run (within the copy bounds); the rest are to run. */
export function planCarry(input: CarryInput): Carried[] {
  const carried: Carried[] = [];
  let bytes = 0;
  for (const now of input.repositories) {
    const row = input.earlier.rows.get(now.repo);
    const kept = input.keep === "any" ? row !== undefined : keeps(row, now, input.image);
    if (input.forced.has(now.repo) || !kept || row === undefined || carried.length >= CARRY_MAX_ROWS) continue;
    const size = Buffer.byteLength(JSON.stringify(row), "utf8");
    if (bytes + size > CARRY_MAX_BYTES) continue;
    bytes += size;
    // A row kept before keeps its first run as its source: "Kept from the earlier run" always names where the proof was made.
    carried.push({ repo: now.repo, commit: input.keep === "any" && typeof row["commit"] === "string" ? row["commit"] : now.head, from: typeof row["carriedFrom"] === "string" ? row["carriedFrom"] : input.earlier.taskId, row });
  }
  return carried;
}

/** The copies, as items of the new run's start transaction. Written only if absent, so a repeat of the start writes nothing twice. */
export function carryItems(run: RunScope, carried: readonly Carried[], nowMs: number): TransactItem[] {
  return carried.map((entry) => ({
    kind: "put" as const,
    item: { ...environmentRepoRowKey(run, entry.repo), entityType: "ENV_SESSION_REPO", orgId: run.orgId, project: run.project, taskId: run.taskId, row: JSON.parse(JSON.stringify({ ...entry.row, carriedFrom: entry.from })) as never, ...expiryOf(nowMs) },
    condition: when.absent(),
  }));
}

/** The earlier run's rows by repository (a row that does not read as an object is left out). */
export async function earlierRowsOf(store: Pick<DocumentStore, "query">, scope: RunScope): Promise<Map<string, Record<string, unknown>>> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const item of await rowItemsOf(store, scope)) {
    const row = item["row"];
    if (item["taskId"] !== scope.taskId || item["orgId"] !== scope.orgId || item["project"] !== scope.project || typeof row !== "object" || row === null || typeof (row as { repo?: unknown }).repo !== "string") continue;
    rows.set((row as { repo: string }).repo, row as Record<string, unknown>);
  }
  return rows;
}

/** What the AI spent in the rows a run made itself (a kept row is the earlier run's spend, not this one's). */
export const ownSpendOf = (rows: Iterable<Record<string, unknown>>): number => {
  let total = 0;
  for (const row of rows) if (row["carriedFrom"] === undefined && typeof row["aiCents"] === "number") total += row["aiCents"];
  return total;
};

/** The `image` callback: the image of the machine that runs this Get ready run, as the worker names it at its start. Kept once on the run's task (the first stands) and copied onto each row. A body that is not a plain image name is ignored. */
export async function recordRunImage(deps: { store: Pick<DocumentStore, "update"> }, run: RunScope, body: unknown): Promise<{ stored: boolean }> {
  const parsed = z.object({ kind: z.literal("image"), image: z.string().min(1).max(300).regex(/^[A-Za-z0-9._:/@-]+$/u) }).strict().safeParse(body);
  if (!parsed.success) return { stored: false };
  const written = await deps.store.update({ key: taskKey(run.taskId), ops: [change.setIfAbsent("environmentRunImage", parsed.data.image)], condition: when.present() });
  return { stored: written.applied };
}
