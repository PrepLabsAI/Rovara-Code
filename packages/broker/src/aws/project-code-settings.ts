// Lane W (contract v0 `client.projects.codeSettings.get` / `.put`): a project's merge rules, read and changed through the developer API.
//
//   GET /v1/dev/client/projects/{project}/code-settings   any person who may use the project
//   PUT /v1/dev/client/projects/{project}/code-settings   the project's administrator or a company administrator; revision-checked
//
// The shape is Code's own `CodeSettings` (allowSelfApproval, mergeMethod, codeReviewers, revision; `CodeSettingsBodySchema` for a change): the one the web app's reader parses and the
// merge core enforces (`CodeSettingsReader`, read by `prepareMerge`/`pressMergeAsPerson` through `codeSettingsReader` below). Contract v0's proposed shape (requireSecondReviewer, mergeRule,
// protectedPaths) names rules no merge code enforces, so it is not served; the contract is corrected to this shape (see the PR).
//
// Rules:
//   - The record is company-scoped in its key (`CODE_SETTINGS#<company>#<project>`), so two companies with the same project name never share settings; it also names its company,
//     and a record naming another company is refused, never applied.
//   - DEC 254zzz73: no step-up. Any change needs the project's administrator or a company administrator (`mayChange`, read live by the developer API); LOOSENING a rule
//     (self-approval on, a required reviewer off) also needs the Rovara website's own client (DEC 254zzz91).
//   - A stale revision is refused with Code's fixed words; the body is validated at runtime (strict); refusals never echo what was sent.
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  CODE_SETTINGS_STALE_MESSAGE, ON_THE_WEBSITE_MESSAGE, CodeSettingsBodySchema, CodeSettingsSchema, DEFAULT_CODE_SETTINGS, agentXError, keepUpToDateOf, LockfileRegenerationListSchema, MutationCheckSettingSchema, mutationCheckLoosens, mutationCheckOf, type CodeSettings, type CodeSettingsBody, type OrgId,
} from "@agentx/contracts";
import type { CodeSettingsReader } from "../core/merge/seams.js";
import { requireNamedCompany } from "./company-layout.js";

export const NOT_A_PROJECT_ADMIN = "only the project's administrators or a company administrator can change its merge rules";
export const CODE_SETTINGS_BODY = "send a requestId, the revision you read, and only allowSelfApproval, mergeMethod, codeReviewers, keepUpToDate, regenerateLockfiles or mutationCheck";
export const CODE_SETTINGS_UNREADABLE = "the project's merge rules could not be read";

/** One record per company and project; the company is in the key (an org id, or the implicit company: never a '#'), so two companies' same-named projects never share it. */
export const codeSettingsKey = (companyId: string, project: string) => {
  if (companyId === "" || /[#\s]/u.test(companyId)) throw agentXError("CONFIG_INVALID", "a company id has no '#' or white space");
  return { pk: `CODE_SETTINGS#${companyId}#${project}`, sk: "CODE_SETTINGS" };
};

interface Store { documentClient: { send(command: unknown): Promise<unknown> }; tableName: string }

/** The project's settings in this company: the stored ones, or Code's defaults (self-approval off, squash, no reviewers, revision 0) when none were saved. */
export async function readCodeSettings(store: Store, companyId: string, project: string): Promise<CodeSettings> {
  const item = (await store.documentClient.send(new GetCommand({ TableName: store.tableName, Key: codeSettingsKey(companyId, project), ConsistentRead: true })) as { Item?: Record<string, unknown> }).Item;
  if (item === undefined) return { ...DEFAULT_CODE_SETTINGS };
  const settings = CodeSettingsSchema.safeParse(item["settings"]);
  if (item["companyId"] !== companyId || item["project"] !== project || !settings.success) throw agentXError("RUNTIME_UNAVAILABLE", CODE_SETTINGS_UNREADABLE);
  // PR-SYNC-3 step 4: "Keep pull requests up to date" is stored BESIDE `settings` (an attribute of the item), never inside it: an older release reads `settings` with a strict schema and would refuse a field it does not know,
  // while it ignores an attribute it does not read. Only "never" is stored; the default is absence.
  const listed = LockfileRegenerationListSchema.safeParse(item["regenerateLockfiles"]);
  // "Test the tests": stored beside `settings` the same way, and only when it is not the default. A value that cannot be read is the default (auto), never "off".
  const mutation = MutationCheckSettingSchema.safeParse(item["mutationCheck"]);
  return { ...settings.data, ...(item["keepUpToDate"] === "never" ? { keepUpToDate: "never" as const } : {}), ...(listed.success && listed.data.length > 0 ? { regenerateLockfiles: listed.data } : {}), ...(mutation.success && mutation.data !== "auto" ? { mutationCheck: mutation.data } : {}) };
}

/** The merge core's settings seam over the same record, so the rules a person saved are the rules a merge is checked against. */
export function codeSettingsReader(store: Store): CodeSettingsReader {
  return { read: (orgId: OrgId, project: string) => readCodeSettings(store, orgId, project) };
}

/**
 * The same settings, for ONE company's runtime (the core's job services): asked about any other company it refuses, so a runtime never reads a settings record outside its own company,
 * whatever company a row it is handed names. A project with no saved settings has Code's defaults (self-approval off, squash, no reviewers).
 */
export function companyCodeSettingsReader(store: Store, companyId: string): CodeSettingsReader {
  return { read: async (orgId: OrgId, project: string) => {
    if (orgId !== companyId) throw agentXError("RUNTIME_UNAVAILABLE", CODE_SETTINGS_UNREADABLE);
    return readCodeSettings(store, companyId, project);
  } };
}

/** Whether `next` is looser than `current`: self-approval turned on, a required reviewer taken off, or Rovara allowed to update branches again after a project chose "never" (more automatic work on its own). */
export function loosens(current: CodeSettings, next: Omit<CodeSettings, "revision">): boolean {
  if (!current.allowSelfApproval && next.allowSelfApproval) return true;
  if (keepUpToDateOf(current) === "never" && keepUpToDateOf(next) !== "never") return true;
  // PR-SYNC-3b: a listed file (or a changed command) makes Rovara run a command on its own: only the website adds one; taking one off is tightening.
  const had = new Set((current.regenerateLockfiles ?? []).map((entry) => JSON.stringify(entry)));
  if ((next.regenerateLockfiles ?? []).some((entry) => !had.has(JSON.stringify(entry)))) return true;
  // Checking the tests less (always to auto, or any to off) is looser: the website's own client only.
  if (mutationCheckLoosens(mutationCheckOf(current), mutationCheckOf(next))) return true;
  const kept = new Set(next.codeReviewers.map((name) => name.toLowerCase()));
  return current.codeReviewers.some((name) => !kept.has(name.toLowerCase()));
}

/** The settings a change leads to: what the body names, else what is. Only the values that differ from the default carry a field (a project that chose "never", a project with files listed): they ride beside `settings` (see readCodeSettings). */
function nextSettingsOf(body: CodeSettingsBody, current: CodeSettings): Omit<CodeSettings, "revision"> {
  const lockfiles = body.regenerateLockfiles ?? current.regenerateLockfiles ?? [];
  return {
    allowSelfApproval: body.allowSelfApproval ?? current.allowSelfApproval,
    mergeMethod: body.mergeMethod ?? current.mergeMethod,
    codeReviewers: body.codeReviewers ?? current.codeReviewers,
    ...(keepUpToDateOf({ keepUpToDate: body.keepUpToDate ?? current.keepUpToDate }) === "never" ? { keepUpToDate: "never" as const } : {}),
    ...(lockfiles.length === 0 ? {} : { regenerateLockfiles: lockfiles }),
    ...(mutationCheckOf({ mutationCheck: body.mutationCheck ?? current.mutationCheck }) === "auto" ? {} : { mutationCheck: body.mutationCheck ?? current.mutationCheck! }),
  };
}

/** A checked change. `mayChange` is the caller's right (project administrator or company administrator), decided by the developer API before any body is read. */
export async function putCodeSettings(store: Store & { now: () => number; log(entry: Record<string, unknown>): void }, input: {
  companyId: string | undefined; project: string; personId: string; clientId: string; mayChange: boolean; webApp?: boolean; body: unknown;
}): Promise<{ settings: CodeSettings }> {
  if (!input.mayChange) throw agentXError("FORBIDDEN", NOT_A_PROJECT_ADMIN);
  const body = CodeSettingsBodySchema.safeParse(input.body);
  if (!body.success) throw agentXError("CONFIG_INVALID", CODE_SETTINGS_BODY);
  // #1650: a change names its company (never the built-in placeholder).
  const companyId: OrgId = requireNamedCompany(input.companyId);
  const current = await readCodeSettings(store, companyId, input.project);
  if (body.data.expectedRevision !== current.revision) throw agentXError("CHANGE_STALE", CODE_SETTINGS_STALE_MESSAGE);
  const next = nextSettingsOf(body.data, current);
  // Owner DEC 254zzz91: LOOSENING a rule is made only from the Rovara website's own client (never the CLI's or an AI tool's token); tightening and the merge method are not.
  if (loosens(current, next) && input.webApp !== true) throw agentXError("FORBIDDEN", ON_THE_WEBSITE_MESSAGE);
  const { keepUpToDate, regenerateLockfiles, mutationCheck, ...stored } = next;
  const settings: CodeSettings = { ...next, revision: current.revision + 1 };
  try {
    await store.documentClient.send(new PutCommand({
      TableName: store.tableName,
      // `settings` is exactly what an older release reads; the new value rides beside it (and is left out for the default).
      Item: { ...codeSettingsKey(companyId, input.project), entityType: "PROJECT_CODE_SETTINGS", companyId, project: input.project, settings: { ...stored, revision: settings.revision }, ...(keepUpToDate === "never" ? { keepUpToDate } : {}), ...(regenerateLockfiles === undefined ? {} : { regenerateLockfiles }), ...(mutationCheck === undefined ? {} : { mutationCheck }), updatedAt: new Date(store.now()).toISOString(), updatedBy: input.personId },
      ...(current.revision === 0
        ? { ConditionExpression: "attribute_not_exists(pk)" }
        : { ConditionExpression: "#settings.#revision = :revision", ExpressionAttributeNames: { "#settings": "settings", "#revision": "revision" }, ExpressionAttributeValues: { ":revision": current.revision } }),
    }));
  } catch (error) {
    if ((error as { name?: unknown }).name === "ConditionalCheckFailedException") throw agentXError("CHANGE_STALE", CODE_SETTINGS_STALE_MESSAGE);
    throw error;
  }
  store.log({ event: "client.project_code_settings_changed", clientId: input.clientId, by: input.personId, project: input.project, revision: settings.revision, loosened: loosens(current, next) });
  return { settings };
}
