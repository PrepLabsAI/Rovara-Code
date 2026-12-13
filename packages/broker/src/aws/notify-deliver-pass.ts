// The work of the always-wired `notify-deliver` job's pass (every 5 minutes), in the order it runs, in ONE place the broker's root and its tests both use:
//   1. the task-end notices' reconcile (`withTaskEndReconcile`): resent to the gateway, with a floor of time of its own;
//   2. the milestone sweep (`withMilestoneSweep`): bounded, and it leaves the notices their reserved time; the notices are then given what is LEFT of the pass;
//   3. the notices themselves (the service under all three);
//   4. the "waiting on you" index's reconcile and backfill (`withDecisionsReconcile`): with what is left, at most `DECISIONS_RECONCILE_MAX_MS`;
//   5. the wiki's always-on work (`withWikiAlways`): the free freshness check and the automatic build, last, with what is left.
// None of them needs a schedule of its own (the clean-up is removing schedules, not adding them). Each is wrapped over the one below, so the outermost runs first around the rest: the order is the order of the wrappers.
import type { AuditEvent, DocumentStore, OrgId } from "@agentx/contracts";
import { withDecisionsReconcile } from "../core-host/decisions-reconcile.js";
import { withWikiAlways } from "../core-host/wiki-always.js";
import type { CoreService, CoreServiceName } from "../core-host/core-runtime.js";
import type { DocumentMilestones } from "../core/milestones/milestones.js";
import type { TaskFlow } from "../core/task-flow/flow.js";
import { withMilestoneSweep } from "./milestone-home.js";
import { withTaskEndReconcile } from "./task-end-reconcile.js";

export interface NotifyDeliverWorkInput {
  milestones: DocumentMilestones | undefined;
  linear: boolean;
  store: DocumentStore;
  audit: { record(event: AuditEvent): Promise<unknown> };
  flow: Pick<TaskFlow, "deps">;
  companyId: OrgId;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
  /** The decisions reconcile (core-host/decisions-reconcile.ts). Absent: no sign-in table to list members from, so none runs. */
  reconcile: CoreService | undefined;
  /** The wiki's always-on work (core-host/wiki-always.ts): the free freshness check and the automatic build. Absent: none runs. */
  wikiAlways?: CoreService | undefined;
}

/** The company's services with the `notify-deliver` pass carrying all the work above. */
export function withNotifyDeliverWork(provided: Partial<Record<CoreServiceName, CoreService>>, input: NotifyDeliverWorkInput): Partial<Record<CoreServiceName, CoreService>> {
  const { companyId, now, log } = input;
  const withSweep = withTaskEndReconcile(
    withMilestoneSweep(provided, { milestones: input.milestones, companyId, linear: input.linear, store: input.store, now, audit: input.audit, log }),
    { flow: input.flow, companyId, now, log },
  );
  return withWikiAlways(withDecisionsReconcile(withSweep, { reconcile: input.reconcile, companyId, now, log }), { always: input.wikiAlways, companyId, now, log });
}
