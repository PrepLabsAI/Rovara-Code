// A task on a project with NO saved setup still prepares its own workspace (owner, 2026-12-06: Rovara never refuses or blocks a task because of project setup). For each repository with no saved setup, the install lines
// Get ready itself would detect (the free scan: lockfiles and package.json, `scanRepositoryOf`) become the task's setup steps, best effort: the preparation runs them in its best-effort mode, so a failed step is recorded as
// "Setup couldn't finish" and the task goes on. A repository whose package manager is pnpm or yarn first gets its package manager enabled through corepack (a failure of that line changes nothing: it is tried and left).
// Nothing here throws: a scan that cannot be made (no code host, a fault) adds no step, and the task starts and runs as it did before. Nothing is saved: the next task detects again (the scan is remembered by commit).
import { parseCommandLine, type ProjectCommand, type RegistryView, type DocumentStore, type OrgId } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import { scanRepositoryOf, type ScanRepositoryHandle } from "./scan.js";
import { ENVIRONMENT_STEP_SECONDS, environmentRepositoriesOf } from "./store.js";
import type { EnvironmentUse } from "./derive.js";

/** The line that makes `pnpm` and `yarn` available where Node ships corepack. Its failure is ignored: the install line after it then fails in its own words and is recorded. */
export const ENABLE_PACKAGE_MANAGER_LINE = "corepack enable || true";
const NEEDS_COREPACK = /(?:^|[\s;&|])(?:pnpm|yarn)(?=\s|$)/u;

export interface DetectedInstallDeps {
  store: Pick<DocumentStore, "get" | "put">;
  companyId: OrgId;
  codeHosts?: RegistryView | undefined;
  now?: (() => Date) | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

type Definition = { repositories: readonly unknown[] };
type HostedRepository = { name: string; url: string; defaultBranch?: string; host?: { kind: string } };

/** The setup steps detected for one repository's install lines, with the package manager enabled first when a line needs it. Lines that do not read as commands are left out. */
export function stepsOfInstallLines(lines: readonly string[], cwd: string): ProjectCommand[] {
  const steps: ProjectCommand[] = [];
  for (const line of lines) {
    try { steps.push(parseCommandLine(line, cwd, ENVIRONMENT_STEP_SECONDS)); } catch { /* a line that does not read is not run */ }
  }
  if (steps.length === 0) return [];
  return lines.some((line) => NEEDS_COREPACK.test(line)) ? [parseCommandLine(ENABLE_PACKAGE_MANAGER_LINE, cwd, 120), ...steps] : steps;
}

/**
 * The environment with the detected install steps added for every repository that has no saved setup (`not_set_up`). Repositories that are set up, unreadable or too large are left exactly as they were (a saved setup,
 * even a broken one, is the person's to mend, never replaced by a guess). Never throws.
 */
export async function withDetectedInstall(deps: DetectedInstallDeps, project: string, definition: Definition, environment: EnvironmentUse): Promise<EnvironmentUse> {
  const missing = new Set(environment.pins.filter((pin) => pin.state === "not_set_up").map((pin) => pin.repo));
  if (missing.size === 0 || deps.codeHosts === undefined) return environment;
  const hosted = (definition.repositories as readonly HostedRepository[]).filter((repository) => missing.has(repository.name));
  const paths = new Map(environmentRepositoriesOf(definition.repositories).map((repository) => [repository.name, repository.path]));
  const added: ProjectCommand[] = [];
  for (const repository of hosted) {
    try {
      const handle: ScanRepositoryHandle = {
        name: repository.name, defaultBranch: repository.defaultBranch ?? "main", repository: { url: repository.url }, scope: { orgId: deps.companyId },
        host: codeHostForRecord(deps.codeHosts, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
      };
      const scan = await scanRepositoryOf({ store: deps.store, orgId: deps.companyId, project, now: () => (deps.now?.() ?? new Date()).getTime(), log: deps.log }, handle);
      added.push(...stepsOfInstallLines(scan.install.map((line) => line.text), paths.get(repository.name) ?? `repo/${repository.name}`));
    } catch {
      deps.log?.({ event: "detected_install.not_read", repository: repository.name });
    }
  }
  return added.length === 0 ? environment : { ...environment, setup: [...environment.setup, ...added] };
}
