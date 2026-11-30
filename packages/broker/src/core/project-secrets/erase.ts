// A project's removal takes its secrets with it (SECRETS round 2, S7). Code has no project-removal flow of its own: Cloud's project erase walk calls this, as it calls `deleteProjectWiki`, so a project made again under the
// same name starts with no secret rows and the values it held are scheduled for deletion (the 7 day recovery window, as for a person's delete) instead of waiting to be ADOPTED by a new project's first PUT.
// Order, per name: the stored value's deletion is scheduled FIRST, then the row is removed, so a failure in between leaves the row and the call is simply repeated. Every row of the project's partition is removed, a row
// that does not read included (it names a secret that may exist). Safe to repeat. Names and counts only; no value is read.
import { projectPk, projectSecretStoreName, isProjectSecretName, PROJECT_SECRET_SK_PREFIX, type DocumentStore, type OrgId } from "@agentx/contracts";
import type { RegistrySecretStore } from "../project-registries/company-registry-control.js";

export interface ProjectSecretsErasure { rows: number; scheduled: number }

export async function deleteProjectSecrets(
  deps: { store: Pick<DocumentStore, "query" | "delete">; companyId: OrgId; env: string; secrets: Pick<RegistrySecretStore, "scheduleDelete"> },
  project: string,
): Promise<ProjectSecretsErasure> {
  const pk = projectPk(deps.companyId, project);
  let rows = 0;
  let scheduled = 0;
  let cursor: string | undefined;
  do {
    const page = await deps.store.query({ pk, sk: { op: "beginsWith", prefix: PROJECT_SECRET_SK_PREFIX }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      const name = typeof item["name"] === "string" ? item["name"] : item.sk.slice(PROJECT_SECRET_SK_PREFIX.length);
      const storeName = isProjectSecretName(name) ? projectSecretStoreName(deps.env, deps.companyId, project, name) : undefined;
      if (storeName !== undefined) { await deps.secrets.scheduleDelete(deps.companyId, storeName); scheduled += 1; }
      await deps.store.delete({ key: { pk: item.pk, sk: item.sk } });
      rows += 1;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return { rows, scheduled };
}
