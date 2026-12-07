// Whether Rovara may write a risk hold into a workflow now. The hold (`workflow.riskHold`, with a pull request stage whose reviews nobody accepted) is a state an OLDER strict reader of the workflow refuses: an older broker or
// dispatcher instance during a rolling deploy, or after a rollback. So it is negotiated, the way a worker field is (`task.workflowSecurityTier.v1`), never switched: a hold is written only when every reader of the task says it reads one.
//   - The worker: the worker each of the current code's reviews ran on listed `RISK_HOLD_FEATURE` on /ping. The dispatch claim records that on the review's operation (`readsRiskHold`), so a claim by an older
//     dispatcher (which records nothing) counts as "no" too.
//   - The broker and the dispatcher: each running build writes the workflow features it reads (`CORE_READ_FEATURES`) on its role's row (`coreReaderKey`) while it runs (`coreReaderFleet`); an older build writes none,
//     and a row not refreshed for a day is not believed. A laptop install is one process of one build: it wires no fleet, and only the worker is asked.
// Anything not known to read a hold (a row missing, stale or unreadable, an operation not found) is "no": the review that ends with a risk asks the owner as before. Nothing is flipped by hand: it turns on by itself once
// every reader supports it.
import { RISK_HOLD_FEATURE, change, type DocumentKey, type DocumentStore, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { readOperation } from "../task-flow/results.js";

/** The workflow features this build of the broker and the dispatcher reads (advertised on its role's row). */
export const CORE_READ_FEATURES: readonly string[] = [RISK_HOLD_FEATURE];

/** The core's readers of a workflow besides the worker: every role must advertise a feature before a workflow that needs it is written. */
export const CORE_READER_ROLES = ["broker", "dispatcher"] as const;
export type CoreReaderRole = (typeof CORE_READER_ROLES)[number];

/** One row per role: the features the newest running build of that role reads, and when it last said so. */
export const coreReaderKey = (role: CoreReaderRole): DocumentKey => ({ pk: "CORE_READERS", sk: `ROLE#${role}` });

/** How long a role's row is believed without a refresh. A build rolled back below a feature stops refreshing, so its row is not believed after this. */
export const CORE_READER_FRESH_MS = 24 * 60 * 60_000;
/** How often one process refreshes its role's row (at most). */
const ADVERTISE_EVERY_MS = 5 * 60_000;

/** The running fleet's broker and dispatcher, as a hosted install wires it (`coreReaderFleet`). */
export interface CoreReaders {
  /** Writes this build's row for its role (at most every few minutes per process). Never throws: a refused write leaves the row as it was, and a reader then falls back. */
  advertise(): Promise<void>;
  /** Whether every role's row lists `feature` and was refreshed within `CORE_READER_FRESH_MS`. A row that is missing, stale or unreadable: false. */
  allRead(feature: string): Promise<boolean>;
}

/** When this process last wrote each role's row, per store (one install's table). */
const advertised = new WeakMap<object, Map<CoreReaderRole, number>>();

export function coreReaderFleet(input: { store: Pick<DocumentStore, "getMany" | "put">; role: CoreReaderRole; now: () => number; log?: ((entry: Record<string, unknown>) => void) | undefined }): CoreReaders {
  const advertisedAt = advertised.get(input.store) ?? new Map<CoreReaderRole, number>();
  advertised.set(input.store, advertisedAt);
  const advertise = async (): Promise<void> => {
    const now = input.now();
    const last = advertisedAt.get(input.role);
    if (last !== undefined && Math.abs(now - last) < ADVERTISE_EVERY_MS) return;
    advertisedAt.set(input.role, now);
    try {
      await input.store.put({ item: { ...coreReaderKey(input.role), entityType: "CORE_READER", role: input.role, features: [...CORE_READ_FEATURES], at: new Date(now).toISOString() } });
    } catch {
      advertisedAt.delete(input.role);
      input.log?.({ event: "core_readers.advertise_failed", role: input.role });
    }
  };
  return {
    advertise,
    async allRead(feature) {
      await advertise();
      try {
        const rows = await input.store.getMany(CORE_READER_ROLES.map(coreReaderKey));
        const now = input.now();
        return rows.every((row) => {
          const at = typeof row?.["at"] === "string" ? Date.parse(row["at"]) : Number.NaN;
          const features = row?.["features"];
          return Number.isFinite(at) && now - at <= CORE_READER_FRESH_MS && Array.isArray(features) && features.includes(feature);
        });
      } catch {
        return false;
      }
    },
  };
}

/** Spread into the dispatch claim's update: whether the worker the run goes to reads a held risk. A claim by a worker that does not clears an earlier mark (a stale claim re-handed to another worker). */
export const riskHoldClaimOps = (reads: boolean): Array<ReturnType<typeof change.set>> => [reads ? change.set("readsRiskHold", true) : change.remove("readsRiskHold")];

/** Whether a risk hold may be written into this workflow now: every reader of the task reads one (see the top of this file). Never throws: any doubt is "no", and the owner is asked as before. */
export async function riskHoldOn(deps: Pick<TaskFlowDeps, "store" | "companyId" | "coreReaders">, task: { workspaceId: string }, workflow: Pick<WorkflowSnapshot, "candidate" | "reviews">): Promise<boolean> {
  try {
    if (deps.coreReaders !== undefined && !(await deps.coreReaders.allRead(RISK_HOLD_FEATURE))) return false;
    const digest = workflow.candidate?.digest;
    const runs = [...new Set((workflow.reviews ?? []).filter((review) => review.candidateDigest === digest).map((review) => review.operationId))];
    if (digest === undefined || runs.length === 0) return false;
    const operations = await Promise.all(runs.map((operationId) => readOperation(deps, task.workspaceId, operationId)));
    return operations.every((operation) => operation?.readsRiskHold === true);
  } catch {
    return false;
  }
}

/** A hosted runtime's readers for its role, with this build's row written as the runtime is made (and refreshed whenever a hold is weighed). */
export function advertisedCoreReaders(input: Parameters<typeof coreReaderFleet>[0]): CoreReaders {
  const readers = coreReaderFleet(input);
  void readers.advertise();
  return readers;
}
