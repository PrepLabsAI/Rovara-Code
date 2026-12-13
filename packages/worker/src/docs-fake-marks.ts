// A check round's runners, with the mark an APPROVED fake drafted from a service's public API docs earns (owner decision 12-13). The round's fakes are the plan's `fake` dependencies; the ones whose fixture set the worker
// delivered as `imported` (a set drafted from public documentation, with its source page) are the docs fakes. Around each project command the worker reads each docs fake's ledger SUMMARY (fake-usage.ts: counts only, read
// while the fake still runs) and compares the counts: a check whose commands made a docs fake answer something is marked `madeByRovara` with `docsFake` (the service). Fail closed: a summary that cannot be read or trusted marks
// every check that ran to a result `madeByRovara` WITHOUT the service, so it keeps the strict reading ("Made by Rovara, never change proof"); a label too many is honest, a label too few is not. Nothing a program
// under test sent is read here, and the set itself is never read: only whether its fake was asked.
import type { CheckEntry } from "@agentx/contracts";
import type { CheckRunners } from "./verification/checks.js";
import type { FakeUsagePort } from "./fake-usage.js";

export interface DocsFakeRound { id: string; /** The service's name as a person knows it (the plan's name for the dependency). */ service: string }

/** Whether a delivered fixture set (its JSON text) was drafted from public API documentation: `imported`, naming its source page. */
export function isDocsFixtureSet(json: string | undefined): boolean {
  if (json === undefined) return false;
  try {
    const set = JSON.parse(json) as { origin?: unknown; source?: { url?: unknown } };
    return set.origin === "imported" && typeof set.source?.url === "string";
  } catch { return false; }
}

const RAN = new Set<CheckEntry["after"]>(["passed", "failed", "timed_out"]);
const READ_LIMIT_MS = 15_000;

/** The round's fakes whose delivered set was drafted from public API docs, with the service's name (the plan's name for the dependency). */
export const docsFakeRoundsOf = (resolved: ReadonlyArray<{ fake?: { digest: string } | undefined; plan: { id: string; name: string } }>, fixtures: ReadonlyMap<string, string>): DocsFakeRound[] =>
  resolved.flatMap((item) => (item.fake !== undefined && isDocsFixtureSet(fixtures.get(item.fake.digest)) ? [{ id: item.plan.id, service: item.plan.name }] : []));

export function withDocsFakeMarks(runners: CheckRunners, input: { fakes: readonly DocsFakeRound[]; read: FakeUsagePort | undefined }): CheckRunners {
  const read = input.read;
  if (input.fakes.length === 0 || read === undefined) return runners;
  let currentId: string | undefined;
  let inSetup = false;
  const answered = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  /** The calls each docs fake has been asked so far, or undefined when any summary cannot be read or trusted. */
  const totals = async (): Promise<Map<string, number> | undefined> => {
    try {
      const rows = await read(AbortSignal.timeout(READ_LIMIT_MS));
      const counts = new Map<string, number>();
      for (const fake of input.fakes) {
        const summary = rows.find((row) => row.id === fake.id)?.summary;
        if (summary === undefined || summary.trusted !== true) return undefined;
        counts.set(fake.id, summary.matched + summary.unmatched + summary.synthesized + summary.faults);
      }
      return counts;
    } catch { return undefined; }
  };
  return {
    ...runners,
    beginCheck(checkId) { currentId = typeof checkId === "string" ? checkId : undefined; runners.beginCheck?.(checkId); },
    async scopeSetup(run) {
      const was = inSetup;
      inSetup = true;
      try { await (runners.scopeSetup === undefined ? run() : runners.scopeSetup(run)); } finally { inSetup = was; }
    },
    async runProjectCommand(command, signal, session) {
      const id = inSetup ? undefined : currentId;
      const before = id === undefined ? undefined : await totals();
      const result = await runners.runProjectCommand(command, signal, session);
      if (id === undefined) return result;
      const after = await totals();
      if (before === undefined || after === undefined) { unknown.add(id); return result; }
      for (const fake of input.fakes) {
        if ((after.get(fake.id) ?? 0) > (before.get(fake.id) ?? 0)) answered.set(id, new Set([...(answered.get(id) ?? []), fake.service]));
      }
      return result;
    },
    markEntries(entries) {
      const marked = runners.markEntries === undefined ? [...entries] : runners.markEntries(entries);
      return marked.map((entry) => {
        if (!RAN.has(entry.after)) return entry;
        const services = answered.get(entry.id);
        if (unknown.has(entry.id) || (services !== undefined && services.size > 0 && [...services].join(" and ").length > 60)) return { ...entry, madeByRovara: true as const };
        return services === undefined ? entry : { ...entry, madeByRovara: true as const, docsFake: [...services].sort().join(" and ") };
      });
    },
  };
}
