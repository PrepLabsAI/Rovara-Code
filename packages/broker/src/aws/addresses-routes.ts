// `GET /v1/dev/projects/{project}/addresses`, `POST .../addresses` and `POST .../addresses/remove` (NETWORK-B). The caller's access (the project is the caller's company's and theirs to use, and whether they are a company owner
// or admin) is decided by `developer-routes.ts`, which hands this file the project's own file addresses and a yes or no; this file reads and changes. Rows and rules: core/addresses/store.ts.
import { agentXError, type AuditSink, type DocumentStore, type OrgId } from "@agentx/contracts";
import { PROJECT_ADDRESSES_WORDS, ProjectAddressChangeRequestSchema, type ProjectAddressChanged, type ProjectAddressesView } from "@preplabsai/rovara-code-api";
import { addressesView, commitAddressChange, readAddresses, stageAllow, stageRemove } from "../core/addresses/store.js";

export interface AddressesRouteInput {
  action: "read" | "add" | "remove";
  store: DocumentStore;
  audit: AuditSink;
  now: () => number;
  orgId: OrgId;
  project: string;
  /** The addresses the project's own file names (its current revision), read tolerantly. */
  fileDomains: readonly string[];
  personId: string;
  /** Whether this person may change the list (a live company owner or admin). Asked only for an add or a remove. */
  mayChange: () => Promise<boolean>;
  body?: unknown;
}

export async function addressesRoute(input: AddressesRouteInput): Promise<ProjectAddressesView | ProjectAddressChanged> {
  if (input.action === "read") return addressesView(input.fileDomains, await readAddresses(input.store, input.orgId, input.project));
  if (!await input.mayChange()) throw agentXError("FORBIDDEN", PROJECT_ADDRESSES_WORDS.onlyAdmins);
  const body = ProjectAddressChangeRequestSchema.safeParse(input.body);
  if (!body.success) throw agentXError("CONFIG_INVALID", "send a host and the revision you read");
  const deps = { store: input.store, audit: input.audit };
  const at = new Date(input.now()).toISOString();
  const change = { orgId: input.orgId, project: input.project, host: body.data.host, by: input.personId, at, expectedRevision: body.data.expectedRevision };
  const staged = input.action === "add"
    ? await stageAllow(deps, { ...change, via: "person", alsoCovered: input.fileDomains })
    : await stageRemove(deps, { ...change, fileDomains: input.fileDomains });
  const done = await commitAddressChange(deps, staged, body.data.host.trim().toLowerCase().replace(/\.$/u, ""));
  return { host: done.host, revision: done.revision, changed: done.changed };
}
