// A repository of the project as the scan reads it: its handle on the code host. Its own file (the repository scan's callers are found by file in the bundle checks).
import type { OrgId } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import type { DetectedInstallDeps } from "./detected-install.js";
import type { ScanRepositoryHandle } from "./scan.js";

export type HostedRepository = { name: string; url: string; defaultBranch?: string; host?: { kind: string } };

/** The code host's handle on a repository of the project, as the scan reads it. */
export function handleOfRepository(deps: { codeHosts?: DetectedInstallDeps["codeHosts"]; companyId: OrgId }, repository: HostedRepository): ScanRepositoryHandle | undefined {
  if (deps.codeHosts === undefined) return undefined;
  return {
    name: repository.name, defaultBranch: repository.defaultBranch ?? "main", repository: { url: repository.url }, scope: { orgId: deps.companyId },
    host: codeHostForRecord(deps.codeHosts, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
  };
}
