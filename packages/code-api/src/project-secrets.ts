// A project's secrets, as a client reads and saves them (SECRETS, Code API 1.12). A person saves a value ONCE; Rovara keeps it in the company's secret store and hands it to a setup line that a person wrote and
// that names it (`install[i].secrets` in environment.ts), as an environment variable for that one command. NO route, command or answer here carries a value back: the value is in a PUT body only, and what
// is read is the status line (who set it, when, which revision).
//
//   GET    /v1/dev/projects/{project}/secrets           anyone who may read the project   -> { secrets: [one status per name] }
//   PUT    /v1/dev/projects/{project}/secrets/{name}    a company owner or admin, or the project's administrator   { requestId, expectedRevision, value }  -> the status
//   DELETE /v1/dev/projects/{project}/secrets/{name}    the same people   { requestId, expectedRevision }  -> the status (the secret keeps a 7 day recovery window)
//
// This package imports nothing of Code's: the fixed words below are the ones Code and a client both say.
import { z } from "zod";
import type { CodeAuditAction } from "./events/audit-actions.js";

/** The audit actions: who, which project, which name and revision; never a value. `used` is one release of the named secrets to one setup run. */
export const PROJECT_SECRET_AUDIT = {
  set: "project_secret.set", replace: "project_secret.replaced", delete: "project_secret.deleted", refused: "project_secret.refused",
  restored: "project_secret.restored", adopted: "project_secret.adopted", used: "project_secret.used",
} as const satisfies Record<string, CodeAuditAction>;

/** A secret's name is an environment variable name in capitals: it is what the line sees. */
export const PROJECT_SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
export const PROJECT_SECRETS_MAX = 32;
/** A value shorter than this is refused: the redactor (which hides a value wherever it is printed) does not mask a shorter one. */
export const PROJECT_SECRET_VALUE_MIN = 8;
export const PROJECT_SECRET_VALUE_MAX = 4096;
/**
 * A STAND-IN is a value Rovara itself makes up so a repository can load (a placeholder for a third-party key, a throwaway local database password). It starts with this word and is never a real secret: the secret
 * store refuses to hold one (a stand-in must never be saved as, or mistaken for, a real value), and the reader never hands one out as a secret. Case does not matter.
 */
export const PROJECT_SECRET_STAND_IN_PREFIX = "rovara-standin-not-a-secret--";
export const isStandInValue = (value: string): boolean => value.toLowerCase().includes(PROJECT_SECRET_STAND_IN_PREFIX);
/** How many secrets one line may name. */
export const PROJECT_SECRETS_PER_LINE_MAX = 8;
/** How long a deleted secret waits before it is gone (the secret store's recovery window, in days). */
export const PROJECT_SECRET_RECOVERY_DAYS = 7;

export const ProjectSecretNameSchema = z.string().regex(PROJECT_SECRET_NAME_PATTERN, "a name in capitals, digits and underscores");
/** The names a line asks for: distinct, in the order written. */
export const ProjectSecretNamesSchema = z.array(ProjectSecretNameSchema).min(1).max(PROJECT_SECRETS_PER_LINE_MAX).refine((names) => new Set(names).size === names.length, "each name once");

const RequestIdSchema = z.string().uuid();
const RevisionSchema = z.number().int().min(0).max(1_000_000);
const NoHidden = /^[^\p{Cc}\p{Cf}]*$/u;

export const ProjectSecretPutRequestSchema = z.object({
  requestId: RequestIdSchema,
  expectedRevision: RevisionSchema,
  value: z.string().min(PROJECT_SECRET_VALUE_MIN).max(PROJECT_SECRET_VALUE_MAX).regex(NoHidden, "one plain line"),
}).strict();
export type ProjectSecretPutRequest = z.infer<typeof ProjectSecretPutRequestSchema>;

export const ProjectSecretDeleteRequestSchema = z.object({ requestId: RequestIdSchema, expectedRevision: RevisionSchema }).strict();
export type ProjectSecretDeleteRequest = z.infer<typeof ProjectSecretDeleteRequestSchema>;

/** One secret's status line. Never a value, a length or a hash of one. `setBy` is a person's Rovara id. */
export const ProjectSecretStatusSchema = z.object({
  name: z.string(),
  state: z.enum(["not_set", "set", "being_removed"]).catch("not_set"),
  revision: z.number().int().min(0),
  setAt: z.string().optional(),
  setBy: z.string().optional(),
  removedAt: z.string().optional(),
}).passthrough();
export type ProjectSecretStatus = z.infer<typeof ProjectSecretStatusSchema>;

export const ProjectSecretsViewSchema = z.object({ secrets: z.array(ProjectSecretStatusSchema), canEdit: z.boolean().optional() }).passthrough();
export type ProjectSecretsView = z.infer<typeof ProjectSecretsViewSchema>;

/** Fixed sentences. None echoes a value, and none names a line's text. */
export const PROJECT_SECRET_WORDS = {
  adminOnly: "Only a company owner or admin, or this project's administrator, can change the project's secrets.",
  bodyInvalid: "Send the request id, the revision you saw and, to set one, the value.",
  nameInvalid: "A secret's name is capital letters, digits and underscores, starting with a letter.",
  nameReserved: "That name is one the system uses. Choose another.",
  valueInvalid: "A secret's value is one line of 8 to 4096 characters.",
  standIn: "That is a stand-in value Rovara made up, not a real one. Enter the real value or skip this setting.",
  tooMany: `A project holds at most ${PROJECT_SECRETS_MAX} secrets.`,
  stale: "This secret changed since you loaded it. Reload and try again.",
  devcontainer: "Project secrets are not available yet for a project with its own dev container, so nothing ran. Remove the secret from the setup line, or set the project up without a dev container.",
  workerTooOld: "This project's setup uses project secrets, and the machine that would run it is not up to date enough to hand them over. Nothing ran. Try again once the machines are updated.",
  beingRemoved: "This secret is being removed. Save a value for it again to bring it back.",
  notSet: "No secret is set under that name.",
  unavailable: "The project's secrets could not be read or saved just now. Nothing was changed. Try again.",
  auditUnavailable: "That could not be recorded, so nothing was changed. Try again.",
  notOnThisInstall: "Project secrets are not set up on this install.",
  lineNotYours: "A secret can go only to a line you wrote yourself. Edit the line, then name the secret.",
  /** What a setup line says when a secret it names is not set (the line did not run). */
  lineMissing: (names: readonly string[]) => `This line needs the project secret ${names.join(", ")}, which ${names.length === 1 ? "is" : "are"} not set, so it did not run. Ask a project administrator to add ${names.length === 1 ? "it" : "them"}.`,
} as const;

export const PROJECT_SECRETS_EXAMPLE: ProjectSecretsView = {
  secrets: [{ name: "STRIPE_TEST_KEY", state: "set", revision: 2, setAt: "2026-11-30T12:00:00.000Z", setBy: "person-1" }],
};
