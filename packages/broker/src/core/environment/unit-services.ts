// AUTO-SERVICES, the task that starts WITHOUT setup (or whose setup failed): the profile has no read of the repository's services, so the same dependency detectors the profile and the setup draft use are run once, over the
// repository's default-branch files through its code host, under the thread guard. Pure reading: nothing is run, started or cloned. A repository whose host cannot answer, or whose detection does not finish in time,
// gives nothing (the task then runs its checks as it always did); it never fails a start.
import type { OrgId, UnitServices } from "@agentx/contracts";
import { detectDependenciesGuarded, readUnitServices } from "@agentx/environment";
import { baseHeadOf } from "./detected-install.js";
import { readerAt } from "./profile-run.js";
import { handleOfRepository, type HostedRepository } from "./repository-handle.js";
import type { DetectedInstallDeps } from "./detected-install.js";
import { environmentRepositoriesOf } from "./store.js";

/** What one repository's own files say it needs: `path` is where the repository sits in the task's workspace. */
export interface RepositoryServices { name: string; path: string; services: UnitServices }

/** The most the start waits for the detection of the whole project. */
const DETECT_WAIT_MS = 15_000;

export async function repositoryServicesAtHead(deps: Pick<DetectedInstallDeps, "codeHosts" | "log"> & { companyId: OrgId }, definition: { repositories: readonly unknown[] }): Promise<RepositoryServices[]> {
  if (deps.codeHosts === undefined) return [];
  const paths = new Map(environmentRepositoriesOf(definition.repositories).map((repository) => [repository.name, repository.path]));
  const reads = (definition.repositories as readonly HostedRepository[]).filter((repository) => paths.has(repository.name)).map(async (repository): Promise<RepositoryServices[]> => {
    try {
      const handle = handleOfRepository(deps, repository);
      if (handle === undefined) return [];
      const { head } = await baseHeadOf(handle, deps.log);
      if (head === undefined) return [];
      const reader = await readerAt(handle, head);
      if (reader === undefined) return [];
      const services = await readUnitServices(reader, await detectDependenciesGuarded(reader, { wallMs: DETECT_WAIT_MS }));
      return services === undefined ? [] : [{ name: repository.name, path: paths.get(repository.name)!, services }];
    } catch {
      return [];
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const all = Promise.all(reads).then((parts) => parts.flat());
    return await Promise.race([all, new Promise<RepositoryServices[]>((resolve) => { timer = setTimeout(() => resolve([]), DETECT_WAIT_MS + 2_000); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
