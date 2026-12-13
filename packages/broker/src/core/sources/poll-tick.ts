// CONNECTORS J2 (design 6.2): the hosted poll tick for a ticket source with no webhook of its own (Jira first). One scheduled call asks every due source of every company, inside the budgets the poll already has (60 reads an hour a
// source, 20 sources a tick, 15 seconds a tick, backoff to an hour on failure), and hands what it finds to the company's own intake engine: a member's act starts work, anything else waits with its reason.
//
// The poll's ports are one company's (its store scope, its people, its start), so the tick works company by company: it lists the due sources, groups them by company, and for each company asks the host for that company's intake and the
// company's own tracker (built over its connection, so a company's token is never used for another's source). A company with no intake (its tasks do not start on the core), no connection that works, or no tracker for the system is skipped
// with a counted reason; one company failing never stops the others. A source still has its lease (a conditional update of `nextPollAt`), so two overlapping ticks poll it once.
import { intakeSystemOf, type OrgId, type Tracker } from "@agentx/contracts";
import { INTAKE_SOURCES_PER_TICK, INTAKE_TICK_BUDGET_MS, runIntakePoll, type IntakeNotice, type PollReport } from "../intake/poll.js";
import type { IntakePorts } from "../intake/engine.js";
import { listAllIntakeSources } from "../intake/sources.js";
import type { IntakeTable } from "../intake/store.js";
import { intakeSearchOfTracker } from "../intake/tracker-search.js";
import { jiraScopeOf } from "./jira-source.js";

export interface PollTickDeps {
  /** The store every company's intake sources are in (the poll's own table), to list which companies have a source to read. */
  table: IntakeTable;
  /** One company's intake, or undefined when it has none here. */
  intakeFor(companyId: OrgId): Promise<IntakePorts | undefined>;
  /** The company's own tracker for a system, over its connection, or undefined when there is none that works. */
  trackerFor(companyId: OrgId, system: string): Promise<Tracker | undefined>;
  /** Tells the company's owner a source has been failing (the poll's own notice). */
  notify(companyId: OrgId, notice: IntakeNotice): Promise<void>;
  log(event: string, fields: Record<string, unknown>): void;
}

export interface PollTickReport extends PollReport { companies: number; skippedCompanies: Record<string, number> }

/** One company's turn: its intake, its own trackers, its due sources. Returns what it polled, or the reason the company was skipped. */
async function pollCompany(deps: PollTickDeps, companyId: OrgId, systems: ReadonlySet<string>, limits: { maxSources: number; budgetMs: number }): Promise<PollReport | "no_intake" | "no_connection"> {
  const ports = await deps.intakeFor(companyId);
  if (ports === undefined) return "no_intake";
  const trackers = new Map<string, Tracker | undefined>();
  for (const system of systems) trackers.set(system, await deps.trackerFor(companyId, system));
  if ([...trackers.values()].every((tracker) => tracker === undefined)) return "no_connection";
  return runIntakePoll({
    ports, pollAll: true, only: (record) => record.orgId === companyId && systems.has(intakeSystemOf(record.ref)),
    searchFor: (system) => intakeSearchOfTracker(trackers.get(system), jiraScopeOf(companyId)),
    notify: (notice) => deps.notify(companyId, notice),
  }, limits);
}

/** The companies with a due-soonest source of these systems, in a stable order (the sources of every company are in the one store). */
async function companiesWithSources(table: IntakeTable, systems: ReadonlySet<string>): Promise<OrgId[]> {
  const due = new Map<OrgId, number>();
  for (const record of await listAllIntakeSources(table)) if (systems.has(intakeSystemOf(record.ref))) due.set(record.orgId, Math.min(due.get(record.orgId) ?? Infinity, record.nextPollAt));
  return [...due.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([companyId]) => companyId);
}

function addReport(into: PollTickReport, one: PollReport): void {
  into.considered += one.considered; into.polled += one.polled; into.failed += one.failed; into.notices += one.notices;
  into.started += one.started; into.waiting += one.waiting; into.duplicates += one.duplicates;
  for (const [reason, count] of Object.entries(one.skipped)) into.skipped[reason] = (into.skipped[reason] ?? 0) + count;
}

export async function runSourcesPollTick(deps: PollTickDeps, options: { systems: readonly string[]; maxSources?: number; budgetMs?: number }): Promise<PollTickReport> {
  const started = deps.table.now();
  const budget = options.budgetMs ?? INTAKE_TICK_BUDGET_MS;
  const report: PollTickReport = { considered: 0, polled: 0, failed: 0, notices: 0, started: 0, waiting: 0, duplicates: 0, skipped: {}, companies: 0, skippedCompanies: {} };
  const skipCompany = (why: string) => { report.skippedCompanies[why] = (report.skippedCompanies[why] ?? 0) + 1; };
  const systems = new Set(options.systems);
  let remaining = options.maxSources ?? INTAKE_SOURCES_PER_TICK;
  for (const companyId of await companiesWithSources(deps.table, systems)) {
    const left = budget - (deps.table.now() - started);
    if (remaining <= 0 || left <= 0) { skipCompany("tick_full"); continue; }
    try {
      const one = await pollCompany(deps, companyId, systems, { maxSources: remaining, budgetMs: left });
      if (typeof one === "string") { skipCompany(one); continue; }
      report.companies += 1;
      remaining -= one.polled + one.failed;
      addReport(report, one);
    } catch {
      // One company's fault (its store, its connection) is counted and logged by name; the others go on.
      skipCompany("company_failed");
      deps.log("sources_poll.company_failed", { companyId });
    }
  }
  return report;
}
