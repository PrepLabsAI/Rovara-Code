// A project's saved setup, for tests that start a task on the deployed engine (G1205 B6: a task on a project with no saved setup is refused with "Set up the project first"). A test about something other than setup saves a small
// setup for each repository of the project the way a person's Save does, so the start is the one a customer's task makes.
import { projectMetaKey, type DocumentStore, type OrgId, type ProjectDefinition } from "@agentx/contracts";
import { saveEnvironment } from "../../packages/broker/src/core/environment/save.js";

/** Saves a one-line install and one smoke check for every repository of the project, in the company. */
export async function seedSavedSetup(store: DocumentStore, companyId: OrgId, definition: Pick<ProjectDefinition, "name" | "repositories">): Promise<void> {
  await store.put({ item: { ...projectMetaKey(companyId, definition.name), entityType: "PROJECT_META", companyId, project: definition.name, incarnationRevision: 1, status: "active" } });
  for (const repository of definition.repositories) {
    await saveEnvironment({ store, now: () => Date.now() }, {
      orgId: companyId, project: definition.name, repository, by: "test-setup",
      body: { expectedRevision: 0, install: [{ text: "true" }], checks: [{ id: "smoke", label: "Smoke test", text: "true", kind: "smoke" }] },
    });
  }
}
