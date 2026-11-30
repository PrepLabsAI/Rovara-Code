// A project's secrets, the keys and names Code keeps them under (SECRETS; the client-facing shapes are in packages/code-api/src/project-secrets.ts).
//   - the metadata row, in the project's partition: `SECRET#<NAME>`. It holds who set it, when and the revision, and the id of the secret VERSION in force. Never the value, a length or a hash.
//   - the value, in the company's secret store, under `agentx/<env>/org-connectors/<company>/pkgreg_p<hash>`: ONE secret per company, project and name. The hash (of the project and the name) keeps the leaf inside
//     the store's one-segment rule whatever the project is called, and keeps two projects' secrets apart. Built from the company of the run and the project's own name, never from anything a worker or a browser sent.
//     WHY `pkgreg_`: the company role may create an UNTAGGED secret only under that leaf (infra/lib/company-secrets.ts, CreateOwnCompanyRegistrySecrets; a tagged create needs TagResource, which the role lacks), and
//     it restores and deletes under it too. The leaf `pkgreg_ghnpm` of the company's package token can never equal `pkgreg_p<30 hex>`, so the two never meet. A cleaner leaf (`projsec-`) needs an IAM change: a follow-up.
import { createHash } from "node:crypto";
import { z } from "zod";
import { PROJECT_SECRETS_MAX, PROJECT_SECRET_NAME_PATTERN, PROJECT_SECRET_VALUE_MAX } from "@preplabsai/rovara-code-api";
import { OrgIdSchema, type OrgId } from "./browser-ids.js";
import { projectPk } from "./org-scoped-keys.js";
import type { DocumentKey } from "./ports/document-store.js";
import { reservedEnvName } from "./project-node.js";

export const PROJECT_SECRET_ENTITY = "PROJECT_SECRET";
export const projectSecretKey = (orgId: OrgId, project: string, name: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: `SECRET#${name}` });
/** The sort-key prefix of every secret row of a project. */
export const PROJECT_SECRET_SK_PREFIX = "SECRET#";

/** Whether `name` may be a project secret's name: capitals, digits and underscores, and not one the system uses. */
export function isProjectSecretName(name: string): boolean {
  return PROJECT_SECRET_NAME_PATTERN.test(name) && !reservedEnvName(name);
}

/** The name of a project secret in the company's secret store, or undefined when the company, the environment word or the name is not valid. */
export function projectSecretStoreName(env: string, orgId: string, project: string, name: string): string | undefined {
  if (!OrgIdSchema.safeParse(orgId).success || !/^[a-z][a-z0-9-]{0,62}$/u.test(env) || !isProjectSecretName(name) || project === "" || project.length > 200) return undefined;
  const hash = createHash("sha256").update(`${project}\u0000${name}`).digest("hex").slice(0, 30);
  return `agentx/${env}/org-connectors/${orgId}/pkgreg_p${hash}`;
}

// ---- the worker's exchange (`POST /v1/internal/workspaces/{w}/operations/{o}/project-secrets`, proof: the operation's repository grant)

/** What the worker asks: the names its setup lines declared (the broker checks them against the pinned Environment again). */
export const ProjectSecretsRequestSchema = z.object({
  names: z.array(z.string().regex(PROJECT_SECRET_NAME_PATTERN)).min(1).max(PROJECT_SECRETS_MAX),
}).strict();
export type ProjectSecretsRequest = z.infer<typeof ProjectSecretsRequestSchema>;

/** What the broker answers: the values it has, and the names that are not set. The only place a value leaves the broker. */
export const ProjectSecretsAnswerSchema = z.object({
  values: z.record(z.string().regex(PROJECT_SECRET_NAME_PATTERN), z.string().min(1).max(PROJECT_SECRET_VALUE_MAX)),
  missing: z.array(z.string().regex(PROJECT_SECRET_NAME_PATTERN)),
}).strict();
export type ProjectSecretsAnswer = z.infer<typeof ProjectSecretsAnswerSchema>;

/**
 * A preparation whose setup lines name project secrets (`secretNames`) goes only to a worker that lists this (SECRETS round 2, S3): a worker without it would refuse the whole payload (the field is strict), or, older
 * still, run the line without the secret. The broker sends such a preparation to an older worker as a sentence that ends it (fail closed), never as a payload.
 */
export const PREPARE_PROJECT_SECRETS_FEATURE = "prepare.projectSecrets.v1" as const;
