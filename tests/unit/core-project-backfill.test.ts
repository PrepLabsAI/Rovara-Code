import { expect, it } from "vitest";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { IMPLICIT_COMPANY_ID, orgProjectCatalogKey, orgSettingsKey, projectRevisionKey } from "@agentx/contracts";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { planCoreProjectWrites } from "../../packages/broker/src/aws/core-project-backfill.js";

const A = "org_aaaaaaaaaaaaaaaaaaaa", B = "org_bbbbbbbbbbbbbbbbbbbb";
const at = "2026-11-15T12:00:00.000Z";
const definition = (revision = 1) => ({ name: "web", revision, repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }], setup: [], readiness: [], orchestratorInstructions: "Delegate work." });
const legacy = (revision = 1, companyId?: string) => ({ pk: "PROJECT#web", sk: `REV#${String(revision).padStart(12, "0")}`, entityType: "PROJECT", definition: definition(revision), registeredAt: at, ...(companyId === undefined ? {} : { companyId }) });
function setup() {
  const db = new FakeDynamoDb();
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  const deps = { tableName: "state", documentClient: { async send(command: unknown) { const c = command as { constructor: { name: string }; input: Record<string, unknown> }; commands.push({ name: c.constructor.name, input: c.input }); return db.send(command as never); } } };
  db.set(legacy());
  return { db, deps, commands };
}
it("forward planning attributes missing companies to IMPLICIT and copies in the caller transaction", async () => {
  const { db, deps, commands } = setup();
  db.set({ ...orgSettingsKey(IMPLICIT_COMPANY_ID, "PROJECT_CATALOG_INDEX"), verifiedAt: at, count: 0, runId: "catalog-test" });
  for (const companyId of [IMPLICIT_COMPANY_ID, A, B]) {
    const source = legacy(1, companyId === IMPLICIT_COMPANY_ID ? undefined : companyId);
    const plan = await planCoreProjectWrites(deps, source);
    expect(plan.status).toBe("ready");
    await db.send(new TransactWriteCommand({ TransactItems: plan.writes }));
    expect(db.get(projectRevisionKey(companyId, "web", 1).pk, source.sk)?.definition).toEqual(definition());
  }
  expect(commands.length).toBeGreaterThan(0);
});
it("conditional target writes reject a concurrent foreign revision", async () => {
  const { db, deps } = setup();
  const plan = await planCoreProjectWrites(deps, legacy(1, A));
  const foreign = { ...legacy(1, B), ...projectRevisionKey(A, "web", 1) };
  db.set(foreign);
  await expect(db.send(new TransactWriteCommand({ TransactItems: plan.writes }))).rejects.toThrow();
  expect(db.get(foreign.pk, foreign.sk)).toEqual(foreign);
});
it("a catalog at an earlier revision must have matching content before advancing", async () => {
  const { db, deps } = setup();
  db.set({ ...orgProjectCatalogKey(A, "web"), entityType: "PROJECT_CATALOG", latestRevision: 1 });
  db.set({ ...legacy(), ...projectRevisionKey(A, "web", 1), definition: { ...definition(), orchestratorInstructions: "unrelated core project" } });
  await expect(planCoreProjectWrites(deps, legacy(2, A))).rejects.toThrow("core project conflict");
});
