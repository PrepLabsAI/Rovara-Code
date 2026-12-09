// R1 + L1 6.2 (plan 0.1 #3): the company's milestones host on a hosted install, OUTSIDE lessons.
//
// A milestone is the hook the task flow writes at the moments a person cares about (started, plan ready, pull request opened, merged, closed) and that the ticket write-back, the chat thread and lessons' capture hear.
// Until now the one table lived inside `createCoreLessons`, which is built only where the lessons switch covers the company, so a company without lessons had no milestone handler at all: no comment and no status move
// on its Linear ticket, no thread notice. This host is built for every company that has any handler to register (Linear write-back, chat threads, lessons); lessons register on it and do not own it.
//
// Its sweep (`deliverDue`: a handler that was not told, or failed, is told again) is NOT lessons' pass any more. Its home is the always-wired `notify-deliver` job (every 5 minutes, the cadence the lessons pass had):
// `withMilestoneSweep` runs it first in that job's pass, and with it the one-time flip of the seeded status default (`flipSeededStatusDefaults`), so neither depends on the lessons switch or on a schedule of its own
// (the clean-up is removing schedules, not adding them).
import type { AuditEvent, DocumentStore, OrgId } from "@agentx/contracts";
import { flipSeededStatusDefaults } from "../core/ticket-updates/status-default.js";
import { companyProjects } from "../core-host/lessons.js";
import { createDocumentMilestones, type DocumentMilestones } from "../core/milestones/milestones.js";
import type { TaskFlow } from "../core/task-flow/flow.js";
import type { CoreService, CoreServiceName } from "../core-host/core-runtime.js";

/** The most one task's delivery takes once started (a chat post is cut at 10 s): a sweep starts no task later than this before the end of the time it may use. */
export const MILESTONE_SWEEP_SEND_MS = 10_000;
/** What the notices are always left of the pass, whatever the sweep did: the sweep starts no task unless one delivery (`MILESTONE_SWEEP_SEND_MS`) at its slowest still leaves them this. */
export const NOTICES_RESERVED_MS = 5_000;
/** The most of a pass the sweep may spend starting tasks, however long the pass is. */
export const MILESTONE_SWEEP_MAX_MS = 10_000;

/**
 * How long into a pass of `passMs` the sweep may START a task: the pass less one delivery at its slowest and the notices' reserved time, never more than `MILESTONE_SWEEP_MAX_MS`. A pass too short for that has no sweep
 * (the notices come first; the sweep's rows stay due). On the deployed 20 s pass this is 5 s.
 */
export function milestoneSweepStartMs(passMs: number): number {
  return Math.min(MILESTONE_SWEEP_MAX_MS, Math.max(0, passMs - MILESTONE_SWEEP_SEND_MS - NOTICES_RESERVED_MS));
}

/** The company's milestones host, or undefined when nothing would register on it (the flow's milestone slot then stays empty, byte-identical to before). */
export function companyMilestones(input: { flow: Pick<TaskFlow, "deps">; companyId: OrgId; now: () => number; log: (entry: Record<string, unknown>) => void; anyHandler: boolean }): DocumentMilestones | undefined {
  if (!input.anyHandler) return undefined;
  const { companyId } = input;
  return createDocumentMilestones({ store: input.flow.deps.store, now: input.now, companyId, log: (event, fields) => input.log({ component: "milestones", companyId, event, ...fields }) });
}

/**
 * The services with the milestone sweep run first in the pass of `notify-deliver`, and, where the company has the Linear write-back (`linear`), the one-time flip of the seeded status default before it. Unchanged
 * when the company has no milestones host. A failure of either is logged and never stops the notices.
 */
export function withMilestoneSweep(
  services: Partial<Record<CoreServiceName, CoreService>>,
  input: {
    milestones: DocumentMilestones | undefined; companyId: OrgId; linear: boolean; store: DocumentStore; now: () => number; audit: { record(event: AuditEvent): Promise<unknown> };
    log: (entry: Record<string, unknown>) => void;
  },
): Partial<Record<CoreServiceName, CoreService>> {
  const { milestones, companyId } = input;
  if (milestones === undefined) return services;
  const notices = services["notify-deliver"];
  const fail = (event: string, error: unknown): void => input.log({ component: "milestones", companyId, event, error: error instanceof Error ? error.name : "unknown" });
  const flip = (): Promise<unknown> => flipSeededStatusDefaults({
    store: input.store, now: input.now, audit: input.audit, projects: () => companyProjects(input.store, companyId), log: (event, fields) => input.log({ component: "intake", companyId, event, ...fields }),
  }, companyId);
  return {
    ...services,
    "notify-deliver": {
      async pass(options) {
        const started = input.now();
        if (input.linear) await flip().catch((error: unknown) => { fail("status_default_flip_failed", error); });
        // The sweep is bounded (it reads up to 25 rows, one task after another, each a chat post or a ticket write): it starts no task past its share of the pass, and the notices are given what is LEFT of the pass after it
        // (not the budget the pass began with: a notice started on that could end after the function's own time, and be sent again).
        const startMs = milestoneSweepStartMs(options.budgetMs);
        const swept = startMs <= 0 ? { attempted: 0 } : await milestones.deliverDue({ startWithinMs: Math.max(0, startMs - (input.now() - started)) }).catch((error: unknown) => { fail("sweep_failed", error); return { attempted: 0 }; });
        const left = Math.max(0, options.budgetMs - (input.now() - started));
        const report = notices === undefined ? {} : await notices.pass({ ...options, budgetMs: left });
        return { ...report, milestones: swept.attempted };
      },
    },
  };
}
