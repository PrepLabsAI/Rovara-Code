// Browser testing tests: an in-memory object storage that behaves as the port says (immutable keys), a store that can be made to fail, and an APPROVED browser-testing project seeded straight into the stores.
// SETUP-AGENT-REMOVAL (Q3): the page, its approval route and the proposal flow are gone, so a project's approval is written here the way that approval wrote it (the stored proposal, the candidate revision that holds
// `setupApproval`, and the test accounts of the approved contract). What stays under test is what the task flow still runs: the pause, the account renewal and the stored proposal's reader.
import { ObjectConflictError, orgProjectCatalogKey, projectMetaKey, projectRevisionKey, type DocumentStore, type E2ESourceSnapshot, type JsonValue, type ObjectMeta, type ObjectStorage, type OrgId, type ProjectDefinition } from "@agentx/contracts";
import { planSetupAccountWrites } from "../../packages/broker/src/core/e2e/account-registry.js";
import { browserPolicy, proposalObject, readRepository, storeProposalObject, type BrowserRepository } from "../../packages/broker/src/core/browser-testing/proposal.js";
import { binding } from "./e2e-application-plan-fixtures.js";

export interface MemoryObjects extends ObjectStorage { map: Map<string, Uint8Array> }

export function memoryObjects(): MemoryObjects {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    async put(key: string, bytes: Uint8Array, _meta: ObjectMeta, options?: { overwrite?: true }) {
      if (map.has(key) && options?.overwrite !== true) throw new ObjectConflictError(key);
      map.set(key, Buffer.from(bytes));
    },
    async get(key: string, maxBytes: number) { const found = map.get(key); return found === undefined || found.byteLength > maxBytes ? undefined : found; },
    async stat(key: string) { const found = map.get(key); return found === undefined ? undefined : { bytes: found.byteLength, metadata: {} }; },
    async delete(key: string) { map.delete(key); },
    async deletePrefix(prefix: string) { for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key); return true; },
  };
}

export const REGISTRANT = "owner-key-of-the-registrant";
const command = (executable: string, args: string[] = []) => ({ cwd: "repo/demo", executable, args, timeoutSeconds: 600 });
export const projectDefinition = (name: string): ProjectDefinition => ({
  name, revision: 1, setup: [command("npm", ["ci"])], readiness: [command("npm", ["test"])], orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
});
export const BROWSER_REPOSITORY: BrowserRepository = { name: "demo", url: "https://github.com/example/demo.git", defaultBranch: "main" };
const READY = [{ kind: "web" as const, profileId: "linux-x64-web-api-v1" }];

/** A project of a company at revision 1, registered the way a hosted project is: a registrant and a runtime binding on its row. */
export async function registerProject(store: DocumentStore, companyId: string, name: string, extra: Record<string, unknown> = { registeredBy: REGISTRANT, runtimeBinding: binding }): Promise<void> {
  await store.put({ item: { ...projectRevisionKey(companyId, name, 1), entityType: "PROJECT", definition: JSON.parse(JSON.stringify(projectDefinition(name))) as JsonValue, ...(extra as Record<string, JsonValue>) } });
  await store.put({ item: { ...orgProjectCatalogKey(companyId, name), entityType: "PROJECT_CATALOG", latestRevision: 1 } });
  await store.put({ item: { ...projectMetaKey(companyId, name), entityType: "PROJECT_META", status: "active" } });
}

/**
 * The project approved for browser testing on `snapshot`, at `approvedAt`: the stored proposal object, revision 2 holding `setupApproval` (the revision a task pins), and the accounts of the approved contract
 * written under the named company. Returns the approval the planning seam verifies.
 */
export async function seedApprovedBrowserTesting(input: { store: DocumentStore; objects: ObjectStorage; companyId: OrgId; project: string; snapshot: E2ESourceSnapshot; approvedAt: number }) {
  const { store, objects, companyId, project, snapshot } = input;
  await registerProject(store, companyId, project);
  const read = readRepository(snapshot, READY);
  const policy = browserPolicy({ proposal: read.proposal, proof: { screenshotMode: "failed", video: false }, runTimeoutMs: 300_000, policyRevision: 1 });
  const proposal = proposalObject({ companyId, project, issuerOwnerKey: REGISTRANT, repository: BROWSER_REPOSITORY, read, policy })!;
  await storeProposalObject(objects, proposal);
  const approval = { proposalRef: proposal.ref, proposalSha256: proposal.sha256, candidateDigest: read.candidateDigest };
  const at = new Date(input.approvedAt).toISOString();
  const definition = { ...projectDefinition(project), revision: 2, e2e: policy };
  await store.put({ item: { ...projectRevisionKey(companyId, project, 2), entityType: "PROJECT", candidate: true, definition: JSON.parse(JSON.stringify(definition)) as JsonValue, setupApproval: { ...approval, decision: "approve" },
    runtimeBinding: binding as unknown as JsonValue, registeredBy: REGISTRANT, registeredAt: at } });
  await store.put({ item: { ...orgProjectCatalogKey(companyId, project), entityType: "PROJECT_CATALOG", latestRevision: 2 } });
  const accounts = await planSetupAccountWrites({ store }, { orgId: companyId, projectId: project, snapshot, setup: { approvedAt: at, proposalSha256: proposal.sha256 }, now: input.approvedAt });
  const written = await store.transact(accounts.items);
  if (!written.applied) throw new Error("the accounts were not written");
  return { approval, read, policy, proposal };
}

/** A store that behaves as `store` does, except for the named methods (a test makes a write fail, or lose a race, without touching the real one). */
export function storeWith(store: DocumentStore, overrides: Partial<Record<"transact" | "put" | "update" | "get" | "query", (...args: never[]) => unknown>>): DocumentStore {
  return new Proxy(store, { get: (target, property) => {
    const override = overrides[property as keyof typeof overrides];
    if (override !== undefined) return override;
    const value = Reflect.get(target, property, target) as unknown;
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  } });
}
