// When Rovara drafts fakes: at the end of Get ready (the run's own repository at the commit it ran), and at a task's start (the project's repositories at the head of their default branches), whichever sees a project's
// outside services first. Both only DETECT and hand the result to `autoDraftFixtures` (fixture-autodraft.ts), which does the page read, the model call and the pending store, and never throws.
//   - At a task's start the whole thing is bounded by `FIXTURE_START_WAIT_MS`: a start waits no longer than that, whatever the repository, the page or the model do (the work then ends with the start, and the service's row
//     lets the next start try again). A project is looked at once a day at start (`FIXTURECHECK`), because reading its code is the costly part; Get ready always looks.
//   - Detection is the pure outside-operation reader over the repository as the code host shows it (a tree and bounded file reads); nothing is cloned, run or fetched from the repository's own network.
import { detectOutsideOperations, type RepositoryReader } from "@agentx/environment";
import { projectPk, when, type DocumentStore, type OrgId, type OutsideOperation, type StoredDocument } from "@agentx/contracts";
import { baseHeadOf } from "../environment/detected-install.js";
import { readerAt } from "../environment/profile-run.js";
import { handleOfRepository, type HostedRepository } from "../environment/repository-handle.js";
import type { ScanRepositoryHandle } from "../environment/scan.js";
import { environmentRepositoriesOf } from "../environment/store.js";
import { autoDraftFixtures, ownOpenApiOf, type AutoDraftDeps, type AutoDraftInput, type AutoDraftResult } from "./fixture-autodraft.js";
import { expired, expiryOf } from "./deps.js";
import { testEnvironmentEnabled } from "./switch.js";
import { testServicesEnabled } from "./test-services-switch.js";

/** The longest a task's start waits for any of this. */
export const FIXTURE_START_WAIT_MS = 8_000;
/** How long a look at a project's code at start counts. */
export const FIXTURE_CHECK_TTL_MS = 24 * 3_600_000;
const SPEC_MAX_BYTES = 256 * 1024;
const GITHUB_REPOSITORY = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;

type Definition = { repositories: readonly unknown[] };
type Service = AutoDraftInput["detection"]["services"][number];

export interface FixtureDrafting {
  /** A task's start: look at the project's repositories (once a day), draft what is missing. Always resolves, within `FIXTURE_START_WAIT_MS`. */
  atStart(input: { project: string; definition: Definition }): Promise<AutoDraftResult | undefined>;
  /** The end of a Get ready run: the repository the run read, at the commit it read. */
  atGetReady(input: { project: string; handle: ScanRepositoryHandle; commit: string }): Promise<AutoDraftResult | undefined>;
}

export interface FixtureDraftingDeps {
  orgId: OrgId;
  store: Pick<DocumentStore, "get" | "put">;
  codeHosts: Parameters<typeof handleOfRepository>[0]["codeHosts"];
  /** The drafter's ports for one project, or undefined when this install cannot draft (no model, no fetch, no store). */
  drafter(project: string): AutoDraftDeps | undefined;
  env: NodeJS.ProcessEnv;
  now(): number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  waitMs?: number;
}

/** A repository's reader and the way to cite one of its files by an https address (GitHub only; another host's file is not cited, so it is not used). */
interface Look { reader: RepositoryReader; address(path: string): string | undefined }

const addressOf = (url: string, commit: string) => (path: string): string | undefined => {
  const found = GITHUB_REPOSITORY.exec(url);
  return found === null ? undefined : `https://github.com/${found[1]!}/${found[2]!}/blob/${commit}/${path.split("/").map(encodeURIComponent).join("/")}`;
};

/** The outside services of several repositories, one entry per host (the operations of every repository together, bounded). */
function mergedServices(parts: ReadonlyArray<Awaited<ReturnType<typeof detectOutsideOperations>>>): Service[] {
  const byHost = new Map<string, Service>();
  for (const part of parts) {
    for (const service of part.services) {
      const known = byHost.get(service.host);
      if (known === undefined) { byHost.set(service.host, { host: service.host, name: service.name, hasDocsSource: service.hasDocsSource, operations: [...service.operations], envNames: [...service.envNames] }); continue; }
      const keys = new Set(known.operations.map((operation: OutsideOperation) => `${operation.method} ${operation.path}`));
      known.operations = [...known.operations, ...service.operations.filter((operation) => !keys.has(`${operation.method} ${operation.path}`))].slice(0, 16);
      known.envNames = [...new Set([...known.envNames, ...service.envNames])].slice(0, 4);
    }
  }
  return [...byHost.values()].slice(0, 8);
}

export function createFixtureDrafting(deps: FixtureDraftingDeps): FixtureDrafting {
  const on = (): boolean => testEnvironmentEnabled(deps.env) && testServicesEnabled(deps.env);
  const run = async (project: string, looks: readonly Look[]): Promise<AutoDraftResult | undefined> => {
    const drafter = deps.drafter(project);
    if (drafter === undefined || looks.length === 0) return undefined;
    const detected = await Promise.all(looks.map((look) => detectOutsideOperations(look.reader).catch(() => ({ services: [], truncated: true }))));
    const services = mergedServices(detected);
    const ownSpec: AutoDraftInput["ownSpec"] = async (host) => {
      for (const look of looks) {
        const own = await ownOpenApiOf(look.reader, host);
        const address = own === undefined ? undefined : look.address(own.path);
        if (own !== undefined && address !== undefined) return { address, bytes: new TextEncoder().encode(own.text).slice(0, SPEC_MAX_BYTES) };
      }
      return undefined;
    };
    return autoDraftFixtures(drafter, { orgId: deps.orgId, project, detection: { services }, ownSpec });
  };
  const withinWait = async <T>(work: Promise<T>): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), deps.waitMs ?? FIXTURE_START_WAIT_MS); })]); }
    catch { return undefined; }
    finally { if (timer !== undefined) clearTimeout(timer); }
  };
  const checkKey = (project: string) => ({ pk: projectPk(deps.orgId, project), sk: "FIXTURECHECK" });
  return {
    async atStart({ project, definition }) {
      if (!on()) return undefined;
      const work = (async (): Promise<AutoDraftResult | undefined> => {
        const checked = await deps.store.get(checkKey(project));
        if (checked !== undefined && !expired(checked, deps.now())) return undefined;
        // Claimed before the (costly) look: a start that finds a live row does nothing.
        const row = { ...checkKey(project), entityType: "FIXTURE_CHECK", orgId: deps.orgId, project, at: new Date(deps.now()).toISOString(), ...expiryOf(deps.now() + FIXTURE_CHECK_TTL_MS) } as StoredDocument;
        if (!(await deps.store.put({ item: row, ...(checked === undefined ? { condition: when.absent() } : {}) })).applied) return undefined;
        const paths = new Map(environmentRepositoriesOf(definition.repositories).map((repository) => [repository.name, repository.path]));
        const looks: Look[] = [];
        for (const repository of (definition.repositories as readonly HostedRepository[]).filter((entry) => paths.has(entry.name))) {
          const handle = handleOfRepository({ codeHosts: deps.codeHosts, companyId: deps.orgId }, repository);
          if (handle === undefined) continue;
          const { head } = await baseHeadOf(handle, deps.log);
          const reader = head === undefined ? undefined : await readerAt(handle, head).catch(() => undefined);
          if (head !== undefined && reader !== undefined) looks.push({ reader, address: addressOf(repository.url, head) });
        }
        return run(project, looks);
      })();
      return withinWait(work);
    },
    async atGetReady({ project, handle, commit }) {
      if (!on()) return undefined;
      return withinWait((async () => {
        const reader = await readerAt(handle, commit).catch(() => undefined);
        return reader === undefined ? undefined : run(project, [{ reader, address: addressOf(handle.repository.url, commit) }]);
      })());
    },
  };
}
