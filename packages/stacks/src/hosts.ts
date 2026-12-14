// The hosts the rows name (today table 5: the build-tool and registry entries of `contracts/src/default-allow-domains.ts`, the worker-only entries of `sandbox-deny-domains.ts`, and the tool manifest's download hosts).
// T2b generates the allow list's build-tool block from `stackHosts()`; until then tests/unit/stacks-hosts.test.ts proves the rows and the list say the same thing.
import { STACK_ROWS } from "./rows.js";
import type { StackRow } from "./types.js";

/** Every host any row fetches from or is redirected to, once each, in row order. */
export function stackHosts(rows: readonly StackRow[] = STACK_ROWS): string[] {
  return [...new Set(rows.flatMap((row) => [...row.hosts.fetch, ...row.hosts.redirectsTo]))];
}

/** The hosts that must stay off a sandbox's list (the worker's tool store only). */
export function workerOnlyHosts(rows: readonly StackRow[] = STACK_ROWS): string[] {
  return [...new Set(rows.flatMap((row) => row.hosts.workerOnly))];
}
