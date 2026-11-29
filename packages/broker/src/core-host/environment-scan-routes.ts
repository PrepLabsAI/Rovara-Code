// `GET /v1/dev/projects/{project}/environment/scan?repo=<name>` (SCAN): the free scan of ONE repository of the project: what its files and CI say about installing and testing it, as Environment lines with sources.
// A read: no model, no machine, no audit row, no spend.
//   - The company is the caller's LIVE membership (the dev routes mounted it). Who: any role on the project (the repository is already theirs to read). Another company's person, a project the company does
//     not have and a malformed name all get the same 404.
//   - EXACTLY ONE repository per call, named by `?repo=`, and it must be one of the project's code repositories by name: the company's code host credential never reads another address.
//   - A repository that cannot be read answers 200 with `state: "unavailable"` or `"partial"` and fixed words, never a guess. Nothing a caller sent is echoed.
import { AgentXError, agentXError, errorBody, type DocumentStore, type OrgId } from "@agentx/contracts";
import { SCAN_WORDS, type ScanRepo } from "@preplabsai/rovara-code-api";
import type { ThreadEntry } from "@agentx/environment";
import type { BrokerRequest, BrokerResponse } from "../handler.js";
import { scanRepositoryOf, type ScanRepositoryHandle } from "../core/environment/scan.js";
import type { SetupRunStanding } from "./setup-run-routes.js";

export interface HostedScanWiring {
  /** The person's standing on the project in THIS company, read live. Throws when it cannot be read. */
  standing(personId: string, companyId: OrgId, project: string): Promise<SetupRunStanding>;
  /** The project's code repositories with the code host each lives on, or undefined when the company has no such project. The same wiring the answers read uses. */
  repositories(companyId: OrgId, project: string): Promise<{ handles: readonly ScanRepositoryHandle[]; names: readonly string[] } | undefined>;
}

export interface HostedScanInput {
  request: BrokerRequest;
  path: string;
  personId: string;
  companyId: OrgId;
  store: Pick<DocumentStore, "get" | "put">;
  wiring: HostedScanWiring;
  now: () => number;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /** Where the scan thread's entry file is (a test passes one; the broker finds its own). */
  entry?: ThreadEntry | undefined;
}

const SCAN_PATH = /^\/v1\/dev\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/environment\/scan$/u;
const REPO_NAME = /^[a-z][a-z0-9-]{0,62}$/u;
const PROJECT_NOT_FOUND = "project not found";

export const isEnvironmentScanPath = (path: string, method: string): boolean => method === "GET" && SCAN_PATH.test(path);

const json = (statusCode: number, value: unknown): BrokerResponse => ({ statusCode, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(value) });

export async function routeHostedEnvironmentScan(input: HostedScanInput): Promise<BrokerResponse> {
  try {
    const match = SCAN_PATH.exec(input.path);
    if (match === null) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    const project = match[1]!;
    const repo = new URLSearchParams(input.request.path.split("?")[1] ?? "").get("repo");
    if (repo === null || !REPO_NAME.test(repo)) throw agentXError("CONFIG_INVALID", "name one repository of the project with ?repo=");
    let standing: SetupRunStanding;
    try { standing = await input.wiring.standing(input.personId, input.companyId, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", SCAN_WORDS.unavailable); }
    if (standing.access !== "manage" && standing.access !== "view") throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    let found;
    try { found = await input.wiring.repositories(input.companyId, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", SCAN_WORDS.unavailable); }
    if (found === undefined) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    const handle = found.handles.find((candidate) => candidate.name === repo);
    if (handle === undefined) throw agentXError("NOT_FOUND", SCAN_WORDS.notRepository);
    const scan: ScanRepo = await scanRepositoryOf({ store: input.store, orgId: input.companyId, project, now: input.now, entry: input.entry, log: input.log }, handle);
    return json(200, scan);
  } catch (error) {
    if (error instanceof AgentXError) return json(error.statusCode, errorBody(error));
    return json(503, errorBody(agentXError("RUNTIME_UNAVAILABLE", SCAN_WORDS.unavailable)));
  }
}
