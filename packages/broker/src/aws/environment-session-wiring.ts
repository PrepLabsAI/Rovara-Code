// The deployment's seams for the Get ready session (SESSION-1): the project's code repositories with their code hosts (the same list the answers and the scan read), the heads the run is pinned to, and the scan of one
// repository through SCAN's memo, which the worker's `repo_result` callback uses to assign each line's source.
import { WORKER_SETTING_PARAMETERS, codeRepositoriesOf, type DocumentStore, type OrgId } from "@agentx/contracts";
import type { ScanRepo } from "@preplabsai/rovara-code-api";
import { codeHostForRecord } from "../plugins/routing.js";
import { scanRepositoryOf, type ScanRepositoryHandle } from "../core/environment/scan.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";

export type SessionRepositories = (companyId: OrgId, project: string) => Promise<{ handles: readonly ScanRepositoryHandle[]; names: readonly string[] } | undefined>;

/**
 * The image workers run on now: the install's worker image setting (SSM `<settings prefix>worker-image`, read through the broker's own parameter reader; it is the value every worker machine is launched with and reports
 * as its own image). Read at most once a minute. A broker that cannot name the prefix or read the setting answers undefined, and a Continue then keeps nothing. A laptop install (no SSM) names it by `AGENTX_SANDBOX_IMAGE`.
 */
export function workerImageSource(input: { env: Readonly<Record<string, string | undefined>>; read?: ((names: readonly string[]) => Promise<ReadonlyMap<string, string>>) | undefined; now?: () => number }): () => Promise<string | undefined> {
  const prefix = input.env["AGENTX_E2E_AGENT_SETTINGS_PREFIX"];
  const now = input.now ?? Date.now;
  let cached: { at: number; value: string | undefined } | undefined;
  return async () => {
    if (prefix === undefined || prefix === "" || input.read === undefined) return input.env["AGENTX_SANDBOX_IMAGE"] || undefined;
    if (cached !== undefined && now() - cached.at < 60_000) return cached.value;
    const name = `${prefix}${WORKER_SETTING_PARAMETERS.workerImage}`;
    const value = await input.read([name]).then((found) => found.get(name), () => undefined);
    cached = { at: now(), value: value === undefined || value === "" ? undefined : value };
    return cached.value;
  };
}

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
