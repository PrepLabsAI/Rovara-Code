// AUTO-SERVICES, the checks' half of "never block a step on a service Rovara could not start": when the services derived from the project's own files could not start, the step ran without them, and a check that fails for want of
// one must read "couldn't run" with the reason, not "failed". The worker knows it (it is the one that tried), so it marks the entries of the checks that did not pass with what it could not start (`servicesNotStarted`, a typed
// field of the check report). It is never read back from a check's output: the code under test prints what it likes. The broker decides which of the marked failures are the missing service's (check-results.ts).
import type { CheckEntry } from "@agentx/contracts";
import type { CheckRunners } from "./verification/checks.js";

/** What Rovara could not start for this step: the services' names (catalog words) and the fixed reason. */
export interface ServicesNotStarted { names: string[]; reason: string }

const MARKED_AFTER: ReadonlySet<CheckEntry["after"]> = new Set(["failed", "timed_out", "unknown"]);

/** The entries with the ones that did not pass marked. Never changes an entry that passed or did not run. */
export function markServicesNotStarted(entries: readonly CheckEntry[], skipped: ServicesNotStarted): CheckEntry[] {
  const servicesNotStarted = { names: [...new Set(skipped.names)].slice(0, 6).map((name) => name.slice(0, 60)), reason: skipped.reason.slice(0, 300) };
  return entries.map((entry) => (MARKED_AFTER.has(entry.after) && servicesNotStarted.names.length > 0 && servicesNotStarted.reason.length > 0 ? { ...entry, servicesNotStarted } : entry));
}

/**
 * The runners with the round's entries marked once `skipped` says services could not start. A view, not a copy (the same shape as `withCheckBaseCommit`): every member but `markEntries` and `scopeRound` is read live from the runners
 * underneath, and a runners with its own `markEntries` (a Rovara-made fake's labels) keeps it: its entries are marked after it ran. While `skipped` says nothing the runners are untouched, byte for byte.
 */
export function withServicesNotStarted(runners: CheckRunners, skipped: () => ServicesNotStarted | undefined): CheckRunners {
  const markEntries: NonNullable<CheckRunners["markEntries"]> = (entries) => {
    const inner = runners.markEntries === undefined ? [...entries] : runners.markEntries(entries);
    const what = skipped();
    return what === undefined ? inner : markServicesNotStarted(inner, what);
  };
  // The inner scope's own runners must get the same view; passing scopeRound on alone would bypass it.
  const scopeRound: NonNullable<CheckRunners["scopeRound"]> = (plan, signal, run, remainingMs) => runners.scopeRound!(plan, signal, (scoped) => run(withServicesNotStarted(scoped, skipped)), remainingMs);
  return new Proxy(runners, {
    get(target, property) {
      if (property === "markEntries") return skipped() === undefined ? Reflect.get(target, property, target) as unknown : markEntries;
      if (property === "scopeRound") return target.scopeRound === undefined ? undefined : scopeRound;
      return Reflect.get(target, property, target) as unknown;
    },
  });
}
