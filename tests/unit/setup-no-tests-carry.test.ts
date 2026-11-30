// DEC 254zzz495 (N3), rollback-safe design: the nightly exemption (the candidate half of this file went with the setup candidate) holds only while the night's approved environment has no test-kind check, and reads the repositories' saved Environment (ENVREC).
import { describe, expect, it } from "vitest";
import { IMPLICIT_COMPANY_ID, change, projectMetaKey, projectRevisionKey, type ProjectDefinition } from "@agentx/contracts";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";
import { hasTestCheck, projectHasNoAutomatedTests } from "../../packages/broker/src/core/test-env/nightly.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { orgProjectCatalogKey } from "@agentx/contracts";

const FACT = { at: "2026-11-24T10:00:00.000Z", looked: ["tests_folder" as const] };
const definition = (readiness: ProjectDefinition["readiness"], revision: number): ProjectDefinition => ({
  name: "payments", revision, setup: [], readiness, orchestratorInstructions: "Delegate work.",
  repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "host-app" }],
});

async function world(readinessOfLatest: ProjectDefinition["readiness"] = []) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...projectRevisionKey(IMPLICIT_COMPANY_ID, "payments", 1), entityType: "PROJECT", definition: definition(readinessOfLatest, 1) as never, noAutomatedTests: FACT } });
  await store.put({ item: { ...orgProjectCatalogKey(IMPLICIT_COMPANY_ID, "payments"), entityType: "PROJECT_CATALOG", latestRevision: 1 } });
  return store;
}
describe("the nightly exemption", () => {
  /** The project with its repository's saved Environment: no install, the given checks, and the fact. */
  async function saved(checks: Array<Record<string, unknown>> = [], withFact = true) {
    const store = await world();
    await store.put({ item: { ...projectMetaKey(IMPLICIT_COMPANY_ID, "payments"), entityType: "PROJECT_META", companyId: IMPLICIT_COMPANY_ID, project: "payments", incarnationRevision: 1, status: "active" } });
    await saveEnvironment({ store, now: () => Date.UTC(2026, 10, 29) }, {
      orgId: IMPLICIT_COMPANY_ID, project: "payments", repository: { name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo" }, by: "p",
      body: { expectedRevision: 0, install: [], checks, ...(withFact ? { noAutomatedTests: FACT } : {}) },
    });
    return store;
  }
  it("is for a project whose repositories' saved Environment says there are no tests and has no check; a check, no saved Environment, no fact, or another project is not", async () => {
    expect(await projectHasNoAutomatedTests({ store: await saved() }, IMPLICIT_COMPANY_ID, "payments")).toBe(true);
    expect(await projectHasNoAutomatedTests({ store: await saved([{ id: "unit", label: "Unit", text: "npm test", kind: "test" }]) }, IMPLICIT_COMPANY_ID, "payments"), "a check turns the rule back on").toBe(false);
    expect(await projectHasNoAutomatedTests({ store: await saved([], false) }, IMPLICIT_COMPANY_ID, "payments"), "it has not said so").toBe(false);
    expect(await projectHasNoAutomatedTests({ store: await world() }, IMPLICIT_COMPANY_ID, "payments"), "nothing saved, whatever the old revision row holds").toBe(false);
    expect(await projectHasNoAutomatedTests({ store: await saved() }, IMPLICIT_COMPANY_ID, "other")).toBe(false);
  });
  it("holds only while the night's approved environment has no test-kind check", () => {
    expect(hasTestCheck({ repos: [{ checks: [{ kind: "smoke" }, { kind: "lint" }] }] })).toBe(false);
    expect(hasTestCheck({ repos: [{ checks: [] }, { checks: [{ kind: "test" }] }] })).toBe(true);
    expect(hasTestCheck({ repos: [] })).toBe(false);
  });
});
