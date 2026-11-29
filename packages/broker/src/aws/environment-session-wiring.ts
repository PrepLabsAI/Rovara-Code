// The deployment's seams for the Get ready session (SESSION-1): the project's code repositories with their code hosts (the same list the answers and the scan read), the heads the run is pinned to, and the scan of one
// repository through SCAN's memo, which the worker's `repo_result` callback uses to assign each line's source.
import { codeRepositoriesOf, type DocumentStore, type OrgId } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { codeHostForRecord } from "../plugins/routing.js";
import { scanRepositoryOf, type ScanRepositoryHandle } from "../core/environment/scan.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";

export type SessionRepositories = (companyId: OrgId, project: string) => Promise<{ handles: readonly ScanRepositoryHandle[]; names: readonly string[] } | undefined>;

/** The digest of the machine image a run's commands run in (`AGENTX_SANDBOX_IMAGE`, `repo@sha256:<digest>`), or undefined when the install names no pinned image: a Continue keeps a proved row only on the same one. */
export const sessionImageOf = (env: Readonly<Record<string, string | undefined>>): string | undefined => /@(sha256:[a-f0-9]{64})$/u.exec(env["AGENTX_SANDBOX_IMAGE"] ?? "")?.[1];

/** The project's code repositories of THIS company, each with its code host. A repository whose host cannot be resolved throws: the caller answers unavailable, never over a shorter list. */
export function sessionRepositories(input: { companyId: OrgId; projects: Pick<TaskFlowDeps["projects"], "latest">; registry: Parameters<typeof codeHostForRecord>[0] }): SessionRepositories {
  return async (companyId, project) => {
    if (companyId !== input.companyId) return undefined;
    const latest = await input.projects.latest(project);
    return latest === undefined ? undefined : {
      names: latest.definition.repositories.map((repository) => repository.name),
      handles: codeRepositoriesOf(latest.definition).map((repository) => ({
        name: repository.name, defaultBranch: repository.defaultBranch, repository: { url: repository.url }, scope: { orgId: input.companyId },
        host: codeHostForRecord(input.registry, repository.host === undefined ? {} : { host: { kind: repository.host.kind } }),
      })),
    };
  };
}

/** The commit each of the project's code repositories is at now (the default branch's head): what a session pins. */
export async function sessionHeads(repositories: SessionRepositories, companyId: OrgId, project: string): Promise<Map<string, string>> {
  const found = await repositories(companyId, project);
  if (found === undefined) throw new Error("no such project");
  return new Map(await Promise.all(found.handles.map(async (handle): Promise<[string, string]> => [handle.name, await handle.host.baseBranchHead(handle.repository, handle.defaultBranch, handle.scope)])));
}

/** The scan of one repository through the memo (undefined when the project or repository is not there). */
export function sessionScan(input: { companyId: OrgId; store: Pick<DocumentStore, "get" | "put">; now: () => number; repositories: SessionRepositories; log?: ((entry: Record<string, unknown>) => void) | undefined }): (project: string, repo: string) => Promise<ScanRepo | undefined> {
  return async (project, repo) => {
    const handle = (await input.repositories(input.companyId, project))?.handles.find((candidate) => candidate.name === repo);
    return handle === undefined ? undefined : scanRepositoryOf({ store: input.store, orgId: input.companyId, project, now: input.now, log: input.log }, handle);
  };
}
